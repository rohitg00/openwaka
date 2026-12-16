import { transaction, billingEnabled, db, requireRow, tables } from "@waka/db";
import { stripe } from "@better-auth/stripe";

import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import type Stripe from "stripe";

import { isOrgAdminRole } from "../api/org-role";
import { findCurrentSubscription, getStripeConnection, getStripePlans, getStripePluginPlans, isBillingCurrency, priceAmount, requestCurrency, stripeCheckoutParams, stripeId, stripeRequest, subscriptionPaymentDetails } from "../billing/stripe";
import { endSubscription, handleChargeDispute, handleRefundedCharge, handleSubscriptionInvoice, handleVoidedOrUncollectibleInvoice } from "../billing/stripe-invoices";
import { emailBillingAdmins, notifyCreditsAdded } from "../billing/billing-email";
import { capturePayment } from "../billing/payment-event";
import { applyPaidPixUpgrade, PIX_UPGRADE, startPixUpgrade, voidPixUpgrades } from "../billing/pix-upgrades";
import { grantPaidTopUpInvoice, invoiceTopUpSource, lockTeamBilling, teamBillingTransaction } from "../billing/top-ups";

export async function authorizeStripeReference(userId: string, referenceId: string, customerType: unknown) {
  if (customerType !== "organization") return false;
  const member = await db.query.member.findFirst({ where: { organizationId: referenceId, userId }, columns: { role: true } }).then((row) => row ?? null);
  return isOrgAdminRole(member?.role);
}

