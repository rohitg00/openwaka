import {
  transaction,
  billingEnabled,
  db as database,
  ensureStarterCredits,
  listActiveCreditGrants,
  readCreditBalance,
  readCreditPeriod,
  type Database,
  type TopUpSource,
} from "@waka/db";
import { sql } from "drizzle-orm";

import { AUTO_TOP_UP_LIMITS, MICROS_PER_CENT, MICROS_PER_USD, readCreditMarkup, roundRatio } from "@waka/db/credits";

import { readInvoiceHistory, unpaidRenewal } from "../billing/invoice-report";
import { oneTimeTopUpsEnabled } from "../billing/settings";
import { findCurrentSubscription, getAutoTopUpPacks, getStripeConnection, getStripePacks, getStripePlans, isBillingCurrency, requestCurrency, stripeRequest, subscriptionPaymentDetails, type BillingCurrency } from "../billing/stripe";
import { activeStripeSubscription, ActiveSubscriptionRequired, CardConsentRequired, CardRequired, chargeTopUp, findRequestedTopUp, grantPaidTopUpInvoice, lockTeamBilling, teamBillingTransaction, InvalidAutoTopUpPack, TopUpLimitBelowPack, TopUpThresholdAtLeastPack, readAutoTopUpSettings, readPeriodTopUpPaid, saveAutoTopUpSettings, type AutoTopUpSettings } from "../billing/top-ups";
import { emailCreditRequest, notifyCreditsAdded } from "../billing/billing-email";
import { autoTopUpAndNotify } from "./billing-balance";
import { json, requireOrgAdmin, requireOrgMember } from "./org-context";
import type Stripe from "stripe";
import { isOrgAdminRole } from "./org-role";

const WEEK_MS = 7 * 86_400_000;
type Breakdown = Record<"rolledOverMicros" | "planMicros" | "topUpMicros" | "freeMicros", string>;

async function readRunway(db: Database, organizationId: string, balance: bigint, now: Date) {
  const since = new Date(now.getTime() - WEEK_MS);
  const [row] = await db.execute<{ spent: string }>(sql`
    SELECT COALESCE(SUM(ROUND("costMicrosUsd" * ${readCreditMarkup()}::numeric)), 0)::text AS spent
    FROM message WHERE "organizationId" = ${organizationId} AND role = 'assistant'
      AND "createdAt" >= ${since.toISOString()} AND "createdAt" <= ${now.toISOString()} AND "costMicrosUsd" IS NOT NULL
  `, "objects");
  const spent = BigInt(row!.spent);
  if (spent === BigInt(0)) return { dailyMicros: "0", runOutAt: null };
  const runOutAt = now.getTime() + Number(balance * BigInt(WEEK_MS) / spent);
  return {
    dailyMicros: roundRatio(spent, BigInt(7)).toString(),
    runOutAt: new Date(Math.min(runOutAt, 8.64e15)).toISOString(),
  };
}

/** The plan a pending schedule switches to at renewal (a scheduled downgrade), from its last phase. */
async function readScheduledPlan(stripe: Stripe, scheduleId: string, plans: Awaited<ReturnType<typeof getStripePlans>>) {
  const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId, {}, stripeRequest);
  if (schedule.status !== "active" && schedule.status !== "not_started") return null;
  const price = schedule.phases.at(-1)?.items[0]?.price;
  const priceId = typeof price === "string" ? price : price?.id;
  return plans.find((plan) => plan.priceId === priceId)?.name ?? null;
}

/** Statuses whose automatic top-up or reminder settings the page shows; changes and purchases need `active`. */
const AUTO_TOP_UP_STATUSES = new Set(["active", "past_due"]);

