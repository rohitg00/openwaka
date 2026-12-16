import { createHash } from "node:crypto";
import { createPostgresState } from "@chat-adapter/state-pg";
import { createWebAdapter } from "@chat-adapter/web";
import { db, webThreadId } from "@waka/db";
import { Message, paragraph, parseMarkdown, root, stringifyMarkdown, text as textNode, toPlainText } from "chat";
import { sql } from "drizzle-orm";
import { DELETE, GET, POST, type MessageContent, type RouteHandlerArgs } from "eve/channels";
import { chatSdkChannel } from "eve/channels/chat-sdk";
import { calls, openInteractions, reply, type InteractionRequest } from "eve/events";
import type { Delivery } from "eve/sessions";

import { offeredBudget } from "../../lib/aisa-choices";
import { inferApprovalLocale, localizeApprovalOptionLabel } from "../../lib/approval-copy";
import { recordAiReadiness } from "../../lib/ai-readiness";
import { batchRows, selectedIndices } from "../../lib/batch-selection";
import { LANGUAGE_NAMES, type Locale } from "../../lib/locale";
import {
  WEB_CHAT_INTRO,
  chatSignInMarkdown,
  chatSignInSettledMarkdown,
  webReplyPrefix,
  type ChatSignInSettled,
} from "../../lib/web-chat";
import {
  clearTrackedInteractions,
  extractPlainMessageText,
  resolveTypedApprovalInput,
  trackOpenedInteraction,
  trackSettledInteraction,
  type ApprovalUxState,
} from "../lib/approval-ux";
import { memberLocale } from "../lib/connector-sign-in";
import { parseSignInTarget, signInEnding } from "../lib/slack-sign-in";
import { connectedAccountLabel, signInMember, type SignInMember } from "../lib/telegram-sign-in";
import { fileLink } from "../lib/doc-export";
import { creditNotice } from "../lib/credit-notice";
import { scheduledSessionAddress } from "../lib/scheduled-run";
import { applySkillCommand } from "../lib/skill-command";
import { turnFailureNotice, type TurnFailure } from "../lib/turn-failure";
import { webMemberById, webMemberOf, type WebMember } from "../lib/web-member";
import { webUploadContent, webUploadRefs, type WebUpload } from "../lib/web-uploads";
import { deliveryTurnEvents, settleWebScheduledRun } from "../lib/web-scheduled";
import { memberAuth } from "../lib/whatsapp-auth";

// The web adapter can only write to the browser while that browser's request is open, and Eve runs channel events
// in its workflow. Stream to the browser here and write the durable reply from the workflow.
const quiet = async () => {};
const RECEIPT_TTL = 24 * 60 * 60 * 1000;
const WEB_SIGN_IN_SETTLED_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const WEB_SIGN_IN_SETTLED_PREFIX = "sign-in-settled:";

type TrackedWebSignIn = {
  threadId: string;
  messageId: string;
  kind: "connector" | "chat-app";
  provider?: string;
  scope?: "personal" | "team";
  connectionId?: string;
  openedAt: string;
  member: SignInMember | null;
};

type WebSignInState = {
  wakaWebSignIns?: Record<string, TrackedWebSignIn>;
};

async function saveWebSignInSettled(threadId: string, messageId: string, settled: ChatSignInSettled) {
  const cacheKey = `${WEB_SIGN_IN_SETTLED_PREFIX}${messageId}:${threadId}`;
  const expiresAt = new Date(Date.now() + WEB_SIGN_IN_SETTLED_TTL_MS).toISOString();
  await db.execute(sql`
    INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at)
    VALUES ('web', ${cacheKey}, ${JSON.stringify(settled)}, ${expiresAt})
    ON CONFLICT (key_prefix, cache_key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
  `);
}

const WEB_UPLOADS_PREFIX = "uploads:";

