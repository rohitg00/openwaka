import {
  billingEnabled,
  cancelOrgReminders,
  collectMemberMemoryKeys,
  collectOrgMemoryKeys,
  databaseSecret,
  db,
  deleteObjectKeys,
  deleteOrganizationDatabaseRecords,
  deletePrefixObjects,
  deleteUserDatabaseRecords,
  eveMemoryObjectKey,
  loadKeptMemberCleanupSnapshot,
  loadOrgDeletionSnapshot,
  tables,
  transaction,
  withDeletionLock,
  withDeletionLocks,
  type BlobStore,
  type EveMemorySlot,
} from "@waka/db";
import { OomolProjectClient, oomolProjectConfigFromEnv } from "@waka/connector-client";
import { verifyPassword } from "better-auth/crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

import { clearMemberSlackReviews, clearOrgSlackReviews } from "../../agent/lib/slack-external-review";
import { clearSlackThreadCache } from "../../agent/lib/slack-thread-cache";
import { getAuth } from "../auth/auth";
import { sendNotice } from "../notification-emails";
import { sendDeletionCodeEmail } from "../auth/deletion-code-email";
import { isPlaceholderEmail, isSlackPlaceholderEmail, isWhatsappPlaceholderEmail } from "../auth/placeholder-email";
import { resolveRequestUserId } from "../auth/session-user";
import { PIX_UPGRADE } from "../billing/pix-upgrades";
import { findCurrentSubscription, getStripeConnection, stripeRequest } from "../billing/stripe";
import { invoiceTopUpSource, openPurchaseInvoices, teamBillingLockKey } from "../billing/top-ups";
import { isFreshAuthSession } from "../auth/session-freshness";
import { emailSenderFromEnv, hasResendKey, type EmailSender } from "../email";
import { emailLocale, requestLocale, type Locale } from "../locale";
import { invalidateSlackConnections } from "../slack-connection";
import { workspaceBlobStore } from "./blob-runtime";
import { memberUploadPartsPrefix } from "./chat-upload";
import { isOrgAdminRole } from "./org-role";
import { uninstallSlack } from "./slack-oauth";
import { setSlackAccountBlock } from "../../agent/lib/slack-member";

const DELETION_CODE_TTL_MS = 10 * 60 * 1000;
const DELETION_CODE_MAX_ATTEMPTS = 3;
const DELETION_CODE_HOURLY_LIMIT = 5;
const DELETION_CODE_QUOTA_WINDOW_MS = 60 * 60 * 1000;
const DELETION_CODE_COOLDOWN_MS = 30 * 1000;
const DELETION_PASSWORD_MAX_ATTEMPTS = 5;
const DELETION_PASSWORD_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const REVOCATION_RETRY_DELAY_MS = 5 * 60 * 1000;
export const MAX_ACKNOWLEDGE_ORGS = 200;

type DeletionVerificationMode = "email_otp" | "password" | "fresh_whatsapp_session" | "fresh_session";
type BillingBlockReason = "active_subscription" | "unpaid_pix_upgrade";

type DeletionOrgSummary = {
  id: string;
  name: string;
  hasSlack: boolean;
  slackPlaceholderCount: number;
};

type BillingBlockedOrg = {
  id: string;
  name: string;
  reason: BillingBlockReason;
};

type AccountDeletionPreview = {
  canDelete: boolean;
  blockedOrgs: Array<{ id: string; name: string }>;
  billingBlockedOrgs: BillingBlockedOrg[];
  orgsToDelete: DeletionOrgSummary[];
  orgsToLeave: Array<{ id: string; name: string }>;
  verificationMode: DeletionVerificationMode;
  sessionFresh: boolean;
  email: string | null;
};

type OrgDeletionPreview = {
  orgId: string;
  orgName: string;
  canDelete: boolean;
  billingBlocked: boolean;
  billingBlockReason: BillingBlockReason | null;
  hasSlack: boolean;
  memberCount: number;
  verificationMode: DeletionVerificationMode;
  sessionFresh: boolean;
  email: string | null;
};

export type DeletionSession = {
  userId: string;
  sessionCreatedAt: Date | null;
};

type DeletionResult<T = { ok: true }> =
  | ({ ok: true } & T)
  | {
    ok: false;
    status: number;
    error: string;
    code?: string;
    blockedOrgs?: Array<{ id: string; name: string }>;
    billingBlockedOrgs?: BillingBlockedOrg[];
    orgsToDelete?: DeletionOrgSummary[];
    reason?: BillingBlockReason;
  };

type DeletionProjectClient = Pick<OomolProjectClient, "projectId" | "disconnect">;

type DeletionTestDeps = {
  blobStore?: BlobStore | null;
  emailConfigured?: boolean;
  emailSender?: EmailSender | null;
  uninstallSlack?: (botTokenSealed: string) => Promise<void>;
  projectClient?: DeletionProjectClient | null;
  billingBlocker?: (orgId: string, stripeCustomerId: string | null) => Promise<{ blocked: false } | { blocked: true; reason: BillingBlockReason }>;
  now?: () => number;
  sessionResolver?: (request: Request) => Promise<DeletionSession | null>;
  cooldownMs?: number;
};

let testDeps: DeletionTestDeps | null = null;

/** Test hook: inject deterministic storage, email, billing, Slack, clock, or session dependencies. */
export function setDeletionDepsForTests(deps: DeletionTestDeps | null) {
  testDeps = deps;
}

function nowMs(): number {
  return testDeps?.now ? testDeps.now() : Date.now();
}

