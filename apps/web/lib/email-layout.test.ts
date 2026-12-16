import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { renderEmailHtml } from "./email-layout";

describe("email layout", () => {
  it("escapes every value and draws the code, button, link and footer", () => {
    const html = renderEmailHtml({
      locale: "en",
      subject: "Join <Tea>",
      preheader: "Hi <b>",
      title: ["Join ", { accent: "<Tea>" }],
      paragraphs: ["Line <one>\nLine two"],
      code: "042917",
      quote: { label: "Summary", text: "<script>" },
      action: { label: "Accept", url: "https://waka.example/invite/a?b=1&c=<2>" },
      showLink: true,
      note: "Ignore <me>",
      reason: "Because <you>",
      baseURL: "https://waka.example/",
    });
    assert.doesNotMatch(html, /<Tea>|<one>|<b>|<script>|<me>|<you>|<2>/);
    assert.match(html, /<title>Join &lt;Tea&gt;<\/title>/);
    assert.match(html, /color:#1029d6">&lt;Tea&gt;<\/span>/);
    assert.match(html, /Line &lt;one&gt;<br>Line two/);
    assert.ok(html.includes(">042917<"));
    assert.match(html, /href="https:\/\/waka\.example\/invite\/a\?b=1&amp;c=&lt;2&gt;"/);
    assert.match(html, /src="https:\/\/waka\.example\/email\/waka-mark\.png"/);
    assert.match(html, /<a href="https:\/\/waka\.example\/"[^>]*>Waka, your AI coworker<\/a>/);
    assert.match(html, /url\('https:\/\/waka\.example\/editorial\/fonts\/dm-sans\.woff2'\)/);
    assert.match(html, /If the button does not work/);
  });

  it("lets long words and links wrap inside the card", () => {
    const html = renderEmailHtml({ locale: "de", subject: "s", title: ["t"], paragraphs: ["p"], baseURL: null });
    assert.match(html, /<td class="waka-card"[^>]*word-break:break-word/);
  });

  it("leaves out the logo, fonts and home link without a public origin", () => {
    const html = renderEmailHtml({ locale: "zh", subject: "s", title: ["t"], paragraphs: [], baseURL: null });
    assert.doesNotMatch(html, /<img|@font-face|href=/);
    assert.match(html, /<html lang="zh-Hans">/);
    assert.match(html, /Waka，你的 AI 同事/);
  });

  it("localizes the footer and the link fallback", () => {
    for (const [locale, tagline] of [["pt-BR", "seu colega de trabalho com IA"], ["de", "Ihr KI-Kollege"]] as const) {
      const html = renderEmailHtml({
        locale, subject: "s", title: ["t"], paragraphs: [], action: { label: "Go", url: "https://x.example" }, showLink: true, baseURL: null,
      });
      assert.match(html, new RegExp(tagline));
      assert.doesNotMatch(html, /your AI coworker|If the button/);
    }
  });
});
