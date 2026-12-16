import { db, requireRow, tables } from "@waka/db";
import { eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { captureConversion } from "../analytics/server";
import { bestEffortNotice, notifyTeamAdmins } from "../notification-emails";
import { getAuth } from "../auth/auth";
import { authBaseURL } from "../auth/origin";
import { INVITE_BATCH_MAX, normalizeInviteEmail } from "../invite-emails";
import type { OrgActor } from "./org-context";

export type MemberChatApps = {
  memberId: string;
  userId: string;
  name: string;
  email: string;
  role: string;
  /** The member linked their own WhatsApp account to the team number. Yes or no only. */
  whatsapp: boolean;
  /** The member linked their own Telegram account to the deployment's bot. Yes or no only. */
  telegram: boolean;
};

/** One row on the Members page. */
export type OrgMember = { id: string; userId: string; role: string; createdAt: string; user: { name: string; email: string } };

/** The team's members by join time. Not capped at the first 100 the way Better Auth's member list is. */
export async function listOrgMembers(actor: OrgActor): Promise<{ members: OrgMember[] }> {
  const rows = await db.query.member.findMany({
    where: { organizationId: actor.organizationId },
    orderBy: { createdAt: "asc", id: "asc" },
    columns: { id: true, userId: true, role: true, createdAt: true },
    with: { user: { columns: { name: true, email: true } } },
  });
  return { members: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })) };
}

/**
 * Whether each member linked their WhatsApp and Telegram accounts. Any member can see it; yes or no only, never the number.
 * Slack has no per-member link, so it is not listed.
 */
export async function listMemberChatApps(actor: OrgActor): Promise<{ members: MemberChatApps[] }> {
  const members = await db.query.member.findMany({
    where: { organizationId: actor.organizationId },
    orderBy: { createdAt: "asc", id: "asc" },
    columns: { id: true, userId: true, role: true },
    with: {
      user: { columns: { name: true, email: true } },
      whatsappBinding: { columns: { waUserId: true } },
      telegramBinding: { columns: { boundAt: true } },
    },
  });
  return {
    members: members.map((member) => ({
      memberId: member.id,
      userId: member.userId,
      name: member.user.name,
      email: member.user.email,
      role: member.role,
      whatsapp: member.whatsappBinding?.waUserId != null,
      telegram: member.telegramBinding?.boundAt != null,
    })),
  };
}

/** Reusable invite token containing 32 random bytes encoded as base64url. */
function newInviteToken(): string {
  return randomBytes(32).toString("base64url");
}

export async function readInviteLink(actor: OrgActor): Promise<{ token: string | null }> {
  const org = await db.query.organization.findFirst({ where: { id: actor.organizationId }, columns: { inviteToken: true } }).then((row) => row ?? null);
  return { token: org?.inviteToken ?? null };
}

/** Generate or reset the reusable invite link, immediately invalidating the old token. */
export async function resetInviteLink(actor: OrgActor): Promise<{ token: string }> {
  const token = newInviteToken();
  await db
    .update(tables.organization)
    .set({ inviteToken: token })
    .where(eq(tables.organization.id, actor.organizationId))
    .returning()
    .then(([row]) => requireRow(row));
  return { token };
}

export async function disableInviteLink(actor: OrgActor): Promise<{ token: null }> {
  await db
    .update(tables.organization)
    .set({ inviteToken: null })
    .where(eq(tables.organization.id, actor.organizationId))
    .returning()
    .then(([row]) => requireRow(row));
  return { token: null };
}

/** Treat tokens with non-base64url characters as missing without querying the database. */
function plausibleToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{20,128}$/.test(token);
}

export type JoinInfo =
  | { ok: true; organization: { id: string; name: string; logo: string | null }; member: boolean }
  | { ok: false; status: 404; error: "not_found" };

/**
 * Show the team's name and avatar to anyone with this token, as with emailed invitation previews.
 * Anonymous callers (userId null) always get member: false. Reset, disabled and other invalid tokens all return
 * 404.
 */
export async function readJoinInfo(token: string, userId: string | null): Promise<JoinInfo> {
  if (!plausibleToken(token)) return { ok: false, status: 404, error: "not_found" };
  const org = await db.query.organization.findFirst({ where: { inviteToken: token }, columns: { id: true, name: true, logo: true } }).then((row) => row ?? null);
  if (!org) return { ok: false, status: 404, error: "not_found" };
  const organization = { id: org.id, name: org.name, logo: org.logo };
  if (!userId) return { ok: true, organization, member: false };
  const member = await db.query.member.findFirst({ where: { organizationId: org.id, userId }, columns: { id: true } }).then((row) => row ?? null);
  return { ok: true, organization, member: Boolean(member) };
}

export type JoinResult =
  | { ok: true; organizationId: string; joined: boolean }
  | { ok: false; status: number; error: "not_found" | "join_failed"; code?: string };

/**
 * A reusable invite link always grants the member role. Return immediately for existing members.
 * Better Auth's server-only addMember writes the membership so member limits and organization hooks still apply.
 */