export function stripePlugins() {
  const connection = getStripeConnection();
  if (!connection) return [];
  const { stripe: stripeClient, webhookSecret } = connection;
  const plugin = stripe({
    stripeClient,
    stripeWebhookSecret: webhookSecret,
    createCustomerOnSignUp: false,
    organization: { enabled: true },
    subscription: {
      enabled: true,
      plans: getStripePluginPlans,
      authorizeReference: ({ user, referenceId }, ctx) =>
        authorizeStripeReference(user.id, referenceId, ctx.body?.customerType ?? ctx.query?.customerType),
      getCheckoutSessionParams: async (_data, request, ctx) => ({
        params: await stripeCheckoutParams(requestCurrency(ctx.headers ?? request?.headers)),
      }),
    },
    onEvent: async (event) => {
      if (event.type === "invoice.paid" || event.type === "invoice.finalized" || event.type === "invoice.payment_failed") {
        const invoice = event.data.object;
        if (event.type === "invoice.paid" && invoice.metadata?.waka_kind === PIX_UPGRADE) {
          const credited = await applyPaidPixUpgrade(stripeClient, invoice);
          if (credited && invoice.metadata?.organizationId) await notifyCreditsAdded(invoice.metadata.organizationId, credited, "plan");
        } else if (event.type === "invoice.paid" && invoiceTopUpSource(invoice)) {
          const grant = await grantPaidTopUpInvoice(invoice);
          if (grant) await notifyCreditsAdded(grant.organizationId, grant.credited, "top_up");
          if (grant?.limitLevel) await emailBillingAdmins(grant.organizationId, { limitLevel: grant.limitLevel });
        } else {
          await handleSubscriptionInvoice(stripeClient, invoice, event.type, event.created);
        }
        if (event.type === "invoice.paid") await capturePayment(invoice);
      }
      if (event.type === "charge.refunded") await handleRefundedCharge(stripeClient, event.data.object);
      if (event.type === "charge.dispute.created" || event.type === "charge.dispute.funds_withdrawn" || event.type === "charge.dispute.closed") {
        await handleChargeDispute(stripeClient, event.data.object, event.type);
      }
      if (event.type === "invoice.voided" || event.type === "invoice.marked_uncollectible") {
        await handleVoidedOrUncollectibleInvoice(stripeClient, event.data.object, event.type);
      }
      if (event.type === "customer.subscription.deleted") await endSubscription(stripeClient, event.data.object, event.created);
    },
  });

  // The plugin needs to read these fields internally, but only its Stripe flows may write them.
  const schema = plugin.schema;
  for (const model of ["organization", "user"] as const) {
    const field = schema?.[model]?.fields.stripeCustomerId;
    if (field) Object.assign(field, { input: false });
  }

  return [{
    ...plugin,
    hooks: {
      before: [{
        matcher: (ctx: { path?: string }) => Boolean(ctx.path?.startsWith("/subscription/") && ctx.path !== "/subscription/success"),
        handler: createAuthMiddleware(async (ctx) => {
          if (!billingEnabled()) throw new APIError("NOT_FOUND");
          // Better Auth skips authorizeReference for the signed-in user's personal subscription.
          if ((ctx.body?.customerType ?? ctx.query?.customerType) !== "organization") throw new APIError("FORBIDDEN");
          if (ctx.path === "/subscription/list") return;

          const session = await getSessionFromCtx(ctx);
          const referenceId = ctx.body?.referenceId ?? session?.session.activeOrganizationId;
          if (!session) throw new APIError("UNAUTHORIZED");
          if (typeof referenceId !== "string" || !await authorizeStripeReference(session.user.id, referenceId, "organization")) {
            throw new APIError("FORBIDDEN");
          }
          const cancel = ctx.path === "/subscription/cancel";
          if (ctx.path === "/subscription/billing-portal" || cancel) {
            const requestedSubscriptionId = cancel ? ctx.body?.subscriptionId : undefined;
            const current = typeof requestedSubscriptionId === "string" && requestedSubscriptionId
              ? await db.query.subscription
                .findFirst({
                  where: { referenceId, stripeSubscriptionId: requestedSubscriptionId },
                  columns: { stripeSubscriptionId: true },
                })
                .then((row) => row ?? null)
              : await findCurrentSubscription(referenceId);
            if (!current?.stripeSubscriptionId) return;
            const subscription = await stripeClient.subscriptions.retrieve(
              current.stripeSubscriptionId, { expand: ["default_payment_method"] }, stripeRequest,
            );
            if (subscription.currency !== "brl" || (await subscriptionPaymentDetails(stripeClient, subscription)).type !== "pix") return;
            if (cancel && !["active", "trialing"].includes(subscription.status)) {
              throw new APIError("BAD_REQUEST", { message: "Invalid subscription reference" });
            }
            const configuration = process.env.STRIPE_PIX_PORTAL_CONFIGURATION_ID?.trim();
            const customer = stripeId(subscription.customer);
            if (!configuration || !customer) throw new APIError("SERVICE_UNAVAILABLE", { message: "Pix billing portal is unavailable" });
            const returnUrl = ctx.body?.returnUrl ?? "/";
            if (typeof returnUrl !== "string" || !ctx.context.isTrustedOrigin(returnUrl, { allowRelativePaths: true })) {
              throw new APIError("FORBIDDEN", { message: "Invalid callback URL" });
            }
            const return_url = new URL(returnUrl, ctx.context.baseURL).href;
            const locale = typeof ctx.body?.locale === "string" ? ctx.body.locale.trim() : undefined;
            const { url } = await stripeClient.billingPortal.sessions.create({
              configuration,
              customer,
              return_url,
              locale: locale ? locale as Stripe.BillingPortal.SessionCreateParams.Locale : undefined,
              flow_data: cancel ? {
                type: "subscription_cancel",
                subscription_cancel: { subscription: subscription.id },
                after_completion: { type: "redirect", redirect: { return_url } },
              } : undefined,
            }, stripeRequest);
            return ctx.json({ url, redirect: !ctx.body?.disableRedirect });
          }
          if (ctx.path !== "/subscription/upgrade") return;

          const current = await findCurrentSubscription(referenceId);
          // Use Stripe's current price in case a previous update's webhook has yet to arrive.
          const subscription = current?.stripeSubscriptionId ? await stripeClient.subscriptions.retrieve(
            current.stripeSubscriptionId, { expand: ["default_payment_method", "items.data.price.currency_options"] }, stripeRequest,
          ) : null;
          const currency = subscription ? subscription.currency : requestCurrency(ctx.headers ?? ctx.request?.headers);
          if (!isBillingCurrency(currency)) throw new APIError("BAD_REQUEST", { message: "Unsupported subscription currency" });
          const plans = await getStripePlans(currency);
          const planName = ctx.body?.plan;
          const target = typeof planName === "string" && plans.find((plan) => plan.name.toLowerCase() === planName.toLowerCase());
          if (!target) throw new APIError("BAD_REQUEST", { message: "Unknown subscription plan" });

          if (ctx.body.subscriptionId && ctx.body.subscriptionId !== current?.stripeSubscriptionId) {
            throw new APIError("BAD_REQUEST", { message: "Invalid subscription reference" });
          }
          const body = {
            ...ctx.body,
            plan: target.name,
            referenceId,
            annual: false,
            seats: 1,
            scheduleAtPeriodEnd: false,
            subscriptionId: current?.stripeSubscriptionId ?? undefined,
          };
          if (!subscription) {
            const result = await transaction(async (db) => {
              await lockTeamBilling(db, referenceId);
              const org = await db.query.organization.findFirst({ where: { id: referenceId }, columns: { stripeCustomerId: true } }).then(requireRow);
              if (org.stripeCustomerId) {
                const customer = org.stripeCustomerId;
                // Expire older links first. If Checkout wins the race, expiry fails or the new subscription is already visible.
                for await (const checkout of stripeClient.checkout.sessions.list({ customer, status: "open", limit: 100 }, stripeRequest)) {
                  if (checkout.mode === "subscription" && checkout.client_reference_id === referenceId) {
                    await stripeClient.checkout.sessions.expire(checkout.id, {}, stripeRequest);
                  }
                }
                for await (const sub of stripeClient.subscriptions.list({ customer, status: "all", limit: 100 }, stripeRequest)) {
                  if (sub.metadata.referenceId === referenceId && !["canceled", "incomplete_expired"].includes(sub.status)) {
                    throw new APIError("CONFLICT", { message: "A subscription has already started. Refresh Billing." });
                  }
                }
              }
              // Better Auth creates the customer mapping and incomplete subscription on this connection.
              const adapter = drizzleAdapter(db, { provider: "pg", schema: tables })(ctx.context.options);
              return plugin.endpoints.upgradeSubscription({
                context: { ...ctx.context, adapter }, request: ctx.request, body,
                headers: ctx.headers ?? ctx.request?.headers ?? new Headers(),
              });
            }, teamBillingTransaction);
            return ctx.json(result);
          }
          if (current?.status !== "active" && current?.status !== "trialing") {
            throw new APIError("BAD_REQUEST", { message: "Resolve the subscription payment before changing plans" });
          }

          const [item] = subscription.items.data;
          const price = item ? priceAmount(item.price, currency) : null;
          if (!item || subscription.items.data.length !== 1 || price == null
            || (subscription.status !== "active" && subscription.status !== "trialing")
            || subscription.cancel_at || subscription.cancel_at_period_end || subscription.pending_update) {
            throw new APIError("BAD_REQUEST", { message: "This subscription cannot change plans yet" });
          }
          if (item.price.id === target.priceId) throw new APIError("BAD_REQUEST", { message: "Already subscribed to this plan" });
          const downgrade = target.priceCents < price;
          if (Boolean(ctx.body.scheduleAtPeriodEnd) !== downgrade) {
            throw new APIError("CONFLICT", { message: "The current plan changed. Review the change and try again" });
          }
          if (currency === "brl" && (await subscriptionPaymentDetails(stripeClient, subscription)).type === "pix") {
            if (!downgrade) {
              const result = await startPixUpgrade(stripeClient, referenceId, subscription, target.priceId);
              if (result.status === "upgrade_pending") throw new APIError("CONFLICT", { message: "A plan change is already pending" });
              if (result.status === "requires_action") return ctx.json(result);
              return ctx.json({ status: "paid", url: "/billing?plan=" + encodeURIComponent(target.name.toLowerCase()), redirect: true });
            }
            // The latest change wins: a downgrade voids any upgrade invoice still waiting for payment.
            if (await voidPixUpgrades(stripeClient, stripeId(subscription.customer)!, () => true)) {
              throw new APIError("CONFLICT", { message: "A plan change is already pending" });
            }
          }
          return { context: { body: {
            ...body,
            scheduleAtPeriodEnd: downgrade,
            returnUrl: downgrade ? body.returnUrl : "/billing?plan=" + encodeURIComponent(target.name.toLowerCase()),
          } } };
        }),
      }],
    },
  }];
}
