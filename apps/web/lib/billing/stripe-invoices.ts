import { logEvent } from "../event-log";
import { transaction, db, grantStripeCredits, requireRow, tables, whereSql } from "@waka/db";

import { and, eq, sql } from "drizzle-orm";

import { roundRatio } from "@waka/db/credits";
import type Stripe from "stripe";

import { emailBillingAdmins, notifyCreditsAdded } from "./billing-email";
import { notifyTeamAdmins } from "../notification-emails";
import { voidPixUpgrades } from "./pix-upgrades";
import { isBillingCurrency, planValueMicros, priceAmount, stripeId, stripeRequest } from "./stripe";
import { invoiceTopUpSource, lockTeamBilling, teamBillingTransaction, tryVoidInvoice, updateAutoTopUp } from "./top-ups";

const GRACE_SECONDS = 7 * 86_400;
const MAX_RENEWAL_GRACE_MICROS = BigInt(25_000_000); // $25 cap on unpaid renewal grace
const DISPUTE_RESOLVED_MERCHANT_WON = new Set<Stripe.Dispute.Status>(["won", "warning_closed"]);

const subscriptionReasons = new Set(["subscription_create", "subscription_cycle", "subscription_update"]);

/** Bounded temporary grace for an unpaid renewal invoice: 10% of full plan value, capped at $25 (minimum 1 micro for positive invoices). */
export function renewalGraceMicros(fullAmountMicros: bigint): bigint {
  if (fullAmountMicros <= BigInt(0)) return BigInt(0);
  const tenPercent = fullAmountMicros / BigInt(10);
  const capped = tenPercent < MAX_RENEWAL_GRACE_MICROS ? tenPercent : MAX_RENEWAL_GRACE_MICROS;
  return capped > BigInt(0) ? capped : BigInt(1);
}

export function addCalendarMonth(seconds: number): Date {
  const date = new Date(seconds * 1_000);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + 1, 1);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date;
}

export async function subscriptionInvoiceValue(stripe: Stripe, invoice: Stripe.Invoice, subscriptionId: string, preview = false) {
  const currency = invoice.currency;
  if (!isBillingCurrency(currency)) return;
  const lines = invoice.lines.has_more && !preview ? stripe.invoices.listLineItems(invoice.id, { limit: 100 }, stripeRequest) : invoice.lines.data;
  const amounts = new Map<string, bigint>();
  const expandedPrices = new Map<string, Stripe.Price>();
  let periodStart = Infinity;
  let periodEnd = 0;
  for await (const line of lines) {
    const parent = line.parent?.subscription_item_details ?? line.parent?.invoice_item_details;
    const lineSubscription = parent?.subscription ?? line.subscription;
    if (preview) {
      if (!parent?.proration) continue;
    } else if (stripeId(lineSubscription) !== subscriptionId) continue;
    periodStart = Math.min(periodStart, line.period.start);
    periodEnd = Math.max(periodEnd, line.period.end);
    const price = line.pricing?.price_details?.price;
    if (!price || line.amount === 0) continue;
    const priceId = typeof price === "string" ? price : price.id;
    if (typeof price !== "string") expandedPrices.set(priceId, price);
    amounts.set(priceId, (amounts.get(priceId) ?? BigInt(0)) + BigInt(line.amount));
  }
  if (!periodEnd) {
    console.warn("[billing] Subscription invoice has no subscription period", invoice.id);
    return;
  }

  // Add the signed fractions before rounding, including credits from the old plan on upgrades.
  let numerator = BigInt(0);
  let denominator = BigInt(1);
  for (const [priceId, amount] of amounts) {
    if (amount === BigInt(0)) continue;
    const expanded = expandedPrices.get(priceId);
    const hasAmounts = expanded?.currency_options
      || (expanded?.currency === currency && (currency === "usd" || expanded.metadata?.waka_value_usd !== undefined));
    const price = expanded && hasAmounts ? expanded
      : await stripe.prices.retrieve(priceId, { expand: ["currency_options"] }, stripeRequest);
    const value = planValueMicros(price);
    const cents = priceAmount(price, currency);
    if (value === null || cents == null || cents <= 0) {
      console.warn("[billing] Subscription invoice price has no usable credit value", invoice.id, priceId);
      return;
    }
    const unitAmount = BigInt(cents);
    numerator = numerator * unitAmount + value * amount * denominator;
    denominator *= unitAmount;
  }
  if (numerator <= BigInt(0)) return;
  const amountMicros = roundRatio(numerator, denominator);
  if (amountMicros > BigInt(0)) return { amountMicros, periodStart, periodEnd };
}

