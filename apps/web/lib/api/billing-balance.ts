import type Stripe from "stripe";
import type { CreditUsageAlert } from "@waka/db/credits";

import { emailBillingAdmins, notifyCreditsAdded } from "../billing/billing-email";
import { findCurrentSubscription, getAutoTopUpPacks, getStripeConnection, isBillingCurrency, stripeRequest } from "../billing/stripe";
import { configuredAutoTopUp, tryAutoTopUp } from "../billing/top-ups";

export async function autoTopUpAndNotify(stripe: Stripe, organizationId: string, trigger: "settings" | "spend" = "spend") {
  const result = await tryAutoTopUp(stripe, organizationId, trigger);
  if (result?.status === "paid" && result.credited) await notifyCreditsAdded(organizationId, result.credited, "top_up");
  if (result?.status === "requires_action") await emailBillingAdmins(organizationId, { invoiceUrl: result.url, kind: result.reminder ? "reminder" : "automatic" });
  else if (result?.limitLevel) await emailBillingAdmins(organizationId, { limitLevel: result.limitLevel });
}

async function hasAutoTopUpPack(organizationId: string) {
  const stripe = getStripeConnection()?.stripe;
  if (!stripe) return false;
  const settings = await configuredAutoTopUp(organizationId);
  if (!settings) return false;
  const current = await findCurrentSubscription(organizationId);
  if (!current?.stripeSubscriptionId) return false;
  const { currency } = await stripe.subscriptions.retrieve(current.stripeSubscriptionId, {}, stripeRequest);
  return isBillingCurrency(currency) && (await getAutoTopUpPacks(currency)).some(pack => pack.amountMicros === settings.amountMicros.toString());
}

/**
 * What to do after a team's credit balance changed: email the administrators when usage crossed an alert level (a
 * team with an auto top-up pack is only told at 100%) and top up automatically when the settings call for it.
 * alertOnly sends the alert without topping up. Returns false when a step failed.
 */
export async function notifyCreditBalance(input: { organizationId: string; alert?: CreditUsageAlert; alertOnly?: boolean }): Promise<boolean> {
  const { organizationId, alert } = input;
  const tasks: Promise<unknown>[] = [];
  if (alert) {
    tasks.push((async () => {
      const suppress = alert.level !== 100 && await hasAutoTopUpPack(organizationId).catch(() => false);
      if (!suppress) await emailBillingAdmins(organizationId, alert);
    })());
  }
  const stripe = input.alertOnly ? undefined : getStripeConnection()?.stripe;
  if (stripe) tasks.push(autoTopUpAndNotify(stripe, organizationId));
  const results = await Promise.allSettled(tasks);
  if (results.some((result) => result.status === "rejected")) {
    console.error("[billing] Balance notification failed", organizationId);
    return false;
  }
  return true;
}
