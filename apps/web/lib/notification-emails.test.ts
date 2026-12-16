import { db, requireRow, tables } from "@waka/db";
import { inArray } from "drizzle-orm";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";

import { resultSummary } from "../agent/lib/web-scheduled";
import type { EmailMessage } from "./email";
import { remindUnpaidRenewals } from "./billing/grace-reminders";
import { LOCALES } from "./locale";
import { noticeEmail, notifyConnectorExpired, notifyTeamAdmins, sendNotice, type Notice } from "./notification-emails";

const NOTICES: Notice[] = [
  { kind: "welcome" },
  { kind: "account_deleted" },
  { kind: "team_deleted", team: "Tea <Co>", byYou: true },
  { kind: "team_deleted", team: "Tea <Co>", byYou: false },
  { kind: "removed_from_team", team: "Tea <Co>" },
  { kind: "role_changed", team: "Tea <Co>", role: "admin" },
  { kind: "role_changed", team: "Tea <Co>", role: "member" },
  { kind: "invite_accepted", team: "Tea <Co>", member: "Bo <b>" },
  { kind: "joined_by_link", team: "Tea <Co>", member: "Bo <b>" },
  { kind: "grace_ending", team: "Tea <Co>", deadline: new Date("2026-12-20T09:30:00Z") },
  { kind: "subscription_ended", team: "Tea <Co>" },
  { kind: "credits_added", team: "Tea <Co>", credits: "4,000", source: "plan" },
  { kind: "credits_added", team: "Tea <Co>", credits: "4,000", source: "top_up" },
  { kind: "task_failed", task: "Stock <check>", detail: "The task could not run." },
  { kind: "connector_expired", team: "Tea <Co>", service: "Gmail", account: "Work <inbox>" },
];

describe("notice emails", () => {
  it("builds every notice in every language with escaped HTML and a localized footer", () => {
    for (const locale of LOCALES) {
      for (const notice of NOTICES) {
        const message = noticeEmail("a@example.org", locale, notice, "https://waka.example");
        assert.ok(message.subject.trim(), `${locale} ${notice.kind} subject`);
        assert.ok(message.text.trim(), `${locale} ${notice.kind} text`);
        assert.doesNotMatch(message.html, /<Co>|<b>|<check>|<inbox>/, `${locale} ${notice.kind} escapes`);
        if (locale === "en") assert.doesNotMatch(`${message.subject}${message.text}${message.html}`, /[一-鿿]/);
        if (locale !== "en") assert.doesNotMatch(`${message.subject}${message.text}${message.html}`, /You received|your AI coworker/);
      }
    }
  });

  it("links buttons to the deployment and leaves them out without an origin", () => {
    const linked = noticeEmail("a@example.org", "en", { kind: "subscription_ended", team: "Tea" }, "https://waka.example/");
    assert.match(linked.html, /href="https:\/\/waka\.example\/billing"/);
    assert.match(linked.text, /Choose a plan: https:\/\/waka\.example\/billing/);
    const bare = noticeEmail("a@example.org", "en", { kind: "subscription_ended", team: "Tea" }, null);
    assert.doesNotMatch(bare.html, /href=/);
    assert.doesNotMatch(bare.text, /https?:/);
  });

  it("shows the grace deadline in UTC in the reader's language", () => {
    const deadline = new Date("2026-12-20T09:30:00Z");
    assert.match(noticeEmail("a@x.org", "en", { kind: "grace_ending", team: "T", deadline }, null).text, /December 20, 2026.*9:30.*UTC/);
    assert.match(noticeEmail("a@x.org", "zh", { kind: "grace_ending", team: "T", deadline }, null).text, /2026年12月20日/);
  });

  it("sends in each recipient's language, skips placeholders and survives failures", async (t) => {
    t.mock.method(console, "warn", () => {});
    const sent: EmailMessage[] = [];
    let fail = true;
    await sendNotice([
      { email: "first@example.org", locale: "zh" },
      { email: "123@whatsapp.invalid", locale: "en" },
      { email: "second@example.org", locale: "de" },
    ], { kind: "welcome" }, async (message) => {
      if (fail) { fail = false; throw new Error("boom"); }
      sent.push(message);
    });
    assert.deepEqual(sent.map((m) => [m.to, m.subject]), [["second@example.org", "Willkommen bei Waka"]]);
    await sendNotice({ email: "a@example.org" }, { kind: "welcome" }, null);
  });
});