export async function handleSubscriptionInvoice(
  stripe: Stripe, invoice: Stripe.Invoice, event: "invoice.paid" | "invoice.finalized" | "invoice.payment_failed", eventCreated: number,
) {
  const cycle = invoice.billing_reason === "subscription_cycle";
  const paid = event === "invoice.paid";
  const failed = event === "invoice.payment_failed";
  const subscriptionId = stripeId(invoice.parent?.subscription_details?.subscription);
  const stripeCustomerId = stripeId(invoice.customer);
  if (!subscriptionId || !stripeCustomerId || (paid ? invoice.status !== "paid" : !cycle || !["open", "paid"].includes(invoice.status ?? ""))
    || !isBillingCurrency(invoice.currency) || !subscriptionReasons.has(invoice.billing_reason ?? "")) return;
  const organization = await db.query.organization.findFirst({ where: { stripeCustomerId }, columns: { id: true } }).then((row) => row ?? null);
  if (!organization) return;
  // A delayed failure for a paid or closed invoice cannot shorten its grant.
  if (failed) {
    const latest = await stripe.invoices.retrieve(invoice.id, {}, stripeRequest);
    if (latest.status === "paid") return grantPaidSubscriptionInvoice(stripe, latest);
    if (latest.status !== "open") return;
    logEvent("billing.failed", { org_id: organization.id, reason: "stripe_invoice_failed" }, "ERROR");
  }
  const value = await subscriptionInvoiceValue(stripe, invoice, subscriptionId);
  const finalized = event === "invoice.finalized";
  const live = finalized || failed ? await stripe.subscriptions.retrieve(subscriptionId, {}, stripeRequest) : null;
  // Unpaid renewal grace (both finalized and payment_failed) never stacks across open invoices on the same subscription.
  let allowUnpaidGrace = false;
  if ((finalized && live?.status === "active") || (failed && (live?.status === "active" || live?.status === "past_due"))) {
    allowUnpaidGrace = true;
    for await (const open of stripe.invoices.list({ subscription: subscriptionId, status: "open", limit: 2 }, stripeRequest)) {
      if (open.id === invoice.id) continue;
      allowUnpaidGrace = false;
      break;
    }
  }
  const deadline = new Date((eventCreated + GRACE_SECONDS) * 1_000);

  let credited = BigInt(0);
  const notify = await transaction(async (db) => {
    await lockTeamBilling(db, organization.id);
    const subscription = await db.query.subscription
      .findFirst({
        where: { stripeSubscriptionId: subscriptionId, referenceId: organization.id },
        columns: { status: true },
      })
      .then((row) => row ?? null);
    if (subscription?.status === "canceled") {
      if (paid) console.error("[billing] Manual refund required for a paid invoice on an ended subscription", invoice.id);
      return false;
    }
    if (!value || (finalized && live?.status !== "active")) return false;
    const normalExpiry = addCalendarMonth(value.periodEnd);
    const graceExpiry = deadline < normalExpiry ? deadline : normalExpiry;
    const graceAmount = renewalGraceMicros(value.amountMicros);

    const grant = await db.query.creditGrant.findFirst({ where: { stripeInvoiceId: invoice.id } }).then((row) => row ?? null);
    if (!grant) {
      if (!paid) {
        const latest = await stripe.invoices.retrieve(invoice.id, {}, stripeRequest);
        if (latest.status === "paid") {
          if (await grantStripeCredits(organization.id, invoice.id, value.amountMicros, {
            source: "subscription",
            expiresAt: normalExpiry,
            createdAt: new Date(value.periodStart * 1_000),
            unpaidGrace: false,
          }, db)) credited = value.amountMicros;
          return false;
        }
        if (latest.status !== "open" || !allowUnpaidGrace) return false;
        const activeGrace = await db.query.creditGrant
          .findFirst({
            where: {
              organizationId: organization.id,
              source: "subscription",
              unpaidGrace: true,
              expiresAt: { gt: new Date() },
            },
            columns: { id: true },
          })
          .then((row) => row ?? null);
        if (activeGrace) return false;
        await grantStripeCredits(organization.id, invoice.id, graceAmount, {
          source: "subscription",
          expiresAt: graceExpiry,
          createdAt: new Date(value.periodStart * 1_000),
          unpaidGrace: true,
        }, db);
        return failed && deadline < normalExpiry;
      }
      if (await grantStripeCredits(organization.id, invoice.id, value.amountMicros, {
        source: "subscription",
        expiresAt: normalExpiry,
        createdAt: new Date(value.periodStart * 1_000),
        unpaidGrace: false,
      }, db)) credited = value.amountMicros;
      return false;
    }
    if (grant.organizationId !== organization.id || grant.source !== "subscription") return false;
    if (paid) {
      if (grant.unpaidGrace) {
        // Top up by exact (full - actual grace) even if the team already exhausted the grace balance.
        const fullAmount = value.amountMicros > grant.amountMicros ? value.amountMicros : grant.amountMicros;
        const delta = fullAmount - grant.amountMicros;
        await db
          .update(tables.creditGrant)
          .set({
            amountMicros: fullAmount,
            remainingMicros: sql`least(${fullAmount}, ${tables.creditGrant.remainingMicros} + ${delta})`,
            expiresAt: normalExpiry,
            unpaidGrace: false,
          })
          .where(and(eq(tables.creditGrant.id, grant.id), eq(tables.creditGrant.unpaidGrace, true)))
          .returning()
          .then(([row]) => { if (row) credited = fullAmount; return row; });
        return false;
      }
      if (grant.remainingMicros === BigInt(0)) return false;
      await db
        .update(tables.creditGrant)
        .set({ expiresAt: normalExpiry })
        .where(eq(tables.creditGrant.id, grant.id))
        .returning()
        .then(([row]) => requireRow(row));
      return false;
    }
    // Unpaid renewal event on an existing grant: never extend the original grace deadline and never claw back legacy grants.
    if (grant.unpaidGrace) {
      if (grant.expiresAt && deadline < grant.expiresAt) {
        await db
          .update(tables.creditGrant)
          .set({ expiresAt: deadline })
          .where(eq(tables.creditGrant.id, grant.id))
          .returning()
          .then(([row]) => requireRow(row));
      }
      return failed;
    }
    if (grant.remainingMicros === BigInt(0)) return false;
    const shortened = failed && deadline < normalExpiry;
    if (shortened && grant.expiresAt && deadline < grant.expiresAt) {
      await db
        .update(tables.creditGrant)
        .set({ expiresAt: deadline })
        .where(eq(tables.creditGrant.id, grant.id))
        .returning()
        .then(([row]) => requireRow(row));
      return true;
    }
    return false;
  }, teamBillingTransaction);
  if (credited > BigInt(0)) await notifyCreditsAdded(organization.id, credited, "plan");
  if (finalized && live && invoice.currency === "brl") {
    const start = value?.periodStart ?? live.items.data[0]?.current_period_start;
    if (start != null) {
      await voidPixUpgrades(stripe, stripeCustomerId, (upgrade) =>
        upgrade.metadata?.subscriptionId === subscriptionId && Number(upgrade.metadata?.periodEnd) <= start)
        .catch(() => console.warn("[billing] Could not list Pix upgrade invoices at renewal", subscriptionId));
    }
  }
  if (notify) {
    // If payment raced the first read and committed before the failure, restore its expiry.
    const latest = await stripe.invoices.retrieve(invoice.id, {}, stripeRequest);
    if (latest.status === "paid") await grantPaidSubscriptionInvoice(stripe, latest);
    else if (latest.status === "open" && latest.hosted_invoice_url) {
      await emailBillingAdmins(organization.id, { invoiceUrl: latest.hosted_invoice_url, kind: "renewal" });
    }
  }
}