export type BillingReport = {
  balanceMicros: string;
  periodMicros: string;
  breakdown: Breakdown;
  /** The earliest expiry among the free (starter and manual) credits, or null when none of them expires. */
  freeExpiresAt: string | null;
  runway: Awaited<ReturnType<typeof readRunway>>;
  /**
   * The team's plan from the database, for every member. Members also get `price` from the plan catalog when it is
   * available; admins read prices from `stripe.plans`.
   */
  subscription: {
    plan: string;
    status: string;
    periodEnd: string | null;
    cancelAt: string | null;
    price?: { priceCents: number; valueMicros: string; currency: BillingCurrency };
  } | null;
  grants?: {
    source: "starter" | "manual" | "subscription" | TopUpSource;
    amountMicros: string;
    remainingMicros: string;
    expiresAt: string | null;
    createdAt: string;
  }[];
  unpaid?: { deadline: string } & ({ amountMinor: number; currency: BillingCurrency; invoiceUrl?: string | null }
    | { amountMinor?: never; currency?: never; invoiceUrl?: never });
  stripe?: {
    currency: BillingCurrency;
    paymentMethod: "card" | "pix" | null;
    card: { brand: string; last4: string } | null;
    invoices: Awaited<ReturnType<typeof readInvoiceHistory>>["invoices"];
    invoiceNextCursor: string | null;
    topUpPacks?: Awaited<ReturnType<typeof getStripePacks>>;
    autoTopUp?: {
      settings: Awaited<ReturnType<typeof readAutoTopUpSettings>>;
      periodAutoTopUpMicros: string;
      packs: Awaited<ReturnType<typeof getStripePacks>>;
      mode: "card" | "reminder";
      maxThresholdMicros: string;
      maxPeriodLimitMicros: string;
    };
    cycleTopUpPaidMicros: string;
    cycleTopUpCreditMicros: string;
    salesUrl?: string;
    plans: { name: string; priceCents: number; valueMicros: string }[];
    /** The current period's start, null without a subscription. */
    periodStart: string | null;
    /** The plan a pending schedule switches to at the renewal (a scheduled downgrade), or null. */
    scheduledPlan: string | null;
    /** The current period already has a plan change (more than one plan grant), which restarts the cycle. */
    periodPlanChanged: boolean;
  };
};

