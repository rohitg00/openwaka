import type { Locale } from "@/lib/locale";
import type { PlaybookCategory } from "@/lib/skill-categories";
import { SKILL_SOLUTION_SLUGS, skillSolutionLocalePath, skillSolutionOf } from "@/lib/skill-solutions";

/** A Waka playbook's category, or `team` for a skill the team wrote (team skills are not in the gallery). */
type SkillCategory = PlaybookCategory | "team";
type SkillSetupKind = "aisa" | "ready" | "team";

/**
 * Built-in file-format skills that stay active in the agent runtime so Waka can read and export
 * PDF, PowerPoint, Excel, and Word deliverables, but are hidden from the `/skills` UI gallery
 * so the page stays focused on outcome-oriented playbooks and team skills.
 */
export const HIDDEN_UTILITY_MANAGED_SKILLS: ReadonlySet<string> = new Set(["docx", "pdf", "pptx", "xlsx"]);

export function isGalleryManagedSkill(name: string): boolean {
  return !HIDDEN_UTILITY_MANAGED_SKILLS.has(name);
}

type LocalizedText = Record<Locale, string>;

export type SkillShowcaseCover = {
  src: string;
  alt: string;
};

type ShowcaseTemplate = {
  category: PlaybookCategory;
  setup: Exclude<SkillSetupKind, "team">;
  featured: boolean;
  order: number;
  cover?: { src: string; alt: LocalizedText };
  title: LocalizedText;
  tagline: LocalizedText;
  deliverable: LocalizedText;
  prompts: Record<Locale, readonly string[]>;
};

export type SkillShowcaseCard = {
  name: string;
  source: "managed" | "team";
  category: SkillCategory;
  setup: SkillSetupKind;
  featured: boolean;
  enabled: boolean;
  shadowed: boolean;
  title: string;
  tagline: string;
  deliverable: string;
  prompts: readonly string[];
  filesCount: number;
  cover?: SkillShowcaseCover;
  /** Localized public `/solutions/<skill>` article URL when the skill has a compiled `solution.md`. */
  solutionHref?: string;
};

/** Fallback metadata for managed skills that do not yet have a `skills/<name>/solution.md`. */
const MANAGED_SHOWCASE_FALLBACK: Record<string, ShowcaseTemplate> = {};

/** Turn a slug like `weekly-sales-report` into `Weekly sales report` when no curated title exists. */
export function humanizeSkillName(name: string): string {
  const words = name.split(/[-_]+/).filter(Boolean);
  if (words.length === 0) return name;
  return words.map((word, index) => (index === 0 ? word[0]!.toUpperCase() + word.slice(1) : word)).join(" ");
}

/** Build a `/chat?prompt=...` URL that prefills the Web Chat composer with `/<skill-name> <request>`. */
export function skillChatHref(name: string, prompt?: string): string {
  const text = prompt?.trim() ? `/${name} ${prompt.trim()}` : `/${name} `;
  return `/chat?${new URLSearchParams({ prompt: text }).toString()}`;
}

/** Command text to copy into Slack, WhatsApp, or Telegram. */
export function skillCommandText(name: string, prompt?: string): string {
  return prompt?.trim() ? `/${name} ${prompt.trim()}` : `/${name}`;
}

export type ConnectedSkillChannel = {
  id: "whatsapp" | "telegram" | "slack";
  openUrl: string;
};

function validWhatsappChannelUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^https:\/\/wa\.me\/\d+$/.test(trimmed) ? trimmed : null;
}

function validTelegramChannelUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^https:\/\/t\.me\/[a-z0-9_]+$/i.test(trimmed) ? trimmed : null;
}

function validSlackChannelUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (url.origin !== "https://slack.com" || url.pathname !== "/app_redirect") return null;
    const app = url.searchParams.get("app")?.trim() ?? "";
    const team = url.searchParams.get("team")?.trim() ?? "";
    if (!/^[A-Za-z0-9_-]+$/.test(app) || !/^[A-Za-z0-9_-]+$/.test(team)) return null;
    return `https://slack.com/app_redirect?${new URLSearchParams({ app, team })}`;
  } catch {
    return null;
  }
}