export async function grantPaidSubscriptionInvoice(stripe: Stripe, invoice: Stripe.Invoice) {
  await handleSubscriptionInvoice(stripe, invoice, "invoice.paid", invoice.created);
}

/** True for the first caller per subscription. The record outlives Stripe's three days of retries. */
async function claimEndedNotice(subscriptionId: string): Promise<boolean> {
  const prefix = "openwaka:subscription-ended";
  try {
    await db.execute(sql`DELETE FROM chat_state_cache WHERE key_prefix = ${prefix} AND expires_at <= now()`);
    const rows = await db.execute<{ cache_key: string }>(sql`
      INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at)
      VALUES (${prefix}, ${subscriptionId}, '1', now() + interval '30 days')
      ON CONFLICT (key_prefix, cache_key) DO NOTHING
      RETURNING cache_key
    `, "objects");
    return rows.length === 1;
  } catch {
    console.warn("[billing] Could not record the subscription end notice", subscriptionId);
    return false;
  }
}

export async function endSubscription(stripe: Stripe, subscription: Stripe.Subscription, eventCreated: number) {
  const stripeCustomerId = stripeId(subscription.customer);
  if (!stripeCustomerId) return;
  const org = await db.query.organization.findFirst({ where: { stripeCustomerId }, columns: { id: true } }).then((row) => row ?? null);
  if (!org) return;
  const purchasesToVoid: string[] = [];
  const endedAt = new Date((subscription.ended_at ?? eventCreated) * 1_000);
  const ended = await transaction(async (db) => {
    await lockTeamBilling(db, org.id);
    // A late deletion for a previous subscription should leave a replacement in place.
    let replacement = await db.query.subscription
      .findFirst({
        where: {
          referenceId: org.id,
          stripeSubscriptionId: { notIn: [subscription.id] },
          status: { notIn: ["canceled", "incomplete_expired"] },
        },
        columns: { periodStart: true },
      })
      .then((row) => row ?? null);
    if (!replacement) {
      // A replacement may already have paid before its subscription webhook arrives.
      for await (const live of stripe.subscriptions.list({ customer: stripeCustomerId, status: "all", limit: 100 }, stripeRequest)) {
        if (live.id === subscription.id || ["canceled", "incomplete_expired"].includes(live.status)) continue;
        const start = live.items.data[0]?.current_period_start;
        replacement = { periodStart: start ? new Date(start * 1_000) : null };
        break;
      }
    }
    if (!replacement) {
      await updateAutoTopUp(db, org.id, null);
      for await (const invoice of stripe.invoices.list({ customer: stripeCustomerId, status: "open", limit: 100 }, stripeRequest)) {
        if (invoiceTopUpSource(invoice)) purchasesToVoid.push(invoice.id);
      }
    }
    if (replacement && !replacement.periodStart) return false;
    await db
      .update(tables.creditGrant)
      .set({ expiresAt: endedAt })
      .where(
        whereSql("creditGrant", {
          organizationId: org.id,
          source: "subscription",
          expiresAt: { gt: endedAt },
          ...(replacement?.periodStart ? { createdAt: { lt: replacement.periodStart } } : {}),
        }),
      );
    return !replacement;
  }, teamBillingTransaction);

  // Keep the open-invoice pagination cursor valid until the listing is complete.
  const openInvoiceIds: string[] = [];
  try {
    for await (const invoice of stripe.invoices.list({ subscription: subscription.id, status: "open", limit: 100 }, stripeRequest)) {
      openInvoiceIds.push(invoice.id);
    }
  } catch {
    console.warn("[billing] Could not list open invoices after subscription end", subscription.id);
  }
  for (const invoiceId of openInvoiceIds) await tryVoidInvoice(stripe, invoiceId);

  if (subscription.currency === "brl") {
    await voidPixUpgrades(stripe, stripeCustomerId, (invoice) => invoice.metadata?.subscriptionId === subscription.id)
      .catch(() => console.warn("[billing] Could not list Pix upgrade invoices after subscription end", subscription.id));
  }
  for (const id of purchasesToVoid) await stripe.invoices.voidInvoice(id, {}, stripeRequest);
  // Last, after every step whose failure makes Stripe retry the event, and once per subscription for repeated events.
  if (ended && await claimEndedNotice(subscription.id)) await notifyTeamAdmins(org.id, (team) => ({ kind: "subscription_ended", team }));
}

