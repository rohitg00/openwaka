# Privacy and telemetry

A self-hosted OpenWaka sends nothing to an analytics or observability service until you set that service's variables. This page lists every such export, what it sends, where it goes and how to turn it on or off. It also lists the services OpenWaka talks to in order to work, and the developer tools that report usage of their own.

[telemetry-defaults.test.ts](../apps/web/lib/telemetry-defaults.test.ts) runs in CI and checks that:

- every export below is off with no variables set and with the shipped [`.env.example`](../.env.example);
- a blank value or only one half of a key pair keeps an export off;
- only the modules listed in the test load an analytics or tracing SDK, so a new reporting path cannot be added without a switch and an entry here.

## Telemetry exports (all off by default)

| Export | Turned on by | Sent to | What it sends | Details |
| --- | --- | --- | --- | --- |
| Request traces (OpenTelemetry) | `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, or `VERCEL_OTEL_ENDPOINTS` from the Vercel integration | The OTLP collector you name | Next.js request spans: route, method, status code, timings. Query strings and fragments are removed from URLs before export. | [OpenTelemetry traces](observability.md#opentelemetry-traces) |
| Event logs (OpenTelemetry) | `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | The OTLP collector you name | Named events (`turn.completed`, `turn.failed`, `channel.send_failed`, `webhook.failed`, `channel.health`, `http.failed`) with an allow-list of short fields: internal team and channel IDs, platform, reason codes, durations, status, route pattern and method. Never message text, emails, tokens or secrets. | [Event logs](observability.md#event-logs) |
| Alert metrics (OpenTelemetry) | `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | The OTLP collector you name | Channel health gauges and counters, and failed-request counts, labelled by platform, internal channel ID, reason code, route type and method. | [Alert metrics](observability.md#alert-metrics) |
| Agent traces (OpenTelemetry) | `WAKA_AGENT_TRACES_ENDPOINT`, with credentials in `WAKA_AGENT_TRACES_HEADERS` | The OTLP traces endpoint you name (the hosted service uses PostHog) | IDs, channel, model, token usage, timings and status codes, plus web-search queries and source excerpts. A search query can itself contain personal information. With `WAKA_TRACE_CONTENT=full` it also sends conversation content and tool inputs and outputs. | [Agent traces](observability.md#agent-traces) |
| Product analytics, server (PostHog) | Both `POSTHOG_KEY` and `POSTHOG_HOST` | The PostHog host you name | Sign-up, sign-in, team-created, invitation, scheduled-task-created, channel and connector connected or disconnected, and payment-received events with the internal user and team IDs. Connector events name the service, never the account; payment events carry the amount, currency and kind. Sign-up also sets the user's email on their PostHog profile. `/deploy` sends a personless `waka_deploy_clicked` event with only the UTM parameters and the referrer's host. GeoIP is disabled. | [Product analytics](observability.md#product-analytics-posthog) |
| Product analytics, browser (PostHog) | Both `NEXT_PUBLIC_POSTHOG_KEY` and `NEXT_PUBLIC_POSTHOG_HOST`, at build time | The PostHog host you name | Page views, landing-page button clicks, and web chat first-step events (a starter card or composer hint used, a message sent, a catalog service page opened) with fixed names and IDs only, never message text. Signed-in users are identified by internal user ID and email. URLs lose query strings and resource IDs; autocapture, session recording, heatmaps and surveys are off. Without both variables the SDK is never downloaded and sets no cookies. | [Privacy rules](observability.md#privacy-rules) |
| Advertising attribution (Meta Pixel) | `NEXT_PUBLIC_META_PIXEL_ID` (numeric Pixel ID), at build time | Meta (`connect.facebook.net`, `www.facebook.com`) | `PageView` events on marketing, docs and app pages, plus one `CompleteRegistration` event after a public sign-up (passed via a short-lived `waka_meta_reg` cookie cleared immediately on consumption). Omitted on published/private Docs (`/p/*`), 404 pages, and token-bearing routes (`/invite/*`, `/join/*`, `/connect/*`, `/connector/callback`). Without a valid numeric ID no script, cookie or beacon is rendered. | [Meta Pixel](observability.md#meta-pixel) |
| Real-user performance (Vercel Speed Insights) | `WAKA_SPEED_INSIGHTS=1` exactly, at build time | Vercel, through this site's `/_vercel/speed-insights/*` | Page-load metrics (FCP, LCP, INP, CLS, TTFB) by route and country. | [Real-user performance](observability.md#real-user-performance) |

`OTEL_SDK_DISABLED=true` turns off all three OpenTelemetry exports, overriding the endpoints. `OTEL_TRACES_EXPORTER=none`, `OTEL_LOGS_EXPORTER=none` and `OTEL_METRICS_EXPORTER=none` turn off one each.

## Server logs (on by default, stay on your host)

Eve writes one JSON line per agent turn, tool call and model call to the server console: event name, session and turn IDs, outcome, duration, known tool names, finish reason and token counts. It makes no network request; the lines go wherever your host keeps server logs (on Vercel, the project's runtime logs). They never contain conversation text, prompts, tool arguments or results. Set `WAKA_AGENT_TELEMETRY=0` or `false` to turn them off. See [Agent lifecycle logs](observability.md#agent-lifecycle-logs).

## Services OpenWaka uses to work

These are not telemetry: they carry the data a feature needs. Each is used only when you configure it.

| Service | Used for | Configured by |
| --- | --- | --- |
| Model provider (Vercel AI Gateway by default) | Agent replies and WhatsApp voice transcription. Receives the conversation, files and tool results the agent works with. | `AI_GATEWAY_API_KEY`, or the Vercel project's OIDC identity |
| Postgres (Neon on Vercel) | All app data | `DATABASE_URL` |
| Object storage (S3 or a local folder) | Team and personal files, skills, conversation memory | [Storage](deploy/env.md#storage) |
| WhatsApp, Telegram, Slack | Receiving and sending chat messages | [Channels](deploy/env.md#channels) |
| Resend | Sign-in codes, invitations and scheduled-task notices by email | `RESEND_API_KEY` |
| Google and AIsa sign-in | Optional OAuth sign-in | `GOOGLE_CLIENT_ID`, `AISA_OAUTH_CLIENT_ID` and their secrets |
| AIsa data tools | Search and data calls the agent makes; receives the query | `AISA_API_KEY` |
| OOMOL connectors | Actions in third-party apps a member connected | `OOMOL_*` variables |
| Custom MCP servers | Tools an admin added for the team; receive the tool calls | Added in the console |
| Stripe | Subscriptions and payments | `WAKA_BILLING=1` with `STRIPE_SECRET_KEY` |
| Vercel Sandbox, BotID, Firewall | Running agent commands, bot checks on sign-in, rate limits | Vercel deployments only |
| Web pages the agent fetches | `web_fetch` requests the URL the agent chose | Always available to the agent |

Fonts are downloaded at build time and served by your deployment, so pages make no requests to Google Fonts. `GOOGLE_SITE_VERIFICATION` only renders a meta tag.

## Developer tools

Some tools in the repository report their own anonymous usage to their vendor, Vercel, when you run them from the command line or under a coding agent. None of them sends user data, and a deployed server reports nothing through them.

| Tool | When | Turn off with |
| --- | --- | --- |
| Next.js CLI | `next dev`, `next build` | `NEXT_TELEMETRY_DISABLED=1` (CI, the e2e stack and the [Docker image](../docker/README.md) set it) |
| eve CLI | `eve` commands, such as `pnpm evals`, and `eve build` each time the Docker Compose stack starts `web` | `EVE_TELEMETRY_DISABLED=1` (the Docker image sets it), or `eve telemetry disable` |
| Vercel Sandbox SDK | Adds the name of the coding agent driving it, if any, to sandbox requests | `VERCEL_TELEMETRY_DISABLED=1` |

## Adding a new export

Put the SDK behind a switch that stays off without its variables, add the switch and the module to [telemetry-defaults.test.ts](../apps/web/lib/telemetry-defaults.test.ts), and document it in the table above and in [Observability](observability.md).
