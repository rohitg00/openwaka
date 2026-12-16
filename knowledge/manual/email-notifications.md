---
id: email-notifications
title: Emails from Waka
summary: Which emails Waka sends (sign-in codes, invitations, team and account changes, billing, scheduled tasks, expired accounts), who gets each one and in which language.
category: workspace
visibility: public
status: shipped
coversTools: []
coversSkills: []
coversChannels: [web]
ownerDoc: docs/auth-and-teams.md
---

## What it does

When email is set up on the installation, Waka sends short emails about your account, your team and your work. Each email has a heading, a few lines and usually a button that opens the right page in the web app, and says at the bottom why you received it.

Emails to you:

- Sign-in codes and secondary verification codes.
- A welcome email when you create an account.
- A notice to your previous address when your account's email changes, and a confirmation after your account is deleted.
- An invitation when an admin invites you to a team.
- When an admin removes you from a team, when your role changes between Admin and Member, or when a team you belong to is deleted.
- When someone accepts an invitation you sent.
- For a task you created on the web: the start of each new result, and a notice when a run fails.
- When one of your private connected accounts expires and needs to be reconnected.

Emails to team admins:

- When someone joins the team with the invite link.
- When a team connected account expires.
- Billing: payment received (plan credits or a top-up), a failed renewal, a reminder about a day before an unpaid renewal's grace period ends, a subscription that ended, top-up invoices and reminders, budget and usage alerts, and members' requests for more credits.

## Availability and prerequisites

Emails need email to be set up on the installation; on the hosted service at openwaka.com it is. Without it, Waka sends no email and everything else keeps working: invitations become links to copy, and the notices listed here are simply not sent.

Billing emails go to up to five of the team's earliest admins with a verified email address. Emails go only to real addresses, never to placeholder accounts created for chat apps.

## How to use it

- Language: each email uses the language saved on your Profile. Sign-in codes use the language of the page you were on, and so does the welcome email when no language is saved yet.
- Links: buttons open the page you need, such as Members, Billing, Scheduled tasks or Integrations. Sign in if asked.
- Pictures: the Waka logo and fonts load from the installation's website. If your email app blocks images, the text still reads in full.

## Limits and boundaries

- You cannot turn off individual emails. Sign-in codes, invitations and billing emails are needed to use Waka.
- The scheduled task email contains about the first 400 characters of the result, so that part is stored in your mailbox. The full result stays in web chat.
- Emails are sent once, as things happen. If sending fails, Waka does not retry and the action itself still goes through.
- Waka does not send marketing email, onboarding sequences or reminders about inactivity.

## Common misconceptions

- A reply to a Waka email does not reach Waka or your team. Use the web app or a linked chat app.
- An email does not grant access. A removed member stays removed even if they open an older invitation email.
- Results of tasks that deliver to WhatsApp, Telegram or Slack arrive in that chat, not by email.