type ReclaimCreditsResult =
  | { found: false; organizationId: string | null }
  | {
    found: true;
    organizationId: string;
    beforeRemainingMicros: bigint;
    afterRemainingMicros: bigint;
    reclaimedMicros: bigint;
  };

type PaidGracePromotion = {
  subscriptionId: string;
  amountMicros: bigint;
  expiresAt: Date;
};

async function loadPaidGracePromotion(stripe: Stripe, invoiceId: string): Promise<PaidGracePromotion | null> {
  const existing = await db.query.creditGrant
    .findFirst({ where: { stripeInvoiceId: invoiceId }, columns: { unpaidGrace: true, source: true } })
    .then((row) => row ?? null);
  if (!existing?.unpaidGrace || existing.source !== "subscription") return null;
  const invoice = await stripe.invoices.retrieve(invoiceId, {}, stripeRequest);
  if (invoice.status !== "paid") {
    throw new Error("Disputed or refunded grace invoice is not paid yet");
  }
  const subscriptionId = stripeId(invoice.parent?.subscription_details?.subscription);
  if (!subscriptionId) return null;
  const value = await subscriptionInvoiceValue(stripe, invoice, subscriptionId);
  if (!value) return null;
  return {
    subscriptionId,
    amountMicros: value.amountMicros,
    expiresAt: addCalendarMonth(value.periodEnd),
  };
}

