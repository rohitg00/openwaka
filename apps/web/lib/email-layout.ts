import { appBaseURL } from "./auth/origin";
import { escapeHtml } from "./email";
import { htmlLanguage, type Locale } from "./locale";

/** One line of the heading. An `accent` segment is set in the brand blue. */
type EmailTitle = Array<string | { accent: string }>;

export type EmailLayoutInput = {
  locale: Locale;
  /** The subject, used as the document title. */
  subject: string;
  /** Inbox preview text shown after the subject. Hidden in the body. */
  preheader?: string;
  title: EmailTitle;
  paragraphs: string[];
  /** A one-time code, shown in a large monospace box. */
  code?: string;
  /** A labelled block of quoted content, such as a result summary. */
  quote?: { label: string; text: string };
  /** The primary action, drawn as a button. */
  action?: { label: string; url: string };
  /** Show the action URL as text under the button, for clients that block buttons. */
  showLink?: boolean;
  /** A small grey line at the end of the card. */
  note?: string;
  /** Why the recipient received this email, shown in the footer. */
  reason?: string;
  /** Public origin for the logo, fonts and footer link. Defaults to appBaseURL(); no origin means no images or links. */
  baseURL?: string | null;
};

const COPY: Record<Locale, { tagline: string; openLink: string }> = {
  en: { tagline: "Waka, your AI coworker", openLink: "If the button does not work, open this link:" },
  zh: { tagline: "Waka，你的 AI 同事", openLink: "按钮打不开时，复制这个链接到浏览器：" },
  "pt-BR": { tagline: "Waka, seu colega de trabalho com IA", openLink: "Se o botão não funcionar, abra este link:" },
  de: { tagline: "Waka, Ihr KI-Kollege", openLink: "Wenn die Schaltfläche nicht funktioniert, öffnen Sie diesen Link:" },
};

// The public site's paper palette (components/landing/editorial.css) and the console accent (DESIGN.md).
const C = {
  canvas: "#f6efdf",
  paper: "#fdf8ee",
  ink: "#171911",
  body: "#33352c",
  muted: "#68645b",
  foot: "#7a766c",
  rule: "#dcd6c9",
  white: "#ffffff",
  blue: "#1029d6",
};

const SANS = "'DM Sans', 'Helvetica Neue', Helvetica, Arial, 'PingFang SC', 'Microsoft YaHei', sans-serif";
const SERIF = "'Instrument Serif', Georgia, 'Times New Roman', 'Songti SC', 'Noto Serif CJK SC', serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

function origin(baseURL: string | null | undefined): string | null {
  const value = baseURL === undefined ? appBaseURL() : baseURL;
  return value ? value.replace(/\/+$/, "") : null;
}

/** Text with line breaks kept. */
function lines(value: string): string {
  return escapeHtml(value).replace(/\r?\n/g, "<br>");
}

/**
 * Render the shared HTML email: a paper card with the Waka mark, a serif heading, body text and an optional code,
 * quote and button, then a footer that links to the deployment's home page. Tables and inline styles keep it
 * readable in Gmail and Outlook. Every value is escaped here, so callers pass plain text.
 */
export function renderEmailHtml(input: EmailLayoutInput): string {
  const h = escapeHtml;
  const base = origin(input.baseURL);
  const copy = COPY[input.locale];
  const fonts = base ? `@font-face{font-family:'DM Sans';src:url('${h(base)}/editorial/fonts/dm-sans.woff2') format('woff2');font-weight:100 1000;}
@font-face{font-family:'Instrument Serif';src:url('${h(base)}/editorial/fonts/normal.woff2') format('woff2');}` : "";
  const mark = base
    ? `<img src="${h(base)}/email/waka-mark.png" width="26" height="26" alt="" style="display:block;border:0;width:26px;height:26px">`
    : "";
  const brand = `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${mark ? `<td style="padding-right:9px;vertical-align:middle">${mark}</td>` : ""}<td style="vertical-align:middle;font-family:${SANS};font-size:18px;font-weight:700;color:${C.ink};letter-spacing:-0.01em">Waka</td></tr></table>`;
  const brandLinked = base ? `<a href="${h(base)}/" style="text-decoration:none;color:${C.ink}">${brand}</a>` : brand;
  const title = input.title
    .map((part) => typeof part === "string" ? h(part) : `<span style="color:${C.blue}">${h(part.accent)}</span>`)
    .join("");
  const paragraph = (text: string) =>
    `<p style="margin:0 0 14px;font-family:${SANS};font-size:15px;line-height:1.6;color:${C.body}">${lines(text)}</p>`;
  const blocks: string[] = input.paragraphs.map(paragraph);
  if (input.code) {
    blocks.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 18px"><tr><td align="center" style="background:${C.white};border:1px solid ${C.rule};border-radius:10px;padding:18px 8px;font-family:${MONO};font-size:34px;line-height:1;font-weight:600;letter-spacing:9px;color:${C.ink}">${h(input.code)}</td></tr></table>`);
  }
  if (input.quote) {
    blocks.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 18px"><tr><td style="background:${C.white};border:1px solid ${C.rule};border-radius:10px;padding:14px 16px;font-family:${SANS};font-size:14px;line-height:1.55;color:${C.body}"><div style="font-size:12px;color:${C.muted};margin-bottom:4px">${h(input.quote.label)}</div>${lines(input.quote.text)}</td></tr></table>`);
  }
  if (input.action) {
    const url = h(input.action.url);
    blocks.push(`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 18px"><tr><td bgcolor="${C.blue}" style="border-radius:8px"><a href="${url}" style="display:inline-block;padding:12px 22px;font-family:${SANS};font-size:15px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px">${h(input.action.label)}</a></td></tr></table>`);
    if (input.showLink) {
      blocks.push(`<p style="margin:0 0 14px;font-family:${SANS};font-size:13px;line-height:1.55;color:${C.muted}">${h(copy.openLink)}<br><a href="${url}" style="color:${C.blue};word-break:break-all">${url}</a></p>`);
    }
  }
  if (input.note) {
    blocks.push(`<p style="margin:0;font-family:${SANS};font-size:13px;line-height:1.55;color:${C.muted}">${lines(input.note)}</p>`);
  }
  const tagline = base
    ? `<a href="${h(base)}/" style="color:${C.foot};text-decoration:underline">${h(copy.tagline)}</a>`
    : h(copy.tagline);
  const footer = [tagline, input.reason ? h(input.reason) : ""].filter(Boolean).join("<br>");
  const preheader = input.preheader
    ? `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all">${h(input.preheader)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="${htmlLanguage(input.locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${h(input.subject)}</title>
<style>
${fonts}
@media (max-width:600px){.waka-card{padding:24px 20px 26px !important}.waka-title{font-size:27px !important}}
</style>
</head>
<body style="margin:0;padding:0;background:${C.canvas}">
${preheader}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.canvas}" style="background:${C.canvas}">
<tr><td align="center" style="padding:32px 12px 36px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
<tr><td class="waka-card" bgcolor="${C.paper}" style="background:${C.paper};border:1px solid ${C.rule};border-radius:12px;padding:30px 36px 32px;word-break:break-word">
${brandLinked}
<h1 class="waka-title" style="margin:26px 0 14px;font-family:${SERIF};font-size:34px;line-height:1.12;font-weight:400;color:${C.ink}">${title}</h1>
${blocks.join("\n")}
</td></tr>
<tr><td align="center" style="padding:18px 12px 0;font-family:${SANS};font-size:12px;line-height:1.6;color:${C.foot}">${footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}
