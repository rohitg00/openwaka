import { createSlackSenderResolver, scheduledSlackMember, setSlackAccountBlock } from "../../agent/lib/slack-member";
import { slackRoomFixture } from "../../agent/lib/slack-room-fixture";
import { db, requireRow, tables, whereSql } from "@waka/db";

import { eq, inArray } from "drizzle-orm";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, it } from "node:test";
import { GET as getInvitationPreview } from "../../app/api/invitations/[id]/route";
import { POST as batchInviteRoute } from "../../app/api/orgs/[orgId]/invitations/batch/route";
import { getAuth, resetAuthForTests } from "./auth";
import { mintSignInCode } from "./sign-in-code";

process.env.BETTER_AUTH_SECRET ||= "local-test-secret-at-least-32-chars";
process.env.BETTER_AUTH_URL ||= "http://localhost:3000";
// Tests create many teams. account-flow.test.ts checks the one-team default (lib/auth/team-limit.ts).
process.env.WAKA_MULTI_TEAM = "1";
resetAuthForTests();

const emails: string[] = [];
const organizationIds: string[] = [];

after(async () => {
  if (organizationIds.length > 0) {
    await db.delete(tables.organization).where(inArray(tables.organization.id, organizationIds));
  }
  await db.delete(tables.user).where(inArray(tables.user.email, emails));
  await db.$client.end();
});

function cookieHeader(response: Response): string {
  const cookies = response.headers.getSetCookie?.() ?? [];
  const joined = cookies.map((value) => value.split(";")[0]).filter(Boolean).join("; ");
  if (!joined) throw new Error("Expected a session cookie");
  return joined;
}

/** Register and sign in with an email code to get an account with a verified email. */
async function signUp(name: string): Promise<{ email: string; headers: Headers; userId: string }> {
  const email = `waka.${name}.${randomUUID()}@example.com`;
  emails.push(email);
  const response = await (await getAuth()).api.signInEmailOTP({
    body: { email, otp: await mintSignInCode(email), name },
    asResponse: true,
  });
  assert.equal(response.status, 200);
  const user = await db.query.user.findFirst({ where: { email } }).then(requireRow);
  return { email, headers: new Headers({ cookie: cookieHeader(response) }), userId: user.id };
}