/** Combine connected WhatsApp, Telegram, and Slack channel states into launchable skill targets. */
export function resolveConnectedSkillChannels(input: {
  channelViews: readonly { platform: string; phase: string; openUrl: string | null }[];
  telegram?: { linked?: unknown; openUrl?: unknown } | null;
  slack?: { connected?: unknown; openUrl?: unknown } | null;
}): ConnectedSkillChannel[] {
  const result: ConnectedSkillChannel[] = [];
  const whatsapp = input.channelViews.find((view) => view.platform === "whatsapp" && view.phase === "connected");
  const waUrl = whatsapp ? validWhatsappChannelUrl(whatsapp.openUrl) : null;
  if (waUrl) result.push({ id: "whatsapp", openUrl: waUrl });

  const tgUrl = input.telegram?.linked === true ? validTelegramChannelUrl(input.telegram.openUrl) : null;
  if (tgUrl) result.push({ id: "telegram", openUrl: tgUrl });

  const slackUrl = input.slack?.connected === true ? validSlackChannelUrl(input.slack.openUrl) : null;
  if (slackUrl) result.push({ id: "slack", openUrl: slackUrl });

  return result;
}

/** Build a deep link that opens Waka in a connected external chat app, prefilling the skill command where supported. */
export function skillChannelHref(channel: ConnectedSkillChannel, name: string, prompt?: string): string {
  if (channel.id === "slack") return channel.openUrl;
  const command = skillCommandText(name, prompt);
  const url = new URL(channel.openUrl);
  url.searchParams.set("text", command);
  return url.toString();
}

function managedShowcaseOf(name: string): (ShowcaseTemplate & { hasSolutionArticle: boolean }) | undefined {
  const solution = skillSolutionOf(name);
  if (solution) {
    const coverSrc = solution.locales.en.cover?.src;
    return {
      category: solution.category,
      setup: solution.setup,
      featured: solution.featured,
      order: solution.order,
      ...(coverSrc
        ? {
            cover: {
              src: coverSrc,
              alt: {
                en: solution.locales.en.cover?.alt ?? solution.locales.en.title,
                zh: solution.locales.zh.cover?.alt ?? solution.locales.zh.title,
                "pt-BR": solution.locales["pt-BR"].cover?.alt ?? solution.locales["pt-BR"].title,
                de: solution.locales.de.cover?.alt ?? solution.locales.de.title,
              },
            },
          }
        : {}),
      title: {
        en: solution.locales.en.title,
        zh: solution.locales.zh.title,
        "pt-BR": solution.locales["pt-BR"].title,
        de: solution.locales.de.title,
      },
      tagline: {
        en: solution.locales.en.tagline,
        zh: solution.locales.zh.tagline,
        "pt-BR": solution.locales["pt-BR"].tagline,
        de: solution.locales.de.tagline,
      },
      deliverable: {
        en: solution.locales.en.deliverable,
        zh: solution.locales.zh.deliverable,
        "pt-BR": solution.locales["pt-BR"].deliverable,
        de: solution.locales.de.deliverable,
      },
      prompts: {
        en: solution.locales.en.prompts,
        zh: solution.locales.zh.prompts,
        "pt-BR": solution.locales["pt-BR"].prompts,
        de: solution.locales.de.prompts,
      },
      hasSolutionArticle: true,
    };
  }
  if (Object.hasOwn(MANAGED_SHOWCASE_FALLBACK, name)) {
    return { ...MANAGED_SHOWCASE_FALLBACK[name]!, hasSolutionArticle: false };
  }
  return undefined;
}

/** Resolve curated or fallback presentation metadata for any managed or team skill. */
export function showcaseForSkill(input: {
  name: string;
  description: string;
  source: "managed" | "team";
  enabled: boolean;
  shadowed?: boolean;
  filesCount: number;
}, locale: Locale): SkillShowcaseCard {
  const curated = input.source === "managed" ? managedShowcaseOf(input.name) : undefined;
  if (curated) {
    return {
      name: input.name,
      source: "managed",
      category: curated.category,
      setup: curated.setup,
      featured: curated.featured,
      enabled: input.enabled,
      shadowed: Boolean(input.shadowed),
      title: curated.title[locale],
      tagline: curated.tagline[locale],
      deliverable: curated.deliverable[locale],
      prompts: curated.prompts[locale],
      filesCount: input.filesCount,
      ...(curated.cover ? { cover: { src: curated.cover.src, alt: curated.cover.alt[locale] } } : {}),
      ...(curated.hasSolutionArticle ? { solutionHref: skillSolutionLocalePath(input.name, locale) } : {}),
    };
  }
  return {
    name: input.name,
    source: input.source,
    category: "team",
    setup: "team",
    featured: false,
    enabled: input.enabled,
    shadowed: Boolean(input.shadowed),
    title: humanizeSkillName(input.name),
    tagline: input.description,
    deliverable: locale === "zh" ? "按团队技能约定交付" : locale === "pt-BR" ? "Entregável definido pela equipe" : locale === "de" ? "Vom Team festgelegtes Ergebnis" : "Team-defined output",
    prompts: [],
    filesCount: input.filesCount,
  };
}

