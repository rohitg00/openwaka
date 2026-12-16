import { db, grantManualCredits, grantStripeCredits, readCreditBalance, requireRow, tables } from "@waka/db";
import { and, eq, inArray } from "drizzle-orm";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, type TestContext } from "node:test";
import { AUTO_TOP_UP_LIMITS, MICROS_PER_USD } from "@waka/db/credits";
import Stripe from "stripe";

import { captureEvents } from "../event-log-fixture";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import { notifyCreditBalance } from "../api/billing-balance";
import { getOrgBilling, postOrgCreditRequest, postOrgTopUp, putOrgAutoTopUp, type BillingReport } from "../api/billing";
import { setSessionResolverForTests } from "../auth/session-user";
import { resetAuthForTests } from "../auth/auth";
import { getAutoTopUpPacks, getStripeConnection, resetStripeForTests } from "./stripe";
import { readInvoiceHistory } from "./invoice-report";
import { chargeTopUp, lockTeamBilling, readAutoTopUpSettings, readPeriodTopUpPaid, tryAutoTopUp } from "./top-ups";

const organizations: string[] = [];
const users: string[] = [];
const secret = "whsec_top_up_fixture";
const activeSettings = { amountMicros: BigInt(10_000_000), thresholdMicros: BigInt(5_000_000), periodLimitMicros: BigInt(20_000_000) };
const pack = { name: "small", priceId: "price_small", amountMicros: "10000000", priceCents: 1250 };
// The largest pack is for one-time purchases only.
const largePack = { name: "large", priceId: "price_large", amountMicros: "100000000", priceCents: 12500 };
const baseUrl = "http://localhost:3000";

before(() => {
  process.env.BETTER_AUTH_SECRET = "local-test-secret-at-least-32-chars";
  process.env.BETTER_AUTH_URL = baseUrl;
  process.env.CHANNEL_SECRET_KEY = "billing-balance-test-secret";
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture";
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_API_URL = "http://127.0.0.1:1";
  process.env.WAKA_BILLING = "1";
  delete process.env.WAKA_ONE_TIME_TOP_UPS;
  process.env.RESEND_API_KEY = "re_test_fixture";
  process.env.RESEND_EMAIL_DOMAIN = "example.test";
  resetStripeForTests();
  resetAuthForTests();
});

after(async () => {
  await db.delete(tables.organization).where(inArray(tables.organization.id, organizations));
  await db.delete(tables.user).where(inArray(tables.user.id, users));
  await db.$client.end();
});

beforeEach((t) => {
  resetStripeForTests();
  resetAuthForTests();
  const stripe = getStripeConnection()!.stripe;
  if (!("mock" in t)) throw new Error("Billing fixtures require a test context");
  t.mock.method(stripe.prices, "list", async function* ({ type }: Stripe.PriceListParams) {
    if (type === "one_time") {
      yield {
        id: pack.priceId, active: true, lookup_key: "waka_topup_small", type: "one_time", currency: "usd",
        unit_amount: pack.priceCents, metadata: { waka_value_usd: "10" },
      };
      yield {
        id: largePack.priceId, active: true, lookup_key: "waka_topup_large", type: "one_time", currency: "usd",
        unit_amount: largePack.priceCents, metadata: { waka_value_usd: "100" },
      };
      yield {
        id: "price_brl_only", active: true, lookup_key: "waka_topup_brl", type: "one_time", currency: "brl",
        unit_amount: 9900, metadata: { waka_value_usd: "20" },
      };
    } else {
      yield {
        id: "price_basic", active: true, lookup_key: "waka_plan_basic", type: "recurring", currency: "usd", unit_amount: 2000,
        recurring: { interval: "month", interval_count: 1, usage_type: "licensed" }, metadata: { waka_value_usd: "25" },
      };
    }
  });
  t.mock.method(stripe.subscriptions, "retrieve", async () => ({ status: "active", currency: "usd", default_payment_method: { type: "card" } }));
  t.mock.method(stripe.invoices, "list", () => Object.assign(Promise.resolve({ data: [], has_more: false }), {
    async *[Symbol.asyncIterator]() {},
  }));
});

async function configure(orgId: string, settings = activeSettings) {
  await db.update(tables.organization).set({
    autoTopUpMode: "card", autoTopUpAmountMicros: settings.amountMicros,
    autoTopUpThresholdMicros: settings.thresholdMicros,
    autoTopUpMonthlyLimitMicros: settings.periodLimitMicros,
  }).where(eq(tables.organization.id, orgId)).returning().then(([row]) => requireRow(row));
}

async function team() {
  const organizationId = randomUUID();
  const customerId = "cus_" + organizationId;
  const subscriptionId = "sub_" + organizationId;
  organizations.push(organizationId);
  await db.insert(tables.organization).values({ id: organizationId, name: "Top-up team", slug: organizationId, stripeCustomerId: customerId });
  await db.insert(tables.subscription).values({
    id: subscriptionId, stripeCustomerId: customerId, stripeSubscriptionId: subscriptionId,
    referenceId: organizationId, plan: "basic", status: "active", periodStart: new Date(Date.now() - 86_400_000),
  });
  return { organizationId, customerId, subscriptionId };
}

function stubPayment(t: TestContext, org: Awaited<ReturnType<typeof team>>, source: "top_up" | "auto_top_up", options: {
  fail?: boolean; losePaidResponse?: boolean; customerDefault?: boolean; zeroPaid?: boolean;
} = {}) {
  const stripe = getStripeConnection()!.stripe;
  const method = options.customerDefault ? "pm_customer" : "pm_subscription";
  const metadata: Record<string, string> = {
    waka_kind: source, organizationId: org.organizationId,
    amountMicros: pack.amountMicros,
  };
  const invoice = {
    id: "in_" + randomUUID(), object: "invoice", currency: "usd", metadata, customer: org.customerId,
    hosted_invoice_url: "https://invoice.stripe.com/test", created: Math.floor(Date.now() / 1_000),
  };
  const invoiceAt = (status: Stripe.Invoice.Status) => ({
    ...invoice, metadata: { ...invoice.metadata }, status, subtotal: pack.priceCents, amount_paid: status === "paid" && !options.zeroPaid ? pack.priceCents : 0,
    status_transitions: { paid_at: status === "paid" ? Math.floor(Date.now() / 1_000) : null },
  });
  const paid: ReturnType<typeof invoiceAt>[] = [];
  const open: ReturnType<typeof invoiceAt>[] = [];
  t.mock.method(stripe.invoices, "list", async function* ({ status, created }: Stripe.InvoiceListParams) {
    if (!status) yield* [...paid, ...open];
    else if (status === "paid") {
      assert.equal(typeof created, "object");
      yield* paid.filter((invoice) => invoice.created >= (typeof created === "object" ? created.gte ?? 0 : 0)).reverse();
    } else if (status === "open") yield* open.filter((invoice) => invoice.status === "open");
  });
  const calls: string[] = [];
  t.mock.method(stripe.subscriptions, "retrieve", async (id: string) => {
    assert.equal(id, org.subscriptionId);
    calls.push("subscription");
    return { status: "active", currency: "usd", customer: org.customerId, default_payment_method: options.customerDefault ? null : { id: method, type: "card" }, items: { data: [] } };
  });
  t.mock.method(stripe.customers, "retrieve", async (id: string) => {
    assert.equal(id, org.customerId);
    calls.push("customer");
    return { invoice_settings: { default_payment_method: method } };
  });
  t.mock.method(stripe.invoices, "create", async (params: Stripe.InvoiceCreateParams) => {
    calls.push("invoice");
    if (params.metadata && params.metadata.waka_request_id) Object.assign(metadata, { waka_request_id: params.metadata.waka_request_id, waka_price_id: params.metadata.waka_price_id });
    if (source === "auto_top_up" && params.metadata && params.metadata.periodLimitMicros !== undefined) {
      const { periodLimitMicros, priorSpendMicros } = params.metadata;
      assert.match(String(periodLimitMicros), /^[1-9]\d*$/);
      assert.match(String(priorSpendMicros), /^\d+$/);
      Object.assign(metadata, { periodLimitMicros, priorSpendMicros });
    }
    assert.deepEqual(params, {
      customer: org.customerId, currency: "usd", collection_method: "charge_automatically", auto_advance: false,
      pending_invoice_items_behavior: "exclude", default_payment_method: method, metadata,
    });
    invoice.id = "in_" + randomUUID();
    return invoiceAt("draft");
  });
  t.mock.method(stripe.invoiceItems, "create", async (params: Stripe.InvoiceItemCreateParams) => {
    calls.push("line");
    assert.deepEqual(params, { customer: org.customerId, invoice: invoice.id, pricing: { price: pack.priceId }, description: "Waka credits" });
    return {};
  });
  t.mock.method(stripe.invoices, "finalizeInvoice", async (id: string, params: Stripe.InvoiceFinalizeInvoiceParams) => {
    calls.push("finalize");
    assert.equal(id, invoice.id);
    assert.deepEqual(params, { auto_advance: false });
    const finalized = invoiceAt("open");
    open.push(finalized);
    return finalized;
  });
  t.mock.method(stripe.invoices, "pay", async (id: string, params: Stripe.InvoicePayParams) => {
    calls.push("pay");
    assert.equal(id, invoice.id);
    assert.deepEqual(params, { off_session: source === "auto_top_up" });
    if (options.fail) throw new Stripe.errors.StripeCardError({ type: "card_error", code: "card_declined", message: "Declined" });
    const payment = invoiceAt("paid");
    open.splice(open.findIndex((row) => row.id === id), 1);
    paid.push(payment);
    if (options.losePaidResponse) throw new Error("Payment response lost");
    return payment;
  });
  return { stripe, invoiceAt, calls, paid, open };
}