function deletionCodeSecret(): string {
  const configured = process.env.BETTER_AUTH_SECRET?.trim() || databaseSecret("better-auth");
  if (configured) return configured;
  if (process.env.NODE_ENV !== "production") return "openwaka-dev-deletion-code-secret";
  throw new Error("BETTER_AUTH_SECRET is required to sign deletion codes");
}

function hashDeletionCode(identifier: string, code: string): string {
  return createHmac("sha256", deletionCodeSecret()).update(`${identifier}:${code}`).digest("hex");
}

function codeIdentifier(userId: string, scope: "account" | "org", orgId?: string): string {
  return scope === "org" ? `openwaka-delete-code:${userId}:org:${orgId}` : `openwaka-delete-code:${userId}:account`;
}

function quotaIdentifier(email: string): string {
  const digest = createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
  return `openwaka-delete-code-quota:${digest}`;
}

function passwordAttemptIdentifier(userId: string): string {
  return `openwaka-delete-password-attempts:${userId}`;
}

function isEmailVerificationConfigured(): boolean {
  if (testDeps && "emailConfigured" in testDeps) return Boolean(testDeps.emailConfigured);
  if (testDeps && "emailSender" in testDeps) return Boolean(testDeps.emailSender);
  return hasResendKey();
}

function resolveBlobStore(): BlobStore | null {
  if (testDeps && "blobStore" in testDeps) return testDeps.blobStore ?? null;
  try {
    return workspaceBlobStore();
  } catch {
    return null;
  }
}

function resolveProjectClient(): DeletionProjectClient | null {
  if (testDeps && "projectClient" in testDeps) return testDeps.projectClient ?? null;
  const config = oomolProjectConfigFromEnv();
  if (!config) return null;
  return new OomolProjectClient(config);
}

async function resolveEmailSender(): Promise<EmailSender | null> {
  if (testDeps && "emailSender" in testDeps) return testDeps.emailSender ?? null;
  return emailSenderFromEnv();
}

/** Resolve the authenticated user and session creation timestamp for deletion endpoints. */
export async function resolveDeletionSession(request: Request): Promise<DeletionSession | null> {
  if (testDeps?.sessionResolver) return testDeps.sessionResolver(request);
  try {
    const auth = await getAuth();
    const session = await auth.api.getSession({ headers: request.headers });
    if (session?.user?.id) {
      return {
        userId: session.user.id,
        sessionCreatedAt: session.session?.createdAt ? new Date(session.session.createdAt) : null,
      };
    }
  } catch {
    // Fall through to dev/test resolver below.
  }
  const userId = await resolveRequestUserId(request);
  if (!userId) return null;
  const latest = await db.query.session
    .findFirst({
      where: { userId, expiresAt: { gt: new Date(nowMs()) } },
      orderBy: { createdAt: "desc" },
      columns: { createdAt: true },
    })
    .then((row) => row ?? null);
  return { userId, sessionCreatedAt: latest?.createdAt ?? null };
}

/** Determine which secondary confirmation method applies to this user on this deployment. */
async function resolveVerificationMode(userId: string, email: string): Promise<DeletionVerificationMode> {
  if (isWhatsappPlaceholderEmail(email)) return "fresh_whatsapp_session";
  // Select email OTP from deployment configuration (hasResendKey), never from a live Resend lookup:
  // transient domain-lookup failures must fail closed at code issuance instead of silently downgrading.
  if (isEmailVerificationConfigured()) return "email_otp";
  const credential = await db.query.account
    .findFirst({
      where: { userId, providerId: "credential", password: { isNotNull: true } },
      columns: { id: true },
    })
    .then((row) => row ?? null);
  if (credential) return "password";
  // Self-hosted without Resend and without a password (e.g. Google/AIsa OAuth): require a fresh 15-min session + text confirm.
  return "fresh_session";
}

function isFreshSession(sessionCreatedAt: Date | null): boolean {
  return isFreshAuthSession(sessionCreatedAt, nowMs());
}

class BillingCheckUnavailableError extends Error {}

/**
 * Confirmed deletion closes payment links before its final subscription check. Previews are read-only.
 */
async function checkOrgBillingBlocker(
  orgId: string,
  stripeCustomerId: string | null,
  stage: "preview" | "preflight" | "close" = "preview",
): Promise<{ blocked: false } | { blocked: true; reason: BillingBlockReason }> {
  if (!billingEnabled() && !stripeCustomerId) return { blocked: false };
  if (testDeps?.billingBlocker) return testDeps.billingBlocker(orgId, stripeCustomerId);

  const localSub = await findCurrentSubscription(orgId);
  if (localSub) return { blocked: true, reason: "active_subscription" };

  if (!stripeCustomerId) return { blocked: false };
  const stripeConn = getStripeConnection();
  if (!stripeConn) throw new BillingCheckUnavailableError();

  try {
    const { stripe } = stripeConn;
    if (stage === "close") {
      for await (const session of stripe.checkout.sessions.list({ customer: stripeCustomerId, status: "open", limit: 100 }, stripeRequest)) {
        await stripe.checkout.sessions.expire(session.id, {}, stripeRequest);
      }
      for await (const invoice of stripe.invoices.list({ customer: stripeCustomerId, status: "open", limit: 100 }, stripeRequest)) {
        if (invoiceTopUpSource(invoice)) await stripe.invoices.voidInvoice(invoice.id, {}, stripeRequest);
      }
    }
    for await (const sub of stripe.subscriptions.list({ customer: stripeCustomerId, status: "all", limit: 100 }, stripeRequest)) {
      if (stage === "preflight" && sub.status === "incomplete") continue; // Recheck after Checkout links are closed.
      if (!["canceled", "incomplete_expired"].includes(sub.status)) {
        return { blocked: true, reason: "active_subscription" };
      }
    }
    for await (const invoice of openPurchaseInvoices(stripe, stripeCustomerId, PIX_UPGRADE)) {
      if (invoice.metadata?.organizationId && invoice.metadata.organizationId !== orgId) continue;
      return { blocked: true, reason: "unpaid_pix_upgrade" };
    }
    return { blocked: false };
  } catch (error) {
    console.error("[deletion] Stripe billing check failed", { orgId, error: error instanceof Error ? error.name : "unknown" });
    throw new BillingCheckUnavailableError("billing_check_unavailable");
  }
}

