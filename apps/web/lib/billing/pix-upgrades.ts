import { transaction, grantStripeCredits, requireRow, tables, type Database } from "@waka/db";
import { eq } from "drizzle-orm";

import type Stripe from "stripe";

import { findCurrentSubscription, pixInvoiceSettings, stripeId, stripeRequest } from "./stripe";
import { addCalendarMonth, subscriptionInvoiceValue } from "./stripe-invoices";
import { createPurchaseInvoice, invoiceCreditValue, lockTeamBilling, teamBillingTransaction, openPurchaseInvoices, tryVoidInvoice } from "./top-ups";

export const PIX_UPGRADE = "pix_upgrade";

export async function voidPixUpgrades(stripe: Stripe, customer: string, shouldVoid: (invoice: Stripe.Invoice) => boolean) {
  let pending: Stripe.Invoice | undefined;
  let failed: Stripe.Invoice | undefined;
  for await (const invoice of openPurchaseInvoices(stripe, customer, PIX_UPGRADE)) {
    if (!shouldVoid(invoice)) pending ??= invoice;
    else if (!await tryVoidInvoice(stripe, invoice.id)) failed ??= invoice;
  }
  return failed ?? pending;
}

function matchesPeriod(invoice: Stripe.Invoice, item: Stripe.SubscriptionItem) {
  return invoice.metadata?.periodStart === String(item.current_period_start)
    && invoice.metadata?.periodEnd === String(item.current_period_end);
}

function matchesPixUpgrade(invoice: Stripe.Invoice, subscriptionId: string, item: Stripe.SubscriptionItem) {
  return invoice.metadata?.subscriptionId === subscriptionId && matchesPeriod(invoice, item);
}

export async function startPixUpgrade(stripe: Stripe, organizationId: string, subscription: Stripe.Subscription, targetPrice: string) {
  const customer = stripeId(subscription.customer);
  const [item] = subscription.items.data;
  if (!customer || !item) throw new Error("Pix subscription is missing a customer or item");

  return transaction(async (db) => {
    await lockTeamBilling(db, organizationId);
    const live = await stripe.subscriptions.retrieve(subscription.id, {}, stripeRequest);
    const [current] = live.items.data;
    if (!current || live.status !== "active" || live.cancel_at || live.cancel_at_period_end
      || (current.price.id !== item.price.id && current.price.id !== targetPrice) || current.current_period_end !== item.current_period_end
      || current.current_period_start !== item.current_period_start) {
      return { status: "upgrade_pending" as const };
    }
    const shouldVoid = (invoice: Stripe.Invoice) => !matchesPixUpgrade(invoice, live.id, current)
      || invoice.metadata?.targetPrice !== targetPrice || invoice.metadata?.previousPrice !== item.price.id;
    const open = await voidPixUpgrades(stripe, customer, shouldVoid);
    for await (const paid of stripe.invoices.list({ customer, status: "paid", created: { gte: current.current_period_start }, limit: 100 }, stripeRequest)) {
      if (paid.metadata?.waka_kind === PIX_UPGRADE && paid.metadata.targetPrice === targetPrice && matchesPixUpgrade(paid, live.id, current)) {
        if (open && !shouldVoid(open)) await tryVoidInvoice(stripe, open.id);
        await applyLockedPixUpgrade(stripe, paid, db);
        return { status: "paid" as const };
      }
    }

    if (current.price.id === targetPrice) return { status: "upgrade_pending" as const };
    if (open) {
      if (shouldVoid(open)) return { status: "upgrade_pending" as const };
      if (!open.hosted_invoice_url) throw new Error("Stripe did not provide a hosted upgrade invoice");
      return { status: "requires_action" as const, url: open.hosted_invoice_url, redirect: true };
    }

    const now = Math.floor(Date.now() / 1_000);
    const preview = await stripe.invoices.createPreview({
      customer, subscription: subscription.id,
      subscription_details: {
        items: [{ id: item.id, price: targetPrice }], proration_behavior: "always_invoice", proration_date: now,
      },
    }, stripeRequest);
    // The preview also contains recurring charges in some billing modes. Bill only proration lines.
    if (preview.lines.has_more) throw new Error("Unexpected number of Pix upgrade invoice lines");
    const amount = preview.lines.data.reduce((sum, line) =>
      (line.parent?.subscription_item_details ?? line.parent?.invoice_item_details)?.proration ? sum + line.amount : sum, 0);
    const value = await subscriptionInvoiceValue(stripe, preview, subscription.id, true);
    if (amount <= 0) throw new Error("Pix upgrade has no payable proration");
    if (!value) throw new Error("Pix upgrade has no credit value");
    const invoice = await createPurchaseInvoice(stripe, {
      customer, currency: "brl", collection_method: "send_invoice", due_date: current.current_period_end,
      payment_settings: pixInvoiceSettings(),
      metadata: {
        waka_kind: PIX_UPGRADE, organizationId, subscriptionId: subscription.id, previousPrice: item.price.id, targetPrice,
        amountMicros: value.amountMicros.toString(), periodEnd: String(current.current_period_end),
        periodStart: String(current.current_period_start),
      },
    }, { amount, currency: "brl", description: "Waka plan upgrade (prorated)" });
    if (invoice.status === "paid") {
      await applyLockedPixUpgrade(stripe, invoice, db);
      return { status: "paid" as const };
    }
    if (!invoice.hosted_invoice_url) throw new Error("Stripe did not provide a hosted upgrade invoice");
    return { status: "requires_action" as const, url: invoice.hosted_invoice_url, redirect: true };
  }, teamBillingTransaction);
}

