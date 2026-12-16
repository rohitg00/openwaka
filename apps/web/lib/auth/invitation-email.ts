import { emailSenderFromEnv, type EmailMessage, type EmailSender } from "../email";
import { renderEmailHtml } from "../email-layout";
import type { Locale } from "../locale";
import { appBaseURL } from "./origin";

export type InvitationEmailInput = {
  id: string;
  email: string;
  role: string;
  organizationName: string;
  inviterName: string;
  inviterEmail: string;
  /** Invitation email language from the inviter's account (see sendInvitationEmail in auth.ts). */
  locale: Locale;
};

type Deps = {
  sender: EmailSender | null;
  baseURL: string | undefined;
  log: (line: string) => void;
};

/**
 * Better Auth calls this after writing the invitation. A delivery failure leaves the invitation usable and admins
 * can copy /invite/{id} from Members.
 * Log only the invitation ID to keep email addresses out of logs.
 */
export async function sendInvitationEmail(input: InvitationEmailInput, deps?: Partial<Deps>): Promise<"sent" | "skipped" | "failed"> {
  const sender = deps && "sender" in deps ? (deps.sender ?? null) : await emailSenderFromEnv();
  const baseURL = deps && "baseURL" in deps ? deps.baseURL : appBaseURL();
  const log = deps?.log ?? ((line: string) => console.info(line));
  if (!sender || !baseURL) {
    log(`invitation email skipped id=${input.id} reason=${sender ? "no_base_url" : "email_not_configured"}`);
    return "skipped";
  }
  try {
    await sender(invitationEmail(input, baseURL));
    log(`invitation email sent id=${input.id}`);
    return "sent";
  } catch (error) {
    log(`invitation email failed id=${input.id} reason=${error instanceof Error ? error.message : "unknown"}`);
    return "failed";
  }
}

/** Write the invitation email in the given locale. Escape the user-supplied team and inviter names for HTML. */
export function invitationEmail(input: InvitationEmailInput, baseURL: string): EmailMessage {
  const link = `${baseURL.replace(/\/+$/, "")}/invite/${encodeURIComponent(input.id)}`;
  const inviter = input.inviterName.trim() ? `${input.inviterName.trim()} (${input.inviterEmail})` : input.inviterEmail;
  const org = input.organizationName.trim() || "Waka";
  const admin = input.role === "admin";
  const lines =
    input.locale === "zh"
      ? {
          subject: `${inviter} 邀请你加入 Waka 上的团队「${org}」`,
          invite: (who: string, team: string) => `${who} 邀请你以${admin ? "管理员" : "成员"}身份加入 Waka 上的团队「${team}」。`,
          signIn: (email: string) => `用 ${email} 登录 Waka 后打开下面的链接接受邀请：`,
          title: (team: string) => ["加入", { accent: `「${team}」` }],
          action: "接受邀请",
          reason: "你收到这封邮件，是因为团队管理员邀请了这个邮箱。",
        }
      : input.locale === "pt-BR" ? {
          subject: `${inviter} convidou você para ${org} na Waka`,
          invite: (who: string, team: string) => `${who} convidou você para a equipe ${team} na Waka como ${admin ? "administrador" : "membro"}.`,
          signIn: (email: string) => `Entre na Waka com ${email} e abra este link para aceitar:`,
          title: (team: string) => ["Entre na equipe ", { accent: team }],
          action: "Aceitar convite",
          reason: "Você recebeu este e-mail porque um administrador da equipe convidou este endereço.",
        } : input.locale === "de" ? {
          subject: `${inviter} hat Sie zu ${org} auf Waka eingeladen`,
          invite: (who: string, team: string) => `${who} hat Sie als ${admin ? "Admin" : "Mitglied"} zum Team ${team} auf Waka eingeladen.`,
          signIn: (email: string) => `Melden Sie sich mit ${email} bei Waka an und öffnen Sie diesen Link, um die Einladung anzunehmen:`,
          title: (team: string) => ["Treten Sie ", { accent: team }, " bei"],
          action: "Einladung annehmen",
          reason: "Sie erhalten diese E-Mail, weil ein Admin des Teams diese Adresse eingeladen hat.",
        } : {
          subject: `${inviter} invited you to join ${org} on Waka`,
          invite: (who: string, team: string) => `${who} invited you to join ${team} on Waka as ${admin ? "an admin" : "a member"}.`,
          signIn: (email: string) => `Sign in to Waka with ${email}, then open this link to accept:`,
          title: (team: string) => ["Join ", { accent: team }],
          action: "Accept invitation",
          reason: "You received this because an admin of the team invited this address.",
        };
  const text = [lines.invite(inviter, org), lines.signIn(input.email), link].join("\n");
  const html = renderEmailHtml({
    locale: input.locale,
    subject: lines.subject,
    preheader: lines.invite(inviter, org),
    title: lines.title(org),
    paragraphs: [lines.invite(inviter, org), lines.signIn(input.email)],
    action: { label: lines.action, url: link },
    showLink: true,
    reason: lines.reason,
    baseURL,
  });
  return { to: input.email, subject: lines.subject, text, html };
}