type LoadedMembership = {
  memberId: string;
  organizationId: string;
  role: string;
  orgName: string;
  stripeCustomerId: string | null;
  hasSlack: boolean;
  allMembers: Array<{ id: string; userId: string; role: string; email: string }>;
};

async function loadUserMembershipsForDeletion(userId: string): Promise<LoadedMembership[]> {
  const ownMemberships = await db.query.member.findMany({
    where: { userId },
    columns: { id: true, organizationId: true, role: true },
    with: {
      organization: {
        columns: { id: true, name: true, stripeCustomerId: true },
        with: {
          members: {
            columns: { id: true, userId: true, role: true },
            with: { user: { columns: { email: true } } },
          },
          slackConnection: {
            columns: { id: true },
          },
        },
      },
    },
    orderBy: { createdAt: "asc", id: "asc" },
  });

  return ownMemberships.map((m) => ({
    memberId: m.id,
    organizationId: m.organizationId,
    role: m.role,
    orgName: m.organization.name,
    stripeCustomerId: m.organization.stripeCustomerId,
    hasSlack: Boolean(m.organization.slackConnection),
    allMembers: m.organization.members.map((peer) => ({
      id: peer.id,
      userId: peer.userId,
      role: peer.role,
      email: peer.user.email,
    })),
  }));
}

/** Build the live account deletion impact preview for `GET /api/me/deletion-preview` and `DELETE /api/me`. */
export async function getAccountDeletionPreview(
  session: DeletionSession,
  stage: "preview" | "preflight" = "preview",
): Promise<DeletionResult<{ preview: AccountDeletionPreview }>> {
  const user = await db.query.user
    .findFirst({ where: { id: session.userId }, columns: { id: true, email: true } })
    .then((row) => row ?? null);
  if (!user) return { ok: false, status: 404, error: "not_found" };

  const memberships = await loadUserMembershipsForDeletion(user.id);
  const blockedOrgs: Array<{ id: string; name: string }> = [];
  const orgsToDelete: DeletionOrgSummary[] = [];
  const orgsToLeave: Array<{ id: string; name: string }> = [];
  const billingBlockedOrgs: BillingBlockedOrg[] = [];

  for (const m of memberships) {
    const others = m.allMembers.filter((peer) => peer.userId !== user.id);
    const otherRealMembers = others.filter((peer) => !isSlackPlaceholderEmail(peer.email));
    const otherRealAdmins = otherRealMembers.filter((peer) => isOrgAdminRole(peer.role));
    const slackPlaceholderCount = others.length - otherRealMembers.length;

    if (others.length === 0) {
      // Category B: solo org -> delete with account.
      orgsToDelete.push({ id: m.organizationId, name: m.orgName, hasSlack: m.hasSlack, slackPlaceholderCount: 0 });
    } else if (isOrgAdminRole(m.role) && otherRealAdmins.length === 0) {
      if (otherRealMembers.length === 0) {
        // Category C: sole admin + only @slack.invalid placeholder members -> delete with account.
        orgsToDelete.push({ id: m.organizationId, name: m.orgName, hasSlack: m.hasSlack, slackPlaceholderCount });
      } else {
        // Category D: sole admin + other real console members -> hard block.
        blockedOrgs.push({ id: m.organizationId, name: m.orgName });
      }
    } else {
      // Category A: regular member, or another real admin exists -> keep org, purge personal data only.
      orgsToLeave.push({ id: m.organizationId, name: m.orgName });
    }
  }

  for (const target of orgsToDelete) {
    const membership = memberships.find((m) => m.organizationId === target.id);
    try {
      const billing = await checkOrgBillingBlocker(target.id, membership?.stripeCustomerId ?? null, stage);
      if (billing.blocked) {
        billingBlockedOrgs.push({ id: target.id, name: target.name, reason: billing.reason });
      }
    } catch (error) {
      if (error instanceof BillingCheckUnavailableError) {
        return { ok: false, status: 503, error: "billing_check_unavailable" };
      }
      throw error;
    }
  }

  const verificationMode = await resolveVerificationMode(user.id, user.email);
  return {
    ok: true,
    preview: {
      canDelete: blockedOrgs.length === 0 && billingBlockedOrgs.length === 0,
      blockedOrgs,
      billingBlockedOrgs,
      orgsToDelete,
      orgsToLeave,
      verificationMode,
      sessionFresh: isFreshSession(session.sessionCreatedAt),
      email: isPlaceholderEmail(user.email) ? null : user.email,
    },
  };
}