export async function getOrgBilling(request: Request, orgId: string): Promise<Response> {
  if (!billingEnabled()) return json({ error: "not_found" }, 404);
  const ctx = await requireOrgMember(request, orgId);
  if (!ctx.ok) return json({ error: ctx.error }, ctx.status);

  const organizationId = ctx.actor.organizationId;
  await ensureStarterCredits(organizationId);
  const params = new URL(request.url).searchParams;
  // The account menu reads only the balance: no Stripe call.
  if (params.get("view") === "balance") return json({ balanceMicros: (await readCreditBalance(organizationId)).toString() });
  const admin = isOrgAdminRole(ctx.actor.role);
  const stripe = stripeBestEffortConnection();
  const cursor = params.get("invoiceAfter") ?? undefined;
  if (admin && cursor !== undefined && !/^in_[A-Za-z0-9_]{1,200}$/.test(cursor)) return json({ error: "invalid_invoice_cursor" }, 400);
  const subscriptionPromise = findCurrentSubscription(organizationId);
  const stripeContext = stripe && subscriptionPromise.then(async (current) => {
    const live = current?.stripeSubscriptionId ? await stripe.subscriptions.retrieve(
      current.stripeSubscriptionId, admin ? { expand: ["default_payment_method"] } : {}, stripeRequest,
    ) : null;
    const currency = live ? live.currency : requestCurrency(request.headers);
    if (isBillingCurrency(currency)) return { live, currency };
  }).catch((error: unknown) => {
    console.warn("[billing] Stripe subscription unavailable", organizationId, error instanceof Error ? error.name : undefined);
    return undefined;
  });
  // The unpaid banner needs only the subscription, so it is looked up while the Stripe report runs.
  const unpaidPromise = subscriptionPromise.then((subscription) => subscription?.periodStart && subscription.periodEnd
    ? unpaidRenewal(organizationId, subscription.periodStart, subscription.periodEnd).then(async (grant) => {
      if (!grant?.expiresAt) return;
      const invoice = stripe && grant.stripeInvoiceId
        ? await stripe.invoices.retrieve(grant.stripeInvoiceId, {}, stripeRequest).catch(() => null)
        : null;
      if (invoice && invoice.status !== "open") return;
      const deadline = grant.expiresAt.toISOString();
      return invoice && isBillingCurrency(invoice.currency) ? {
        deadline,
        currency: invoice.currency,
        amountMinor: invoice.amount_remaining,
        ...(admin && { invoiceUrl: invoice.hosted_invoice_url }),
      } : { deadline };
    })
    : undefined);
  // Awaited below; this only keeps an early failure from counting as unhandled while the report runs.
  unpaidPromise.catch(() => undefined);
  // Value the invoice history before reading credits so the balance can see every grant used in the history.
  const stripeReport = admin && stripe ? await Promise.all([
    subscriptionPromise,
    stripeContext,
    database.query.organization.findFirst({ where: { id: organizationId }, columns: { stripeCustomerId: true } }).then((row) => row ?? null),
  ]).then(([subscription, context, org]) => context && readStripeReport(
    stripe, organizationId, subscription, context.live, context.currency, org?.stripeCustomerId, cursor,
  ).catch((error: unknown) => {
    console.warn("[billing] Stripe report unavailable", organizationId, error instanceof Error ? error.name : undefined);
    return undefined;
  })) : undefined;
  // One snapshot for the grants and the credit period, so a grant committed between two reads is not misfiled.
  const [[active, period], subscription] = await Promise.all([
    transaction((db) => Promise.all([listActiveCreditGrants(organizationId, db), readCreditPeriod(organizationId, db)]),
      { isolationLevel: "repeatable read" }),
    subscriptionPromise,
  ]);

  const totals = { rolledOverMicros: BigInt(0), planMicros: BigInt(0), topUpMicros: BigInt(0), freeMicros: BigInt(0) };
  let balance = BigInt(0);
  let freeExpiresAt: Date | null = null;
  for (const grant of active) {
    balance += grant.remainingMicros;
    if (period.subscriptionGrantIds.has(grant.id)) totals.planMicros += grant.remainingMicros;
    else if (grant.source === "subscription") totals.rolledOverMicros += grant.remainingMicros;
    else if (grant.source === "top_up" || grant.source === "auto_top_up") totals.topUpMicros += grant.remainingMicros;
    else {
      totals.freeMicros += grant.remainingMicros;
      if (grant.expiresAt && (!freeExpiresAt || grant.expiresAt < freeExpiresAt)) freeExpiresAt = grant.expiresAt;
    }
  }
  const breakdown = {
    rolledOverMicros: totals.rolledOverMicros.toString(),
    planMicros: totals.planMicros.toString(),
    topUpMicros: totals.topUpMicros.toString(),
    freeMicros: totals.freeMicros.toString(),
  };
  const [runway, unpaid, memberPlan] = await Promise.all([
    readRunway(database, organizationId, balance, new Date()),
    unpaidPromise,
    // Members see the plan's price and credits a month from the cached catalog, when it answers.
    !admin && subscription && stripeContext ? stripeContext.then(async (context) => {
      if (!context) return;
      const plan = (await getStripePlans(context.currency)).find((plan) => plan.name.toLowerCase() === subscription.plan.toLowerCase());
      if (plan) return { priceCents: plan.priceCents, valueMicros: plan.valueMicros, currency: context.currency };
    }).catch(() => undefined) : undefined,
  ]);
  const report: BillingReport = {
    balanceMicros: balance.toString(),
    periodMicros: period.amountMicros.toString(),
    breakdown,
    freeExpiresAt: freeExpiresAt?.toISOString() ?? null,
    runway,
    subscription: subscription && {
      plan: subscription.plan,
      status: subscription.status,
      periodEnd: subscription.periodEnd?.toISOString() ?? null,
      cancelAt: (subscription.cancelAt ?? (subscription.cancelAtPeriodEnd ? subscription.periodEnd : null))?.toISOString() ?? null,
      ...(memberPlan && { price: memberPlan }),
    },
    grants: admin ? active.map((grant) => ({
      source: grant.source,
      amountMicros: grant.amountMicros.toString(),
      remainingMicros: grant.remainingMicros.toString(),
      expiresAt: grant.expiresAt?.toISOString() ?? null,
      createdAt: grant.createdAt.toISOString(),
    })) : undefined,
    unpaid,
    stripe: stripeReport && { ...stripeReport, periodPlanChanged: period.subscriptionGrantIds.size > 1 },
  };
  return json(report);
}

