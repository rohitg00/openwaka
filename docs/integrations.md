# Integrations

OpenWaka reaches outside services in two ways, both managed on the console's **Integrations** page (`/connector`):

| | What it is | Who configures it | Where the agent sees it |
| --- | --- | --- | --- |
| [Connectors](#connectors) | Accounts at third-party services (a catalog run by OOMOL), each connected once and then used through four generic tools | Any member for a Private account, an admin for a Team account | `connector_*` tools |
| [Custom MCP servers](#custom-mcp-servers) | Remote MCP servers a team admin adds by URL | Admins | Tools discovered from the server at turn time |

The built-in AIsa data tools are neither. They need no connection and no account, only the deployment's `AISA_API_KEY`; see [agent.md](agent.md).

## Connectors

A connector is an authorized account at a service such as a shop platform, an ad network or a SaaS app. The service catalog, the sign-in flows and the action execution all run on OOMOL's hosted [OpenConnector](https://github.com/oomol-lab/open-connector) service (`https://connector.oomol.com`). OpenWaka keeps the list of accounts per team, decides who may use each one, and calls OOMOL when the agent runs an action.

### Setup

Connectors are optional and switched on by environment variables (full list in [deploy/env.md](deploy/env.md)):

| Variable | Purpose |
| --- | --- |
| `OOMOL_PERSONAL_API_KEY` | Team key. Reads the service catalog and action schemas, and manages provider configs. Without it connectors are off. |
| `OOMOL_PROJECT_API_KEY`, `OOMOL_PROJECT_ID` | Project credentials. Connect and disconnect accounts, and execute actions. Execution needs both of these and the team key. |
| `OOMOL_ORGANIZATION_NAME` | Optional. The deployer's OOMOL team name. |
| `OOMOL_CONNECTOR_BASE_URL` | Optional. Defaults to `https://connector.oomol.com`. |
| `WAKA_CONNECTOR_OAUTH_APPS` | Optional. OAuth apps the deployment provides for services without a hosted client; see [Apps provided by the deployment](#apps-provided-by-the-deployment). |

The OAuth return address is built from the app's public URL (`BETTER_AUTH_URL`). In production a deployment without it cannot start an OAuth sign-in.

When the team key is missing, the Integrations page shows "The integration catalog isn't set up on this deployment", the account endpoints answer `503 connector_runtime_unconfigured`, and the agent has no `connector_*` tools. Custom MCP servers are unaffected. With the team key but not the project credentials, the catalog can be browsed but accounts cannot be connected, and the agent can search the catalog but cannot execute actions.

### Catalog list

The public [directory](../apps/web/components/landing/integration-directory.tsx) filters a featured list in the browser. Choosing a service opens a localized draft in web chat through the existing login destination. The user sends the request and completes authorization separately. The directory needs no access to the team catalog or connected accounts.

`GET /api/orgs/:orgId/connectors` returns the full catalog visible to the member in one response. A service appears if it can be connected or the member can see an existing account for it. The response includes category totals, search aliases, account counts and usage based on the member's visible turns in the last 30 days. Services arrive in Popular order. The console handles search, filtering, sorting and pagination from that list.

Instances share the OOMOL summaries and connectability results in the Next.js Data Cache with one-hour revalidation. The list reads account counts and usage for the current member on each request. See [catalog-connection.ts](../apps/web/lib/api/catalog-connection.ts).

### Private and Team accounts

Every account belongs to one team, and its scope decides who can use it. The console says **Private** and **Team**; the API and the agent tools say `personal` and `team`.

| | Private | Team |
| --- | --- | --- |
| Usable by | Only the member who added it, within this team | Every member of the team, and scheduled team tasks |
| Who can add it | Any member | Admins |
| Who can disconnect, reconnect or rename it | The owner | Admins |
| Who can change its scope | Admins (for accounts they can see) | Admins |

A service can have several accounts (for example two shops). Each has an account name, 1 to 40 characters, unique per team and service across Private and Team accounts. The agent picks an account by name and scope, and asks when more than one matches. Another member's Private account is invisible, to admins as well.

An account is **active** when it can run actions, **reconnecting** while a sign-in is in progress (an attempt is abandoned after one hour), and **expired** when the service rejected the sign-in or the attempt did not finish. An expired account is reconnected from the console; the account name and scope are kept.

### Connecting an account

The service page offers the sign-in modes the service supports:

- **One-click authorization (OAuth).** The console opens a popup to the service. After approval OOMOL returns to `/connector/callback` (`apps/web/app/(app)/connector/callback/page.tsx`), which tells the opener and closes the popup; if the popup was not used, it goes back to the service page. The page then confirms the attempt with OOMOL.
- **API key** and **entered credentials.** The values are sent to OOMOL and are not stored by OpenWaka.

**From a chat** (web chat, Slack, and private Telegram and WhatsApp chats). When the agent needs an account that is missing or expired, or the person asks to connect one, the chat shows the requester a private sign-in link and the turn waits for it (eve's interactive sign-in, [connector-sign-in.ts](../apps/web/agent/lib/connector-sign-in.ts)):

1. The link `/connect/<token>` is encrypted ([connect-link.ts](../apps/web/lib/connect-link.ts)): team, member, service, scope, the account to reconnect if any, eve's callback URL and a one-hour expiry. Opening it shows whose account it is for and starts nothing, so link previews and a forwarded link use nothing up. When the browser is signed in to the web app as the requester and there is only a sign-in to start (no account to choose, no admin sign-in needed), the page skips itself on the server: it redirects to `GET /api/connect/start?token=…`, which checks the same again and starts the sign-in (anyone else, and any request that is not a top-level GET of a document, such as a prefetch, prerender, `HEAD` or embed, is sent back to the page with `?stay=1` and uses nothing up). A Team account needs the requester signed in to the web app as an admin. An account that already works can be chosen instead of signing in again.
2. **Continue** posts to `/api/connect/start`, which starts the OAuth sign-in with the return address `/connect/callback` and keeps the attempt in an HttpOnly cookie, one per attempt.
3. `/connect/callback` confirms the attempt with OOMOL, then posts the result to eve's callback, which resumes the turn. eve answers 404 both when the turn stopped waiting and when it could not take the result, so a 404 is retried; the account stays saved either way. The page shows the result; while OOMOL has not reported yet it checks again every few seconds.
4. The account is usable at once, Private or Team, and the resumed turn continues the original request. Once the sign-in finishes or is cancelled, Slack DMs update the connect card via `chat.update`, shared Slack channels replace the requester-only ephemeral card via the captured `response_url`, Telegram edits the card in place, and web chat replaces the button with the settled status. A Private link requires a direct chat and is sent only to the requester, is single-use and expires in an hour; the browser that opens it is not otherwise checked against the chat user.

Services that need an API key or entered credentials are connected on the service page; the chat link says so. A scheduled run never shows a sign-in link.

`/api/connector-oauth/callback` is the redirect URI given to a service's OAuth app. It redirects (302) to OOMOL's own callback with the query string unchanged ([proxy.ts](../apps/web/proxy.ts)).

Some services have no OAuth client hosted by OOMOL, or need one per team. For those an admin registers the team's own OAuth app on the service page: client ID, client secret and the requested permissions, using the callback URL the page shows. Each team can register one app per service; members then authorize their own accounts against it. The app lives only in OOMOL, as a provider config whose slug is derived from the team and service; OpenWaka keeps no copy of the secret. The deployment can also [provide an app](#apps-provided-by-the-deployment) for such a service, so teams can connect without registering their own; a team's own app takes precedence over it.

`/api/orgs/:orgId/connectors/:service/oauth-application` manages the app, admins only ([route](../apps/web/app/api/orgs/%5BorgId%5D/connectors/%5Bservice%5D/oauth-application/route.ts), `saveOAuthApplication` and `deleteOAuthApplication` in [catalog-connection.ts](../apps/web/lib/api/catalog-connection.ts)):

| Method | Body | Result |
| --- | --- | --- |
| `POST` | `{ clientId, clientSecret, scopes, extra?, secretExtra? }` | Creates the app. `409 oauth_application_exists` if the team already has one. |
| `PUT` | Same as `POST` | Replaces the app. `404 not_found` if the team has none. |
| `DELETE` | None | Removes the app. `404 not_found` if the team has none. The service then uses the deployment's app if it provides one, otherwise OOMOL's hosted client if it has one, and otherwise needs setup again. |

The form uses the provider's non-`connectOnly` `clientConfigFields` and pre-fills public defaults. For example, QuickBooks Online defaults to `extra.environment = "production"`. A `connectOnly` field belongs to an individual sign-in: optional `connectOnly` fields are omitted from app setup (using provider defaults at sign-in), while a required `connectOnly` field or an unsupported field declaration blocks app setup with `409 oauth_fields_unsupported`. Hosted clients still use provider defaults for optional fields.

[Field validation](../apps/web/lib/connector-connect-mode.ts) runs before replacement. Both objects accept only keys declared for that location. Values are trimmed strings up to 4,096 characters, including JSON supplied as valid JSON text. Only `extra` accepts string arrays (up to 32 nonempty items, one per line in the form). Empty optional values are omitted. Unknown keys, missing required values and violations of provider limits return `400 invalid_input`.

The form and server reject masked values for the client secret, password inputs and all `secretExtra` fields with `400 oauth_client_secret_masked`. [`maskedOAuthSecret`](../apps/web/lib/connector-oauth-scopes.ts) detects values made only of mask characters or containing a run of four or more (such as `*`, `•` or `·`). Saving does not otherwise verify the secret.

OOMOL provider configs cannot be edited, so `PUT` deletes the old config and creates a new one with the same slug. Before either `PUT` or `DELETE` touches OOMOL, every account authorized through the old app, Private ones included, becomes **expired** with its OOMOL identifiers cleared: the trigger queues their revocation, and a reconnect uses the team's current app (or the deployment's app, or the hosted client) instead of failing with `oauth_application_missing`. Unnamed sign-in attempts on the old app are deleted. OpenWaka then asks OOMOL to disconnect those accounts (best effort) and delete the config. If that delete fails, the app stays and the expired accounts reconnect against it; if creating the replacement fails, the team has no app until an admin saves one. Accounts authorized through the deployment's app are not touched by either.

Where OOMOL declares selectable permissions, the page lists them as options. Each option has a label, a risk level (standard, sensitive or destructive), and may be required, selected by default, or depend on another option. Dependencies are added automatically, required options cannot be cleared, and at most 256 scopes of up to 256 characters are accepted ([connector-oauth-scopes.ts](../apps/web/lib/connector-oauth-scopes.ts)).

### Apps provided by the deployment

A deployment can provide an OAuth app for a service, typically one without a hosted client, so any team can connect it without registering its own app. The operator registers the app at the service with the redirect URI `<BETTER_AUTH_URL>/api/connector-oauth/callback`, then sets `WAKA_CONNECTOR_OAUTH_APPS` to a JSON object keyed by service ID (the last part of the service page URL, `/connector/<service>`), read by [connector-oauth-apps.ts](../apps/web/lib/connector-oauth-apps.ts):

```json
{
  "bling": { "clientId": "<client id>", "clientSecret": "<client secret>" },
  "example_erp": {
    "clientId": "<client id>",
    "clientSecret": "<client secret>",
    "scopes": ["orders:read"],
    "extra": { "environment": "production" },
    "secretExtra": { "partnerKey": "<partner key>" }
  }
}
```

`clientId` and `clientSecret` are required. `scopes`, `extra` and `secretExtra` follow the same rules as a team's app above; without `scopes` the app asks for the permissions the service selects by default.

A new sign-in uses, in order, the team's own app, the deployment's app, OOMOL's hosted client; with none of them the service needs setup. A reconnect keeps the app the account was authorized with, unless that was an earlier version of the deployment's app (see below). This applies on the console and to chat sign-in links alike.

On the service page an admin sees "Using the OAuth application provided by this deployment" instead of the setup form, and can still register the team's own app; removing it returns the team to the deployment's app. The client ID and secret never leave the server: the console and the API only learn that the deployment provides an app (`deploymentAvailable` in the account list's `oauthSettings`).

All teams share one OOMOL provider config per deployment app, created on the first sign-in with a slug derived from the service and the app's values (`waka-deployment-<hash>`). Each team still authorizes its own accounts, as itself. Saving, replacing or removing a team's own app does not touch accounts on the deployment's app. Because the slug changes with any value, editing an entry (for example rotating the secret) creates a new config on the next sign-in: accounts on the old one keep working, and a reconnect moves them to the new one. Removing an entry stops new sign-ins through it; connected accounts keep working, and a reconnect then needs the team's own app. OpenWaka does not delete configs it no longer uses.

The setting is checked when the web server starts and during the Vercel build, like the billing settings. Invalid JSON, a key that is not a service ID, an unknown field, a missing, blank or overlong value, a masked secret, or malformed `scopes`, `extra` or `secretExtra` stops the start with an error naming the entry and field but never a value. Rules that come from the catalog are checked when the service is used: if the service has no OAuth sign-in, needs a value per sign-in, or the entry misses a required field, sets an undeclared one or asks for permissions the service does not offer, the entry is ignored and the service behaves as if the deployment provided no app. Without the setting nothing changes.

### What is stored

| Where | What |
| --- | --- |
| `Connection` table | One row per account: team, `ownerMemberId` (null for a Team account), account name, `provider` (the OOMOL service), `status`, who added it, and the OOMOL identifiers needed to execute (`connectedAccountId`, `providerConfigId`, `remoteProjectId`, plus the pending sign-in's request id). `remoteUserId` is the identity used at OOMOL: the team id for a Team account, the member id for a Private one. |
| OOMOL | The credentials and tokens themselves. |
| `ConnectorRevocation` table | When a `Connection` row is deleted or its authorization replaced, a database trigger records the remote identifiers (no credentials) so the OOMOL side can be revoked. Disconnecting from the console also asks OOMOL right away. |

Rows are tied to the team and, for Private accounts, to the member: deleting the member or the team deletes the accounts. Queries live in [connector.ts](../packages/db/src/connector.ts) and [catalog-connection.ts](../apps/web/lib/api/catalog-connection.ts); the OOMOL HTTP clients are in [packages/connector-client](../packages/connector-client/src/index.ts).

Nothing in the app reads `ConnectorRevocation` rows back to retry a failed remote revoke; the rows are the record of what still has to be revoked.

### How the agent uses connectors

[connectors.ts](../apps/web/agent/tools/connectors.ts) registers five tools for a member's turn (and a scheduled run, which only sees Team accounts):

| Tool | Does |
| --- | --- |
| `connector_search_actions` | Searches the catalog by keyword and reports which accounts the person can use for each hit |
| `connector_list_actions` | Lists a service's actions |
| `connector_get_action` | Reads an action's schema and operation type (`read`, `write` or `destructive`) |
| `connector_execute_batch` | Shows one approval for 2–20 outgoing actions using the same connected service, account and scope, and reports each outcome |
| `connector_execute_action` | Runs an action with the chosen account; with no account, or an expired one, it sends the sign-in link first |
| `connector_connect` | Connects or reconnects an account when the person asks |

Rules enforced in code:

- Accounts are resolved from the database for the current team and member; the model passes only the account name and scope, never an identifier.
- When a team admin asks to connect a new service from a direct chat (or runs an action with no account yet) without specifying `personal` or `team`, the tool returns `scope_required` so the agent confirms personal vs team first via `ask_question` before sending a sign-in link. Verified internal Slack rooms can use only `team` connections. External and unverified rooms cannot use connectors or team MCP. In direct chats non-admins default to `personal`, and reconnecting an existing account reuses its existing scope.
- Outgoing and destructive actions wait for the person's [approval](security.md#actions-that-need-a-members-approval). In a scheduled run it is denied, with a request to ask in chat.
- If OOMOL reports the sign-in as expired, the account is marked expired; the next attempt sends the person a link to reconnect it. When email is configured, the call that marks it expired also emails the account's owner (a private account) or the team's admins (a team account) a link to reconnect it on `/integrations`.
- For a provider rejection such as HTTP 400 or 422, the action result includes the public error code and up to 500 characters of sanitized diagnostic text when available. The model can use a named field or validation error to correct its arguments.
- A write whose outcome is unknown (timeout, network error) is reported as unknown so the model checks the effect before retrying.
- Results are marked untrusted, and results over 20 KB are offloaded to the sandbox for reading.

## Custom MCP servers

A team admin can add remote [MCP](https://modelcontextprotocol.io) servers. Their tools become available to every member's turns in that team.

### Adding and managing

On the **Custom MCP** tab of Integrations:

| Action | Who |
| --- | --- |
| See the list and a server's tools; run **Test connection** on a saved server | Any member (members see only the server's origin, not the full URL, and probe errors without server details) |
| Add, edit, enable or disable, delete, authorize; test unsaved values | Admins |

A server has a name (1 to 40 characters, unique per team), a URL, and an auth type. Constraints, from [mcp.ts](../packages/connector-client/src/mcp.ts) and [mcp-servers.ts](../apps/web/lib/api/mcp-servers.ts):

- **Transport:** Streamable HTTP only. The URL must be `https://`, at most 2048 characters, with no embedded username or password.
- **Auth:** one of
  - none;
  - a Bearer token (sent as `Authorization: Bearer ...`);
  - custom headers, up to 10, for API keys such as `X-API-Key` (names must be valid HTTP tokens, values at most 4096 characters, reserved transport headers are refused);
  - OAuth.
- **Credentials are write-only.** After saving, the browser gets the auth type and header names, never the values. Editing auth replaces the old credentials entirely. Changing a static-auth server's host requires entering the credentials again; changing an OAuth server's URL discards its grant and it must be authorized again.
- **Test connection** performs the MCP handshake, lists the tools (up to 500) and shows the server's declared name and version. Responses are capped at 4 MiB and each test times out at 15 seconds. The detail page tests when it opens.
- **Icons:** a custom server has only a URL, so the page tries the icon the server declares, then the favicon of its host and registrable domain, then a generic icon ([mcp-icon.ts](../apps/web/lib/mcp-icon.ts)).

### OAuth

For a server that uses OAuth, an admin presses **Authorize** on its detail page. OpenWaka registers itself with the server's authorization server, or presents its client metadata document at `/oauth/mcp-client` on HTTPS deployments, and uses PKCE. The authorization server returns to `/api/mcp-oauth/callback`, which exchanges the code, stores the grant and sends the popup to `/connector/callback`. Servers that require an app registered by hand in a developer console are not supported.

The code verifier and state live in an encrypted, `HttpOnly` cookie bound to the admin and the server, for 10 minutes; no table holds them. Access tokens are refreshed when a turn needs them, under a row lock so concurrent refreshes do not spend a rotated refresh token twice ([mcp-oauth.ts](../apps/web/lib/api/mcp-oauth.ts), [mcp-server.ts](../packages/db/src/mcp-server.ts)).

### Storage and encryption

The `McpServer` table holds one row per server: name, URL, `enabled`, the creator, and at most one credential column. `headersCiphertext` holds the static headers as one JSON object; `oauthCiphertext` holds the OAuth client, endpoints and tokens. A check constraint refuses a row with both.

Both columns are AES-256-GCM ciphertext. The key comes from `CHANNEL_SECRET_KEY`; if it is unset, the deployment falls back to `BETTER_AUTH_SECRET` and then to a key derived from the database secret ([channel-secret.ts](../packages/db/src/channel-secret.ts)). Changing the key makes existing credentials unreadable, so those servers must be re-entered. See [deploy/env.md](deploy/env.md).

### Network safety

Every connection, not only the one at save time, resolves DNS and refuses private, loopback, link-local and reserved addresses. This also blocks DNS rebinding. Redirects are refused and responses are size-limited. Credentials are redacted from anything the server echoes back, including errors and tool results.

`WAKA_MCP_ALLOW_PRIVATE=1` lifts the HTTPS and private-address rules. It is for local development and end-to-end tests only; do not set it on a deployment that accepts servers from users.

### How tools reach a turn

For each turn, [mcp.ts](../apps/web/agent/connections/mcp.ts) lists the team's enabled servers and gives Eve one MCP connection per server. Eve discovers each server's tools when the model searches for them (`eve__search`) and calls them with `eve__tool`; the prompt only tells the model to do this and to send admins to Integrations to configure a server. See [agent.md](agent.md).

- Only the turn's own team's servers are used, and the member must still belong to the team.
- A tool the server marks read-only runs without asking. Any other tool waits for the person's approval, and is denied in a scheduled run.
- Results are marked untrusted, and results over 20 KB are offloaded to the sandbox.
- A disabled server is skipped but keeps its configuration. A server that fails mid-turn returns a failed tool call to the model; no connection status is stored.
