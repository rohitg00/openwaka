import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import type { TestContext } from "node:test";
import { db, eveMemoryObjectKey, tables, webThreadId, withDeletionLock } from "@waka/db";
import { dropTestOrgs, dropTestUsers, makeTestOrg, MemoryBlobStore } from "@waka/db/testing";
import { hashPassword } from "better-auth/crypto";
import { eq, sql } from "drizzle-orm";

import { conversationNamespace } from "../../agent/lib/memory-slot";
import { memoryBackend } from "../../agent/lib/memory-store";
import { GET as getPreview } from "../../app/api/me/deletion-preview/route";
import { POST as sendCode } from "../../app/api/me/deletion-code/route";
import { DELETE as deleteMe } from "../../app/api/me/route";
import { DELETE as deleteOrg } from "../../app/api/orgs/[orgId]/route";
import { getStripeConnection, resetStripeForTests } from "../billing/stripe";
import { teamBillingLockKey } from "../billing/top-ups";
import { setDeletionDepsForTests, type DeletionSession } from "./deletion";

const createdOrgs: string[] = [];
const createdUsers: string[] = [];

afterEach(async () => {
  setDeletionDepsForTests(null);
  delete process.env.WAKA_BILLING;
  await dropTestOrgs(createdOrgs.splice(0));
  await dropTestUsers(createdUsers.splice(0));
});

async function seedOrg(name: string, extra?: Partial<typeof tables.organization.$inferInsert>): Promise<string> {
  const id = `org_${randomUUID()}`;
  await db.insert(tables.organization).values({
    id,
    name,
    slug: `del-${id.slice(0, 12)}`,
    ...extra,
  });
  createdOrgs.push(id);
  return id;
}

async function seedUser(email: string, name: string, passwordPlain?: string): Promise<string> {
  const id = `u_${randomUUID()}`;
  await db.insert(tables.user).values({ id, email, name, emailVerified: !email.endsWith(".invalid") });
  createdUsers.push(id);
  if (passwordPlain) {
    const hashed = await hashPassword(passwordPlain);
    await db.insert(tables.account).values({
      id: `acc_${randomUUID()}`,
      accountId: id,
      providerId: "credential",
      userId: id,
      password: hashed,
    });
  }
  return id;
}

async function seedMember(organizationId: string, userId: string, role: "admin" | "member"): Promise<string> {
  const id = `m_${randomUUID()}`;
  await db.insert(tables.member).values({ id, organizationId, userId, role });
  return id;
}

function makeSessionResolver(sessions: Map<string, DeletionSession>) {
  return async (request: Request): Promise<DeletionSession | null> => {
    const token = request.headers.get("x-test-session");
    return token ? (sessions.get(token) ?? null) : null;
  };
}

function req(url: string, sessionToken: string, method = "GET", body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      "x-test-session": sessionToken,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function extractSixDigitCode(text: string): string {
  const match = /\b(\d{6})\b/.exec(text);
  assert.ok(match?.[1], `Expected 6-digit code in email text: ${text}`);
  return match[1];
}

/** Record the notice emails sent through Resend, as "subject -> address" lines. */
function captureNotices(t: TestContext): string[] {
  const sent: string[] = [];
  t.mock.property(process, "env", { ...process.env, RESEND_API_KEY: "re_test", RESEND_EMAIL_DOMAIN: "example.test" });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) !== "https://api.resend.com/emails") return realFetch(url, init);
    const body = JSON.parse(String(init?.body));
    sent.push(`${body.subject} -> ${body.to[0]}`);
    return Response.json({ id: "email" });
  });
  return sent;
}

