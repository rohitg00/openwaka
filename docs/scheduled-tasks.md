# Scheduled tasks

A scheduled task tells Waka to do something later or on a repeating schedule: a one-off reminder, a morning report, a periodic check that only speaks up when something needs attention. When the task is due, Waka runs a full agent turn with the task's saved instruction and sends the result to the chat the task belongs to.

Tasks are stored in two tables ([`schema.ts`](../packages/db/src/schema.ts)):

| Table | One row per | Key fields |
| --- | --- | --- |
| `Reminder` | Task | `title` (60 characters), `instruction` (2000), `kind` and its schedule columns, `timeZone`, `status`, `nextRunAt`, `visibility`, `contextMode`, `aisaBudgetMicros` (optional per-run AIsa data budget), `createdByUserId`, `chatId` (destination chat) |
| `ReminderOccurrence` | Due slot, or manual run | `scheduledAt`, `status`, `error`, `trigger` (`schedule` or `manual`), `messageId` (the trigger message of the run) |

## Creating a task

| Where | How |
| --- | --- |
| Web chat, WhatsApp, Telegram, Slack | Ask Waka ("remind me at 9 every weekday to..."). The agent calls `schedule_task` and Eve asks the person to approve the schedule, next run time, time zone, and instruction before saving, except for a follow-up (below). |
| Console | **Scheduled tasks** (`/reminders`): a form for title, instruction, schedule, and an optional per-run AIsa data budget (non-negative USD when AIsa is configured), plus a delivery target selector only when more than one channel is available (the creator's web chat by default, or their linked WhatsApp chat from the list's `targets`). New and duplicated console tasks are always saved as personal tasks in `task` mode (running separately each time); editing an existing task keeps its target, visibility, and context mode. |

The chat tools are `schedule_task`, `list_scheduled_tasks`, `update_scheduled_task` and `cancel_scheduled_task` ([`tools/reminders.ts`](../apps/web/agent/tools/reminders.ts)). The tools are available to a signed-in web chat member and to linked members in WhatsApp, Telegram and Slack. Authorized Slack Connect participants can also manage team-owned tasks in their channel. Eve asks for approval before creating or cancelling a task. Chat creation allows up to 30 active or paused tasks per member in the team, including tasks created through the console. Team-owned Slack Connect tasks share this limit within each channel. The console API has no such cap.

**Follow-ups.** Waka can schedule its own follow-up when finishing a request depends on a future state it cannot know yet (a CI run, a reply, an approval), and the instructions tell it to do so instead of promising to remember. `schedule_task`'s approval policy, not the model, decides whether a call needs approval: a call from an interactive chat for a `personal`, `once` task due within 7 days saves without asking while the member has fewer than 5 `active` one-off personal tasks in the team. The count includes one-off tasks created with approval or through the console, since nothing records how a task was created; paused tasks and other schedules do not count. A follow-up always goes to the chat it was created in, like every chat-created task. Every other call asks. Because the policy reads the count before the call runs, the save rechecks it in a transaction under a per-member advisory lock: a call that skipped approval and finds 5 active one-off tasks saves nothing and returns `Not saved: the limit of 5 active once tasks without approval was reached…`, and the model's next call goes through the policy again, which now asks. An approved call is limited only by the 30-task cap. Source: `followUpShaped`, `activeOnceTasks` and `schedule_task` in [`tools/reminders.ts`](../apps/web/agent/tools/reminders.ts).

The agent may also offer a task unprompted, when the person describes a routine of their own or asks for the same work repeatedly. It does the immediate work first and asks once.

Console source: [`app/(app)/(workbench)/reminders`](../apps/web/app/%28app%29/%28workbench%29/reminders/page.tsx), [`lib/api/reminders-api.ts`](../apps/web/lib/api/reminders-api.ts), routes under `/api/orgs/{orgId}/reminders` (list and create; get, update and cancel by id; `POST .../run`). The page lists every active or paused task and the 100 newest cancelled or completed ones (the list response sets `hasMore` and the page notes that older finished tasks are not shown) as a list or a calendar, with status filters, a detail page with the last 50 runs (exportable as CSV from the Runs tab; the file contains only the runs shown there), and a copy action.

### Destination

A task is delivered to one chat, fixed at creation:

- **Created in chat.** The task belongs to the member's private web, WhatsApp or Telegram chat, or the Slack thread or DM where it was requested.
- **Created through the console API.** Send `{ title, instruction, schedule, visibility?, platform: "web" }` to `POST /api/orgs/{orgId}/reminders` to use the caller's web chat. The server creates the chat row on demand and returns `201 { reminder }`. The reminder has `channel: "web"`, `chatId` and `chatType: "p2p"`. Omitting `platform` or passing `"whatsapp"` uses the caller's linked WhatsApp chat. Both choices default to personal visibility. The list response is `{ items, empty, hasMore, targets, aisaEnabled, minIntervalMinutes }`, where `targets` includes `{ platform: "web" }` and also `{ platform: "whatsapp" }` when the caller has a WhatsApp binding, and `minIntervalMinutes` is the active deployment's minimum interval spacing (10 or 30). Runs report their destination in `channel`.

### Schedule types

Defined in [`packages/db/src/reminder-schedule.ts`](../packages/db/src/reminder-schedule.ts):

| Kind | Fields | Meaning |
| --- | --- | --- |
| `once` | `at` (`YYYY-MM-DD HH:MM`) | Runs once. Must be in the future and no more than five years ahead. |
| `weekly` | `time`, `weekdays` (1 Monday to 7 Sunday) | Same time on the chosen days. All seven days is daily; 1-5 is weekdays. |
| `monthly` | `time`, `dayOfMonth` (1-31) | A month without that day runs on its last day. |
| `interval` | `everyMinutes`, optional `at` | Every N minutes from the start (default: now plus one interval). N is at least 10 on minute-cadence deployments (Vercel Pro/Enterprise, local, self-hosted) or at least 30 on Vercel Hobby's 15-minute cron cadence, and at most 31 days. |

Times are wall-clock times in the task's own IANA time zone, which is the creator's time zone at creation: their account time zone (set from the browser on first use, editable on the Profile page at `/account`), else the team's time zone (set on `/team`), else `UTC` (`memberTimeZone` in [reminder.ts](../packages/db/src/reminder.ts)). It never changes afterwards, not when the person or the team changes zone or the task is edited. Around daylight-saving changes, a local time that does not exist runs after the shift (02:30 becomes 03:30) and a repeated time runs once, the first time. Interval tasks that run more than six times a day get a cost warning in the console form, because each run is a full agent turn.

## How runs are triggered

A single Eve schedule, [`agent/schedules/reminders.ts`](../apps/web/agent/schedules/reminders.ts), wakes the app, finds due tasks in Postgres and starts one run per due task. It also runs in deployments with only web chat.

The cadence and minimum interval come from [`packages/db/src/reminder-cadence.ts`](../packages/db/src/reminder-cadence.ts) (re-exported by [`agent/lib/reminder-cron.ts`](../apps/web/agent/lib/reminder-cron.ts)):

| Where | Cadence | Minimum interval |
| --- | --- | --- |
| Vercel Pro or Enterprise | Every minute | 10 minutes |
| Vercel Hobby, or no plan claim available | Every 15 minutes | 30 minutes |
| Local development / self-hosted | Every minute | 10 minutes |

A run starts at the first tick after its slot. On Vercel Hobby, private Vercel Schedules run every 15 minutes with a mandatory 15-minute jitter window, so consecutive ticks can be nearly 30 minutes apart and a slot can wait nearly 30 minutes before being polled; because an interval task's catch-up grace window is half its interval (`15 minutes` for a 30-minute task), Hobby keeps the 30-minute floor, though a 30-minute slot delayed past 15 minutes by jitter is recorded as `missed`. For reliable short intervals (down to 10 minutes, with a 1-minute tick and 1-minute jitter window), deploy on Vercel Pro/Enterprise or self-hosted. The schedule runs in UTC; task time zones are applied to the slots, not to the cron.

Each tick ([`pollDueReminders`](../packages/db/src/reminder-run.ts)):

1. Finds active tasks whose `nextRunAt` has passed (at most 100 per tick). The latest due slot runs if it is up to one hour late. For interval tasks the grace window is capped at half the interval to keep catch-up close to its scheduled time. Earlier slots and a latest slot outside the window are recorded as `missed` (up to the 50 most recent per task per tick). `nextRunAt` moves to the first future slot.
2. Takes pending occurrences (new ones, manual runs, and ones that failed before starting) and, for each, skips it if the task was paused, cancelled or completed in the meantime, resolves the delivery target, and fails it if the target cannot be reached.
3. Claims the occurrence in one transaction that inserts the trigger message and an unfinished assistant message into the destination chat, so several instances never start the same run twice, and dispatches it to Eve.

