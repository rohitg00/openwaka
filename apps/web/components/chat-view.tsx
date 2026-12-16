"use client";

import * as React from "react";
import Link from "next/link";
import { useChat } from "@chat-adapter/web/react";
import { APICallError, type UIMessage } from "ai";
import { ArrowUp, ArrowUpRight, CalendarClock, Paperclip, Square, X } from "lucide-react";
// Streamdown's word-by-word fade-in for the reply that is still streaming.
import "streamdown/styles.css";

import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { MessageResponse } from "@/components/ai-elements/message";
import { ChannelLogo } from "@/components/brand-icons";
import { webBatchCard } from "@/lib/batch-selection";
import { BatchApprovalChoices, ChatApprovalCard, ChatApprovalChoices } from "@/components/chat-approval-choices";
import { ChatSignInCard } from "@/components/chat-sign-in-card";
import { COMPOSER_FIELD_CLASSES, ComposerSkillMirror, UserMessageText } from "@/components/chat-skill-highlight";
import { PageLoadError } from "@/components/page-header";
import { WakaMark } from "@/components/waka-mark";
import { ChatSkeleton } from "@/components/workbench-loading";
import { ComposerAttachments, fileParts, UserAttachments, useChatAttachments } from "@/components/chat-attachments";
import { useWorkbenchOrg } from "@/components/workbench-state";
import { captureChatEvent, type ChatHint } from "@/lib/analytics/client";
import type { ChatAppId } from "@/lib/chat-apps";
import { useLocale } from "@/lib/i18n";
import type { Locale } from "@/lib/locale";
import { featuredChatStarters, skillCommandText } from "@/lib/skill-showcase";
import { useDemo } from "@/lib/state";
import { useSkillsList } from "@/lib/use-skills";
import { cn } from "@/lib/utils";
import {
  WEB_CHAT_INTRO,
  parseApprovalCardContent,
  parseChatSignIn,
  resolveChatMessagePrompt,
  scheduledReply,
  splitLeadingSkillCommand,
  webReplyPrefix,
  type ChatPromptOption,
  type PromptHistoryEntry,
  type ResolvedMessagePrompt,
} from "@/lib/web-chat";

/** The Eve web channel (apps/web/agent/channels/web.ts): POST streams a reply, GET returns the thread's history. */
const CHAT_API = "/eve/v1/web";
/** How often an open, visible chat page rereads the history for scheduled results that arrived in the background. */
const HISTORY_REFRESH_MS = 30_000;
const PENDING_REFRESH_MS = 5_000;
const MAX_REPLY_WAIT_MS = 30 * 60_000;

type InterruptedSend = { user: UIMessage; priorId?: string; since: number; confirmed: boolean };
type ChatHistory = { messages: UIMessage[]; pending?: string[] };

