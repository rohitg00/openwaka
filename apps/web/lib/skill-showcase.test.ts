import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { managedSkillNames } from "@/lib/api/managed-skills";
import { LOCALES } from "@/lib/locale";
import { skillSolutionLocalePath, skillSolutionOf } from "@/lib/skill-solutions";
import {
  CURATED_MANAGED_SKILL_NAMES,
  HIDDEN_UTILITY_MANAGED_SKILLS,
  featuredChatStarters,
  humanizeSkillName,
  isGalleryManagedSkill,
  resolveConnectedSkillChannels,
  showcaseForSkill,
  skillChannelHref,
  skillChatHref,
  skillCommandText,
  sortShowcaseCards,
} from "@/lib/skill-showcase";

describe("skill-showcase", () => {
  it("provides localized showcase metadata for every visible managed skill and hides built-in file-format utilities", () => {
    for (const hidden of ["docx", "pdf", "pptx", "xlsx"]) {
      assert.equal(isGalleryManagedSkill(hidden), false, `${hidden} should be hidden from the /skills gallery`);
      assert.equal(CURATED_MANAGED_SKILL_NAMES.includes(hidden), false, `${hidden} should not have a gallery card`);
    }
    const visibleManaged = managedSkillNames.filter((name) => !HIDDEN_UTILITY_MANAGED_SKILLS.has(name));
    assert.ok(visibleManaged.length >= 4);
    for (const name of visibleManaged) {
      assert.ok(CURATED_MANAGED_SKILL_NAMES.includes(name), `missing showcase entry for visible managed skill ${name}`);
      for (const locale of LOCALES) {
        const card = showcaseForSkill({ name, description: "desc", source: "managed", enabled: true, filesCount: 2 }, locale);
        assert.ok(card.title.trim().length > 0, `${name}.${locale}.title`);
        assert.ok(card.tagline.trim().length > 0, `${name}.${locale}.tagline`);
        assert.ok(card.deliverable.trim().length > 0, `${name}.${locale}.deliverable`);
        assert.ok(card.prompts.length >= 2, `${name}.${locale}.prompts`);
      }
    }
  });

  it("reads showcase card fields from compiled solution.md for all curated managed skills", () => {
    for (const name of ["influencer-outreach", "ad-library-spy", "b2b-lead-finder", "amazon-category-report", "keyword-niche-research", "competitor-site-intel", "ai-visibility-check", "social-trend-radar", "demand-signal-finder", "voice-of-customer-miner", "account-tracker", "cn-content-research"] as const) {
      const compiled = skillSolutionOf(name);
      assert.ok(compiled, `${name} has a compiled solution.md`);
      for (const locale of LOCALES) {
        const card = showcaseForSkill(
          { name, description: "fallback", source: "managed", enabled: true, filesCount: 4 },
          locale,
        );
        assert.equal(card.title, compiled.locales[locale].title);
        assert.equal(card.tagline, compiled.locales[locale].tagline);
        assert.equal(card.deliverable, compiled.locales[locale].deliverable);
        assert.deepEqual(card.prompts, compiled.locales[locale].prompts);
        assert.equal(card.solutionHref, skillSolutionLocalePath(name, locale));
        assert.equal(card.cover?.src, `/solutions/${name}/cover.png`);
        assert.ok(card.cover && card.cover.alt.trim().length > 10, `${name}.${locale} cover alt`);
      }
    }
  });

  it("builds clean chat prefill URLs and slash command strings", () => {
    assert.equal(
      skillChatHref("influencer-outreach", "Find 20 Japan skincare creators"),
      "/chat?prompt=%2Finfluencer-outreach+Find+20+Japan+skincare+creators",
    );
    assert.equal(skillChatHref("ad-library-spy"), "/chat?prompt=%2Fad-library-spy+");
    assert.equal(skillCommandText("b2b-lead-finder", "Munich dealers"), "/b2b-lead-finder Munich dealers");
    assert.equal(humanizeSkillName("weekly-sales-report"), "Weekly sales report");
  });

  it("prioritizes enabled featured playbooks and excludes disabled or hidden utility skills from chat starters", () => {
    const managed = [
      { name: "xlsx", description: "Excel", files: ["SKILL.md"], enabled: true, shadowed: false },
      { name: "pdf", description: "PDF", files: ["SKILL.md"], enabled: true, shadowed: false },
      { name: "influencer-outreach", description: "Influencers", files: ["SKILL.md"], enabled: true, shadowed: false },
      { name: "ad-library-spy", description: "Ads", files: ["SKILL.md"], enabled: false, shadowed: false },
      { name: "b2b-lead-finder", description: "Leads", files: ["SKILL.md"], enabled: true, shadowed: false },
      { name: "amazon-category-report", description: "Amazon", files: ["SKILL.md"], enabled: true, shadowed: false },
    ];
    const starters = featuredChatStarters(managed, [], "en", 4);
    // The curated request leads under the member's own words; a disabled one gives its place to the next featured playbook.
    assert.deepEqual(
      starters.map((card) => card.name),
      ["b2b-lead-finder", "influencer-outreach", "amazon-category-report"],
    );
    assert.deepEqual(starters.slice(0, 2).map((card) => card.title), ["Find me new customers", "Influencer Discovery & Outreach"]);
    assert.equal(featuredChatStarters(managed, [], "zh", 1)[0]!.title, "帮我找一批客户");
    const all = ["b2b-lead-finder", "ad-library-spy", "competitor-site-intel", "account-tracker", "influencer-outreach"]
      .map((name) => ({ name, description: name, files: ["SKILL.md"], enabled: true, shadowed: false }));
    assert.deepEqual(
      featuredChatStarters(all, [], "en", 4).map((card) => card.title),
      ["Find me new customers", "Show me what competitors are advertising", "Compare my site with competitors", "Track competitor accounts every week"],
    );

    const sorted = sortShowcaseCards([
      showcaseForSkill({ name: "amazon-category-report", description: "a", source: "managed", enabled: false, filesCount: 1 }, "en"),
      showcaseForSkill({ name: "custom-ops", description: "Team ops", source: "team", enabled: true, filesCount: 2 }, "en"),
      showcaseForSkill({ name: "influencer-outreach", description: "i", source: "managed", enabled: true, filesCount: 3 }, "en"),
    ]);
    assert.deepEqual(sorted.map((c) => c.name), ["influencer-outreach", "custom-ops", "amazon-category-report"]);
  });

  it("ignores Object.prototype property names and keeps team overrides separate from curated managed copy", () => {
    for (const protoName of ["constructor", "toString", "__proto__"]) {
      const card = showcaseForSkill({ name: protoName, description: "Custom team skill", source: "team", enabled: true, filesCount: 1 }, "en");
      assert.equal(card.source, "team");
      assert.equal(card.category, "team");
      assert.equal(card.tagline, "Custom team skill");
    }

    const teamOverride = showcaseForSkill(
      { name: "influencer-outreach", description: "Only summarize our internal creator list into Markdown.", source: "team", enabled: true, filesCount: 1 },
      "en",
    );
    assert.equal(teamOverride.source, "team");
    assert.equal(teamOverride.tagline, "Only summarize our internal creator list into Markdown.");
    assert.equal(teamOverride.prompts.length, 0);

    const starters = featuredChatStarters(
      [{ name: "influencer-outreach", description: "Official", files: ["SKILL.md"], enabled: true, shadowed: true }],
      [{ name: "influencer-outreach", description: "Only summarize our internal creator list into Markdown.", paths: ["SKILL.md"], enabled: true }],
      "en",
      4,
    );
    // Team skills are not playbooks: an override hides the official starter and is not listed itself.
    assert.equal(starters.length, 0);
  });

  it("exposes only connected, validated external chat channels and prefills skill commands where supported", () => {
    assert.deepEqual(
      resolveConnectedSkillChannels({
        channelViews: [{ platform: "whatsapp", phase: "not_bound", openUrl: "https://wa.me/15550001111" }],
        telegram: { linked: false, openUrl: "https://t.me/waka_bot" },
        slack: { connected: false, openUrl: "https://slack.com/app_redirect?app=A1&team=T1" },
      }),
      [],
    );

    const channels = resolveConnectedSkillChannels({
      channelViews: [{ platform: "whatsapp", phase: "connected", openUrl: "https://wa.me/15550001111" }],
      telegram: { linked: true, openUrl: "https://t.me/waka_bot" },
      slack: { connected: true, openUrl: "https://slack.com/app_redirect?app=A0CP76MTHLH&team=T0AN0BWKK09" },
    });
    assert.deepEqual(channels.map((c) => c.id), ["whatsapp", "telegram", "slack"]);

    assert.equal(
      skillChannelHref(channels[0]!, "ad-library-spy", "Audit Allbirds ads"),
      "https://wa.me/15550001111?text=%2Fad-library-spy+Audit+Allbirds+ads",
    );
    assert.equal(
      skillChannelHref(channels[1]!, "ad-library-spy", "Audit Allbirds ads"),
      "https://t.me/waka_bot?text=%2Fad-library-spy+Audit+Allbirds+ads",
    );
    assert.equal(
      skillChannelHref(channels[2]!, "ad-library-spy", "Audit Allbirds ads"),
      "https://slack.com/app_redirect?app=A0CP76MTHLH&team=T0AN0BWKK09",
    );

    // Rejects invalid/untrusted URLs even when marked connected.
    assert.deepEqual(
      resolveConnectedSkillChannels({
        channelViews: [{ platform: "whatsapp", phase: "connected", openUrl: "https://evil.example/123" }],
        telegram: { linked: true, openUrl: "https://evil.example/bot" },
        slack: { connected: true, openUrl: "https://evil.example/app_redirect?app=A1&team=T1" },
      }),
      [],
    );
  });
});