export async function joinWithInviteLink(token: string, userId: string): Promise<JoinResult> {
  const info = await readJoinInfo(token, userId);
  if (!info.ok) return info;
  if (info.member) return { ok: true, organizationId: info.organization.id, joined: false };
  try {
    await (await getAuth()).api.addMember({ body: { userId, organizationId: info.organization.id, role: "member" } });
  } catch (error) {
    const code = (error as { body?: { code?: string } })?.body?.code;
    // Concurrent joins may report that the user is already a member on the second request. Treat that as success.
    if (code === "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION") {
      return { ok: true, organizationId: info.organization.id, joined: false };
    }
    return { ok: false, status: 400, error: "join_failed", ...(code ? { code } : {}) };
  }
  captureConversion("waka_invite_accepted", userId, undefined, { org_id: info.organization.id, method: "link" });
  await bestEffortNotice(async () => {
    const joined = await db.query.user.findFirst({ where: { id: userId }, columns: { name: true, email: true } }).then((row) => row ?? null);
    if (joined) await notifyTeamAdmins(info.organization.id, (team) => ({ kind: "joined_by_link", team, member: joined.name.trim() || joined.email }));
  });
  return { ok: true, organizationId: info.organization.id, joined: true };
}

const INVITE_ROLES = new Set(["admin", "member"]);
const MAX_RAW_INVITE_ENTRIES = 200;

type BatchInviteError = { code?: string; status?: number; message?: string };
type BatchInviteItemResult = { email: string; id: string | null; error: BatchInviteError | null };
export type BatchInviteResult =
  | { ok: true; results: BatchInviteItemResult[] }
  | { ok: false; status: number; error: string; max?: number };

function buildInternalInviteHeaders(requestHeaders: Headers, baseUrl: string): Headers {
  const headers = new Headers({ "content-type": "application/json" });
  for (const name of ["cookie", "accept-language", "x-vercel-forwarded-for", "user-agent"]) {
    const value = requestHeaders.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("origin", requestHeaders.get("origin") ?? baseUrl);
  return headers;
}

/**
 * Create up to INVITE_BATCH_MAX team invitations in one HTTP request.
 * Delegates each address to Better Auth's invite-member handler so role validation, membership limits,
 * per-team 24-hour email caps (invite_daily_limit) and locale-aware email delivery stay in one place.
 */
export async function batchInviteMembers(
  actor: OrgActor,
  input: { emails: unknown; role: unknown },
  requestHeaders: Headers,
): Promise<BatchInviteResult> {
  const role = typeof input.role === "string" ? input.role : "";
  if (!INVITE_ROLES.has(role)) {
    return { ok: false, status: 400, error: "invalid_input" };
  }
  if (!Array.isArray(input.emails)) {
    return { ok: false, status: 400, error: "invalid_input" };
  }
  if (input.emails.length > MAX_RAW_INVITE_ENTRIES) {
    return { ok: false, status: 400, error: "invite_batch_limit", max: INVITE_BATCH_MAX };
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.emails) {
    if (typeof raw !== "string") return { ok: false, status: 400, error: "INVALID_EMAIL" };
    const email = normalizeInviteEmail(raw);
    if (!email) return { ok: false, status: 400, error: "INVALID_EMAIL" };
    if (seen.has(email)) continue;
    seen.add(email);
    normalized.push(email);
  }
  if (normalized.length === 0) {
    return { ok: false, status: 400, error: "invalid_input" };
  }
  if (normalized.length > INVITE_BATCH_MAX) {
    return { ok: false, status: 400, error: "invite_batch_limit", max: INVITE_BATCH_MAX };
  }

  const auth = await getAuth();
  const baseUrl = authBaseURL();
  const inviteUrl = `${baseUrl}/api/auth/organization/invite-member`;
  const headers = buildInternalInviteHeaders(requestHeaders, baseUrl);
  const results: BatchInviteItemResult[] = [];
  let dailyLimitReached = false;

  for (const email of normalized) {
    if (dailyLimitReached) {
      results.push({ email, id: null, error: { code: "invite_daily_limit", status: 429 } });
      continue;
    }
    let response: Response;
    try {
      response = await auth.handler(new Request(inviteUrl, {
        method: "POST",
        headers: new Headers(headers),
        body: JSON.stringify({ email, role, organizationId: actor.organizationId }),
      }));
    } catch {
      results.push({ email, id: null, error: { code: "request_failed", status: 500 } });
      continue;
    }
    const data: unknown = await response.json().catch(() => null);
    const body = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : null;
    if (response.ok && typeof body?.id === "string") {
      results.push({ email, id: body.id, error: null });
      continue;
    }
    if (results.length === 0 && response.status === 401) {
      return { ok: false, status: 401, error: "unauthorized" };
    }
    const code = typeof body?.code === "string" ? body.code : undefined;
    const message = typeof body?.message === "string" ? body.message : undefined;
    if (code === "invite_daily_limit") dailyLimitReached = true;
    results.push({
      email,
      id: null,
      error: {
        ...(code ? { code } : {}),
        status: response.status,
        ...(message ? { message } : {}),
      },
    });
  }

  return { ok: true, results };
}