async function reclaimInvoiceCredits(
  invoiceId: string,
  customer: string | undefined,
  refunded: bigint,
  total: bigint,
  { expireOnly = false, paidGrace = null }: { expireOnly?: boolean; paidGrace?: PaidGracePromotion | null } = {},
): Promise<ReclaimCreditsResult> {
  const organizationId = customer
    ? (await db.query.organization.findFirst({ where: { stripeCustomerId: customer }, columns: { id: true } }))?.id
    : (await db.query.creditGrant.findFirst({ where: { stripeInvoiceId: invoiceId }, columns: { organizationId: true } }))?.organizationId;
  if (!organizationId) return { found: false, organizationId: null };
  return transaction(async (tx) => {
    await lockTeamBilling(tx, organizationId);
    const grant = await tx.query.creditGrant.findFirst({
      where: { stripeInvoiceId: invoiceId, organizationId },
      columns: { id: true, source: true, amountMicros: true, remainingMicros: true, unpaidGrace: true },
    });
    if (!grant) return { found: false as const, organizationId };
    if (expireOnly) {
      // Uncollectible invoices can still be paid later; expiring hides unused credits until invoice.paid restores them.
      await tx.update(tables.creditGrant).set({
        expiresAt: sql`least(${tables.creditGrant.expiresAt}, now())`,
      }).where(eq(tables.creditGrant.id, grant.id));
      return {
        found: true as const,
        organizationId,
        beforeRemainingMicros: grant.remainingMicros,
        afterRemainingMicros: grant.remainingMicros,
        reclaimedMicros: BigInt(0),
      };
    }
    const full = refunded >= total;
    if (grant.unpaidGrace && grant.source === "subscription") {
      if (!full && !paidGrace) {
        throw new Error("Unpaid grace invoice requires paid settlement before partial reclaim");
      }
      const subscription = paidGrace
        ? await tx.query.subscription
          .findFirst({
            where: { stripeSubscriptionId: paidGrace.subscriptionId, referenceId: organizationId },
            columns: { status: true },
          })
          .then((row) => row ?? null)
        : null;
      const canPromote = Boolean(paidGrace && subscription?.status !== "canceled");
      if (canPromote && paidGrace) {
        // Atomically promote the paid grace grant to full plan value and apply the refund/dispute cap in one update
        // so out-of-order dispute/refund webhooks before invoice.paid never expose disputed credits or double-top-up.
        const fullAmount = paidGrace.amountMicros > grant.amountMicros ? paidGrace.amountMicros : grant.amountMicros;
        const delta = fullAmount - grant.amountMicros;
        const cap = full ? BigInt(0) : fullAmount * (total - refunded) / total;
        const promotedBefore = grant.remainingMicros + delta > fullAmount ? fullAmount : grant.remainingMicros + delta;
        const [updated] = await tx.update(tables.creditGrant).set({
          amountMicros: fullAmount,
          remainingMicros: full
            ? BigInt(0)
            : sql`least(least(${fullAmount}, ${tables.creditGrant.remainingMicros} + ${delta}), ${cap})`,
          expiresAt: full ? sql`least(${tables.creditGrant.expiresAt}, now())` : paidGrace.expiresAt,
          unpaidGrace: false,
        }).where(eq(tables.creditGrant.id, grant.id)).returning({ remainingMicros: tables.creditGrant.remainingMicros });
        const afterRemainingMicros = updated?.remainingMicros ?? promotedBefore;
        return {
          found: true as const,
          organizationId,
          beforeRemainingMicros: promotedBefore,
          afterRemainingMicros,
          reclaimedMicros: promotedBefore > afterRemainingMicros ? promotedBefore - afterRemainingMicros : BigInt(0),
        };
      }
    }
    const cap = full ? BigInt(0) : grant.amountMicros * (total - refunded) / total;
    // Clamp the live row so concurrent spending and older refund/dispute events can only reduce it.
    // On partial reclaim, leave expiresAt untouched to satisfy credit_grant_top_up_check (expiresAt IS NULL OR remainingMicros = 0).
    // On full reclaim or void, clear unpaidGrace so no later event can re-top-up the voided/refunded/disputed grant.
    const [updated] = await tx.update(tables.creditGrant).set({
      remainingMicros: sql`least(${tables.creditGrant.remainingMicros}, ${cap})`,
      ...(full && { expiresAt: sql`least(${tables.creditGrant.expiresAt}, now())`, unpaidGrace: false }),
    }).where(eq(tables.creditGrant.id, grant.id)).returning({ remainingMicros: tables.creditGrant.remainingMicros });
    const afterRemainingMicros = updated?.remainingMicros ?? grant.remainingMicros;
    return {
      found: true as const,
      organizationId,
      beforeRemainingMicros: grant.remainingMicros,
      afterRemainingMicros,
      reclaimedMicros: grant.remainingMicros > afterRemainingMicros ? grant.remainingMicros - afterRemainingMicros : BigInt(0),
    };
  }, teamBillingTransaction);
}

