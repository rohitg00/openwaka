import { db } from "@waka/db";

import { appBaseURL } from "./auth/origin";
import { isPlaceholderEmail } from "./auth/placeholder-email";
import { emailSenderFromEnv, type EmailMessage, type EmailSender } from "./email";
import { renderEmailHtml } from "./email-layout";
import { emailLocale, localeTag, type Locale } from "./locale";

/**
 * Notices that tell people about something that already happened to their account, team, tasks or billing.
 * Each is best effort: without a sender, for placeholder addresses, or on a delivery failure nothing else changes.
 */
export type Notice =
  | { kind: "welcome" }
  | { kind: "email_changed"; newEmail: string }
  | { kind: "account_deleted" }
  | { kind: "team_deleted"; team: string; byYou: boolean }
  | { kind: "removed_from_team"; team: string }
  | { kind: "role_changed"; team: string; role: "admin" | "member" }
  | { kind: "invite_accepted"; team: string; member: string }
  | { kind: "joined_by_link"; team: string; member: string }
  | { kind: "grace_ending"; team: string; deadline: Date }
  | { kind: "subscription_ended"; team: string }
  | { kind: "credits_added"; team: string; credits: string; source: "plan" | "top_up" }
  | { kind: "task_failed"; task: string; detail: string }
  | { kind: "connector_expired"; service: string; account: string; team: string };

type Accent = Array<string | { accent: string }>;
type Content = {
  subject: string;
  title: Accent;
  paragraphs: string[];
  action?: { label: string; path: string };
  note?: string;
  reason: string;
};

const ROLE: Record<Locale, Record<"admin" | "member", string>> = {
  en: { admin: "admin", member: "member" },
  zh: { admin: "管理员", member: "成员" },
  "pt-BR": { admin: "administrador", member: "membro" },
  de: { admin: "Admin", member: "Mitglied" },
};

function deadlineText(deadline: Date, locale: Locale): string {
  return new Intl.DateTimeFormat(localeTag(locale), {
    year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
  }).format(deadline);
}