/** Build the live team deletion preview for `GET /api/me/deletion-preview?orgId=...`. */
export async function getOrgDeletionPreview(
  session: DeletionSession,
  orgId: string,
): Promise<DeletionResult<{ preview: OrgDeletionPreview }>> {
  const member = await db.query.member
    .findFirst({
      where: { organizationId: orgId, userId: session.userId },
      columns: { role: true },
      with: {
        user: { columns: { id: true, email: true } },
        organization: {
          columns: { id: true, name: true, stripeCustomerId: true },
          with: {
            members: { columns: { id: true } },
            slackConnection: { columns: { id: true } },
          },
        },
      },
    })
    .then((row) => row ?? null);
  if (!member) return { ok: false, status: 404, error: "not_found" };
  if (!isOrgAdminRole(member.role)) return { ok: false, status: 403, error: "forbidden_role" };

  let billing: { blocked: false } | { blocked: true; reason: BillingBlockReason };
  try {
    billing = await checkOrgBillingBlocker(orgId, member.organization.stripeCustomerId);
  } catch (error) {
    if (error instanceof BillingCheckUnavailableError) {
      return { ok: false, status: 503, error: "billing_check_unavailable" };
    }
    throw error;
  }

  const verificationMode = await resolveVerificationMode(member.user.id, member.user.email);
  return {
    ok: true,
    preview: {
      orgId: member.organization.id,
      orgName: member.organization.name,
      canDelete: !billing.blocked,
      billingBlocked: billing.blocked,
      billingBlockReason: billing.blocked ? billing.reason : null,
      hasSlack: Boolean(member.organization.slackConnection),
      memberCount: member.organization.members.length,
      verificationMode,
      sessionFresh: isFreshSession(session.sessionCreatedAt),
      email: isPlaceholderEmail(member.user.email) ? null : member.user.email,
    },
  };
}

/** Issue a 6-digit single-use deletion verification code bound to `scope` (+ `orgId` for org deletion). */
export async function issueDeletionCode(input: {
  userId: string;
  scope: "account" | "org";
  orgId?: string;
  headers?: Headers;
}): Promise<DeletionResult<{ expiresInSeconds: number }>> {
  const user = await db.query.user
    .findFirst({ where: { id: input.userId }, columns: { id: true, email: true, locale: true } })
    .then((row) => row ?? null);
  if (!user) return { ok: false, status: 404, error: "not_found" };
  if (isPlaceholderEmail(user.email)) {
    return { ok: false, status: 400, error: "placeholder_email_not_supported" };
  }

  let orgName: string | undefined;
  if (input.scope === "org") {
    const orgId = input.orgId?.trim();
    if (!orgId) return { ok: false, status: 400, error: "invalid_input" };
    const membership = await db.query.member
      .findFirst({
        where: { organizationId: orgId, userId: user.id },
        columns: { role: true },
        with: { organization: { columns: { name: true } } },
      })
      .then((row) => row ?? null);
    if (!membership) return { ok: false, status: 404, error: "not_found" };
    if (!isOrgAdminRole(membership.role)) return { ok: false, status: 403, error: "forbidden_role" };
    orgName = membership.organization.name;
  }

  const identifier = codeIdentifier(user.id, input.scope, input.orgId?.trim());
  const quotaKey = quotaIdentifier(user.email);
  const now = new Date(nowMs());
  const cooldownMs = testDeps?.cooldownMs ?? DELETION_CODE_COOLDOWN_MS;
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const hash = hashDeletionCode(identifier, code);

  const issued = await transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${quotaKey}, 0))`);
    await tx.delete(tables.verification).where(and(eq(tables.verification.identifier, quotaKey), lte(tables.verification.expiresAt, now)));

    const activeQuota = await tx.query.verification.findMany({
      where: { identifier: quotaKey, expiresAt: { gt: now } },
      columns: { value: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    });
    if (activeQuota.length >= DELETION_CODE_HOURLY_LIMIT) {
      return { ok: false as const, status: 429, error: "deletion_code_rate_limit" };
    }
    const latestSameScope = activeQuota.find((row) => row.value === identifier);
    if (latestSameScope && cooldownMs > 0 && now.getTime() - latestSameScope.createdAt.getTime() < cooldownMs) {
      return { ok: false as const, status: 429, error: "deletion_code_cooldown" };
    }

    await tx.delete(tables.verification).where(eq(tables.verification.identifier, identifier));
    await tx.insert(tables.verification).values([
      {
        id: randomUUID(),
        identifier,
        value: JSON.stringify({ hash, attempts: 0 }),
        expiresAt: new Date(now.getTime() + DELETION_CODE_TTL_MS),
        createdAt: now,
      },
      {
        id: randomUUID(),
        identifier: quotaKey,
        value: identifier,
        expiresAt: new Date(now.getTime() + DELETION_CODE_QUOTA_WINDOW_MS),
        createdAt: now,
      },
    ]);
    return { ok: true as const };
  });

  if (!issued.ok) return issued;

  const locale: Locale = requestLocale(input.headers) ?? emailLocale(user.locale);
  const sender = await resolveEmailSender();
  const delivery = await sendDeletionCodeEmail(
    {
      email: user.email,
      code,
      minutes: DELETION_CODE_TTL_MS / 60_000,
      locale,
      scope: input.scope,
      orgName,
    },
    { sender },
  );

  if (delivery === "skipped") {
    await db.delete(tables.verification).where(eq(tables.verification.identifier, identifier));
    return { ok: false, status: 503, error: "email_not_configured" };
  }
  if (delivery === "failed") {
    await db.delete(tables.verification).where(eq(tables.verification.identifier, identifier));
    return { ok: false, status: 502, error: "email_failed" };
  }

  return { ok: true, expiresInSeconds: DELETION_CODE_TTL_MS / 1000 };
}

/** Atomically verify and consume a single-use 6-digit deletion code for the exact `(userId, scope, orgId)`. */
async function verifyAndConsumeDeletionCode(input: {
  userId: string;
  scope: "account" | "org";
  orgId?: string;
  code: string;
}): Promise<DeletionResult> {
  const normalized = input.code.trim();
  if (!/^\d{6}$/.test(normalized)) {
    return { ok: false, status: 400, error: "invalid_or_expired_code" };
  }
  const identifier = codeIdentifier(input.userId, input.scope, input.orgId);
  const now = new Date(nowMs());
  const expected = hashDeletionCode(identifier, normalized);

  return transaction(async (tx) => {
    const rows = await tx.execute<{ id: string; value: string; expiresAt: Date }>(sql`
      SELECT id, value, "expiresAt"
      FROM "verification"
      WHERE identifier = ${identifier}
      ORDER BY "createdAt" DESC
      LIMIT 1
      FOR UPDATE
    `, "objects");
    const row = rows[0];
    if (!row) return { ok: false, status: 400, error: "invalid_or_expired_code" };
    if (new Date(row.expiresAt) <= now) {
      await tx.delete(tables.verification).where(eq(tables.verification.id, row.id));
      return { ok: false, status: 400, error: "invalid_or_expired_code" };
    }

    let parsed: { hash?: unknown; attempts?: unknown };
    try {
      parsed = JSON.parse(row.value) as { hash?: unknown; attempts?: unknown };
    } catch {
      await tx.delete(tables.verification).where(eq(tables.verification.id, row.id));
      return { ok: false, status: 400, error: "invalid_or_expired_code" };
    }

    const storedHash = typeof parsed.hash === "string" ? parsed.hash : "";
    const attempts = typeof parsed.attempts === "number" ? parsed.attempts : 0;
    const match = storedHash.length === expected.length
      && timingSafeEqual(Buffer.from(storedHash), Buffer.from(expected));

    if (!match) {
      const nextAttempts = attempts + 1;
      if (nextAttempts >= DELETION_CODE_MAX_ATTEMPTS) {
        await tx.delete(tables.verification).where(eq(tables.verification.id, row.id));
        return { ok: false, status: 400, error: "too_many_attempts" };
      }
      await tx
        .update(tables.verification)
        .set({ value: JSON.stringify({ hash: storedHash, attempts: nextAttempts }) })
        .where(eq(tables.verification.id, row.id));
      return { ok: false, status: 400, error: "invalid_or_expired_code" };
    }

    // Consume atomically inside the locked transaction so replays always fail.
    await tx.delete(tables.verification).where(eq(tables.verification.identifier, identifier));
    return { ok: true };
  });
}

/** Verify password confirmation for self-hosted deployments with concurrency-safe per-user throttling. */
async function verifyDeletionPassword(userId: string, password: string | undefined): Promise<DeletionResult> {
  const attemptKey = passwordAttemptIdentifier(userId);
  const now = new Date(nowMs());

  // Reserve an attempt slot inside the per-user advisory lock BEFORE hashing the password so
  // concurrent deletion requests across multiple orgs cannot bypass the 5-attempt window.
  const reservation = await transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${attemptKey}, 0))`);
    await tx
      .delete(tables.verification)
      .where(and(eq(tables.verification.identifier, attemptKey), lte(tables.verification.expiresAt, now)));
    const active = await tx.query.verification.findMany({
      where: { identifier: attemptKey, expiresAt: { gt: now } },
      columns: { id: true },
    });
    if (active.length >= DELETION_PASSWORD_MAX_ATTEMPTS) {
      return { allowed: false as const, attemptCount: active.length };
    }
    await tx.insert(tables.verification).values({
      id: randomUUID(),
      identifier: attemptKey,
      value: "attempt",
      expiresAt: new Date(now.getTime() + DELETION_PASSWORD_LOCKOUT_WINDOW_MS),
      createdAt: now,
    });
    return { allowed: true as const, attemptCount: active.length + 1 };
  });
  if (!reservation.allowed) {
    return { ok: false, status: 429, error: "deletion_password_rate_limit" };
  }

  let valid = false;
  if (typeof password === "string" && password.length > 0) {
    const credential = await db.query.account
      .findFirst({
        where: { userId, providerId: "credential", password: { isNotNull: true } },
        columns: { password: true },
      })
      .then((row) => row ?? null);
    if (credential?.password) {
      valid = await verifyPassword({ hash: credential.password, password }).catch(() => false);
    }
  }

  if (valid) {
    await db.delete(tables.verification).where(eq(tables.verification.identifier, attemptKey));
    return { ok: true };
  }

  if (reservation.attemptCount >= DELETION_PASSWORD_MAX_ATTEMPTS) {
    return { ok: false, status: 429, error: "deletion_password_rate_limit" };
  }
  return { ok: false, status: 403, error: "invalid_password" };
}

