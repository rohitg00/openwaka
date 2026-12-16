import { logEvent } from "../event-log";
import { transaction, db as database, grantStripeCredits, readCreditBalance, tables, type Database, type TopUpSource } from "@waka/db";
import { eq, sql } from "drizzle-orm";

import { MICROS_PER_CENT } from "@waka/db/credits";
import Stripe from "stripe";

import { findCurrentSubscription, getAutoTopUpPacks, isBillingCurrency, pixInvoiceSettings, stripeId, stripeRequest, subscriptionPaymentDetails, type BillingCurrency, type TopUpPack } from "./stripe";

const autoTopUpFields = {
  autoTopUpMode: true, autoTopUpAmountMicros: true, autoTopUpThresholdMicros: true, autoTopUpMonthlyLimitMicros: true,
} as const;
type AutoTopUpFields = Pick<typeof tables.organization.$inferSelect, keyof typeof autoTopUpFields>;
export type AutoTopUpSettings = { amountMicros: bigint; thresholdMicros: bigint; periodLimitMicros: bigint };
export type TopUpResult = { status: "paid"; limitLevel?: 80 | 100; credited?: bigint } | { status: "requires_action"; url: string };
/** A top-up grant this call wrote. Only its writer announces it, so a raced or repeated invoice.paid sends nothing. */
type TopUpGrant = { organizationId: string; credited: bigint; limitLevel?: 80 | 100 };

export const teamBillingTransaction = { timeout: 35_000 };

export class ActiveSubscriptionRequired extends Error {}
export class CardRequired extends Error {}
export class CardConsentRequired extends Error {}
export class InvalidAutoTopUpPack extends Error {}
export class TopUpLimitBelowPack extends Error {}
export class TopUpThresholdAtLeastPack extends Error {}

function autoTopUpSettings(org: AutoTopUpFields | null) {
  if (org?.autoTopUpAmountMicros == null || org.autoTopUpThresholdMicros == null || org.autoTopUpMonthlyLimitMicros == null) return null;
  return {
    mode: org.autoTopUpMode ?? "reminder",
    amountMicros: org.autoTopUpAmountMicros,
    thresholdMicros: org.autoTopUpThresholdMicros,
    periodLimitMicros: org.autoTopUpMonthlyLimitMicros,
  };
}

export async function configuredAutoTopUp(organizationId: string, db: Database = database) {
  const org = await db.query.organization.findFirst({ where: { id: organizationId }, columns: autoTopUpFields });
  return autoTopUpSettings(org ?? null);
}

export async function readAutoTopUpSettings(organizationId: string, packs: readonly TopUpPack[], card = false) {
  const settings = await configuredAutoTopUp(organizationId);
  if (!settings || (card && settings.mode !== "card") || !packs.some(({ amountMicros }) => amountMicros === settings.amountMicros.toString())) return null;
  return {
    amountMicros: settings.amountMicros.toString(),
    thresholdMicros: settings.thresholdMicros.toString(),
    periodLimitMicros: settings.periodLimitMicros.toString(),
  };
}

export function invoiceTopUpSource(invoice: Stripe.Invoice): TopUpSource | undefined {
  const kind = invoice.metadata?.waka_kind;
  if (kind === "top_up" || kind === "auto_top_up") return kind;
}

export async function readPeriodTopUpPaid(stripe: Stripe, customer: string, periodStart: Date | null, currency: BillingCurrency) {
  let automatic = BigInt(0);
  let total = BigInt(0);
  let creditMicros = BigInt(0);
  let lastAutomatic: Stripe.Invoice | undefined;
  if (!periodStart) return { automatic, total, creditMicros, lastAutomatic };
  const start = Math.floor(periodStart.getTime() / 1_000);
  for await (const invoice of stripe.invoices.list({ customer, status: "paid", created: { gte: start }, limit: 100 }, stripeRequest)) {
    const source = invoiceTopUpSource(invoice);
    if (!source || invoice.currency !== currency) continue;
    const paid = BigInt(invoice.subtotal) * MICROS_PER_CENT;
    total += paid;
    creditMicros += invoiceCreditValue(invoice) ?? BigInt(0);
    if (source === "auto_top_up") {
      automatic += paid;
      lastAutomatic ??= invoice; // Stripe lists invoices newest first.
    }
  }
  return { automatic, total, creditMicros, lastAutomatic };
}

export const teamBillingLockKey = (organizationId: string) => "waka:auto-top-up:" + organizationId;

