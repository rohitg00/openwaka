import { requireTeamAudience, turnChatAudience } from "../lib/chat-audience";
import { logOomolFailure } from "../../lib/upstream-events";
import {
  findOrganizationOAuthConfig,
  OomolConnectorError,
  OomolProjectClient,
  OomolTeamClient,
  oomolProjectConfigFromEnv,
  oomolTeamConfigFromEnv,
  publicErrorCode,
} from "@waka/connector-client";
import { db, listConnectionAccounts, markConnectionExpired, type ConnectionAccount } from "@waka/db";
import { defineDynamic, defineTool, type ToolContext } from "eve/tools";
import { z } from "zod";

import { selectedIndices } from "../../lib/batch-selection";
import { isOrgAdminRole } from "../../lib/api/org-role";
import { appBaseURL } from "../../lib/auth/origin";
import { approveBatchTarget, consumeConnectorTarget, rememberConnectorTarget } from "../../lib/connector-approval-target";
import { connectModes, resolveChatConnectMode } from "../../lib/connector-connect-mode";
import { deploymentOAuthApp } from "../../lib/connector-oauth-apps";
import { batchPrompt, singlePrompt } from "../lib/connector-approval-copy";
import { batchFingerprint, connectorActionId as actionId, connectorBatch, type ConnectorBatch } from "../lib/connector-batch";
import { captureConversion } from "../../lib/analytics/server";
import { notifyConnectorExpired } from "../../lib/notification-emails";
import { disconnectConnectorAccount } from "../../lib/disconnect-connector";
import { connectorNeedsApproval, outgoingConnectorAction } from "../lib/connector-approval";
import { connectAuthKey, connectorSignIn, finishedSignIn, memberLocale, type ConnectTarget } from "../lib/connector-sign-in";
import type { Locale } from "../../lib/locale";
import { externalOutput, summarizeResult, type OutputSession } from "../lib/external-output";
import { isExternalSlackSender, sameInteractiveRequester, CALL_FAILED, memberScope, needsUserApproval, parseToolInput, record, requireMember, WRITE_UNKNOWN, type MemberAuth } from "../lib/tool-support";

const service = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
/** The chat's language, so a sign-in message reads like the rest of the conversation (not the account setting). */
const language = z.enum(["zh", "en", "pt-BR", "de"]).optional()
  .describe("Use the language the person is writing in for approvals and sign-in messages.");
const execution = z.object({
  actionId,
  account: z.string().trim().min(1).max(100).optional(),
  scope: z.enum(["personal", "team"]).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  language,
}).strict();

const scopeInput = z.enum(["personal", "team"]);
const connectInput = z.object({
  service,
  scope: scopeInput.optional(),
  account: z.string().trim().min(1).max(100).optional(),
  another: z.boolean().optional(),
  language,
}).strict();
const disconnectInput = z.object({
  service,
  account: z.string().trim().min(1).max(100).optional(),
  scope: scopeInput.optional(),
  language,
}).strict();

type DisconnectPreview = {
  displayName: string;
  account: string;
  scope: "personal" | "team";
  locale: Locale;
};

function disconnectPreviewKey(input: z.infer<typeof disconnectInput>): string {
  return JSON.stringify([input.service, input.account ?? "", input.scope ?? "", input.language ?? ""]);
}

function disconnectPrompt(preview: DisconnectPreview): string {
  if (preview.locale === "zh") {
    const scopeLabel = preview.scope === "team" ? "团队" : "个人";
    return `断开 ${preview.displayName} 连接「${preview.account}」（${scopeLabel}）？\n确认后将撤销 Waka 对该账号的访问授权。`;
  }
  if (preview.locale === "pt-BR") {
    const scopeLabel = preview.scope === "team" ? "equipe" : "pessoal";
    return `Desconectar a conta "${preview.account}" do ${preview.displayName} (${scopeLabel})?\nIsso revoga o acesso da Waka a esta conta.`;
  }
  if (preview.locale === "de") {
    const scopeLabel = preview.scope === "team" ? "Team" : "persönlich";
    return `${preview.displayName}-Konto „${preview.account}“ (${scopeLabel}) trennen?\nDadurch wird Wakas Zugriff auf dieses Konto widerrufen.`;
  }
  return `Disconnect ${preview.displayName} account "${preview.account}" (${preview.scope})?\nThis revokes Waka's access to this account.`;
}