async function resolveChargeInvoiceId(stripe: Stripe, charge: Stripe.Charge): Promise<string | undefined> {
  let invoiceId = stripeId((charge as Stripe.Charge & { invoice?: string | Stripe.Invoice }).invoice);
  if (!invoiceId) {
    const intent = stripeId(charge.payment_intent);
    if (!intent) return undefined;
    const payments = await stripe.invoicePayments.list({ payment: { type: "payment_intent", payment_intent: intent }, limit: 1 }, stripeRequest);
    invoiceId = stripeId(payments.data[0]?.invoice);
  }
  return invoiceId;
}

export async function handleVoidedOrUncollectibleInvoice(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  eventType: "invoice.voided" | "invoice.marked_uncollectible",
) {
  if (eventType === "invoice.marked_uncollectible") {
    const latest = await stripe.invoices.retrieve(invoice.id, {}, stripeRequest);
    if (latest.status !== "uncollectible") return;
  }
  await reclaimInvoiceCredits(invoice.id, stripeId(invoice.customer), BigInt(1), BigInt(1), {
    expireOnly: eventType === "invoice.marked_uncollectible",
  });
}

export async function handleRefundedCharge(stripe: Stripe, charge: Stripe.Charge) {
  if (charge.amount <= 0 || charge.amount_refunded <= 0) return;
  const invoiceId = await resolveChargeInvoiceId(stripe, charge);
  if (!invoiceId) return;
  const paidGrace = await loadPaidGracePromotion(stripe, invoiceId);
  const result = await reclaimInvoiceCredits(invoiceId, stripeId(charge.customer), BigInt(charge.amount_refunded), BigInt(charge.amount), { paidGrace });
  if (result.found) return;
  // Stripe may deliver the refund before invoice.paid. Let it retry once the grant exists.
  const invoice = await stripe.invoices.retrieve(invoiceId, {}, stripeRequest);
  const customer = stripeId(invoice.customer);
  if (customer && (invoiceTopUpSource(invoice) || invoice.metadata?.waka_kind === "pix_upgrade" || subscriptionReasons.has(invoice.billing_reason ?? ""))
    && await db.query.organization.findFirst({ where: { stripeCustomerId: customer }, columns: { id: true } })) {
    throw new Error("Refunded invoice has no credit grant yet");
  }
}