async function notify(organizationId: string, extra: { alert?: { level: 70 | 90 | 100; remainingMicros: string }; alertOnly?: boolean } = {}) {
  return { status: (await notifyCreditBalance({ organizationId, ...extra })) ? 200 : 503 };
}

function putSettings(organizationId: string, settings: object) {
  return putOrgAutoTopUp(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing/auto-top-up", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(settings),
  }), organizationId);
}

async function memberOf(organizationId: string, role: "admin" | "member") {
  const userId = randomUUID();
  users.push(userId);
  await db.insert(tables.user).values({ id: userId, name: role, email: userId + "@example.test" });
  await db.insert(tables.member).values({ id: randomUUID(), organizationId, userId, role });
  return userId;
}

it("evaluates changed settings immediately and charges once for concurrent identical saves", async (t) => {
  const org = await team();
  const { organizationId } = org;
  const admin = await memberOf(organizationId, "admin");
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());
  const { calls } = stubPayment(t, org, "auto_top_up");
  const paidCount = () => calls.filter((call) => call === "pay").length;
  const settings = { amountMicros: "10000000", thresholdMicros: "5000000", periodLimitMicros: "12500000" };
  assert.equal((await putSettings(organizationId, settings)).status, 200);
  assert.equal(paidCount(), 0, "the untouched starter grant is above the threshold");
  assert.equal((await putSettings(organizationId, { off: true })).status, 200);
  await db.update(tables.creditGrant).set({ remainingMicros: BigInt(0) }).where(eq(tables.creditGrant.organizationId, organizationId));
  assert.equal((await putSettings(organizationId, settings)).status, 200);
  assert.equal(paidCount(), 1, "enabling while below threshold charges immediately");
  await db.update(tables.creditGrant).set({ remainingMicros: BigInt(0) }).where(eq(tables.creditGrant.organizationId, organizationId));
  const raised = { ...settings, periodLimitMicros: "30000000" };
  // Either save can win the settings update.
  const saves = await Promise.all([putSettings(organizationId, raised), putSettings(organizationId, raised)]);
  for (const save of saves) assert.equal(save.status, 200);
  assert.equal(paidCount(), 2, "raising the exhausted limit triggers a single purchase");
  assert.equal(await readCreditBalance(organizationId), BigInt(10_000_000));
});