async function saveWebUploads(threadId: string, messageId: string, uploads: WebUpload[]) {
  const cacheKey = `${WEB_UPLOADS_PREFIX}${messageId}:${threadId}`;
  const expiresAt = new Date(Date.now() + WEB_SIGN_IN_SETTLED_TTL_MS).toISOString();
  await db.execute(sql`
    INSERT INTO chat_state_cache (key_prefix, cache_key, value, expires_at)
    VALUES ('web', ${cacheKey}, ${JSON.stringify(uploads)}, ${expiresAt})
    ON CONFLICT (key_prefix, cache_key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
  `);
}

/** The files each of the thread's messages carried, by message id. */
async function loadWebUploads(threadId: string): Promise<Map<string, WebUpload[]>> {
  const suffix = `:${threadId}`;
  const rows = await db.execute<{ cache_key: string; value: string }>(sql`
    SELECT cache_key, value FROM chat_state_cache
    WHERE key_prefix = 'web'
      AND cache_key LIKE ${`${WEB_UPLOADS_PREFIX}%`}
      AND right(cache_key, ${suffix.length}) = ${suffix}
      AND (expires_at IS NULL OR expires_at > now())
  `, "objects");
  const map = new Map<string, WebUpload[]>();
  for (const row of rows) {
    const messageId = row.cache_key.slice(WEB_UPLOADS_PREFIX.length, -suffix.length);
    try {
      const parsed = JSON.parse(row.value) as WebUpload[];
      if (messageId && Array.isArray(parsed)) map.set(messageId, parsed);
    } catch {
      // Ignore malformed cache entries.
    }
  }
  return map;
}

async function loadWebSignInSettled(threadId: string): Promise<Map<string, ChatSignInSettled>> {
  const suffix = `:${threadId}`;
  const rows = await db.execute<{ cache_key: string; value: string }>(sql`
    SELECT cache_key, value FROM chat_state_cache
    WHERE key_prefix = 'web'
      AND cache_key LIKE ${`${WEB_SIGN_IN_SETTLED_PREFIX}%`}
      AND right(cache_key, ${suffix.length}) = ${suffix}
      AND (expires_at IS NULL OR expires_at > now())
  `, "objects");
  const map = new Map<string, ChatSignInSettled>();
  for (const row of rows) {
    const messageId = row.cache_key.slice(WEB_SIGN_IN_SETTLED_PREFIX.length, -suffix.length);
    if (!messageId) continue;
    try {
      const parsed = JSON.parse(row.value) as ChatSignInSettled;
      if (parsed && typeof parsed.ending === "string") map.set(messageId, parsed);
    } catch {
      // Ignore malformed cache entries.
    }
  }
  return map;
}

// Subscriptions, locks, the thread history shown after a reload and the introduction claim, in the existing
// chat_state_* tables.
const state = createPostgresState({
  url: process.env.DATABASE_URL ?? "postgresql://localhost/openwaka",
  autoCreateSchema: false,
  keyPrefix: "web",
});

const web = createWebAdapter({
  userName: "Waka",
  async getUser(request) {
    const member = await webMemberOf(request);
    return member && { id: member.memberId, name: member.name };
  },
  threadIdFor: ({ user }) => webThreadId(user.id),
});