export async function handleChargeDispute(
  stripe: Stripe,
  dispute: Stripe.Dispute,
  eventType: "charge.dispute.created" | "charge.dispute.funds_withdrawn" | "charge.dispute.closed",
) {
  const chargeId = stripeId(dispute.charge);
  if (!chargeId) return;
  const charge = await stripe.charges.retrieve(chargeId, {}, stripeRequest);
  if (charge.amount <= 0) return;
  const customer = stripeId(charge.customer);
  const invoiceId = await resolveChargeInvoiceId(stripe, charge);
  const org = customer
    ? await db.query.organization.findFirst({ where: { stripeCustomerId: customer }, columns: { id: true } }).then((row) => row ?? null)
    : null;

  const disputePage = await stripe.disputes.list({ charge: chargeId, limit: 100 }, stripeRequest);
  const byId = new Map<string, Stripe.Dispute>();
  for (const item of disputePage.data) byId.set(item.id, item);
  if (!byId.has(dispute.id)) byId.set(dispute.id, dispute);

  let disputedAmount = BigInt(0);
  let manualReviewRequired = Boolean(disputePage.has_more);
  if (eventType === "charge.dispute.closed" && DISPUTE_RESOLVED_MERCHANT_WON.has(dispute.status)) {
    // Never auto-regrant on won/warning_closed disputes; flag for manual operator review.
    manualReviewRequired = true;
  }

  const chargeCurrency = charge.currency?.toLowerCase() ?? "";
  const activeDisputeIds: string[] = [];
  for (const item of byId.values()) {
    if (DISPUTE_RESOLVED_MERCHANT_WON.has(item.status)) continue;
    activeDisputeIds.push(item.id);
    const itemCurrency = item.currency?.toLowerCase() ?? "";
    if (itemCurrency && chargeCurrency && itemCurrency !== chargeCurrency) {
      manualReviewRequired = true;
      continue;
    }
    if (item.amount > 0) disputedAmount += BigInt(item.amount);
  }

  const refundedAmount = BigInt(Math.max(0, charge.amount_refunded));
  const combinedReclaim = refundedAmount + disputedAmount;

  let reclaimResult: ReclaimCreditsResult = { found: false, organizationId: org?.id ?? null };
  if (invoiceId && combinedReclaim > BigInt(0)) {
    const paidGrace = await loadPaidGracePromotion(stripe, invoiceId);
    // Never pass expireOnly: proportional clamp respects credit_grant_top_up_check and prevents late invoice.paid restore.
    reclaimResult = await reclaimInvoiceCredits(invoiceId, customer, combinedReclaim, BigInt(charge.amount), { paidGrace });
    if (!reclaimResult.found) {
      const invoice = await stripe.invoices.retrieve(invoiceId, {}, stripeRequest);
      const invCustomer = stripeId(invoice.customer);
      if (invCustomer && (invoiceTopUpSource(invoice) || invoice.metadata?.waka_kind === "pix_upgrade" || subscriptionReasons.has(invoice.billing_reason ?? ""))
        && await db.query.organization.findFirst({ where: { stripeCustomerId: invCustomer }, columns: { id: true } })) {
        throw new Error("Disputed invoice has no credit grant yet");
      }
    }
  } else if (!invoiceId) {
    manualReviewRequired = true;
  }

  const resolvedOrgId = reclaimResult.organizationId ?? org?.id ?? null;
  if (resolvedOrgId) {
    logEvent("billing.failed", { org_id: resolvedOrgId, reason: "stripe_dispute" }, "ERROR");
  }
  console.warn(JSON.stringify({
    event: "waka.billing.stripe_dispute",
    eventType,
    orgId: resolvedOrgId,
    invoiceId: invoiceId ?? null,
    chargeId,
    disputeId: dispute.id,
    disputeStatus: dispute.status,
    activeDisputeIds,
    currency: charge.currency,
    chargeAmount: charge.amount,
    refundedAmount: charge.amount_refunded,
    disputedAmount: disputedAmount.toString(),
    beforeRemainingMicros: reclaimResult.found ? reclaimResult.beforeRemainingMicros.toString() : null,
    afterRemainingMicros: reclaimResult.found ? reclaimResult.afterRemainingMicros.toString() : null,
    reclaimedMicros: reclaimResult.found ? reclaimResult.reclaimedMicros.toString() : null,
    manualReviewRequired,
  }));
}