function en(notice: Notice): Content {
  const admin = (team: string) => `You received this because you are an admin of ${team}.`;
  const account = "You received this because of a change to your Waka account.";
  switch (notice.kind) {
    case "welcome": return {
      subject: "Welcome to Waka", title: ["Welcome to ", { accent: "Waka" }],
      paragraphs: [
        "Waka is your AI coworker. Ask it in web chat to look things up, work with files, and use the apps your team connects.",
        "You can also reach Waka from Slack, WhatsApp or Telegram, and ask it to run a task on a schedule.",
      ],
      action: { label: "Open Waka", path: "/chat" }, reason: "You received this because you created a Waka account.",
    };
    case "email_changed": return {
      subject: "Your Waka email address was changed", title: ["Your email address ", { accent: "was changed" }],
      paragraphs: [`Your Waka account now signs in with ${notice.newEmail}. This address no longer works for sign-in.`],
      note: "If you did not make this change, sign in with the new address if you can, or contact your team admin right away.",
      reason: account,
    };
    case "account_deleted": return {
      subject: "Your Waka account was deleted", title: ["Your account ", { accent: "was deleted" }],
      paragraphs: ["Your Waka account and its data were permanently deleted, as you confirmed. This cannot be undone."],
      reason: account,
    };
    case "team_deleted": return {
      subject: `The team ${notice.team} was deleted`, title: [{ accent: notice.team }, " was deleted"],
      paragraphs: [notice.byYou
        ? `You permanently deleted the team ${notice.team} and its data on Waka. This cannot be undone.`
        : `An admin permanently deleted the team ${notice.team} on Waka. Its chats, files, tasks and connections are gone.`],
      reason: `You received this because you were a member of ${notice.team}.`,
    };
    case "removed_from_team": return {
      subject: `You were removed from ${notice.team}`, title: ["You were removed from ", { accent: notice.team }],
      paragraphs: [`An admin removed you from the team ${notice.team} on Waka. You can no longer open its chats, files or tasks.`],
      note: "If you think this was a mistake, ask an admin of the team to invite you again.",
      reason: `You received this because you were a member of ${notice.team}.`,
    };
    case "role_changed": return {
      subject: `You are now ${notice.role === "admin" ? "an admin" : "a member"} of ${notice.team}`,
      title: ["You are now ", { accent: notice.role === "admin" ? "an admin" : "a member" }],
      paragraphs: [notice.role === "admin"
        ? `An admin made you an admin of ${notice.team} on Waka. You can now invite people, manage members and change team settings.`
        : `An admin changed your role in ${notice.team} on Waka to member. Team settings, members and billing are now managed by admins.`],
      action: { label: "Open Waka", path: "/chat" },
      reason: `You received this because you are a member of ${notice.team}.`,
    };
    case "invite_accepted": return {
      subject: `${notice.member} joined ${notice.team}`, title: [{ accent: notice.member }, " joined your team"],
      paragraphs: [`${notice.member} accepted your invitation and joined ${notice.team} on Waka.`],
      action: { label: "View members", path: "/members" }, reason: "You received this because you sent this invitation.",
    };
    case "joined_by_link": return {
      subject: `${notice.member} joined ${notice.team}`, title: [{ accent: notice.member }, " joined your team"],
      paragraphs: [`${notice.member} joined ${notice.team} on Waka with the team join link.`],
      note: "If you did not expect this, remove them on the Members page and reset the join link.",
      action: { label: "View members", path: "/members" }, reason: admin(notice.team),
    };
    case "grace_ending": return {
      subject: "Your Waka plan payment is still due", title: ["Your plan payment ", { accent: "is still due" }],
      paragraphs: [`The renewal invoice for ${notice.team} is unpaid. The temporary credits end on ${deadlineText(notice.deadline, "en")}. Pay the invoice before then to keep this period's plan credits.`],
      action: { label: "View billing", path: "/billing" }, reason: admin(notice.team),
    };
    case "subscription_ended": return {
      subject: "Your Waka plan has ended", title: ["Your plan ", { accent: "has ended" }],
      paragraphs: [`The plan for ${notice.team} has ended. Its plan credits have expired and automatic top-up is off. Top-up and free credits are kept.`],
      action: { label: "Choose a plan", path: "/billing" }, reason: admin(notice.team),
    };
    case "credits_added": return {
      subject: notice.source === "plan" ? "Payment received: Waka plan credits added" : "Payment received: Waka credits added",
      title: [{ accent: `${notice.credits} credits` }, " added"],
      paragraphs: [notice.source === "plan"
        ? `The plan payment for ${notice.team} was received and ${notice.credits} credits were added for this billing period.`
        : `The top-up payment for ${notice.team} was received and ${notice.credits} credits were added.`],
      action: { label: "View billing", path: "/billing" }, reason: admin(notice.team),
    };
    case "task_failed": return {
      subject: `Your scheduled task “${notice.task}” could not run`, title: [{ accent: notice.task }, " could not run"],
      paragraphs: [notice.detail],
      action: { label: "Open scheduled tasks", path: "/reminders" }, reason: "You received this because you created this scheduled task.",
    };
    case "connector_expired": return {
      subject: `Reconnect ${notice.service} in Waka`, title: ["Reconnect ", { accent: notice.service }],
      paragraphs: [`The sign-in for ${notice.service} (${notice.account}) in ${notice.team} expired, so Waka cannot use it until it is reconnected. Scheduled tasks that need it will fail until then.`],
      action: { label: "Reconnect", path: "/integrations" },
      reason: "You received this because you manage this connection.",
    };
  }
}