A start that throws before the run begins is retried on later ticks and recorded as `failed` (`execute_failed`) after five attempts. A dispatch that cannot be confirmed is left with an unknown outcome and never re-sent.

A one-off task becomes `completed` when its scheduled run starts, fails before starting, or is marked `missed`. Manual runs from the console reuse an existing manual occurrence while it is pending or within 60 seconds of creation or start.

## How a run executes

[`lib/scheduled-run.ts`](../apps/web/agent/lib/scheduled-run.ts) builds a trigger message and sends it to the destination channel. How the run gets its context depends on the task's context mode ([`effectiveContextMode`](../packages/db/src/reminder.ts)):

| `contextMode` | Tasks | Session | Context |
| --- | --- | --- | --- |
| `conversation` | Personal tasks by default, and personal tasks with no stored mode (created before the choice existed) | A queued turn in the destination chat's existing Eve session, kept open afterwards | Prior conversation; follow-up replies continue the same thread |
| `task` | Every team task (`visibility = org`; the database refuses `conversation` for one), every task created or duplicated from the console form, and personal tasks set to run separately | A new Eve session per occurrence, ended when the turn settles | No chat history. The run gets the task's own [task memory](agent.md#conversation-memory) and the outcomes of its last three finished runs to the same audience |

The recent outcomes ([`recentRunOutcomes`](../packages/db/src/reminder-run.ts)) arrive with the task's [task memory](agent.md#conversation-memory) as a user-role recall message when the turn starts ([`task-runs.ts`](../apps/web/agent/lib/task-runs.ts)), not in the trigger message. They are runs that started a turn and ended delivered or completed (`succeeded`) or failed, newest first, with their time and failure reason, at most three after matching the audience below. The current run, runs still in progress or with an unknown outcome, and occurrences that never started (`missed`, `skipped`, or failed before starting) are left out, as are message texts and files. A failed lookup continues the run without them.