const bridge = chatSdkChannel({
  userName: "Waka",
  adapters: { web },
  state,
  // Keep each browser request's stream active and let Eve queue the turns for its session.
  concurrency: "concurrent",
  turnPolicy: "queue",
  streaming: false,
  events: {
    "turn.started": quiet,
    async "delivery.consumed"({ data }, ctx) {
      const attrs = ctx.session.auth.current?.attributes;
      if (typeof attrs?.webMessageId !== "string" || typeof attrs.webThreadId !== "string") return;
      await state.connect();
      await state.set(`active:${attrs.webThreadId}`, {
        messageId: attrs.webMessageId, sessionId: ctx.session.id, turnId: data.turnId,
      }, RECEIPT_TTL);
    },
    async "delivery.settled"({ data }, ctx) {
      await state.connect();
      await state.set(`settled:${ctx.session.id}:${data.deliveryId}`, true, RECEIPT_TTL);
      // state-pg otherwise removes an expired key only when that exact key is read again.
      await db.execute(sql`DELETE FROM chat_state_cache WHERE key_prefix = 'web' AND expires_at <= now()
        AND (cache_key LIKE 'receipt:%' OR cache_key LIKE 'settled:%')`);
    },
    async "turn.paused"({ data }, ctx) {
      const attrs = ctx.session.auth.current?.attributes;
      if (!attrs || attrs.scheduledSegmentId || typeof attrs.webThreadId !== "string") return;
      const prompt = openInteractions(ctx.view).find(item => item.turnId === data.turnId &&
        (item.request.kind !== "sign-in" || item.request.link));
      if (prompt) {
        const trackedLocale = (ctx.channel.state as ApprovalUxState).wakaPendingApprovals?.[prompt.interactionId]?.locale;
        const userId = typeof attrs.userId === "string" ? attrs.userId : null;
        const fallback = trackedLocale ?? (userId ? await memberLocale(userId) : "en");
        await appendReply(
          attrs.webThreadId,
          replyId(attrs.webMessageId, ctx.session.id, prompt.interactionId),
          promptText(prompt.request, fallback, ctx.session.id + "." + prompt.interactionId),
        );
      }
    },
    "call.requested": quiet,
    "content.delta": quiet,
    "content.completed": quiet,
    async "interaction.opened"({ data }, ctx) {
      const attrs = ctx.session.auth.current?.attributes;
      if (data.request.kind === "sign-in" && (data.request.link?.url || data.request.signIn?.url) && typeof attrs?.webThreadId === "string") {
        const target = parseSignInTarget(data.request.signIn?.name);
        const signInState = ctx.channel.state as WebSignInState;
        signInState.wakaWebSignIns = {
          ...signInState.wakaWebSignIns,
          [data.interactionId]: {
            threadId: attrs.webThreadId,
            messageId: replyId(attrs.webMessageId, ctx.session.id, data.interactionId),
            kind: target?.kind ?? "connector",
            ...(target ? { provider: target.kind === "connector" ? target.service : target.channel, scope: target.scope } : {}),
            ...(target?.kind === "connector" && target.connectionId ? { connectionId: target.connectionId } : {}),
            openedAt: new Date().toISOString(),
            member: signInMember(attrs),
          },
        };
      }
      const userId = attrs?.userId;
      const fallback = typeof userId === "string" ? await memberLocale(userId) : "en";
      const locale = inferApprovalLocale(data.request.prompt, fallback);
      trackOpenedInteraction(
        ctx.channel.state as ApprovalUxState,
        {
          interactionId: data.interactionId,
          kind: data.request.kind,
          prompt: data.request.prompt,
          options: data.request.options,
        },
        locale,
      );
    },
    async "interaction.settled"({ data }, ctx) {
      const signInState = ctx.channel.state as WebSignInState;
      const tracked = signInState.wakaWebSignIns?.[data.interactionId];
      if (tracked) {
        const rest = Object.fromEntries(
          Object.entries(signInState.wakaWebSignIns ?? {}).filter(([id]) => id !== data.interactionId),
        );
        signInState.wakaWebSignIns = Object.keys(rest).length ? rest : undefined;
        const ending = signInEnding(data.outcome ?? "failed");
        const account = ending === "connected" && tracked.kind === "connector" && tracked.provider && tracked.scope && tracked.member
          ? await connectedAccountLabel(
            tracked.member,
            { service: tracked.provider, scope: tracked.scope, connectionId: tracked.connectionId },
            new Date(tracked.openedAt),
          )
          : null;
        await saveWebSignInSettled(tracked.threadId, tracked.messageId, {
          ending,
          ...(account ? { account } : {}),
          ...(tracked.scope ? { scope: tracked.scope } : {}),
        }).catch(() => console.warn("Could not persist web sign-in status"));
      }
      trackSettledInteraction(ctx.channel.state as ApprovalUxState, data.interactionId);
    },
    committed: quiet,
    async "turn.settled"({ data }, ctx) {
      clearTrackedInteractions(ctx.channel.state as ApprovalUxState);
      if (data.outcome === "completed") {
        await recordAiReadiness(null).catch(() => console.warn("Could not clear AI Gateway readiness"));
      }
      const auth = ctx.session.auth.current;
      if (!auth || typeof auth.attributes.webThreadId !== "string") return;
      const error = data.outcome === "completed" ? null : data.error?.code ?? "eve_turn_cancelled";
      const text = reply(ctx.view, data.turnId)
        .flatMap((part) => part.kind === "text" && !part.interrupted && typeof part.value === "string" ? [part.value] : [])
        .concat(calls(ctx.view, { turnId: data.turnId })
          .filter(call => call.name === "send_file" || call.name === "export_doc_pdf")
          .flatMap(call => call.state === "completed" ? fileLink(call.output) ?? [] : []))
        .join("\n\n");
      if (typeof auth.attributes.scheduledSegmentId === "string") {
        await settleWebScheduledRun(auth, error, text, ({ id, threadId, heading, text }) =>
          appendReply(threadId, id, text, { heading }));
        return;
      }
      const member = !text && data.outcome === "cancelled" && typeof auth.attributes.memberId === "string"
        ? await webMemberById(auth.attributes.memberId) : null;
      const notice = (member && await creditNotice(data, member, { webMember: member, sessionId: ctx.session.id })) || await turnFailureNotice(data);
      const body = [text, notice].filter(Boolean).join("\n\n");
      if (body) await appendReply(auth.attributes.webThreadId, replyId(auth.attributes.webMessageId, ctx.session.id, data.turnId), body);
    },
    async "session.ended"({ data }, ctx) {
      clearTrackedInteractions(ctx.channel.state as ApprovalUxState);
      const attrs = ctx.session.auth.current?.attributes;
      if (data.outcome !== "failed" || !attrs || attrs.scheduledSegmentId || typeof attrs.webThreadId !== "string") return;
      const notice = await turnFailureNotice(data as TurnFailure, true);
      if (notice) await appendReply(attrs.webThreadId, replyId(attrs.webMessageId, ctx.session.id, ctx.session.turn.id), notice);
    },
  },
});

