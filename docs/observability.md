# Observability

OpenWaka writes agent lifecycle events to its server logs by default. The web app can also export traces and key event logs over OpenTelemetry, send product analytics to PostHog, report real-user performance to Vercel Speed Insights, and publish a Google Search Console verification tag. All four are off until their variables are set. Variable details are in [Environment variables](deploy/env.md#observability-and-analytics). [Privacy and telemetry](privacy.md) lists everything a deployment sends and to whom.

| Signal | Source | Off by default |
| --- | --- | --- |
| Agent lifecycle logs | [Eve instrumentation](../apps/web/agent/instrumentation/telemetry.ts) | No |
| Agent traces and web searches | [OpenTelemetry agent traces](../apps/web/agent/instrumentation/traces.ts) | Yes |
| Request traces | [instrumentation.ts](../apps/web/instrumentation.ts), [telemetry.ts](../apps/web/lib/telemetry.ts) | Yes |
| Event logs for alerts | [event-log.ts](../apps/web/lib/event-log.ts) | Yes |
| Alert metrics | [event-metrics.ts](../apps/web/lib/event-metrics.ts) | Yes |
| Product analytics | [lib/analytics](../apps/web/lib/analytics/) | Yes |
| Advertising attribution (Meta Pixel) | [meta-pixel.ts](../apps/web/lib/analytics/meta-pixel.ts), [html-document.tsx](../apps/web/components/html-document.tsx) | Yes |
| Real-user performance | [root-document.tsx](../apps/web/components/root-document.tsx) | Yes |
| Search metadata | [root-document.tsx](../apps/web/components/root-document.tsx), [robots.ts](../apps/web/app/robots.ts), [sitemap.ts](../apps/web/app/sitemap.ts) | Verification tag only |

When billing is on, model cost per turn is recorded for credits by [credits.ts](../apps/web/agent/hooks/credits.ts) (see [Billing](billing.md)).

## Feature flags

[Server-side flags](../apps/web/lib/feature-flags.ts) use their code defaults without configuration. To enable Vercel Flags, set the server-only `FLAGS` SDK key or connection string in the environment running Eve. The client evaluates rules locally with evaluation metrics disabled. An error or a wait over 500 ms returns the flag's default.

For a self-hosted deployment or local override, set `WAKA_FLAG_<NAME>` using the uppercase flag key with punctuation replaced by underscores. A nonempty override takes precedence over Vercel. Use `1`, `true`, `on` or `*` to enable, `0`, `false` or `off` to disable, or a comma-separated list of exact team IDs, user IDs or case-insensitive email addresses. Only matching entities supplied by the caller qualify.

The [Slack Connect permissions](channels.md#slack-connect-permissions) flag `slack-external-permissions` defaults to off. It uses only `team.id`. Set `WAKA_FLAG_SLACK_EXTERNAL_PERMISSIONS` to a team ID for local testing.

The [Slack external UX](channels.md#identity) flag `slack-external-ux` defaults to off. To try it for one team, target its OpenWaka `team.id` in Vercel Flags or set `WAKA_FLAG_SLACK_EXTERNAL_UX=org_beta_1` with your team ID. Refusals supply only `team.id`. Review cards also supply the requester's OpenWaka `user.id`. Neither passes email.

## Agent lifecycle logs

Eve writes one JSON line to the server console when an operation settles. Search for its `event` name and filter by `sessionId` or `turnId` to follow a turn across calls. The logger runs in every environment with no collector, credentials, database writes or network requests. Set `WAKA_AGENT_TELEMETRY=0` or `false` to disable it. The switch ignores case and surrounding whitespace.

Every record includes `event`, `sessionId` and Eve’s `outcome`. It also includes `turnId` when Eve associates the operation with a turn and `durationMs` when the matching start was observed. Duration measures elapsed wall-clock time, including any approval wait.

| Event | Operation | Additional fields |
| --- | --- | --- |
| `waka.agent.turn` | One agent turn | None |
| `waka.agent.tool` | One tool, skill, agent or control call | `tool` and `kind` from the request. A failure can include a recognized `errorType` code. |
| `waka.agent.model` | One provider call | On completion, a recognized `finishReason` and finite numeric `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` (prompt-cache reads and writes), `costUsd`, when supplied. Zero values are preserved. |

Eve supplies the capability name and kind only at the start of a call. If that state is missing, the tool record still reports the outcome. Eve can copy a tool argument into the capability name, so the logger keeps known OpenWaka and Eve names and uses the capability kind for other names, including custom skills and MCP tools.

The [instrumentation](../apps/web/agent/instrumentation/telemetry.ts) declines inputs and outputs for every audience. The [log formatter](../apps/web/agent/lib/agent-telemetry.ts) selects fields individually. These logs never include conversation text, prompts, tool arguments, results, labels, error messages or provider metadata. This logger requests no AI SDK content capture and sets no Workflow retention policy. Opt-in [agent tracing](#agent-traces) has its own content policy and can run alongside it.

## OpenTelemetry traces

`register()` in [instrumentation.ts](../apps/web/instrumentation.ts) runs once per Next.js runtime (Node and Edge). It first validates the billing settings, then registers `@vercel/otel` only when an export destination exists.

Export turns on when any of these is set, unless it is switched off:

| Condition | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Export on. |
| `VERCEL_OTEL_ENDPOINTS` (set by a Vercel observability integration) | Export on. |
| `OTEL_SDK_DISABLED=true` or `OTEL_TRACES_EXPORTER=none` | Export off, overriding the above. |

With none of them set nothing is registered. The destination, headers and protocol come from the standard `OTEL_EXPORTER_OTLP_*` variables, or from the Vercel integration. Only traces are exported: the spans Next.js and `@vercel/otel` create for requests.

| Setting | Value |
| --- | --- |
| Service name | `OTEL_SERVICE_NAME`, default `waka-web` |
| `deployment.environment.name` | `VERCEL_ENV`, else `NODE_ENV`, else `development` |

### URL redaction before export

When a web span ends, [`stripQuerySpanProcessor`](../apps/web/lib/telemetry.ts) removes query strings and fragments from `http.target`, `http.url`, `url.full`, `url.path`, `next.rsc.url` and URLs in span and event names, `next.span_name` and `resource.name`. It deletes `url.query` from span and event attributes. In other text attributes and status messages it removes queries from credential-bearing links.

Join tokens, invitation IDs, sealed connect tokens, shared document IDs and Telegram bot tokens in API and file download paths are replaced with placeholders. The rest of the path stays visible, including the action or Telegram API method.

[telemetry.test.ts](../apps/web/lib/telemetry.test.ts) covers exporter activation and URL redaction. The e2e stack points the exporter at a local collector ([fake-otlp.mjs](../scripts/e2e/fake-otlp.mjs)).

## Event logs

[`logEvent`](../apps/web/lib/event-log.ts) exports a few key events as OpenTelemetry log records over OTLP/HTTP (protobuf), so a collector such as Grafana Loki can alert on failure counts and ratios.

| Condition | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` (records go to `<url>/v1/logs`) or `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Event logs on. |
| `OTEL_SDK_DISABLED=true` or `OTEL_LOGS_EXPORTER=none` | Event logs off, overriding the above. |

`VERCEL_OTEL_ENDPOINTS` and the traces endpoint carry traces only and don't turn event logs on. The [Eve alert hook](../apps/web/agent/hooks/event-log.ts) subscribes to turn outcomes for logs, model usage for metrics, and failed model attempts for either signal. It registers no handlers when both signals are off. Eve discovers hook subscriptions at build time. Configure the destinations for both build and runtime, then redeploy after changing them. Headers come from `OTEL_EXPORTER_OTLP_HEADERS`. The resource carries the same `service.name` and `deployment.environment.name` as traces; set `OTEL_SERVICE_NAME` to tell deployments apart.

Both the Next.js web app and the separately built Eve service emit events. The logger provider is created on the first event in each Node process and never on Edge. On Vercel each event flushes its batch right away, and `waitUntil` keeps the function alive until the export settles. A long-lived server exports on the batch timer (one second). Export failures are swallowed and never affect a turn, a reply or a webhook.

Each record's body and `eventName` are the event name. Attributes are an allowlist; strings are trimmed and cut to 64 characters (`detail` 100, `route_path` 128), booleans are kept, and anything else is dropped. Records never include message content, user text, tokens, emails or secrets.

| Event | Severity | Emitted by | Attributes besides `event` |
| --- | --- | --- | --- |
| `turn.completed` | INFO | A turn settles `completed` ([turn-events.ts](../apps/web/agent/lib/turn-events.ts)) | `org_id`, `platform`, `trigger`, `duration_ms` (only when the turn started on the same instance), `reason` when the turn has no reply text: `no_reply` when the model called `no_reply`, else `empty_reply` (the person saw nothing) |
| `turn.failed` | ERROR | A turn settles `failed` (`reason` is Eve's error code, or `unknown`), or the [credits hook](../apps/web/agent/hooks/credits.ts) cancels it (`reason: credits_exhausted`) | `org_id`, `platform`, `trigger`, `reason` |
| `agent.report` | WARN | A scheduled run calls `report_problem` ([report_problem.ts](../apps/web/agent/tools/report_problem.ts)) | `org_id`, `platform`, `trigger`, `reason` (`missing_tool`, `account_expired`, `source_unavailable`, `instruction_unclear` or `other`) |
| `channel.send_failed` | ERROR | A final WhatsApp, Telegram or Slack reply fails after its retry ([final-reply.ts](../apps/web/agent/lib/final-reply.ts)) | `platform`, `reason` (HTTP status, `network` or `send_error`) |
| `webhook.failed` | ERROR | A WhatsApp, Telegram or Slack webhook answers 5xx or throws ([`withWebhookEvent`](../apps/web/lib/event-log.ts)) | `platform`, `reason` (`http_<status>` or `exception`) |
| `channel.health` | INFO when `ok`, else ERROR | The [channel health schedule](../apps/web/agent/schedules/channel-health.ts) probes each configured chat channel ([channel-health.ts](../apps/web/agent/lib/channel-health.ts)) | `platform`, `ok` (boolean), `reason` when not ok; WhatsApp adds Meta's `status` and `quality`; Telegram `webhook_error` adds `detail`; Slack adds `org_id` and `channel_id` (the internal connection ID) |
| `http.failed` | ERROR | A Next.js render, route handler, server action or proxy throws (`onRequestError` in [instrumentation.ts](../apps/web/instrumentation.ts)) | `route_type`, `route_path` (the route file pattern, such as `/api/teams/[id]/route`), `method` |
| `billing.failed` | ERROR | Stripe webhook rejects the request or processing fails (`webhook_error`), a failed subscription renewal is still open (`stripe_invoice_failed`), an automatic purchase fails or its card needs action (`auto_top_up_failed`), or a turn charge cannot be recorded (`credit_charge_failed`) | `reason`, internal `org_id` when known |
| `email.send_failed` | ERROR | [Resend delivery](../apps/web/lib/email.ts) receives an unsuccessful response or the send request throws | `reason` (`http_<status>`, `network`, `timeout`) |
| `sandbox.failed` | ERROR | Workspace image preparation, session open or workspace mounting fails | `reason` (`prepare_failed`, `open_failed`, `mount_failed`), internal `org_id` when known |
| `storage.failed` | ERROR | An [S3 workspace store operation](../apps/web/lib/api/blob-runtime.ts) fails, including memory reads and writes | `reason` (`read_failed`, `write_failed`), internal `org_id` when supplied by the caller |
| `upstream.failed` | ERROR | OOMOL action or catalog calls, AIsa HTTP requests, or individual items in an AIsa batch report provider failures | `provider` (`oomol`, `aisa`), `reason` (`auth`, `quota`, `rate_limit`, `timeout`, `network`, `server_error`), internal `org_id` when known |
| `model.failed` | ERROR | Eve retries a failed attempt or settles a model run as failed | `reason` (`rate_limit`, `timeout`, `server_error`, `error`), `org_id`, `platform`, `trigger` when available |

These six events accept only their listed dimensions and reason codes. Missing objects, expected storage version conflicts, missing user connections and ordinary input validation errors do not generate provider alerts. A credit-balance cancellation emits only the existing turn failure.

`platform` is `web`, `whatsapp`, `telegram` or `slack`; `trigger` is `message` or `scheduled`. Other cancelled turns log nothing. Web chat replies stream in the HTTP response and have no separate send to fail. Failure ratio: `turn.failed / (turn.failed + turn.completed)`.

### Channel health

The schedule runs on the [reminder cadence](scheduled-tasks.md) (every minute outside Vercel and on Vercel Pro or Enterprise, every 15 minutes otherwise) and logs one `channel.health` and records the [alert metrics](#alert-metrics) per configured channel; unconfigured channels record nothing. Each request times out after 10 seconds; a timeout or network error is `reason: exception` and never fails the schedule.

| Channel | Probe | `reason` when not ok |
| --- | --- | --- |
| WhatsApp (deployment number) | Graph API `GET /{phone-number-id}?fields=status,quality_rating,…` with the adapter's API version | `token_invalid` (HTTP 401 or Graph error 190), `number_status_<STATUS>` (status other than `CONNECTED`), `quality_RED`, `http_<status>` |
| Telegram (deployment bot) | `getMe`, then `getWebhookInfo` | `token_invalid`, `webhook_missing` (no URL, or not this deployment's `/eve/v1/telegram`), `webhook_error` (Telegram's last delivery error is under 5 minutes old; `detail` is its message, cut to 100 characters with tokens removed), `webhook_backlog` (over 20 pending updates), `http_<status>` |
| Slack (each team's connection) | `auth.test` | `token_invalid` (`invalid_auth`, `token_revoked` and similar), `api_<error>`, `http_<status>` |

`http.failed` reports thrown errors only: a handler that returns a 5xx response itself is not logged, and Eve routes (chat webhooks) use `webhook.failed` instead. Request paths, query strings, headers, bodies and error text are never logged.

[event-log.test.ts](../apps/web/lib/event-log.test.ts) covers the on/off rule, attribute sanitizing and the webhook wrapper; [channel-health.test.ts](../apps/web/agent/lib/channel-health.test.ts) covers the probes and the metrics; [turn-events.test.ts](../apps/web/agent/lib/turn-events.test.ts) covers the turn events.

## Alert metrics

[event-metrics.ts](../apps/web/lib/event-metrics.ts) exports alert metrics over OTLP/HTTP (protobuf) to the same collector as the event logs. Alert on these; the event logs are for finding out why.

| Condition | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` (points go to `<url>/v1/metrics`) or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Metrics on. |
| `OTEL_SDK_DISABLED=true` or `OTEL_METRICS_EXPORTER=none` | Metrics off, overriding the above. |

| Metric (Prometheus name) | Type | Labels | Recorded by |
| --- | --- | --- | --- |
| `openwaka.channel.up` (`openwaka_channel_up`) | Gauge, 1 or 0 | `platform`, `channel_id` (Slack only) | Each [channel health](#channel-health) check |
| `openwaka.channel.health_checks` (`openwaka_channel_health_checks_total`) | Counter | `platform`, `ok`, `reason` (when not ok) | Each channel health check |
| `openwaka.http.failed` (`openwaka_http_failed_total`) | Counter | `route_type`, `method` | `onRequestError` in [instrumentation.ts](../apps/web/instrumentation.ts) |
| `openwaka.reminder.overdue` (`openwaka_reminder_overdue`) | Gauge | None | After successful dispatch, count active turn-mode reminders whose next slot is over five minutes late. The scheduler advances the slot before execution. A failed count omits the sample. |
| `openwaka.reminder.cron_up` (`openwaka_reminder_cron_up`) | Gauge, 1 or 0 | None | Each [reminder tick](../apps/web/agent/schedules/reminders.ts) records 1 on success or 0 when the tick throws. The overdue query runs only with metrics enabled. |
| `openwaka.model.cost_usd` (`openwaka_model_cost_usd_total`) | Counter | None | Each Eve model `usage.recorded` event adds its positive finite USD cost before billing markup. |
| `openwaka.model.failed` (`openwaka_model_failed_total`) | Counter | `reason` | One per failed model attempt, with the same reason codes as `model.failed`. |

The meter provider is created on the first point in each Node process and never on Edge. Counters are cumulative (the exporter's default, `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` overrides it), which Prometheus ingests without a delta-to-cumulative step. Each gauge is exported only in the collection after an observation ([`freshGauges`](../apps/web/lib/event-metrics.ts)): a cumulative gauge would repeat its last value from a warm instance after the schedule stopped, hiding a missing heartbeat. Every process gets its own `service.instance.id`, so counters from concurrent serverless instances stay separate series (Prometheus `instance` label) instead of looking like resets; aggregate over `instance` in queries. Points export every 60 seconds in a long-lived server. Both schedules flush at the end of a tick. On Vercel, `onRequestError` flushes before returning and model observations use `waitUntil` for the flush. For a missing reminder heartbeat, use a window longer than the deployment's [schedule cadence and jitter](scheduled-tasks.md#how-runs-are-triggered). Export failures are swallowed.

## Product analytics (PostHog)

PostHog measures the public website, the sign-up funnel, and what teams do next: connect chat apps and connectors, schedule tasks and pay. It needs a project key and an ingestion host (`https://us.i.posthog.com` or `https://eu.i.posthog.com`) for each SDK; with either missing that SDK does nothing. Use ingestion project keys, never personal API keys.

| SDK | Variables | Code |
| --- | --- | --- |
| Browser | `NEXT_PUBLIC_POSTHOG_KEY`, `NEXT_PUBLIC_POSTHOG_HOST` (inlined at build time) | [client.ts](../apps/web/lib/analytics/client.ts), started from [instrumentation-client.ts](../apps/web/instrumentation-client.ts) |
| Server | `POSTHOG_KEY`, `POSTHOG_HOST` | [server.ts](../apps/web/lib/analytics/server.ts) |

Use the same project for both so a visit and its conversions join up. Without a browser key and host, the SDK is not downloaded and sets no cookies or requests.

### Events

| Event | Sent by | Trigger |
| --- | --- | --- |
| `$pageview`, `$pageleave` | Browser | Page load and client navigation. |
| `waka_entry_clicked` | Browser | A public landing-page entry button. Properties: `signed_in`, `placement` (`navigation`, `hero`, `use_cases`, `getting_started`, `bottom`), `destination` (`/channels` or `/login`). |
| `waka_starter_clicked` | Browser | A member clicks a starter card in web chat. Properties: `skill` (the playbook name). |
| `waka_chat_message_sent` | Browser | A member sends a message in web chat. Properties: `first` (no earlier message of theirs in the conversation), `from_starter` (the message still begins with the clicked starter's command). |
| `waka_first_reply_received` | Browser | The reply to the member's first message ends, including one recovered after a lost connection. Recorded at most once, on the page that sent the message. |
| `waka_hint_shown`, `waka_hint_clicked`, `waka_hint_dismissed` | Browser | The hint above the web chat composer appears (once per page load for each hint), is followed or is dismissed. Properties: `hint` (`schedule` or `chat_apps`). |
| `waka_connector_opened` | Browser | A member opens a catalog service's page in Integrations, once the catalog confirms the service. Properties: `connector` (the catalog service ID). |
| `waka_signed_up` | Server | A web user is created. Sets the person property `email`. |
| `waka_signed_in` | Server | A session is created, including OAuth. |
| `waka_team_created` | Server | A team is created, including the automatic first team. Properties: `org_id`. |
| `waka_member_invited` | Server | A team member sends an email invitation. Properties: `org_id`, `method` (`email`). |
| `waka_invite_accepted` | Server | A user joins a team via email invitation or shareable join link. Properties: `org_id`, `method` (`email` or `link`). |
| `waka_scheduled_task_created` | Server | A member creates a scheduled task on the web or in a chat. Properties: `org_id`, and `channel` (`web`, `slack`, `telegram` or `whatsapp`) when created in a chat. |
| `waka_channel_connected` | Server | An admin installs or reinstalls Slack for the team, or a member links their own Telegram or WhatsApp account. Moving a linked account to another team counts as a new connection. Properties: `org_id`, `channel` (`slack`, `telegram` or `whatsapp`). |
| `waka_channel_disconnected` | Server | A working connection is removed: in the app, or for Slack also when the workspace uninstalls the app or revokes its token (attributed to the admin who installed it). Discarding an unused link code sends nothing. Properties: `org_id`, `channel`. |
| `waka_connector_connected` | Server | A connector account becomes usable: OAuth completes, or a key is accepted. Starting OAuth sends nothing. A custom MCP server counts when it is added, or when an admin authorizes it if it uses OAuth. Properties: `org_id`, `connector` (the catalog service ID, or `custom_mcp`), `auth` (`oauth`, `api_key`, `custom`, `headers` or `none`), `scope` (`team` or `personal`), `reconnect` (whether an existing account was signed in again). |
| `waka_connector_disconnected` | Server | A member disconnects a connector account on the web or in a chat, or an admin deletes a custom MCP server. Properties: `org_id`, `connector`. |
| `waka_payment_received` | Server | Stripe reports a paid invoice with an amount above zero ([payment-event.ts](../apps/web/lib/billing/payment-event.ts)). Attributed to the team's earliest owner, or earliest admin without one, because the webhook names no member. Properties: `org_id`, `kind` (`subscription_started`, `subscription_renewed`, `subscription_upgraded`, `top_up` or `auto_top_up`), `amount` (in major units, such as 20 for $20), `currency`. Later refunds are not subtracted. |
| `waka_deploy_clicked` | Server | A request to `/deploy`, the address behind the README's **Deploy with Vercel** button. See [Deploy clicks](#deploy-clicks). |

Every event carries `product: "waka"`. Server events also carry `source`: `web` for the web app, `agent` for something done in a chat, `slack` when Slack removed the connection, and `stripe` for payments. They run in Next.js `after` once the response is sent, or in the background in the Eve agent, with a 3-second timeout, no retry, and GeoIP disabled. A delivery failure is logged and never fails the action it records.

Properties hold internal IDs, fixed names and amounts only. Account names, workspace names, phone numbers, custom MCP names and URLs, task text and credentials are never sent. Stripe can deliver one invoice more than once, so each invoice has a fixed event ID and time and PostHog keeps one copy.

### Deploy clicks

`/deploy` ([route.ts](../apps/web/app/deploy/route.ts), [deploy-link.ts](../apps/web/lib/deploy-link.ts)) answers every request with a 302 to the Vercel clone URL in `VERCEL_DEPLOY_URL` and `Cache-Control: no-store`. After the response is sent it records `waka_deploy_clicked` with the server SDK. The redirect never waits for the event: without `POSTHOG_KEY` and `POSTHOG_HOST` (the usual self-hosted case) nothing is sent, and a failed or slow delivery (2-second timeout, no retry) is logged and dropped.

The event is personless (`process_person_profile: false`, a new distinct ID per click) and carries only these properties, each trimmed and cut to 64 characters, plus `product` and `source`:

| Property | Value |
| --- | --- |
| `utm_source`, `utm_medium`, `utm_campaign`, `utm_content` | The query parameters of the same name, when present. |
| `referrer_host` | The host of the `Referer` header, without path or query. |

The route reads no cookies, IP address or user agent, and GeoIP is disabled. Links to `/deploy` use these `utm_source` values:

| `utm_source` | Where the link is posted |
| --- | --- |
| `github` | The repository README (`utm_medium=readme`; the Simplified Chinese and Brazilian Portuguese READMEs add `utm_content=zh-CN` and `utm_content=pt-BR`) |
| `hn` | Hacker News |
| `x` | X |
| `reddit` | Reddit |
| `linkedin` | LinkedIn |
| `ph` | Product Hunt |
| `tabnews` | TabNews |
| `whatsapp` | WhatsApp |
| `youtube` | YouTube |

[deploy-link.test.ts](../apps/web/lib/deploy-link.test.ts) covers the redirect target, the captured properties, and the redirect when the key is missing or the capture throws or hangs.

### Identity

Before PostHog's first pageview the browser reads the current session ([browser-session.ts](../apps/web/lib/auth/browser-session.ts)). A signed-in visitor is identified by the internal user ID with their `email`; a signed-out session resets any identity left from a previous account. Anonymous visitors keep their anonymous ID, which links the visit to the server conversions. Names and session tokens are never sent. [analytics-identity.tsx](../apps/web/components/analytics-identity.tsx) keeps the identity current inside the signed-in app.

### Privacy rules

[privacy.ts](../apps/web/lib/analytics/privacy.ts) rewrites every outgoing browser event, including `$set` and `$set_once`:

- Autocapture, session recording, heatmaps, dead-click capture, performance capture, exception capture, surveys and feature-flag requests are disabled. Only the events above are sent, and web chat events never carry message text. Profiles exist only for identified users.
- URLs lose query strings and fragments. Public landing pages and the console's own pages, including `/chat`, keep their path (each language has its own); invitation, document, skill, conversation, bot, reminder and connector pages become `/<section>/[id]`; other unknown paths become `/other`.
- External referrers keep only their origin.
- Properties named like `title` or `search_keyword` are dropped. UTM properties are kept.

## Meta Pixel

`NEXT_PUBLIC_META_PIXEL_ID` (a numeric Meta Pixel ID, inlined at build time) mounts the Meta Pixel base snippet in `<head>`, tracks App Router `PageView` transitions, and fires `CompleteRegistration` once after a new public account signs up (signaled by a short-lived `waka_meta_reg` cookie set on user creation and cleared immediately on the client). Leaving it unset or non-numeric renders no script, cookie or `<noscript>` beacon. Published and private Docs (`/p/*`), 404 pages, and token-bearing routes (`/invite/*`, `/join/*`, `/connect/*`, `/connector/callback`, plus `/login?next=` targets pointing to them) never load the pixel or emit registration events. Redeploy after changing the variable.

## Real-user performance

`WAKA_SPEED_INSIGHTS=1` mounts `@vercel/speed-insights` on every page, so FCP, LCP, INP, CLS and TTFB appear in the Vercel dashboard by route and country. Any other value leaves it off and the script is never requested. Static pages read the variable at build time: redeploy after changing it. Billing follows your Vercel plan.

## Search metadata

- `GOOGLE_SITE_VERIFICATION` renders `<meta name="google-site-verification">` on every page. For a domain property in Search Console, verify with a DNS TXT record instead.
- [site.ts](../apps/web/lib/site.ts) uses the [configured public origin](deploy/env.md#auth-and-email) for canonical, Open Graph and `hreflang` URLs, structured data, the sitemap and `robots.txt`.
- [Public page metadata](../apps/web/i18n/metadata.ts) points Open Graph and X large cards to the same localized 1200 × 630 JPEG. Docs articles use the guide cover with the article’s own title and summary. A playbook’s optional `ogImage` takes precedence on both networks. A new playbook without artwork uses the playbook library cover. The former `/waka-og.png` URL redirects to the English homepage card. See [rendering share cards](../DESIGN.md#share-cards).
- [The sitemap](../apps/web/app/sitemap.ts) lists each published language version of every public marketing page, the Docs index and published articles, with `hreflang` alternates and `x-default`.
- On the app host, `/robots.txt` allows `/`, disallows `/api/`, and names the sitemap. On the [public Doc host](deploy/env.md#auth-and-email), the proxy disallows all crawling and omits the sitemap. The public reader on this host skips browser analytics, Speed Insights and the language cookie.
- The signed-in app, Docs pages and the 404 page send `noindex, nofollow`.

## Verification

`pnpm e2e web-analytics-seo --report` drives the real browser and Node SDKs against local collectors and checks identity linking, entry clicks, server conversions, sensitive-URL removal, metadata and the sitemap. See [Testing](testing.md).

## Agent traces

Set [`WAKA_AGENT_TRACES_ENDPOINT`](deploy/env.md#agent-traces) to an OTLP/HTTP traces endpoint to enable traces. The exporter sends standard OTLP JSON with OpenTelemetry GenAI attributes (`gen_ai.*`); the only vendor-named field is `posthog.distinct_id` (below), so any backend that accepts OTLP traces works. The hosted service sends them to PostHog AI observability, which reads `gen_ai.conversation.id` as the session. Each span also carries `session.id`, `user.id` (the internal user ID), `posthog.distinct_id` (the same ID, so PostHog links AI events to the person in product analytics; other backends keep it as a plain attribute) and plain `waka.*` attributes: `waka.channel`, `waka.trigger`, `waka.chat_type`, `waka.org_id`, `waka.member_id` and `waka.turn_id`. The agent trace endpoint is separate from `OTEL_EXPORTER_OTLP_*`, which carries the Next.js request traces, and only `WAKA_AGENT_TRACES_HEADERS` is sent with it. The default export records web searches for Web Chat, WhatsApp, Telegram and Slack, including private and group conversations. It includes operational fields such as IDs, channel, model, token usage, timings and status codes. It omits prompts, messages, replies, other tool payloads and error messages. A search query or source excerpt can itself contain personal information.

Set `WAKA_TRACE_CONTENT=full` to also export conversation content and tool inputs and outputs. Every other value, including an unset variable, selects search-only export. The exporter redacts Telegram bot tokens, bearer credentials, invitation and connect links, URL userinfo and credential-bearing queries and fragments in span attributes. Full-content export also scrubs span and event names, event attributes and status messages. Ordinary document and search links retain their parameters.

The [Eve capture policy](../apps/web/agent/instrumentation/otel.ts) records inputs and outputs locally within the runtime so the [agent trace exporter](../apps/web/agent/instrumentation/traces.ts) can extract search summaries. Both export modes use this capture policy. Agent Runs can show captured content, and the Vercel plan's Workflow retention applies. Each deployment uses its own environment and Git release. An Eve flush checkpoint waits at most 300 ms for this exporter. Spans are exported in batches of at most 64 with a two-second transport timeout, and a request body over 3.5 MB is split so it stays under receiver limits such as PostHog's 4 MB. The Next.js request exporter is configured independently.

Eve's built-in `web_search` runs at the provider: with a Gateway model and no `agent/tools/web_search.ts`, AI Gateway runs Parallel search inside the model call. The [span processor](../apps/web/agent/lib/agent-trace.ts) (`webSearchSummary`) replaces the raw search payload with a summary in the default export. The `execute_tool web_search` span's `gen_ai.tool.call.arguments` holds the `query` (Parallel's objective) and `queries`. Its `gen_ai.tool.call.result` holds up to 10 `sources`, each with a title, a redacted URL and an excerpt cut to 200 characters. The `chat` span that ran the search repeats these summaries as a list in `waka.web_search`. Use that list when the tool span is empty.

For score attribution, locate the `invoke_agent` root span by `gen_ai.conversation.id` and `waka.turn_id`, then use its recorded trace ID. Eve 1.6 can inherit a trace seed or a local parent on the first turn (for example, Web Chat's welcome turn). For an unseeded first turn with no local parent, its trace ID is the first 32 hexadecimal characters of SHA-256 of `session:<sessionId>`. Subsequent independent turns derive theirs from `turn:<idempotencyKey>`.

A generation containing provider-executed `web_search` calls can include several model passes and their combined input usage. With full-content tracing, to diagnose a jump after `aisa_run`, compare its serialized tool output with the [8,000-character projection threshold](agent.md#tools), then inspect the search calls inside the following generation. The Eve session checkpoint records each call's raw output and the owning model run. A model run owned by a compaction change accounts for the summary request. Gateway's generation ID joins the model run to the AI Gateway request log.

Product manual lookups emit `waka.manual.lookup` when agent telemetry is enabled. The event includes the action, validated shipped topic IDs, channel, audience and account status. It omits account names, capability results and user text.