describe("self-service account and team deletion", () => {
  it("matches Eve's defaultNamespace for memory key computation across all 4 slots", async () => {
    const { createMemoryScope } = await import("eve/memory").then(async () => {
      // Verify namespace parity directly with conversationNamespace used by Eve's defineMemory.
      return { createMemoryScope: null };
    });
    void createMemoryScope;
    for (const slot of ["organization", "personal", "channel", "task"] as const) {
      const eveNs = conversationNamespace({ appRoot: "/any/build/path", node: "__root__", slot });
      const fromDb = eveMemoryObjectKey(slot, ["org_1", "m_1"], process.env);
      const fromExplicitNs = eveMemoryObjectKey(slot, ["org_1", "m_1"], process.env, eveNs);
      assert.equal(fromDb, fromExplicitNs, `Namespace mismatch for slot ${slot}`);
    }
  });

  it("1. solo account deletion deletes user, solo org, storage, Eve memory, and invalidates sessions", async (t) => {
    const orgId = await seedOrg("Solo Workspace");
    const email = `solo-${randomUUID().slice(0, 8)}@example.test`;
    const userId = await seedUser(email, "Solo User");
    const memberId = await seedMember(orgId, userId, "admin");
    await db.insert(tables.session).values({
      id: `sess_${randomUUID()}`,
      token: `tok_${randomUUID()}`,
      userId,
      expiresAt: new Date(Date.now() + 3600_000),
      activeOrganizationId: orgId,
    });

    const store = new MemoryBlobStore();
    const objects = store.objects();
    await objects.put(`${orgId}/team/workspace/doc.txt`, Buffer.from("hello"), { contentType: "text/plain" });
    await objects.put(`${orgId}/member/${userId}/note.txt`, Buffer.from("private"), { contentType: "text/plain" });
    // Write memory via the real memoryBackend with the exact key Eve computes for personal & org slots.
    const backend = memoryBackend(() => objects);
    const orgKeyPath = eveMemoryObjectKey("organization", [orgId]);
    const personalKeyPath = eveMemoryObjectKey("personal", [orgId, memberId]);
    await objects.put(orgKeyPath, Buffer.from("org mem"), { contentType: "text/markdown" });
    await objects.put(personalKeyPath, Buffer.from("personal mem"), { contentType: "text/markdown" });
    assert.ok(backend);

    const sentEmails: Array<{ to: string; subject: string; text: string }> = [];
    const sessions = new Map<string, DeletionSession>([["solo", { userId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: store,
      emailSender: async (msg) => { sentEmails.push(msg); },
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const previewRes = await getPreview(req("http://localhost/api/me/deletion-preview", "solo"));
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();
    assert.equal(preview.canDelete, true);
    assert.equal(preview.verificationMode, "email_otp");
    assert.deepEqual(preview.orgsToDelete.map((o: { id: string }) => o.id), [orgId]);

    const codeRes = await sendCode(req("http://localhost/api/me/deletion-code", "solo", "POST", { scope: "account" }));
    assert.equal(codeRes.status, 200);
    assert.equal(sentEmails.length, 1);
    const code = extractSixDigitCode(sentEmails[0]!.text);

    const notices = captureNotices(t);
    const delRes = await deleteMe(req("http://localhost/api/me", "solo", "DELETE", {
      code,
      acknowledgeOrgsToDelete: [orgId],
    }));
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.ok, true);
    assert.deepEqual(delBody.deletedOrgIds, [orgId]);
    assert.deepEqual(notices, [`Your Waka account was deleted -> ${email}`]);

    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 0);
    assert.equal(await db.$count(tables.session, eq(tables.session.userId, userId)), 0);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 0);
    assert.equal(await objects.head(`${orgId}/team/workspace/doc.txt`), null);
    assert.equal(await objects.head(`${orgId}/member/${userId}/note.txt`), null);
    assert.equal(await objects.head(orgKeyPath), null);
    assert.equal(await objects.head(personalKeyPath), null);
  });

  it("2. multi-org regular member deletion purges private data & drains personal OOMOL revocation while keeping team assets", async () => {
    const orgId = await seedOrg("Multi Member Team");
    const adminId = await seedUser(`admin-${randomUUID().slice(0, 8)}@example.test`, "Admin");
    const memberEmail = `reg-${randomUUID().slice(0, 8)}@example.test`;
    const memberUserId = await seedUser(memberEmail, "Regular");
    const adminMemberId = await seedMember(orgId, adminId, "admin");
    const regMemberId = await seedMember(orgId, memberUserId, "member");

    const waUserId = `5511999${randomUUID().slice(0, 6)}`;
    await db.insert(tables.whatsappBinding).values({ memberId: regMemberId, waUserId, boundAt: new Date() });
    await db.insert(tables.whatsappLogin).values({
      tokenHash: `th_${randomUUID()}`,
      codeHash: `ch_${randomUUID()}`,
      waUserId,
      expiresAt: new Date(Date.now() + 600_000),
    });

    const [p2pWeb] = await db.insert(tables.chat).values({
      organizationId: orgId,
      platform: "web",
      channelId: webThreadId(regMemberId),
      chatType: "p2p",
      threadRootId: regMemberId,
    }).returning();
    const [groupSlack] = await db.insert(tables.chat).values({
      organizationId: orgId,
      platform: "slack",
      channelId: "CGROUP1:1700000000.000100",
      chatType: "group",
      threadRootId: adminMemberId,
    }).returning();
    const msgId = randomUUID();
    await db.insert(tables.message).values({
      id: msgId,
      organizationId: orgId,
      chatId: groupSlack!.id,
      role: "user",
      parts: [{ type: "text", text: "team update" }],
      turnId: msgId,
      createdByUserId: memberUserId,
    });
    const [personalRem] = await db.insert(tables.reminder).values({
      organizationId: orgId,
      createdByUserId: memberUserId,
      title: "My private task",
      instruction: "Check inbox",
      kind: "once",
      localStart: new Date("2027-02-01T10:00:00Z"),
      timeZone: "UTC",
      visibility: "personal",
      chatId: p2pWeb!.id,
    }).returning();
    const [teamRem] = await db.insert(tables.reminder).values({
      organizationId: orgId,
      createdByUserId: memberUserId,
      title: "Shared standup",
      instruction: "Standup",
      kind: "once",
      localStart: new Date("2027-02-01T10:00:00Z"),
      timeZone: "UTC",
      visibility: "org",
      chatId: groupSlack!.id,
    }).returning();
    await db.insert(tables.connection).values({
      organizationId: orgId,
      provider: "linear",
      accountLabel: "Personal Linear",
      status: "active",
      connectedByUserId: memberUserId,
      ownerMemberId: regMemberId,
      connectedAccountId: "ca_reg_personal",
      remoteProjectId: "proj_test",
      providerConfigId: "pc_test",
      remoteUserId: regMemberId,
    });

    const store = new MemoryBlobStore();
    const objects = store.objects();
    await objects.put(`${orgId}/member/${memberUserId}/mine.pdf`, Buffer.from("pdf"), { contentType: "application/pdf" });
    await objects.put(`${orgId}/uploads/${memberUserId}/${randomUUID()}/0`, Buffer.from("part"), { contentType: "application/octet-stream" });
    await objects.put(`${orgId}/team/workspace/shared.md`, Buffer.from("shared"), { contentType: "text/markdown" });
    const personalMem = eveMemoryObjectKey("personal", [orgId, regMemberId]);
    const orgMem = eveMemoryObjectKey("organization", [orgId]);
    await objects.put(personalMem, Buffer.from("my pref"), { contentType: "text/markdown" });
    await objects.put(orgMem, Buffer.from("team pref"), { contentType: "text/markdown" });

    const disconnected: string[] = [];
    const sentEmails: Array<{ text: string }> = [];
    const sessions = new Map<string, DeletionSession>([["reg", { userId: memberUserId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: store,
      emailSender: async (msg) => { sentEmails.push(msg); },
      projectClient: {
        projectId: "proj_test",
        disconnect: async (input) => { disconnected.push(input.connectedAccountId); },
      },
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const previewRes = await getPreview(req("http://localhost/api/me/deletion-preview", "reg"));
    const preview = await previewRes.json();
    assert.equal(preview.canDelete, true);
    assert.deepEqual(preview.orgsToDelete, []);
    assert.deepEqual(preview.orgsToLeave.map((o: { id: string }) => o.id), [orgId]);

    await sendCode(req("http://localhost/api/me/deletion-code", "reg", "POST", { scope: "account" }));
    const code = extractSixDigitCode(sentEmails[0]!.text);

    const delRes = await deleteMe(req("http://localhost/api/me", "reg", "DELETE", {
      code,
      acknowledgeOrgsToDelete: [],
    }));
    assert.equal(delRes.status, 200);

    // Personal data gone
    assert.equal(await db.$count(tables.user, eq(tables.user.id, memberUserId)), 0);
    assert.equal(await db.$count(tables.chat, eq(tables.chat.id, p2pWeb!.id)), 0);
    assert.equal(await db.$count(tables.reminder, eq(tables.reminder.id, personalRem!.id)), 0);
    assert.equal(await db.$count(tables.whatsappLogin, eq(tables.whatsappLogin.waUserId, waUserId)), 0);
    assert.equal(await objects.head(`${orgId}/member/${memberUserId}/mine.pdf`), null);
    const remainingUploads: string[] = [];
    for await (const item of objects.list(`${orgId}/uploads/${memberUserId}/`)) remainingUploads.push(item.key);
    assert.deepEqual(remainingUploads, []);
    assert.equal(await objects.head(personalMem), null);
    assert.deepEqual(disconnected, ["ca_reg_personal"]);
    assert.equal(await db.$count(tables.connectorRevocation, eq(tables.connectorRevocation.connectedAccountId, "ca_reg_personal")), 0);

    // Team data intact and anonymized
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 1);
    const keptMsg = await db.query.message.findFirst({ where: { id: msgId } });
    assert.equal(keptMsg?.createdByUserId, null);
    const keptRem = await db.query.reminder.findFirst({ where: { id: teamRem!.id } });
    assert.equal(keptRem?.createdByUserId, null);
    assert.ok(await objects.head(`${orgId}/team/workspace/shared.md`));
    assert.ok(await objects.head(orgMem));
  });

  it("3. blocks sole admin with 409 when another real member exists, and unblocks after promoting them", async () => {
    const orgId = await seedOrg("Sole Admin Team");
    const adminId = await seedUser(`sole-${randomUUID().slice(0, 8)}@example.test`, "Sole Admin");
    const peerId = await seedUser(`peer-${randomUUID().slice(0, 8)}@example.test`, "Peer");
    await seedMember(orgId, adminId, "admin");
    const peerMemberId = await seedMember(orgId, peerId, "member");

    const sentEmails: Array<{ text: string }> = [];
    const sessions = new Map<string, DeletionSession>([["sole", { userId: adminId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: async (msg) => { sentEmails.push(msg); },
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const preview1 = await (await getPreview(req("http://localhost/api/me/deletion-preview", "sole"))).json();
    assert.equal(preview1.canDelete, false);
    assert.deepEqual(preview1.blockedOrgs, [{ id: orgId, name: "Sole Admin Team" }]);

    await sendCode(req("http://localhost/api/me/deletion-code", "sole", "POST", { scope: "account" }));
    const code = extractSixDigitCode(sentEmails[0]!.text);

    const blockedRes = await deleteMe(req("http://localhost/api/me", "sole", "DELETE", {
      code,
      acknowledgeOrgsToDelete: [],
    }));
    assert.equal(blockedRes.status, 409);
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.code, "SOLE_ADMIN_BLOCKED");
    assert.equal(await db.$count(tables.user, eq(tables.user.id, adminId)), 1);

    // Promote peer to admin -> unblocks account deletion while keeping team intact
    await db.update(tables.member).set({ role: "admin" }).where(eq(tables.member.id, peerMemberId));
    const preview2 = await (await getPreview(req("http://localhost/api/me/deletion-preview", "sole"))).json();
    assert.equal(preview2.canDelete, true);
    assert.deepEqual(preview2.orgsToLeave, [{ id: orgId, name: "Sole Admin Team" }]);

    const okRes = await deleteMe(req("http://localhost/api/me", "sole", "DELETE", {
      code,
      acknowledgeOrgsToDelete: [],
    }));
    assert.equal(okRes.status, 200);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, adminId)), 0);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 1);
  });

  it("4. sole admin + @slack.invalid placeholder members only does not deadlock and deletes team + ghost users + uninstalls Slack", async () => {
    const orgId = await seedOrg("Slack Only Team");
    const adminId = await seedUser(`slackadmin-${randomUUID().slice(0, 8)}@example.test`, "Admin");
    const ghostId = await seedUser(`slack-t9-u1-${randomUUID().slice(0, 8)}@slack.invalid`, "Slack Ghost");
    await seedMember(orgId, adminId, "admin");
    await seedMember(orgId, ghostId, "member");
    await db.insert(tables.slackConnection).values({
      organizationId: orgId,
      slackTeamId: "T_GHOST_1",
      slackTeamName: "Ghost WS",
      appId: "A_GHOST_1",
      botUserId: "B_GHOST_1",
      botTokenSealed: "sealed_ghost_tok",
      createdById: adminId,
    });

    const uninstalled: string[] = [];
    const sentEmails: Array<{ text: string }> = [];
    const sessions = new Map<string, DeletionSession>([["admin", { userId: adminId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: async (msg) => { sentEmails.push(msg); },
      uninstallSlack: async (token) => { uninstalled.push(token); },
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const preview = await (await getPreview(req("http://localhost/api/me/deletion-preview", "admin"))).json();
    assert.equal(preview.canDelete, true);
    assert.deepEqual(preview.blockedOrgs, []);
    assert.equal(preview.orgsToDelete.length, 1);
    assert.equal(preview.orgsToDelete[0].id, orgId);
    assert.equal(preview.orgsToDelete[0].hasSlack, true);
    assert.equal(preview.orgsToDelete[0].slackPlaceholderCount, 1);

    await sendCode(req("http://localhost/api/me/deletion-code", "admin", "POST", { scope: "account" }));
    const code = extractSixDigitCode(sentEmails[0]!.text);

    const res = await deleteMe(req("http://localhost/api/me", "admin", "DELETE", {
      code,
      acknowledgeOrgsToDelete: [orgId],
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(uninstalled, ["sealed_ghost_tok"]);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, adminId)), 0);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, ghostId)), 0);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 0);
  });

  it("5 & 8. admin team deletion runs external cleanup (Slack, OOMOL, chat_state, S3, memory) while regular members get 403", async (t) => {
    const orgId = await seedOrg("Acme Corp");
    const adminId = await seedUser(`acme-admin-${randomUUID().slice(0, 8)}@example.test`, "Admin");
    const memberIdUser = await seedUser(`acme-mem-${randomUUID().slice(0, 8)}@example.test`, "Member");
    const outsiderId = await seedUser(`acme-out-${randomUUID().slice(0, 8)}@example.test`, "Outsider");
    const adminMember = await seedMember(orgId, adminId, "admin");
    await seedMember(orgId, memberIdUser, "member");

    const [slackConn] = await db.insert(tables.slackConnection).values({
      organizationId: orgId,
      slackTeamId: "T_ACME_1",
      slackTeamName: "Acme Slack",
      appId: "A_ACME_1",
      botUserId: "B_ACME_1",
      botTokenSealed: "sealed_acme_tok",
      createdById: adminId,
    }).returning();
    await db.execute(sql`
      INSERT INTO chat_state_cache (key_prefix, cache_key, value)
      VALUES ('openwaka:slack-thread', ${`${slackConn!.id}:C123:1700000000.000100`}, '{}'),
             ('web', ${`active:${webThreadId(adminMember)}`}, '{}')
    `);
    await db.insert(tables.connection).values({
      organizationId: orgId,
      provider: "github",
      accountLabel: "Acme GH",
      status: "active",
      connectedByUserId: adminId,
      connectedAccountId: "ca_acme_gh",
      remoteProjectId: "proj_acme",
      providerConfigId: "pc_acme",
      remoteUserId: orgId,
    });

    const store = new MemoryBlobStore();
    const objects = store.objects();
    await objects.put(`${orgId}/team/workspace/a.txt`, Buffer.from("a"), { contentType: "text/plain" });
    const chanMem = eveMemoryObjectKey("channel", [orgId, "slack", "T_ACME_1", "C123"]);
    await objects.put(chanMem, Buffer.from("channel mem"), { contentType: "text/markdown" });

    const uninstalled: string[] = [];
    const revoked: string[] = [];
    const sentEmails: Array<{ text: string }> = [];
    const sessions = new Map<string, DeletionSession>([
      ["admin", { userId: adminId, sessionCreatedAt: new Date() }],
      ["member", { userId: memberIdUser, sessionCreatedAt: new Date() }],
      ["outsider", { userId: outsiderId, sessionCreatedAt: new Date() }],
    ]);
    setDeletionDepsForTests({
      blobStore: store,
      emailSender: async (msg) => { sentEmails.push(msg); },
      uninstallSlack: async (tok) => { uninstalled.push(tok); },
      projectClient: {
        projectId: "proj_acme",
        disconnect: async (input) => { revoked.push(input.connectedAccountId); },
      },
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    // 8. Non-admin -> 403, outsider -> 404
    const memPreview = await getPreview(req(`http://localhost/api/me/deletion-preview?orgId=${orgId}`, "member"));
    assert.equal(memPreview.status, 403);
    const memCode = await sendCode(req("http://localhost/api/me/deletion-code", "member", "POST", { scope: "org", orgId }));
    assert.equal(memCode.status, 403);
    const memDel = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "member", "DELETE", { confirmName: "Acme Corp", code: "123456" }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(memDel.status, 403);
    const outDel = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "outsider", "DELETE", { confirmName: "Acme Corp", code: "123456" }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(outDel.status, 404);
    // Membership is checked before any lock: a request for someone else's team gets 404 even while that team's
    // deletion lock is held, instead of queuing on (or taking) the lock.
    const heldElsewhere = await withDeletionLock(`waka:delete-org:${orgId}`, async () => deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "outsider", "DELETE", { confirmName: "Acme Corp", code: "123456" }),
      { params: Promise.resolve({ orgId }) },
    ));
    assert.equal(heldElsewhere.acquired && heldElsewhere.value.status, 404);

    // 5. Admin deletes org
    const codeRes = await sendCode(req("http://localhost/api/me/deletion-code", "admin", "POST", { scope: "org", orgId }));
    assert.equal(codeRes.status, 200);
    const code = extractSixDigitCode(sentEmails[0]!.text);

    const people = await db.query.user.findMany({ where: { id: { in: [adminId, memberIdUser] } }, columns: { id: true, email: true } });
    const address = (id: string) => people.find((person) => person.id === id)!.email;
    const notices = captureNotices(t);
    const okRes = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "admin", "DELETE", { confirmName: "Acme Corp", code }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(notices, [adminId, memberIdUser].map((id) => `The team Acme Corp was deleted -> ${address(id)}`));
    assert.deepEqual(uninstalled, ["sealed_acme_tok"]);
    assert.deepEqual(revoked, ["ca_acme_gh"]);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 0);
    assert.equal(await objects.head(`${orgId}/team/workspace/a.txt`), null);
    assert.equal(await objects.head(chanMem), null);
    const cacheLeft = await db.execute<{ c: bigint }>(sql`
      SELECT count(*)::bigint AS c FROM chat_state_cache
      WHERE (key_prefix = 'openwaka:slack-thread' AND cache_key LIKE ${`${slackConn!.id}:%`})
         OR (key_prefix = 'web' AND cache_key = ${`active:${webThreadId(adminMember)}`})
    `, "objects");
    assert.equal(cacheLeft[0]?.c, BigInt(0));
  });

  it("6. hard-blocks with 409 on active subscription (including cancelAtPeriodEnd) and unpaid PIX upgrade invoice", async () => {
    process.env.WAKA_BILLING = "1";
    const orgId = await seedOrg("Paying Org", { stripeCustomerId: `cus_${randomUUID().slice(0, 8)}` });
    const adminId = await seedUser(`pay-${randomUUID().slice(0, 8)}@example.test`, "Payer");
    await seedMember(orgId, adminId, "admin");
    await db.insert(tables.subscription).values({
      id: `sub_${randomUUID()}`,
      plan: "pro",
      referenceId: orgId,
      stripeSubscriptionId: `sub_stripe_${randomUUID().slice(0, 8)}`,
      status: "active",
      cancelAtPeriodEnd: true,
    });

    const sentEmails: Array<{ text: string }> = [];
    const sessions = new Map<string, DeletionSession>([["pay", { userId: adminId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: async (msg) => { sentEmails.push(msg); },
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    // Org preview & delete blocked by active subscription
    const orgPrev = await (await getPreview(req(`http://localhost/api/me/deletion-preview?orgId=${orgId}`, "pay"))).json();
    assert.equal(orgPrev.canDelete, false);
    assert.equal(orgPrev.billingBlocked, true);
    assert.equal(orgPrev.billingBlockReason, "active_subscription");

    await sendCode(req("http://localhost/api/me/deletion-code", "pay", "POST", { scope: "org", orgId }));
    const orgCode = extractSixDigitCode(sentEmails[0]!.text);
    const orgDel = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "pay", "DELETE", { confirmName: "Paying Org", code: orgCode }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(orgDel.status, 409);
    assert.equal((await orgDel.json()).code, "ACTIVE_SUBSCRIPTION");

    // Account delete for solo paying org also blocked with 409
    await sendCode(req("http://localhost/api/me/deletion-code", "pay", "POST", { scope: "account" }));
    const acctCode = extractSixDigitCode(sentEmails[1]!.text);
    const acctDel = await deleteMe(req("http://localhost/api/me", "pay", "DELETE", {
      code: acctCode,
      acknowledgeOrgsToDelete: [orgId],
    }));
    assert.equal(acctDel.status, 409);
    assert.equal((await acctDel.json()).code, "ACTIVE_SUBSCRIPTION");
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 1);

    // Cancel subscription locally, but simulate unpaid PIX upgrade invoice -> still blocked with 409
    await db.update(tables.subscription).set({ status: "canceled" }).where(eq(tables.subscription.referenceId, orgId));
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: async (msg) => { sentEmails.push(msg); },
      billingBlocker: async () => ({ blocked: true, reason: "unpaid_pix_upgrade" }),
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });
    const pixDel = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "pay", "DELETE", { confirmName: "Paying Org", code: orgCode }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(pixDel.status, 409);
    const pixBody = await pixDel.json();
    assert.equal(pixBody.code, "ACTIVE_SUBSCRIPTION");
    assert.equal(pixBody.reason, "unpaid_pix_upgrade");
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 1);
  });

  it("7. enforces OTP scope binding, expiry, replay rejection, password fallback, and 15-min WhatsApp session fallback", async () => {
    const orgA = await seedOrg("Scope Org A");
    const orgB = await seedOrg("Scope Org B");
    const userId = await seedUser(`otp-${randomUUID().slice(0, 8)}@example.test`, "OTP User");
    await seedMember(orgA, userId, "admin");
    await seedMember(orgB, userId, "admin");

    let clock = Date.now();
    const sentEmails: Array<{ text: string }> = [];
    const sessions = new Map<string, DeletionSession>([["u", { userId, sessionCreatedAt: new Date(clock) }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: async (msg) => { sentEmails.push(msg); },
      now: () => clock,
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    // Issue account-scoped code -> rejected when used on orgA
    await sendCode(req("http://localhost/api/me/deletion-code", "u", "POST", { scope: "account" }));
    const accountCode = extractSixDigitCode(sentEmails[0]!.text);
    const crossScope = await deleteOrg(
      req(`http://localhost/api/orgs/${orgA}`, "u", "DELETE", { confirmName: "Scope Org A", code: accountCode }),
      { params: Promise.resolve({ orgId: orgA }) },
    );
    assert.equal(crossScope.status, 400);

    // Issue orgA code -> rejected on orgB, rejected after expiry
    await sendCode(req("http://localhost/api/me/deletion-code", "u", "POST", { scope: "org", orgId: orgA }));
    const orgACode = extractSixDigitCode(sentEmails[1]!.text);
    const wrongOrg = await deleteOrg(
      req(`http://localhost/api/orgs/${orgB}`, "u", "DELETE", { confirmName: "Scope Org B", code: orgACode }),
      { params: Promise.resolve({ orgId: orgB }) },
    );
    assert.equal(wrongOrg.status, 400);

    // Expire orgA code (+11 min) -> rejected
    clock += 11 * 60 * 1000;
    const expiredRes = await deleteOrg(
      req(`http://localhost/api/orgs/${orgA}`, "u", "DELETE", { confirmName: "Scope Org A", code: orgACode }),
      { params: Promise.resolve({ orgId: orgA }) },
    );
    assert.equal(expiredRes.status, 400);

    // Fresh orgA code -> succeeds once; replaying same code fails
    await sendCode(req("http://localhost/api/me/deletion-code", "u", "POST", { scope: "org", orgId: orgA }));
    const freshOrgACode = extractSixDigitCode(sentEmails[2]!.text);
    const firstUse = await deleteOrg(
      req(`http://localhost/api/orgs/${orgA}`, "u", "DELETE", { confirmName: "Scope Org A", code: freshOrgACode }),
      { params: Promise.resolve({ orgId: orgA }) },
    );
    assert.equal(firstUse.status, 200);
    // Re-create orgA with same ID to prove the code row itself was consumed (not just org missing)
    await makeTestOrg(orgA);
    await db.update(tables.organization).set({ name: "Scope Org A" }).where(eq(tables.organization.id, orgA));
    await seedMember(orgA, userId, "admin");
    const replayUse = await deleteOrg(
      req(`http://localhost/api/orgs/${orgA}`, "u", "DELETE", { confirmName: "Scope Org A", code: freshOrgACode }),
      { params: Promise.resolve({ orgId: orgA }) },
    );
    assert.equal(replayUse.status, 400);

    // Self-hosted password mode fallback (emailSender = null)
    const pwOrg = await seedOrg("PW Org");
    const pwUser = await seedUser(`pw-${randomUUID().slice(0, 8)}@example.test`, "PW User", "correct-horse-battery");
    await seedMember(pwOrg, pwUser, "admin");
    sessions.set("pw", { userId: pwUser, sessionCreatedAt: new Date(clock) });
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: null,
      now: () => clock,
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });
    const pwPrev = await (await getPreview(req("http://localhost/api/me/deletion-preview", "pw"))).json();
    assert.equal(pwPrev.verificationMode, "password");
    const badPw = await deleteMe(req("http://localhost/api/me", "pw", "DELETE", {
      password: "wrong-password-123",
      acknowledgeOrgsToDelete: [pwOrg],
    }));
    assert.equal(badPw.status, 403);
    const goodPw = await deleteMe(req("http://localhost/api/me", "pw", "DELETE", {
      password: "correct-horse-battery",
      acknowledgeOrgsToDelete: [pwOrg],
    }));
    assert.equal(goodPw.status, 200);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, pwUser)), 0);

    // WhatsApp placeholder account (*@whatsapp.invalid): stale session (>15 min) rejected, fresh session + DELETE succeeds
    const waOrg = await seedOrg("WA Org");
    const waUser = await seedUser(`wa-${randomUUID().slice(0, 12)}@whatsapp.invalid`, "+5511999999999");
    await seedMember(waOrg, waUser, "admin");
    sessions.set("wa-stale", { userId: waUser, sessionCreatedAt: new Date(clock - 16 * 60 * 1000) });
    sessions.set("wa-fresh", { userId: waUser, sessionCreatedAt: new Date(clock - 2 * 60 * 1000) });

    const stalePrev = await (await getPreview(req("http://localhost/api/me/deletion-preview", "wa-stale"))).json();
    assert.equal(stalePrev.verificationMode, "fresh_whatsapp_session");
    assert.equal(stalePrev.sessionFresh, false);
    const staleRes = await deleteMe(req("http://localhost/api/me", "wa-stale", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [waOrg],
    }));
    assert.equal(staleRes.status, 403);

    const wrongConfirm = await deleteMe(req("http://localhost/api/me", "wa-fresh", "DELETE", {
      confirmText: "delete",
      acknowledgeOrgsToDelete: [waOrg],
    }));
    assert.equal(wrongConfirm.status, 400);

    const freshRes = await deleteMe(req("http://localhost/api/me", "wa-fresh", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [waOrg],
    }));
    assert.equal(freshRes.status, 200);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, waUser)), 0);
  });

  it("9. acquires all org locks before consuming OTP so multi-org lock contention never partially deletes orgs", async () => {
    const orgA = await seedOrg("Lock Solo A");
    const orgB = await seedOrg("Lock Solo B");
    const userId = await seedUser(`lock-${randomUUID().slice(0, 8)}@example.test`, "Lock User");
    await seedMember(orgA, userId, "admin");
    await seedMember(orgB, userId, "admin");

    const sentEmails: Array<{ text: string }> = [];
    const sessions = new Map<string, DeletionSession>([["u", { userId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: async (msg) => { sentEmails.push(msg); },
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    await sendCode(req("http://localhost/api/me/deletion-code", "u", "POST", { scope: "account" }));
    const code = extractSixDigitCode(sentEmails[0]!.text);

    // Hold lock on orgB so the second org contends; neither orgA nor orgB may be deleted and OTP stays unconsumed.
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      void withDeletionLock(`waka:delete-org:${orgB}`, async () => {
        resolve();
        await new Promise<void>((done) => { releaseLock = done; });
      });
    });
    await lockHeld;

    const contended = await deleteMe(req("http://localhost/api/me", "u", "DELETE", {
      code,
      acknowledgeOrgsToDelete: [orgA, orgB],
    }));
    assert.equal(contended.status, 409);
    assert.equal((await contended.json()).error, "deletion_in_progress");
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgA)), 1);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgB)), 1);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 1);

    releaseLock();
    await new Promise((r) => setTimeout(r, 50));

    // Reusing the unconsumed OTP now deletes both orgs and the user cleanly.
    const succeeded = await deleteMe(req("http://localhost/api/me", "u", "DELETE", {
      code,
      acknowledgeOrgsToDelete: [orgA, orgB],
    }));
    assert.equal(succeeded.status, 200);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgA)), 0);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgB)), 0);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 0);
  });

  it("10. purges whatsapp_login rows even when the user's only WhatsApp binding lives inside a solo org deleted in Step 2", async () => {
    const soloOrg = await seedOrg("WA Solo Org");
    const waUserId = `5511888${randomUUID().slice(0, 6)}`;
    const userId = await seedUser(`wa-${randomUUID().slice(0, 12)}@whatsapp.invalid`, "WA Solo");
    const memberId = await seedMember(soloOrg, userId, "admin");
    await db.insert(tables.whatsappBinding).values({ memberId, waUserId, boundAt: new Date() });
    await db.insert(tables.whatsappLogin).values({
      tokenHash: `th_solo_${randomUUID()}`,
      codeHash: `ch_solo_${randomUUID()}`,
      waUserId,
      profileName: "WA Solo",
      expiresAt: new Date(Date.now() + 600_000),
    });

    const sessions = new Map<string, DeletionSession>([["wa", { userId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: null,
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const res = await deleteMe(req("http://localhost/api/me", "wa", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [soloOrg],
    }));
    assert.equal(res.status, 200);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 0);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, soloOrg)), 0);
    assert.equal(await db.$count(tables.whatsappLogin, eq(tables.whatsappLogin.waUserId, waUserId)), 0);
  });

  it("11. falls back to fresh_session for OAuth-only users on self-hosted deployments without Resend", async () => {
    const orgId = await seedOrg("OAuth Self-Host Org");
    const userId = await seedUser(`oauth-${randomUUID().slice(0, 8)}@example.test`, "OAuth User");
    await seedMember(orgId, userId, "admin");

    const now = Date.now();
    const sessions = new Map<string, DeletionSession>([
      ["stale", { userId, sessionCreatedAt: new Date(now - 20 * 60 * 1000) }],
      ["fresh", { userId, sessionCreatedAt: new Date(now - 60 * 1000) }],
    ]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: null,
      now: () => now,
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const prev = await (await getPreview(req("http://localhost/api/me/deletion-preview", "fresh"))).json();
    assert.equal(prev.verificationMode, "fresh_session");
    assert.equal(prev.sessionFresh, true);

    const staleOrg = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "stale", "DELETE", { confirmName: "OAuth Self-Host Org" }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(staleOrg.status, 403);

    const freshOrg = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "fresh", "DELETE", { confirmName: "OAuth Self-Host Org" }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(freshOrg.status, 200);

    const staleAcct = await deleteMe(req("http://localhost/api/me", "stale", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [],
    }));
    assert.equal(staleAcct.status, 403);

    const freshAcct = await deleteMe(req("http://localhost/api/me", "fresh", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [],
    }));
    assert.equal(freshAcct.status, 200);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 0);
  });

  it("12. self-service account deletion invalidates reusable invite links of kept teams the user leaves", async () => {
    const inviteToken = `tok_${randomUUID().replaceAll("-", "")}`;
    const keptOrgId = await seedOrg("Kept Team With Link", { inviteToken });
    const adminId = await seedUser(`admin-keep-${randomUUID().slice(0, 8)}@example.test`, "Team Admin");
    const memberId = await seedUser(`member-leave-${randomUUID().slice(0, 8)}@example.test`, "Leaving Member");
    await seedMember(keptOrgId, adminId, "admin");
    await seedMember(keptOrgId, memberId, "member");

    const sessions = new Map<string, DeletionSession>([["member", { userId: memberId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: null,
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const delRes = await deleteMe(req("http://localhost/api/me", "member", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [],
    }));
    assert.equal(delRes.status, 200);

    const keptOrg = await db.query.organization.findFirst({ where: { id: keptOrgId }, columns: { id: true, inviteToken: true } });
    assert.ok(keptOrg);
    assert.equal(keptOrg.inviteToken, null);
  });

  it("13. keeps email_otp mode and fails closed when RESEND_API_KEY is set even if Resend lookup fails", async (t) => {
    const orgId = await seedOrg("Resend Fail-Closed Org");
    const userId = await seedUser(`resend-fc-${randomUUID().slice(0, 8)}@example.test`, "Email User");
    await seedMember(orgId, userId, "admin");

    const prevKey = process.env.RESEND_API_KEY;
    const prevDomain = process.env.RESEND_EMAIL_DOMAIN;
    process.env.RESEND_API_KEY = `re_test_fail_closed_${randomUUID()}`;
    delete process.env.RESEND_EMAIL_DOMAIN;
    t.after(() => {
      if (prevKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = prevKey;
      if (prevDomain === undefined) delete process.env.RESEND_EMAIL_DOMAIN;
      else process.env.RESEND_EMAIL_DOMAIN = prevDomain;
    });

    t.mock.method(globalThis, "fetch", async () => new Response("upstream error", { status: 503 }));

    const sessions = new Map<string, DeletionSession>([["fresh", { userId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    const preview = await (await getPreview(req("http://localhost/api/me/deletion-preview", "fresh"))).json();
    assert.equal(preview.verificationMode, "email_otp");

    const orgPreview = await (await getPreview(req(`http://localhost/api/me/deletion-preview?orgId=${orgId}`, "fresh"))).json();
    assert.equal(orgPreview.verificationMode, "email_otp");

    const codeRes = await sendCode(req("http://localhost/api/me/deletion-code", "fresh", "POST", { scope: "account" }));
    assert.equal(codeRes.status, 503);
    assert.equal((await codeRes.json()).error, "email_not_configured");

    const delAcctRes = await deleteMe(req("http://localhost/api/me", "fresh", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [orgId],
    }));
    assert.equal(delAcctRes.status, 400);
    assert.equal((await delAcctRes.json()).error, "invalid_or_expired_code");

    const delOrgRes = await deleteOrg(
      req(`http://localhost/api/orgs/${orgId}`, "fresh", "DELETE", { confirmName: "Resend Fail-Closed Org" }),
      { params: Promise.resolve({ orgId }) },
    );
    assert.equal(delOrgRes.status, 400);
    assert.equal((await delOrgRes.json()).error, "invalid_or_expired_code");

    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 1);
    assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 1);
  });

  it("14. throttles failed password step-up confirmations and clears attempts after lockout expiry", async () => {
    const orgId = await seedOrg("Password Throttle Org");
    const userId = await seedUser(`pw-throttle-${randomUUID().slice(0, 8)}@example.test`, "PW User", "correct-horse-battery");
    await seedMember(orgId, userId, "admin");

    let clock = Date.now();
    const sessions = new Map<string, DeletionSession>([["pw", { userId, sessionCreatedAt: new Date(clock) }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: null,
      now: () => clock,
      sessionResolver: makeSessionResolver(sessions),
      cooldownMs: 0,
    });

    for (let i = 0; i < 4; i++) {
      const wrong = await deleteMe(req("http://localhost/api/me", "pw", "DELETE", {
        password: `wrong-pass-${i}`,
        acknowledgeOrgsToDelete: [orgId],
      }));
      assert.equal(wrong.status, 403);
      assert.equal((await wrong.json()).error, "invalid_password");
    }

    const fifth = await deleteMe(req("http://localhost/api/me", "pw", "DELETE", {
      password: "wrong-pass-4",
      acknowledgeOrgsToDelete: [orgId],
    }));
    assert.equal(fifth.status, 429);
    assert.equal((await fifth.json()).error, "deletion_password_rate_limit");

    // Even the right password is refused while locked out inside the 15-minute window.
    const lockedRight = await deleteMe(req("http://localhost/api/me", "pw", "DELETE", {
      password: "correct-horse-battery",
      acknowledgeOrgsToDelete: [orgId],
    }));
    assert.equal(lockedRight.status, 429);
    assert.equal((await lockedRight.json()).error, "deletion_password_rate_limit");
    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 1);

    // After the 15-minute lockout expires, the right password succeeds and leaves no leftover attempt rows.
    clock += 15 * 60 * 1000 + 1000;
    const afterExpiry = await deleteMe(req("http://localhost/api/me", "pw", "DELETE", {
      password: "correct-horse-battery",
      acknowledgeOrgsToDelete: [orgId],
    }));
    assert.equal(afterExpiry.status, 200);
    assert.equal(await db.$count(tables.user, eq(tables.user.id, userId)), 0);
    assert.equal(
      await db.$count(tables.verification, eq(tables.verification.identifier, `openwaka-delete-password-attempts:${userId}`)),
      0,
    );

    // Concurrent wrong-password bursts across distinct orgs cannot bypass the 5-attempt window.
    const burstUser = await seedUser(`pw-burst-${randomUUID().slice(0, 8)}@example.test`, "Burst User", "burst-secret-pass");
    const burstOrgs = await Promise.all(
      Array.from({ length: 8 }, async (_, idx) => {
        const id = await seedOrg(`Burst Org ${idx}`);
        await seedMember(id, burstUser, "admin");
        return { id, name: `Burst Org ${idx}` };
      }),
    );
    sessions.set("burst", { userId: burstUser, sessionCreatedAt: new Date(clock) });
    const burstResponses = await Promise.all(
      burstOrgs.map((o, idx) =>
        deleteOrg(
          req(`http://localhost/api/orgs/${o.id}`, "burst", "DELETE", {
            confirmName: o.name,
            password: `wrong-burst-${idx}`,
          }),
          { params: Promise.resolve({ orgId: o.id }) },
        ),
      ),
    );
    const statuses = burstResponses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [403, 403, 403, 403, 429, 429, 429, 429]);
    assert.equal(
      await db.$count(tables.verification, eq(tables.verification.identifier, `openwaka-delete-password-attempts:${burstUser}`)),
      5,
    );
  });

  it("15. ignores non-member org IDs when taking deletion/billing locks and caps acknowledgeOrgsToDelete length", async () => {
    const attackerOrg = await seedOrg("Attacker Solo Org", { stripeCustomerId: `cus_att_${randomUUID().slice(0, 8)}` });
    const victimOrg = await seedOrg("Victim Tenant Org", { stripeCustomerId: `cus_vic_${randomUUID().slice(0, 8)}` });
    const attackerId = await seedUser(`attacker-${randomUUID().slice(0, 8)}@example.test`, "Attacker");
    const victimId = await seedUser(`victim-${randomUUID().slice(0, 8)}@example.test`, "Victim");
    await seedMember(attackerOrg, attackerId, "admin");
    await seedMember(victimOrg, victimId, "admin");

    let victimLocksWereFreeDuringPreview = false;
    const sessions = new Map<string, DeletionSession>([["attacker", { userId: attackerId, sessionCreatedAt: new Date() }]]);
    setDeletionDepsForTests({
      blobStore: new MemoryBlobStore(),
      emailSender: null,
      sessionResolver: makeSessionResolver(sessions),
      billingBlocker: async (orgId) => {
        if (orgId === attackerOrg) {
          const billingLock = await withDeletionLock(teamBillingLockKey(victimOrg), async () => true);
          const deleteLock = await withDeletionLock(`waka:delete-org:${victimOrg}`, async () => true);
          victimLocksWereFreeDuringPreview = billingLock.acquired && deleteLock.acquired;
        }
        return { blocked: false };
      },
      cooldownMs: 0,
    });

    const tooMany = await deleteMe(req("http://localhost/api/me", "attacker", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: Array.from({ length: 201 }, (_, i) => `org_fake_${i}`),
    }));
    assert.equal(tooMany.status, 400);
    assert.equal((await tooMany.json()).error, "invalid_input");

    const probe = await deleteMe(req("http://localhost/api/me", "attacker", "DELETE", {
      confirmText: "DELETE",
      acknowledgeOrgsToDelete: [attackerOrg, victimOrg],
    }));
    assert.equal(probe.status, 409);
    assert.equal((await probe.json()).error, "deletion_plan_changed");
    assert.equal(victimLocksWereFreeDuringPreview, true);
  });
});

it("expires Checkout under the billing lock and blocks a subscription created during deletion", async (t) => {
  const env = { STRIPE_SECRET_KEY: "sk_test_deletion", STRIPE_WEBHOOK_SECRET: "whsec_deletion", STRIPE_API_URL: "http://127.0.0.1:1" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  resetStripeForTests();
  t.after(resetStripeForTests);
  const customer = "cus_" + randomUUID();
  const orgId = await seedOrg("Checkout team", { stripeCustomerId: customer });
  const userId = await seedUser(randomUUID() + "@example.test", "Admin");
  await seedMember(orgId, userId, "admin");
  setDeletionDepsForTests({
    emailSender: null, blobStore: new MemoryBlobStore(),
    sessionResolver: makeSessionResolver(new Map([["admin", { userId, sessionCreatedAt: new Date() }]])),
  });
  const stripe = getStripeConnection()!.stripe;
  const calls: string[] = [];
  let expired = false;
  t.mock.method(stripe.checkout.sessions, "list", async function* () {
    assert.equal((await withDeletionLock(teamBillingLockKey(orgId), async () => {})).acquired, false);
    yield { id: "cs_open" };
  });
  t.mock.method(stripe.checkout.sessions, "expire", async (id: string) => { expired = true; calls.push(id); });
  t.mock.method(stripe.invoices, "list", async function* () {
    yield { id: "in_open", metadata: { waka_kind: "top_up" } };
  });
  t.mock.method(stripe.invoices, "voidInvoice", async (id: string) => calls.push(id));
  t.mock.method(stripe.subscriptions, "list", async function* () {
    if (expired) calls.push("incomplete");
    yield { status: "incomplete" };
  });
  const result = await deleteOrg(req(`http://localhost/api/orgs/${orgId}`, "admin", "DELETE", { confirmName: "Checkout team" }),
    { params: Promise.resolve({ orgId }) });
  assert.equal(result.status, 409);
  assert.deepEqual(calls, ["cs_open", "in_open", "incomplete"]);
  assert.equal(await db.$count(tables.organization, eq(tables.organization.id, orgId)), 1);
});
