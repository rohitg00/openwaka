"use client";

import type { PostHogInterface } from "posthog-js";
import { type BrowserSessionUser, readBrowserSessionUser } from "../auth/browser-session";
import { analyticsConfig } from "./config";
import { sanitizeAnalyticsProperties } from "./privacy";

export type EntryPlacement = "navigation" | "hero" | "use_cases" | "getting_started" | "bottom" | "pricing";

let sessionUser: BrowserSessionUser | null = null;
let clientPromise: Promise<PostHogInterface | null> | undefined;

function applySessionIdentity(client: PostHogInterface, user: BrowserSessionUser | null) {
  const previousUser = client.get_property("$user_id");
  if (previousUser && previousUser !== user?.id) client.reset();
  const emailChanged = user && sessionUser?.id === user.id && sessionUser.email !== user.email;
  sessionUser = user;
  if (user && (client.get_distinct_id() !== user.id || previousUser !== user.id || emailChanged)) {
    client.identify(user.id, { email: user.email });
  }
}

/** No key means no SDK download, cookies, or requests. Failures never block the product. */
export function analyticsClient(): Promise<PostHogInterface | null> {
  const config = analyticsConfig(process.env.NEXT_PUBLIC_POSTHOG_KEY, process.env.NEXT_PUBLIC_POSTHOG_HOST);
  if (!config) return Promise.resolve(null);
  const { key, host } = config;
  clientPromise ??= Promise.all([import("posthog-js"), readBrowserSessionUser()]).then(([{ default: posthog }, user]) => {
    let restoredUser: BrowserSessionUser | null = null;
    posthog.init(key, {
      api_host: host,
      // PostHog calls loaded after restoring persistence and before its first automatic pageview.
      loaded: (client) => {
        if (user && client.get_property("$user_id") === user.id && client.get_distinct_id() === user.id) restoredUser = user;
        applySessionIdentity(client, user);
      },
      defaults: "2026-08-29",
      capture_pageview: "history_change",
      capture_pageleave: true,
      autocapture: false,
      capture_dead_clicks: false,
      capture_heatmaps: false,
      capture_performance: false,
      capture_exceptions: false,
      disable_session_recording: true,
      disable_surveys: true,
      advanced_disable_flags: true,
      person_profiles: "identified_only",
      before_send: (event) => {
        if (!event) return null;
        event.properties = { ...sanitizeAnalyticsProperties(event.properties), product: "waka" };
        // Refresh returning profiles on the first existing pageview, including profiles created before email capture.
        if (restoredUser && event.event === "$pageview") {
          if (sessionUser?.id === restoredUser.id && event.properties.distinct_id === restoredUser.id) {
            event.properties.$set = { ...event.properties.$set, email: sessionUser.email };
          }
          restoredUser = null;
        }
        if (event.$set) event.$set = sanitizeAnalyticsProperties(event.$set);
        if (event.$set_once) event.$set_once = sanitizeAnalyticsProperties(event.$set_once);
        return event;
      },
    });
    return posthog;
  }).catch(() => null);
  return clientPromise;
}

export function captureEntryClick(signedIn: boolean, placement: EntryPlacement) {
  void analyticsClient().then((client) => {
    client?.capture("waka_entry_clicked", { signed_in: signedIn, placement, destination: signedIn ? "/channels" : "/login" });
  }).catch(() => {});
}

/** What the hint above the web chat composer offers: repeating the work on a schedule, or linking a chat app. */
export type ChatHint = "schedule" | "chat_apps";

type ChatEvent =
  | { event: "waka_starter_clicked"; skill: string }
  | { event: "waka_chat_message_sent"; first: boolean; from_starter: boolean }
  | { event: "waka_first_reply_received" }
  | { event: "waka_hint_shown" | "waka_hint_clicked" | "waka_hint_dismissed"; hint: ChatHint }
  | { event: "waka_connector_opened"; connector: string };

/**
 * Record what a member does around web chat's first steps. Properties are fixed names, catalog IDs and flags only:
 * never message text, account names or URLs.
 */
export function captureChatEvent({ event, ...properties }: ChatEvent) {
  void analyticsClient().then((client) => {
    client?.capture(event, properties);
  }).catch(() => {});
}

export function identifyAnalyticsUser(user: BrowserSessionUser | null) {
  void analyticsClient().then((client) => {
    if (client) applySessionIdentity(client, user);
  }).catch(() => {});
}
