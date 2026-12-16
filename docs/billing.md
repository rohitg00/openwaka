# Billing

Billing is optional. When it is on, each team spends from prepaid **credits**: the agent's model and paid-data costs are deducted from the team's balance, and a team with no balance gets a credit notice in chat until credits are added. Credits come from a starter grant, manual grants, Stripe subscription plans and Stripe top-ups. When it is off, nothing is metered and the Billing page does not exist.

## Switching billing on

| Setting | Effect |
| --- | --- |
| `WAKA_BILLING=1` | Turns on metering, the starter grant, the zero-balance stop, the Billing page (`/billing`) and the billing APIs. Any other value is off. |
| `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (both) | Turns on Stripe: plans, top-ups, invoices. |

With `WAKA_BILLING` unset, `/billing` and `/api/orgs/{orgId}/billing/*` return 404, the shell shows no credits, turns are never gated or charged, and the Stripe plugin's `/subscription/*` routes answer 404 even if Stripe keys are present. The CLI and the platform API below still work, since they only write grants.

With `WAKA_BILLING=1` but no Stripe keys (a self-host that tops teams up by hand), the Billing page shows the balance, spend breakdown and runway to everyone, and the grant list to admins. There are no plans, invoices or top-up controls. Members can still use **Ask an admin for more**, which needs email ([auth-and-teams.md](auth-and-teams.md#what-changes-when-resend-is-configured)).

Settings are validated at server start ([`validateBillingSettings`](../apps/web/instrumentation.ts)): an invalid `WAKA_CREDIT_USD` or `WAKA_CREDIT_MARKUP` stops the server from booting, whether or not billing is on.

## What is billed

Amounts are stored in micro-USD (`1_000_000` per US$1). Only member-scoped turns are metered. Two kinds of cost are deducted ([credits hook](../apps/web/agent/hooks/credits.ts), [charge writer](../apps/web/agent/lib/turn-credits.ts)):

- **Model usage.** On each model usage event Eve reports, the provider cost in USD (AI Gateway) is charged.
- **AIsa data tool.** Only confirmed upstream billed costs (`billedMicros`) returned by `aisa_run` are deducted—never unproven estimates. Before a paid batch runs, the tool refuses it if its quote exceeds the remaining balance. Calls with unknown upstream outcomes count conservatively against the turn budget, are never automatically retried, and write an OTLP-independent server reconciliation record (`waka.billing.aisa_unreconciled`). When a turn is aborted mid-flight after a paid request was sent, `aisa_run` waits up to 3 seconds for upstream settlement and records any confirmed billed cost once idempotently.

Each charge is multiplied by `WAKA_CREDIT_MARKUP` (a decimal of at least 1, default `1`) and rounded to a whole micro-USD. It is written as a content-free assistant message row (cost only, in the turn's chat) and deducted in the same transaction. The row's id is derived from team, Eve session, turn and run or call id, so a replayed event never charges twice.

Deduction spends the grants in this order: grants that expire, earliest expiry first; then grants without expiry: top-ups, manual grants, starter. Ties go to the older grant. The balance never goes below zero: the part of a charge beyond the remaining balance is not recorded as debt.

**Display.** Credits are a display unit: `credits = USD / WAKA_CREDIT_USD`, with `WAKA_CREDIT_USD` defaulting to `0.0025`. Balances round down, spend rounds to nearest, and anything positive under one credit shows as `<1`. Billing views and emails show credits; the database and APIs keep micro-USD.

**Session cap.** `WAKA_SESSION_USD_LIMIT` (default 5) is separate from credits. It is Eve's per-session spend limit on the raw model cost, in USD, enforced whether or not billing is on: the session pauses for a continuation prompt there, and each approval doubles the next threshold ([agent.ts](../apps/web/agent/agent.ts)).

## Balance and zero balance

The balance is the sum of `remainingMicros` on grants that have not expired ([credit-grants.ts](../packages/db/src/credit-grants.ts)). Spent and expired grants stay as history.

The first team an account creates is eligible for a non-expiring **starter grant** of US$25 (10,000 credits at the default price), issued on its first member turn or Billing request. Later teams start with zero credits, including after deletion of the first team or deletion and re-creation of the account. Joining someone else’s team as a member preserves eligibility. To detect repeat claims across account deletion without storing plaintext identifiers, OpenWaka records keyed HMAC-SHA256 digests of the creator's verified email and OAuth provider identities in `starter_credit_claim` (placeholder and unverified accounts are excluded; historical users who already received starter credits are backfilled on account deletion).

Teams that predate the migration keep their eligibility and existing grants. For accounts that currently administer a team with a recorded starter grant, the earliest such grant counts as their one-time offer.

At the start of every member turn the agent reads the balance and cancels the turn before calling the model if the balance is zero. When a model or AIsa charge leaves the balance at zero, the agent cancels the turn before calling the model again.

- **Web chat** shows a localized out-of-credits notice if no reply text has streamed yet. **WhatsApp, Telegram and Slack** show the notice when the turn stops before the first model call. Admins get a Billing link. Other members are asked to contact an admin.
- A **scheduled task** run ends with the reason `credits_exhausted`.

When a team's balance is positive but at or below US$0.50 and card automatic top-up is not enabled, paid turns serialize on a single organization-scoped lease (`chat_state_locks`, prefix `credit-turn-hold`, 10-minute TTL, renewed before paid steps and released on pause or settlement). A concurrent turn is cancelled with a low-balance busy notice (`low_balance_busy`) rather than an out-of-credits error. Above US$0.50 or with card automatic top-up enabled, turns run concurrently without acquiring this lease.

Each running turn can overshoot by at most one model step: one model call plus the `aisa_run` batches that response started (each batch checks its quote against the balance, and the default automatic AIsa limit is $0.30 per turn unless a [separate data budget](agent.md#tools) applies). Deductions stop at zero and excess spend creates no debt.

New turns can run as soon as a grant raises the balance above zero.

## Billing page

`/billing` is in the console for every member ([billing-view.tsx](../apps/web/components/billing-view.tsx)).

A link from the homepage or Pricing may include `?tier=80k`. On a free team, Billing preselects the matching monthly allowance from the local catalog if it exists. The catalog supplies the price and currency. A missing tier leaves the normal default in place. A selection never opens Checkout, requests a plan change or overrides a return from payment.

| | Member | Admin |
| --- | --- | --- |
| Balance, split into rolled over, this month's plan, top-up and free credits | yes | yes |
| Runway: last 7 days of spend against the balance | yes | yes |
| Current plan, status, renewal or end date | read-only | yes |
| Unpaid-renewal banner and its deadline | yes | yes, with the invoice link |
| Credit grants list | no | yes |
| Plans, change plan, cancel, payment method, top-up, auto top-up, invoices | no | yes (Stripe) |
| Ask an admin for credits (one request per member per 10 minutes, per server process) | yes | n/a |

The account menu shows the balance, read from the database only. APIs: `GET /api/orgs/{orgId}/billing` (members; `?view=balance` for the balance alone), `POST .../billing/top-up`, `PUT .../billing/auto-top-up`, `POST .../billing/credit-request` ([billing.ts](../apps/web/lib/api/billing.ts)). Admin-only calls return 403 `forbidden_role` to members.

## Granting credits

| Way | Who | Notes |
| --- | --- | --- |
| Starter grant | automatic | Once per account, on its first created team. See [Balance and zero balance](#balance-and-zero-balance). |
| CLI | operator with database access | `pnpm credits:grant --org <organizationId> --usd <amount> [--expires <ISO date or timestamp with time zone>]` ([grant-credits.ts](../packages/db/scripts/grant-credits.ts)). `DATABASE_URL` must be set. The amount is a positive decimal with at most six fractional digits. Prints the new balance in USD. |
| Platform API | an operator's service, with `WAKA_PLATFORM_API_TOKEN` | See below. Grants are source `manual`, same as the CLI. |
| Stripe subscription plan | admin, paid | One grant per paid subscription invoice. |
| Stripe top-up | admin, paid | One grant per paid top-up invoice, no expiry. |

### Platform API

Bearer-token JSON API for operators. With `WAKA_PLATFORM_API_TOKEN` unset every route answers 404; a wrong token is 401. Responses are `no-store`. An optional `x-waka-admin-actor` header is written to the log lines. It does not depend on `WAKA_BILLING`. Code: [platform-credit-grants.ts](../apps/web/lib/api/platform-credit-grants.ts), [platform-organizations.ts](../apps/web/lib/api/platform-organizations.ts).

Clients can pin a date with `Waka-Version: 2026-12-10`. Omitting the header or sending it empty selects the latest version. After authentication, responses echo the selected version and include `Vary: Waka-Version`. An unsupported or malformed date returns 400 with `error: "unsupported_api_version"`, the requested value, the supported dates and the latest date. Organization list queries and grant request bodies reject unknown fields with 400. [Version registry](../apps/web/lib/api/versioning.ts) · [Request and response schemas](../apps/web/lib/contracts/platform.ts)

| Route | Purpose |
| --- | --- |
| `GET /api/platform/organizations?q=…` or `?email=…`, `limit` (1 to 100, default 20), `cursor` | Find teams by name, slug, id, or by a member's email. Each row has plan, subscription status and balance. |
| `GET /api/platform/organizations/{organizationId}` | Team summary, members and the 50 most recent grants. |
| `PUT /api/platform/credit-grants/{grantId}` with `{ "organizationId", "credits", "expiresAt" }` | Create a manual grant. `grantId` is chosen by the caller (20 to 64 characters of `a-z 0-9 _ -`) and makes the call idempotent: an identical retry returns 200, a different body for the same id returns 409. `credits` is an integer from 1 to 1,000,000, converted with `WAKA_CREDIT_USD`. `expiresAt` is `null` or a future timestamp with a zone. Returns 201 when created. |
| `GET /api/platform/credit-grants/{grantId}` | Read a manual grant (status `active`, `spent` or `expired`). |
| `POST /api/platform/credit-grants/{grantId}/revoke` with `{}` | Revoke the unspent remainder of a manual grant, one-time top-up, or automatic top-up. Repeating the request returns zero newly revoked credits. Other sources return 409. |

## Stripe

Stripe is only for team subscriptions and top-ups. It runs inside Better Auth's Stripe plugin ([auth/stripe.ts](../apps/web/lib/auth/stripe.ts)) plus the handlers in [billing/](../apps/web/lib/billing). Subscriptions belong to teams only, and only a team admin can start, change or cancel one.

### Plans and prices

The code contains no prices. The catalog is read from the Stripe account's active prices (cached for 5 minutes):

| Item | Stripe price | Credits granted |
| --- | --- | --- |
| Plan | Recurring, monthly, fixed amount, lookup key `waka_plan_<name>` | Metadata `waka_value_usd` (decimal USD of credit value). If absent, the plan's USD price. |
| Top-up pack | One-time, fixed amount, lookup key `waka_topup_<name>` | Metadata `waka_value_usd`, required. Packs must have distinct values. |

Prices are in USD or BRL; add the second currency as a Stripe currency option. A team's currency is BRL when Vercel reports the request country as Brazil, USD otherwise; an existing subscription fixes it, and changing currency means cancelling and subscribing again. Plans are sorted by price in the UI. Create the prices in the Stripe account used for each environment (test keys for development and Preview).

Subscription Checkout allows cards for USD and Pix or cards for BRL. Stripe shows the methods on that list that are enabled and eligible for the session.

### Webhook

Endpoint: `{origin}/api/auth/stripe/webhook`, with the signing secret in `STRIPE_WEBHOOK_SECRET`. Events the code handles: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.funds_withdrawn`, `charge.dispute.closed`.

### Plan credits

- Each plan invoice grants credits once (the Stripe invoice id is unique on the grant). Initial and plan-change invoices grant when paid. For an unpaid renewal invoice (`invoice.finalized` while active, or `invoice.payment_failed` while active or `past_due`, with no other open invoice on that subscription and no active unpaid grace grant), OpenWaka issues only a bounded temporary grace grant (`min(10% of plan value, US$25)`, marked `unpaid_grace = true`) expiring 7 days from the first qualifying unpaid event.
- A paid plan grant expires one calendar month after the end of its billing period. Unspent plan credits therefore roll over for a month and show as "rolled over" the next period.
- When a renewal payment fails, admins are emailed the invoice link and the Billing page shows an unpaid banner with the 7-day deadline; retries or replayed failure events never extend that deadline or stack grace. Once `invoice.paid` arrives, the grant is topped up by the exact unpaid remainder (`full - grace`), `unpaid_grace` is cleared, and the normal expiry is restored—even if the grace balance was already exhausted. Legacy grants with `unpaid_grace = false` are never clawed back.
- A void or uncollectible invoice loses its remaining credits immediately (void also clears `unpaid_grace`). A partial refund caps the unspent grant at the unrefunded fraction of the original credits, rounded down. A full refund expires the grant with zero remaining and clears `unpaid_grace`. Duplicate and older refund events cannot restore credits.
- On `charge.dispute.created`, `charge.dispute.funds_withdrawn`, and `charge.dispute.closed`, OpenWaka sums non-overlapping active/lost same-currency disputes on the charge together with `charge.amount_refunded` and proportionally clamps the grant's `remainingMicros` (full dispute zeroes `remainingMicros` and expires immediately; partial dispute leaves `expiresAt` unchanged so top-up constraints hold). Every dispute emits `billing.failed` (`stripe_dispute`) and a structured `waka.billing.stripe_dispute` log; `won`/`warning_closed` outcomes, cross-currency FX disputes, and truncated dispute lists are flagged for manual review and never auto-regrant credits.
- When Stripe ends a subscription (`customer.subscription.deleted`) the plan grants expire, automatic top-up turns off, and open subscription and Pix upgrade invoices are voided. When there is no replacement subscription, open one-time and automatic top-up invoices are also voided. Top-up, manual and starter credits are kept. Configure Stripe's dunning to cancel subscriptions that stay unpaid; OpenWaka does not cancel them itself.
- Plan upgrades are prorated and take effect at once; downgrades are scheduled for the period end. Payment-method changes, invoice history and cancellation go through the Stripe Billing Portal.

### Top-ups

Both kinds buy one top-up pack as a Stripe invoice and grant its `waka_value_usd` when paid, with no expiry. Both need an active subscription.

- **One-time top-up** is off unless `WAKA_ONE_TIME_TOP_UPS=1`. Cards are charged immediately; if the bank asks for action, or the team pays with Pix, the admin gets a hosted invoice page. The dialog confirms a specific price and reuses its purchase ID across retries. A paid invoice returns its original grant, an open one returns its payment link, and a changed price requires a fresh confirmation.
- **Automatic top-up** (admin setting) buys one pack when a charge takes the balance from above the threshold to or below it. Saving changed settings also checks an already-low balance. The threshold must be below the pack's credit value and at most the credit equivalent of US$1,000. Admins can choose any eligible pack except the largest. The billing-period limit must cover at least one pack and can be up to 10,000 units of the team's currency. Initial choices use the team's plan credits and local price.
- The charge transaction computes crossings from the balances before and after deduction. Only a newly recorded charge starts the background check after commit. A spend check skips a busy team billing lock. A card that needs action turns automatic top-up off and emails admins the hosted invoice. Pix teams receive a hosted invoice by email and get credits when they pay. The saved reminder only authorizes reminders. After switching to a card, an admin must enable card purchases and confirm the displayed period limit. Existing settings without a recorded mode also require confirmation before card charges.
- Card admins get an email when paid automatic purchases reach 80% of the period limit. If the next pack would exceed the limit, they get the pause notice instead, even if the percentage spent is below 100%. A pack that brings spending exactly to the limit is allowed. The budget resets in the next billing period.
- Each automatic card invoice records the budget and prior spend at purchase. The first payment handler to grant its credits sends the applicable budget notice, including when payment completes on the hosted invoice. A later low-balance check skips the pause notice already triggered by the last paid pack at that price and limit. A lowered limit, a price increase that blocks even the first pack, or an older invoice without that information can trigger a pause notice on the next check. Further deductions while already below threshold do not start another purchase check. Pix reminders do not send card-budget emails.

### Pix (Brazil)

Teams billed in BRL can subscribe with Pix Automático or a card. Pix subscriptions use a monthly mandate capped at the highest plan price. A Pix upgrade is paid on a separate hosted Pix invoice for the prorated difference, and the new plan applies once it is paid. Repeating an upgrade checks for an open or paid invoice for the same plan change and period. Stripe records which invoice applied the change so retries can finish issuing credits. A duplicate paid invoice is logged for manual refund. Managing billing and cancelling for Pix teams use a second Billing Portal configuration, whose id goes in `STRIPE_PIX_PORTAL_CONFIGURATION_ID` (without it those actions answer 503). Enable Pix and Pix Automático in the Stripe account. Code: [pix-upgrades.ts](../apps/web/lib/billing/pix-upgrades.ts).

## Emails

When email is configured ([auth-and-teams.md](auth-and-teams.md#what-changes-when-resend-is-configured)), billing mail goes to up to five of the team's earliest verified admins, in their saved language: a failed renewal, an automatic top-up or Pix reminder invoice, a card-budget notice, or a member's credit request. Spending also emails the highest newly crossed usage level (70%, 90% or 100%). Usage compares the total remaining balance with the current period’s plan credits, or starter credits without a current plan grant. Teams with a configured, available auto top-up pack receive only the 100% usage alert. Without email, none are sent, and the credit request returns 503 `email_unavailable`.

The same admins also get:

- **Payment received** when credits arrive: a paid plan grant (including a promoted grace grant and a paid Pix upgrade) or a paid top-up. Only the handler that writes the grant sends it, so a payment response racing `invoice.paid`, or a repeated delivery, sends one email.
- **Unpaid renewal reminder** about a day before the 7-day grace period ends. The daily [`billing-reminders`](../apps/web/agent/schedules/billing-reminders.ts) schedule (09:00 UTC) picks grace grants that expire 24 to 48 hours after that day's 09:00 UTC, so each team is reminded once even when a run starts late. A day without a run sends no reminder for its window.
- **Subscription ended** when a subscription ends without a replacement, once per subscription even when Stripe repeats the event.

## Environment variables

Names only; values and defaults are in [deploy/env.md](deploy/env.md).

| Variable | Use |
| --- | --- |
| `WAKA_BILLING` | Master switch (`1`). |
| `WAKA_CREDIT_USD` | USD per displayed credit. |
| `WAKA_CREDIT_MARKUP` | Multiplier (at least 1) applied to deducted cost. |
| `WAKA_SESSION_USD_LIMIT` | Eve per-session spend cap in USD. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Stripe connection; both required. |
| `STRIPE_PIX_PORTAL_CONFIGURATION_ID` | Billing Portal configuration for Pix teams. |
| `WAKA_ONE_TIME_TOP_UPS` | Enables one-time top-ups (`1`). |
| `WAKA_SALES_URL` | Optional "Contact sales" link shown to admins. |
| `WAKA_PLATFORM_API_TOKEN` | Enables the platform API. |
| `WAKA_STARTER_CLAIM_SECRET`, `WAKA_STARTER_CLAIM_PREVIOUS_SECRET` | Optional HMAC key (and comma-separated previous keys for rotation) used to digest verified identities in `starter_credit_claim`; falls back to `BETTER_AUTH_SECRET` or the database-derived secret. |
| `STRIPE_API_URL` | Local loopback Stripe stand-in for tests; non-local hosts are rejected. |
| `RESEND_API_KEY`, `RESEND_EMAIL_DOMAIN` | Email for billing notices. |

Data model: `CreditGrant`, `StarterCreditClaim` and `Subscription` in [schema.ts](../packages/db/src/schema.ts); the organization row also stores the Stripe customer id and the auto top-up settings.