it("reports balances, runway and period spending with role-scoped fields", async (t) => {
  const { organizationId, subscriptionId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const member = await memberOf(organizationId, "member");
  const env = { WAKA_SALES_URL: "https://example.test/sales", WAKA_ONE_TIME_TOP_UPS: "1", WAKA_CREDIT_MARKUP: "1.25" };
  Object.assign(process.env, env);
  t.after(() => {
    setSessionResolverForTests();
    for (const key of Object.keys(env)) delete process.env[key];
  });
  const request = new Request(baseUrl + "/api/orgs/" + organizationId + "/billing");
  const read = async (id: string): Promise<BillingReport> => {
    setSessionResolverForTests(async () => id);
    const response = await getOrgBilling(request, organizationId);
    assert.equal(response.status, 200);
    return response.json();
  };

  const free = await read(member);
  assert.deepEqual(free, {
    balanceMicros: "25000000", periodMicros: "25000000",
    breakdown: { rolledOverMicros: "0", planMicros: "0", topUpMicros: "0", freeMicros: "25000000" },
    freeExpiresAt: null,
    runway: { dailyMicros: "0", runOutAt: null },
    subscription: {
      plan: "basic", status: "active", periodEnd: null, cancelAt: null,
      price: { priceCents: 2000, valueMicros: "25000000", currency: "usd" },
    },
  });
  const now = Date.now();
  for (const [source, amount, remaining, created, expires] of [
    ["subscription", 12, 3, -72, 24],
    ["subscription", 24, 7, -48, 48],
    ["subscription", 45, 9, -31, -1],
    ["top_up", 10, 5, -25, null],
    ["top_up", 25, 6, -20, null],
    ["auto_top_up", 10, 0, -12, null],
    ["manual", 2, 1, -3, null],
  ] as const) {
    await db.insert(tables.creditGrant).values({
      organizationId, source, amountMicros: BigInt(amount) * MICROS_PER_USD, remainingMicros: BigInt(remaining) * MICROS_PER_USD,
      stripeInvoiceId: source === "manual" ? null : "in_" + randomUUID(),
      createdAt: new Date(now + created * 3_600_000), expiresAt: expires === null ? null : new Date(now + expires * 3_600_000),
    });
  }
  const chat = await db
    .insert(tables.chat)
    .values({ organizationId, channelId: randomUUID(), platform: "whatsapp", chatType: "p2p" })
    .returning()
    .then(([row]) => requireRow(row));
  const turnId = randomUUID();
  const fields = { turnId, organizationId, chatId: chat.id, parts: [], createdAt: new Date(now - 86_400_000) };
  await db.insert(tables.message).values({ ...fields, id: turnId, role: "user" });
  await db.insert(tables.message).values([
    { ...fields, id: randomUUID(), role: "assistant", status: "done", costMicrosUsd: 5_600_000, finishedAt: new Date(now) },
    { ...fields, id: randomUUID(), role: "assistant", status: "done", costMicrosUsd: 9_000_000, finishedAt: fields.createdAt,
      createdAt: new Date(now - 8 * 86_400_000) },
  ]);

  const report = await read(admin);
  const { stripe, grants, ...balance } = report;
  assert.deepEqual(balance.breakdown, { rolledOverMicros: "3000000", planMicros: "7000000", topUpMicros: "11000000", freeMicros: "26000000" });
  assert.equal(Object.values(balance.breakdown).reduce((sum, part) => sum + BigInt(part), BigInt(0)).toString(), balance.balanceMicros);
  assert.equal(balance.periodMicros, "24000000");
  assert.equal(balance.runway.dailyMicros, "1000000");
  assert.ok(Math.abs(Date.parse(balance.runway.runOutAt!) - (now + 47 * 86_400_000)) < 10_000);
  assert.equal(stripe?.cycleTopUpPaidMicros, "0");
  assert.equal(stripe?.autoTopUp?.settings, null);
  assert.equal(stripe?.paymentMethod, "card");
  assert.equal(stripe?.salesUrl, env.WAKA_SALES_URL);
  assert.equal(grants?.length, 6);
  const memberReport = await read(member);
  assert.deepEqual({ ...memberReport, runway: { ...memberReport.runway, runOutAt: balance.runway.runOutAt } }, {
    ...balance, subscription: { ...balance.subscription, price: { priceCents: 2000, valueMicros: "25000000", currency: "usd" } },
  });
  assert.equal((await postOrgTopUp(request, organizationId)).status, 403);
  assert.equal((await putSettings(organizationId, { off: true })).status, 403);
  await db
    .update(tables.subscription)
    .set({ periodStart: new Date(now - 1_000) })
    .where(eq(tables.subscription.id, subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  delete process.env.WAKA_SALES_URL;
  const renewed = (await read(admin)).stripe;
  assert.equal(renewed?.cycleTopUpPaidMicros, "0");
  assert.equal(renewed?.autoTopUp?.periodAutoTopUpMicros, "0");
  assert.equal(renewed?.salesUrl, undefined);
});

async function webhook(stripe: Stripe, type: string, object: object) {
  const payload = JSON.stringify({ id: "evt_" + randomUUID(), type, created: Math.floor(Date.now() / 1_000), data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return authPost(new Request(baseUrl + "/api/auth/stripe/webhook", {
    method: "POST", body: payload, headers: { "content-type": "application/json", "stripe-signature": signature },
  }));
}

it("validates automatic top-up limits and round-trips exact micro-USD through the API", async (t) => {
  const { organizationId } = await team();
  const userId = randomUUID();
  users.push(userId);
  await db.insert(tables.user).values({ id: userId, name: "Admin", email: userId + "@example.test" });
  await db.insert(tables.member).values({ id: randomUUID(), organizationId, userId, role: "admin" });
  setSessionResolverForTests(async () => userId);
  t.after(() => setSessionResolverForTests());

  const { maxThresholdUsd, maxPeriodMoney } = AUTO_TOP_UP_LIMITS;
  const threshold = maxThresholdUsd * MICROS_PER_USD;
  const periodLimit = maxPeriodMoney * MICROS_PER_USD;
  const floor = { amountMicros: pack.amountMicros, thresholdMicros: "0", periodLimitMicros: "12500000" };
  const ceiling = { ...floor, thresholdMicros: (BigInt(pack.amountMicros) - BigInt(1)).toString(), periodLimitMicros: periodLimit.toString() };
  const save = (settings: object) => putOrgAutoTopUp(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing/auto-top-up", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(settings),
  }), organizationId);

  await grantManualCredits(organizationId, threshold + BigInt(1));
  for (const settings of [floor, ceiling, { ...ceiling, thresholdMicros: "2500001" }]) {
    assert.equal((await save(settings)).status, 200);
    assert.deepEqual(await readAutoTopUpSettings(organizationId, await getAutoTopUpPacks("usd")), settings);
  }
  for (const settings of [
    { ...floor, amountMicros: "9999999" },
    { ...ceiling, thresholdMicros: (threshold + BigInt(1)).toString() },
    { ...ceiling, periodLimitMicros: (periodLimit + BigInt(1)).toString() },
    { ...floor, thresholdMicros: "-1" },
    { ...floor, periodLimitMicros: "12500001" },
  ]) {
    assert.equal((await save(settings)).status, 400);
  }
  const below = await save({ ...floor, periodLimitMicros: "12490000" });
  assert.equal(below.status, 400);
  assert.equal((await below.json()).message, "The billing-period limit must cover at least one top-up");
  for (const thresholdMicros of [pack.amountMicros, threshold.toString()]) {
    const invalid = await save({ ...floor, thresholdMicros });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "threshold_at_least_pack", message: "The auto top-up threshold must be less than the top-up pack" });
  }
  assert.equal((await readAutoTopUpSettings(organizationId, await getAutoTopUpPacks("usd")))?.thresholdMicros, "2500001");
  assert.equal((await save({ off: true })).status, 200);
  assert.equal(await readAutoTopUpSettings(organizationId, await getAutoTopUpPacks("usd")), null);
});

it("gates one-time purchases and grants the pack value once after signed redelivery while off", async (t) => {
  const org = await team();
  const userId = randomUUID();
  users.push(userId);
  await db.insert(tables.user).values({ id: userId, name: "Admin", email: userId + "@example.test" });
  await db.insert(tables.member).values({ id: randomUUID(), organizationId: org.organizationId, userId, role: "admin" });
  setSessionResolverForTests(async () => userId);
  t.after(() => setSessionResolverForTests());
  const buy = (amountMicros = activeSettings.amountMicros.toString()) => postOrgTopUp(new Request(baseUrl + "/api/orgs/" + org.organizationId + "/billing/top-up", {
    method: "POST", headers: { "content-type": "application/json", "x-vercel-ip-country": "BR" },
    body: JSON.stringify({ amountMicros }),
  }), org.organizationId);
  const { stripe, invoiceAt, calls } = stubPayment(t, org, "top_up");
  assert.equal((await buy()).status, 404);
  assert.deepEqual(calls, []);
  process.env.WAKA_ONE_TIME_TOP_UPS = "1";
  try {
    assert.equal((await buy("20000000")).status, 400);
    assert.deepEqual(calls.splice(0), ["subscription"]);
    const response = await buy();
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { status: "paid" });
  } finally {
    delete process.env.WAKA_ONE_TIME_TOP_UPS;
  }
  assert.equal(await readCreditBalance(org.organizationId), BigInt(10_000_000));
  const invoice = invoiceAt("paid");
  for (const response of await Promise.all([webhook(stripe, "invoice.paid", invoice), webhook(stripe, "invoice.paid", invoice)])) {
    assert.equal(response.status, 200, await response.text());
  }
  const grants = await db.query.creditGrant.findMany({ where: { stripeInvoiceId: invoice.id } });
  assert.equal(grants.length, 1);
  assert.equal(grants[0]!.source, "top_up");
  assert.equal(grants[0]!.expiresAt, null);
  assert.equal(await readCreditBalance(org.organizationId), BigInt(10_000_000));
  assert.deepEqual(calls, ["subscription", "invoice", "line", "finalize", "pay"]);
});

for (const source of ["top_up", "auto_top_up"] as const) {
  it(`grants the ${source} pack value when a customer balance pays the invoice`, async (t) => {
    const org = await team();
    const { stripe } = stubPayment(t, org, source, { zeroPaid: true });
    assert.equal((await chargeTopUp(stripe, { ...org, pack, source })).status, "paid");
    assert.equal(await readCreditBalance(org.organizationId), BigInt(10_000_000));
  });
}

it("uses the customer default when the subscription has no payment method", async (t) => {
  const org = await team();
  const { stripe, calls } = stubPayment(t, org, "top_up", { customerDefault: true });
  assert.equal((await chargeTopUp(stripe, { ...org, pack, source: "top_up" })).status, "paid");
  assert.deepEqual(calls, ["subscription", "customer", "invoice", "line", "finalize", "pay"]);
});

for (const scenario of ["off", "past_due", "above threshold"] as const) {
  it(`skips an automatic purchase when ${scenario}`, async (t) => {
    const { organizationId, subscriptionId } = await team();
    const stripe = getStripeConnection()!.stripe;
    const retrieve = t.mock.method(stripe.subscriptions, "retrieve", () => assert.fail("Stripe was called"));
    if (scenario !== "off") await configure(organizationId);
    if (scenario === "past_due") await db
      .update(tables.subscription)
      .set({ status: "past_due" })
      .where(eq(tables.subscription.id, subscriptionId))
      .returning()
      .then(([row]) => requireRow(row));
    if (scenario === "above threshold") await grantManualCredits(organizationId, BigInt(6_000_000));
    assert.equal((await notify(organizationId)).status, 200);
    assert.equal(retrieve.mock.callCount(), 0);
  });
}

it("skips a spend trigger while another transaction holds the billing lock", async (t) => {
  const org = await team();
  await configure(org.organizationId);
  const { stripe, calls } = stubPayment(t, org, "auto_top_up");
  await db.transaction(async tx => {
    await lockTeamBilling(tx, org.organizationId);
    assert.equal(await tryAutoTopUp(stripe, org.organizationId), undefined);
    assert.deepEqual(calls, []);
  });
  assert.equal((await tryAutoTopUp(stripe, org.organizationId))?.status, "paid");
});

it("emails billing admins at 80% and when the next pack no longer fits", async (t) => {
  const org = await team();
  const admin = await memberOf(org.organizationId, "admin");
  await db.update(tables.user).set({ emailVerified: true }).where(eq(tables.user.id, admin));
  const limit = BigInt(62_500_000); // Five packs at 12.50 each.
  await configure(org.organizationId, { ...activeSettings, periodLimitMicros: limit });
  const { calls } = stubPayment(t, org, "auto_top_up");
  const subjects: string[] = [];
  let receipts = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const mail = JSON.parse(String(init.body));
    assert.deepEqual(mail.to, [admin + "@example.test"]);
    assert.match(mail.text, /Top-up team/);
    if (mail.subject === "Payment received: Waka credits added") receipts++;
    else subjects.push(mail.subject);
    return new Response();
  });
  for (let n = 1; n <= 6; n++) {
    await db.update(tables.creditGrant).set({ remainingMicros: BigInt(0) }).where(eq(tables.creditGrant.organizationId, org.organizationId));
    assert.equal((await notify(org.organizationId)).status, 200);
    assert.equal(subjects.length, n < 4 ? 0 : Math.min(n - 3, 2));
  }
  assert.deepEqual(subjects, ["80% of your automatic top-up budget used", "Automatic top-up has reached its billing-period limit"]);
  assert.equal(calls.filter(call => call === "pay").length, 5);
  assert.equal(receipts, 5, "each paid automatic top-up tells the admins once");

  // A lower budget can already be exhausted without another paid invoice.
  await configure(org.organizationId, { ...activeSettings, periodLimitMicros: limit - BigInt(1_000_000) });
  assert.equal((await notify(org.organizationId)).status, 200);
  assert.equal(subjects.at(-1), "Automatic top-up has reached its billing-period limit");
  assert.equal(subjects.length, 3);
  assert.equal(calls.filter(call => call === "pay").length, 5);
});