async function verifySecondaryConfirmation(input: {
  session: DeletionSession;
  mode: DeletionVerificationMode;
  scope: "account" | "org";
  orgId?: string;
  code?: string;
  password?: string;
  confirmText?: string;
}): Promise<DeletionResult> {
  if (input.mode === "email_otp") {
    if (typeof input.code !== "string" || !input.code.trim()) {
      return { ok: false, status: 400, error: "invalid_or_expired_code" };
    }
    return verifyAndConsumeDeletionCode({
      userId: input.session.userId,
      scope: input.scope,
      orgId: input.orgId,
      code: input.code,
    });
  }

  if (input.mode === "password") {
    return verifyDeletionPassword(input.session.userId, input.password);
  }

  // fresh_whatsapp_session or fresh_session (self-hosted OAuth-only without Resend)
  if (!isFreshSession(input.session.sessionCreatedAt)) {
    return { ok: false, status: 403, error: "fresh_session_required" };
  }
  if (input.scope === "account" && input.confirmText?.trim() !== "DELETE") {
    return { ok: false, status: 400, error: "confirm_text_mismatch" };
  }
  return { ok: true };
}

/** Best-effort drain of queued OOMOL connector revocations for deleted organization or member remote subjects. */
async function drainConnectorRevocationsForSubjects(remoteUserIds: readonly string[]): Promise<number> {
  const uniqueIds = [...new Set(remoteUserIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return 0;
  const project = resolveProjectClient();
  if (!project) return 0;

  const now = new Date(nowMs());
  const rows = await db.query.connectorRevocation.findMany({
    where: {
      remoteProjectId: project.projectId,
      userId: { in: uniqueIds },
      nextAttemptAt: { lte: now },
    },
    limit: 100,
  });

  let drained = 0;
  for (const row of rows) {
    try {
      if (row.connectedAccountId) {
        await project.disconnect({
          userId: row.userId,
          providerConfigId: row.providerConfigId,
          connectedAccountId: row.connectedAccountId,
        });
      }
      await db.delete(tables.connectorRevocation).where(eq(tables.connectorRevocation.id, row.id));
      drained += 1;
    } catch {
      await db
        .update(tables.connectorRevocation)
        .set({ nextAttemptAt: new Date(nowMs() + REVOCATION_RETRY_DELAY_MS) })
        .where(eq(tables.connectorRevocation.id, row.id))
        .catch(() => {});
    }
  }
  return drained;
}

function resolveMemoryKey(slot: EveMemorySlot, scope: readonly string[]): string {
  return eveMemoryObjectKey(slot, scope);
}

// Called after confirmation while the same advisory lock as first Checkout is held.
async function closeBillingForDeletion(orgId: string): Promise<DeletionResult> {
  const org = await db.query.organization.findFirst({ where: { id: orgId }, columns: { stripeCustomerId: true } });
  if (!org?.stripeCustomerId) return { ok: true };
  try {
    const billing = await checkOrgBillingBlocker(orgId, org.stripeCustomerId, "close");
    if (billing.blocked) return { ok: false, status: 409, error: "active_subscription", code: "ACTIVE_SUBSCRIPTION", reason: billing.reason };
    return { ok: true };
  } catch (error) {
    if (error instanceof BillingCheckUnavailableError) return { ok: false, status: 503, error: "billing_check_unavailable" };
    throw error;
  }
}

/** Execute the full org deletion pipeline after auth, billing, and confirmation checks have passed. */
async function executeOrganizationDeletion(orgId: string): Promise<{ deleted: boolean }> {
  const snapshot = await loadOrgDeletionSnapshot(orgId);
  if (!snapshot) return { deleted: false };

  // Step 3: Stop scheduled runs and disconnect Slack.
  await cancelOrgReminders(orgId);
  await clearOrgSlackReviews(orgId).catch(() => {});
  if (snapshot.slackConnection) {
    invalidateSlackConnections();
    await clearSlackThreadCache(snapshot.slackConnection.id).catch(() => {});
    const uninstall = testDeps?.uninstallSlack ?? uninstallSlack;
    await uninstall(snapshot.slackConnection.botTokenSealed).catch(() => {});
  }

  // Step 4: Sweep object storage ({orgId}/) and 4-layer Eve memory (_eve-memory/v1/).
  const blobs = resolveBlobStore();
  if (blobs) {
    const objects = blobs.objects();
    try {
      await deletePrefixObjects(objects, `${orgId}/`);
    } catch {
      console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "org_prefix", orgId }));
    }
    try {
      const memKeys = collectOrgMemoryKeys({
        orgId,
        memberIds: snapshot.members.map((m) => m.id),
        slackTeamIds: snapshot.slackConnection ? [snapshot.slackConnection.slackTeamId] : [],
        slackChannelIds: snapshot.slackCacheChannelIds,
        reminders: snapshot.reminders,
        chats: snapshot.chats,
      }, resolveMemoryKey);
      await deleteObjectKeys(objects, memKeys);
    } catch {
      console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "org_memory", orgId }));
    }
  }

  // Step 5: Delete DB records atomically (cascades + connection_revoke trigger + org-exclusive @slack.invalid users).
  const memberIds = snapshot.members.map((m) => m.id);
  const res = await deleteOrganizationDatabaseRecords(orgId, {
    memberIds,
    waUserIds: snapshot.waUserIds,
    slackPlaceholderUserIds: snapshot.slackPlaceholderUserIds,
  });

  // Best-effort drain of OOMOL revocations enqueued by the connection DELETE trigger.
  await drainConnectorRevocationsForSubjects([orgId, ...memberIds]).catch(() => {});

  // Final post-DB S3 prefix sweep so any concurrent in-flight writer cannot leave orphan objects behind.
  if (blobs) {
    await deletePrefixObjects(blobs.objects(), `${orgId}/`).catch(() => {
      console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "org_prefix_final", orgId }));
    });
  }
  return res;
}