bridge.bot.onDirectMessage(async (thread, message) => {
  const member = await webMemberById(message.author.userId);
  const uploads = member ? webUploadRefs(message.raw, member.orgId) : [];
  if (!member || (!message.text.trim() && !uploads.length)) return;
  const intro = !uploads.length && message.text.trim() === WEB_CHAT_INTRO;
  if (intro && !await claimIntroduction(thread.id)) return;
  const raw = message.raw as { metadata?: { budgetInteraction?: unknown; budgetMicros?: unknown; batchInteraction?: unknown; batchSelection?: unknown; batchPreview?: unknown } };
  const meta = raw.metadata;
  const budgetId = typeof meta?.budgetInteraction === "string" ? meta.budgetInteraction.split(".") : [];
  const budget = budgetId.length === 2 && typeof meta?.budgetMicros === "string"
    ? { budgetSession: budgetId[0]!, budgetInteraction: budgetId[1]!, budgetMicros: meta.budgetMicros } : null;
  const reference = typeof meta?.batchInteraction === "string" ? meta.batchInteraction.split(".") : [];
  const batch = reference.length === 2 && typeof meta?.batchInteraction === "string" && typeof meta.batchSelection === "string" && typeof meta.batchPreview === "string"
    ? { batchSession: reference[0]!, batchInteraction: reference[1]!, batchSelection: meta.batchSelection, batchPreviewHash: createHash("sha256").update(meta.batchPreview).digest("hex") } : null;
  let content: MessageContent = message.text;
  if (uploads.length) {
    const attached = await webUploadContent(message.text.trim() ? message.text : "", uploads, member);
    content = attached.parts;
    // The Chat SDK keeps a web message's text only; keep its files so the page shows them again after a reload.
    if (attached.shown.length) await saveWebUploads(thread.id, message.id, attached.shown);
  }
  const delivery = await bridge.send(intro ? await introduction(member) : await applySkillCommand(content, member.orgId, "web"), {
    thread,
    auth: memberAuth("waka-web", member, { webThreadId: thread.id, webMessageId: message.id, ...batch, ...budget }),
  });
  // A Chat SDK user message can be in history before Eve accepts it. Only the Eve receipt confirms admission.
  await state.set(`receipt:${thread.id}:${message.id}`, `${delivery.sessionId}:${delivery.deliveryId}`, RECEIPT_TTL);
  // thread.post would append a second copy when the stream finishes.
  await web.stream(thread.id, replyText(delivery, member));
});