function zh(notice: Notice): Content {
  const admin = (team: string) => `你收到这封邮件，是因为你是 ${team} 的管理员。`;
  const account = "你收到这封邮件，是因为你的 Waka 账号发生了变更。";
  switch (notice.kind) {
    case "welcome": return {
      subject: "欢迎使用 Waka", title: ["欢迎使用 ", { accent: "Waka" }],
      paragraphs: [
        "Waka 是你的 AI 同事。在网页聊天里请它查资料、处理文件，或使用团队连接的应用。",
        "你也可以在 Slack、WhatsApp 或 Telegram 里找 Waka，还可以让它按计划定时执行任务。",
      ],
      action: { label: "打开 Waka", path: "/chat" }, reason: "你收到这封邮件，是因为你注册了 Waka 账号。",
    };
    case "email_changed": return {
      subject: "你的 Waka 邮箱已更换", title: ["你的邮箱", { accent: "已更换" }],
      paragraphs: [`你的 Waka 账号现在使用 ${notice.newEmail} 登录，这个邮箱已不能再用于登录。`],
      note: "如果不是你本人操作，请尽快用新邮箱登录，或联系团队管理员。",
      reason: account,
    };
    case "account_deleted": return {
      subject: "你的 Waka 账号已删除", title: ["你的账号", { accent: "已删除" }],
      paragraphs: ["按你的确认，你的 Waka 账号及其数据已永久删除，无法恢复。"],
      reason: account,
    };
    case "team_deleted": return {
      subject: `团队「${notice.team}」已删除`, title: [{ accent: `「${notice.team}」` }, "已删除"],
      paragraphs: [notice.byYou
        ? `你已永久删除 Waka 上的团队「${notice.team}」及其数据，无法恢复。`
        : `管理员已永久删除 Waka 上的团队「${notice.team}」，其中的聊天、文件、任务和连接都已删除。`],
      reason: `你收到这封邮件，是因为你曾是「${notice.team}」的成员。`,
    };
    case "removed_from_team": return {
      subject: `你已被移出团队「${notice.team}」`, title: ["你已被移出", { accent: `「${notice.team}」` }],
      paragraphs: [`管理员已将你移出 Waka 上的团队「${notice.team}」，你不能再查看其中的聊天、文件和任务。`],
      note: "如果这是误操作，请联系团队管理员重新邀请你。",
      reason: `你收到这封邮件，是因为你曾是「${notice.team}」的成员。`,
    };
    case "role_changed": return {
      subject: `你在「${notice.team}」的角色已变为${ROLE.zh[notice.role]}`,
      title: ["你现在是", { accent: ROLE.zh[notice.role] }],
      paragraphs: [notice.role === "admin"
        ? `管理员已将你设为 Waka 上「${notice.team}」的管理员。你现在可以邀请成员、管理成员和修改团队设置。`
        : `管理员已将你在 Waka 上「${notice.team}」的角色改为成员。团队设置、成员和计费改由管理员管理。`],
      action: { label: "打开 Waka", path: "/chat" },
      reason: `你收到这封邮件，是因为你是「${notice.team}」的成员。`,
    };
    case "invite_accepted": return {
      subject: `${notice.member} 加入了「${notice.team}」`, title: [{ accent: notice.member }, " 加入了团队"],
      paragraphs: [`${notice.member} 接受了你的邀请，加入了 Waka 上的团队「${notice.team}」。`],
      action: { label: "查看成员", path: "/members" }, reason: "你收到这封邮件，是因为这份邀请是你发出的。",
    };
    case "joined_by_link": return {
      subject: `${notice.member} 加入了「${notice.team}」`, title: [{ accent: notice.member }, " 加入了团队"],
      paragraphs: [`${notice.member} 通过团队加入链接加入了 Waka 上的团队「${notice.team}」。`],
      note: "如果这不在预期内，可以在成员页移除对方并重置加入链接。",
      action: { label: "查看成员", path: "/members" }, reason: admin(notice.team),
    };
    case "grace_ending": return {
      subject: "Waka 套餐费用仍未支付", title: ["套餐费用", { accent: "仍未支付" }],
      paragraphs: [`${notice.team} 的续费发票尚未支付，临时积分将于 ${deadlineText(notice.deadline, "zh")} 失效。请在此之前支付发票，以保留本期套餐积分。`],
      action: { label: "查看积分", path: "/billing" }, reason: admin(notice.team),
    };
    case "subscription_ended": return {
      subject: "你的 Waka 套餐已结束", title: ["套餐", { accent: "已结束" }],
      paragraphs: [`${notice.team} 的套餐已结束，套餐积分已失效，自动充值已关闭。充值积分和免费积分会保留。`],
      action: { label: "选择套餐", path: "/billing" }, reason: admin(notice.team),
    };
    case "credits_added": return {
      subject: notice.source === "plan" ? "已收到付款：Waka 套餐积分已到账" : "已收到付款：Waka 积分已到账",
      title: [{ accent: `${notice.credits} 积分` }, "已到账"],
      paragraphs: [notice.source === "plan"
        ? `已收到 ${notice.team} 的套餐付款，本账单周期的 ${notice.credits} 积分已到账。`
        : `已收到 ${notice.team} 的充值付款，${notice.credits} 积分已到账。`],
      action: { label: "查看积分", path: "/billing" }, reason: admin(notice.team),
    };
    case "task_failed": return {
      subject: `你的定时任务「${notice.task}」未能运行`, title: [{ accent: `「${notice.task}」` }, "未能运行"],
      paragraphs: [notice.detail],
      action: { label: "查看定时任务", path: "/reminders" }, reason: "你收到这封邮件，是因为这个定时任务是你创建的。",
    };
    case "connector_expired": return {
      subject: `请在 Waka 中重新连接 ${notice.service}`, title: ["请重新连接 ", { accent: notice.service }],
      paragraphs: [`「${notice.team}」中 ${notice.service}（${notice.account}）的登录已过期，重新连接前 Waka 无法使用它，依赖它的定时任务也会失败。`],
      action: { label: "重新连接", path: "/integrations" },
      reason: "你收到这封邮件，是因为你管理这个连接。",
    };
  }
}