it("pauses before the first unaffordable pack and prefers the pause notice when one pack crosses both levels", async (t) => {
  const org = await team();
  const { stripe, calls } = stubPayment(t, org, "auto_top_up");
  const price = BigInt(pack.priceCents) * BigInt(10_000);
  // The catalog price can rise after an admin saves a valid limit.
  await configure(org.organizationId, { ...activeSettings, periodLimitMicros: price - BigInt(10_000) });
  assert.deepEqual(await tryAutoTopUp(stripe, org.organizationId), { status: "capped", limitLevel: 100 });
  assert.ok(!calls.includes("pay"));
  await configure(org.organizationId, { ...activeSettings, periodLimitMicros: price });
  assert.deepEqual(await tryAutoTopUp(stripe, org.organizationId), { status: "paid", reminder: false, limitLevel: 100, credited: BigInt(10_000_000) });
});

it("resets the automatic top-up limit at renewal and serializes concurrent triggers", async (t) => {
  const org = await team();
  await configure(org.organizationId, { ...activeSettings, thresholdMicros: BigInt(0), periodLimitMicros: BigInt(12_500_000) });
  const priorPurchase = Math.floor(Date.now() / 1_000) - 3_600;
  const { calls, paid, invoiceAt } = stubPayment(t, org, "auto_top_up");
  paid.push({ ...invoiceAt("paid"), created: priorPurchase });
  assert.equal((await notify(org.organizationId)).status, 200);
  assert.ok(!calls.includes("pay"), "the prior purchase exhausted the limit");
  await db
    .update(tables.subscription)
    .set({ periodStart: new Date((priorPurchase + 1) * 1_000) })
    .where(eq(tables.subscription.id, org.subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  const responses = await Promise.all([notify(org.organizationId), notify(org.organizationId)]);
  for (const response of responses) assert.equal(response.status, 200);
  assert.equal(calls.filter((call) => call === "pay").length, 1, "a prior-period invoice paid in this period does not count");
  assert.deepEqual(await readAutoTopUpSettings(org.organizationId, await getAutoTopUpPacks("usd")), {
    amountMicros: "10000000", thresholdMicros: "0", periodLimitMicros: "12500000",
  });
  assert.equal(await readCreditBalance(org.organizationId), BigInt(10_000_000));
});

it("voids old automatic invoices in another currency before charging a card and waits when voiding fails", async (t) => {
  const org = await team();
  await configure(org.organizationId);
  const { stripe, invoiceAt, calls, open } = stubPayment(t, org, "auto_top_up");
  const reminder = { ...invoiceAt("open"), id: "in_old_reminder", currency: "brl", collection_method: "send_invoice" };
  open.push(reminder);
  let paymentInProgress = true;
  const voidInvoice = t.mock.method(stripe.invoices, "voidInvoice", async (id: string) => {
    assert.equal(id, reminder.id);
    calls.push("void");
    if (paymentInProgress) throw new Error("Payment in progress");
    reminder.status = "void";
    return reminder;
  });
  assert.equal(await tryAutoTopUp(stripe, org.organizationId), undefined);
  assert.deepEqual(calls, ["subscription", "void"]);
  paymentInProgress = false;
  assert.deepEqual(await tryAutoTopUp(stripe, org.organizationId), { status: "paid", reminder: false, limitLevel: 100, credited: BigInt(10_000_000) });
  assert.equal(voidInvoice.mock.callCount(), 2);
  assert.equal(reminder.status, "void");
  assert.deepEqual(calls.slice(2), ["subscription", "void", "invoice", "line", "finalize", "pay"]);
});

it("turns off automatic top-ups after a decline and emails each verified admin in their language", async (t) => {
  const events = captureEvents(t);
  const org = await team();
  for (const [locale, role, emailVerified] of [
    ["zh", "admin", true], ["pt-BR", "admin", true], ["en", "member", true], ["en", "admin", false],
  ] as const) {
    const userId = randomUUID();
    users.push(userId);
    await db.insert(tables.user).values({ id: userId, name: locale, email: locale + userId + "@example.test", emailVerified, locale });
    await db.insert(tables.member).values({ id: randomUUID(), userId, organizationId: org.organizationId, role });
  }
  await configure(org.organizationId);
  const { stripe, invoiceAt, calls, paid: invoices } = stubPayment(t, org, "auto_top_up", { fail: true });
  const sends: { to: string[]; subject: string; text: string }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
    assert.equal(url, "https://api.resend.com/emails");
    sends.push(JSON.parse(String(request.body)));
    return new Response();
  });
  for (const level of [70, 90, 100] as const) {
    assert.equal((await notify(org.organizationId, {
      alertOnly: true, alert: { level, remainingMicros: level === 100 ? "0" : "1000" },
    })).status, 200);
  }
  assert.equal(sends.length, 2);
  assert.match(sends.find(({ to }) => to[0]!.startsWith("zh"))!.subject, /用完 Waka 积分/);
  assert.match(sends.find(({ to }) => to[0]!.startsWith("pt-BR"))!.subject, /sem créditos Waka/);
  sends.length = 0;

  assert.equal((await notify(org.organizationId)).status, 200);
  assert.equal(await readAutoTopUpSettings(org.organizationId, await getAutoTopUpPacks("usd")), null);
  assert.equal(await readCreditBalance(org.organizationId), BigInt(0));
  assert.equal(sends.length, 2);
  assert.ok(sends.every(({ text }) => text.includes(invoiceAt("open").hosted_invoice_url!)));
  assert.match(sends.find(({ to }) => to[0]!.startsWith("zh"))!.subject, /自动充值已关闭/);
  assert.match(sends.find(({ to }) => to[0]!.startsWith("pt-BR"))!.subject, /Recarga automática/);
  assert.equal((await notify(org.organizationId)).status, 200);
  assert.equal(calls.filter((call) => call === "pay").length, 1);

  sends.length = 0;
  for (const response of await Promise.all([webhook(stripe, "invoice.paid", invoiceAt("paid")), webhook(stripe, "invoice.paid", invoiceAt("paid"))])) {
    assert.equal(response.status, 200, await response.text());
  }
  assert.deepEqual(events.map(e => e.attributes), [{ event: "billing.failed", org_id: org.organizationId, reason: "auto_top_up_failed" }]);
  const receipts = sends.filter(({ subject }) => /^(Payment received|已收到付款|Pagamento recebido)/.test(subject));
  assert.equal(receipts.length, 2, "each admin is told once that the credits arrived, even when invoice.paid is delivered twice");
  const notices = sends.filter((send) => !receipts.includes(send));
  assert.equal(notices.length, 2, "each admin gets one period-limit notice when the hosted card invoice is paid");
  assert.match(notices.find(({ to }) => to[0]!.startsWith("zh"))!.subject, /本账单周期上限/);
  assert.match(notices.find(({ to }) => to[0]!.startsWith("pt-BR"))!.subject, /Limite de recargas automáticas/);
  const { periodStart } = await db.query.subscription.findFirst({ where: { id: org.subscriptionId } }).then(requireRow);
  invoices.push(invoiceAt("paid"), { ...invoiceAt("paid"), currency: "brl" });
  const period = await readPeriodTopUpPaid(stripe, org.customerId, periodStart, "usd");
  assert.equal(period.automatic, BigInt(12_500_000));
  assert.equal(period.creditMicros, BigInt(10_000_000));
  assert.equal(await readCreditBalance(org.organizationId), BigInt(10_000_000));
});