function stripeBestEffortConnection() {
  try {
    return getStripeConnection()?.stripe;
  } catch {
    console.warn("[billing] Stripe connection unavailable");
    return undefined;
  }
}

async function readStripeReport(
  stripe: Stripe, organizationId: string, subscription: Awaited<ReturnType<typeof findCurrentSubscription>>,
  live: Stripe.Subscription | null, currency: BillingCurrency, customer: string | null | undefined, cursor: string | undefined,
): Promise<Omit<NonNullable<BillingReport["stripe"]>, "periodPlanChanged">> {
  const scheduleId = subscription?.stripeScheduleId;
  // An unpaid renewal keeps the saved settings on the page; the API accepts changes again once it is paid.
  const autoStatus = Boolean(subscription && AUTO_TOP_UP_STATUSES.has(subscription.status));
  const plansPromise = getStripePlans(currency);
  const packsPromise = getStripePacks(currency);
  const autoPacksPromise = getAutoTopUpPacks(currency);
  const paymentPromise = live ? subscriptionPaymentDetails(stripe, live) : null;
  const [plans, packs, autoPacks, purchaseTotals, settings, payment, history, scheduledPlan] = await Promise.all([
    plansPromise,
    packsPromise,
    autoPacksPromise,
    customer && subscription ? readPeriodTopUpPaid(stripe, customer, subscription.periodStart, currency) : null,
    autoStatus ? Promise.all([autoPacksPromise, paymentPromise]).then(([packs, payment]) =>
      readAutoTopUpSettings(organizationId, packs, payment?.type !== "pix")) : null,
    paymentPromise,
    customer ? readInvoiceHistory(stripe, organizationId, customer, cursor) : { invoices: [], invoiceNextCursor: null },
    scheduleId ? plansPromise.then((plans) => readScheduledPlan(stripe, scheduleId, plans)) : null,
  ]);
  const paymentMethod = payment?.type ?? null;
  const autoTopUp = autoStatus && autoPacks.length > 0 ? {
    settings, packs: autoPacks, mode: paymentMethod === "pix" ? "reminder" as const : "card" as const,
    periodAutoTopUpMicros: purchaseTotals?.automatic.toString() ?? "0",
    maxThresholdMicros: (AUTO_TOP_UP_LIMITS.maxThresholdUsd * MICROS_PER_USD).toString(),
    maxPeriodLimitMicros: (AUTO_TOP_UP_LIMITS.maxPeriodMoney * MICROS_PER_USD).toString(),
  } : undefined;
  return {
    currency, ...history,
    paymentMethod,
    card: payment?.card ?? null,
    topUpPacks: autoStatus && packs.length > 0 && oneTimeTopUpsEnabled() ? packs : undefined,
    autoTopUp,
    cycleTopUpPaidMicros: purchaseTotals?.total.toString() ?? "0",
    cycleTopUpCreditMicros: purchaseTotals?.creditMicros.toString() ?? "0",
    salesUrl: process.env.WAKA_SALES_URL?.trim() || undefined,
    plans: plans.map(({ name, priceCents, valueMicros }) => ({ name, priceCents, valueMicros })),
    periodStart: subscription?.periodStart?.toISOString() ?? null,
    scheduledPlan,
  };
}