function pt(notice: Notice): Content {
  const admin = (team: string) => `Você recebeu este e-mail porque é administrador de ${team}.`;
  const account = "Você recebeu este e-mail por causa de uma alteração na sua conta Waka.";
  switch (notice.kind) {
    case "welcome": return {
      subject: "Boas-vindas à Waka", title: ["Boas-vindas à ", { accent: "Waka" }],
      paragraphs: [
        "A Waka é sua colega de trabalho com IA. Peça no chat da web para pesquisar, trabalhar com arquivos e usar os apps que sua equipe conecta.",
        "Você também pode falar com a Waka no Slack, WhatsApp ou Telegram e pedir que ela execute tarefas agendadas.",
      ],
      action: { label: "Abrir a Waka", path: "/chat" }, reason: "Você recebeu este e-mail porque criou uma conta Waka.",
    };
    case "email_changed": return {
      subject: "Seu e-mail da Waka foi alterado", title: ["Seu e-mail ", { accent: "foi alterado" }],
      paragraphs: [`Sua conta Waka agora entra com ${notice.newEmail}. Este endereço não serve mais para entrar.`],
      note: "Se não foi você, entre com o novo endereço se puder ou fale com o administrador da equipe imediatamente.",
      reason: account,
    };
    case "account_deleted": return {
      subject: "Sua conta Waka foi excluída", title: ["Sua conta ", { accent: "foi excluída" }],
      paragraphs: ["Sua conta Waka e os dados dela foram excluídos permanentemente, como você confirmou. Isso não pode ser desfeito."],
      reason: account,
    };
    case "team_deleted": return {
      subject: `A equipe ${notice.team} foi excluída`, title: ["A equipe ", { accent: notice.team }, " foi excluída"],
      paragraphs: [notice.byYou
        ? `Você excluiu permanentemente a equipe ${notice.team} e os dados dela na Waka. Isso não pode ser desfeito.`
        : `Um administrador excluiu permanentemente a equipe ${notice.team} na Waka. Os chats, arquivos, tarefas e conexões dela foram apagados.`],
      reason: `Você recebeu este e-mail porque era membro de ${notice.team}.`,
    };
    case "removed_from_team": return {
      subject: `Você foi removido de ${notice.team}`, title: ["Você foi removido de ", { accent: notice.team }],
      paragraphs: [`Um administrador removeu você da equipe ${notice.team} na Waka. Você não pode mais abrir os chats, arquivos ou tarefas dela.`],
      note: "Se acha que foi um engano, peça a um administrador da equipe para convidar você de novo.",
      reason: `Você recebeu este e-mail porque era membro de ${notice.team}.`,
    };
    case "role_changed": return {
      subject: `Agora você é ${ROLE["pt-BR"][notice.role]} de ${notice.team}`,
      title: ["Agora você é ", { accent: ROLE["pt-BR"][notice.role] }],
      paragraphs: [notice.role === "admin"
        ? `Um administrador tornou você administrador de ${notice.team} na Waka. Agora você pode convidar pessoas, gerenciar membros e alterar as configurações da equipe.`
        : `Um administrador mudou sua função em ${notice.team} na Waka para membro. Configurações, membros e cobrança passam a ser gerenciados pelos administradores.`],
      action: { label: "Abrir a Waka", path: "/chat" },
      reason: `Você recebeu este e-mail porque é membro de ${notice.team}.`,
    };
    case "invite_accepted": return {
      subject: `${notice.member} entrou em ${notice.team}`, title: [{ accent: notice.member }, " entrou na sua equipe"],
      paragraphs: [`${notice.member} aceitou seu convite e entrou em ${notice.team} na Waka.`],
      action: { label: "Ver membros", path: "/members" }, reason: "Você recebeu este e-mail porque enviou este convite.",
    };
    case "joined_by_link": return {
      subject: `${notice.member} entrou em ${notice.team}`, title: [{ accent: notice.member }, " entrou na sua equipe"],
      paragraphs: [`${notice.member} entrou em ${notice.team} na Waka pelo link de entrada da equipe.`],
      note: "Se você não esperava por isso, remova a pessoa na página Membros e redefina o link de entrada.",
      action: { label: "Ver membros", path: "/members" }, reason: admin(notice.team),
    };
    case "grace_ending": return {
      subject: "O pagamento do seu plano Waka continua pendente", title: ["O pagamento do plano ", { accent: "continua pendente" }],
      paragraphs: [`A fatura de renovação de ${notice.team} não foi paga. Os créditos temporários acabam em ${deadlineText(notice.deadline, "pt-BR")}. Pague a fatura antes disso para manter os créditos do plano deste período.`],
      action: { label: "Ver cobrança", path: "/billing" }, reason: admin(notice.team),
    };
    case "subscription_ended": return {
      subject: "Seu plano Waka terminou", title: ["Seu plano ", { accent: "terminou" }],
      paragraphs: [`O plano de ${notice.team} terminou. Os créditos do plano expiraram e a recarga automática foi desativada. Os créditos de recarga e gratuitos são mantidos.`],
      action: { label: "Escolher um plano", path: "/billing" }, reason: admin(notice.team),
    };
    case "credits_added": return {
      subject: notice.source === "plan" ? "Pagamento recebido: créditos do plano Waka adicionados" : "Pagamento recebido: créditos Waka adicionados",
      title: [{ accent: `${notice.credits} créditos` }, " adicionados"],
      paragraphs: [notice.source === "plan"
        ? `O pagamento do plano de ${notice.team} foi recebido e ${notice.credits} créditos foram adicionados para este período de cobrança.`
        : `O pagamento da recarga de ${notice.team} foi recebido e ${notice.credits} créditos foram adicionados.`],
      action: { label: "Ver cobrança", path: "/billing" }, reason: admin(notice.team),
    };
    case "task_failed": return {
      subject: `Sua tarefa agendada “${notice.task}” não pôde ser executada`, title: [{ accent: notice.task }, " não pôde ser executada"],
      paragraphs: [notice.detail],
      action: { label: "Abrir tarefas agendadas", path: "/reminders" }, reason: "Você recebeu este e-mail porque criou esta tarefa agendada.",
    };
    case "connector_expired": return {
      subject: `Reconecte ${notice.service} na Waka`, title: ["Reconecte ", { accent: notice.service }],
      paragraphs: [`O acesso a ${notice.service} (${notice.account}) em ${notice.team} expirou, e a Waka não pode usá-lo até que seja reconectado. As tarefas agendadas que dependem dele vão falhar até lá.`],
      action: { label: "Reconectar", path: "/integrations" },
      reason: "Você recebeu este e-mail porque gerencia esta conexão.",
    };
  }
}