it("clears automatic top-ups on a signed subscription deletion event", async (t) => {
  t.mock.method(getStripeConnection()!.stripe.subscriptions, "list", async function* () {});
  const org = await team();
  const admin = await memberOf(org.organizationId, "admin");
  await db.update(tables.user).set({ emailVerified: true }).where(eq(tables.user.id, admin));
  const subjects: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    subjects.push(JSON.parse(String(init.body)).subject);
    return Response.json({ id: "email" });
  });
  await configure(org.organizationId);
  const expiry = new Date(Date.now() + 86_400_000);
  await Promise.all([
    grantStripeCredits(org.organizationId, "in_" + randomUUID(), BigInt(10), { source: "subscription", expiresAt: expiry }),
    grantStripeCredits(org.organizationId, "in_" + randomUUID(), BigInt(20), { source: "subscription", expiresAt: expiry }),
    grantStripeCredits(org.organizationId, "in_" + randomUUID(), BigInt(30), { source: "top_up" }),
    grantManualCredits(org.organizationId, BigInt(40)),
  ]);
  assert.equal(await readCreditBalance(org.organizationId), BigInt(100));
  const response = await webhook(getStripeConnection()!.stripe, "customer.subscription.deleted", {
    id: org.subscriptionId, customer: org.customerId, status: "canceled", items: { data: [] },
  });
  assert.equal(response.status, 200, await response.text());
  assert.equal(await readAutoTopUpSettings(org.organizationId, await getAutoTopUpPacks("usd")), null);
  assert.equal(await readCreditBalance(org.organizationId), BigInt(70));
  // Stripe can deliver the event again; admins hear about the end once.
  const again = await webhook(getStripeConnection()!.stripe, "customer.subscription.deleted", {
    id: org.subscriptionId, customer: org.customerId, status: "canceled", items: { data: [] },
  });
  assert.equal(again.status, 200, await again.text());
  assert.deepEqual(subjects, ["Your Waka plan has ended"]);
});

it("rejects automatic card settings for Pix and sends one reminder while its invoice is open", async (t) => {
  const org = await team();
  const admin = await memberOf(org.organizationId, "admin");
  await db.update(tables.user).set({ emailVerified: true }).where(eq(tables.user.id, admin)).returning().then(([row]) => requireRow(row));
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());
  const stripe = getStripeConnection()!.stripe;
  t.mock.method(stripe.prices, "list", async function* () {
    yield {
      id: "price_pix_pack", lookup_key: "waka_topup_small", active: true, type: "one_time",
      currency: "brl", unit_amount: 9900, metadata: { waka_value_usd: "20" },
    };
    yield {
      id: "price_pix_large", lookup_key: "waka_topup_large", active: true, type: "one_time",
      currency: "brl", unit_amount: 99900, metadata: { waka_value_usd: "200" },
    };
  });
  t.mock.method(stripe.subscriptions, "retrieve", async () => ({
    status: "active", currency: "brl", customer: org.customerId, default_payment_method: { type: "pix", id: "pm_pix" }, items: { data: [] },
  }));
  const hosted = "https://invoice.stripe.com/pix-test";
  let invoice: Pick<Stripe.Invoice, "id" | "status" | "currency" | "customer" | "hosted_invoice_url" | "subtotal" | "metadata" | "created" | "due_date"> &
    { status_transitions: Pick<Stripe.Invoice.StatusTransitions, "paid_at"> } | undefined;
  const calls = t.mock.method(stripe.invoices, "create", async (params: Stripe.InvoiceCreateParams) => {
    assert.equal(params.currency, "brl");
    assert.equal(params.collection_method, "send_invoice");
    assert.deepEqual(params.payment_settings?.payment_method_types, ["pix"]);
    assert.deepEqual(params.payment_settings?.payment_method_options, { pix: { amount_includes_iof: "always" } });
    assert.deepEqual(params.metadata, { waka_kind: "auto_top_up", organizationId: org.organizationId, amountMicros: "20000000" });
    return { id: "in_" + randomUUID() };
  });
  t.mock.method(stripe.invoiceItems, "create", async (params: Stripe.InvoiceItemCreateParams) => {
    assert.equal(params.pricing?.price, "price_pix_pack");
    return {};
  });
  t.mock.method(stripe.invoices, "finalizeInvoice", async (id: string) => {
    invoice = {
      id, status: "open", currency: "brl", customer: org.customerId, hosted_invoice_url: hosted,
      subtotal: 9900, status_transitions: { paid_at: null },
      created: Math.floor(Date.now() / 1_000), due_date: Math.floor(Date.now() / 1_000) + 7 * 86_400,
      metadata: { waka_kind: "auto_top_up", organizationId: org.organizationId, amountMicros: "20000000" },
    };
    return invoice;
  });
  t.mock.method(stripe.invoices, "list", async function* ({ status }: Stripe.InvoiceListParams) {
    if (invoice?.status === status) yield invoice;
  });
  let paymentInProgress = false;
  const voided = t.mock.method(stripe.invoices, "voidInvoice", async (id: string) => {
    assert.ok(invoice);
    assert.equal(id, invoice.id);
    if (paymentInProgress) throw new Error("Payment in progress");
    invoice.status = "void";
    return invoice;
  });
  const sends = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const message = JSON.parse(String(init.body));
    assert.equal(message.subject, "Waka top-up reminder");
    assert.match(message.text, /pix-test/);
    return new Response();
  });

  await putSettings(org.organizationId, { off: true });
  const settings = { amountMicros: "20000000", thresholdMicros: "5000000", periodLimitMicros: "99000000" };
  const rejected = await putSettings(org.organizationId, settings);
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), { error: "card_required" });
  await db.update(tables.creditGrant).set({ remainingMicros: BigInt(5_000_000) }).where(eq(tables.creditGrant.organizationId, org.organizationId));
  assert.equal((await putSettings(org.organizationId, { ...settings, mode: "reminder" })).status, 200);
  for (const result of await Promise.all([notify(org.organizationId), notify(org.organizationId)])) assert.equal(result.status, 200);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(sends.mock.callCount(), 1);
  assert.equal(await readCreditBalance(org.organizationId), BigInt(5_000_000));

  assert.ok(invoice);
  const expired = invoice;
  expired.due_date = Math.floor(Date.now() / 1_000) - 1;
  paymentInProgress = true;
  assert.equal(await tryAutoTopUp(stripe, org.organizationId), undefined);
  assert.equal(expired.status, "open");
  assert.equal(calls.mock.callCount(), 1);
  paymentInProgress = false;
  assert.equal((await notify(org.organizationId)).status, 200);
  assert.equal(expired.status, "void");
  assert.ok(invoice);
  const priorPeriod = invoice;
  priorPeriod.created -= 2 * 86_400;
  assert.equal((await notify(org.organizationId)).status, 200);
  assert.equal(priorPeriod.status, "void");
  assert.equal(voided.mock.callCount(), 3);
  assert.equal(sends.mock.callCount(), 3);
  assert.equal(calls.mock.callCount(), 3);

  Object.assign(invoice, { status: "paid", amount_paid: 0, status_transitions: { paid_at: Math.floor(Date.now() / 1_000) } });
  for (const result of await Promise.all([webhook(stripe, "invoice.paid", invoice), webhook(stripe, "invoice.paid", invoice)])) {
    assert.equal(result.status, 200, await result.text());
  }
  assert.equal(await readCreditBalance(org.organizationId), BigInt(25_000_000));
  assert.ok(await readAutoTopUpSettings(org.organizationId, await getAutoTopUpPacks("brl")));
  t.mock.method(stripe.subscriptions, "retrieve", async () => ({
    status: "active", currency: "brl", customer: org.customerId, default_payment_method: { type: "card", id: "pm_new" }, items: { data: [] },
  }));
  await db.update(tables.creditGrant).set({ remainingMicros: BigInt(0) }).where(eq(tables.creditGrant.organizationId, org.organizationId));
  const pay = t.mock.method(stripe.invoices, "pay");
  for (const mode of ["reminder", null] as const) {
    if (mode === null) await db.update(tables.organization).set({ autoTopUpMode: null }).where(eq(tables.organization.id, org.organizationId));
    assert.equal(await tryAutoTopUp(stripe, org.organizationId), undefined);
    assert.equal(await readAutoTopUpSettings(org.organizationId, await getAutoTopUpPacks("brl"), true), null);
    assert.equal(calls.mock.callCount(), 3);
    assert.equal(pay.mock.callCount(), 0);
    assert.equal((await putSettings(org.organizationId, settings)).status, 409);
  }
  await grantManualCredits(org.organizationId, BigInt(5_000_001));
  assert.equal((await putSettings(org.organizationId, { ...settings, mode: "card" })).status, 200);
  assert.deepEqual(await readAutoTopUpSettings(org.organizationId, await getAutoTopUpPacks("brl"), true), settings);
});