type WebAdapter = {
  deliver(
    payload: {
      answers?: readonly unknown[];
      message?: unknown;
      context?: readonly string[];
      auth?: { attributes?: Record<string, unknown> } | null;
    },
    ctx: { state: ApprovalUxState; session: { id: string } },
  ): unknown;
};
const webAdapter = (bridge.channel as typeof bridge.channel & { adapter: WebAdapter }).adapter;
const originalWebDeliver = webAdapter.deliver;
webAdapter.deliver = async (payload, ctx) => {
  if (!payload.answers?.length && payload.message !== undefined) {
    // Web chat renders one FIFO prompt at a time and clicks send plain text (no per-card interactionId callback),
    // so resolve the head approval directly when it is the active prompt rather than deadlocking on "click the button".
    const attrs = payload.auth?.attributes;
    if (typeof attrs?.budgetInteraction === "string") {
      const pending = ctx.state.wakaPendingApprovals?.[attrs.budgetInteraction];
      const offer = pending && offeredBudget(pending.prompt);
      if (!pending || !offer || attrs.budgetSession !== ctx.session.id || pending.interactionId !== ctx.state.wakaPromptOrder?.[0] ||
          attrs.budgetMicros !== String(offer.micros) || extractPlainMessageText(payload.message) !== offer.label) return;
      return { answers: [{ interactionId: pending.interactionId, optionId: "approve" }], context: payload.context };
    }
    if (typeof attrs?.batchInteraction === "string") {
      const pending = ctx.state.wakaPendingApprovals?.[attrs.batchInteraction];
      const card = pending && batchRows(pending.prompt);
      const indices = card && selectedIndices(attrs.batchSelection, card.rows.length);
      if (!indices || attrs.batchSession !== ctx.session.id || pending?.interactionId !== ctx.state.wakaPromptOrder?.[0] ||
          createHash("sha256").update(JSON.stringify([card.heading, card.rows])).digest("hex") !== attrs.batchPreviewHash) {
        return; // An old card can no longer answer this interaction.
      }
      return { answers: [{ interactionId: pending.interactionId, optionId: indices.length ? "approve" : "deny" }], context: payload.context };
    }
    const typed = resolveTypedApprovalInput(ctx.state, extractPlainMessageText(payload.message), { multiApproval: "head" });
    if (typed.kind === "answer") {
      return { answers: [typed.answer], context: payload.context };
    }
  }
  return originalWebDeliver(payload, ctx);
};

function replyId(messageId: unknown, sessionId: string, eventId: string) {
  return webReplyPrefix(typeof messageId === "string" ? messageId : "") + sessionId + ":" + eventId;
}

