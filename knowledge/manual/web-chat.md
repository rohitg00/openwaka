---
id: web-chat
title: Web chat
summary: Chat with Waka on the Chat page: one private conversation per team, streamed replies, clickable approvals, private downloads, and in-chat WhatsApp/Telegram/Slack connect cards.
category: chat-apps
visibility: public
status: shipped
coversTools: []
coversSkills: []
coversChannels: [web]
ownerDoc: docs/channels.md
---

## What it does

The Chat page of the Waka web console is a private one-to-one conversation between you and your team's Waka. It uses the same skills, files and connections as WhatsApp, Telegram and Slack. Replies stream in as Waka writes them, and results of scheduled tasks you created here appear in the same conversation.

## Availability and prerequisites

- Web chat needs no setup. It works as soon as you sign in, and the Chat page is where the console opens after sign-in.
- You get one conversation per team. Switching team in the console opens that team's conversation.

## How to use it

- Open Chat and type your request. In a new, empty conversation, Waka starts with a short self-introduction in your language: what it is and three jobs it can do right now with the skills and connections your team actually has. That first reply counts as a normal request. If your first message is only a greeting or a question about what Waka is, it answers briefly and offers three jobs to pick from.
- Before your first message, the page suggests up to four jobs above the message box. Click one to put a ready-made request in the message box; edit it if you like, and nothing is sent until you send it.
- Approvals and questions appear as buttons under Waka's reply. Click one, type its number or label, or reply with a short confirmation or cancellation word in your language for the active approval (see [Approvals](approvals.md)). Buttons lock once you choose or once the conversation moves on. Requests to sign in to a connected service or connect WhatsApp, Telegram or Slack (for admins) appear as a link or button card in chat.
- To send Waka images or files, click the paperclip button, drag them onto the message box, or paste a screenshot. Each file uploads right away; send once they are ready, with or without text. Your images and videos show in your message, and other files appear as links only you can open.
- Stop a reply with Stop while it is running.
- If the reply is interrupted, for example by a lost connection, the page shows "Still working…" and keeps checking for the answer for up to 30 minutes. You can send another message meanwhile.
- Files Waka sends arrive as a download link that only you can open. Images (PNG, JPEG, GIF, WebP) and videos (MP4, WebM, MOV) also show in the reply: click an image, or the expand button on a video, to view it larger. Other files, including SVG, stay links only.
- Above the message box, one note at a time can appear, and you can dismiss it. After a reply, if you have no scheduled task, it offers to repeat the work on a schedule: choosing it drafts the request for you to edit and send. Once you have a scheduled task, it points to chat apps your team offers that you have not linked yet.

## Limits and boundaries

- A message can carry up to 10 files of at most 25 MB each. Voice recordings you attach are not transcribed in web chat; to send Waka a voice note, use WhatsApp, Telegram or Slack.
- Files Waka sends are limited to 25 MB each.
- Stop asks Waka to cancel; a reply that is almost done may still finish.
- Replies render Markdown, including tables.

## Common misconceptions

- "My web chat and WhatsApp share one history." No. Each app keeps its own conversation; files and memory carry across.
- "Two browser tabs give me two conversations." No. Both tabs show the same conversation, and messages sent while Waka is working wait their turn.