export async function lockTeamBilling(db: Database, organizationId: string) {
  return db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${teamBillingLockKey(organizationId)}, 0))`);
}

async function tryLockTeamBilling(db: Database, organizationId: string): Promise<boolean> {
  const [row] = await db.execute<{ locked: boolean }>(sql`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${teamBillingLockKey(organizationId)}, 0)) AS locked
  `, "objects");
  return row?.locked === true;
}

export function updateAutoTopUp(db: Database, organizationId: string, settings: (AutoTopUpSettings & { mode: "card" | "reminder" }) | null) {
  return db.update(tables.organization).set({
      autoTopUpMode: settings?.mode ?? null,
      autoTopUpAmountMicros: settings?.amountMicros ?? null,
      autoTopUpThresholdMicros: settings?.thresholdMicros ?? null,
      autoTopUpMonthlyLimitMicros: settings?.periodLimitMicros ?? null,
    }).where(eq(tables.organization.id, organizationId)).then(({ rowCount }) => ({ count: rowCount ?? 0 }));
}

export async function saveAutoTopUpSettings(stripe: Stripe, organizationId: string, settings: AutoTopUpSettings | null, requestedMode?: "card" | "reminder") {
  if (settings && settings.thresholdMicros >= settings.amountMicros) throw new TopUpThresholdAtLeastPack();
  return transaction(async (db) => {
    await lockTeamBilling(db, organizationId);
    const mode = requestedMode ?? "card";
    if (settings) {
      const current = await findCurrentSubscription(organizationId, db);
      if (current?.status !== "active" || !current.stripeSubscriptionId) throw new ActiveSubscriptionRequired();
      const subscription = await stripe.subscriptions.retrieve(current.stripeSubscriptionId, { expand: ["default_payment_method"] }, stripeRequest);
      if (subscription.status !== "active" || !isBillingCurrency(subscription.currency)) throw new ActiveSubscriptionRequired();
      const pack = (await getAutoTopUpPacks(subscription.currency)).find(({ amountMicros }) => amountMicros === settings.amountMicros.toString());
      if (!pack) throw new InvalidAutoTopUpPack();
      if (settings.periodLimitMicros < BigInt(pack.priceCents) * MICROS_PER_CENT) throw new TopUpLimitBelowPack();
      const pix = (await subscriptionPaymentDetails(stripe, subscription)).type === "pix";
      if (pix !== (mode === "reminder")) throw new CardRequired();
      const org = await db.query.organization.findFirst({ where: { id: organizationId }, columns: autoTopUpFields }).then((row) => row ?? null);
      if (!requestedMode && org?.autoTopUpAmountMicros != null && org.autoTopUpMode !== "card") throw new CardConsentRequired();
      if (org?.autoTopUpMode === mode && org.autoTopUpAmountMicros === settings.amountMicros
        && org.autoTopUpThresholdMicros === settings.thresholdMicros
        && org.autoTopUpMonthlyLimitMicros === settings.periodLimitMicros) return false;
    }
    await updateAutoTopUp(db, organizationId, settings && { ...settings, mode });
    return Boolean(settings);
  }, teamBillingTransaction);
}

export function invoiceCreditValue(invoice: Stripe.Invoice): bigint | null {
  const amount = invoice.metadata?.amountMicros;
  if (!amount || !/^[1-9]\d{0,18}$/.test(amount)) return null;
  const value = BigInt(amount);
  return value <= BigInt("9223372036854775807") ? value : null;
}

export async function grantPaidTopUpInvoice(invoice: Stripe.Invoice, db: Database = database): Promise<TopUpGrant | undefined> {
  const source = invoiceTopUpSource(invoice);
  if (invoice.status !== "paid" || !isBillingCurrency(invoice.currency) || !source) return;
  const organizationId = invoice.metadata?.organizationId;
  const customerId = stripeId(invoice.customer);
  const value = invoiceCreditValue(invoice);
  if (!organizationId || !customerId || value === null) return;
  const org = await db.query.organization.findFirst({ where: { stripeCustomerId: customerId }, columns: { id: true } }).then((row) => row ?? null);
  if (org?.id !== organizationId) return;
  const paidAt = invoice.status_transitions?.paid_at;
  const inserted = await grantStripeCredits(organizationId, invoice.id, value, {
    source, createdAt: paidAt ? new Date(paidAt * 1_000) : undefined,
  }, db);
  // The payment response and invoice.paid can race. Only the writer of the grant announces the crossing.
  const { periodLimitMicros, priorSpendMicros } = invoice.metadata ?? {};
  if (!inserted) return;
  const grant: TopUpGrant = { organizationId, credited: value };
  if (source !== "auto_top_up" || !/^\d{1,19}$/.test(priorSpendMicros ?? "") || !/^[1-9]\d{0,18}$/.test(periodLimitMicros ?? "")) return grant;
  const limit = BigInt(periodLimitMicros);
  const before = BigInt(priorSpendMicros);
  const price = BigInt(invoice.subtotal) * MICROS_PER_CENT;
  const after = before + price;
  if (after + price > limit) return { ...grant, limitLevel: 100 };
  if (before * BigInt(5) < limit * BigInt(4) && after * BigInt(5) >= limit * BigInt(4)) return { ...grant, limitLevel: 80 };
  return grant;
}

export async function activeStripeSubscription(
  stripe: Stripe, subscriptionId: string, customerId: string,
): Promise<Stripe.Subscription & { currency: BillingCurrency }> {
  const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ["default_payment_method"] }, stripeRequest);
  if (sub.status !== "active" || !isBillingCurrency(sub.currency) || stripeId(sub.customer) !== customerId) throw new ActiveSubscriptionRequired();
  return { ...sub, currency: sub.currency };
}

function purchaseRequest(scope: string | undefined, step: string) {
  return scope ? { ...stripeRequest, idempotencyKey: `${scope}:${step}` } : stripeRequest;
}

export async function findRequestedTopUp(stripe: Stripe, customer: string, organizationId: string, requestId: string) {
  for await (const invoice of stripe.invoices.list({ customer, limit: 100 }, stripeRequest)) {
    const meta = invoice.metadata;
    if (meta?.waka_kind === "top_up" && meta.organizationId === organizationId && meta.waka_request_id === requestId) return invoice;
  }
}

export async function createPurchaseInvoice(
  stripe: Stripe,
  params: Stripe.InvoiceCreateParams,
  item: Omit<Stripe.InvoiceItemCreateParams, "invoice" | "customer">,
  scope?: string, draft?: Stripe.Invoice,
) {
  const invoice = draft ?? await stripe.invoices.create({ ...params, auto_advance: false, pending_invoice_items_behavior: "exclude" }, purchaseRequest(scope, "invoice"));
  try {
    if (!draft?.lines.data.length) {
      await stripe.invoiceItems.create({ ...item, invoice: invoice.id, customer: params.customer }, purchaseRequest(scope, "item"));
    }
  } catch (error) {
    if (!scope) await stripe.invoices.del(invoice.id, {}, stripeRequest).catch(() => undefined);
    throw error;
  }
  return stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false }, purchaseRequest(scope, "finalize"));
}

export async function* openPurchaseInvoices(stripe: Stripe, customer: string, kind: string) {
  for await (const invoice of stripe.invoices.list({ customer, status: "open", limit: 100 }, stripeRequest)) {
    if (invoice.metadata?.waka_kind === kind) yield invoice;
  }
}

export async function tryVoidInvoice(stripe: Stripe, invoiceId: string) {
  try {
    await stripe.invoices.voidInvoice(invoiceId, {}, stripeRequest);
    return true;
  } catch (error) {
    console.warn("[billing] Could not void invoice", invoiceId, error instanceof Error ? error.name : undefined);
    return false;
  }
}

export async function chargeTopUp(
  stripe: Stripe,
  input: { organizationId: string; subscriptionId: string; customerId: string; pack: TopUpPack; source: TopUpSource; reminder?: boolean; requestId?: string; draft?: Stripe.Invoice; budget?: { limit: bigint; spent: bigint } },
  db: Database = database,
  sub?: Stripe.Subscription & { currency: BillingCurrency },
): Promise<TopUpResult> {
  const { organizationId, subscriptionId, customerId, pack, source } = input;
  sub ??= await activeStripeSubscription(stripe, subscriptionId, customerId);
  const currency = sub.currency;
  const pix = input.reminder ?? (currency === "brl" && (await subscriptionPaymentDetails(stripe, sub)).type === "pix");
  let method = stripeId(sub.default_payment_method);
  if (!pix && !method) {
    const customer = await stripe.customers.retrieve(customerId, {}, stripeRequest);
    if (customer.deleted) throw new ActiveSubscriptionRequired();
    method = stripeId(customer.invoice_settings.default_payment_method);
  }
  const scope = input.requestId && `${organizationId}:${input.requestId}`;
  let invoice = await createPurchaseInvoice(stripe, {
    customer: customerId, currency,
    ...(pix ? {
      collection_method: "send_invoice", days_until_due: 7, payment_settings: pixInvoiceSettings(),
    } : { collection_method: "charge_automatically", default_payment_method: method }),
    metadata: {
      waka_kind: source, organizationId, amountMicros: pack.amountMicros,
      ...(input.requestId && { waka_request_id: input.requestId, waka_price_id: pack.priceId }),
      ...(input.budget && { periodLimitMicros: input.budget.limit.toString(), priorSpendMicros: input.budget.spent.toString() }),
    },
  }, { pricing: { price: pack.priceId }, description: "Waka credits" }, scope, input.draft);
  if (!pix && invoice.status === "open" && method) {
    try {
      invoice = await stripe.invoices.pay(invoice.id, { off_session: source === "auto_top_up" }, purchaseRequest(scope, "pay"));
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeCardError) &&
        !(error instanceof Stripe.errors.StripeError && error.code === "invoice_payment_intent_requires_action")) throw error;
    }
  }
  if (invoice.status === "paid") {
    const grant = await grantPaidTopUpInvoice(invoice, db);
    return grant ? { status: "paid", limitLevel: grant.limitLevel, credited: grant.credited } : { status: "paid" };
  }
  if (invoice.hosted_invoice_url) return { status: "requires_action", url: invoice.hosted_invoice_url };
  throw new Error("Stripe did not provide a hosted top-up invoice");
}

type AutoTopUpResult = (TopUpResult & { reminder: boolean }) | { status: "capped"; limitLevel: 100 };

export async function tryAutoTopUp(stripe: Stripe, organizationId: string, trigger: "spend" | "settings" = "spend"): Promise<AutoTopUpResult | undefined> {
  return transaction(async (db) => {
    if (trigger === "settings") await lockTeamBilling(db, organizationId);
    else if (!await tryLockTeamBilling(db, organizationId)) return;
    const org = await db.query.organization.findFirst({ where: { id: organizationId }, columns: { ...autoTopUpFields, stripeCustomerId: true } }).then((row) => row ?? null);
    const settings = autoTopUpSettings(org);
    if (!settings || !org?.stripeCustomerId) return;
    const sub = await findCurrentSubscription(organizationId, db);
    if (sub?.status !== "active" || !sub.stripeSubscriptionId || !sub.periodStart) return;
    if (await readCreditBalance(organizationId, db) > settings.thresholdMicros) return;

    try {
      const stripeSub = await activeStripeSubscription(stripe, sub.stripeSubscriptionId, org.stripeCustomerId);
      const currency = stripeSub.currency;
      const pack = (await getAutoTopUpPacks(currency)).find(({ amountMicros }) => amountMicros === settings.amountMicros.toString());
      if (!pack) return;
      const periodStart = stripeSub.items.data[0]?.current_period_start ?? Math.floor(sub.periodStart.getTime() / 1_000);
      const reminder = currency === "brl" && (await subscriptionPaymentDetails(stripe, stripeSub)).type === "pix";
      if (!reminder && settings.mode !== "card") return;
      const now = Math.floor(Date.now() / 1_000);
      let pending = false;
      for await (const invoice of openPurchaseInvoices(stripe, org.stripeCustomerId, "auto_top_up")) {
        const stale = invoice.currency !== currency || invoice.created < periodStart || (invoice.due_date != null && invoice.due_date <= now);
        if ((reminder && !stale) || !await tryVoidInvoice(stripe, invoice.id)) pending = true;
      }
      if (pending) return;
      // Count invoices paid before the open-invoice check, using Stripe's current period.
      const { automatic, lastAutomatic } = await readPeriodTopUpPaid(stripe, org.stripeCustomerId, new Date(periodStart * 1_000), currency);
      const price = BigInt(pack.priceCents) * MICROS_PER_CENT;
      const limit = settings.periodLimitMicros;
      const next = automatic + price;
      if (next > limit) {
        // The last paid pack already announced this cap. A changed budget or price can also block a new crossing.
        if (reminder || (lastAutomatic?.metadata?.periodLimitMicros === limit.toString() && lastAutomatic.subtotal === pack.priceCents)) return;
        return { status: "capped", limitLevel: 100 };
      }

      const result = await chargeTopUp(stripe, {
        organizationId, subscriptionId: sub.stripeSubscriptionId, customerId: org.stripeCustomerId, pack, source: "auto_top_up", reminder,
        budget: reminder ? undefined : { limit, spent: automatic },
      }, db, stripeSub);
      if (!reminder && result.status === "requires_action") {
        logEvent("billing.failed", { org_id: organizationId, reason: "auto_top_up_failed" }, "ERROR");
        await updateAutoTopUp(db, organizationId, null);
      }
      return { ...result, reminder };
    } catch (error) {
      if (error instanceof ActiveSubscriptionRequired) return;
      logEvent("billing.failed", { org_id: organizationId, reason: "auto_top_up_failed" }, "ERROR");
      throw error;
    }
  }, teamBillingTransaction);
}