function de(notice: Notice): Content {
  const admin = (team: string) => `Sie erhalten diese E-Mail, weil Sie Admin von ${team} sind.`;
  const account = "Sie erhalten diese E-Mail wegen einer Änderung an Ihrem Waka-Konto.";
  switch (notice.kind) {
    case "welcome": return {
      subject: "Willkommen bei Waka", title: ["Willkommen bei ", { accent: "Waka" }],
      paragraphs: [
        "Waka ist Ihr KI-Kollege. Bitten Sie Waka im Web-Chat, etwas nachzuschlagen, mit Dateien zu arbeiten und die Apps zu nutzen, die Ihr Team verbindet.",
        "Sie erreichen Waka auch über Slack, WhatsApp oder Telegram und können Aufgaben nach Zeitplan ausführen lassen.",
      ],
      action: { label: "Waka öffnen", path: "/chat" }, reason: "Sie erhalten diese E-Mail, weil Sie ein Waka-Konto erstellt haben.",
    };
    case "email_changed": return {
      subject: "Ihre Waka-E-Mail-Adresse wurde geändert", title: ["Ihre E-Mail-Adresse ", { accent: "wurde geändert" }],
      paragraphs: [`Ihr Waka-Konto meldet sich jetzt mit ${notice.newEmail} an. Diese Adresse funktioniert nicht mehr für die Anmeldung.`],
      note: "Wenn Sie diese Änderung nicht vorgenommen haben, melden Sie sich nach Möglichkeit mit der neuen Adresse an oder wenden Sie sich sofort an Ihren Team-Admin.",
      reason: account,
    };
    case "account_deleted": return {
      subject: "Ihr Waka-Konto wurde gelöscht", title: ["Ihr Konto ", { accent: "wurde gelöscht" }],
      paragraphs: ["Ihr Waka-Konto und seine Daten wurden wie bestätigt endgültig gelöscht. Dies kann nicht rückgängig gemacht werden."],
      reason: account,
    };
    case "team_deleted": return {
      subject: `Das Team ${notice.team} wurde gelöscht`, title: ["Das Team ", { accent: notice.team }, " wurde gelöscht"],
      paragraphs: [notice.byYou
        ? `Sie haben das Team ${notice.team} und seine Daten bei Waka endgültig gelöscht. Dies kann nicht rückgängig gemacht werden.`
        : `Ein Admin hat das Team ${notice.team} bei Waka endgültig gelöscht. Seine Chats, Dateien, Aufgaben und Verbindungen sind entfernt.`],
      reason: `Sie erhalten diese E-Mail, weil Sie Mitglied von ${notice.team} waren.`,
    };
    case "removed_from_team": return {
      subject: `Sie wurden aus ${notice.team} entfernt`, title: ["Sie wurden aus ", { accent: notice.team }, " entfernt"],
      paragraphs: [`Ein Admin hat Sie aus dem Team ${notice.team} bei Waka entfernt. Sie können seine Chats, Dateien und Aufgaben nicht mehr öffnen.`],
      note: "Wenn Sie das für einen Fehler halten, bitten Sie einen Admin des Teams, Sie erneut einzuladen.",
      reason: `Sie erhalten diese E-Mail, weil Sie Mitglied von ${notice.team} waren.`,
    };
    case "role_changed": return {
      subject: `Sie sind jetzt ${ROLE.de[notice.role]} von ${notice.team}`,
      title: ["Sie sind jetzt ", { accent: ROLE.de[notice.role] }],
      paragraphs: [notice.role === "admin"
        ? `Ein Admin hat Sie zum Admin von ${notice.team} bei Waka gemacht. Sie können jetzt Personen einladen, Mitglieder verwalten und Team-Einstellungen ändern.`
        : `Ein Admin hat Ihre Rolle in ${notice.team} bei Waka auf Mitglied geändert. Team-Einstellungen, Mitglieder und Abrechnung verwalten jetzt die Admins.`],
      action: { label: "Waka öffnen", path: "/chat" },
      reason: `Sie erhalten diese E-Mail, weil Sie Mitglied von ${notice.team} sind.`,
    };
    case "invite_accepted": return {
      subject: `${notice.member} ist ${notice.team} beigetreten`, title: [{ accent: notice.member }, " ist Ihrem Team beigetreten"],
      paragraphs: [`${notice.member} hat Ihre Einladung angenommen und ist ${notice.team} bei Waka beigetreten.`],
      action: { label: "Mitglieder ansehen", path: "/members" }, reason: "Sie erhalten diese E-Mail, weil Sie diese Einladung gesendet haben.",
    };
    case "joined_by_link": return {
      subject: `${notice.member} ist ${notice.team} beigetreten`, title: [{ accent: notice.member }, " ist Ihrem Team beigetreten"],
      paragraphs: [`${notice.member} ist ${notice.team} bei Waka über den Beitrittslink des Teams beigetreten.`],
      note: "Wenn Sie das nicht erwartet haben, entfernen Sie die Person auf der Seite Mitglieder und setzen Sie den Beitrittslink zurück.",
      action: { label: "Mitglieder ansehen", path: "/members" }, reason: admin(notice.team),
    };
    case "grace_ending": return {
      subject: "Die Zahlung für Ihren Waka-Tarif ist noch offen", title: ["Die Zahlung für Ihren Tarif ", { accent: "ist noch offen" }],
      paragraphs: [`Die Verlängerungsrechnung für ${notice.team} ist unbezahlt. Die vorläufigen Credits enden am ${deadlineText(notice.deadline, "de")}. Bezahlen Sie die Rechnung vorher, um die Tarif-Credits dieses Zeitraums zu behalten.`],
      action: { label: "Abrechnung ansehen", path: "/billing" }, reason: admin(notice.team),
    };
    case "subscription_ended": return {
      subject: "Ihr Waka-Tarif ist beendet", title: ["Ihr Tarif ", { accent: "ist beendet" }],
      paragraphs: [`Der Tarif für ${notice.team} ist beendet. Die Tarif-Credits sind abgelaufen und automatisches Aufladen ist aus. Aufgeladene und kostenlose Credits bleiben erhalten.`],
      action: { label: "Tarif wählen", path: "/billing" }, reason: admin(notice.team),
    };
    case "credits_added": return {
      subject: notice.source === "plan" ? "Zahlung erhalten: Waka-Tarif-Credits gutgeschrieben" : "Zahlung erhalten: Waka-Credits gutgeschrieben",
      title: [{ accent: `${notice.credits} Credits` }, " gutgeschrieben"],
      paragraphs: [notice.source === "plan"
        ? `Die Tarifzahlung für ${notice.team} ist eingegangen und ${notice.credits} Credits wurden für diesen Abrechnungszeitraum gutgeschrieben.`
        : `Die Zahlung für das Aufladen von ${notice.team} ist eingegangen und ${notice.credits} Credits wurden gutgeschrieben.`],
      action: { label: "Abrechnung ansehen", path: "/billing" }, reason: admin(notice.team),
    };
    case "task_failed": return {
      subject: `Ihre geplante Aufgabe „${notice.task}“ konnte nicht ausgeführt werden`, title: [{ accent: notice.task }, " konnte nicht ausgeführt werden"],
      paragraphs: [notice.detail],
      action: { label: "Geplante Aufgaben öffnen", path: "/reminders" }, reason: "Sie erhalten diese E-Mail, weil Sie diese geplante Aufgabe erstellt haben.",
    };
    case "connector_expired": return {
      subject: `${notice.service} in Waka erneut verbinden`, title: [{ accent: notice.service }, " erneut verbinden"],
      paragraphs: [`Die Anmeldung für ${notice.service} (${notice.account}) in ${notice.team} ist abgelaufen. Waka kann sie erst nach dem erneuten Verbinden nutzen, und geplante Aufgaben, die sie brauchen, schlagen bis dahin fehl.`],
      action: { label: "Erneut verbinden", path: "/integrations" },
      reason: "Sie erhalten diese E-Mail, weil Sie diese Verbindung verwalten.",
    };
  }
}