async function appendReply(threadId: string, id: string, text: string, scheduled?: { heading?: string }) {
  await bridge.bot.initialize();
  const history = bridge.bot.history.thread;
  // Eve serializes channel events for a turn. A replay after a successful append sees the same id.
  for await (const prior of history.collect(threadId)) {
    if (prior.author.isMe && prior.id === id) return;
  }
  const formatted = scheduled && !scheduled.heading ? root([paragraph([textNode(text)])]) : parseMarkdown(text);
  if (scheduled?.heading) formatted.children.unshift(paragraph([textNode(scheduled.heading)]));
  await history.append(threadId, new Message({
    id, threadId,
    // Chat SDK drops raw payloads from durable history and reserializes mailto links in Markdown.
    // Keep a batch prompt verbatim so its visible list still matches Eve's request after a reload.
    text: (text.startsWith("<!--waka-batch:") || text.startsWith("<!--waka-aisa:")) ? text : toPlainText(formatted), formatted, raw: null,
    author: { userId: "Waka", userName: "Waka", fullName: "Waka", isBot: true, isMe: true },
    metadata: { dateSent: new Date(), edited: false }, attachments: [],
  }));
}

/**
 * True for the one request that may introduce Waka in this conversation: the conversation has nothing but the
 * page's hidden first messages, and no request claimed the introduction before (a permanent key, so a second tab,
 * a reload or an expired history never brings it back).
 */
async function claimIntroduction(threadId: string) {
  for await (const earlier of bridge.bot.history.thread.collect(threadId)) {
    if (earlier.text.trim() !== WEB_CHAT_INTRO) return false;
  }
  return state.setIfNotExists(`intro:${threadId}`, true);
}

/**
 * What the model reads instead of the hidden first message. The member never sees it.
 *
 * It also says how to answer a member who opens with only a greeting: half of new members do, and this message is
 * the one place that reaches exactly their conversation, without counting turns or keeping state.
 */
async function introduction(member: WebMember) {
  const team = await db.query.organization
    .findFirst({ where: { id: member.orgId }, columns: { name: true, wakaName: true } })
    .then((row) => row ?? null);
  return [
    `${member.name} has opened web chat with you for the first time. They did not write this message and will not see it, so start the conversation yourself.`,
    `In ${LANGUAGE_NAMES[member.locale]} and at most 45 words in total, greet them by name and introduce yourself as ${team?.wakaName ?? "Waka"}, the ${team?.name ?? "team"} team's AI coworker: they hand you a job in one sentence, and you do the work and bring back the result.`,
    "Name three concrete jobs you can do for them right now, each in a few words, taken from the skills, tools and connections you actually have here, such as finding new customers, breaking down the ads a competitor is running, or comparing websites. Claim nothing you cannot do.",
    "End by inviting them to try one of the suggestions shown below your message or to say what they need. No headings, no list, no closing question, and no mention of chat apps, connecting tools or scheduling.",
    "",
    "For their first two messages after this one only: if a message is just a greeting, or asks what you are, which model you run on or how to use you, answer it in one or two sentences, then call ask_question once, asking which job is closest to their work, with three options that are jobs you can do right now, worded as the request they would make. When they pick one, ask for at most one missing detail and then do the job. If their message already contains a job, do it without offering options.",
  ].join("\n");
}

/**
 * The text of one delivery as it streams: reply and narration text, then the open question or approval as numbered
 * options (a typed number or label answers it), or the failure notice.
 */
