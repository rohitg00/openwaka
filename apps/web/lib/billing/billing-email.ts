import { db } from "@waka/db";
import { readCreditUsd, type CreditUsageAlert } from "@waka/db/credits";

import { appBaseURL } from "../auth/origin";
import { isPlaceholderEmail } from "../auth/placeholder-email";
import { formatCredits } from "../credits";
import { emailSenderFromEnv } from "../email";
import { renderEmailHtml } from "../email-layout";
import { emailLocale, type Locale } from "../locale";

const messages = {
  en: {
    subjects: { 70: "Waka credits: 70% used", 90: "Waka credits: 90% used", 100: "Your Waka team is out of credits" },
    remaining: (team: string, amount: string) => `${team} has ${amount} Waka credits remaining.`,
    billing: "View billing",
    limitSubjects: { 80: "80% of your automatic top-up budget used", 100: "Automatic top-up has reached its billing-period limit" },
    limitBodies: {
      80: (team: string) => `${team} has spent at least 80% of its automatic top-up limit this billing period.`,
      100: (team: string) => `The next pack would exceed the limit for ${team}. Automatic top-ups are paused until the next billing period unless you raise the limit.`,
    },
    reminderSubject: "Waka top-up reminder",
    reminderBody: (team: string) => `${team} is low on Waka credits. Pay the Pix invoice to add credits.`,
    renewalSubject: "Waka plan payment failed",
    renewalBody: (team: string) => `The renewal payment for ${team} failed. Pay the invoice within 7 days to keep your new plan credits.`,
    autoSubject: "Waka automatic top-up paused",
    autoBody: (team: string) => `The automatic top-up for ${team} could not be charged and has been turned off.`,
    invoice: "Pay the Stripe invoice",
    askSubject: (name: string) => `${name} asks for more Waka credits`,
    askBody: (name: string, team: string) => `${name} asked an admin of ${team} to add Waka credits.`,
    reason: (team: string) => `You received this because you are an admin of ${team}.`,
  },
  zh: {
    subjects: { 70: "Waka 积分已使用 70%", 90: "Waka 积分已使用 90%", 100: "你的团队已用完 Waka 积分" },
    remaining: (team: string, amount: string) => `${team} 的 Waka 积分还剩 ${amount}。`,
    billing: "查看积分",
    limitSubjects: { 80: "自动充值预算已用到 80%", 100: "自动充值已达本账单周期上限" },
    limitBodies: {
      80: (team: string) => `${team} 本账单周期的自动充值支出已达到预算的 80% 或以上。`,
      100: (team: string) => `${team} 再买一个积分包就会超出上限。自动充值暂停至下个账单周期，你也可以调高上限。`,
    },
    reminderSubject: "Waka 充值提醒",
    reminderBody: (team: string) => `${team} 的 Waka 积分即将用完。请支付 Pix 发票充值。`,
    renewalSubject: "Waka 套餐续费失败",
    renewalBody: (team: string) => `${team} 的套餐续费失败。请在 7 天内支付发票以保留本期套餐积分。`,
    autoSubject: "Waka 自动充值已关闭",
    autoBody: (team: string) => `${team} 的自动充值扣款失败，自动充值已关闭。`,
    invoice: "支付 Stripe 发票",
    askSubject: (name: string) => `${name} 请你补充 Waka 积分`,
    askBody: (name: string, team: string) => `${name} 请 ${team} 的管理员补充 Waka 积分。`,
    reason: (team: string) => `你收到这封邮件，是因为你是 ${team} 的管理员。`,
  },
  "pt-BR": {
    subjects: { 70: "Créditos Waka: 70% usados", 90: "Créditos Waka: 90% usados", 100: "Sua equipe está sem créditos Waka" },
    remaining: (team: string, amount: string) => `${team} tem ${amount} créditos Waka restantes.`,
    billing: "Ver cobrança",
    limitSubjects: { 80: "80% do orçamento de recargas automáticas utilizado", 100: "Limite de recargas automáticas atingido neste período" },
    limitBodies: {
      80: (team: string) => `A equipe ${team} já usou pelo menos 80% do limite de recargas automáticas deste período de cobrança.`,
      100: (team: string) => `O próximo pacote ultrapassaria o limite de ${team}. As recargas automáticas ficam pausadas até o próximo período, a menos que você aumente o limite.`,
    },
    reminderSubject: "Lembrete de recarga do Waka",
    reminderBody: (team: string) => `Os créditos Waka de ${team} estão acabando. Pague a fatura via Pix para adicionar créditos.`,
    renewalSubject: "Falha no pagamento do plano do Waka",
    renewalBody: (team: string) => `A renovação do plano de ${team} falhou. Pague a fatura em até 7 dias para manter os créditos do novo período.`,
    autoSubject: "Recarga automática do Waka pausada",
    autoBody: (team: string) => `O pagamento da recarga automática de ${team} falhou e a recarga automática foi desativada.`,
    invoice: "Pagar a fatura da Stripe",
    askSubject: (name: string) => `${name} pediu mais créditos Waka`,
    askBody: (name: string, team: string) => `${name} pediu a um administrador de ${team} para adicionar créditos Waka.`,
    reason: (team: string) => `Você recebeu este e-mail porque é administrador de ${team}.`,
  },
  de: {
    subjects: { 70: "Waka-Guthaben: 70 % verbraucht", 90: "Waka-Guthaben: 90 % verbraucht", 100: "Ihrem Waka-Team ist das Guthaben ausgegangen" },
    remaining: (team: string, amount: string) => `${team} hat noch ${amount} Waka-Credits.`,
    billing: "Abrechnung ansehen",
    limitSubjects: { 80: "80 % des Budgets für automatisches Aufladen verbraucht", 100: "Automatisches Aufladen hat das Limit des Abrechnungszeitraums erreicht" },
    limitBodies: {
      80: (team: string) => `${team} hat in diesem Abrechnungszeitraum mindestens 80 % des Limits für automatisches Aufladen ausgegeben.`,
      100: (team: string) => `Das nächste Paket würde das Limit von ${team} überschreiten. Automatisches Aufladen ist bis zum nächsten Abrechnungszeitraum pausiert, sofern Sie das Limit nicht erhöhen.`,
    },
    reminderSubject: "Waka-Erinnerung zum Aufladen",
    reminderBody: (team: string) => `${team} hat nur noch wenig Waka-Guthaben. Bezahlen Sie die Pix-Rechnung, um Guthaben aufzuladen.`,
    renewalSubject: "Zahlung für den Waka-Tarif fehlgeschlagen",
    renewalBody: (team: string) => `Die Verlängerungszahlung für ${team} ist fehlgeschlagen. Bezahlen Sie die Rechnung innerhalb von 7 Tagen, um Ihre neuen Tarif-Credits für diesen Abrechnungszeitraum zu behalten.`,
    autoSubject: "Automatisches Aufladen bei Waka pausiert",
    autoBody: (team: string) => `Die Abbuchung für das automatische Aufladen von ${team} ist fehlgeschlagen. Das automatische Aufladen wurde ausgeschaltet.`,
    invoice: "Stripe-Rechnung bezahlen",
    askSubject: (name: string) => `${name} bittet um weiteres Waka-Guthaben`,
    askBody: (name: string, team: string) => `${name} hat einen Admin von ${team} gebeten, Waka-Guthaben aufzuladen.`,
    reason: (team: string) => `Sie erhalten diese E-Mail, weil Sie Admin von ${team} sind.`,
  },
} as const;

