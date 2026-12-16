import { localePrefix } from "../../i18n/routing";
import { PLAYBOOKS_PATH, PRICING_PATH, PRODUCT_OVERVIEW, SOLUTION_PAGES, solutionHref } from "../landing-path";
import { LOCALES } from "../locale";

/** Every language version of the public pages: `/`, `/zh`, `/pt-br/solutions/agencies`. */
const publicLandingPaths = LOCALES.flatMap((locale) => {
  const prefix = localePrefix(locale);
  const paths = [PRODUCT_OVERVIEW, PRICING_PATH, "/integrations", "/privacy", "/terms", "/support", "/security", ...SOLUTION_PAGES.map(solutionHref), PLAYBOOKS_PATH];
  return [prefix || "/", ...paths.map((path) => `${prefix}${path}`)];
});
const PUBLIC_PATHS = new Set([...publicLandingPaths, "/login", "/sign-up", "/billing", "/overview", "/orgs", "/onboarding/org", "/chat", "/channels", "/reminders", "/connector", "/connector/callback", "/pages", "/skills", "/conversations", "/team", "/members", "/usage", "/account"]);

/** Keep page categories, never invite tokens, document names, or resource IDs. */
export function analyticsPath(path: string): string {
  const pathname = path.split(/[?#]/)[0].replace(/\/$/, "") || "/";
  if (pathname === "/bots") return "/channels";
  if (PUBLIC_PATHS.has(pathname)) return pathname;
  const section = pathname.split("/")[1];
  if (["join", "invite", "p", "docs", "skills", "conversations", "channels", "reminders", "connector"].includes(section)) {
    return `/${section}/[id]`;
  }
  return "/other";
}

function safeUrl(value: string, referrer: boolean): string {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return "";
    return referrer ? url.origin : `${url.origin}${analyticsPath(url.pathname)}`;
  } catch {
    return "";
  }
}

/** The SDK also adds initial URLs inside $set / $set_once. Scrub them before transport. */
export function sanitizeAnalyticsProperties(properties: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(properties).flatMap(([key, value]) => {
    if (/title|search_keyword/i.test(key)) return [];
    if (typeof value === "string") {
      if (/url|href|referrer/i.test(key)) return [[key, safeUrl(value, /referrer/i.test(key))]];
      if (/pathname/i.test(key)) return [[key, analyticsPath(value)]];
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return [[key, sanitizeAnalyticsProperties(value as Record<string, unknown>)]];
    }
    return [[key, value]];
  }));
}