/** Admin-initiated permanent deletion of an entire team (`DELETE /api/orgs/[orgId]`). */
export async function deleteOrganizationForAdmin(input: {
  session: DeletionSession;
  orgId: string;
  confirmName: string;
  code?: string;
  password?: string;
}): Promise<DeletionResult<{ deletedOrgId: string; deletedOrgName: string }>> {
  // Check the caller is an admin of this team before taking any lock (re-checked under the lock below).
  const caller = await db.query.member
    .findFirst({ where: { organizationId: input.orgId, userId: input.session.userId }, columns: { role: true } })
    .then((row) => row ?? null);
  if (!caller) return { ok: false, status: 404, error: "not_found" };
  if (!isOrgAdminRole(caller.role)) return { ok: false, status: 403, error: "forbidden_role" };
  const locked = await withDeletionLocks([`waka:delete-org:${input.orgId}`, teamBillingLockKey(input.orgId)], async (): Promise<DeletionResult<{ deletedOrgId: string; deletedOrgName: string }>> => {
    const membership = await db.query.member
      .findFirst({
        where: { organizationId: input.orgId, userId: input.session.userId },
        columns: { role: true },
        with: {
          user: { columns: { id: true, email: true } },
          organization: { columns: { id: true, name: true, stripeCustomerId: true } },
        },
      })
      .then((row) => row ?? null);
    if (!membership) return { ok: false, status: 404, error: "not_found" };
    if (!isOrgAdminRole(membership.role)) return { ok: false, status: 403, error: "forbidden_role" };

    if (input.confirmName.trim() !== membership.organization.name) {
      return { ok: false, status: 400, error: "confirm_name_mismatch" };
    }

    // Step 2: Active subscription / unpaid PIX upgrade hard-block.
    try {
      const billing = await checkOrgBillingBlocker(input.orgId, membership.organization.stripeCustomerId, "preflight");
      if (billing.blocked) {
        return {
          ok: false,
          status: 409,
          error: "active_subscription",
          code: "ACTIVE_SUBSCRIPTION",
          reason: billing.reason,
        };
      }
    } catch (error) {
      if (error instanceof BillingCheckUnavailableError) {
        return { ok: false, status: 503, error: "billing_check_unavailable" };
      }
      throw error;
    }

    // Step 1b: Secondary verification (email OTP / password / fresh WhatsApp session).
    const mode = await resolveVerificationMode(membership.user.id, membership.user.email);
    const verified = await verifySecondaryConfirmation({
      session: input.session,
      mode,
      scope: "org",
      orgId: input.orgId,
      code: input.code,
      password: input.password,
    });
    if (!verified.ok) return verified;

    const closed = await closeBillingForDeletion(input.orgId);
    if (!closed.ok) return closed;
    const members = await db.query.member
      .findMany({ where: { organizationId: input.orgId }, columns: { userId: true }, with: { user: { columns: { email: true, locale: true } } } });
    await executeOrganizationDeletion(input.orgId);
    const team = membership.organization.name;
    const isDeleter = (member: { userId: string }) => member.userId === input.session.userId;
    await sendNotice(members.filter(isDeleter).map(({ user }) => user), { kind: "team_deleted", team, byYou: true });
    await sendNotice(members.filter((member) => !isDeleter(member)).map(({ user }) => user), { kind: "team_deleted", team, byYou: false });
    return { ok: true, deletedOrgId: membership.organization.id, deletedOrgName: membership.organization.name };
  });

  if (!locked.acquired) {
    return { ok: false, status: 409, error: "deletion_in_progress" };
  }
  return locked.value;
}

