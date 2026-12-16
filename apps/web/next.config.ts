import { withBotId } from "botid/next/config";
import { withEve } from "eve/next";
import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { docsPublicHost } from "./lib/docs-origin";

// next-intl for the public pages (app/(landing)/[locale]); its request config reads the locale from next/root-params.
const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const nextConfig: NextConfig = {
  // Isolated test servers have their own build directory and show the product without the Next.js dev badge.
  ...(process.env.WAKA_NEXT_DIST_DIR ? { distDir: process.env.WAKA_NEXT_DIST_DIR, devIndicators: false } : {}),
  // The workbench reads from Postgres. Leave Cache Components disabled.
  cacheComponents: false,
  async redirects() {
    // Published Docs moved from /docs/{docId} to /p/{docId} so /docs can hold the product documentation. Doc IDs are UUIDs
    // (or legacy CUIDs), which no documentation page name matches; the query (such as ?version=) is kept.
    const docId = ":docId([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|c[a-z0-9]{24})";
    // The task pages under /product moved to Solutions: three became the matching skill playbooks, and reports (store, ad and
    // analytics numbers from connected tools, with no playbook of its own) the e-commerce page, whose sample and first task
    // are that report. Every language prefix (i18n/routing.ts) keeps its own language.
    const movedProductPages = {
      reports: "/solutions/ecommerce",
      "competitor-ads": "/solutions/ad-library-spy",
      "lead-lists": "/solutions/b2b-lead-finder",
      influencers: "/solutions/influencer-outreach",
    };
    // These redirects precede proxy.ts. Let the share host forward non-reader paths intact to the app.
    const shareHost = docsPublicHost()?.replaceAll(".", "\\.");
    const appOnly = shareHost ? {
      missing: [
        { type: "header" as const, key: "host", value: shareHost },
        { type: "header" as const, key: "x-forwarded-host", value: `${shareHost}(?:,.*)?` },
      ],
    } : {};
    return [
      { ...appOnly, source: "/waka-og.png", destination: "/og/en/home.jpg", permanent: true },
      { ...appOnly, source: "/overview", destination: "/chat", permanent: true },
      // Send 308 before the workbench renders its loading state and commits a 200 response.
      { ...appOnly, source: "/bots", destination: "/channels", permanent: true },
      { source: `/docs/${docId}`, destination: "/p/:docId", permanent: true },
      { source: `/docs/${docId}/raw`, destination: "/p/:docId/raw", permanent: true },
      { ...appOnly, source: `/docs/${docId}/manage`, destination: "/p/:docId/manage", permanent: true },
      // The chat-app pages (never launched) were folded into the homepage demo, which shows each app; any saved link goes to that
      // language's homepage (prefixes as in i18n/routing.ts).
      { ...appOnly, source: "/integrations/:channel(whatsapp|slack|telegram)", destination: "/", permanent: true },
      { ...appOnly, source: "/zh/integrations/:channel(whatsapp|slack|telegram)", destination: "/zh", permanent: true },
      { ...appOnly, source: "/pt-br/integrations/:channel(whatsapp|slack|telegram)", destination: "/pt-br", permanent: true },
      { ...appOnly, source: "/de/integrations/:channel(whatsapp|slack|telegram)", destination: "/de", permanent: true },
      ...Object.entries(movedProductPages).flatMap(([page, destination]) =>
        ["", "/zh", "/pt-br", "/de"].map((prefix) => ({ ...appOnly, source: `${prefix}/product/${page}`, destination: `${prefix}${destination}`, permanent: true })),
      ),
    ];
  },
  async headers() {
    const docRobots = [{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive, nosnippet, noimageindex" }];
    return [
      { source: "/docs-runtime/v1/:file", headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] },
      // Email clients load the public site's fonts from another origin (see lib/email-layout.ts).
      { source: "/editorial/fonts/:file", headers: [{ key: "Access-Control-Allow-Origin", value: "*" }] },
      { source: "/p/:path*", headers: docRobots },
      { source: "/api/docs/:path*", headers: docRobots },
    ];
  },
  // OAuth providers may sign the original query encoding.
  skipProxyUrlNormalize: true,
  // Provider and signed sign-in redirect URLs carry authorization codes or signed state tokens; never print their query strings.
  logging: {
    incomingRequests: {
      ignore: [
        /^\/api\/slack\/oauth\/callback(?:\/|\?|$)/,
        /^\/api\/connector-oauth\/callback(?:\/|\?|$)/,
        /^\/api\/auth\/(?:oauth2\/)?callback(?:\/|\?|$)/,
        /^\/connector\/callback(?:\/|\?|$)/,
        /^\/login\?(?:[^#]*&)?next=(?:%2F|\/)connector(?:%2F|\/)callback(?:%3F|\?|%2F|\/|$)/i,
        // Chat connect links carry a sealed token in the path, and eve's sign-in callback a secret.
        /^\/connect(?:\/|\?|$)/,
        /^\/api\/connect(?:\/|\?|$)/,
        /^\/login\?(?:[^#]*&)?next=(?:%2F|\/)connect(?:%2F|\/|%3F|\?|$)/i,
        /^\/eve\/[^?]*\/callback(?:\/|\?|$)/,
      ],
    },
  },
  serverExternalPackages: ["@sparticuz/chromium", "@fontsource-variable/noto-sans-sc", "playwright-core"],
  outputFileTracingIncludes: {
    "/api/docs/\\[docId\\]/pdf": [
      "./public/docs-runtime/v1/*.js",
      // Playwright resolves its browser manifest dynamically at runtime.
      "./node_modules/playwright-core/browsers.json",
      "./node_modules/@sparticuz/chromium/bin/*.br",
      "./node_modules/@fontsource-variable/noto-sans-sc/index.css",
      "./node_modules/@fontsource-variable/noto-sans-sc/files/*.woff2",
    ],
  },
  // Automatically suggest only security patch upgrades.
  experimental: {
    agentUpgrade: "security",
    // There are several root layouts (public pages, workbench, Docs), so the 404 for unmatched addresses is app/global-not-found.tsx.
    globalNotFound: true,
    // Local Docker acceptance shares a small VM with other development stacks.
    ...(process.env.WAKA_LOW_MEMORY_DEV === "1" ? {
      turbopackMemoryEviction: "full" as const,
      turbopackGc: true,
    } : {}),
    // Inline CSS in a style element so the first render skips a blocking stylesheet request, especially on slow networks.
    inlineCss: true,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

// Forward BotID challenge scripts and verification requests to Vercel via same-origin paths (see lib/auth/bot-protection.ts).
// eve hosts the WhatsApp agent in ./agent: /eve/v1/* goes to it, on Vercel as a service of this same project.
export default withEve(withBotId(withNextIntl(nextConfig)));