function sameMemberConnectorResponder({ request, response }: {
  request: { principal?: MemberAuth["current"] };
  response: { principal: MemberAuth["current"] };
}) {
  if (sameInteractiveRequester(request.principal, response.principal)) {
    return { status: "allowed" as const };
  }
  return { status: "rejected" as const, reason: "Only the person who requested this action can confirm it." };
}
type ActionResult = { ok: true; service: string; account: string; operationType: string; result: { output: unknown } };
/** Chats that can show a private sign-in link. */
const CHAT_CONNECT_CHANNELS = new Set(["waka-slack", "waka-web", "waka-telegram", "waka-whatsapp"]);

/** Provider rejections and action failures immediately following a successful sign-in. */
type ActionFailedResult = { ok: false; status: "action_failed"; service: string; account: string; error: string; httpStatus?: number; detail?: string };
type FailedResult = ActionFailedResult | { ok: false; status: "scope_required"; service: string; error: string };

function accountViews(accounts: ConnectionAccount[]) {
  return accounts.map(({ label, scope, status }) => ({ name: label, scope, status }));
}

async function connectorAudience(auth: MemberAuth, scope?: "personal" | "team") {
  const audience = await requireTeamAudience(auth);
  if (scope === "personal" && audience !== "direct") throw new Error("Personal connections require a direct chat.");
  return audience;
}

function connectorFailure(error: unknown): never {
  const detail = error instanceof OomolConnectorError ? ` (${publicErrorCode(error.errorCode)}, HTTP ${error.status})` : "";
  throw new Error(`Connector call failed${detail}. ${CALL_FAILED}`);
}