async function call(run: () => Promise<Response>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await run();
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function createOrg(headers: Headers): Promise<string> {
  const created = await call(async () =>
    (await getAuth()).api.createOrganization({
      body: { name: "Members Org", slug: `members-${randomUUID().slice(0, 8)}` },
      headers,
      asResponse: true,
    }),
  );
  assert.equal(created.status, 200);
  const organizationId = created.body.id as string;
  organizationIds.push(organizationId);
  return organizationId;
}

describe("organization members through Better Auth", () => {
  it("invites by email, accepts, changes roles, guards the last admin, and removes", async () => {
    const auth = await getAuth();
    const alice = await signUp("alice");
    const bob = await signUp("bob");
    const carol = await signUp("carol");

    const created = await call(() =>
      auth.api.createOrganization({
        body: { name: "Members Org", slug: `members-${randomUUID().slice(0, 8)}` },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(created.status, 200);
    const organizationId = created.body.id as string;
    organizationIds.push(organizationId);

    // A non-member cannot invite.
    const outsider = await call(() =>
      auth.api.createInvitation({
        body: { email: carol.email, role: "member", organizationId },
        headers: bob.headers,
        asResponse: true,
      }),
    );
    assert.notEqual(outsider.status, 200);

    // The admin invites Bob; no email is sent, the invitation id is the link.
    const invited = await call(() =>
      auth.api.createInvitation({
        body: { email: bob.email, role: "member", organizationId },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(invited.status, 200);
    const invitationId = invited.body.id as string;

    // Someone else with the link cannot take Bob's invitation.
    const stolen = await call(() =>
      auth.api.acceptInvitation({ body: { invitationId }, headers: carol.headers, asResponse: true }),
    );
    assert.equal(stolen.status, 403);

    const accepted = await call(() =>
      auth.api.acceptInvitation({ body: { invitationId }, headers: bob.headers, asResponse: true }),
    );
    assert.equal(accepted.status, 200);
    const bobMember = await db.query.member.findFirst({ where: { organizationId, userId: bob.userId } }).then(requireRow);
    assert.equal(bobMember.role, "member");

    // A member cannot invite or change roles.
    const memberInvite = await call(() =>
      auth.api.createInvitation({
        body: { email: carol.email, role: "member", organizationId },
        headers: bob.headers,
        asResponse: true,
      }),
    );
    assert.equal(memberInvite.status, 403);

    // The only admin cannot demote herself.
    const aliceMember = await db.query.member.findFirst({ where: { organizationId, userId: alice.userId } }).then(requireRow);
    const selfDemote = await call(() =>
      auth.api.updateMemberRole({
        body: { memberId: aliceMember.id, role: "member", organizationId },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(selfDemote.status, 400);

    // The admin promotes Bob, then removes him.
    const promoted = await call(() =>
      auth.api.updateMemberRole({
        body: { memberId: bobMember.id, role: "admin", organizationId },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(promoted.status, 200);
    assert.equal((await db.query.member.findFirst({ where: { id: bobMember.id } }).then(requireRow)).role, "admin");

    const removed = await call(() =>
      auth.api.removeMember({
        body: { memberIdOrEmail: bobMember.id, organizationId },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(removed.status, 200);
    assert.equal(await db.query.member.findFirst({ where: { id: bobMember.id } }).then((row) => row ?? null), null);
  });

  it("emails the right person about an accepted invitation, a role change and a removal", async t => {
    const auth = await getAuth();
    const admin = await signUp("notice-admin");
    const person = await signUp("notice-person");
    const organizationId = await createOrg(admin.headers);
    const invitation = await auth.api.createInvitation({ body: { email: person.email, role: "member", organizationId }, headers: admin.headers });
    t.mock.property(process, "env", { ...process.env, RESEND_API_KEY: "re_test", RESEND_EMAIL_DOMAIN: "example.test" });
    const sent: Array<[string, string]> = [];
    let failing = false;
    t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push([body.to[0], body.subject]);
      return failing ? new Response(null, { status: 500 }) : Response.json({ id: "email" });
    });

    await auth.api.acceptInvitation({ body: { invitationId: invitation.id }, headers: person.headers });
    const { id: memberId } = await db.query.member.findFirst({ where: { organizationId, userId: person.userId } }).then(requireRow);
    await auth.api.updateMemberRole({ body: { memberId, role: "admin", organizationId }, headers: admin.headers });
    // A failed email does not undo or block the removal.
    failing = true;
    await auth.api.removeMember({ body: { memberIdOrEmail: memberId, organizationId }, headers: admin.headers });
    assert.equal(await db.query.member.findFirst({ where: { id: memberId } }).then((row) => row ?? null), null);
    assert.equal(sent.length, 3, JSON.stringify(sent));
    assert.deepEqual(sent.map(([to]) => to), [admin.email, person.email, person.email]);
    assert.match(sent[0]![1], / joined Members Org$/);
    assert.deepEqual(sent.slice(1).map(([, subject]) => subject), ["You are now an admin of Members Org", "You were removed from Members Org"]);
  });

  it("blocks Slack auto-join after removal or departure until the member rejoins explicitly", async t => {
    const auth = await getAuth();
    const admin = await signUp("admin");
    const person = await signUp("returning");
    const organizationId = await createOrg(admin.headers);
    const { team } = await slackRoomFixture(t, organizationId, { USENDER: person.email.toUpperCase() });
    const resolve = createSlackSenderResolver();
    const block = (email: string) => db.query.slackAutoJoinBlock.findFirst({ where: { organizationId, email } });

    const placeholder = await resolve("UPLACEHOLDER", team);
    assert.ok(placeholder && "member" in placeholder);
    const user = await db.query.user.findFirst({ where: { id: placeholder.member.userId } }).then(requireRow);
    emails.push(user.email);
    assert.equal((await scheduledSlackMember("xoxb-test", team, organizationId, user.email, "UPLACEHOLDER"))?.id, placeholder.member.memberId);
    assert.equal(await scheduledSlackMember("xoxb-test", team, organizationId, user.email, "UOTHER"), undefined);
    await auth.api.removeMember({ body: { memberIdOrEmail: placeholder.member.memberId, organizationId }, headers: admin.headers });
    assert.ok(await block(user.email));
    assert.equal(await resolve("UPLACEHOLDER", team, true), null);
    assert.equal(await db.query.member.findFirst({ where: { organizationId, userId: user.id } }), undefined);
    await auth.api.addMember({ body: { organizationId, userId: user.id, role: "member" } });
    assert.equal(await block(user.email), undefined);
    assert.ok(await resolve("UPLACEHOLDER", team));

    const join = async () => {
      const invitation = await auth.api.createInvitation({ body: { organizationId, email: person.email, role: "member" }, headers: admin.headers });
      await auth.api.acceptInvitation({ body: { invitationId: invitation.id }, headers: person.headers });
    };
    await join();
    const initial = await resolve("USENDER", team);
    assert.ok(initial && "member" in initial);
    await auth.api.removeMember({ body: { memberIdOrEmail: initial.member.memberId, organizationId }, headers: admin.headers });
    for (const removal of ["remove", "leave"]) {
      if (removal === "leave") await auth.api.leaveOrganization({ body: { organizationId }, headers: person.headers });
      assert.ok(await block(person.email));
      const count = await db.query.member.findMany({ where: { organizationId }, columns: { id: true } });
      assert.equal(await resolve("USENDER", team, true), null);
      assert.deepEqual(await db.query.member.findMany({ where: { organizationId }, columns: { id: true } }), count);
      await join();
      assert.equal(await block(person.email), undefined);
      const restored = await resolve("USENDER", team);
      assert.ok(restored && "member" in restored && restored.member.userId === person.userId);
    }
  });

  it("keeps a removed member out after they change their Slack email", async t => {
    const auth = await getAuth();
    const admin = await signUp("admin");
    const person = await signUp("renamed");
    const organizationId = await createOrg(admin.headers);
    const profiles: Record<string, string> = { USENDER: person.email };
    const { team } = await slackRoomFixture(t, organizationId, profiles);
    const resolve = createSlackSenderResolver();
    const invitation = await auth.api.createInvitation({ body: { organizationId, email: person.email, role: "member" }, headers: admin.headers });
    await auth.api.acceptInvitation({ body: { invitationId: invitation.id }, headers: person.headers });
    const matched = await resolve("USENDER", team);
    assert.ok(matched && "member" in matched && matched.member.userId === person.userId);

    await auth.api.removeMember({ body: { memberIdOrEmail: matched.member.memberId, organizationId }, headers: admin.headers });
    // The Slack profile email no longer matches the removed account, so only the Slack user ID can keep them out.
    profiles.USENDER = "someone-else@example.test";
    const members = await db.query.member.findMany({ where: { organizationId }, columns: { id: true } });
    assert.equal(await resolve("USENDER", team, true, "fresh"), null);
    assert.deepEqual(await db.query.member.findMany({ where: { organizationId }, columns: { id: true } }), members);

    // Rejoining explicitly lifts the Slack account block too.
    profiles.USENDER = person.email;
    const again = await auth.api.createInvitation({ body: { organizationId, email: person.email, role: "member" }, headers: admin.headers });
    await auth.api.acceptInvitation({ body: { invitationId: again.id }, headers: person.headers });
    // A stale removal that finishes its Slack lookup after the rejoin committed does not block them again.
    await setSlackAccountBlock(organizationId, person.email, true);
    profiles.USENDER = "someone-else@example.test";
    const back = await resolve("USENDER", team, true, "fresh");
    assert.ok(back && "member" in back);
  });

  it("requires a verified email to accept an invitation with Resend configured", async (t) => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.RESEND_EMAIL_DOMAIN = "example.test";
    t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
    t.after(() => {
      delete process.env.RESEND_API_KEY;
      delete process.env.RESEND_EMAIL_DOMAIN;
      resetAuthForTests();
    });
    resetAuthForTests();
    const auth = await getAuth();
    const alice = await signUp("alice");
    // This account has an unverified email. Members can list invitations, so accepting without verification would let someone claim an invited address first.
    const dan = await signUp("dan");
    await db.update(tables.user).set({ emailVerified: false }).where(eq(tables.user.id, dan.userId)).returning().then(([row]) => requireRow(row));
    const organizationId = await createOrg(alice.headers);

    const invited = await call(() =>
      auth.api.createInvitation({
        body: { email: dan.email, role: "admin", organizationId },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(invited.status, 200);
    const invitationId = invited.body.id as string;

    const viewed = await call(() =>
      auth.api.getInvitation({ query: { id: invitationId }, headers: dan.headers, asResponse: true }),
    );
    assert.equal(viewed.status, 403);
    assert.equal(viewed.body.code, "EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION");

    const unverified = await call(() =>
      auth.api.acceptInvitation({ body: { invitationId }, headers: dan.headers, asResponse: true }),
    );
    assert.equal(unverified.status, 403);
    assert.equal(unverified.body.code, "EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION");
    assert.equal(await db.query.member.findFirst({ where: { organizationId, userId: dan.userId } }).then((row) => row ?? null), null);

    // Signing in with a code sent to the invited address proves ownership and allows acceptance.
    const proven = await auth.api.signInEmailOTP({
      body: { email: dan.email, otp: await mintSignInCode(dan.email) },
      asResponse: true,
    });
    assert.equal(proven.status, 200);
    const accepted = await call(() =>
      auth.api.acceptInvitation({
        body: { invitationId },
        headers: new Headers({ cookie: cookieHeader(proven) }),
        asResponse: true,
      }),
    );
    assert.equal(accepted.status, 200);
    assert.equal((await db.query.member.findFirst({ where: { organizationId, userId: dan.userId } }).then(requireRow)).role, "admin");
  });

  it("caps new invites and repeated resends per team over a rolling 24 hours", async (t) => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.RESEND_EMAIL_DOMAIN = "example.test";
    const deliveries = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
    const identifiers: string[] = [];
    t.after(async () => {
      delete process.env.RESEND_API_KEY;
      delete process.env.RESEND_EMAIL_DOMAIN;
      resetAuthForTests();
      await db.delete(tables.verification).where(inArray(tables.verification.identifier, identifiers));
    });
    resetAuthForTests();
    const admin = await signUp("invite-limit");
    const auth = await getAuth();
    const organizationId = await createOrg(admin.headers);
    const otherTeam = await createOrg(admin.headers);
    const identifier = `openwaka-invite-email:${organizationId}`;
    identifiers.push(identifier, `openwaka-invite-email:${otherTeam}`);
    // Sign-up sends a welcome email; count only invitation deliveries from here on.
    deliveries.mock.resetCalls();

    function invite(email: string, resend = false, team = organizationId) {
      const headers = new Headers(admin.headers);
      headers.set("origin", process.env.BETTER_AUTH_URL!);
      headers.set("content-type", "application/json");
      return call(() => auth.handler(new Request(`${process.env.BETTER_AUTH_URL}/api/auth/organization/invite-member`, {
        method: "POST",
        headers,
        body: JSON.stringify({ email, role: "member", organizationId: team, resend }),
      })));
    }

    const email = `invite-${randomUUID()}@example.com`;
    const newEmail = `invite-${randomUUID()}@example.com`;
    const first = await invite(email);
    assert.equal(first.status, 200);
    const where = { id: first.body.id as string };
    const original = await db.query.invitation.findFirst({ where }).then(requireRow);
    for (let attempt = 2; attempt <= 50; attempt++) {
      const resent = await invite(email, true);
      assert.equal(resent.status, 200, `email attempt ${attempt}`);
      assert.equal(resent.body.id, original.id);
    }
    const atLimit = await db.query.invitation.findFirst({ where }).then(requireRow);
    assert.deepEqual(atLimit.createdAt, original.createdAt);
    assert.equal(deliveries.mock.callCount(), 50);

    for (const rejected of [await invite(newEmail), await invite(email, true)]) {
      assert.equal(rejected.status, 429);
      assert.equal(rejected.body.code, "invite_daily_limit");
    }
    assert.equal(deliveries.mock.callCount(), 50);
    assert.equal(await db.$count(tables.invitation, eq(tables.invitation.organizationId, organizationId)), 1);
    assert.deepEqual(await db.query.invitation.findFirst({ where }).then(requireRow), atLimit);

    assert.equal((await invite(newEmail, false, otherTeam)).status, 200);
    assert.equal(deliveries.mock.callCount(), 51);

    const oldest = await db.query.verification.findFirst({ where: { identifier }, orderBy: { expiresAt: "asc" } }).then(requireRow);
    const expiredAt = new Date(Date.now() - 1_000);
    await db
      .update(tables.verification)
      .set({ expiresAt: expiredAt, createdAt: new Date(expiredAt.getTime() - 24 * 60 * 60 * 1_000) })
      .where(eq(tables.verification.id, oldest.id))
      .returning()
      .then(([row]) => requireRow(row));
    assert.equal((await invite(newEmail)).status, 200);
    assert.equal(deliveries.mock.callCount(), 52);
    assert.equal((await invite(email, true)).status, 429);
    assert.equal(await db.query.verification.findFirst({ where: { id: oldest.id } }).then((row) => row ?? null), null);
  });

  it("never lists invitations to an unverified password account, so it cannot learn another person's invitation id", async () => {
    // Password sign-up does not verify the email. Accepting needs the invitation id, which only the invite link carries.
    const auth = await getAuth();
    assert.equal(auth.options.emailAndPassword.enabled, true);
    const email = `waka.password.${randomUUID()}@example.com`;
    emails.push(email);
    const signedUp = await auth.api.signUpEmail({
      body: { email, name: "Password User", password: "test-password-long-enough" },
      asResponse: true,
    });
    assert.equal(signedUp.status, 200);
    const listed = await auth.handler(new Request(`${process.env.BETTER_AUTH_URL}/api/auth/organization/list-user-invitations`, {
      headers: new Headers({ cookie: cookieHeader(signedUp) }),
    }));
    assert.equal(listed.status, 403);
    assert.equal((await listed.json()).code, "EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION");
  });

  it("lets a signed-out invitee read the invitation, sign up by code with the invited email, and accept", async () => {
    const auth = await getAuth();
    const alice = await signUp("alice");
    const organizationId = await createOrg(alice.headers);
    const email = `waka.erin.${randomUUID()}@example.com`;
    emails.push(email);
    const invited = await call(() =>
      auth.api.createInvitation({ body: { email, role: "member", organizationId }, headers: alice.headers, asResponse: true }),
    );
    assert.equal(invited.status, 200);
    const invitationId = invited.body.id as string;

    // The team name, inviter name, role and invited email are visible in the preview before sign-in.
    const preview = await call(() =>
      getInvitationPreview(new Request(`http://localhost/api/invitations/${invitationId}`), {
        params: Promise.resolve({ id: invitationId }),
      }),
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.body.organizationName, "Members Org");
    assert.equal(preview.body.inviterName, "alice");
    assert.equal(preview.body.email, email);

    // Someone else with the link cannot accept using their own email address.
    const mallory = await signUp("mallory");
    const stolen = await call(() =>
      auth.api.acceptInvitation({ body: { invitationId }, headers: mallory.headers, asResponse: true }),
    );
    assert.equal(stolen.status, 403);

    // The invitee can accept on their first code sign-in, which also registers their account.
    const signedIn = await auth.api.signInEmailOTP({ body: { email, otp: await mintSignInCode(email) }, asResponse: true });
    assert.equal(signedIn.status, 200);
    const accepted = await call(() =>
      auth.api.acceptInvitation({
        body: { invitationId },
        headers: new Headers({ cookie: cookieHeader(signedIn) }),
        asResponse: true,
      }),
    );
    assert.equal(accepted.status, 200);
    assert.equal((accepted.body.member as { organizationId?: string }).organizationId, organizationId);

    // An accepted invitation no longer has a preview.
    const used = await getInvitationPreview(new Request(`http://localhost/api/invitations/${invitationId}`), {
      params: Promise.resolve({ id: invitationId }),
    });
    assert.equal(used.status, 404);
  });

  it("accepts only the exact roles admin and member", async () => {
    const auth = await getAuth();
    const alice = await signUp("alice");
    const bob = await signUp("bob");
    const carol = await signUp("carol");
    const organizationId = await createOrg(alice.headers);

    for (const role of ["owner", "admin,member", "member, admin", ["admin", "member"]]) {
      const rejected = await call(() =>
        auth.api.createInvitation({
          body: { email: carol.email, role: role as "member", organizationId },
          headers: alice.headers,
          asResponse: true,
        }),
      );
      assert.equal(rejected.status, 400, `invitation role ${JSON.stringify(role)}`);
    }
    assert.equal(await db.$count(tables.invitation, eq(tables.invitation.organizationId, organizationId)), 0);

    const invited = await call(() =>
      auth.api.createInvitation({
        body: { email: bob.email, role: "member", organizationId },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(invited.status, 200);
    const accepted = await call(() =>
      auth.api.acceptInvitation({ body: { invitationId: invited.body.id as string }, headers: bob.headers, asResponse: true }),
    );
    assert.equal(accepted.status, 200);
    const bobMember = await db.query.member.findFirst({ where: { organizationId, userId: bob.userId } }).then(requireRow);

    for (const role of ["owner", "admin,member", ["admin", "member"]]) {
      const rejected = await call(() =>
        auth.api.updateMemberRole({
          body: { memberId: bobMember.id, role: role as "member", organizationId },
          headers: alice.headers,
          asResponse: true,
        }),
      );
      assert.equal(rejected.status, 400, `member role ${JSON.stringify(role)}`);
    }
    assert.equal((await db.query.member.findFirst({ where: { id: bobMember.id } }).then(requireRow)).role, "member");
  });
  it("revokes a member's WhatsApp link when an admin removes them or they leave", async () => {
    const auth = await getAuth();
    const alice = await signUp("alice");
    const bob = await signUp("bob");
    const carol = await signUp("carol");
    const organizationId = await createOrg(alice.headers);
    for (const person of [bob, carol]) {
      const memberId = randomUUID();
      await db.insert(tables.member).values({ id: memberId, organizationId, userId: person.userId, role: "member" });
      await db.insert(tables.whatsappBinding).values({ memberId, waUserId: `wa-${person.userId}`, boundAt: new Date() });
    }
    const links = (userId: string) => db.$count(tables.whatsappBinding, whereSql("whatsappBinding", { member: { organizationId, userId } }));

    const bobMember = await db.query.member.findFirst({ where: { organizationId, userId: bob.userId } }).then(requireRow);
    const removed = await call(() =>
      auth.api.removeMember({
        body: { memberIdOrEmail: bobMember.id, organizationId },
        headers: alice.headers,
        asResponse: true,
      }),
    );
    assert.equal(removed.status, 200);
    assert.equal(await links(bob.userId), 0);
    assert.equal(await db.$count(tables.whatsappBinding, eq(tables.whatsappBinding.waUserId, `wa-${bob.userId}`)), 0);
    assert.equal(await links(carol.userId), 1);

    const left = await call(() =>
      auth.api.leaveOrganization({ body: { organizationId }, headers: carol.headers, asResponse: true }),
    );
    assert.equal(left.status, 200);
    assert.equal(await links(carol.userId), 0);
  });
});

describe("Slack members in console auth", () => {
  it("excludes Slack auto-members from the console membership limit", async () => {
    const auth = await getAuth();
    const admin = await signUp("slack-limit-admin");
    const next = await signUp("slack-limit-next");
    const overflow = await signUp("slack-limit-overflow");
    const organizationId = await createOrg(admin.headers);
    const users = Array.from({ length: 100 }, (_, index) => {
      const id = randomUUID();
      return { id, name: id, email: index < 98 ? `${id}@example.test` : `${id}@slack.invalid` };
    });
    emails.push(...users.map(({ email }) => email));
    await db.insert(tables.user).values(users);
    await db.insert(tables.member).values(users.map(({ id: userId }) => ({ id: randomUUID(), organizationId, userId, role: "member" })));
    const slackMember = await db.query.member.findFirst({ where: { organizationId, userId: users[98].id } }).then(requireRow);
    const promoted = await call(() => auth.api.updateMemberRole({
      body: { organizationId, memberId: slackMember.id, role: "admin" }, headers: admin.headers, asResponse: true,
    }));
    assert.equal(promoted.body.code, "ROLE_NOT_ALLOWED");
    await assert.rejects(() => auth.api.createInvitation({
      body: { organizationId, email: `${randomUUID()}@slack.invalid`, role: "member", resend: true }, headers: admin.headers,
    }), { statusCode: 400, body: { code: "INVALID_EMAIL", message: "Invalid email address" } });

    const realInvite = await call(() => auth.api.createInvitation({
      body: { organizationId, email: next.email, role: "member" }, headers: admin.headers, asResponse: true,
    }));
    assert.equal(realInvite.status, 200);
    const invitedAtLimit = await call(() => auth.api.createInvitation({
      body: { organizationId, email: overflow.email, role: "member" }, headers: admin.headers, asResponse: true,
    }));
    assert.equal(invitedAtLimit.status, 200);
    await auth.api.addMember({ body: { organizationId, userId: next.userId, role: "member" } });
    const rejected = await call(() => auth.api.acceptInvitation({
      body: { invitationId: invitedAtLimit.body.id as string }, headers: overflow.headers, asResponse: true,
    }));
    assert.equal(rejected.body.code, "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED");
  });

  it("refuses to issue or redeem a sign-in code for a Slack auto-member", async () => {
    const auth = await getAuth();
    const email = `slack-${randomUUID()}@slack.invalid`;
    emails.push(email);
    const user = await db.insert(tables.user).values({ id: randomUUID(), name: "Slack User", email }).returning().then(([row]) => requireRow(row));
    const base = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
    const post = (path: string, body: object) => call(() => auth.handler(new Request(`${base}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    })));
    const sent = await post("/email-otp/send-verification-otp", { email, type: "sign-in" });
    assert.equal(sent.status, 400);
    assert.equal(sent.body.code, "INVALID_EMAIL");
    const signIn = await post("/sign-in/email-otp", { email, otp: await mintSignInCode(email) });
    assert.equal(signIn.status, 400);
    assert.equal(signIn.body.code, "INVALID_EMAIL");
    assert.equal(await db.$count(tables.session, eq(tables.session.userId, user.id)), 0);
  });
});

describe("batch member invitations", () => {
  it("creates batch invitations in one request, enforces admin/count/email rules, preserves locale, and respects the 24h email cap", async (t) => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.RESEND_EMAIL_DOMAIN = "example.test";
    const sentBodies: Array<Record<string, unknown>> = [];
    const deliveries = t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      if (typeof init?.body === "string") sentBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response("{}");
    });
    const identifiers: string[] = [];
    t.after(async () => {
      delete process.env.RESEND_API_KEY;
      delete process.env.RESEND_EMAIL_DOMAIN;
      resetAuthForTests();
      await db.delete(tables.verification).where(inArray(tables.verification.identifier, identifiers));
    });
    resetAuthForTests();

    const admin = await signUp("batch-admin");
    const member = await signUp("batch-member");
    const outsider = await signUp("batch-outsider");
    const auth = await getAuth();
    const organizationId = await createOrg(admin.headers);
    identifiers.push(`openwaka-invite-email:${organizationId}`);
    await auth.api.addMember({ body: { organizationId, userId: member.userId, role: "member" } });
    // Sign-up sends welcome emails; count only invitation deliveries from here on.
    deliveries.mock.resetCalls();
    sentBodies.length = 0;

    const postBatch = (body: unknown, headers: Headers = admin.headers) => {
      const reqHeaders = new Headers(headers);
      reqHeaders.set("content-type", "application/json");
      const req = new Request(`${process.env.BETTER_AUTH_URL}/api/orgs/${organizationId}/invitations/batch`, {
        method: "POST",
        headers: reqHeaders,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return call(() => batchInviteRoute(req, { params: Promise.resolve({ orgId: organizationId }) }));
    };

    assert.equal((await postBatch({ emails: ["a@example.com"], role: "member" }, new Headers())).status, 401);
    assert.equal((await postBatch({ emails: ["a@example.com"], role: "member" }, outsider.headers)).status, 404);
    assert.equal((await postBatch({ emails: ["a@example.com"], role: "member" }, member.headers)).status, 403);

    assert.equal((await postBatch("{not-json")).status, 400);
    assert.equal((await postBatch({ emails: [], role: "member" })).status, 400);
    assert.equal((await postBatch({ emails: ["a@example.com"], role: "owner" })).status, 400);
    assert.equal((await postBatch({ emails: ["bad-email"], role: "member" })).body.error, "INVALID_EMAIL");
    assert.equal((await postBatch({ emails: [`${randomUUID()}@slack.invalid`], role: "member" })).body.error, "INVALID_EMAIL");

    const twentyOne = Array.from({ length: 21 }, (_, idx) => `over-${idx}-${randomUUID()}@example.com`);
    const tooMany = await postBatch({ emails: twentyOne, role: "member" });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.body.error, "invite_batch_limit");
    assert.equal(tooMany.body.max, 20);
    assert.equal(deliveries.mock.callCount(), 0);

    // Mixed batch with zh cookie: duplicate collapses, existing member fails per row, new emails succeed in Chinese.
    const firstNew = `batch-a-${randomUUID()}@example.com`;
    const secondNew = `batch-b-${randomUUID()}@example.com`;
    const zhHeaders = new Headers(admin.headers);
    zhHeaders.set("cookie", `${zhHeaders.get("cookie")}; waka_locale=zh`);
    const mixed = await postBatch(
      { emails: [firstNew.toUpperCase(), member.email, firstNew, secondNew], role: "member" },
      zhHeaders,
    );
    assert.equal(mixed.status, 200);
    const mixedResults = mixed.body.results as Array<{ email: string; id: string | null; error: { code?: string; status?: number } | null }>;
    assert.equal(mixedResults.length, 3);
    assert.equal(mixedResults[0].email, firstNew);
    assert.ok(mixedResults[0].id);
    assert.equal(mixedResults[0].error, null);
    assert.equal(mixedResults[1].email, member.email);
    assert.equal(mixedResults[1].id, null);
    assert.equal(mixedResults[1].error?.code, "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION");
    assert.equal(mixedResults[2].email, secondNew);
    assert.ok(mixedResults[2].id);
    assert.equal(mixedResults[2].error, null);
    assert.equal(deliveries.mock.callCount(), 2);
    assert.match(String(sentBodies[0]?.subject ?? ""), /邀请你加入/);

    // Fill the team's 24-hour quota to 49/50 so a 3-email batch sends 1 and rejects the rest with invite_daily_limit.
    const identifier = `openwaka-invite-email:${organizationId}`;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1_000);
    await db.insert(tables.verification).values(
      Array.from({ length: 47 }, () => ({ id: randomUUID(), identifier, value: "", expiresAt })),
    );
    const capEmails = Array.from({ length: 3 }, (_, idx) => `cap-${idx}-${randomUUID()}@example.com`);
    const capped = await postBatch({ emails: capEmails, role: "admin" });
    assert.equal(capped.status, 200);
    const cappedResults = capped.body.results as Array<{ email: string; id: string | null; error: { code?: string; status?: number } | null }>;
    assert.equal(cappedResults.length, 3);
    assert.ok(cappedResults[0].id);
    assert.equal(cappedResults[0].error, null);
    assert.equal(cappedResults[1].id, null);
    assert.equal(cappedResults[1].error?.code, "invite_daily_limit");
    assert.equal(cappedResults[2].id, null);
    assert.equal(cappedResults[2].error?.code, "invite_daily_limit");
    assert.equal(deliveries.mock.callCount(), 3);
  });
});