const MAX_BILLING_EMAIL_ADMINS = 5;

/** Billing emails use their subject as the heading, one line of detail and a button. */
function billingHtml(locale: Locale, subject: string, line: string, action: { label: string; url: string }, reason: string) {
  return renderEmailHtml({ locale, subject, preheader: line, title: [subject], paragraphs: [line], action, reason });
}

async function billingAdminRecipients(organizationId: string) {
  const org = await db.query.organization
    .findFirst({
      where: { id: organizationId },
      columns: { name: true },
      with: {
        members: {
          where: { role: "admin", user: { emailVerified: true } },
          orderBy: { createdAt: "asc", id: "asc" },
          columns: {},
          with: { user: { columns: { name: true, email: true, locale: true } } },
        },
      },
    })
    .then((row) => row ?? null);
  if (!org) return null;
  const recipients = org.members
    .filter(({ user }) => !isPlaceholderEmail(user.email))
    .slice(0, MAX_BILLING_EMAIL_ADMINS);
  return { name: org.name, recipients };
}

export async function emailBillingAdmins(organizationId: string, notice: CreditUsageAlert | { limitLevel: 80 | 100 } | { invoiceUrl: string; kind?: "automatic" | "reminder" | "renewal" }) {
  const send = await emailSenderFromEnv();
  if (!send) return;
  const org = await billingAdminRecipients(organizationId);
  if (!org) return;
  await Promise.all(org.recipients.map(async ({ user }) => {
    const locale = emailLocale(user.locale);
    const copy = messages[locale];
    const { subject, line, url, label } = "invoiceUrl" in notice ? {
      subject: notice.kind === "reminder" ? copy.reminderSubject : notice.kind === "renewal" ? copy.renewalSubject : copy.autoSubject,
      line: (notice.kind === "reminder" ? copy.reminderBody : notice.kind === "renewal" ? copy.renewalBody : copy.autoBody)(org.name),
      url: notice.invoiceUrl,
      label: copy.invoice,
    } : {
      subject: "limitLevel" in notice ? copy.limitSubjects[notice.limitLevel] : copy.subjects[notice.level],
      line: "limitLevel" in notice ? copy.limitBodies[notice.limitLevel](org.name) : copy.remaining(org.name, formatCredits(notice.remainingMicros, locale, readCreditUsd())),
      url: new URL("/billing", appBaseURL()).href,
      label: copy.billing,
    };
    try {
      await send({
        to: user.email, subject, text: `${line}\n\n${label}: ${url}`,
        html: billingHtml(locale, subject, line, { label, url }, copy.reason(org.name)),
      });
    } catch {
      console.error("[billing] Failed to send billing email", organizationId);
    }
  }));
}

/**
 * A member's request for more credits, sent to up to five of the team's earliest verified admins. Returns how many
 * admins it was sent to and the name (or email) of each admin that received it, or null without email.
 */
export async function emailCreditRequest(organizationId: string, requester: string): Promise<{ recipients: number; admins: string[] } | null> {
  const send = await emailSenderFromEnv();
  if (!send) return null;
  const org = await billingAdminRecipients(organizationId);
  if (!org) return { recipients: 0, admins: [] };
  const url = new URL("/billing", appBaseURL()).href;
  const sent = await Promise.all(org.recipients.map(async ({ user }) => {
    const locale = emailLocale(user.locale);
    const copy = messages[locale];
    const line = copy.askBody(requester, org.name);
    const subject = copy.askSubject(requester);
    try {
      await send({
        to: user.email, subject, text: `${line}\n\n${copy.billing}: ${url}`,
        html: billingHtml(locale, subject, line, { label: copy.billing, url }, copy.reason(org.name)),
      });
      return user.name.trim() || user.email;
    } catch {
      console.error("[billing] Failed to send a credit request", organizationId);
      return null;
    }
  }));
  return { recipients: org.recipients.length, admins: sent.filter((name): name is string => name !== null) };
}