export function connectorTools(env: NodeJS.ProcessEnv = process.env, session?: OutputSession, options?: { scheduled?: boolean }) {
  const config = oomolTeamConfigFromEnv(env);
  if (!config) return null;
  const projectOutput = externalOutput({ session, folder: "connectors" });
  const team = new OomolTeamClient(config);
  const projectConfig = oomolProjectConfigFromEnv(env);
  const project = projectConfig ? new OomolProjectClient(projectConfig) : null;
  const disconnectPreviews = new Map<string, DisconnectPreview>();

  // Eve's prompt hook is synchronous. Its request hook resolves the catalog and member locale first.
  const approvalPrompts = new Map<string, string>();
  const channel = session?.auth.current?.authenticator;
  const orgId = session && memberScope(session.auth)?.orgId;
  async function approvalLocale(language: Locale | undefined, auth: MemberAuth) {
    const userId = auth.current?.attributes.userId;
    return language ?? (typeof userId === "string" ? await memberLocale(userId) : "en");
  }

  async function catalog(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    try {
      const response = record(await team.mcp("tools/call", { name, arguments: args }, { signal }));
      const payload = record(response?.structuredContent) ?? response;
      if (!payload) throw new Error("Malformed catalog result.");
      return payload;
    } catch (error) {
      logOomolFailure(error, orgId, signal);
      connectorFailure(error);
    }
  }

  async function getAction(id: string, signal: AbortSignal) {
    const payload = await catalog("connector_get_action", { actionId: id }, signal);
    const action = record(payload.action);
    if (typeof action?.service !== "string" || !service.safeParse(action.service).success) {
      throw new Error(`Connector action is unavailable. ${CALL_FAILED}`);
    }
    return { action, provider: action.service };
  }

  function actionsFrom(payload: Record<string, unknown>) {
    if (!Array.isArray(payload.actions)) throw new Error(`Connector catalog response was invalid. ${CALL_FAILED}`);
    return payload.actions.flatMap((item) => {
      const action = record(item);
      return action && typeof action.service === "string" ? [action] : [];
    });
  }

  async function accounts(auth: MemberAuth, provider?: string, scope?: "personal" | "team") {
    const { orgId, userId } = await requireMember(auth);
    const audience = await connectorAudience(auth, scope);
    return listConnectionAccounts(orgId, provider, audience === "direct" ? userId : null);
  }

  async function isTeamAdmin(auth: MemberAuth): Promise<boolean> {
    const scope = await requireMember(auth);
    if (!scope.userId || !scope.memberId) return false;
    const member = await db.query.member.findFirst({
      where: { id: scope.memberId, organizationId: scope.orgId, userId: scope.userId },
      columns: { role: true },
    }).then((row) => row ?? null);
    return Boolean(member && isOrgAdminRole(member.role));
  }

  async function resolveDisconnectTarget(auth: MemberAuth, input: z.infer<typeof disconnectInput>) {
    if (auth.current?.attributes.scheduledOccurrenceId) {
      return { ok: false as const, reason: "Disconnecting accounts is not allowed in scheduled tasks." };
    }
    const scope = await requireMember(auth);
    if (!scope.userId || !scope.memberId) {
      return { ok: false as const, reason: "A linked member's chat is required to disconnect an account." };
    }
    const member = await db.query.member.findFirst({
      where: { id: scope.memberId, organizationId: scope.orgId, userId: scope.userId },
      columns: { role: true },
    }).then((row) => row ?? null);
    if (!member) {
      return { ok: false as const, reason: "Only current team members can disconnect an account." };
    }
    const visible = (await accounts(auth, input.service, input.scope))
      .filter((item) => !input.scope || item.scope === input.scope);
    if (!visible.length) {
      return { ok: false as const, reason: `No connected ${input.service} account was found.` };
    }
    if (!input.account || !input.scope) {
      return {
        ok: false as const,
        reason: `Pass both account and scope explicitly before asking to disconnect. Available accounts: ${JSON.stringify(accountViews(visible))}`,
      };
    }
    const exact = visible.filter((item) => item.label === input.account);
    const named = input.account.toLowerCase();
    const matches = exact.length ? exact : visible.filter((item) => item.label.toLowerCase() === named);
    if (matches.length !== 1) {
      return {
        ok: false as const,
        reason: `Select the exact account by name and scope before disconnecting. Available accounts: ${JSON.stringify(accountViews(visible))}`,
      };
    }
    const [target] = matches;
    if (target.scope === "team" && !isOrgAdminRole(member.role)) {
      return {
        ok: false as const,
        reason: `Only a team admin can disconnect the team ${input.service} account "${target.label}".`,
      };
    }
    return {
      ok: true as const,
      actor: { organizationId: scope.orgId, userId: scope.userId, role: member.role },
      target,
    };
  }

  async function serviceName(id: string, signal: AbortSignal) {
    try {
      return (await team.getService(id, { signal })).displayName || id;
    } catch (error) {
      logOomolFailure(error, orgId, signal);
      return id;
    }
  }

  async function inspectConnectable(orgId: string, id: string, signal: AbortSignal): Promise<{
    displayName: string;
    mode: "oauth" | "web_only" | "unsupported";
  }> {
    let detail;
    try {
      detail = await team.getService(id, { signal });
    } catch (error) {
      logOomolFailure(error, orgId, signal);
      if (error instanceof OomolConnectorError && error.status === 404) {
        return { displayName: id, mode: "unsupported" };
      }
      // Transient catalog lookup failure: fall back to the connect page's own check.
      return { displayName: id, mode: "oauth" };
    }
    const displayName = detail.displayName || id;
    let hasOAuthApp = deploymentOAuthApp(detail, env) !== null;
    if (!hasOAuthApp && detail.authTypes.includes("oauth2") && !connectModes(detail).includes("oauth") && project) {
      try {
        const configs = await project.listProviderConfigs({ signal });
        hasOAuthApp = Boolean(findOrganizationOAuthConfig(configs, orgId, id));
      } catch (error) {
        logOomolFailure(error, orgId, signal);
        // Without provider configs, fall through to catalog-only eligibility.
      }
    }
    return { displayName, mode: resolveChatConnectMode(detail, hasOAuthApp) };
  }

  /**
   * Show the requester a private sign-in link and wait for it. Returns the connected row's ID once /connect/callback
   * resumes the turn; eve fails the call instead for scheduled turns and for a sign-in that is cancelled or declined.
   */
  /** Why this chat cannot show a sign-in link, or null when it can. */
  function chatConnectBlocked(ctx: ToolContext): string | null {
    const current = ctx.session.auth.current;
    // Nobody is there to open a link in a scheduled run.
    if (current?.attributes.scheduledOccurrenceId) {
      return "No account is available for this scheduled task. Ask the person to connect one from their own chat or Integrations, then run it again.";
    }
    if (!current || current.principalType !== "user" || !CHAT_CONNECT_CHANNELS.has(current.authenticator)) {
      return "Connecting an account is not available in this chat. Ask the person to connect it on the Integrations page.";
    }
    return null;
  }

  async function connectFromChat(
    ctx: ToolContext,
    target: { service: string; scope: "personal" | "team"; connectionId?: string },
    chatLocale?: Locale,
  ) {
    await connectorAudience(ctx.session.auth, target.scope);
    const blocked = chatConnectBlocked(ctx);
    if (blocked) throw new Error(blocked);
    const { orgId, userId, memberId } = await requireMember(ctx.session.auth);
    if (!userId || !memberId) throw new Error("No account is available in this scope. Ask the person to connect one from their own chat or Integrations.");
    const { displayName, mode } = await inspectConnectable(orgId, target.service, ctx.abortSignal);
    if (mode === "web_only") {
      const path = `/connector/${encodeURIComponent(target.service)}`;
      const base = appBaseURL(env);
      const url = base ? new URL(path, base).href : path;
      throw new Error(
        `Cannot connect ${displayName} from a chat link because it requires setup on the web console (such as an API key, credentials, or a team OAuth app). Ask the user to set up and connect ${displayName} on the Integrations page (${url}), then try again.`,
      );
    }
    if (mode === "unsupported") {
      throw new Error(
        `${displayName} (${target.service}) is not supported for connection yet and is not available on the Integrations page. Do not send the user to the Integrations page to look for it; let them know it cannot be connected yet and suggest a supported alternative if one fits.`,
      );
    }
    const full: ConnectTarget = {
      orgId, userId, memberId, ...target,
      serviceName: displayName,
      locale: chatLocale ?? await memberLocale(userId),
      callId: ctx.callId,
    };
    const { token } = await ctx.getToken(connectorSignIn(full), { authKey: connectAuthKey(full), displayName: full.serviceName });
    const connected = (await accounts(ctx.session.auth, target.service)).find((account) => account.id === token);
    if (!connected) throw new Error("The sign-in finished, but the account is not available. Ask the user to try connecting again.");
    return connected;
  }

  async function dispatchAction(input: z.infer<typeof execution>, ctx: ToolContext, account: ConnectionAccount,
    operationType: string, signedIn = false): Promise<ActionResult | ActionFailedResult> {
    if (!project) throw new Error("Connector execution credentials are missing. The action could not run.");
    const { connectedAccountId, providerConfigId } = account;
    if (!connectedAccountId || !providerConfigId) throw new Error("Reconnect the account before running this action.");
    try {
      const output = await project.execute({
        actionId: input.actionId,
        userId: account.subjectId,
        connectedAccountId,
        providerConfigId,
        input: input.input ?? {},
      }, { signal: ctx.abortSignal });
      return { ok: true, service: account.provider, account: account.label, operationType, result: { output } };
    } catch (error) {
      logOomolFailure(error, memberScope(ctx.session.auth)?.orgId, ctx.abortSignal);
      try {
        if (error instanceof OomolConnectorError) {
          if (["credential_expired", "connected_account_not_found"].includes(error.errorCode)) {
            // Only the call that moves the account to expired emails about it.
            if (await markConnectionExpired({ id: account.id, connectedAccountId }).catch(() => false)) {
              await notifyConnectorExpired(account.id);
            }
            throw new Error("This account's sign-in expired. Retry once to send the user a link to reconnect it.");
          }
          if (operationType !== "read" && ["timeout", "network", "proxy_upstream_timeout", "response_too_large", "invalid_response"].includes(error.errorCode)) {
            throw new Error(WRITE_UNKNOWN);
          }
          if (error.detail && error.errorCode !== "timeout" && error.errorCode !== "proxy_upstream_timeout") {
            return { ok: false, status: "action_failed", service: account.provider, account: account.label,
              error: publicErrorCode(error.errorCode), httpStatus: error.status, detail: error.detail };
          }
        }
        connectorFailure(error);
      } catch (failure) {
        // Right after a sign-in in this call, eve would label a thrown error a failed sign-in in the chat's public status.
        if (signedIn && failure instanceof Error) {
          return { ok: false, status: "action_failed", service: account.provider, account: account.label, error: failure.message };
        }
        throw failure;
      }
    }
  }

  async function resolveBatch(input: ConnectorBatch, ctx: Pick<ToolContext, "session" | "abortSignal">) {
    if (!project) throw new Error("Connector execution credentials are missing.");
    const { orgId, userId: memberUserId } = await requireMember(ctx.session.auth);
    // Batch pins also include the isolated session and call, and are consumed with the same principal ID.
    const userId = isExternalSlackSender(ctx.session.auth) ? orgId : memberUserId;
    if (!userId) throw new Error("A linked member's chat is required.");
    const visible = await accounts(ctx.session.auth, input.service, input.scope);
    const matches = visible.filter(a => a.scope === input.scope && a.label === input.account);
    const account = matches[0];
    if (matches.length !== 1 || account.status !== "active") {
      throw new Error("Select an active account by exact name and scope. Connect or reconnect it before requesting the batch.");
    }
    const actions = new Map<string, Record<string, unknown>>();
    for (const item of input.items) {
      let action = actions.get(item.actionId);
      if (!action) {
        const found = await getAction(item.actionId, ctx.abortSignal);
        if (found.provider !== input.service) throw new Error("Every batch item must use the selected service.");
        action = found.action;
        actions.set(item.actionId, action);
      }
      if (!outgoingConnectorAction(action, item.actionId, item.input)) {
        throw new Error("Only outgoing connector writes can be sent together.");
      }
    }
    return { account, orgId, userId, actions };
  }

  return {
    connector_search_actions: defineTool({
      description: "Find connector actions by keyword and see the personal and team accounts available to you. An action on a service with no account sends the user a sign-in link when it runs.",
      inputSchema: z.object({ q: z.string().trim().min(1).max(200), service: service.optional(), limit: z.number().int().min(1).max(20).optional() }),
      toModelOutput: projectOutput,
      async execute(input, ctx) {
        const visible = await accounts(ctx.session.auth, input.service);
        const found = actionsFrom(await catalog("connector_search_actions", input, ctx.abortSignal));
        return { actions: found.map((action) => {
          const matches = visible.filter((account) => account.provider === action.service);
          return { ...action, connected: matches.some(({ status }) => status === "active"), accounts: accountViews(matches) };
        }) };
      },
    }),
    connector_list_actions: defineTool({
      description: "List connector actions for a service.",
      inputSchema: z.object({ service }),
      toModelOutput: projectOutput,
      async execute(input, ctx) {
        await requireMember(ctx.session.auth);
        await requireTeamAudience(ctx.session.auth);
        return { actions: actionsFrom(await catalog("connector_list_actions", input, ctx.abortSignal)) };
      },
    }),
    connector_get_action: defineTool({
      description: "Read an action's full connector schema and operation type before executing it.",
      inputSchema: z.object({ actionId }),
      toModelOutput: projectOutput,
      async execute(input, ctx) {
        await requireMember(ctx.session.auth);
        await requireTeamAudience(ctx.session.auth);
        const { action } = await getAction(input.actionId, ctx.abortSignal);
        return { action };
      },
    }),
    connector_execute_action: defineTool({
      description: "Execute a discovered action. Pass the exact account name if multiple accounts are available. Use scope when the user specifies personal or team or when names overlap. Ask which account if unsure. If no account is connected yet and the requester is a team admin who did not specify personal or team, ask first with ask_question (personal vs team) and then pass scope explicitly. Outgoing and destructive actions wait for the user's approval. Pass language (the language the person is writing in) so a sign-in link, if one is needed, reads like the chat.",
      inputSchema: execution,
      toModelOutput: externalOutput<ActionResult | FailedResult>({
        session, folder: "connectors",
        metadata: (output) => output.ok
          ? { ok: output.ok, service: output.service, account: output.account, operationType: output.operationType }
          : output,
        summarize: (output) => output.ok ? summarizeResult(output.result.output) : {},
      }),
      approval: {
        async request({ session, toolInput, abortSignal, callId }) {
          const input = parseToolInput(execution, toolInput);
          await connectorAudience(session.auth, input.scope);
          const { action } = await getAction(input.actionId, abortSignal);
          if (!connectorNeedsApproval(action, input.actionId, input.input)) return "not-applicable";
          const decision = needsUserApproval(session.auth);
          if (decision !== "user-approval") return decision;
          const language = await approvalLocale(input.language, session.auth);
          try {
            approvalPrompts.set(callId, singlePrompt({ ...input, language }, session.auth.current?.authenticator, action));
          } catch (error) {
            return { type: "denied", reason: (error as Error).message };
          }
          return decision;
        },
        prompt: ({ input, callId }) => approvalPrompts.get(callId) ?? singlePrompt(input, channel),
      },
      async execute(input, ctx): Promise<ActionResult | FailedResult> {
        const audience = await connectorAudience(ctx.session.auth, input.scope);
        const { action, provider } = await getAction(input.actionId, ctx.abortSignal);
        const operationType = action.operationType;
        if (operationType !== "read" && operationType !== "write" && operationType !== "destructive") {
          throw new Error("The connector did not identify the action's operation type.");
        }
        if (connectorNeedsApproval(action, input.actionId, input.input)) {
          const approval = needsUserApproval(ctx.session.auth);
          if (typeof approval === "object") throw new Error(approval.reason);
          if (!ctx.approval) throw new Error("The connector action requires approval.");
        }
        const visible = (await accounts(ctx.session.auth, provider)).filter((account) => !input.scope || account.scope === input.scope);
        const exact = visible.filter((account) => account.label === input.account);
        const named = input.account?.toLowerCase();
        const matches = named && !exact.length ? visible.filter((account) => account.label.toLowerCase() === named) : named ? exact : visible;
        let account: ConnectionAccount;
        let signedIn = false;
        if (!visible.length) {
          if (audience === "direct" && !input.scope && !chatConnectBlocked(ctx) && await isTeamAdmin(ctx.session.auth)) {
            return {
              ok: false,
              status: "scope_required",
              service: provider,
              error: `The requester is a team admin and no ${provider} account is connected yet. Call ask_question in the user's language with two neutral options (personal vs team; do not mark either option as recommended, and describe only who uses it—only yourself vs shared with the team—without mentioning admin permission) before calling connector_connect or connector_execute_action again with scope: "personal" or scope: "team".`,
            };
          }
          // No account yet: connect one in this chat, personal unless the user asked for the team's.
          account = await connectFromChat(ctx, { service: provider, scope: input.scope ?? (audience === "direct" ? "personal" : "team") }, input.language);
          signedIn = true;
        } else {
          if (matches.length !== 1) {
            throw new Error(`Select a connected account by name and scope. Available accounts: ${JSON.stringify(accountViews(visible))}`);
          }
          account = matches[0];
          // Resumed after a sign-in this call started: the account is in the database now, but it was just connected.
          if (account.status !== "expired" && !chatConnectBlocked(ctx)) {
            const keys = [
              { service: provider, scope: account.scope, callId: ctx.callId },
              { service: provider, scope: account.scope, connectionId: account.id, callId: ctx.callId },
            ];
            for (const key of keys) {
              if ((await finishedSignIn(ctx.getToken.bind(ctx), key)) === account.id) signedIn = true;
            }
          }
          if (account.status === "expired") {
            account = await connectFromChat(ctx, { service: provider, scope: account.scope, connectionId: account.id }, input.language);
            signedIn = true;
          }
        }
        if (account.status === "reconnecting") throw new Error("This account is being reconnected. Finish the sign-in already in progress.");
        if (account.status !== "active" || !account.connectedAccountId || !account.providerConfigId) {
          throw new Error("This account's sign-in expired. Ask the user to connect it again.");
        }
        return dispatchAction(input, ctx, account, operationType, signedIn);
      },
    }),
    connector_execute_batch: defineTool({
      description: "Request one native approval for 2–20 outgoing connector actions on the same connected service, account and scope. " +
        "Pass the final actionId and actual provider input for every item, including recipients and content. " +
        "The member selects items on the approval card. Report sent, declined and failed items separately. Never resend declined items. Call this directly when the batch is ready; use connector_execute_action for one item.",
      inputSchema: connectorBatch,
      toModelOutput: externalOutput<{ ok: boolean; results: { index: number; ok: boolean; error?: string; status?: string }[] }>({
        session, folder: "connectors",
        metadata: ({ ok, results }) => ({ ok, outcomes: results.map(({ index, ok, error, status }) => ({ index, ok, error, status })) }),
      }),
      approval: {
        async request(ctx) {
          const decision = needsUserApproval(ctx.session.auth);
          if (typeof decision === "object") return decision;
          try {
            const input = parseToolInput(connectorBatch, ctx.toolInput);
            const { account, orgId, userId, actions } = await resolveBatch(input, ctx);
            const language = await approvalLocale(input.language, ctx.session.auth);
            const prompt = batchPrompt({ ...input, language }, ctx.session.auth.current?.authenticator, actions);
            approvalPrompts.set(ctx.callId, prompt);
            await rememberConnectorTarget("connector-batch-target", orgId, userId, JSON.stringify([ctx.session.id, ctx.callId]), batchFingerprint(input, account));
            return decision;
          } catch (error) {
            return { type: "denied", reason: (error as Error).message };
          }
        },
        async response(ctx) {
          const member = sameMemberConnectorResponder(ctx);
          if (member.status !== "allowed") return member;
          const principal = ctx.request.principal!;
          const orgId = principal.attributes.orgId;
          if (typeof orgId !== "string") return { status: "rejected", reason: "A linked member is required." };
          const key = JSON.stringify([ctx.session.id, ctx.request.callId]);
          if (ctx.response.decision === "deny") {
            await consumeConnectorTarget("connector-batch-target", orgId, principal.principalId, key);
          } else {
            const attrs = ctx.response.principal.attributes;
            const items = parseToolInput(connectorBatch, ctx.request.toolInput).items;
            const indices = selectedIndices(attrs.batchSelection, items.length);
            if (!indices?.length || attrs.batchInteraction !== ctx.request.interactionId) {
              return { status: "rejected", reason: "Choose the items on this approval first." };
            }
            if (!await approveBatchTarget(orgId, principal.principalId, key, indices.join(","))) {
              return { status: "rejected", reason: "This batch approval is no longer available. Request a fresh review." };
            }
          }
          return member;
        },
        prompt: ({ input, callId }) => approvalPrompts.get(callId) ?? batchPrompt(input, channel),
      },
      async execute(raw, ctx) {
        const decision = needsUserApproval(ctx.session.auth);
        if (typeof decision === "object") throw new Error(decision.reason);
        if (!ctx.approval) throw new Error("The connector batch requires approval.");
        const input = parseToolInput(connectorBatch, raw);
        const { account, orgId, userId, actions } = await resolveBatch(input, ctx);
        const pinned = await consumeConnectorTarget("connector-batch-target", orgId, userId, JSON.stringify([ctx.session.id, ctx.callId]));
        const prefix = "approved:" + batchFingerprint(input, account);
        // Already-approved batches from before selectable cards authorized the complete original list.
        const indices = pinned === prefix ? selectedIndices("ALL", input.items.length)
          : pinned?.startsWith(prefix + ":") ? selectedIndices(pinned.slice(prefix.length + 1), input.items.length) : null;
        if (!indices?.length) {
          throw new Error("The approval is missing, was used, or no longer matches this batch and account. Check existing results before requesting new approval.");
        }
        const results = [];
        for (const [index, item] of input.items.entries()) {
          if (!indices.includes(index + 1)) {
            results.push({ index: index + 1, actionId: item.actionId, ok: false, status: "declined" });
            continue;
          }
          if (ctx.abortSignal.aborted) {
            results.push({ index: index + 1, actionId: item.actionId, ok: false, status: "not_started" });
            continue;
          }
          try {
            const result = await dispatchAction(item, ctx, account, String(actions.get(item.actionId)!.operationType));
            const outcome = result.ok ? { ok: true } : { ok: false, error: result.error, detail: result.detail, httpStatus: result.httpStatus };
            results.push({ index: index + 1, actionId: item.actionId, ...outcome });
          } catch (error) {
            results.push({ index: index + 1, actionId: item.actionId, ok: false, error: (error as Error).message });
          }
        }
        return { ok: results.every(item => item.ok || item.status === "declined"), results };
      },
    }),
    connector_connect: defineTool({
      description: "Connect or reconnect a connector account from this chat when the user asks to. The user gets a private sign-in link and this call waits for it. " +
        "Pass account to reconnect an existing account by name. For regular members, personal is the default scope. " +
        "When the requester is a team admin and did not specify personal or team, ask first with ask_question (personal vs team) and then pass scope explicitly. " +
        "Set another to add a second account when one is already connected. Pass language (the language the person is writing in).",
      inputSchema: connectInput,
      async execute(input, ctx) {
        const audience = await connectorAudience(ctx.session.auth, input.scope);
        const visible = (await accounts(ctx.session.auth, input.service)).filter((account) => !input.scope || account.scope === input.scope);
        let account: ConnectionAccount;
        if (input.account) {
          const named = input.account.toLowerCase();
          const matches = visible.filter((item) => item.label === input.account || item.label.toLowerCase() === named);
          if (matches.length !== 1) {
            throw new Error(visible.length
              ? `Select an account by name and scope. Available accounts: ${JSON.stringify(accountViews(visible))}`
              : "Select an account by name and scope.");
          }
          const [existing] = matches;
          if (existing.status === "reconnecting") throw new Error("This account is being reconnected. Finish the sign-in already in progress.");
          account = await connectFromChat(ctx, { service: input.service, scope: existing.scope, connectionId: existing.id }, input.language);
        } else {
          if (audience === "direct" && !input.scope && !chatConnectBlocked(ctx) && await isTeamAdmin(ctx.session.auth)) {
            return {
              ok: false as const,
              status: "scope_required" as const,
              service: input.service,
              ...(visible.length ? { existingAccounts: accountViews(visible) } : {}),
              message: `The requester is a team admin and did not specify whether to connect ${input.service} for their personal account or for the team. Call ask_question in the user's language with two neutral options (personal vs team; do not mark either option as recommended, and describe only who uses it—only yourself vs shared with the team—without mentioning admin permission) before calling connector_connect again with scope: "personal" or scope: "team".`,
            };
          }
          const scope = input.scope ?? (audience === "direct" ? "personal" : "team");
          const connected = visible.filter((item) => item.scope === scope && item.status !== "expired");
          if (connected.length && !input.another) {
            // Resumed after the sign-in this call started: report the account it connected, and let eve settle that sign-in.
            const finished = chatConnectBlocked(ctx) ? null : await finishedSignIn(ctx.getToken.bind(ctx), { service: input.service, scope, callId: ctx.callId });
            const fresh = finished ? connected.find((item) => item.id === finished) : undefined;
            if (fresh) {
              return {
                ok: true,
                status: "connected",
                service: input.service,
                account: fresh.label,
                scope: fresh.scope,
              };
            }
            return { ok: true, status: "already_connected", service: input.service, accounts: accountViews(connected) };
          }
          account = await connectFromChat(ctx, { service: input.service, scope }, input.language);
        }
        return {
          ok: true,
          status: account.status === "active" ? "connected" : account.status,
          service: input.service,
          account: account.label,
          scope: account.scope,
        };
      },
    }),
    ...(!options?.scheduled ? {
      connector_disconnect: defineTool({
        description: "Disconnect a connected third-party integration account (for example Linear or Gmail) when the user explicitly asks to. " +
          "Always pass the exact account name and scope (personal or team). Always asks the requester to confirm first, showing the service, account name and scope. " +
          "Members can disconnect only their own personal accounts; only team admins can disconnect team accounts. " +
          "Pass language (the language the person is writing in). Do not use this for chat apps like Telegram or Slack. " +
          "If an earlier disconnect approval was withdrawn, ignored, or denied, never call this tool again unless the user explicitly asks to disconnect again.",
        inputSchema: disconnectInput,
        approval: {
          async request({ toolInput, session, abortSignal, callId }) {
            try {
              const input = parseToolInput(disconnectInput, toolInput);
              if (!project) return { type: "denied", reason: "Connector execution credentials are missing. The account could not be disconnected." };
              const resolved = await resolveDisconnectTarget(session.auth, input);
              if (!resolved.ok) return { type: "denied", reason: resolved.reason };
              const [displayName, locale] = await Promise.all([
                serviceName(input.service, abortSignal),
                input.language ? Promise.resolve(input.language) : memberLocale(resolved.actor.userId),
              ]);
              if (callId) {
                await rememberConnectorTarget("connector-disconnect-target", resolved.actor.organizationId, resolved.actor.userId, callId, resolved.target.id);
              }
              disconnectPreviews.set(disconnectPreviewKey(input), {
                displayName,
                account: resolved.target.label,
                scope: resolved.target.scope,
                locale,
              });
              return needsUserApproval(session.auth);
            } catch (error) {
              return { type: "denied", reason: (error as Error).message };
            }
          },
          response: sameMemberConnectorResponder,
          prompt({ input }) {
            const cached = disconnectPreviews.get(disconnectPreviewKey(input));
            if (cached) return disconnectPrompt(cached);
            return disconnectPrompt({
              displayName: input.service,
              account: input.account ?? input.service,
              scope: input.scope ?? "personal",
              locale: input.language ?? "en",
            });
          },
        },
        async execute(input, ctx) {
          if (!ctx.approval) throw new Error("Disconnecting a connector account requires user confirmation.");
          const resolved = await resolveDisconnectTarget(ctx.session.auth, input);
          if (!resolved.ok) throw new Error(resolved.reason);
          const pinnedId = ctx.callId
            ? await consumeConnectorTarget("connector-disconnect-target", resolved.actor.organizationId, resolved.actor.userId, ctx.callId)
            : null;
          if (pinnedId && pinnedId !== resolved.target.id) {
            throw new Error(`The ${input.service} account "${resolved.target.label}" changed while waiting for confirmation and was not disconnected.`);
          }
          const targetId = pinnedId ?? resolved.target.id;
          const result = await disconnectConnectorAccount(resolved.actor, input.service, targetId, project);
          if (!result.ok) {
            if (result.error === "forbidden_role") {
              throw new Error(`Only a team admin can disconnect the team ${input.service} account "${resolved.target.label}".`);
            }
            if (result.error === "not_found") {
              throw new Error(`The ${input.service} account "${resolved.target.label}" is already disconnected.`);
            }
            if (result.error === "connection_changed") {
              throw new Error(`The ${input.service} account "${resolved.target.label}" changed while disconnecting. Please check and try again.`);
            }
            throw new Error(`Could not disconnect ${input.service} (${result.error}).`);
          }
          captureConversion("waka_connector_disconnected", resolved.actor.userId, undefined, {
            org_id: resolved.actor.organizationId, connector: input.service, source: "agent",
          });
          return {
            ok: true,
            status: "disconnected",
            service: input.service,
            serviceName: await serviceName(input.service, ctx.abortSignal),
            account: resolved.target.label,
            scope: resolved.target.scope,
          };
        },
      }),
    } : {}),
  };
}

export default defineDynamic(async (ctx) => memberScope(ctx.session.auth) && (await turnChatAudience(ctx)).teamAllowed
  ? connectorTools(process.env, ctx.session, { scheduled: Boolean(ctx.session.auth.current?.attributes.scheduledOccurrenceId) })
  : null);