it("reports settings for a missing pack as off and emails a low-credit alert", async (t) => {
  const { organizationId } = await team();
  const admin = await memberOf(organizationId, "admin");
  await db.update(tables.user).set({ emailVerified: true }).where(eq(tables.user.id, admin)).returning().then(([row]) => requireRow(row));
  await configure(organizationId, { ...activeSettings, amountMicros: BigInt(10_000_001) });
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());
  const request = new Request(baseUrl + "/api/orgs/" + organizationId + "/billing");
  const response = await getOrgBilling(request, organizationId);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as BillingReport).stripe?.autoTopUp?.settings, null);
  const sends = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.match(JSON.parse(String(init.body)).subject, /70%/);
    return new Response();
  });
  assert.equal((await notify(organizationId, { alertOnly: true, alert: { level: 70, remainingMicros: "1000" } })).status, 200);
  assert.equal(sends.mock.callCount(), 1);
});

it("returns balances and an unpaid deadline when the Stripe API fails", async (t) => {
  const { organizationId, subscriptionId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const stripe = getStripeConnection()!.stripe;
  t.mock.method(stripe.prices, "list", async function* () { throw new Error("Stripe unavailable"); });
  t.mock.method(stripe.invoices, "retrieve", async () => { throw new Error("Stripe unavailable"); });
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  const periodStart = new Date(now - 86_400_000);
  const deadline = new Date(now + 6 * 86_400_000);
  await db
    .update(tables.subscription)
    .set({ status: "past_due", periodStart, periodEnd: new Date(now + 29 * 86_400_000) })
    .where(eq(tables.subscription.id, subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  await grantStripeCredits(organizationId, "in_" + randomUUID(), BigInt(20_000_000), {
    source: "subscription", createdAt: periodStart, expiresAt: deadline,
  });
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());
  const request = new Request(baseUrl + "/api/orgs/" + organizationId + "/billing");
  const response = await getOrgBilling(request, organizationId);
  assert.equal(response.status, 200);
  const report: BillingReport = await response.json();
  assert.equal(report.balanceMicros, "45000000");
  assert.equal(report.breakdown.planMicros, "20000000");
  assert.deepEqual(report.runway, { dailyMicros: "0", runOutAt: null });
  assert.deepEqual(report.unpaid, { deadline: deadline.toISOString() });
  assert.equal(report.stripe, undefined);
});

for (const failingLookup of ["schedule", "payment method"] as const) {
  it("omits the Stripe report when the " + failingLookup + " lookup fails", async (t) => {
    const { organizationId, subscriptionId } = await team();
    const admin = await memberOf(organizationId, "admin");
    const stripe = getStripeConnection()!.stripe;
    const scheduleId = "sub_sched_fixture";
    await db
      .update(tables.subscription)
      .set({ stripeScheduleId: scheduleId })
      .where(eq(tables.subscription.id, subscriptionId))
      .returning()
      .then(([row]) => requireRow(row));
    if (failingLookup === "schedule") {
      t.mock.method(stripe.subscriptionSchedules, "retrieve", async () => { throw new Error("Schedule unavailable"); });
    } else {
      t.mock.method(stripe.subscriptions, "retrieve", async () => ({ currency: "brl", default_payment_method: "pm_pix" }));
      t.mock.method(stripe.paymentMethods, "retrieve", async () => { throw new Error("Payment method unavailable"); });
      t.mock.method(stripe.subscriptionSchedules, "retrieve", async () => ({ status: "released" }));
    }
    setSessionResolverForTests(async () => admin);
    t.after(() => setSessionResolverForTests());
    const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing"), organizationId);
    assert.equal(response.status, 200);
    const report: BillingReport = await response.json();
    assert.equal(report.balanceMicros, "25000000");
    assert.ok(report.subscription);
    assert.equal(report.stripe, undefined);
  });
}

it("reports unpaid renewal while the stored period lags and hides it when the invoice closes", async (t) => {
  const { organizationId, subscriptionId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const member = await memberOf(organizationId, "member");
  const stripe = getStripeConnection()!.stripe;
  const now = Math.floor(Date.now() / 1_000) * 1_000;
  const periodStart = new Date(now - 86_400_000);
  const deadline = new Date(now + 6 * 86_400_000);
  const invoiceId = "in_" + randomUUID();
  const invoiceUrl = "https://invoice.example.test/renewal";
  await db
    .update(tables.subscription)
    .set({ status: "active", periodStart: new Date(now - 31 * 86_400_000), periodEnd: periodStart })
    .where(eq(tables.subscription.id, subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  await grantStripeCredits(organizationId, invoiceId, BigInt(20_000_000), {
    source: "subscription", createdAt: periodStart, expiresAt: deadline,
  });
  let status: Stripe.Invoice.Status = "open";
  t.mock.method(stripe.invoices, "retrieve", async (id: string) => {
    assert.equal(id, invoiceId);
    return { status, currency: "brl", total: 5000, amount_remaining: 3000, hosted_invoice_url: invoiceUrl };
  });
  t.after(() => setSessionResolverForTests());
  const request = new Request(baseUrl + "/api/orgs/" + organizationId + "/billing");
  const expected = { deadline: deadline.toISOString(), currency: "brl", amountMinor: 3000 };
  for (const [userId, isAdmin] of [[member, false], [admin, true]] as const) {
    setSessionResolverForTests(async () => userId);
    const response = await getOrgBilling(request, organizationId);
    assert.equal(response.status, 200);
    assert.deepEqual(((await response.json()) as BillingReport).unpaid, isAdmin ? { ...expected, invoiceUrl } : expected);
  }
  for (status of ["paid", "void", "uncollectible"] as const) {
    const response = await getOrgBilling(request, organizationId);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as BillingReport).unpaid, undefined, status);
  }
});

it("offers a single configured pack for one-time purchases without exposing automatic top-up settings", async (t) => {
  const { organizationId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const stripe = getStripeConnection()!.stripe;
  t.mock.method(stripe.prices, "list", async function* ({ type }: Stripe.PriceListParams) {
    if (type === "one_time") yield {
      id: pack.priceId, active: true, lookup_key: "waka_topup_small", type: "one_time", currency: "usd",
      unit_amount: pack.priceCents, metadata: { waka_value_usd: "10" },
    };
  });
  process.env.WAKA_ONE_TIME_TOP_UPS = "1";
  setSessionResolverForTests(async () => admin);
  t.after(() => {
    delete process.env.WAKA_ONE_TIME_TOP_UPS;
    setSessionResolverForTests();
  });
  const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing"), organizationId);
  assert.equal(response.status, 200);
  const { stripe: report }: BillingReport = await response.json();
  assert.ok(report);
  assert.equal(report.autoTopUp, undefined);
  assert.deepEqual(report.topUpPacks, [pack]);
});

it("shows metadata credits and the PDF link on purchase invoices", async (t) => {
  const { organizationId, customerId } = await team();
  const stripe = getStripeConnection()!.stripe;
  const data = ["top_up", "auto_top_up", "pix_upgrade"].map((kind) => ({
    id: "in_" + kind, billing_reason: "manual", status: "open", currency: kind === "top_up" ? "usd" : "brl", created: 1,
    metadata: { waka_kind: kind, amountMicros: "20000000" }, invoice_pdf: kind === "top_up" ? "https://pay.stripe.com/invoice/pdf" : null,
  }));
  t.mock.method(stripe.invoices, "list", async () => ({ data, has_more: false }));
  const { invoices } = await readInvoiceHistory(stripe, organizationId, customerId);
  assert.deepEqual(invoices.map(({ kind, valueMicros, pdfUrl, currency }) => [kind, valueMicros, pdfUrl, currency]), [
    ["top_up", "20000000", "https://pay.stripe.com/invoice/pdf", "usd"], ["auto_top_up", "20000000", null, "brl"], ["plan_change", "20000000", null, "brl"],
  ]);
});

it("includes a plan-change grant in the balance when it arrives during invoice history", async (t) => {
  const { organizationId, subscriptionId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const now = Date.now();
  const periodStart = new Date(now - 86_400_000);
  const periodEnd = new Date(now + 28 * 86_400_000);
  const expiresAt = new Date(now + 58 * 86_400_000);
  const amount = BigInt(25_000_000);
  const invoice = {
    id: "in_" + randomUUID(), billing_reason: "subscription_update", status: "paid", currency: "usd",
    created: Math.floor(now / 1_000), total: 2000,
  };
  await db
    .update(tables.subscription)
    .set({ periodStart, periodEnd })
    .where(eq(tables.subscription.id, subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  await grantStripeCredits(organizationId, "in_" + randomUUID(), amount, { source: "subscription", createdAt: periodStart, expiresAt });
  const stripe = getStripeConnection()!.stripe;
  const listInvoices = stripe.invoices.list.bind(stripe.invoices);
  t.mock.method(stripe.invoices, "list", (params: Stripe.InvoiceListParams) => {
    if (params.status === "paid") return listInvoices(params);
    // Simulate the paid webhook committing the grant while Stripe lists the invoice history.
    return grantStripeCredits(organizationId, invoice.id, amount, { source: "subscription", expiresAt })
      .then(() => ({ data: [invoice], has_more: false }));
  });
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());

  const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing"), organizationId);
  assert.equal(response.status, 200);
  const report: BillingReport = await response.json();
  const upgrade = report.stripe?.invoices.find(({ id }) => id === invoice.id);
  assert.equal(upgrade?.kind, "plan_change");
  assert.equal(upgrade?.valueMicros, "25000000");
  assert.equal(report.balanceMicros, "75000000");
  assert.equal(report.breakdown.planMicros, "50000000");
  assert.equal(report.stripe?.periodPlanChanged, true);
});

it("gives members the plan card's summary and no admin field", async (t) => {
  const { organizationId, subscriptionId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const member = await memberOf(organizationId, "member");
  const periodEnd = new Date(Date.now() + 20 * 86_400_000);
  const cancelAt = periodEnd;
  await db
    .update(tables.subscription)
    .set({ periodEnd, cancelAtPeriodEnd: true })
    .where(eq(tables.subscription.id, subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  const expiry = new Date(Date.now() + 5 * 86_400_000);
  await grantManualCredits(organizationId, BigInt(1_000_000), expiry);
  await grantManualCredits(organizationId, BigInt(1_000_000), new Date(Date.now() + 9 * 86_400_000));
  t.after(() => setSessionResolverForTests());
  const read = async (userId: string): Promise<BillingReport> => {
    setSessionResolverForTests(async () => userId);
    const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing"), organizationId);
    assert.equal(response.status, 200);
    return response.json();
  };
  const report = await read(member);
  assert.deepEqual(Object.keys(report).sort(), ["balanceMicros", "breakdown", "freeExpiresAt", "periodMicros", "runway", "subscription"]);
  assert.deepEqual(report.subscription, {
    plan: "basic", status: "active", periodEnd: periodEnd.toISOString(), cancelAt: cancelAt.toISOString(),
    price: { priceCents: 2000, valueMicros: "25000000", currency: "usd" },
  });
  // The starter grant never expires; the earliest manual expiry is the one the legend shows.
  assert.equal(report.freeExpiresAt, expiry.toISOString());

  // Without the catalog, members get no price; admins read prices from the plans list and the period from `stripe`.
  resetStripeForTests();
  const stripe = getStripeConnection()!.stripe;
  t.mock.method(stripe.prices, "list", async function* () { throw new Error("Stripe unavailable"); });
  assert.equal("price" in (await read(member)).subscription!, false);
  const adminReport = await read(admin);
  assert.equal("price" in adminReport.subscription!, false);
  assert.equal(adminReport.stripe, undefined);
});

it("reads the account menu's balance from the database without calling Stripe", async (t) => {
  const { organizationId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const stripe = getStripeConnection()!.stripe;
  const calls = [
    t.mock.method(stripe.prices, "list", async function* () { throw new Error("no Stripe call expected"); }),
    t.mock.method(stripe.subscriptions, "retrieve", async () => { throw new Error("no Stripe call expected"); }),
    t.mock.method(stripe.invoices, "list", async () => { throw new Error("no Stripe call expected"); }),
    t.mock.method(stripe.invoices, "retrieve", async () => { throw new Error("no Stripe call expected"); }),
  ];
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());
  const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing?view=balance"), organizationId);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { balanceMicros: "25000000" });
  for (const call of calls) assert.equal(call.mock.callCount(), 0);
});

it("keeps automatic top-up settings on show during an unpaid renewal and refuses changes", async (t) => {
  const { organizationId, subscriptionId } = await team();
  const admin = await memberOf(organizationId, "admin");
  await configure(organizationId);
  await db
    .update(tables.subscription)
    .set({ status: "past_due" })
    .where(eq(tables.subscription.id, subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());
  const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing"), organizationId);
  const auto = ((await response.json()) as BillingReport).stripe?.autoTopUp;
  assert.deepEqual(auto?.settings, { amountMicros: "10000000", thresholdMicros: "5000000", periodLimitMicros: "20000000" });
  assert.equal(auto?.mode, "card");
  const save = await putSettings(organizationId, { amountMicros: pack.amountMicros, thresholdMicros: "1", periodLimitMicros: "20000000" });
  assert.equal(save.status, 409);
  assert.deepEqual(await save.json(), { error: "active_subscription_required" });
});

it("offers automatic top-up every pack but the largest", async (t) => {
  const { organizationId } = await team();
  const admin = await memberOf(organizationId, "admin");
  process.env.WAKA_ONE_TIME_TOP_UPS = "1";
  setSessionResolverForTests(async () => admin);
  t.after(() => {
    setSessionResolverForTests();
    delete process.env.WAKA_ONE_TIME_TOP_UPS;
  });
  const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing"), organizationId);
  const { stripe } = (await response.json()) as BillingReport;
  assert.deepEqual(stripe?.autoTopUp?.packs.map(({ name }) => name), ["small"]);
  assert.deepEqual(stripe?.topUpPacks?.map(({ name }) => name), ["small", "large"]);
  const large = await putSettings(organizationId, { amountMicros: largePack.amountMicros, thresholdMicros: "0", periodLimitMicros: "200000000" });
  assert.equal(large.status, 400);
  assert.equal((await large.json()).error, "invalid_auto_top_up_settings");
});

it("reports a plan change in the current period, which turns off the plan-size hint", async (t) => {
  const { organizationId, subscriptionId } = await team();
  const admin = await memberOf(organizationId, "admin");
  const periodStart = new Date(Date.now() - 2 * 86_400_000);
  await db
    .update(tables.subscription)
    .set({ periodStart, periodEnd: new Date(Date.now() + 28 * 86_400_000) })
    .where(eq(tables.subscription.id, subscriptionId))
    .returning()
    .then(([row]) => requireRow(row));
  setSessionResolverForTests(async () => admin);
  t.after(() => setSessionResolverForTests());
  const changed = async () => {
    const response = await getOrgBilling(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing"), organizationId);
    return ((await response.json()) as BillingReport).stripe?.periodPlanChanged;
  };
  const expiresAt = new Date(Date.now() + 58 * 86_400_000);
  await grantStripeCredits(organizationId, "in_" + randomUUID(), BigInt(25_000_000), { source: "subscription", createdAt: periodStart, expiresAt });
  assert.equal(await changed(), false);
  // A spent upgrade grant still counts.
  await grantStripeCredits(organizationId, "in_" + randomUUID(), BigInt(10_000_000), { source: "subscription", createdAt: new Date(), expiresAt });
  await db
    .update(tables.creditGrant)
    .set({ remainingMicros: BigInt(0) })
    .where(
      and(
        eq(tables.creditGrant.organizationId, organizationId),
        eq(tables.creditGrant.source, "subscription"),
      ),
    );
  assert.equal(await changed(), true);
});

describe("credit requests", () => {
  async function teamWithAdmins(count: number) {
    const { organizationId } = await team();
    const member = await memberOf(organizationId, "member");
    for (let index = 0; index < count; index++) {
      const admin = await memberOf(organizationId, "admin");
      await db.update(tables.user).set({ emailVerified: true }).where(eq(tables.user.id, admin)).returning().then(([row]) => requireRow(row));
    }
    return { organizationId, member };
  }
  const ask = (organizationId: string) => postOrgCreditRequest(new Request(baseUrl + "/api/orgs/" + organizationId + "/billing/credit-request", {
    method: "POST",
  }), organizationId);

  it("sends one email for parallel requests and then holds the member to the cooldown", async (t) => {
    const { organizationId, member } = await teamWithAdmins(1);
    setSessionResolverForTests(async () => member);
    t.after(() => setSessionResolverForTests());
    const sends = t.mock.method(globalThis, "fetch", async () => new Response());
    const responses = await Promise.all([ask(organizationId), ask(organizationId), ask(organizationId)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 429, 429]);
    assert.equal(sends.mock.callCount(), 1);
    assert.deepEqual((await responses.find(({ status }) => status === 200)!.json()).admins, ["admin"]);
  });

  it("answers 502 when every send fails and lets the member try again", async (t) => {
    const { organizationId, member } = await teamWithAdmins(2);
    setSessionResolverForTests(async () => member);
    t.after(() => setSessionResolverForTests());
    let fail = true;
    const sends = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: fail ? 500 : 200 }));
    const failed = await ask(organizationId);
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { error: "email_failed" });
    assert.equal(sends.mock.callCount(), 2);
    fail = false;
    assert.equal((await ask(organizationId)).status, 200);
  });

  it("answers no_admin_email only without a verified admin", async (t) => {
    const { organizationId, member } = await teamWithAdmins(0);
    await memberOf(organizationId, "admin");
    setSessionResolverForTests(async () => member);
    t.after(() => setSessionResolverForTests());
    const sends = t.mock.method(globalThis, "fetch", async () => new Response());
    const response = await ask(organizationId);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "no_admin_email" });
    assert.equal(sends.mock.callCount(), 0);
    assert.equal((await ask(organizationId)).status, 409, "nothing was sent, so there is no cooldown");
  });

  it("caps billing alerts and credit requests at the earliest five verified admins", async (t) => {
    const { organizationId } = await team();
    const member = await memberOf(organizationId, "member");
    const baseTime = Date.now() - 100_000;
    const expected: string[] = [];
    for (let index = 0; index < 7; index++) {
      const adminId = await memberOf(organizationId, "admin");
      const email = index === 1 ? `wa-${adminId}@whatsapp.invalid` : `admin-${index}-${adminId}@example.test`;
      await db.update(tables.user).set({ email, name: `Admin ${index}`, emailVerified: true }).where(eq(tables.user.id, adminId));
      await db.update(tables.member).set({ createdAt: new Date(baseTime + index * 1_000) }).where(and(eq(tables.member.organizationId, organizationId), eq(tables.member.userId, adminId)));
      if (index !== 1 && expected.length < 5) expected.push(email);
    }
    const sentTo: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[] };
      if (Array.isArray(body.to)) sentTo.push(...body.to);
      else if (body.to) sentTo.push(body.to);
      return new Response();
    });

    await notifyCreditBalance({ organizationId, alert: { level: 100, remainingMicros: "0" }, alertOnly: true });
    assert.deepEqual([...sentTo].sort(), [...expected].sort());

    sentTo.length = 0;
    setSessionResolverForTests(async () => member);
    t.after(() => setSessionResolverForTests());
    const response = await ask(organizationId);
    assert.equal(response.status, 200);
    assert.equal(sentTo.length, 5);
    assert.deepEqual([...sentTo].sort(), [...expected].sort());
  });
});

it("recovers a lost purchase response, reuses an open invoice, and checks the confirmed price", async (t) => {
  const org = await team();
  const admin = await memberOf(org.organizationId, "admin");
  setSessionResolverForTests(async () => admin);
  process.env.WAKA_ONE_TIME_TOP_UPS = "1";
  t.after(() => { delete process.env.WAKA_ONE_TIME_TOP_UPS; setSessionResolverForTests(); });
  const { calls, paid, open, stripe } = stubPayment(t, org, "top_up", { losePaidResponse: true });
  const idempotencyKey = randomUUID();
  const buy = (priceId: string, key: string = idempotencyKey) => postOrgTopUp(new Request(baseUrl, {
    method: "POST", body: JSON.stringify({ amountMicros: pack.amountMicros, priceId, idempotencyKey: key }),
  }), org.organizationId);
  assert.equal((await buy(pack.priceId, "short")).status, 400);
  const changed = await buy("price_retired");
  assert.equal(changed.status, 409);
  assert.deepEqual(await changed.json(), { error: "price_changed" });
  assert.ok(!calls.includes("invoice"));
  assert.equal((await buy(pack.priceId)).status, 502);
  assert.equal(await readCreditBalance(org.organizationId), BigInt(0));
  const retries = await Promise.all([buy(pack.priceId), buy(pack.priceId)]);
  for (const res of retries) assert.deepEqual(await res.json(), { status: "paid" });
  for (const step of ["invoice", "line", "finalize", "pay"]) assert.equal(calls.filter((call) => call === step).length, 1);
  for (const [method, step] of [[stripe.invoices.create, "invoice"], [stripe.invoiceItems.create, "item"],
    [stripe.invoices.finalizeInvoice, "finalize"], [stripe.invoices.pay, "pay"]] as const) {
    const call = (method as unknown as { mock: { calls: { arguments: Stripe.RequestOptions[] }[] } }).mock.calls[0]!;
    assert.equal(call.arguments.at(-1)?.idempotencyKey, `${org.organizationId}:${idempotencyKey}:${step}`);
  }
  assert.equal(await readCreditBalance(org.organizationId), BigInt(pack.amountMicros));
  const nextKey = randomUUID();
  open.push({ ...paid[0]!, status: "open", metadata: { ...paid[0]!.metadata, waka_request_id: nextKey } });
  assert.deepEqual(await (await buy(pack.priceId, nextKey)).json(), { status: "requires_action", url: open[0]!.hosted_invoice_url });
  assert.equal(calls.filter((call) => call === "pay").length, 1);
});

it("clamps partially spent credits to the cumulative refund, including repeated and older events", async (t) => {
  const org = await team();
  const stripe = getStripeConnection()!.stripe;
  const invoice = "in_" + randomUUID();
  await grantStripeCredits(org.organizationId, invoice, BigInt(101), { source: "top_up" });
  const where = eq(tables.creditGrant.stripeInvoiceId, invoice);
  await db.update(tables.creditGrant).set({ remainingMicros: BigInt(80) }).where(where);
  t.mock.method(stripe.invoicePayments, "list", async (params: Stripe.InvoicePaymentListParams) => {
    assert.deepEqual(params.payment, { type: "payment_intent", payment_intent: "pi_refunded" });
    return { data: [{ invoice }] };
  });
  const charge = { customer: org.customerId, amount: 100, payment_intent: "pi_refunded" };
  for (const [refunded, expected] of [[10, 80], [50, 50], [50, 50], [25, 50], [100, 0], [100, 0]]) {
    const res = await webhook(stripe, "charge.refunded", { ...charge, amount_refunded: refunded, ...(refunded === 100 && { invoice }) });
    assert.equal(res.status, 200, await res.text());
    const grant = await db.query.creditGrant.findFirst({ where: { stripeInvoiceId: invoice } }).then(requireRow);
    assert.equal(grant.remainingMicros, BigInt(expected!));
    assert.equal(grant.expiresAt !== null, refunded === 100);
  }
});

for (const type of ["invoice.voided", "invoice.marked_uncollectible"] as const) {
  it(`withdraws the finalized renewal grant on ${type}`, async (t) => {
    const org = await team();
    const id = "in_" + randomUUID();
    const stripe = getStripeConnection()!.stripe;
    if (type === "invoice.marked_uncollectible") {
      t.mock.method(stripe.invoices, "retrieve", async () => ({ id, status: "uncollectible" }));
    }
    await grantStripeCredits(org.organizationId, id, BigInt(50), { source: "subscription", expiresAt: new Date(Date.now() + 86_400_000) });
    for (let delivery = 0; delivery < 2; delivery++) {
      const res = await webhook(stripe, type, { id, customer: org.customerId });
      assert.equal(res.status, 200, await res.text());
    }
    const grant = await db.query.creditGrant.findFirst({ where: { stripeInvoiceId: id } }).then(requireRow);
    assert.equal(grant.remainingMicros, type === "invoice.voided" ? BigInt(0) : BigInt(50));
    assert.ok(grant.expiresAt && grant.expiresAt.getTime() <= Date.now());
  });
}

it("ignores a delayed invoice.marked_uncollectible webhook after the invoice is paid", async (t) => {
  const org = await team();
  const id = "in_" + randomUUID();
  const stripe = getStripeConnection()!.stripe;
  t.mock.method(stripe.invoices, "retrieve", async () => ({ id, status: "paid" }));
  const expiresAt = new Date(Date.now() + 86_400_000);
  await grantStripeCredits(org.organizationId, id, BigInt(50), { source: "subscription", expiresAt });
  const res = await webhook(stripe, "invoice.marked_uncollectible", { id, customer: org.customerId });
  assert.equal(res.status, 200, await res.text());
  const grant = await db.query.creditGrant.findFirst({ where: { stripeInvoiceId: id } }).then(requireRow);
  assert.equal(grant.remainingMicros, BigInt(50));
  assert.equal(grant.expiresAt?.getTime(), expiresAt.getTime());
});
