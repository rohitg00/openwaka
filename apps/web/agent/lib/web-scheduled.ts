import { db, readParts, scheduledTriggerOf, webThreadId } from "@waka/db";
import type { Delivery } from "eve/sessions";

import { authBaseURL } from "../../lib/auth/origin";
import { isPlaceholderEmail } from "../../lib/auth/placeholder-email";
import { emailSenderFromEnv } from "../../lib/email";
import { renderEmailHtml } from "../../lib/email-layout";
import { sendNotice } from "../../lib/notification-emails";
import { isLocale, type Locale } from "../../lib/locale";
import { SCHEDULED_HEADING } from "../../lib/web-chat";
import { sessionIdentity, type SessionIdentity } from "./identity";
import { failScheduledRun, finishScheduledRun } from "./scheduled-result";

const COPY = {
  en: {
    subject: (title: string) => `Your scheduled task “${title}” has a new result`,
    link: "Open Web chat",
    summary: "Summary",
    title: (title: string) => [{ accent: title }, " has a new result"],
    reason: "You received this because you created this scheduled task.",
  },
  zh: {
    subject: (title: string) => `你的定时任务「${title}」有新结果`,
    link: "打开网页聊天",
    summary: "结果摘要",
    title: (title: string) => [{ accent: `「${title}」` }, "有新结果"],
    reason: "你收到这封邮件，是因为这个定时任务是你创建的。",
  },
  "pt-BR": {
    subject: (title: string) => `Sua tarefa agendada “${title}” tem um novo resultado`,
    link: "Abrir chat na web",
    summary: "Resumo",
    title: (title: string) => [{ accent: title }, " tem um novo resultado"],
    reason: "Você recebeu este e-mail porque criou esta tarefa agendada.",
  },
  de: {
    subject: (title: string) => `Ihre geplante Aufgabe „${title}“ hat ein neues Ergebnis`,
    link: "Web-Chat öffnen",
    summary: "Zusammenfassung",
    title: (title: string) => [{ accent: title }, " hat ein neues Ergebnis"],
    reason: "Sie erhalten diese E-Mail, weil Sie diese geplante Aufgabe erstellt haben.",
  },
} satisfies Record<Locale, unknown>;

const SUMMARY_CHARS = 400;