const CONTENT: Record<Locale, (notice: Notice) => Content> = { en, zh, "pt-BR": pt, de };

/** Build one notice email. Links point at the deployment's public origin; without one the email has no button. */
export function noticeEmail(to: string, locale: Locale, notice: Notice, baseURL: string | null = appBaseURL() ?? null): EmailMessage {
  const content = CONTENT[locale](notice);
  const origin = baseURL?.replace(/\/+$/, "") ?? null;
  const action = content.action && origin ? { label: content.action.label, url: `${origin}${content.action.path}` } : undefined;
  const text = [
    ...content.paragraphs,
    ...(content.note ? [content.note] : []),
    ...(action ? [`${action.label}: ${action.url}`] : []),
  ].join("\n\n");
  const html = renderEmailHtml({
    locale,
    subject: content.subject,
    preheader: content.paragraphs[0],
    title: content.title,
    paragraphs: content.paragraphs,
    action,
    note: content.note,
    reason: content.reason,
    baseURL: origin,
  });
  return { to, subject: content.subject, text, html };
}

export type NoticeRecipient = { email: string; locale?: unknown };

/**
 * Send one notice to each recipient in their saved language, one at a time. Placeholder addresses are skipped.
 * Failures are logged by kind only, never with the address.
 */
export async function sendNotice(recipients: NoticeRecipient | NoticeRecipient[], notice: Notice | ((locale: Locale) => Notice), sender?: EmailSender | null) {
  const list = (Array.isArray(recipients) ? recipients : [recipients]).filter((r) => r.email && !isPlaceholderEmail(r.email));
  if (!list.length) return;
  const send = sender === undefined ? await emailSenderFromEnv() : sender;
  if (!send) return;
  const kind = typeof notice === "function" ? notice("en").kind : notice.kind;
  for (const recipient of list) {
    const locale = emailLocale(recipient.locale);
    try {
      await send(noticeEmail(recipient.email, locale, typeof notice === "function" ? notice(locale) : notice));
    } catch {
      console.warn("[email] Could not send notice", kind);
    }
  }
}