describe("result summary", () => {
  it("removes Markdown marks and cuts long results at a word", () => {
    assert.equal(resultSummary("## Low stock\n\n- **Canvas** 38: 4 left\n- [Loafer](https://x.example) 40: `2` left"), "Low stock\n\nCanvas 38: 4 left\nLoafer 40: 2 left");
    assert.equal(resultSummary("*Done*: see _notes_ in sales_report_final.csv, 3 * 4 * 5"), "Done: see notes in sales_report_final.csv, 3 * 4 * 5");
    assert.equal(resultSummary("```\nonly code\n```"), "");
    assert.doesNotMatch(resultSummary(`${"x".repeat(399)}😀 tail`), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    const long = resultSummary(`${"word ".repeat(200)}end`);
    assert.ok(long.length <= 401);
    assert.match(long, /word…$/);
  });
});

describe("notice recipients", () => {
  it("tells a private account's owner, and a team's verified admins for a team account or a new member", async (t) => {
    t.mock.property(process, "env", { ...process.env, RESEND_API_KEY: "re_test", RESEND_EMAIL_DOMAIN: "example.test" });
    const sent: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push(`${body.subject} -> ${body.to[0]}`);
      return Response.json({ id: "email" });
    });
    const organizationId = randomUUID();
    await db.insert(tables.organization).values({ id: organizationId, name: "Tea", slug: organizationId });
    const people: Record<string, { userId: string; memberId: string; email: string }> = {};
    for (const [name, role, emailVerified] of [["admin", "admin", true], ["unverified", "admin", false], ["owner", "member", true]] as const) {
      const person = { userId: randomUUID(), memberId: randomUUID(), email: `${name}-${randomUUID()}@example.org` };
      people[name] = person;
      await db.insert(tables.user).values({ id: person.userId, name, email: person.email, emailVerified, locale: "en" });
      await db.insert(tables.member).values({ id: person.memberId, organizationId, userId: person.userId, role });
    }
    t.after(async () => {
      await db.delete(tables.organization).where(inArray(tables.organization.id, [organizationId]));
      await db.delete(tables.user).where(inArray(tables.user.id, Object.values(people).map(({ userId }) => userId)));
    });
    const connect = async (ownerMemberId: string | null) => requireRow((await db.insert(tables.connection).values({
      organizationId, provider: "gmail", accountLabel: ownerMemberId ? "Work" : "Team", status: "expired", connectedByUserId: people.owner!.userId,
      connectedAccountId: randomUUID(), remoteProjectId: "p", providerConfigId: "c", remoteUserId: organizationId, ownerMemberId,
    }).returning())[0]).id;
    await notifyConnectorExpired(await connect(people.owner!.memberId));
    await notifyConnectorExpired(await connect(null));
    await notifyTeamAdmins(organizationId, (team) => ({ kind: "joined_by_link", team, member: "Bo" }));
    assert.deepEqual(sent, [
      `Reconnect Gmail in Waka -> ${people.owner!.email}`,
      `Reconnect Gmail in Waka -> ${people.admin!.email}`,
      `Bo joined Tea -> ${people.admin!.email}`,
    ]);
  });
});

describe("unpaid renewal reminders", () => {
  const orgs: string[] = [];
  const users: string[] = [];
  after(async () => {
    if (orgs.length) await db.delete(tables.organization).where(inArray(tables.organization.id, orgs));
    if (users.length) await db.delete(tables.user).where(inArray(tables.user.id, users));
  });

  it("emails admins once, only for grace credits that end 24 to 48 hours after the run", async (t) => {
    t.mock.property(process, "env", {
      ...process.env, WAKA_BILLING: "1", RESEND_API_KEY: "re_test", RESEND_EMAIL_DOMAIN: "example.test", BETTER_AUTH_URL: "https://waka.example",
    });
    const now = new Date("2026-12-16T09:00:00Z");
    const make = async (name: string, hours: number | null, grace = true) => {
      const org = requireRow((await db.insert(tables.organization).values({
        id: randomUUID(), name, slug: `t-${randomUUID()}`, createdAt: now,
      }).returning())[0]);
      orgs.push(org.id);
      const user = requireRow((await db.insert(tables.user).values({
        id: randomUUID(), name: "Admin", email: `${randomUUID()}@example.org`, emailVerified: true, locale: "en", createdAt: now, updatedAt: now,
      }).returning())[0]);
      users.push(user.id);
      await db.insert(tables.member).values({ id: randomUUID(), organizationId: org.id, userId: user.id, role: "admin", createdAt: now });
      if (hours !== null) {
        await db.insert(tables.creditGrant).values({
          organizationId: org.id, source: "subscription", stripeInvoiceId: `in_${randomUUID()}`, amountMicros: BigInt(1_000_000),
          remainingMicros: BigInt(1_000_000), unpaidGrace: grace, expiresAt: new Date(now.getTime() + hours * 3_600_000), createdAt: now,
        });
      }
      return user.email;
    };
    const due = await make("Due team", 30);
    await make("Too early", 60);
    await make("Too late", 10);
    await make("Paid", 30, false);
    const subjects: Array<[string, string]> = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      subjects.push([body.to[0], body.subject]);
      return Response.json({ id: "email" });
    });
    assert.equal(await remindUnpaidRenewals(now), 1);
    assert.deepEqual(subjects, [[due, "Your Waka plan payment is still due"]]);
    // A run that starts a few minutes late covers the same window, so the next day's run does not repeat it.
    subjects.length = 0;
    await make("On the edge", 48.05);
    assert.equal(await remindUnpaidRenewals(new Date("2026-12-16T09:05:00Z")), 1);
    assert.deepEqual(subjects, [[due, "Your Waka plan payment is still due"]]);
  });
});