/** The start of a result as plain text for the email: Markdown marks removed, cut at a word near 400 characters. */
export function resultSummary(markdown: string): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+\.[ \t]+)/gm, "")
    .replace(/\*\*|~~|`/g, "")
    // Only paired emphasis marks: file_name_v2.csv and 3 * 4 stay as written.
    .replace(/(^|[^\p{L}\p{N}_])(__?)(?=\S)([^\n]+?)(?<=\S)\2(?![\p{L}\p{N}_])/gu, "$1$3")
    .replace(/(^|[^\p{L}\p{N}*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, "$1$2")
    .replace(/^[ \t]*\|?[-:| ]+\|?[ \t]*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (plain.length <= SUMMARY_CHARS) return plain;
  const cut = plain.slice(0, SUMMARY_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  const space = cut.lastIndexOf(" ");
  return `${(space > SUMMARY_CHARS * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export async function verifyWebScheduledRun(identity: SessionIdentity, segmentId: string, threadId: string) {
  const segment = await db.query.message
    .findFirst({
      where: { id: segmentId, organizationId: identity.orgId, role: "assistant" },
      columns: { status: true },
      with: {
        turn: { columns: { createdByUserId: true, parts: true } },
        chat: { columns: { platform: true, channelId: true, threadRootId: true } },
      },
    })
    .then((row) => row ?? null);
  const userId = segment?.turn.createdByUserId;
  if (!userId || segment.chat.platform !== "web" || segment.chat.channelId !== threadId ||
      threadId !== webThreadId(segment.chat.threadRootId) ||
      (identity.userId !== null && identity.userId !== userId) ||
      (identity.memberId !== null && identity.memberId !== segment.chat.threadRootId)) {
    throw new Error("web_member_unavailable");
  }
  const member = await db.query.member
    .findFirst({
      where: { id: segment.chat.threadRootId, organizationId: identity.orgId, userId },
      columns: {},
      with: { user: { columns: { email: true, locale: true } } },
    })
    .then((row) => row ?? null);
  if (!member) throw new Error("web_member_unavailable");
  return { segment, user: member.user };
}

export async function settleWebScheduledRun(
  auth: { attributes: Record<string, unknown> },
  error: string | null,
  text: string,
  append: (message: { id: string; threadId: string; heading?: string; text: string }) => Promise<void>,
) {
  const { scheduledSegmentId: segmentId, webThreadId: threadId } = auth.attributes;
  if (typeof segmentId !== "string" || typeof threadId !== "string") return;
  const notifyFailure = (reason: string) => failScheduledRun(segmentId, reason, async (text) => {
    const { segment, user } = await verifyWebScheduledRun(sessionIdentity({ current: auth }), segmentId, threadId);
    const task = scheduledTriggerOf(readParts(segment.turn.parts))?.title.replace(/\s+/g, " ");
    await append({ id: segmentId, threadId, text });
    // Web chat is only seen when opened, so the creator also gets the failure by email.
    if (task) await sendNotice(user, { kind: "task_failed", task, detail: text });
  });
  if (error) {
    await notifyFailure(error);
    return;
  }
  if (!text.trim()) {
    await finishScheduledRun(segmentId, null);
    return;
  }

  let notice: { to: string; subject: string; link: string; locale: Locale; title: string };
  try {
    const { segment, user } = await verifyWebScheduledRun(sessionIdentity({ current: auth }), segmentId, threadId);
    if (segment.status !== "unknown") return;
    const trigger = scheduledTriggerOf(readParts(segment.turn.parts));
    if (!trigger) throw new Error("Scheduled trigger missing");
    const title = trigger.title.replace(/\s+/g, " ");
    const locale = isLocale(user.locale) ? user.locale : "en";
    const copy = COPY[locale];
    await append({ id: segmentId, threadId, heading: SCHEDULED_HEADING[locale](title), text });
    notice = { to: user.email, subject: copy.subject(title), link: copy.link, locale, title };
  } catch (error) {
    if (error instanceof Error && error.message === "web_member_unavailable") {
      await finishScheduledRun(segmentId, error.message);
    } else {
      await notifyFailure("web_send_failed");
    }
    return;
  }

  // The run history derives delivery status from its confirmed post_message part.
  await finishScheduledRun(segmentId, null, [
    { type: "tool-post_message", toolCallId: segmentId, state: "output-available", input: { text }, output: { ok: true } },
  ]);
  if (isPlaceholderEmail(notice.to)) return;
  try {
    const send = await emailSenderFromEnv();
    if (!send) return;
    const url = new URL("/chat", authBaseURL()).href;
    const summary = resultSummary(text);
    await send({
      to: notice.to,
      subject: notice.subject,
      text: [notice.subject, summary, `${notice.link}: ${url}`].filter(Boolean).join("\n\n"),
      html: renderEmailHtml({
        locale: notice.locale,
        subject: notice.subject,
        title: COPY[notice.locale].title(notice.title),
        paragraphs: [],
        quote: summary ? { label: COPY[notice.locale].summary, text: summary } : undefined,
        action: { label: notice.link, url },
        reason: COPY[notice.locale].reason,
      }),
    });
  } catch {
    console.warn("Could not email web scheduled result", { segmentId });
  }
}

/**
 * Filters a Delivery stream down to events belonging to the turn that consumed this delivery
 * (plus session-level `session.ended`). Prevents an earlier running turn (such as a personal
 * scheduled run or another browser tab) from leaking its reply into a queued web message.
 */
export async function* deliveryTurnEvents(delivery: Pick<Delivery, "deliveryId" | "stream">) {
  let turnId: string | undefined;
  for await (const event of delivery.stream()) {
    if (event.type === "delivery.consumed" && event.data.deliveryId === delivery.deliveryId) {
      turnId = event.data.turnId;
      continue;
    }
    if (event.type === "session.ended") {
      yield event;
      continue;
    }
    if (!turnId) continue;
    const eventTurnId = event.type === "turn.settled" ? event.data.turnId : event.scope?.turnId;
    // Follow-up content.delta chunks omit scope/kind and are gated by partId in replyText.
    if (event.type === "content.delta" && eventTurnId === undefined) {
      yield event;
      continue;
    }
    if (eventTurnId !== turnId) continue;
    yield event;
  }
}
