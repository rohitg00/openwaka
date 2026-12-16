# Auth and teams

OpenWaka uses [Better Auth](https://www.better-auth.com) for accounts, sessions and teams (its `organization` plugin; the UI and the database call a team an "organization"). The instance is built on the first account request in [auth.ts](../apps/web/lib/auth/auth.ts). Sessions are cookies; every API route resolves the user from the session and checks team membership from the database.

## Sign-in methods

There are two mutually exclusive modes. Which one is active depends only on whether the deployment has a Resend API key.

| | Password mode | Email-code mode |
| --- | --- | --- |
| Active when | `RESEND_API_KEY` is unset | `RESEND_API_KEY` is set |
| Sign-in | Email and password (minimum 12 characters) | Six-digit code emailed to the address |
| Sign-up | Same form, "Create account" | None: a new address is registered on its first code |
| Email verified | No (`emailVerified` stays false) | Yes, set by the code |
| Disabled endpoints | | `/sign-up/email`, `/sign-in/email` |

Password reset, password change and the standalone email verification and reset routes are disabled in both modes. A lost password has no recovery in password mode. After email is set up, the same address signs in with a code.

[`getAuth`](../apps/web/lib/auth/auth.ts) re-evaluates the mode on every call and rebuilds the instance when it flips, so adding Resend takes effect on the running deployment. The sending domain comes from [email.ts](../apps/web/lib/email.ts):

1. `RESEND_EMAIL_DOMAIN` if set (no lookup; use it with a sending-only key that cannot list domains).
2. Otherwise the first verified domain, alphabetically, that Resend lists for the key with sending enabled. A found domain is cached for 5 minutes. A transient lookup failure reuses the last verified domain for the same key. A successful empty listing clears it. Both retry after 1 minute.

Mail is sent from `Waka <noreply@{domain}>`. Every email has a plain-text part and an HTML part drawn by [`renderEmailHtml`](../apps/web/lib/email-layout.ts): the public site's paper colors, the Waka mark, a serif heading, an optional code, quote or button, and a footer that links to the deployment's home page. The mark (`public/email/waka-mark.png`) and the public site's fonts load from the deployment's public origin ([`appBaseURL`](../apps/web/lib/auth/origin.ts)); without one the email has no images or links to the site. Clients that block web fonts fall back to Georgia and Helvetica. Setup steps: [deploy/self-host-on-vercel.md](deploy/self-host-on-vercel.md#set-up-email).

### What changes when Resend is configured

- Login, invitation and join pages show the email-code form instead of the password form. Codes are valid for 10 minutes, stored hashed, and void after 3 wrong attempts. The form allows a resend every 30 seconds.
- The code email is sent in the language of the requesting page (`waka_locale` cookie, then `Accept-Language`, then the account's saved language, then English). Failures are only logged; the user presses resend.
- Invitations are emailed to the invitee with a `/invite/{id}` link, in the inviter's saved language. The Invites tab gains a Resend button. The copy-link option remains.
- Accepting an invitation requires the account's email to be verified (`requireEmailVerificationOnInvitation`). In password mode only the matching email is required.
- Billing emails to admins (failed renewals, top-up invoices, "ask an admin for credits", payments received) go out, to admins whose email is verified. See [billing.md](billing.md#emails).
- Account and team notices go out from [`notification-emails.ts`](../apps/web/lib/notification-emails.ts), each in the recipient's saved language (the requesting page's language for a new account), skipping placeholder addresses. Sending is best effort: a failure is logged and never blocks the action. The notices are:
  - a welcome email when an account is created;
  - to the previous address when the account's email changes;
  - to the account's address after the account is deleted, and to every member (with a different line for the deleter) after a team is deleted;
  - to a member removed by someone else, and to a member whose role changes between admin and member;
  - to the inviter when an invitation is accepted, and to the team's admins (up to five earliest verified) when someone joins by invite link;
  - to the owner of a private connected account, or the team's admins for a team account, when the account expires ([integrations.md](integrations.md)).
- The per-IP password throttle in Better Auth turns off (there are no password routes to protect).
- If a key is set but no domain is usable, admins see a notice on the Members page and email-code sign-in requires a working sender.

Without Resend, nothing is emailed. Invitations are still created; the Members page shows a link to copy and send privately. In non-production builds without a sender, the code that would have been emailed is written to the server log. Production without a sender answers `503 SIGN_IN_CODE_NOT_SENT`.

Local scripts and tests can mint a code without email: `pnpm --filter @waka/web sign-in-code <email>` ([sign-in-code.ts](../apps/web/lib/auth/sign-in-code.ts)). It refuses to run in production or against a non-local `DATABASE_URL`.

First-time email verification clears existing WhatsApp and Telegram bindings and pending link codes across all of the user’s teams. The verified user can link their chat accounts again from Chat apps.

### Google and AIsa

Both are optional buttons above the email form on `/login`, `/invite/{id}` and `/join/{token}`. Each is registered only when both its id and secret are set; with either missing the provider and the button are absent.

| Provider | Env | Callback to register |
| --- | --- | --- |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `{BETTER_AUTH_URL}/api/auth/callback/google` |
| AIsa (OIDC through Clerk, PKCE, scopes `openid profile email`) | `AISA_OAUTH_CLIENT_ID`, `AISA_OAUTH_CLIENT_SECRET`, optional `AISA_OAUTH_ISSUER` (default `https://clerk.aisa.one`) | `{BETTER_AUTH_URL}/api/auth/callback/aisa` |

Linking a provider or changing a WhatsApp-only account’s email requires a session created within the last 15 minutes. Account linking uses Better Auth's defaults for verified emails: a verified Google or AIsa email matching an existing account signs into that account. Signing out of OpenWaka does not sign out of AIsa. Code: [google.ts](../apps/web/lib/auth/google.ts), [aisa.ts](../apps/web/lib/auth/aisa.ts), [social-providers.ts](../apps/web/lib/auth/social-providers.ts).

### WhatsApp channel linking

Members sign in to the web console using email or a configured OAuth provider, then link their number from **Chat apps**. See [WhatsApp member linking](channels.md#whatsapp).

On deployments with email codes enabled, a signed-in user with a legacy `@whatsapp.invalid` account can add and verify an email address from **Account**. If the address already belongs to another account, sign in with that address and link WhatsApp from **Chat apps**.

## Secrets and origin

**Secret.** `BETTER_AUTH_SECRET` signs sessions. If it is unset, the secret is derived from the database credentials by [`databaseSecret`](../packages/db/src/deployment-secret.ts): HKDF-SHA256 over the `DATABASE_URL` password, salted with the user name and database name, with a per-purpose label (`better-auth`). It does not depend on the pooler host or URL options, but it needs a password of at least 12 characters in `DATABASE_URL`; a shorter one such as the example `waka` derives nothing, because anyone could compute the key from it. Rotating the database password therefore signs everyone out. With neither a secret nor such a password, the first account request throws. The same helper derives separate keys for stored channel credentials (`CHANNEL_SECRET_KEY`, then `BETTER_AUTH_SECRET`, then derived; [channel-secret.ts](../packages/db/src/channel-secret.ts)) and the Telegram webhook secret.

**Origin.** [`appBaseURL`](../apps/web/lib/auth/origin.ts) picks the public origin used for OAuth callbacks and links in emails:

1. `BETTER_AUTH_URL`
2. Outside Preview: `https://$VERCEL_PROJECT_PRODUCTION_URL`
3. `https://$VERCEL_BRANCH_URL`, then `https://$VERCEL_URL`

`authBaseURL` adds a last fallback of `http://localhost:$PORT` (default 3000). With no origin at all, invitation emails are skipped. On Preview deployments both the branch URL and the deployment URL are trusted origins. See [deploy/env.md](deploy/env.md) for every variable.

## First account, default team and sign-ups

### One team per deployment

A deployment hosts one team unless `WAKA_MULTI_TEAM=1`. Hosting more than one team needs a commercial license from AIPAY INC. (dba AIsa) under [LICENSE](../LICENSE) condition 1a. [team-limit.ts](../apps/web/lib/auth/team-limit.ts)

| | One team (default) | Several teams (`WAKA_MULTI_TEAM=1`) |
| --- | --- | --- |
| First account | Becomes the admin of a new team named `Default` | Same |
| Later self-registered account | Gets no team. It lands on `/onboarding/org`, which asks for an invitation link instead of a team name | Becomes the admin of its own `Default` team |
| Create team (account menu, `/orgs`, `/account`) | Hidden; creating a team answers `403 TEAM_LIMIT_REACHED` | Available below the account’s administered-team limit. At the limit the API returns `403 USER_TEAM_LIMIT_REACHED`. |

With several teams enabled, an account can create a team while it administers fewer than three teams. Joining as a regular member uses no slot. Leaving an admin role or deleting a team frees its slot. Concurrent creations by the same account serialize on its user row until the team and its admin membership commit.

Better Auth's `beforeCreateOrganization` hook in [auth.ts](../apps/web/lib/auth/auth.ts) enforces the limit for every creation path. `/api/me/context` returns `canCreateTeam`, which the console uses to choose between creating `Default` and showing the invitation notice. Teams that already exist keep working when a deployment turns the variable off; only new teams are refused. Two sign-ups at the same moment on an empty deployment can both create a team.

### Sign-up and post-sign-in flow

After sign-in, OpenWaka creates the `Default` team when the deployment accepts a new team and makes it active. An email invitation (`/invite/{id}`) or team share link (`/join/{token}`) takes the new user straight to the inviting team's accept or join flow, so they start with membership in that team only. The same rules apply to password, email-code, Google and AIsa sign-ups.

After sign-in, a valid in-app `next` path takes priority. Without one, a user with one team goes to `/chat` with that team active, and a user with several teams goes to the `/orgs` picker. A user with no team gets a `Default` team if the deployment accepts a new team, unless the destination is an invitation, a join link or `/onboarding/org`, where the user can name the team. If the deployment accepts no new team, the user goes to `/onboarding/org`. [Post-sign-in flow](../apps/web/lib/auth/after-sign-in.ts)

Creating the first team reserves the account’s one-time starter credits for that team. Deleting the team or deleting and recreating the account does not renew the offer. [Starter credits](billing.md#balance-and-zero-balance)

## Teams

- **Create another team.** With `WAKA_MULTI_TEAM=1`, a signed-in user below the limit can open the account menu in the shell and select Create team (`/onboarding/org`). [One team per deployment](#one-team-per-deployment) hides it otherwise. The creator is the team's admin. Names are limited to 64 characters.
- **Switch teams.** The team switcher in the shell, the `/orgs` picker and the Teams list on `/account` call Better Auth's `setActive`, which stores the active team on the session. If the stored team is no longer one the user belongs to, the earliest-joined team is used ([me-context.ts](../apps/web/lib/api/me-context.ts)).
- **Team settings** (`/team`): name, avatar, the agent's display name (default "Waka", up to 32 characters), reply language and time zone. The time zone (`organization.timeZone`, an IANA name) is taken from the creator's browser when a team is created on the web, including the Default team made at sign-in; it stays empty when no browser zone is available. It applies to members who have not set their own, such as members who only use a chat app. Changing it affects only tasks created afterwards. Rules live in [team-settings.ts](../apps/web/lib/team-settings.ts) and are enforced on the server. Admins can also hand over administration (promote another member, then demote themselves) and delete the team by typing its name.
- A team has at most 100 members outside of Slack auto-membership.

## Roles

There are two roles, `admin` and `member` (the UI shows "Admin" and "Member"). Better Auth's `owner` and multi-role values are rejected. `admin` gets all organization permissions, including deleting the team; `creatorRole` is `admin`, so whoever creates a team is its admin. Roles are checked by [`requireOrgMember` / `requireOrgAdmin`](../apps/web/lib/api/org-context.ts) and [`isOrgAdminRole`](../apps/web/lib/api/org-role.ts); non-members get 404, members calling an admin route get 403 `forbidden_role`.

| Action | Member | Admin |
| --- | --- | --- |
| Use the agent in web chat and linked chat apps, see the members list, link their own WhatsApp or Telegram | yes | yes |
| Leave the team (from `/account`) | yes | yes, unless the last admin |
| Invite people, cancel or resend invitations, create or reset the join link | no | yes |
| Change roles, remove members | no | yes |
| Edit team name, avatar, agent name, reply language and time zone; transfer admin; delete the team | no | yes |
| Billing: plan, top-ups, auto top-up, invoices | read balance, plan and runway; ask an admin | yes ([billing.md](billing.md)) |
| Create, edit, turn off or delete team skills, in the console or through chat | no (read only) | yes ([skills.md](skills.md)) |
| Add, edit, delete team MCP servers; team-wide connector accounts and OAuth app settings | no | yes ([integrations.md](integrations.md)) |
| Personal connector accounts | own | own, and manage team accounts |
| Scheduled tasks | own tasks; may pause a team task | manage visible tasks ([scheduled-tasks.md](scheduled-tasks.md)) |
| Register the Telegram webhook (first admin visit to Chat apps) | no | yes |
| Connect or disconnect the team's Slack workspace | no | yes |

Better Auth refuses to let the last admin leave, be removed or be demoted, so a team always keeps an admin.

## Members page

`/members` ([members-view.tsx](../apps/web/components/members-view.tsx)) lists every member with role, join date and whether they linked WhatsApp and Telegram (yes or no only, never the number). Members can read it. Admins also get:

- **Invite people.** Paste emails (comma, semicolon, space or newline separated; up to 20 unique addresses at once; `Name <a@b.com>` works) and choose a role. The dialog shows a live count (`N / 20`), warns immediately and disables submit when more than 20 addresses are entered, and submits the batch in a single request to `POST /api/orgs/{orgId}/invitations/batch`. One invitation is created per address through Better Auth so role, membership-cap and 24-hour team email limits still apply. With email configured each invitee is emailed; without it the dialog lists a link per address to copy.
- **Invites tab.** Pending invitations with expiry, plus Resend (email mode only), copy link and cancel. Only admins can list invitations; the full-organization response omits them.
- **Role changes and removal** on each row, with a confirmation for removal. Removing a member, leaving a team or deleting an account records the lowercase membership email in `slack_auto_join_block` for each surviving team. Slack checks the profile email and the Slack-only address before granting fallback membership. Accepting an invitation or joining by link clears the matching entry. Deleting the team clears its entries.

## Invitations and join links

Each team can trigger 50 invitation emails per rolling 24 hours, including resends and delivery attempts that fail. At the limit, email requests return `429 invite_daily_limit`. The team join link remains available.

| | Invitation link | Join link |
| --- | --- | --- |
| URL | `/invite/{invitationId}` | `/join/{token}` |
| Created by | Admin invites an email address | Admin on Members, Invite people, link tab |
| Role granted | The role chosen by the admin (admin or member) | Always member |
| Who can use it | The invited email address only | Anyone who has it |
| Revoke | Cancel the invitation | Reset (new token, old link dies at once) or disable |
| Credential | The random invitation id | A 32-byte random token, stored on the team |

Both pages work signed out. They show the team (name and avatar, plus inviter and role for invitations) through `GET /api/invitations/{id}` and `GET /api/join/{token}`, which leak nothing for unknown, used or expired links (404). A signed-out visitor signs in or registers on the page itself (the invitation page locks the email field to the invited address), and is added automatically on return, including after a Google or AIsa round trip. A user who is already signed in presses Join, or Decline for an invitation. A signed-in account whose email differs from the invitation is told to switch accounts. Someone who is already a member goes straight to the team. Accepting and declining go through Better Auth; joining by link calls `POST /api/join/{token}`, which adds a `member` through Better Auth's server-side `addMember`, so the 100-member limit still applies. Code: [team-api.ts](../apps/web/lib/api/team-api.ts), [invitation-preview.ts](../apps/web/lib/api/invitation-preview.ts), [invitation-email.ts](../apps/web/lib/auth/invitation-email.ts).

## Account settings

`/account` ([account-panel.tsx](../apps/web/app/(app)/(workbench)/account/account-panel.tsx)) is available to every user:

| Setting | Behaviour |
| --- | --- |
| Name | Editable. Email-code and OAuth sign-ups start with the part of the email before `@`. |
| Email | Read-only. |
| Language | `en`, `zh`, `pt-BR` or `de`. Saved on the user (`locale`) and mirrored in the `waka_locale` cookie. On the first session after sign-in the saved language wins; with none saved, the page's current language is stored ([account-locale.ts](../apps/web/lib/account-locale.ts)). Invitation and billing emails use it. |
| Time zone | An IANA name such as `Asia/Shanghai`; offsets like `+08:00` are rejected. Filled from the browser on the first workbench visit if empty. Until then the console shows the team's zone, else the browser's (UTC when the browser's is not in the picker list), without saving it. Scheduled tasks use it to read wall-clock times. When unset, the team's time zone applies, then `UTC` (`resolveTimeZone` in [reminder-schedule.ts](../packages/db/src/reminder-schedule.ts)). |
| Teams | Role in each team and a switcher. |
| Leave team | Removes the user from the active team. |
| Delete account | Permanently deletes the user's account and personal data (with secondary confirmation). |
| Sign out | Ends the session. |

## Self-service account and team deletion

Users can delete their own account from `/account`, and team admins can permanently delete an entire team from `/team`. Deletion is **immediate and permanent** (there is no soft-delete grace period). Better Auth's direct `/organization/delete` endpoint is disabled so every deletion passes billing, confirmation, and storage cleanup checks.

### Endpoints

- `GET /api/me/deletion-preview` (optional `?orgId=<id>` for team preview): returns `blockedOrgs`, `billingBlockedOrgs`, `orgsToDelete`, `orgsToLeave`, `verificationMode` (`email_otp` | `password` | `fresh_whatsapp_session`), and `sessionFresh`.
- `POST /api/me/deletion-code`: emails a single-use 6-digit confirmation code (`scope: "account" | "org"`, bound to `orgId` for org deletion, 10-minute TTL, stored hashed in `verification`, rate-limited to 5 codes/hour per email with a 30-second per-scope resend cooldown).
- `DELETE /api/me`: permanently deletes the caller's account after re-verifying all blockers, acknowledged `orgsToDelete`, and secondary confirmation, then clears session cookies and redirects the console to `/login?deleted=1`.
- `DELETE /api/orgs/{orgId}`: permanently deletes the organization for a verified `admin` (regular members receive `403 forbidden_role`; non-members receive `404 not_found`).

### Permissions, sole-admin rules, and billing blocks

- **Who can delete what**: Only an account holder can delete their own platform-wide account. Team admins cannot delete another user's platform-wide account; they can remove a member from their team in `/members` or delete the team in `/team`.
- **Sole-admin matrix on account deletion**:
  - Regular member or team with another real admin: the team stays; only the user's private data in that team (`p2p` chats, personal scheduled tasks, personal OOMOL connections, `{orgId}/member/{userId}/` files, and personal Eve memory) is deleted. Waka discards the user's pending [Slack reviews](channels.md#replies-files-and-approvals), including unapproved Docs and staged files, before removing their membership. Other team Docs, skills, and group chat messages remain (with `createdByUserId` anonymized to `NULL`).
  - Solo team (only this user) or sole real admin with only `@slack.invalid` placeholder members: clearly listed in the confirmation modal and permanently deleted together with the account (including Slack app uninstallation and cleanup of org-exclusive `@slack.invalid` placeholder users).
  - Sole real admin with at least one other real console member: blocked with `409 sole_admin_blocked` and a direct link to `/members` to promote another admin or `/team` to delete the team first.
- **Billing block**: Deleting a team (or deleting an account that would delete a solo team) returns `409 active_subscription` while any Stripe subscription is still pending or active (including `incomplete` and cancellation at period end), or a Pix upgrade invoice is open. Confirmed deletion shares the first Checkout lock, expires open Checkout sessions, voids unpaid top-up invoices and rechecks Stripe before deleting the team. If Stripe cannot be checked for a linked customer, deletion returns 503.
- **Secondary confirmation**:
  - Email-code deployments: mandatory 6-digit email code bound to the exact scope (`account` or `org:{orgId}`), consumed atomically on use.
  - Self-hosted password mode (no email sender configured): verifies the account password against `account.password` (or falls back to a fresh 15-minute session + exact text confirmation for OAuth-only accounts without a password).
  - Legacy WhatsApp placeholder accounts (`*@whatsapp.invalid`) require a web session created within the last 15 minutes plus exact text confirmation (`DELETE` for account deletion, or the exact team name for team deletion).

### What is purged and external boundaries

Deleting a team stops active/paused reminders, calls `uninstallSlack` and clears Slack thread cache, deletes `{orgId}/` workspace/Doc files and all 4-layer Eve memory objects (`_eve-memory/v1/`) for that org, deletes `chat_state_*` rows (including any low-balance `credit-turn-hold` lock), cascades all org-scoped DB tables (enqueuing OOMOL connections into `connector_revocation` via the database delete trigger and draining best-effort), and removes org-exclusive `@slack.invalid` placeholder users. Deleting an account additionally clears `verification` rows for that email/user and matching `whatsapp_login` rows. If the deleted account previously received starter credits, OpenWaka retains keyed HMAC-SHA256 digests of its verified email and OAuth provider identities in `starter_credit_claim` solely to detect repeat starter-credit claims (no plaintext email or third-party account ID is stored in that table).

Messages already delivered to external Slack, WhatsApp, or Telegram servers and any telemetry forwarded to external services configured by the deployment operator (PostHog, OTLP) cannot be deleted retroactively by OpenWaka.

### Self-hosted operator fallback (CLI / SQL)

When a self-hosted user cannot sign in and submits a manual erasure ticket, an operator with database and storage access can remove an organization or user cleanly:

1. Verify no active external billing/Slack integration remains (disconnect Slack or revoke the bot token if needed).
2. Remove workspace objects from your S3 bucket or `WAKA_LOCAL_BLOB_DIR`:
   - For a team: delete prefix `{orgId}/` and its `_eve-memory/v1/` entries (or run `deletePrefixObjects` + `collectOrgMemoryKeys` from `@waka/db`).
   - For a single user in a kept team: delete prefix `{orgId}/member/{userId}/` and their personal `_eve-memory/v1/` key.
3. Run the corresponding cleanup in PostgreSQL (or invoke `deleteOrganizationDatabaseRecords` / `deleteUserDatabaseRecords` from `@waka/db`):
   ```sql
   -- Example: remove a team and its cascaded rows (triggers connector_revocation automatically)
   UPDATE "reminder" SET status = 'cancelled', "nextRunAt" = NULL WHERE "organizationId" = '<orgId>';
   UPDATE "session" SET "activeOrganizationId" = NULL WHERE "activeOrganizationId" = '<orgId>';
   DELETE FROM "organization" WHERE id = '<orgId>';

   -- Example: remove a user's personal chats/reminders in kept teams, temp records, then the user
   DELETE FROM "chat" WHERE "chatType" = 'p2p' AND "threadRootId" IN (SELECT id FROM "member" WHERE "userId" = '<userId>');
   DELETE FROM "reminder" WHERE visibility = 'personal' AND "createdByUserId" = '<userId>';
   DELETE FROM "user" WHERE id = '<userId>';
   ```

## Rate limiting and bot protection

Sign-in endpoints are protected in layers. Most of them exist only on Vercel.

**Vercel WAF rules.** [`scripts/vercel-waf.mjs`](../scripts/vercel-waf.mjs) (`pnpm waf`) defines the rules. Set `VERCEL_PROJECT_ID` to the target project ID and `VERCEL_TEAM_SLUG` for a team project. The default run reads the live firewall config and prints the changes. Add `--apply` to write and verify the rules listed in `WAKA_RULES`. The script authenticates with `VERCEL_TOKEN` or the local Vercel CLI login.

| Rule | Limit | Matches |
| --- | --- | --- |
| `waka-auth-send-code` | 5 per 10 minutes per IP | send sign-in or email-change code |
| `waka-auth-verify-code` | 10 per minute per IP | verify sign-in code |
| `waka-auth-invite-member` | 20 per 10 minutes per IP | single invite member and resends |
| `waka-org-invite-batch` | 20 per 10 minutes per IP | batch invite members (`POST /api/orgs/{orgId}/invitations/batch`) |
| `waka-auth-third-party-sign-in` | 3 per 10 seconds per IP | other `/api/auth/sign-in/*` (Google, AIsa) |
| `waka-auth-other` | 100 per 10 seconds per IP | remaining `/api/auth/*` except `get-session` |
| `waka-sign-in-code-email` | 5 per hour per email | sign-in and email-change codes sent to one address, from any IP |

The per-email rule is checked by the app ([sign-in-code-limit.ts](../apps/web/lib/auth/sign-in-code-limit.ts)) with `@vercel/firewall`'s `checkRateLimit`, keyed by an HMAC of the email so neither the WAF nor logs hold addresses. It runs only when `VERCEL_ENV=production`. If the rule is missing in the WAF the request is let through and an error is logged; if the WAF call fails the endpoint returns 500 and no mail is sent. Over the limit the app answers `429 SIGN_IN_CODE_EMAIL_LIMIT`.

**Better Auth throttle.** In production, the password sign-in and sign-up endpoints in password mode each allow 10 requests per minute.

**Vercel BotID.** Requests to send an email code pass a BotID check (Basic level). A failed check returns 403 `VERIFICATION_FAILED`, and a BotID outage returns 500. Outside production the check treats every request as human. [Browser configuration](../apps/web/instrumentation-client.ts) and [shared endpoints](../apps/web/lib/auth/bot-protection.ts)

Sign-in sessions record the client IP only from Vercel's `x-vercel-forwarded-for` header.

## Dev header auth

For local development and the e2e stack only, a request can act as a user without a session. It requires `NODE_ENV` other than `production` **and** `WAKA_DEV_HEADER_AUTH=1` (or `true`); in production the flag is ignored. A real session cookie always takes precedence. Then:

- `x-waka-user-id` names the acting user, or `WAKA_DEV_DEMO_USER_ID` supplies a default.
- `WAKA_DEV_DEMO_ORG_ID` forces the active team in `/api/me/context`.

The server logs a warning on first use. Code: [session-user.ts](../apps/web/lib/auth/session-user.ts).

## Chat identity

Chat channels resolve the person behind a message to a member of a team. Setup per channel is in [channels.md](channels.md).

- **Web chat**: the signed-in session, in the active team ([`#web-chat`](channels.md#web-chat)).
- **WhatsApp**: each member links their own number from Chat apps by sending a code to the team's business number ([`#whatsapp`](channels.md#whatsapp)).
- **Telegram**: each member links from Chat apps by opening the bot and pressing Start ([`#telegram`](channels.md#telegram)).
- **Slack**. Workspace senders use their verified OpenWaka account if it is already on the connected team. Other full workspace members get a Slack-only membership for chat; Slack guests get none and cannot use Waka. Slack-only members appear on the Members page with a Slack label and have no web sign-in or administrator role. [Slack](channels.md#slack)