export async function postOrgTopUp(request: Request, orgId: string): Promise<Response> {
  if (!billingEnabled()) return json({ error: "not_found" }, 404);
  const ctx = await requireOrgAdmin(request, orgId);
  if (!ctx.ok) return json({ error: ctx.error }, ctx.status);
  const stripe = oneTimeTopUpsEnabled() && getStripeConnection()?.stripe;
  if (!stripe) return json({ error: "not_found" }, 404);
  const body = await request.json().catch(() => null);

  const organizationId = ctx.actor.organizationId;
  const { priceId, idempotencyKey } = body ?? {};
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey))) {
    return json({ error: "invalid_idempotency_key" }, 400);
  }
  if (priceId !== undefined && (typeof priceId !== "string" || !priceId.length || priceId.length > 255)) {
    return json({ error: "invalid_price_id" }, 400);
  }
  let credited: bigint | undefined;
  try {
    const response = await transaction(async (db) => {
      credited = undefined;
      await lockTeamBilling(db, organizationId);
      const org = await db.query.organization.findFirst({ where: { id: organizationId }, columns: { stripeCustomerId: true } });
      if (!org?.stripeCustomerId) throw new ActiveSubscriptionRequired();
      const prior = idempotencyKey && await findRequestedTopUp(stripe, org.stripeCustomerId, organizationId, idempotencyKey);
      if (prior) {
        if (prior.metadata?.amountMicros !== body.amountMicros || (priceId && prior.metadata?.waka_price_id !== priceId)) {
          return json({ error: "idempotency_conflict" }, 409);
        }
        if (prior.status === "paid") {
          credited = (await grantPaidTopUpInvoice(prior, db))?.credited;
          return json({ status: "paid" });
        }
        if (prior.status === "open" && prior.hosted_invoice_url) return json({ status: "requires_action", url: prior.hosted_invoice_url });
        if (prior.status !== "draft") return json({ error: "top_up_closed" }, 409);
      }
      const sub = await findCurrentSubscription(organizationId, db);
      if (sub?.status !== "active" || !sub.stripeSubscriptionId) throw new ActiveSubscriptionRequired();
      const live = await activeStripeSubscription(stripe, sub.stripeSubscriptionId, org.stripeCustomerId);
      const pack = (await getStripePacks(live.currency, Boolean(priceId))).find(({ amountMicros }) => amountMicros === body?.amountMicros);
      if ((priceId || prior) && pack?.priceId !== (priceId ?? prior.metadata?.waka_price_id)) return json({ error: "price_changed" }, 409);
      if (!pack) return json({ error: "invalid_top_up_amount" }, 400);
      const result = await chargeTopUp(stripe, {
        organizationId, subscriptionId: sub.stripeSubscriptionId, customerId: org.stripeCustomerId,
        pack, source: "top_up", requestId: idempotencyKey, draft: prior,
      }, db, live);
      if (result.status !== "paid") return json(result);
      credited = result.credited;
      return json({ status: result.status, limitLevel: result.limitLevel });
    }, teamBillingTransaction);
    if (credited) await notifyCreditsAdded(organizationId, credited, "top_up");
    return response;
  } catch (error) {
    if (error instanceof ActiveSubscriptionRequired) return json({ error: "active_subscription_required" }, 409);
    console.error("[billing] Top-up could not be completed", organizationId);
    return json({ error: "top_up_failed" }, 502);
  }
}

function readMicros(value: unknown, min: bigint, max: bigint): bigint | null {
  if (typeof value !== "string" || value.length > max.toString().length || !/^\d+$/.test(value)) return null;
  const amount = BigInt(value);
  return amount >= min && amount <= max ? amount : null;
}