async function* replyText(
  delivery: Delivery,
  member: WebMember,
): AsyncGenerator<string> {
  const textParts = new Set<string>();
  const shown = new Map<string, string>();
  const open = new Map<string, InteractionRequest>();
  let current: string | undefined;
  let notice: string | null = null;

  function* write(partId: string, delta: string) {
    if (!delta) return;
    if (current !== partId && current !== undefined) yield "\n\n";
    current = partId;
    shown.set(partId, (shown.get(partId) ?? "") + delta);
    yield delta;
  }

  const fileCalls = new Set<string>();
  for await (const event of deliveryTurnEvents(delivery)) {
    if (event.type === "content.delta") {
      if (event.data.kind === "text") textParts.add(event.data.partId);
      if (textParts.has(event.data.partId)) yield* write(event.data.partId, event.data.delta);
    } else if (event.type === "content.completed") {
      const { kind, partId, value } = event.data;
      const seen = shown.get(partId) ?? "";
      // Deltas are progress and may be merged or missed; the completed value is the whole part.
      if (kind === "text" && typeof value === "string" && value.startsWith(seen)) yield* write(partId, value.slice(seen.length));
    } else if (event.type === "call.requested" && ["export_doc_pdf", "send_file"].includes(event.data.capability.name)) {
      fileCalls.add(event.data.callId);
    } else if (event.type === "call.settled" && fileCalls.delete(event.data.callId) && event.data.outcome === "completed") {
      const link = fileLink(event.data.output);
      if (link) yield* write(event.data.callId, link);
    } else if (event.type === "interaction.opened") {
      if (event.data.request.kind !== "sign-in" || event.data.request.link) open.set(event.data.interactionId, event.data.request);
    } else if (event.type === "interaction.settled") {
      open.delete(event.data.interactionId);
    } else if (event.type === "turn.settled") {
      notice = (current === undefined && await creditNotice(event.data, member, { webMember: member, sessionId: delivery.sessionId })) ||
        await turnFailureNotice(event.data);
    } else if (event.type === "session.ended") {
      notice = await turnFailureNotice(event.data as TurnFailure, true) ?? notice;
    }
  }

  const [first] = open.entries();
  const tail = first ? promptText(first[1], member.locale, delivery.sessionId + "." + first[0]) : notice;
  if (tail) {
    yield* write("tail", tail);
  }
}

function promptText(
  request: Pick<InteractionRequest, "kind" | "title" | "prompt" | "options" | "link" | "signIn">,
  fallbackLocale: Locale = "en",
  interactionId?: string,
) {
  // A sign-in link becomes a card on the chat page (parseChatSignIn), named after the service.
  if (request.kind === "sign-in" && request.link) {
    const service = request.signIn?.displayName ?? request.title ?? request.link.label;
    if (service) return chatSignInMarkdown(request.signIn?.instructions ?? request.prompt, service, request.link.url);
  }
  const locale = request.kind === "approval" ? inferApprovalLocale(request.prompt, fallbackLocale) : fallbackLocale;
  const offer = interactionId && request.kind === "approval" && offeredBudget(request.prompt);
  const choices = [...(request.options ?? [])];
  if (offer) choices.splice(1, 0, { id: "budget", label: offer.label });
  const options = choices.map((option, index) => {
    const label = request.kind === "approval" ? localizeApprovalOptionLabel(option, locale) : option.label;
    return `${index + 1}. ${label}`;
  });
  const link = request.link ? `[${request.link.label ?? request.link.url}](${request.link.url})` : null;
  const isBatch = Boolean(interactionId && request.kind === "approval" && batchRows(request.prompt));
  if (request.kind === "approval" && !isBatch) {
    // Keep all approval lines in one hard-break paragraph so leading narration stays separate above the card
    // and reloaded history still renders every line on its own line in Markdown.
    const lines = [request.title, request.prompt]
      .filter((value): value is string => Boolean(value))
      .flatMap((value) => value.split(/\r?\n/))
      .map((line) => line.trim())
      .filter(Boolean);
    const optionBlock = options.length > 0 ? options.join("\n") : null;
    if (offer) lines.unshift(`<!--waka-aisa:${interactionId}-->`);
    return [lines.join("  \n"), optionBlock, link].filter(Boolean).join("\n\n");
  }
  const marker = isBatch ? `<!--waka-batch:${interactionId}-->\n` : "";
  return [request.title, marker + request.prompt, ...options, link].filter(Boolean).join("\n");
}

