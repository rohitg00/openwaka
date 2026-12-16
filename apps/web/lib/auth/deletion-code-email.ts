import { emailSenderFromEnv, hasResendKey, type EmailMessage, type EmailSender } from "../email";
import { renderEmailHtml } from "../email-layout";
import type { Locale } from "../locale";
import { isPlaceholderEmail } from "./placeholder-email";

type DeletionCodeEmailInput = {
  email: string;
  code: string;
  minutes: number;
  locale: Locale;
  scope: "account" | "org";
  orgName?: string;
};

type Deps = {
  sender: EmailSender | null;
  log: (line: string) => void;
};

/**
 * Send a 6-digit deletion confirmation code by email, or log it outside production when Resend is unconfigured.
 * Keep email addresses and codes out of production logs.
 */
export async function sendDeletionCodeEmail(
  input: DeletionCodeEmailInput,
  deps?: Partial<Deps>,
): Promise<"sent" | "logged" | "skipped" | "failed"> {
  if (isPlaceholderEmail(input.email)) return "skipped";
  const sender = deps && "sender" in deps ? (deps.sender ?? null) : await emailSenderFromEnv();
  const log = deps?.log ?? ((line: string) => console.info(line));
  if (!sender) {
    if (process.env.NODE_ENV !== "production" && !hasResendKey()) {
      log(`[dev] deletion code (${input.scope}) for ${input.email}: ${input.code}`);
      return "logged";
    }
    log("deletion code email skipped reason=email_not_configured");
    return "skipped";
  }
  try {
    await sender(deletionCodeEmail(input));
    log("deletion code email sent");
    return "sent";
  } catch (error) {
    log(`deletion code email failed reason=${error instanceof Error ? error.message : "unknown"}`);
    return "failed";
  }
}

/** Write the deletion verification email in the requested locale with the code first in the subject. */
function deletionCodeEmail(input: DeletionCodeEmailInput): EmailMessage {
  const zh = input.locale === "zh";
  const pt = input.locale === "pt-BR";
  const de = input.locale === "de";
  const isOrg = input.scope === "org";
  const teamName = input.orgName?.trim() || "";

  const subject = zh
    ? `${input.code} 是你的 Waka ${isOrg ? "删除团队" : "删除账号"}验证码`
    : pt
      ? `${input.code} é seu código para excluir ${isOrg ? "a equipe" : "sua conta"} na Waka`
      : de
        ? `${input.code} ist Ihr Code zum Löschen ${isOrg ? "des Teams" : "Ihres Kontos"} bei Waka`
        : `${input.code} is your Waka ${isOrg ? "team deletion" : "account deletion"} code`;

  const actionText = zh
    ? (isOrg ? `永久删除团队「${teamName}」` : "永久删除你的 Waka 账号")
    : pt
      ? (isOrg ? `excluir permanentemente a equipe "${teamName}"` : "excluir permanentemente sua conta Waka")
      : de
        ? (isOrg ? `das Team „${teamName}“ endgültig zu löschen` : "Ihr Waka-Konto endgültig zu löschen")
        : (isOrg ? `permanently delete the team "${teamName}"` : "permanently delete your Waka account");

  const intro = zh
    ? `你正在请求${actionText}。请在 ${input.minutes} 分钟内输入以下验证码完成确认：`
    : pt
      ? `Você solicitou ${actionText}. Digite o código abaixo em até ${input.minutes} minutos para confirmar:`
      : de
        ? `Sie haben beantragt, ${actionText}. Geben Sie den folgenden Code innerhalb von ${input.minutes} Minuten zur Bestätigung ein:`
        : `You requested to ${actionText}. Enter the code below within ${input.minutes} minutes to confirm:`;

  const ignore = zh
    ? "如果不是你本人操作，请忽略这封邮件，你的数据不会被删除。"
    : pt
      ? "Se você não solicitou isso, ignore este e-mail — seus dados não serão excluídos."
      : de
        ? "Wenn Sie dies nicht beantragt haben, ignorieren Sie diese E-Mail. Ihre Daten werden nicht gelöscht."
        : "If you did not request this, ignore this email — your data will not be deleted.";

  const text = [
    zh
      ? `你正在请求${actionText}。验证码是 ${input.code}，${input.minutes} 分钟内有效。`
      : pt
        ? `Você solicitou ${actionText}. Seu código é ${input.code} e expira em ${input.minutes} minutos.`
        : de
          ? `Sie haben beantragt, ${actionText}. Ihr Code lautet ${input.code} und läuft in ${input.minutes} Minuten ab.`
          : `You requested to ${actionText}. Your code is ${input.code} and expires in ${input.minutes} minutes.`,
    ignore,
  ].join("\n");

  const title = zh
    ? ["确认", { accent: isOrg ? "删除团队" : "删除账号" }]
    : pt
      ? ["Confirme a ", { accent: isOrg ? "exclusão da equipe" : "exclusão da conta" }]
      : de
        ? [{ accent: isOrg ? "Team löschen" : "Konto löschen" }, " bestätigen"]
        : ["Confirm ", { accent: isOrg ? "team deletion" : "account deletion" }];
  const reason = zh ? "你收到这封邮件，是因为这个 Waka 账号请求了永久删除。"
    : pt ? "Você recebeu este e-mail porque esta conta Waka solicitou uma exclusão permanente."
      : de ? "Sie erhalten diese E-Mail, weil für dieses Waka-Konto eine endgültige Löschung angefordert wurde."
        : "You received this because this Waka account requested a permanent deletion.";
  const html = renderEmailHtml({ locale: input.locale, subject, preheader: intro, title, paragraphs: [intro], code: input.code, note: ignore, reason });

  return { to: input.email, subject, text, html };
}