/** Chat with the team's Waka in the browser. The server picks the conversation from the signed-in member and team. */
export function ChatView({ chatApps }: { chatApps: ChatAppId[] }) {
  const { t } = useLocale();
  const { orgId } = useWorkbenchOrg();
  const [attempt, setAttempt] = React.useState(0);
  const [history, setHistory] = React.useState<{ orgId: string; messages: UIMessage[] } | "error" | null>(null);

  React.useEffect(() => {
    if (!orgId) return;
    let live = true;
    fetch(CHAT_API, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
      .then((body: { messages: UIMessage[] }) => live && setHistory({ orgId, messages: body.messages }))
      .catch(() => live && setHistory("error"));
    return () => {
      live = false;
    };
  }, [orgId, attempt]);

  if (history === "error") {
    return <PageLoadError message={t("chatLoadError")} onRetry={() => { setHistory(null); setAttempt((n) => n + 1); }} />;
  }
  if (!orgId || history?.orgId !== orgId) return <ChatSkeleton />;
  // A team switch starts the other team's conversation.
  return <ChatConversation key={orgId} initialMessages={history.messages} chatApps={chatApps} />;
}

function ChatConversation({ initialMessages, chatApps }: { initialMessages: UIMessage[]; chatApps: ChatAppId[] }) {
  const { t, locale } = useLocale();
  const [draft, setDraft] = React.useState(() =>
    typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("prompt") ?? "" : "",
  );
  const { state: skillsState } = useSkillsList();
  const { state: workbench, dataSource, reloadWorkbench } = useDemo();
  const [promptHistory, setPromptHistory] = React.useState<Record<string, PromptHistoryEntry>>({});
  const submittingOptionRef = React.useRef(false);
  const [interrupted, setInterrupted] = React.useState<InterruptedSend[]>([]);
  const pending = interrupted.find(send => send.confirmed);
  const [sendFailed, setSendFailed] = React.useState(false);
  const timedOut = React.useRef(false);
  const [stopping, setStopping] = React.useState(false);
  const [stopFailed, setStopFailed] = React.useState(false);
  const { messages, setMessages, sendMessage, status, stop, error } = useChat({
    api: CHAT_API,
    threadId: "chat",
    messages: initialMessages,
    onError: error => {
      timedOut.current = error.name === "TimeoutError" || (APICallError.isInstance(error) && error.statusCode === 504);
    },
    onFinish: ({ messages: sent, isAbort, isDisconnect, isError }) => {
      submittingOptionRef.current = false;
      const timeout = timedOut.current;
      timedOut.current = false;
      const index = sent.findLastIndex(message => message.role === "user");
      const user = sent[index];
      if (isAbort || !user) return;
      const priorId = sent[index - 1]?.id;
      const last = sent.at(-1);
      if (isError && !isDisconnect && !timeout) {
        if (last?.role === "assistant" && textOf(last)) setSendFailed(true);
        else rejectSend(user, priorId, last?.role === "assistant" ? last.id : undefined);
        return;
      }
      if (last?.role === "assistant" && textOf(last)) return;
      // A clean EOF can race admission. Confirm the exact delivery before showing a background wait.
      setInterrupted(current => [...current, { user, priorId, since: Date.now(), confirmed: false }]);
    },
  });

  function rejectSend(user: UIMessage, priorId?: string, emptyReplyId?: string) {
    if (user.parts.some(isIntro)) return;
    setSendFailed(true);
    if (priorId) {
      setPromptHistory(prev => priorId in prev ? { ...prev, [priorId]: { selectedLabel: null } } : prev);
    }
    setMessages(current => current.filter(message => message.id !== user.id && message.id !== emptyReplyId));
    setDraft(typed => typed || textOf(user));
    attachments.restore(fileParts(user));
  }

  const { orgId } = useWorkbenchOrg();
  const attachments = useChatAttachments(orgId);
  const filePicker = React.useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = React.useState(false);
  const input = React.useRef<HTMLTextAreaElement>(null);
  const mirror = React.useRef<HTMLDivElement>(null);
  const [names, setNames] = React.useState<string[]>([]);
  const [dismissed, setDismissed] = React.useState(false);
  const [selected, setSelected] = React.useState(-1);
  const completing = !dismissed && /^\/[a-z0-9-]*$/.test(draft);
  const loadedOrgRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!orgId) return;
    // Load once per team so history bubbles, ?prompt= prefills, and starter clicks highlight immediately,
    // and refresh whenever slash autocomplete opens.
    if (loadedOrgRef.current === orgId && !completing) return;
    const controller = new AbortController();
    fetch(`/api/orgs/${encodeURIComponent(orgId)}/skill-commands`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (response.ok) {
          const { names: fetched } = (await response.json()) as { names: string[] };
          if (!controller.signal.aborted) {
            loadedOrgRef.current = orgId;
            setNames(fetched);
          }
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [completing, orgId]);
  const knownSkills = React.useMemo(() => new Set(names), [names]);
  const skillCommand = React.useMemo(() => splitLeadingSkillCommand(draft, knownSkills), [draft, knownSkills]);
  const syncMirror = React.useCallback(() => {
    const textarea = input.current;
    const backdrop = mirror.current;
    if (!textarea || !backdrop) return;
    backdrop.scrollTop = textarea.scrollTop;
    backdrop.scrollLeft = textarea.scrollLeft;
    const scrollbarWidth = Math.max(0, textarea.offsetWidth - textarea.clientWidth);
    backdrop.style.right = `${scrollbarWidth}px`;
  }, []);
  React.useLayoutEffect(() => {
    if (!skillCommand) return;
    syncMirror();
    const textarea = input.current;
    if (!textarea || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncMirror);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [draft, skillCommand, syncMirror]);
  const matches = completing ? names.filter((name) => name.startsWith(draft.slice(1))) : [];
  function complete(name: string) {
    setDraft(`/${name} `);
    setSelected(-1);
    input.current?.focus();
  }
  const streaming = status === "submitted" || status === "streaming";
  const busy = streaming || stopping;
  useHistoryRefresh(messages, streaming, interrupted, (history) => {
    if (history && !streaming) {
      const known = new Map(messages.map(message => [message.id, textOf(message)]));
      if (history.messages.some(message => known.get(message.id) !== textOf(message))) setMessages(history.messages);
    }
    const next: InterruptedSend[] = [];
    for (const send of interrupted) {
      const id = send.user.id;
      if (history?.messages.some(message => message.role === "assistant" && message.id.startsWith(webReplyPrefix(id)))) continue;
      if (history?.pending?.includes(id)) {
        next.push(send.confirmed ? send : { ...send, confirmed: true });
      } else if ((!history && send.confirmed) || Date.now() - send.since < PENDING_REFRESH_MS) {
        next.push(send);
      } else {
        rejectSend(send.user, send.priorId);
      }
    }
    if (next.length !== interrupted.length || next.some((send, i) => send !== interrupted[i])) setInterrupted(next);
  });
  React.useEffect(() => {
    if (!interrupted.length) return;
    const deadline = interrupted[0]!.since + MAX_REPLY_WAIT_MS;
    const timer = window.setTimeout(() =>
      setInterrupted(current => current.filter(send => send.since + MAX_REPLY_WAIT_MS > Date.now())), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [interrupted]);
  const last = messages.at(-1);
  const working = Boolean(pending) || (streaming && (last?.role !== "assistant" || !textOf(last)));
  const visible = React.useMemo(
    () => messages.filter((message) => (textOf(message) || (message.role === "user" && fileParts(message).length)) &&
      !(message.role === "user" && message.parts.some(isIntro))),
    [messages],
  );
  const visibleItems = React.useMemo(
    () => visible.map((message) => ({ id: message.id, role: message.role, text: textOf(message) })),
    [visible],
  );
  const hasUserTurn = visible.some((message) => message.role === "user");
  const skillsData = skillsState.status === "ready" ? skillsState.data : null;
  const starters = hasUserTurn || !skillsData
    ? []
    : featuredChatStarters(skillsData.managed, skillsData.skills, locale, 4);

  // Clean `?prompt=` from the URL and focus the composer after arriving from /skills.
  React.useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("prompt")) return;
    url.searchParams.delete("prompt");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    input.current?.focus();
  }, []);

  // An empty conversation asks Waka to introduce itself; the server answers this at most once per conversation.
  // Sent after mount, so a mount React throws away (Strict Mode) never starts a request that gets cut off.
  const empty = initialMessages.length === 0;
  // Between mount and the introduction request, Waka already looks busy rather than the page looking empty.
  const waiting = working || (empty && messages.length === 0 && !error);
  const resolvedPrompts = React.useMemo(
    () =>
      visibleItems.map((_, index) =>
        resolveChatMessagePrompt({ messages: visibleItems, index, busy, waiting, promptHistory }),
      ),
    [visibleItems, busy, waiting, promptHistory],
  );
  const lastIndex = visibleItems.length - 1;
  const activePromptId = lastIndex >= 0 && resolvedPrompts[lastIndex] && !resolvedPrompts[lastIndex].disabled
    ? visibleItems[lastIndex]!.id
    : null;
  React.useEffect(() => {
    if (!busy) submittingOptionRef.current = false;
  }, [busy]);
  // The hint above the composer follows the member's own scheduled tasks, not the team's: with none, a settled reply offers to repeat
  // the work; with one, the chat apps hint gives the results somewhere to go. Unknown tasks show neither.
  const tasksKnown = dataSource === "live";
  const hasTasks = workbench.reminders.some((task) => task.mine);
  const lastVisible = visibleItems.at(-1);
  const openSignIn = lastVisible ? parseChatSignIn(lastVisible.text) : null;
  const replySettled = hasUserTurn && !busy && !waiting && lastVisible?.role === "assistant" && !activePromptId &&
    !(openSignIn && !openSignIn.settled);
  // A task approved in this chat is saved by the turn, so reread the tasks when a reply ends while none is known.
  // A reply cut off by a lost connection ends when the history check settles it, not when the stream stops.
  const replying = busy || interrupted.length > 0;
  const wasReplying = React.useRef(false);
  React.useEffect(() => {
    if (wasReplying.current && !replying && tasksKnown && !hasTasks) reloadWorkbench();
    wasReplying.current = replying;
  });
  // Recorded once, for a conversation whose first message was sent on this page.
  const firstReplyRecorded = React.useRef(
    initialMessages.some((message) => message.role === "user" && !message.parts.some(isIntro)),
  );
  const userTurns = visible.filter((message) => message.role === "user").length;
  const firstReplyReceived = userTurns === 1 && !replying && lastVisible?.role === "assistant";
  React.useEffect(() => {
    if (!firstReplyReceived || firstReplyRecorded.current) return;
    firstReplyRecorded.current = true;
    captureChatEvent({ event: "waka_first_reply_received" });
  }, [firstReplyReceived]);
  /** The starter card whose command is in the composer, so a sent message can say it began from one. */
  const starterSkill = React.useRef<string | null>(null);
  const askedIntro = React.useRef(false);
  React.useEffect(() => {
    if (!empty || askedIntro.current) return;
    const timer = window.setTimeout(() => {
      askedIntro.current = true;
      void sendMessage({ text: WEB_CHAT_INTRO });
    });
    return () => window.clearTimeout(timer);
  }, [empty, sendMessage]);

  function send() {
    const text = draft.trim();
    const files = attachments.files;
    if ((!text && !files.length) || busy || attachments.uploading) return;
    const options = activePromptId && !files.length ? resolvedPrompts[lastIndex]?.prompt.options : undefined;
    const choice = options?.[1]?.budget && options.find(option => text === String(option.index) || text === option.label);
    if (activePromptId) {
      setPromptHistory((prev) =>
        activePromptId in prev ? prev : { ...prev, [activePromptId]: { selectedLabel: choice?.label ?? null } },
      );
    }
    captureChatEvent({
      event: "waka_chat_message_sent",
      first: !hasUserTurn,
      from_starter: Boolean(starterSkill.current && text.startsWith(`/${starterSkill.current} `)),
    });
    starterSkill.current = null;
    setDraft("");
    attachments.clear();
    setSendFailed(false);
    setStopFailed(false);
    void sendMessage(files.length ? (text ? { text, files } : { files }) : { text: choice?.label ?? text, metadata: choice?.budget });
  }

  function selectPromptOption(messageId: string, option: ChatPromptOption) {
    if (busy || submittingOptionRef.current) return;
    submittingOptionRef.current = true;
    setSendFailed(false);
    setStopFailed(false);
    setPromptHistory((prev) => ({ ...prev, [messageId]: { selectedLabel: option.label } }));
    const metadata = option.batch
      ? { batchInteraction: option.batch.interactionId, batchSelection: option.batch.selection, batchPreview: option.batch.preview }
      : option.budget;
    void Promise.resolve(sendMessage({ text: option.label, metadata })).finally(() => {
      submittingOptionRef.current = false;
    });
  }

  async function stopTurn() {
    const messageId = pending?.user.id ?? messages.findLast(message => message.role === "user")?.id;
    if (!messageId || stopping) return;
    setStopping(true);
    setStopFailed(false);
    try {
      const response = await fetch(`${CHAT_API}?messageId=${encodeURIComponent(messageId)}`, { method: "DELETE" });
      if (!response.ok) throw new Error(String(response.status));
      if (!pending) await stop();
      setInterrupted(current => current.filter(send => send.user.id !== messageId));
    } catch {
      setStopFailed(true);
    } finally {
      setStopping(false);
    }
  }

  return (
    <div className="mx-auto flex h-[calc(100svh-7.5rem)] w-full max-w-3xl flex-col md:h-[calc(100svh-6rem)]">
      <h1 className="sr-only">{t("navChat")}</h1>
      {visible.length === 0 && !waiting ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 text-center">
          <span aria-hidden><WakaMark className="size-11" /></span>
          <p className="text-lg font-medium text-foreground">{t("chatEmptyTitle")}</p>
          {sendFailed ? <p role="alert" className="text-sm text-destructive">{t("chatSendError")}</p> : null}
        </div>
      ) : (
        <Conversation className="min-h-0 flex-1">
          <ConversationContent className="gap-7 px-0 pt-4 pb-10 md:px-2">
            {visible.map((message, index) =>
              message.role === "assistant" ? (
                <div key={message.id} className="is-assistant flex gap-3.5">
                  <AssistantAvatar />
                  <AssistantText
                    text={textOf(message)}
                    isAnimating={streaming && message.id === last?.id}
                    resolvedPrompt={resolvedPrompts[index] ?? null}
                    optionsGroupLabel={t("chatResponseOptions")}
                    onSelectOption={(option) => selectPromptOption(message.id, option)}
                  />
                </div>
              ) : (
                <div key={message.id} className="is-user flex flex-col items-end gap-1.5">
                  <UserAttachments files={fileParts(message)} />
                  {textOf(message) ? (
                    <p className="max-w-[85%] rounded-2xl rounded-br-xs bg-muted px-4 py-2.5 text-[15px] leading-6 break-words whitespace-pre-wrap text-foreground">
                      <UserMessageText text={textOf(message)} knownSkills={knownSkills} />
                    </p>
                  ) : null}
                </div>
              ),
            )}
            {waiting ? (
              <div role="status" className="flex items-center gap-3.5">
                <AssistantAvatar />
                <span aria-hidden className="flex h-7 items-center gap-1">
                  {[0, 1, 2].map((dot) => <span key={dot} className="chat-typing-dot size-1.5 rounded-full bg-muted-foreground" />)}
                </span>
                <span className={pending ? "text-sm text-muted-foreground" : "sr-only"}>{t(pending ? "chatStillWorking" : "chatWorking")}</span>
              </div>
            ) : null}
            {sendFailed ? <p role="alert" className="pl-[42px] text-sm text-destructive">{t("chatSendError")}</p> : null}
          </ConversationContent>
          {/* Replies scroll away under a short fade instead of being cut off at the composer. */}
          <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-background to-transparent" />
          <ConversationScrollButton aria-label={t("chatScrollToBottom")} className="bottom-3 size-8 border-border bg-card text-foreground shadow-overlay hover:bg-muted" variant="outline" />
        </Conversation>
      )}
      {!hasUserTurn && !busy && !draft.trim() && starters.length > 0 ? (
        <section aria-label={t("chatStartersTitle")} className="mb-3 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-muted-foreground">
            <span className="font-medium">{t("chatStartersTitle")}</span>
            <Link href="/skills" className="inline-flex items-center gap-0.5 font-medium text-foreground/80 hover:text-primary">
              {t("chatStartersBrowseAll")}
              <ArrowUpRight className="size-3" aria-hidden />
            </Link>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {starters.map((card) => (
              <button
                key={`${card.source}:${card.name}`}
                type="button"
                onClick={() => {
                  setDraft(skillCommandText(card.name, card.prompts[0]));
                  starterSkill.current = card.name;
                  captureChatEvent({ event: "waka_starter_clicked", skill: card.name });
                  input.current?.focus();
                }}
                className="group flex flex-col gap-1 rounded-xl border border-border bg-card px-3.5 py-2.5 text-left transition-colors hover:border-foreground/35"
              >
                <span className="flex w-full items-center justify-between gap-2 text-[13px] font-medium text-foreground">
                  <span className="truncate">{card.title}</span>
                  <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" aria-hidden />
                </span>
                <span className="line-clamp-1 text-xs text-muted-foreground">{card.deliverable}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {stopFailed && (busy || pending) ? <p role="alert" className="mb-2 text-sm text-destructive">{t("chatStopError")}</p> : null}
      {!tasksKnown ? null : hasTasks ? (
        <ChatAppsHint chatApps={chatApps} />
      ) : replySettled && !draft.trim() ? (
        <ScheduleHint
          onSchedule={() => {
            captureChatEvent({ event: "waka_hint_clicked", hint: "schedule" });
            setDraft(t("chatScheduleHintDraft"));
            input.current?.focus();
          }}
        />
      ) : null}
      <form
        className={cn(
          "relative rounded-2xl border border-input bg-card transition-colors focus-within:border-input-hover dark:bg-input/30",
          dragging && "border-primary ring-2 ring-primary/30",
        )}
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          setDragging(false);
          attachments.add(event.dataTransfer.files);
          input.current?.focus();
        }}
      >
        <ComposerAttachments items={attachments.items} tooMany={attachments.tooMany} onRemove={attachments.remove} />
        {matches.length > 0 && (
          <ul id="skill-suggestions" role="listbox" aria-label={t("navSkills")}
            className="absolute inset-x-0 bottom-full z-10 mb-1 max-h-48 overflow-y-auto rounded-lg border bg-popover p-1 shadow-overlay">
            {matches.map((name, index) => (
              <li key={name} id={`skill-option-${index}`} role="option" aria-selected={selected === index}
                className="cursor-pointer rounded-sm px-3 py-2 text-sm hover:bg-accent aria-selected:bg-accent"
                onMouseDown={(event) => event.preventDefault()} onClick={() => complete(name)}>
                /{name}
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end gap-1.5 py-2 pr-2 pl-2.5">
          <input
            ref={filePicker}
            className="hidden"
            multiple
            onChange={(event) => {
              attachments.add(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              input.current?.focus();
            }}
            tabIndex={-1}
            type="file"
          />
          <button
            type="button"
            onClick={() => filePicker.current?.click()}
            aria-label={t("chatAttach")}
            title={t("chatAttach")}
            className="flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Paperclip aria-hidden className="size-[18px]" />
          </button>
          <div className="relative min-w-0 flex-1">
            {skillCommand ? <ComposerSkillMirror mirrorRef={mirror} parts={skillCommand} /> : null}
            <textarea
              ref={input}
              name="message"
              aria-autocomplete="list"
              aria-controls={matches.length ? "skill-suggestions" : undefined}
              aria-activedescendant={matches[selected] ? `skill-option-${selected}` : undefined}
              rows={1}
              value={draft}
              onScroll={syncMirror}
              onPaste={(event) => {
                const files = [...event.clipboardData.files];
                if (!files.length) return;
                // Pasting a screenshot attaches it; pasted text, if any, still goes into the box.
                if (!event.clipboardData.getData("text/plain")) event.preventDefault();
                attachments.add(files);
              }}
              onChange={(event) => {
                setDraft(event.currentTarget.value);
                setSelected(-1);
                setDismissed(false);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                  event.preventDefault();
                  const next = event.key === "ArrowDown" ? (selected + 1) % matches.length
                    : (selected <= 0 ? matches.length - 1 : selected - 1);
                  setSelected(next);
                  document.getElementById(`skill-option-${next}`)?.scrollIntoView({ block: "nearest" });
                  return;
                }
                if (matches.length && event.key === "Escape") {
                  setDismissed(true);
                  return;
                }
                if (matches[selected] && event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  complete(matches[selected]!);
                  return;
                }
                if (event.key !== "Enter" || event.shiftKey) return;
                event.preventDefault();
                send();
              }}
              placeholder={t("chatPlaceholder")}
              aria-label={t("chatPlaceholder")}
              className={cn(
                "field-sizing-content relative z-10 block max-h-52 min-h-9 w-full resize-none overflow-x-hidden overflow-y-auto bg-transparent outline-none placeholder:text-subtle-foreground",
                COMPOSER_FIELD_CLASSES,
                skillCommand ? "text-transparent caret-foreground selection:bg-primary/20 selection:text-transparent dark:selection:bg-primary/35" : "text-foreground",
              )}
            />
          </div>
          {(busy || pending) && (
            <button
              type="button"
              onClick={() => void stopTurn()}
              disabled={stopping}
              aria-label={t("chatStop")}
              className="flex size-9 shrink-0 items-center justify-center rounded-full bg-foreground text-background transition-colors hover:bg-foreground/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Square aria-hidden className="size-3 fill-current" />
            </button>
          )}
          {!busy && (
            <button
              type="submit"
              disabled={(!draft.trim() && !attachments.files.length) || attachments.uploading}
              aria-label={t("chatSend")}
              className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:bg-muted disabled:text-subtle-foreground"
            >
              <ArrowUp aria-hidden className="size-[18px]" strokeWidth={2.25} />
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

/** A reply as markdown. A scheduled task's result shows its heading line as a small label above the reply. */
function AssistantText({
  text,
  isAnimating,
  resolvedPrompt,
  optionsGroupLabel,
  onSelectOption,
}: {
  text: string;
  isAnimating: boolean;
  resolvedPrompt: ResolvedMessagePrompt | null;
  optionsGroupLabel: string;
  onSelectOption: (option: ChatPromptOption) => void;
}) {
  const scheduled = isAnimating ? null : scheduledReply(text);
  const signIn = scheduled || resolvedPrompt ? null : parseChatSignIn(text);
  const markdown = scheduled ? scheduled.body : resolvedPrompt ? resolvedPrompt.prompt.body : signIn ? signIn.body : text;
  const batch = resolvedPrompt && webBatchCard(markdown);
  const approvalCard = resolvedPrompt && !batch && resolvedPrompt.prompt.kind === "approval"
    ? parseApprovalCardContent(markdown)
    : null;
  const prose = batch ? batch.intro : approvalCard ? approvalCard.intro : markdown;
  return (
    <div className="min-w-0 flex-1 pt-[3px] text-[15px] leading-7 text-foreground">
      {scheduled ? (
        <p className="mb-1 flex items-center gap-1.5 text-[13px] leading-6 text-muted-foreground">
          <CalendarClock aria-hidden className="size-3.5 shrink-0" strokeWidth={1.7} />
          {scheduled.heading}
        </p>
      ) : null}
      {prose ? (
        <MessageResponse animated caret="block" isAnimating={isAnimating}>{prose}</MessageResponse>
      ) : null}
      {signIn ? <ChatSignInCard service={signIn.service} url={signIn.url} settled={signIn.settled} /> : null}
      {batch && resolvedPrompt ? (
        <BatchApprovalChoices key={batch.id} card={batch} disabled={resolvedPrompt.disabled} onSelect={onSelectOption} />
      ) : approvalCard && resolvedPrompt ? (
        <ChatApprovalCard
          heading={approvalCard.heading}
          details={approvalCard.details}
          options={resolvedPrompt.prompt.options}
          disabled={resolvedPrompt.disabled}
          selectedLabel={resolvedPrompt.selectedLabel}
          groupLabel={optionsGroupLabel}
          onSelect={onSelectOption}
          className={prose ? "mt-3" : "mt-0.5"}
        />
      ) : resolvedPrompt ? (
        <ChatApprovalChoices
          options={resolvedPrompt.prompt.options}
          disabled={resolvedPrompt.disabled}
          selectedLabel={resolvedPrompt.selectedLabel}
          groupLabel={optionsGroupLabel}
          onSelect={onSelectOption}
        />
      ) : null}
    </div>
  );
}

/**
 * Read visible, idle conversations on focus and at the selected interval. A pending send waits for its own
 * answer, even when another tab or schedule also adds a reply. The stored and streamed copies have different ids.
 */
function useHistoryRefresh(messages: UIMessage[], streaming: boolean, interrupted: InterruptedSend[],
  onRead: (history: ChatHistory | null) => void) {
  const latest = React.useRef(messages);
  const deferred = React.useRef(false);
  React.useEffect(() => { latest.current = messages; }, [messages]);
  const apply = React.useEffectEvent(onRead);

  React.useEffect(() => {
    if (streaming && !interrupted.length) return;
    let reading = false;
    const controller = new AbortController();
    const query = new URLSearchParams();
    for (const { user } of interrupted) query.append("watch", user.id);
    const url = query.size ? `${CHAT_API}?${query}` : CHAT_API;
    async function refresh() {
      if (reading || document.visibilityState !== "visible") return;
      reading = true;
      const shown = latest.current;
      let history: ChatHistory | null = null;
      try {
        const response = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (response.ok) history = await response.json() as ChatHistory;
      } catch {
        // Confirmed deliveries keep polling through a temporary loss of connectivity.
      } finally {
        reading = false;
      }
      if (!controller.signal.aborted && latest.current === shown) apply(history);
    }
    // Keep tracking earlier sends during a follow-up, and replace the transcript once its live stream ends.
    if (interrupted.length || deferred.current) void refresh();
    deferred.current = streaming;
    const timer = window.setInterval(() => void refresh(), interrupted.length ? PENDING_REFRESH_MS : HISTORY_REFRESH_MS);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [streaming, interrupted]);
}

function AssistantAvatar() {
  return (
    <span aria-hidden className="shrink-0">
      <WakaMark className="size-7" />
    </span>
  );
}

const HINT_CLASSES = "mx-auto mb-2.5 flex max-w-full items-center gap-2.5 rounded-2xl bg-muted py-1 pr-1 pl-3 text-[13px] text-muted-foreground";
const HINT_DISMISS_CLASSES = "flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";
const SCHEDULE_HINT_DISMISSED_KEY = "waka:schedule-hint-dismissed";

/** Hints already recorded since the page loaded: typing hides a hint and clearing the draft brings it back. */
const shownHints = new Set<ChatHint>();

/** Records once per page load that a hint appeared. */
function HintShown({ hint }: { hint: ChatHint }) {
  React.useEffect(() => {
    if (shownHints.has(hint)) return;
    shownHints.add(hint);
    captureChatEvent({ event: "waka_hint_shown", hint });
  }, [hint]);
  return null;
}

/**
 * After a reply, a quiet, dismissible offer to repeat the work on a schedule, for a member with no scheduled task.
 * Choosing it only drafts the request in the composer; the member edits and sends it, and Waka asks for approval
 * as for any scheduled task. Nothing once dismissed in this browser.
 */
function ScheduleHint({ onSchedule }: { onSchedule: () => void }) {
  const { t } = useLocale();
  const [dismissed, setDismissed] = React.useState(true);

  React.useEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(SCHEDULE_HINT_DISMISSED_KEY);
    } catch {}
    const timer = window.setTimeout(() => setDismissed(stored === "1"));
    return () => window.clearTimeout(timer);
  }, []);

  if (dismissed) return null;

  function dismiss() {
    setDismissed(true);
    captureChatEvent({ event: "waka_hint_dismissed", hint: "schedule" });
    try {
      window.localStorage.setItem(SCHEDULE_HINT_DISMISSED_KEY, "1");
    } catch {}
  }

  return (
    <div role="note" className={HINT_CLASSES}>
      <HintShown hint="schedule" />
      <CalendarClock aria-hidden className="size-4 shrink-0" strokeWidth={1.7} />
      <span className="min-w-0">
        {t("chatScheduleHint")}{" "}
        <button
          type="button"
          onClick={onSchedule}
          className="font-medium whitespace-nowrap text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {t("chatScheduleHintAction")} →
        </button>
      </span>
      <button type="button" onClick={dismiss} aria-label={t("chatAppsHintDismiss")} className={HINT_DISMISS_CLASSES}>
        <X aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}

const HINT_DISMISSED_KEY = "waka:chat-apps-hint-dismissed";

/**
 * A quiet, dismissible pointer to the chat apps this deployment has set up that the member hasn't linked yet.
 * The caller shows it once the member has a scheduled task, when its results have somewhere to go.
 * Nothing when none is set up (admins find setup on Chat apps) or once dismissed in this browser.
 * Slack has no per-member link, so it counts whenever the team has connected its app.
 */
function ChatAppsHint({ chatApps }: { chatApps: ChatAppId[] }) {
  const { locale, t } = useLocale();
  const { channelViews, channelsReady, organizationId } = useDemo();
  const [dismissed, setDismissed] = React.useState(true);
  const [telegramLinked, setTelegramLinked] = React.useState<boolean | null>(null);
  const wantsTelegram = chatApps.includes("telegram");

  React.useEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(HINT_DISMISSED_KEY);
    } catch {}
    const timer = window.setTimeout(() => setDismissed(stored === "1"));
    return () => window.clearTimeout(timer);
  }, []);

  React.useEffect(() => {
    if (!wantsTelegram || !organizationId) return;
    const controller = new AbortController();
    fetch(`/api/orgs/${organizationId}/channels/telegram`, { signal: controller.signal, cache: "no-store" })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
      .then((body: { available: boolean; linked: boolean }) => setTelegramLinked(!body.available || body.linked))
      .catch(() => {
        // Unknown counts as linked: the hint never nags on a guess.
        if (!controller.signal.aborted) setTelegramLinked(true);
      });
    return () => controller.abort();
  }, [wantsTelegram, organizationId]);

  if (dismissed || chatApps.length === 0) return null;
  if (chatApps.includes("whatsapp") && !channelsReady) return null;
  if (wantsTelegram && telegramLinked === null) return null;
  const whatsapp = channelViews.find((view) => view.platform === "whatsapp");
  const unlinked = chatApps.filter((app) =>
    app === "whatsapp" ? whatsapp?.phase !== "connected" : app === "telegram" ? telegramLinked === false : true,
  );
  if (unlinked.length === 0) return null;

  function dismiss() {
    setDismissed(true);
    captureChatEvent({ event: "waka_hint_dismissed", hint: "chat_apps" });
    try {
      window.localStorage.setItem(HINT_DISMISSED_KEY, "1");
    } catch {}
  }

  return (
    <div role="note" className={HINT_CLASSES}>
      <HintShown hint="chat_apps" />
      <span aria-hidden className="flex shrink-0 items-center gap-1">
        {unlinked.map((app) => <ChannelLogo key={app} id={app} className="size-4" />)}
      </span>
      <span className="min-w-0">
        {t("chatAppsHint", { apps: listApps(unlinked, locale) })}{" "}
        <Link
          href={unlinked.length === 1 && unlinked[0] === "whatsapp" ? "/channels?connect=whatsapp" : "/channels"}
          onClick={() => captureChatEvent({ event: "waka_hint_clicked", hint: "chat_apps" })}
          className="font-medium whitespace-nowrap text-foreground underline-offset-4 hover:underline"
        >
          {t("navBots")} →
        </Link>
      </span>
      <button
        type="button"
        onClick={dismiss}
        aria-label={t("chatAppsHintDismiss")}
        className={HINT_DISMISS_CLASSES}
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}

const APP_NAMES: Record<ChatAppId, string> = { whatsapp: "WhatsApp", telegram: "Telegram", slack: "Slack" };

function listApps(apps: ChatAppId[], locale: Locale) {
  const names = apps.map((app) => APP_NAMES[app]);
  // Chinese copy spaces Latin names by hand; Intl's Chinese list has no spaces.
  if (locale === "zh") return names.join(" 或 ");
  return new Intl.ListFormat(locale, { type: "disjunction" }).format(names);
}

function isIntro(part: UIMessage["parts"][number]) {
  return part.type === "text" && part.text.trim() === WEB_CHAT_INTRO;
}

function textOf(message: UIMessage) {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}