/** The thread's recent messages as AI SDK UI messages, so the chat page shows them again after a reload. */
async function history(request: Request) {
  const member = await webMemberOf(request);
  if (!member) return Response.json({ error: "Unauthorized" }, { status: 401 });
  await bridge.bot.initialize();
  const threadId = webThreadId(member.memberId);
  const watching = new Set(new URL(request.url).searchParams.getAll("watch"));
  // Read settlement before history so a just-finished delivery cannot hide a concurrently appended reply.
  const pending: string[] = [];
  for (const id of watching) {
    const receipt = await state.get<string>(`receipt:${threadId}:${id}`);
    if (receipt && !await state.get(`settled:${receipt}`)) pending.push(id);
  }
  const settledSignIns = await loadWebSignInSettled(threadId).catch(() => new Map<string, ChatSignInSettled>());
  const uploads = await loadWebUploads(threadId).catch(() => new Map<string, WebUpload[]>());
  const messages: ReturnType<typeof uiMessage>[] = [];
  for await (const message of bridge.bot.history.thread.collect(threadId)) {
    const files = message.author.isMe ? undefined : uploads.get(message.id);
    // The page's hidden first message starts the introduction and is never shown.
    if (files?.length || (message.text && (message.author.isMe || message.text.trim() !== WEB_CHAT_INTRO))) {
      messages.push(uiMessage(message, message.author.isMe ? settledSignIns.get(message.id) : undefined, files));
    }
  }
  return Response.json(watching.size ? { messages, pending } : { messages });
}

function uiMessage(message: Message, settledSignIn?: ChatSignInSettled, files: WebUpload[] = []) {
  const baseText = message.author.isMe && !message.text.startsWith("<!--waka-batch:") && !message.text.startsWith("<!--waka-aisa:")
    ? stringifyMarkdown(message.formatted).trimEnd()
    : message.text;
  const text = settledSignIn ? chatSignInSettledMarkdown(baseText, settledSignIn) : baseText;
  return {
    id: message.id,
    role: message.author.isMe ? "assistant" as const : "user" as const,
    // message.text is plain text; the reply's markdown is kept in its formatted AST.
    parts: [
      ...files.map((file) => ({ type: "file" as const, url: file.url, filename: file.filename, mediaType: file.mediaType })),
      ...(text ? [{ type: "text" as const, text }] : []),
    ],
  };
}

type ChannelState = (typeof bridge.channel.routes)[number] extends import("eve/channels").RouteDefinition<infer State> ? State : never;

/** The adapter's chat endpoint, marked so proxies that compress responses (such as `next dev`'s) don't buffer the stream. */
async function chat(request: Request, args: RouteHandlerArgs<ChannelState>) {
  const route = bridge.channel.routes.find((candidate) => candidate.method === "POST");
  if (!route || route.transport === "websocket") return new Response("Not found", { status: 404 });
  const response = await route.handler(request, args);
  if (!response.ok || !response.body) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-cache, no-transform");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Bind Stop to this member's specific send, even if another tab or a schedule now owns the turn. */
async function cancel(request: Request, args: RouteHandlerArgs<ChannelState>) {
  const member = await webMemberOf(request);
  if (!member) return new Response(null, { status: 401 });
  const messageId = new URL(request.url).searchParams.get("messageId");
  if (!messageId) return new Response(null, { status: 400 });
  await state.connect();
  const target = await state.get<{ messageId: string; sessionId: string; turnId: string }>(`active:${webThreadId(member.memberId)}`);
  if (target?.messageId !== messageId) return new Response(null, { status: 409 });
  await args.attachSession(target.sessionId).cancel({ turnId: target.turnId });
  return new Response(null, { status: 202 });
}

export const channel = {
  ...bridge.channel,
  routes: [POST("/eve/v1/web", chat), GET("/eve/v1/web", history), DELETE("/eve/v1/web", cancel)],
  receive(input, ctx) {
    const occurrenceId = input.auth?.attributes.scheduledOccurrenceId;
    const threadId = input.auth?.attributes.webThreadId;
    if (typeof occurrenceId !== "string" || typeof threadId !== "string" || input.target.threadId !== threadId) {
      throw new Error("Web scheduled delivery requires a verified occurrence and thread.");
    }
    // Conversation-mode scheduled turns share the member's web chat session; task-mode runs (every team run) stay isolated.
    return bridge.channel.receive!(input, {
      ...ctx,
      from: (address) => ctx.from(scheduledSessionAddress("web", address, input.auth)),
    });
  },
} satisfies typeof bridge.channel;

export default channel;
