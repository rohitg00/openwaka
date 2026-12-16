import { queueAfterTransactionHook } from "@better-auth/core/context";
import { databaseSecret, db, isIanaTimeZone, tables, whereSql } from "@waka/db";

import { and, eq, gt, inArray, lte } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx, getSessionFromCtx } from "better-auth/api";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { captcha, emailOTP, genericOAuth } from "better-auth/plugins";
import { memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { checkBotId } from "botid/server";

import { aisaLoginEnabled, aisaOAuthConfig } from "./aisa";
import { BOT_CHECK_LEVEL, BOT_PROTECTED_AUTH_PATHS } from "./bot-protection";
import { googleLoginEnabled } from "./google";
import { sendInvitationEmail } from "./invitation-email";
import { appBaseURL, authBaseURL, previewTrustedOrigins } from "./origin";
import { sendSignInCodeEmail, signInCodeLocale } from "./sign-in-code-email";
import { SEND_SIGN_IN_CODE_PATH, signInCodeEmailLimit } from "./sign-in-code-limit";
import { isFreshAuthSession } from "./session-freshness";
import { stripePlugins } from "./stripe";
import {
  cancelPendingInvitations,
  claimStarterCreditsForNewTeam,
  currentAuthTransaction,
  recordInvalidInvitationForCancellation,
  transactionalOrganization,
} from "./team-limit";
import { isPlaceholderEmail, isSlackPlaceholderEmail, isWhatsappPlaceholderEmail, SLACK_EMAIL_DOMAIN } from "./placeholder-email";
import { isOrgAdminRole } from "../api/org-role";
import { emailSenderFromEnv, hasResendKey } from "../email";
import { emailLocale, isLocale, requestLocale } from "../locale";
import { normalizeTeamPatch } from "../team-settings";
import { captureConversion } from "../analytics/server";
import { bestEffortNotice, sendNotice } from "../notification-emails";
import { isPublicMetaPixelRegistration, META_PIXEL_REGISTRATION_COOKIE, metaPixelId } from "../analytics/meta-pixel";

/** Accept only these two organization roles. Reject Better Auth's built-in owner role and comma-separated role lists. */
const ORG_ROLES = new Set(["admin", "member"]);
/** A team has at most this many members apart from Slack auto-members. */
const MEMBERSHIP_LIMIT = 100;
const INVITATION_EMAIL_LIMIT = 50;
const INVITATION_EMAIL_WINDOW_MS = 24 * 60 * 60 * 1000;

function assertOrgRole(role: string) {
  if (!ORG_ROLES.has(role)) {
    throw new APIError("BAD_REQUEST", { code: "ROLE_NOT_ALLOWED", message: "Role must be admin or member" });
  }
}

/** Sign-in code lifetime in seconds. Allow more than Better Auth's default five minutes for delayed email. */
const SIGN_IN_CODE_TTL_SECONDS = 600;

/**
 * Validate team name, avatar, Waka name, reply language and time zone on creation and settings updates
 * (lib/team-settings.ts).
 * Return 400 with the field's error code for invalid input. Otherwise write normalized values, trimming excess
 * whitespace and storing an empty Waka name as null.
 */
function teamPatchOrThrow(data: Record<string, unknown>): Record<string, unknown> {
  const result = normalizeTeamPatch(data);
  if (!result.ok) {
    throw new APIError("BAD_REQUEST", { code: result.error.toUpperCase(), message: result.error });
  }
  return { ...data, ...result.data };
}

/**
 * Password recovery and the unused email OTP routes stay disabled.
 */
const DISABLED_AUTH_PATHS = [
  "/request-password-reset",
  "/reset-password",
  "/change-password",
  "/verify-password",
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/forget-password/email-otp",
  // Team deletion must go through DELETE /api/orgs/[orgId] so billing, OTP, Slack, OOMOL, and storage cleanup run.
  "/organization/delete",
];

/**
 * Validate before sending. Better Auth runs sendVerificationOTP in the background, so errors there do not reach
 * the caller.
 * Accept only sign-in codes (400 for other types). Return 503 if production lacks Resend so the page can prompt
 * the user to retry later.
 */
const beforeAuthHooks = createAuthMiddleware(async (ctx) => {
  if ((ctx.path === SEND_SIGN_IN_CODE_PATH || ctx.path === "/sign-in/email-otp"
      || ctx.path === "/sign-up/email" || ctx.path === "/sign-in/email")
      && isPlaceholderEmail(ctx.body?.email)) {
    throw new APIError("BAD_REQUEST", { code: "INVALID_EMAIL", message: "Invalid email address" });
  }
  if (ctx.path === "/organization/invite-member" && isSlackPlaceholderEmail(ctx.body?.email)) {
    throw new APIError("BAD_REQUEST", { code: "INVALID_EMAIL", message: "Invalid email address" });
  }
  const changeEmail = ctx.path === "/email-otp/request-email-change" || ctx.path === "/email-otp/change-email";
  if (changeEmail || ctx.path === "/link-social" || ctx.path === "/oauth2/link") {
    const session = await getAuthoritativeSessionFromCtx(ctx);
    if (!session) throw new APIError("UNAUTHORIZED");
    if (!isFreshAuthSession(new Date(session.session.createdAt))) {
      throw new APIError("FORBIDDEN", { code: "FRESH_SESSION_REQUIRED", message: "Recent sign-in required" });
    }
    if (!changeEmail) return;
    if (ctx.context.options.emailAndPassword?.enabled || !isWhatsappPlaceholderEmail(session?.user.email)) {
      throw new APIError("FORBIDDEN", { code: "EMAIL_CHANGE_NOT_ALLOWED", message: "Email change is not allowed" });
    }
    const newEmail = ctx.body?.newEmail;
    if (isPlaceholderEmail(newEmail)) {
      throw new APIError("BAD_REQUEST", { code: "INVALID_EMAIL", message: "Invalid email address" });
    }
    // Better Auth silently skips sending to an existing account. Surface its confirmation error at the request step.
    if (ctx.path === "/email-otp/request-email-change" && typeof newEmail === "string"
        && await ctx.context.internalAdapter.findUserByEmail(newEmail.toLowerCase())) {
      throw APIError.fromStatus("BAD_REQUEST", { message: "Email already in use" });
    }
  }
  if (ctx.path === "/organization/list-invitations") {
    // Invitation IDs can authorize acceptance without a code if email becomes unavailable.
    const session = await getSessionFromCtx(ctx);
    const organizationId = ctx.query?.organizationId ?? session?.session.activeOrganizationId;
    if (!session || typeof organizationId !== "string") throw new APIError("FORBIDDEN");
    const member = await db.query.member.findFirst({ where: { organizationId, userId: session.user.id }, columns: { role: true } }).then((row) => row ?? null);
    if (!isOrgAdminRole(member?.role)) throw new APIError("FORBIDDEN");
  }
  if (ctx.path === SEND_SIGN_IN_CODE_PATH) {
    if (ctx.body?.type !== "sign-in") {
      throw new APIError("BAD_REQUEST", { code: "OTP_TYPE_NOT_ALLOWED", message: "Only sign-in codes are sent" });
    }
    if (process.env.NODE_ENV === "production" && !(await emailSenderFromEnv())) {
      throw new APIError("SERVICE_UNAVAILABLE", { code: "SIGN_IN_CODE_NOT_SENT", message: "Sign-in code email is not configured" });
    }
  }
});


/**
 * Standard Schema for user.timeZone, called synchronously by Better Auth on registration and updateUser.
 * Accept IANA names (Asia/Shanghai, America/New_York, UTC), reject offsets such as +08:00 and use null to clear
 * the value.
 */
const timeZoneInput = {
  "~standard": {
    version: 1 as const,
    vendor: "waka",
    validate: (value: unknown) =>
      value === null || isIanaTimeZone(value)
        ? { value }
        : { issues: [{ message: "timeZone must be an IANA time zone name" }] },
  },
};

/** Accept a supported interface language; null clears the saved preference. */
const localeInput = {
  "~standard": {
    version: 1 as const,
    vendor: "waka",
    validate: (value: unknown) =>
      value === null || isLocale(value) ? { value } : { issues: [{ message: "locale must be zh, en, pt-BR or de" }] },
  },
};

function authDatabase(limitInvitations: boolean): ReturnType<typeof drizzleAdapter> {
  return (options) => {
    const config = { provider: "pg", schema: tables } as const;
    const adapter = drizzleAdapter(db, config)(options);

    // Better Auth sends mail only after the invitation and quota entry commit.
    async function recordEmail<T>(organizationId: string, write: (txAdapter: typeof adapter) => Promise<T>) {
      return db.transaction(async (tx) => {
        const identifier = `openwaka-invite-email:${organizationId}`;
        const now = new Date();
        const quota = eq(tables.verification.identifier, identifier);
        if (await tx.$count(tables.verification, and(quota, gt(tables.verification.expiresAt, now))) >= INVITATION_EMAIL_LIMIT) {
          throw new APIError("TOO_MANY_REQUESTS", { code: "invite_daily_limit", message: "Team invitation email limit reached" });
        }
        const invitation = await write(drizzleAdapter(tx, config)(options));
        await tx.delete(tables.verification).where(and(quota, lte(tables.verification.expiresAt, now)));
        await tx.insert(tables.verification).values({
          id: randomUUID(), identifier, value: "", expiresAt: new Date(now.getTime() + INVITATION_EMAIL_WINDOW_MS),
        });
        return invitation;
      });
    }

    return {
      ...adapter,
      create(args) {
        if (limitInvitations && args.model === "invitation") {
          const { organizationId } = args.data;
          if (typeof organizationId !== "string") throw new Error("Invitation organization ID is required");
          return recordEmail(organizationId, (tx) => tx.create(args));
        }
        return adapter.create(args);
      },
      async update<T>(args: Parameters<typeof adapter.update>[0]): Promise<T | null> {
        // Better Auth strips protected fields. An empty update returns the current record.
        if (!Object.values(args.update).some((value) => value !== undefined)) {
          return adapter.findOne({ model: args.model, where: args.where });
        }
        if (args.model === "user" && args.update.emailVerified === true) {
          return db.transaction(async (tx) => {
            const scoped = drizzleAdapter(tx, config)(options);
            const user = await scoped.findOne<{ id: string }>({ model: "user", where: args.where });
            if (!user) return null;
            const [before] = await tx.select({ verified: tables.user.emailVerified }).from(tables.user)
              .where(eq(tables.user.id, user.id)).for("update");
            const updated = await scoped.update<T>({ ...args, where: [...args.where, { field: "id", value: user.id }] });
            if (updated && before?.verified === false) {
              const members = tx.select({ id: tables.member.id }).from(tables.member).where(eq(tables.member.userId, user.id));
              await tx.delete(tables.whatsappBinding).where(inArray(tables.whatsappBinding.memberId, members));
              await tx.delete(tables.telegramBinding).where(inArray(tables.telegramBinding.memberId, members));
            }
            return updated;
          });
        }
        if (args.model === "subscription" && args.update.stripeSubscriptionId && args.update.status && args.update.status !== "canceled") {
          return adapter.update({ ...args, where: [...args.where, { field: "status", operator: "ne", value: "canceled" }] });
        }
        if (limitInvitations && args.model === "invitation" && args.update.expiresAt !== undefined) {
          const row = await adapter.findOne<{ organizationId: string }>({ model: "invitation", where: args.where });
          if (row) return recordEmail(row.organizationId, (tx) => tx.update(args));
        }
        return adapter.update(args);
      },
    };
  };
}


// Create the instance on the first auth request so demo builds do not read secrets.
function buildAuth(passwordSignIn: boolean) {
  const secret = process.env.BETTER_AUTH_SECRET?.trim() || databaseSecret("better-auth");
  if (!secret) {
    throw new Error("Set BETTER_AUTH_SECRET, or use a DATABASE_URL password of at least 12 characters to derive one");
  }
  const aisa = aisaLoginEnabled(process.env) ? [aisaOAuthConfig(process.env)] : [];
  const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const google = googleLoginEnabled({
    GOOGLE_CLIENT_ID: googleClientId,
    GOOGLE_CLIENT_SECRET: googleClientSecret,
  })
    ? {
        google: {
          clientId: googleClientId ?? "",
          clientSecret: googleClientSecret ?? "",
        },
      }
    : undefined;

  return betterAuth({
    baseURL: authBaseURL(),
    trustedOrigins: previewTrustedOrigins(),
    secret,
    database: authDatabase(!passwordSignIn && Boolean(appBaseURL())),
    // The browser reports timeZone on sign-up or first workbench visit. Users can edit it on the account page.
    // The agent and scheduled tasks read it (User.timeZone in schema.ts). Initialize locale from the page at sign-up or first workbench visit.
    // Keep it in sync when the user switches languages. Invitation emails use it (User.locale in schema.ts).
    user: {
      additionalFields: {
        timeZone: { type: "string", required: false, input: true, validator: { input: timeZoneInput } },
        starterCreditsGrantedAt: { type: "date", required: false, input: false, returned: false },
        locale: { type: "string", required: false, input: true, validator: { input: localeInput } },
      },
    },
    // Authenticated `/link-social` may link an account with a different email, and verified email-OTP accounts may
    // unlink any provider. Google and AIsa keep Better Auth's default verified-email checks.
    account: {
      accountLinking: {
        enabled: true,
        allowDifferentEmails: true,
        allowUnlinkingAll: true,
      },
    },
    // Code-based sign-up omits the name. Start with the email prefix and allow edits on the account page.
    databaseHooks: {
      user: {
        create: {
          before: async (user) => (user.name?.trim() ? undefined : { data: { ...user, name: user.email.split("@")[0] ?? "" } }),
          after: async (user, ctx) => {
            captureConversion("waka_signed_up", user.id, user.email);
            await sendNotice({ email: user.email, locale: (user as { locale?: unknown }).locale ?? requestLocale(ctx?.headers ?? ctx?.request?.headers) }, { kind: "welcome" });
            if (
              ctx
              && metaPixelId(process.env.NEXT_PUBLIC_META_PIXEL_ID)
              && isPublicMetaPixelRegistration(ctx.headers ?? ctx.request?.headers)
            ) {
              ctx.setCookie(META_PIXEL_REGISTRATION_COOKIE, "1", {
                path: "/",
                maxAge: 600,
                sameSite: "lax",
                httpOnly: false,
                secure: authBaseURL().startsWith("https://"),
              });
            }
          },
        },
      },
      session: {
        create: {
          after: async (session) => { captureConversion("waka_signed_in", session.userId); },
        },
      },
    },
    socialProviders: google,
    emailAndPassword: { enabled: passwordSignIn, minPasswordLength: 12 },
    disabledPaths: passwordSignIn ? DISABLED_AUTH_PATHS : [...DISABLED_AUTH_PATHS, "/sign-up/email", "/sign-in/email"],
    hooks: {
      before: beforeAuthHooks,
      after: createAuthMiddleware(async (ctx) => {
        const result = ctx.context.returned;
        if (ctx.path === "/organization/get-full-organization") {
          if (result && typeof result === "object" && "invitations" in result) {
            return ctx.json({ ...result, invitations: [] });
          }
          return;
        }
        if (ctx.path === "/organization/remove-member") {
          await bestEffortNotice(async () => {
            // The endpoint's own session is not visible to this hook.
            const session = await getSessionFromCtx(ctx);
            await notifyRemovedMember(session?.user.id, result);
          });
          return;
        }
        if (ctx.path === "/organization/get-invitation") {
          if (result && typeof result === "object" && !("body" in result && result instanceof APIError)) {
            const inv = result as { status?: unknown; organizationId?: unknown; inviterId?: unknown };
            if (inv.status === "pending" && typeof inv.organizationId === "string" && typeof inv.inviterId === "string") {
              const inviter = await db.query.member
                .findFirst({ where: { organizationId: inv.organizationId, userId: inv.inviterId }, columns: { role: true } })
                .then((row) => row ?? null);
              if (!isOrgAdminRole(inviter?.role)) {
                throw new APIError("BAD_REQUEST", { code: "INVITATION_INVALID", message: "This invitation is no longer valid" });
              }
            }
          }
          return;
        }
        if (ctx.path === "/organization/list-user-invitations" && Array.isArray(result)) {
          const now = Date.now();
          const candidates = result as Array<{ status?: unknown; expiresAt?: unknown; organizationId?: unknown; inviterId?: unknown }>;
          const orgIds = [...new Set(candidates.map((row) => row.organizationId).filter((v): v is string => typeof v === "string"))];
          const inviterIds = [...new Set(candidates.map((row) => row.inviterId).filter((v): v is string => typeof v === "string"))];
          const activeAdmins = orgIds.length > 0 && inviterIds.length > 0
            ? new Set(
              (await db
                .select({ organizationId: tables.member.organizationId, userId: tables.member.userId, role: tables.member.role })
                .from(tables.member)
                .where(and(inArray(tables.member.organizationId, orgIds), inArray(tables.member.userId, inviterIds))))
                .filter((row) => isOrgAdminRole(row.role))
                .map((row) => `${row.organizationId}:${row.userId}`),
            )
            : new Set<string>();
          return ctx.json(candidates.filter((row) => {
            if (row.status !== "pending") return false;
            const exp = row.expiresAt instanceof Date ? row.expiresAt.getTime() : typeof row.expiresAt === "string" ? Date.parse(row.expiresAt) : NaN;
            if (!Number.isFinite(exp) || exp <= now) return false;
            return typeof row.organizationId === "string" && typeof row.inviterId === "string" && activeAdmins.has(`${row.organizationId}:${row.inviterId}`);
          }));
        }
      }),
    },
    // Trust only Vercel's x-vercel-forwarded-for for the session IP. It contains one address and clients cannot override it.
    advanced: { ipAddress: { ipAddressHeaders: ["x-vercel-forwarded-for"] } },
    // A fresh deployment has no custom WAF rules. Throttle password requests in Better Auth.
    rateLimit: {
      enabled: process.env.NODE_ENV === "production" && passwordSignIn,
      customRules: {
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-up/email": { window: 60, max: 10 },
      },
    },
    plugins: [
      // Vercel BotID Basic checks sign-in code requests first. Bot verdicts return 403 VERIFICATION_FAILED.
      // A BotID service error fails closed with a 500 from Better Auth. This runs before the send-code hook.
      // instrumentation-client.ts protects the same browser path. Under next dev and tests (NODE_ENV outside production),
      // checkBotId skips Vercel and returns a human verdict. Production ignores the bypass.
      captcha({
        provider: "vercel-botid",
        endpoints: [...BOT_PROTECTED_AUTH_PATHS],
        checkBotId: () =>
          checkBotId({ advancedOptions: { checkLevel: BOT_CHECK_LEVEL }, developmentOptions: { bypass: "HUMAN" } }),
      }),
      // Vercel WAF caps each email at five codes per hour across all IPs. Excess requests return 429 SIGN_IN_CODE_EMAIL_LIMIT.
      signInCodeEmailLimit(),
      transactionalOrganization({
        allowUserToCreateOrganization: true,
        // Only admin and member are available. Admin inherits all Better Auth owner permissions, including team deletion.
        // creatorRole extends the last-admin protection to leaving, removal and demotion.
        roles: { admin: ownerAc, member: memberAc },
        creatorRole: "admin",
        membershipLimit: async (_user, organization) =>
          MEMBERSHIP_LIMIT + await db.$count(tables.member, whereSql("member", { organizationId: organization.id, user: { email: { ilike: "%" + `@${SLACK_EMAIL_DOMAIN}` } } })),
        // Without email delivery, the opaque invitation link and matching account email authorize acceptance.
        requireEmailVerificationOnInvitation: !passwordSignIn,
        // See schema.ts for the organization and member extension fields below.
        // Only /api/orgs/{orgId}/invite-link reads or writes inviteToken. Better Auth does not expose it.
        schema: {
          organization: {
            additionalFields: {
              starterCreditsEligible: { type: "boolean", required: false, input: false, returned: false },
              wakaName: { type: "string", required: false, input: true },
              replyLanguage: { type: "string", required: false, input: true },
              // IANA name, checked with isIanaTimeZone in teamPatchOrThrow (the organization routes skip field validators).
              timeZone: { type: "string", required: false, input: true },
              inviteToken: { type: "string", required: false, input: false, returned: false },
              autoTopUpMode: { type: "string", required: false, input: false, returned: false },
              autoTopUpAmountMicros: { type: "number", bigint: true, required: false, input: false, returned: false },
              autoTopUpThresholdMicros: { type: "number", bigint: true, required: false, input: false, returned: false },
              autoTopUpMonthlyLimitMicros: { type: "number", bigint: true, required: false, input: false, returned: false },
            },
          },
        },
        organizationHooks: {
          afterCreateOrganization: async ({ organization, user }) => {
            captureConversion("waka_team_created", user.id, undefined, { org_id: organization.id });
          },
          beforeCreateInvitation: async ({ invitation }) => assertOrgRole(invitation.role),
          afterCreateInvitation: async ({ inviter, organization }) => {
            captureConversion("waka_member_invited", inviter.id, undefined, { org_id: organization.id, method: "email" });
          },
          beforeAcceptInvitation: async ({ invitation }) => {
            const database = currentAuthTransaction();
            const [inviter] = await database
              .select({ role: tables.member.role })
              .from(tables.member)
              .where(and(eq(tables.member.organizationId, invitation.organizationId), eq(tables.member.userId, invitation.inviterId)))
              .for("share")
              .limit(1);
            if (!isOrgAdminRole(inviter?.role)) {
              if (!recordInvalidInvitationForCancellation(invitation.id)) {
                await db
                  .update(tables.invitation)
                  .set({ status: "canceled" })
                  .where(and(eq(tables.invitation.id, invitation.id), eq(tables.invitation.status, "pending")));
              }
              throw new APIError("BAD_REQUEST", { code: "INVITATION_INVALID", message: "This invitation is no longer valid" });
            }
          },
          afterAcceptInvitation: async ({ invitation, user, organization }) => {
            captureConversion("waka_invite_accepted", user.id, undefined, { org_id: organization.id, method: "email" });
            // After commit: no open transaction waits for the mail service, and a rollback emails nobody.
            await queueAfterTransactionHook(() => bestEffortNotice(async () => {
              const inviter = await db.query.user
                .findFirst({ where: { id: invitation.inviterId }, columns: { email: true, locale: true } })
                .then((row) => row ?? null);
              if (inviter && inviter.email.toLowerCase() !== user.email.toLowerCase()) {
                await sendNotice(inviter, { kind: "invite_accepted", team: organization.name, member: user.name.trim() || user.email });
              }
            }));
          },
          beforeUpdateMemberRole: async ({ newRole, user }) => {
            assertOrgRole(newRole);
            if (newRole === "admin" && isSlackPlaceholderEmail(user.email)) {
              throw new APIError("BAD_REQUEST", { code: "ROLE_NOT_ALLOWED", message: "Slack members cannot become admins" });
            }
          },
          afterUpdateMemberRole: async ({ member, previousRole, user, organization }) => {
            const role = isOrgAdminRole(member.role) ? "admin" : "member";
            if (role !== (isOrgAdminRole(previousRole) ? "admin" : "member")) {
              await queueAfterTransactionHook(() => bestEffortNotice(() =>
                sendNotice({ email: user.email, locale: (user as { locale?: unknown }).locale }, { kind: "role_changed", team: organization.name, role })));
            }
            if (isOrgAdminRole(previousRole) && !isOrgAdminRole(member.role)) {
              await cancelPendingInvitations(currentAuthTransaction(), {
                organizationId: organization.id,
                inviterUserId: user.id,
              });
            }
          },
          // Every team creation passes here, including server calls with a userId that skip allowUserToCreateOrganization.
          beforeCreateOrganization: async ({ organization, user }) => ({
            data: { ...teamPatchOrThrow(organization), starterCreditsEligible: await claimStarterCreditsForNewTeam(user.id) },
          }),
          beforeUpdateOrganization: async ({ organization }) => ({ data: teamPatchOrThrow(organization) }),
        },
        // Email the invite link via Resend when configured. If unavailable or sending fails, still create the invitation and let admins copy its link from Members.
        // Use the inviter's account locale, falling back to the page language from the invitation request and then English.
        sendInvitationEmail: async (data, request) => {
          await sendInvitationEmail({
            id: data.id,
            email: data.email,
            role: data.role,
            organizationName: data.organization.name,
            inviterName: data.inviter.user.name,
            inviterEmail: data.inviter.user.email,
            locale: emailLocale((data.inviter.user as { locale?: unknown }).locale, requestLocale(request?.headers)),
          });
        },
      }),
      ...stripePlugins(),
      genericOAuth({ config: [...aisa] }),
      // Email code sign-in registers an unknown address with emailVerified set to true.
      // Store only code hashes. Without Resend, log the code server-side outside production. In production, signInCodesOnly returns 503.
      // Log delivery failures. Better Auth does not propagate these errors to the endpoint, so the user can request a resend.
      // Use the language of the page that requested the code (see signInCodeLocale).
      emailOTP({
        expiresIn: SIGN_IN_CODE_TTL_SECONDS,
        storeOTP: "hashed",
        changeEmail: { enabled: !passwordSignIn },
        sendVerificationOTP: async ({ email, otp, type }, ctx) => {
          const locale = await signInCodeLocale(ctx?.headers, async () =>
            type === "change-email" ? ctx?.context.session?.user.locale
              : (await db.query.user.findFirst({ where: { email }, columns: { locale: true } }).then((row) => row ?? null))?.locale,
          );
          await sendSignInCodeEmail({
            email, code: otp, minutes: SIGN_IN_CODE_TTL_SECONDS / 60, locale,
            type: type === "change-email" ? "change-email" : "sign-in",
          });
        },
      }),
    ],
  });
}

type Auth = ReturnType<typeof buildAuth>;

let authInstance: Auth | undefined;

export async function getAuth(): Promise<Auth> {
  const passwordSignIn = !hasResendKey();
  if (!authInstance || authInstance.options.emailAndPassword.enabled !== passwordSignIn) {
    authInstance = buildAuth(passwordSignIn);
  }
  return authInstance;
}

export function resetAuthForTests() {
  authInstance = undefined;
}

/** An admin removed someone else: tell the removed person. Leaving a team on your own sends nothing. */
async function notifyRemovedMember(actorUserId: string | undefined, result: unknown) {
  const removed = (result as { member?: { userId?: unknown; organizationId?: unknown } } | null)?.member;
  if (!actorUserId || typeof removed?.userId !== "string" || typeof removed.organizationId !== "string" || removed.userId === actorUserId) return;
  const [user, organization] = await Promise.all([
    db.query.user.findFirst({ where: { id: removed.userId }, columns: { email: true, locale: true } }).then((row) => row ?? null),
    db.query.organization.findFirst({ where: { id: removed.organizationId }, columns: { name: true } }).then((row) => row ?? null),
  ]);
  if (user && organization) await sendNotice(user, { kind: "removed_from_team", team: organization.name });
}