/** User-initiated permanent deletion of their own account (`DELETE /api/me`). */
export async function deleteAccountForUser(input: {
  session: DeletionSession;
  acknowledgeOrgsToDelete: readonly string[];
  code?: string;
  password?: string;
  confirmText?: string;
  beforeFinalDelete?: () => Promise<void>;
}): Promise<DeletionResult<{ deletedUserId: string; deletedOrgIds: string[] }>> {
  if (input.acknowledgeOrgsToDelete.length > MAX_ACKNOWLEDGE_ORGS) {
    return { ok: false, status: 400, error: "invalid_input" };
  }
  const locked = await withDeletionLock(`waka:delete-user:${input.session.userId}`, async (): Promise<DeletionResult<{ deletedUserId: string; deletedOrgIds: string[] }>> => {
    const user = await db.query.user
      .findFirst({ where: { id: input.session.userId }, columns: { id: true, email: true, locale: true } })
      .then((row) => row ?? null);
    if (!user) return { ok: false, status: 404, error: "not_found" };

    // Lock only organizations the caller actually belongs to so client-supplied org IDs can never
    // hold deletion or billing locks for other tenants. Any mismatch with `acknowledgeOrgsToDelete`
    // is rejected inside the locked preview check below.
    const currentMemberships = await db.query.member.findMany({
      where: { userId: user.id },
      columns: { id: true, organizationId: true },
    });
    const lockedOrgIds = new Set<string>(currentMemberships.map((m) => m.organizationId));
    const orgLockKeys = [...lockedOrgIds].flatMap((orgId) => [`waka:delete-org:${orgId}`, teamBillingLockKey(orgId)]);

    const orgLocked = await withDeletionLocks(orgLockKeys, async (): Promise<DeletionResult<{ deletedUserId: string; deletedOrgIds: string[] }>> => {
      // Step 1a: Re-evaluate live preview INSIDE the held org locks so no concurrent member join or
      // subscription change can slip between preview and org deletion.
      const previewRes = await getAccountDeletionPreview(input.session, "preflight");
      if (!previewRes.ok) return previewRes;
      const { preview } = previewRes;

      if (preview.orgsToDelete.some((o) => !lockedOrgIds.has(o.id))) {
        return {
          ok: false,
          status: 409,
          error: "deletion_plan_changed",
          code: "DELETION_PLAN_CHANGED",
          orgsToDelete: preview.orgsToDelete,
        };
      }
      if (preview.blockedOrgs.length > 0) {
        return {
          ok: false,
          status: 409,
          error: "sole_admin_blocked",
          code: "SOLE_ADMIN_BLOCKED",
          blockedOrgs: preview.blockedOrgs,
        };
      }
      if (preview.billingBlockedOrgs.length > 0) {
        return {
          ok: false,
          status: 409,
          error: "active_subscription",
          code: "ACTIVE_SUBSCRIPTION",
          billingBlockedOrgs: preview.billingBlockedOrgs,
        };
      }

      const expectedDeleteIds = [...preview.orgsToDelete.map((o) => o.id)].sort();
      const acknowledgedIds = [...new Set(input.acknowledgeOrgsToDelete)].sort();
      if (
        expectedDeleteIds.length !== acknowledgedIds.length
        || expectedDeleteIds.some((id, idx) => id !== acknowledgedIds[idx])
      ) {
        return {
          ok: false,
          status: 409,
          error: "deletion_plan_changed",
          code: "DELETION_PLAN_CHANGED",
          orgsToDelete: preview.orgsToDelete,
        };
      }

      // Step 1b: Secondary verification (consumed only after all org locks & blocker checks succeed).
      const verified = await verifySecondaryConfirmation({
        session: input.session,
        mode: preview.verificationMode,
        scope: "account",
        code: input.code,
        password: input.password,
        confirmText: input.confirmText,
      });
      if (!verified.ok) return verified;

      // Capture ALL WhatsApp user IDs bound to any of this user's memberships BEFORE Step 2 cascades solo-org bindings.
      const allUserMembers = await db.query.member.findMany({
        where: { userId: user.id },
        columns: { id: true },
      });
      const allWaBindings = allUserMembers.length > 0
        ? await db.query.whatsappBinding.findMany({
          where: { memberId: { in: allUserMembers.map((m) => m.id) }, waUserId: { isNotNull: true } },
          columns: { waUserId: true },
        })
        : [];
      const preDeleteWaUserIds = allWaBindings
        .map((b) => b.waUserId)
        .filter((id): id is string => Boolean(id));

      // Step 2: Delete B/C orgs (locks already held above; zero partial-deletion contention possible).
      for (const org of preview.orgsToDelete) {
        const closed = await closeBillingForDeletion(org.id);
        if (!closed.ok) return closed;
      }
      const deletedOrgIds: string[] = [];
      for (const org of preview.orgsToDelete) {
        await executeOrganizationDeletion(org.id);
        deletedOrgIds.push(org.id);
      }

      // Step 3: Clean personal storage & memory in kept (Category A) orgs.
      const remainingMemberships = await db.query.member.findMany({
        where: { userId: user.id },
        columns: { id: true, organizationId: true },
      });
      const keptSnapshots = await Promise.all(
        remainingMemberships.map((m) => loadKeptMemberCleanupSnapshot(m.organizationId, m.id, user.id)),
      );
      // Doc deletion checks the creator's live membership, so discard pending reviews before removing the user.
      for (const snap of keptSnapshots) await clearMemberSlackReviews(snap.organizationId, user.id);
      const blobs = resolveBlobStore();
      if (blobs) {
        const objects = blobs.objects();
        for (const snap of keptSnapshots) {
          try {
            await deletePrefixObjects(objects, `${snap.organizationId}/member/${user.id}/`);
          } catch {
            console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "member_prefix", orgId: snap.organizationId, userId: user.id }));
          }
          try {
            await deletePrefixObjects(objects, memberUploadPartsPrefix(snap.organizationId, user.id));
          } catch {
            console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "member_uploads_prefix", orgId: snap.organizationId, userId: user.id }));
          }
          try {
            const memKeys = collectMemberMemoryKeys({
              orgId: snap.organizationId,
              memberId: snap.memberId,
              personalReminders: snap.personalReminders,
              chats: snap.chats,
            }, resolveMemoryKey);
            await deleteObjectKeys(objects, memKeys);
          } catch {
            console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "member_memory", orgId: snap.organizationId, userId: user.id }));
          }
        }
      }

      // Optional hook (e.g., signOut to gather Better Auth Set-Cookie clear headers) right before deleting user.
      if (input.beforeFinalDelete) {
        await input.beforeFinalDelete().catch(() => {});
      }

      // Step 4 & 5: Delete kept-org private DB rows, temp tables (verification, whatsapp_login), and user row.
      const waUserIds = [
        ...new Set([
          ...preDeleteWaUserIds,
          ...keptSnapshots.map((s) => s.waUserId).filter((id): id is string => Boolean(id)),
        ]),
      ];
      await deleteUserDatabaseRecords({
        userId: user.id,
        email: user.email,
        keptMemberships: keptSnapshots.map((s) => ({
          organizationId: s.organizationId,
          memberId: s.memberId,
          waUserId: s.waUserId,
        })),
        waUserIds,
      });

      // Also block the Slack accounts behind this email in the teams the account leaves (best effort, after commit).
      for (const snap of keptSnapshots) {
        await setSlackAccountBlock(snap.organizationId, user.email.toLowerCase(), true).catch(() => {
          console.error(JSON.stringify({ event: "waka.slack_block.failed", orgId: snap.organizationId }));
        });
      }

      // Best-effort drain of personal OOMOL revocations enqueued by connection DELETE trigger.
      await drainConnectorRevocationsForSubjects(keptSnapshots.map((s) => s.memberId)).catch(() => {});

      // Final post-DB S3 sweep for kept org member prefixes and staging uploads.
      if (blobs) {
        const objects = blobs.objects();
        for (const snap of keptSnapshots) {
          await deletePrefixObjects(objects, `${snap.organizationId}/member/${user.id}/`).catch(() => {
            console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "member_prefix_final", orgId: snap.organizationId, userId: user.id }));
          });
          await deletePrefixObjects(objects, memberUploadPartsPrefix(snap.organizationId, user.id)).catch(() => {
            console.error(JSON.stringify({ event: "waka.deletion.storage_error", scope: "member_uploads_prefix_final", orgId: snap.organizationId, userId: user.id }));
          });
        }
      }

      await sendNotice(user, { kind: "account_deleted" });
      return { ok: true, deletedUserId: user.id, deletedOrgIds };
    });

    if (!orgLocked.acquired) {
      return { ok: false, status: 409, error: "deletion_in_progress" };
    }
    return orgLocked.value;
  });

  if (!locked.acquired) {
    return { ok: false, status: 409, error: "deletion_in_progress" };
  }
  return locked.value;
}