/** Order cards so enabled flagship playbooks lead, followed by team skills, then other ready skills, then disabled ones. */
export function sortShowcaseCards(cards: readonly SkillShowcaseCard[]): SkillShowcaseCard[] {
  return [...cards].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const orderA = a.source === "managed" ? (managedShowcaseOf(a.name)?.order ?? 90) : 50;
    const orderB = b.source === "managed" ? (managedShowcaseOf(b.name)?.order ?? 90) : 50;
    if (orderA !== orderB) return orderA - orderB;
    return a.name.localeCompare(b.name);
  });
}

/**
 * The jobs the Web Chat quick-start strip leads with, in order, each titled as the request a member would make.
 * New members rarely clicked cards titled with playbook names, so the strip speaks in their words; these four run
 * without connecting anything first.
 */
const CHAT_STARTER_REQUESTS: readonly { name: string; title: LocalizedText }[] = [
  {
    name: "b2b-lead-finder",
    title: { en: "Find me new customers", zh: "帮我找一批客户", "pt-BR": "Encontre novos clientes para mim", de: "Finde neue Kunden für mich" },
  },
  {
    name: "ad-library-spy",
    title: {
      en: "Show me what competitors are advertising",
      zh: "看看对手在投什么广告",
      "pt-BR": "Mostre o que os concorrentes estão anunciando",
      de: "Zeig mir, was die Konkurrenz bewirbt",
    },
  },
  {
    name: "competitor-site-intel",
    title: {
      en: "Compare my site with competitors",
      zh: "对比我和对手的网站",
      "pt-BR": "Compare meu site com os concorrentes",
      de: "Vergleiche meine Website mit der Konkurrenz",
    },
  },
  {
    name: "account-tracker",
    title: {
      en: "Track competitor accounts every week",
      zh: "每周盯住几个对手的账号",
      "pt-BR": "Acompanhe contas de concorrentes toda semana",
      de: "Beobachte Konkurrenz-Accounts jede Woche",
    },
  },
];

/**
 * Pick up to `limit` Waka playbooks for the Web Chat quick-start strip; team skills are not listed.
 * The curated requests come first under their request title. When one is disabled or replaced by a team skill,
 * the next featured playbook takes its place under its own title.
 */
export function featuredChatStarters(
  managed: readonly { name: string; description: string; files: string[]; enabled: boolean; shadowed: boolean }[],
  team: readonly { name: string; description: string; paths: string[]; enabled: boolean }[],
  locale: Locale,
  limit = 4,
): SkillShowcaseCard[] {
  const teamNames = new Set(team.filter((skill) => skill.enabled).map((skill) => skill.name));
  const cards = managed
    .filter((skill) => skill.enabled && isGalleryManagedSkill(skill.name) && !teamNames.has(skill.name))
    .map((skill) =>
      showcaseForSkill({ name: skill.name, description: skill.description, source: "managed", enabled: true, shadowed: skill.shadowed, filesCount: skill.files.length }, locale),
    );
  const curated = CHAT_STARTER_REQUESTS.flatMap((request) => {
    const card = cards.find((item) => item.name === request.name);
    return card ? [{ ...card, title: request.title[locale] }] : [];
  });
  const curatedNames = new Set(curated.map((card) => card.name));
  const others = sortShowcaseCards(cards).filter((card) => card.featured && !curatedNames.has(card.name));
  return [...curated, ...others].slice(0, limit);
}

export const CURATED_MANAGED_SKILL_NAMES = [...new Set([...Object.keys(MANAGED_SHOWCASE_FALLBACK), ...SKILL_SOLUTION_SLUGS])];