const MAX_ADMIN_RECIPIENTS = 5;

/** Up to five of a team's earliest verified admins with real addresses, and the team name. */
export async function teamAdminRecipients(organizationId: string) {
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
    .slice(0, MAX_ADMIN_RECIPIENTS)
    .map(({ user }) => user);
  return { name: org.name, recipients };
}

/** Email a team's admins. Errors, including the lookup, are swallowed. */
export async function notifyTeamAdmins(organizationId: string, notice: (team: string, locale: Locale) => Notice) {
  try {
    const org = await teamAdminRecipients(organizationId);
    if (org?.recipients.length) await sendNotice(org.recipients, (locale) => notice(org.name, locale));
  } catch {
    console.warn("[email] Could not notify team admins");
  }
}

function serviceName(provider: string): string {
  return provider.split(/[_-]+/).filter(Boolean).map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ") || provider;
}

/**
 * A connected account's sign-in expired. A personal account's owner is told; for a team account, the team's admins.
 */
export async function notifyConnectorExpired(connectionId: string) {
  try {
    const row = await db.query.connection
      .findFirst({
        where: { id: connectionId },
        columns: { organizationId: true, provider: true, accountLabel: true },
        with: {
          organization: { columns: { name: true } },
          owner: { columns: {}, with: { user: { columns: { email: true, locale: true } } } },
        },
      })
      .then((value) => value ?? null);
    if (!row?.organization) return;
    const notice = (team: string): Notice => ({
      kind: "connector_expired", team, service: serviceName(row.provider), account: row.accountLabel ?? serviceName(row.provider),
    });
    if (row.owner?.user) await sendNotice(row.owner.user, notice(row.organization.name));
    else await notifyTeamAdmins(row.organizationId, notice);
  } catch {
    console.warn("[email] Could not notify about an expired connection");
  }
}