export async function applyPaidPixUpgrade(stripe: Stripe, invoice: Stripe.Invoice) {
  const organizationId = invoice.metadata?.organizationId;
  if (!organizationId) return;
  // Returns the credits granted when this call recorded the upgrade, so only one delivery announces it.
  return transaction(async (db) => {
    await lockTeamBilling(db, organizationId);
    return applyLockedPixUpgrade(stripe, invoice, db);
  }, teamBillingTransaction);
}

async function applyLockedPixUpgrade(stripe: Stripe, invoice: Stripe.Invoice, db: Database) {
  if (invoice.status !== "paid" || invoice.currency !== "brl") return;
  const { organizationId, subscriptionId, previousPrice, targetPrice } = invoice.metadata ?? {};
  const stripeCustomerId = stripeId(invoice.customer);
  const value = invoiceCreditValue(invoice);
  if (!stripeCustomerId || !organizationId || !subscriptionId || !targetPrice || !previousPrice || value === null) return;

  const org = await db.query.organization.findFirst({ where: { stripeCustomerId }, columns: { id: true } }).then((row) => row ?? null);
  if (org?.id !== organizationId) return;
  const recorded = await db.query.creditGrant.findFirst({ where: { stripeInvoiceId: invoice.id } }).then((row) => row ?? null);
  if (recorded) return;
  const current = await findCurrentSubscription(organizationId, db);
  if (current?.stripeSubscriptionId !== subscriptionId) {
    console.error("[billing] Manual refund required for paid Pix upgrade on an ended or superseded subscription", invoice.id);
    return;
  }
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {}, stripeRequest);
  const [item] = subscription.items.data;
  if (subscription.status === "canceled") {
    console.error("[billing] Manual refund required for paid Pix upgrade on an ended subscription", invoice.id);
    return;
  }
  if (item && !matchesPeriod(invoice, item)) {
    console.error("[billing] Manual refund required for paid Pix upgrade from an earlier billing period", invoice.id);
    return;
  }
  if (!item || stripeId(subscription.customer) !== stripeCustomerId
    || (item.price.id !== previousPrice && item.price.id !== targetPrice)) throw new Error("Paid Pix upgrade could not be applied");
  if (item.price.id === targetPrice && subscription.metadata?.waka_pix_upgrade_invoice !== invoice.id) {
    console.error("[billing] Manual refund required for a duplicate or unattributed paid Pix upgrade", invoice.id);
    return;
  }
  if (item.price.id === previousPrice) {
    const scheduleId = stripeId(subscription.schedule);
    if (scheduleId) {
      const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId, {}, stripeRequest);
      if (schedule.status === "active" && schedule.metadata?.source === "@better-auth/stripe") {
        await stripe.subscriptionSchedules.release(schedule.id, {}, stripeRequest);
      }
    }
    if (current.stripeScheduleId) {
      await db
        .update(tables.subscription)
        .set({ stripeScheduleId: null })
        .where(eq(tables.subscription.id, current.id))
        .returning()
        .then(([row]) => requireRow(row));
    }
    await stripe.subscriptions.update(subscription.id, {
      items: [{ id: item.id, price: targetPrice }], proration_behavior: "none",
      metadata: { waka_pix_upgrade_invoice: invoice.id },
    }, stripeRequest);
  }
  const inserted = await grantStripeCredits(organizationId, invoice.id, value, {
    source: "subscription", expiresAt: addCalendarMonth(item.current_period_end), createdAt: new Date(item.current_period_start * 1_000),
  }, db);
  return inserted ? value : undefined;
}