Slack personal tasks require a verified DM. Team tasks can also run in verified internal channels and group DMs. An unverifiable room fails before dispatch. External channels also fail unless [Slack Connect permissions](channels.md#slack-connect-permissions) are enabled. A workspace pause fails the run with `slack_external_paused`. Member-created tasks recheck the destination and creator at delivery. In preview mode, sending the creator a DM review completes the run. Only their approval posts the result to the original thread. A failed preview records `slack_preview_failed`. Automatic mode posts directly.

In a channel that accepts external requests, external participants can create team tasks with automatic posting. Their tasks use the workspace time zone (UTC fallback), have no member creator and are managed together within that channel. The Slack installation ID in `chat.threadRootId` binds these tasks to the installation. Each run verifies that binding, the external audience and channel permissions. Preview requires an internal creator. If the channel changes to preview, the run fails with `slack_preview_requires_member` before posting.

**Audience.** At that recall the run's task memory grant has already resolved who the run goes to: the task's visibility, the platform, the audience type (`direct`, or the Slack room's `public`, `private`, `group` or `external`, from the room lookup the grant already makes) and the destination chat. The recall writes this once into the run's own `data-scheduled-trigger` part as `audience` ([`recordRunAudience`](../packages/db/src/reminder-run.ts)) and shows only earlier runs whose recorded `audience` is identical and whose messages were written to that chat when the run was claimed. So changing a task between personal and team, moving it to another chat (Web chat to WhatsApp, say) or changing between verified room types starts with no recent outcomes, and going back shows the matching runs again. The task's current settings never reassign earlier runs. Runs without a recorded audience (conversation mode, runs from before the record existed, runs whose task memory grant was refused, for example in an unclassified Slack room or without workspace storage) are never shown.

Making a task a team task sets its mode to `task` in the same update; making it personal again keeps `task` until someone changes it. The chat tools and the API (`contextMode` on create and update) accept `conversation` only for a personal task and answer `context_mode_invalid` otherwise. The console form omits visibility and context mode: creating or duplicating from the console always saves a personal task in `task` mode, while editing preserves the task's existing visibility and context mode. Changing the mode follows the same permissions as other edits.

The trigger message is English text naming the task, its scheduled time and the delivery channel, followed by the saved instruction; it tells Waka to check first and reply only if something needs notice, otherwise call `no_reply`. `no_reply` exists only in scheduled runs. A reply to a task-mode result goes to the chat's own conversation session, which did not see that run.

- **Identity.** A personal task runs as its creator (their personal files and connections apply). A team task runs with the team's identity only: no user, no personal workspace, no personal connections, even when delivered to someone's private chat ([agent.md](agent.md)).
- **Memory.** A run reads conversation memory and never changes it. A task-mode run can also write its own task memory ([agent.md](agent.md#conversation-memory)).
- **Its own task only, no approvals.** A run cannot create tasks: `schedule_task` and `list_scheduled_tasks` are absent. A run of a personal task created by its recipient (not a team or memory task) gets `cancel_scheduled_task` for that task, and for a `once` task also `update_scheduled_task`, both without approval; their descriptions name the task's id and any other id is refused ([`scheduledRunTools`](../apps/web/agent/tools/reminders.ts)). `update_scheduled_task` accepts only a new one-off time, later than the task's current slot and at most 7 days after the task was created; the check runs on the locked row inside [`editReminder`](../packages/db/src/reminder.ts), so the one-off task, which became `completed` when this run started, becomes `active` with the new slot and a new run follows then. A cancelled task is never moved back: when the person cancels from their chat while the run moves the task, the task ends `cancelled` either way. Any other tool that needs approval is denied, and a run that pauses for input is cancelled with a message to continue in the chat; the owner has to ask again there.
- **AIsa data budget.** A task may carry an optional human-approved `aisaBudgetMicros` cap (any non-negative integer micro-USD per run; `NULL` keeps the default automatic limits of US$0.10/call and US$0.30/run). Specifying `aisaBudgetUsd` in `schedule_task` always requires the requesting member's approval (it never uses the 7-day follow-up shortcut), and `update_scheduled_task` requires approval when adding/raising the budget or editing instruction/schedule/active status on a budgeted task. During a scheduled run, `aisa_run` re-reads the live `reminder` row for the executing occurrence (so cancelling or lowering the budget mid-run takes effect immediately; completed one-off occurrences stay valid): batches within the remaining budget run automatically without the US$0.10 per-call cap, while `0` (or zero remaining) allows only confirmed-free (`priceIsCeiling`) calls, duplicate unknown-outcome calls are blocked, and two uncapped unknown batches halt further paid calls for that run. Team credit balance checks (`WAKA_BILLING=1`) still apply.
- **Credits.** The run is billed like any turn, to the team's credits when billing is on. A zero balance cancels the run at startup or after a charge and records it as `credits_exhausted`. A run stops at the per-session spend cap (`WAKA_SESSION_USD_LIMIT`). See [billing.md](billing.md) and [deploy/env.md](deploy/env.md).
- **Result.** When the turn settles, [`hooks/scheduled.ts`](../apps/web/agent/hooks/scheduled.ts) finishes the run's record with the outcome or the Eve error code ([`lib/scheduled-result.ts`](../apps/web/agent/lib/scheduled-result.ts)). The destination channel finishes the run after writing the reply or recording a delivery error ([Delivery](#delivery)).

## Delivery

The reply goes back to the chat the task belongs to, after the recipient is checked again right before sending ([`scheduled-delivery.ts`](../apps/web/agent/lib/scheduled-delivery.ts) and the channel files in [`agent/channels`](../apps/web/agent/channels/)):

| Channel | Where it is sent | Rechecked before sending |
| --- | --- | --- |
| Web chat | The creator's private web chat history. An open chat page rereads it when the tab regains focus and every 30 seconds while visible and not streaming; otherwise it shows on the next load | The creator still belongs to the team and owns the destination thread |
| WhatsApp | The creator's private chat with the business number | The business number is the one the chat was made on, the creator is still the member linked to that WhatsApp account, and the sender qualifies for [WhatsApp AI chat](channels.md#ai-region-allow-list) through their region or deployment settings |
| Telegram | The creator's private chat | The bot token is set and the Telegram account is still linked to the creator |
| Slack | The thread or DM where the task was created | The current installation verifies the member creator or the external channel authorizes a team-owned task with auto-send |

The chat approval shows the next run in the member’s account language and the task’s time zone. The model receives an ISO local date and time, English weekday and IANA zone.

A failed run attempts one short notice in the task creator’s language. It goes to the task’s target chat after the same recipient check used for results. A credit notice asks the recipient to contact an admin. Other failures advise checking the task or trying again. OpenWaka records the failure before attempting delivery and uses no model or credits for the notice. An unreachable or revoked destination leaves the failure in the run history.

The web channel reads the final Eve reply when the turn settles and adds a titled assistant message to the existing chat history. History holds up to 100 messages and expires after seven days of inactivity. A silent run adds no message. When Resend is configured, a delivered result also sends a short notice in the creator's language with the start of the result as plain text (Markdown removed, about 400 characters) and a link to `/chat`. A failed web run also emails the creator the failure notice. Email is best effort, so an email failure leaves the chat delivery marked as delivered.

**WhatsApp 24-hour window.** Meta allows free-form messages only within 24 hours of the person's last message. If Meta rejects the send with error 131047, either in the API response or in a later delivery status, a configured [utility template](deploy/self-host-on-vercel.md#scheduled-task-notices) asks the member to reply. The run waits with reason `whatsapp_awaiting_reply`. The member's next message to the same business number releases their pending results oldest first, each headed by its task title, before Waka handles the new message. Results expire seven days after the run started. Without a template, if the notice fails, or when the result expires, the run is recorded as failed with `whatsapp_window_closed`. Model costs still apply to the run. Failure notices follow the same 24-hour rule and can use the same template. OpenWaka keeps the original failure reason while the notice is pending, after it is delivered, or if it cannot be delivered.

## States

Task status (`Reminder.status`):

| Status | Meaning |
| --- | --- |
| `active` | Has a `nextRunAt` and runs on schedule |
| `paused` | No upcoming run. Resuming schedules the first slot after now; slots missed while paused never run. Resuming a one-off whose time has passed completes it. |
| `completed` | A one-off whose scheduled slot was claimed or failed before starting. If the scheduled run failed, the console displays the failure on the task. Giving the task a future schedule reactivates it. |
| `cancelled` | Permanent. The task and its run history stay but it cannot be edited or resumed. There is no delete. |

Run status shown in the console (from the occurrence and, once it starts, its turn; [`turn-outcome.ts`](../packages/db/src/turn-outcome.ts)):

| Status | Meaning |
| --- | --- |
| `pending` | Due, waiting to start |
| `running` | Turn in progress |
| `awaiting_reply` | The WhatsApp result is waiting for the member to message the business |
| `delivered` | A reply was sent |
| `completed` | Finished without sending anything (`no_reply` or nothing to say) |
| `failed` | Could not run or send; the reason is shown |
| `unknown` | The process stopped mid-run; whether it did anything is not known. It is never replayed. |
| `missed` | The scheduler resumed after a newer slot became due or after the catch-up window closed |
| `skipped` | The task was paused, cancelled or completed before the slot ran |

Common failure reasons include `channel_not_connected`, `web_member_unavailable` when the creator no longer owns the web thread, and `web_send_failed` when the reply cannot be written to history. Other reasons include `whatsapp_not_paired`, `whatsapp_not_linked`, `whatsapp_region_unavailable`, `whatsapp_window_closed`, `telegram_not_configured`, `telegram_not_linked`, `slack_member_unavailable`, `credits_exhausted`, `execute_failed`, and `*_send_failed`.

## Ownership and permissions

Rules live in [`packages/db/src/reminder-management.ts`](../packages/db/src/reminder-management.ts) and apply identically in the console and in chat.

| Task | Visible to | Pause | Edit, resume, cancel, run now |
| --- | --- | --- | --- |
| Team (`visibility = org`) | Every member | Every member | Creator or an admin |
| Personal | Creator | Creator | Creator |
| Personal, creator deleted | Admins | Admins | Admins |

- A task you cannot see returns 404; one you can see but not change returns 403.
- Only the creator can change visibility.
- **Private-chat tasks.** These are tasks targeting a WhatsApp or Telegram private chat, or a Slack chat/thread. The task’s creator can edit the instruction in chat or in the console (budgeted tasks still require approval in chat). Non-creator admins can pause, resume, rename, reschedule and cancel visible tasks, but cannot change their instruction (`private_chat_task`). Retargeting and **Run now** from the console remain disabled, and run history shows only status and reason. Web chat tasks are the member’s own console conversation, so they are managed like any other console task: the instruction can be edited and **Run now** works.
- Chat tools default new tasks to personal and list visible active or paused tasks for the current chat and tasks created by the member, up to 30.
- Console creation always saves a personal task in `task` mode; visibility and context mode are not exposed in the console form, and editing preserves existing values.