export async function putOrgAutoTopUp(request: Request, orgId: string): Promise<Response> {
  if (!billingEnabled()) return json({ error: "not_found" }, 404);
  const ctx = await requireOrgAdmin(request, orgId);
  if (!ctx.ok) return json({ error: ctx.error }, ctx.status);
  const stripe = getStripeConnection()?.stripe;
  if (!stripe) return json({ error: "not_found" }, 404);
  const body = await request.json().catch(() => null);
  let settings: AutoTopUpSettings | null = null;
  const reminder = body?.mode === "reminder";
  const maxThreshold = AUTO_TOP_UP_LIMITS.maxThresholdUsd * MICROS_PER_USD;
  const maxLimit = AUTO_TOP_UP_LIMITS.maxPeriodMoney * MICROS_PER_USD;
  const invalidSettings = () => json({
    error: "invalid_auto_top_up_settings", maxThresholdMicros: maxThreshold.toString(), maxPeriodLimitMicros: maxLimit.toString(),
  }, 400);
  if (body?.off !== true) {
    const amountMicros = readMicros(body?.amountMicros, BigInt(1), BigInt("9223372036854775807"));
    const thresholdMicros = readMicros(body?.thresholdMicros, BigInt(0), maxThreshold);
    const periodLimitMicros = readMicros(body?.periodLimitMicros, BigInt(0), maxLimit);
    if (body?.off !== undefined || (body?.mode !== undefined && body.mode !== "card" && !reminder)
      || amountMicros === null || amountMicros.toString() !== body?.amountMicros || thresholdMicros === null
      || periodLimitMicros === null || periodLimitMicros % MICROS_PER_CENT !== BigInt(0)) return invalidSettings();
    settings = { amountMicros, thresholdMicros, periodLimitMicros };
  }
  try {
    const organizationId = ctx.actor.organizationId;
    if (settings) await ensureStarterCredits(organizationId);
    if (await saveAutoTopUpSettings(stripe, organizationId, settings, body?.mode)) {
      await autoTopUpAndNotify(stripe, organizationId, "settings").catch(() => {
        console.error("[billing] Automatic top-up after saving settings failed", organizationId);
      });
    }
    return json({ ok: true });
  } catch (error) {
    if (error instanceof ActiveSubscriptionRequired) return json({ error: "active_subscription_required" }, 409);
    if (error instanceof InvalidAutoTopUpPack) return invalidSettings();
    if (error instanceof TopUpThresholdAtLeastPack) {
      return json({ error: "threshold_at_least_pack", message: "The auto top-up threshold must be less than the top-up pack" }, 400);
    }
    if (error instanceof TopUpLimitBelowPack) {
      return json({ error: "monthly_limit_below_pack", message: "The billing-period limit must cover at least one top-up" }, 400);
    }
    if (error instanceof CardConsentRequired) return json({ error: "card_confirmation_required" }, 409);
    if (error instanceof CardRequired) return json({ error: reminder ? "pix_required" : "card_required" }, 409);
    throw error;
  }
}

const CREDIT_REQUEST_COOLDOWN_MS = 10 * 60_000;
const creditRequests = new Map<string, number>();

/** A member asks the team's admins for more credits. One request per member and team every 10 minutes per process. */
export async function postOrgCreditRequest(request: Request, orgId: string): Promise<Response> {
  if (!billingEnabled()) return json({ error: "not_found" }, 404);
  const ctx = await requireOrgMember(request, orgId);
  if (!ctx.ok) return json({ error: ctx.error }, ctx.status);
  const { organizationId, userId } = ctx.actor;
  const key = organizationId + ":" + userId;
  const now = Date.now();
  if (now - (creditRequests.get(key) ?? -Infinity) < CREDIT_REQUEST_COOLDOWN_MS) return json({ error: "rate_limited" }, 429);
  // Taken before any await, so parallel requests send one email. Cleared below when nothing was sent.
  creditRequests.set(key, now);
  let sent: Awaited<ReturnType<typeof emailCreditRequest>> = null;
  try {
    const user = await database.query.user.findFirst({ where: { id: userId }, columns: { name: true, email: true } }).then((row) => row ?? null);
    sent = await emailCreditRequest(organizationId, user?.name.trim() || user?.email || "");
  } finally {
    if (!sent?.admins.length) creditRequests.delete(key);
  }
  if (sent === null) return json({ error: "email_unavailable" }, 503);
  if (sent.recipients === 0) return json({ error: "no_admin_email" }, 409);
  if (sent.admins.length === 0) return json({ error: "email_failed" }, 502);
  return json({ admins: sent.admins });
}
