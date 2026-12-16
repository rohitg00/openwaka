// Admin/member role visibility (with teamAdmins name + email) and in-chat WhatsApp / Telegram / Slack connect cards in Web chat.
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { startFakeSlack } from "../fake-slack.mjs";
import { test } from "../harness.mjs";

const modelId = "anthropic/claude-sonnet-5.5";
const tgToken = "123456:e2e-chat-connect-tg";
const tgSender = 889900112;
const waPhoneId = "777512";
const waDisplayNumber = "15550005120";
const waSecret = "e2e-chat-connect-wa-secret";
const waSender = "5511999995120";

const sse = (part) => `data: ${JSON.stringify(part)}\n\n`;
const finish = (toolCalls) => ({
  type: "finish",
  finishReason: { unified: toolCalls ? "tool-calls" : "stop" },
  providerMetadata: { gateway: { cost: "0.000080" } },
  usage: { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 5, text: 5 } },
});
const reply = (id, text) => sse({ type: "text-start", id }) + sse({ type: "text-delta", id, delta: text }) + sse({ type: "text-end", id }) + sse(finish(false));
const toolCall = (id, name, input) => sse({ type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify(input) }) + sse(finish(true));

function lastUserText(prompt) {
  const user = prompt.filter((m) => m.role === "user").at(-1);
  const content = Array.isArray(user?.content) ? user.content : [{ type: "text", text: String(user?.content ?? "") }];
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

function toolResultText(prompt, toolCallId) {
  for (const message of prompt) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.toolCallId === toolCallId) return JSON.stringify(part.output ?? part);
    }
  }
  return "";
}

function hasToolResult(prompt, toolCallId) {
  return prompt.some((m) => m.role === "tool" && m.content.some((p) => p.toolCallId === toolCallId));
}

const INTRO = "Hi, I'm Waka.";

test("web: Waka knows admin role and teamAdmins, connects WhatsApp and Telegram from chat, and connects Slack from chat for admins only", async (t) => {
  const admin = await t.user("Tom Admin");
  const team = await t.team(admin, "Chat Connect Team");
  const member = await t.member(admin, team, "Mia Member");

  const slack = await startFakeSlack({ teamId: "TCHATAPP", workspaceName: "Chat Connect Workspace" });
  const observedMemberChatAppTools = [];
  const observedAdminChatAppTools = [];
  const tgCalls = [];

  const fake = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const input = raw ? JSON.parse(raw) : {};
    if (req.method === "GET" && req.url === "/v1/models/catalog") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        models: [{ slug: modelId, providers: [{ provider: "anthropic", providerModelId: "claude-sonnet-5.5", contextWindowTokens: 200_000 }] }],
        providerAliases: {},
      }));
      return;
    }
    if (req.url?.startsWith(`/bot${tgToken}/`)) {
      const method = req.url.split("/").at(-1);
      tgCalls.push({ method, input });
      const result = method === "getMe" ? { id: 123456, is_bot: true, first_name: "Waka", username: "WakaChatConnectBot" }
        : method === "sendMessage" ? { message_id: tgCalls.length + 100, date: 1780000000, chat: { type: "private", id: Number(input.chat_id) }, text: input.text }
          : true;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
      return;
    }
    if (req.method === "POST" && req.url?.endsWith(`/${waPhoneId}/messages`)) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: [{ id: "wamid.connect1" }] }));
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/language-model")) return void res.writeHead(404).end();

    const said = lastUserText(input.prompt);
    const chatAppTool = (input.tools ?? []).find((tool) => tool.name === "connect_chat_app");
    const channelEnum = chatAppTool?.inputSchema?.properties?.channel?.enum ?? [];
    res.setHeader("content-type", "text/event-stream");

    if (said.includes("opened web chat with you for the first time")) return void res.end(reply("intro", INTRO));

    if (said.includes("Am I an admin")) {
      const callId = said.includes("member check") ? "manual-member" : "manual-admin";
      if (!hasToolResult(input.prompt, callId)) {
        if (said.includes("member check")) observedMemberChatAppTools.push(channelEnum);
        else observedAdminChatAppTools.push(channelEnum);
        return void res.end(toolCall(callId, "manual", { action: "list" }));
      }
      const rawOut = toolResultText(input.prompt, callId);
      const isAdmin = rawOut.includes('"memberRole":"admin"');
      const hasAdminEmail = rawOut.includes(admin.email);
      const text = isAdmin
        ? `You are a team Admin. Current admins: ${admin.name} (${admin.email}).`
        : hasAdminEmail
          ? `You are a Member (not an admin). To connect Slack for the team, contact an admin: ${admin.name} (${admin.email}).`
          : "Missing admin info.";
      return void res.end(reply("role-reply", text));
    }

    if (said.includes("Connect my WhatsApp")) {
      if (!hasToolResult(input.prompt, "connect-wa")) {
        return void res.end(toolCall("connect-wa", "connect_chat_app", { channel: "whatsapp", language: "en" }));
      }
      const ok = toolResultText(input.prompt, "connect-wa").includes('"status":"connected"');
      return void res.end(reply("wa-done", ok ? "WhatsApp is now linked to your account." : "WhatsApp link failed."));
    }

    if (said.includes("Connect my Telegram")) {
      if (!hasToolResult(input.prompt, "connect-tg")) {
        return void res.end(toolCall("connect-tg", "connect_chat_app", { channel: "telegram", language: "en" }));
      }
      const ok = toolResultText(input.prompt, "connect-tg").includes('"status":"connected"');
      return void res.end(reply("tg-done", ok ? "Telegram is now linked to your account." : "Telegram link failed."));
    }

    if (said.includes("Connect Slack")) {
      if (!hasToolResult(input.prompt, "connect-slack")) {
        return void res.end(toolCall("connect-slack", "connect_chat_app", { channel: "slack", language: "en" }));
      }
      const ok = toolResultText(input.prompt, "connect-slack").includes("Chat Connect Workspace");
      return void res.end(reply("slack-done", ok ? "Slack workspace Chat Connect Workspace is now connected." : "Slack connect failed."));
    }

    res.end(reply("echo", `echo: ${said}`));
  }).listen(0, "127.0.0.1");
  await once(fake, "listening");
  const fakeOrigin = `http://127.0.0.1:${fake.address().port}`;

  let web;
  try {
    const { PORT, BETTER_AUTH_URL, WAKA_NEXT_DIST_DIR, ...stackEnv } = t.stack.env;
    web = await t.stack.startWeb("web-chat-app-connect", {
      ...stackEnv,
      ...slack.env,
      TELEGRAM_BOT_TOKEN: tgToken,
      WAKA_E2E_TELEGRAM_ORIGIN: fakeOrigin,
      WHATSAPP_PHONE_NUMBER_ID: waPhoneId,
      WHATSAPP_DISPLAY_NUMBER: waDisplayNumber,
      WHATSAPP_ACCESS_TOKEN: "test-whatsapp-token",
      WHATSAPP_APP_SECRET: waSecret,
      WHATSAPP_VERIFY_TOKEN: "test-whatsapp-verify-token",
      WHATSAPP_API_URL: fakeOrigin,
      WAKA_E2E_GATEWAY_ORIGIN: fakeOrigin,
      WAKA_MODEL: modelId,
      AI_GATEWAY_API_KEY: "test-gateway-key",
      WAKA_E2E_BASE_SANDBOX: "1",
      AISA_API_KEY: "",
      RESEND_API_KEY: "",
    }, { cleanEnv: true });

    const tgSecret = createHmac("sha256", stackEnv.BETTER_AUTH_SECRET).update("waka:telegram-webhook:").update(tgToken).digest("hex");

    // 1. Non-admin member: role check returns Member + admin name/email, and connect_chat_app exposes ["whatsapp", "telegram"].
    const memberPage = await t.page(member);
    await memberPage.goto(web.url + "/chat");
    const memberReplies = memberPage.locator(".is-assistant");
    await memberReplies.filter({ hasText: INTRO }).waitFor({ timeout: 90_000 });
    const memberInput = memberPage.getByRole("textbox", { name: "Message Waka" });
    // A reply's text shows before its stream ends, and Enter does nothing until then.
    await memberPage.getByRole("button", { name: "Send", exact: true }).waitFor();
    await memberInput.fill("Am I an admin? (member check)");
    await memberInput.press("Enter");
    await memberReplies.filter({ hasText: admin.email }).waitFor({ timeout: 60_000 });
    t.assert.deepEqual(observedMemberChatAppTools[0], ["whatsapp", "telegram"]);

    // 1b. Member connects WhatsApp from Web chat -> card button -> /channels?connect=whatsapp dialog -> webhook -> chat resumes!
    await memberPage.getByRole("button", { name: "Send", exact: true }).waitFor();
    await memberInput.fill("Connect my WhatsApp");
    await memberInput.press("Enter");
    const waCard = memberPage.locator('[data-slot="chat-sign-in-card"]').first();
    await waCard.waitFor({ timeout: 60_000 });
    await waCard.locator("img").waitFor({ timeout: 30_000 });
    await memberPage.waitForFunction(
      () => {
        const img = document.querySelector('[data-slot="chat-sign-in-card"] img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      },
      null,
      { timeout: 30_000 },
    );
    await t.screenshot(memberPage, "web-whatsapp-card", { caption: "Web chat shows the WhatsApp connect card with WhatsApp icon for a member." });

    const waPopupPromise = memberPage.context().waitForEvent("page");
    await waCard.getByRole("link").click();
    const waPopup = await waPopupPromise;
    const waDialog = waPopup.getByRole("dialog", { name: "WhatsApp" });
    await waDialog.waitFor({ timeout: 30_000 });
    const waOpenBtn = waDialog.getByRole("link", { name: "Open WhatsApp and send" });
    await waOpenBtn.waitFor({ timeout: 30_000 });
    const waHref = await waOpenBtn.getAttribute("href");
    t.assert.ok(waHref && waHref.startsWith(`https://wa.me/${waDisplayNumber}?text=`), `unexpected WhatsApp bind link: ${waHref}`);
    const waCode = new URL(waHref).searchParams.get("text");
    t.assert.ok(waCode, `expected WhatsApp bind code in ${waHref}`);
    const qrSrc = await waDialog.locator("img").getAttribute("src");
    t.assert.ok(qrSrc?.startsWith("data:image/png;base64,"), "expected QR image inside WhatsApp link dialog");
    await waDialog.getByText("Waiting for your message in WhatsApp").waitFor({ timeout: 10_000 });
    await waPopup.waitForURL((url) => url.pathname === "/channels" && !url.searchParams.has("connect"), { timeout: 15_000 });
    await t.screenshot(waPopup, "web-whatsapp-dialog", { caption: "Clicking the in-chat WhatsApp button lands directly on the Chat apps WhatsApp link dialog with QR code." });

    // Deliver signed WhatsApp inbound webhook with the bind code extracted from the dialog.
    const waPayload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{
        id: "WABA_1",
        changes: [{
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: waDisplayNumber, phone_number_id: waPhoneId },
            contacts: [{ profile: { name: "Mia" }, wa_id: waSender }],
            messages: [{
              from: waSender,
              id: "wamid.INBOUND_BIND_1",
              timestamp: String(Math.floor(Date.now() / 1000)),
              text: { body: waCode },
              type: "text",
            }],
          },
        }],
      }],
    });
    const waSig = createHmac("sha256", waSecret).update(waPayload).digest("hex");
    const waWebhookRes = await fetch(web.url + "/eve/v1/whatsapp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${waSig}` },
      body: waPayload,
    });
    t.assert.equal(waWebhookRes.status, 200, await waWebhookRes.text());

    // Original web chat automatically resumes, confirms WhatsApp is linked, and flips the card to connected!
    await memberReplies.filter({ hasText: "WhatsApp is now linked to your account." }).waitFor({ timeout: 60_000 });
    await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"]').first().waitFor({ timeout: 30_000 });
    t.assert.equal(await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"] a').count(), 0);
    await memberPage.reload();
    await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"]').first().waitFor({ timeout: 30_000 });
    t.assert.equal(await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"] a').count(), 0);
    await t.screenshot(memberPage, "web-whatsapp-resumed", { caption: "After WhatsApp binding completes, the original web chat resumes and updates the card to connected." });
    await waPopup.close();

    // 2. Member connects Telegram from Web chat -> card button -> /connect/<token> -> /start <code> -> chat resumes!
    await memberPage.getByRole("button", { name: "Send", exact: true }).waitFor();
    await memberInput.fill("Connect my Telegram");
    await memberInput.press("Enter");
    const tgCard = memberPage.locator('[data-slot="chat-sign-in-card"][data-state="open"]').first();
    await tgCard.waitFor({ timeout: 60_000 });
    await t.screenshot(memberPage, "web-telegram-card", { caption: "Web chat shows the Telegram connect card with brand icon for a non-admin member." });

    // Because the member is already signed in as the link owner, opening /connect/<token> redirects directly
    // through GET /api/connect/start?token=... to https://t.me/<bot>?start=<code> without stopping on the confirm page.
    // Intercept the initial /connect/<token> request (Playwright routes don't fire on redirect hops) and step through
    // the two localhost redirects with maxRedirects: 0 so Chromium stays local and never reaches external t.me.
    let tgDeepLink = "";
    await memberPage.context().route("**/connect/*", async (route) => {
      const url = route.request().url();
      if (url.endsWith("/icon") || url.includes("/done")) return route.continue();
      const pageRes = await route.fetch({ maxRedirects: 0 });
      const startLoc = pageRes.headers().location ?? "";
      t.assert.ok(startLoc.startsWith("/api/connect/start?"), `expected direct redirect to /api/connect/start, got status=${pageRes.status()} location=${startLoc}`);
      const startRes = await memberPage.request.get(new URL(startLoc, web.url).href, {
        maxRedirects: 0,
        headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      });
      tgDeepLink = startRes.headers().location ?? "";
      await route.fulfill({ status: 200, contentType: "text/html", body: "<h1>Opened Telegram</h1>" });
    });
    const tgPopupPromise = memberPage.context().waitForEvent("page");
    await tgCard.getByRole("link").click();
    const tgPopup = await tgPopupPromise;
    await tgPopup.getByText("Opened Telegram").waitFor({ timeout: 30_000 });
    await memberPage.context().unroute("**/connect/*");
    t.assert.ok(tgDeepLink.startsWith("https://t.me/WakaChatConnectBot?start="), `unexpected Telegram redirect: ${tgDeepLink}`);
    const code = new URL(tgDeepLink).searchParams.get("start");
    t.assert.ok(code && code.length === 32, `expected 32-char Telegram start code, got ${tgDeepLink}`);

    // Simulate Telegram /start <code> webhook delivery.
    const tgWebhookRes = await fetch(web.url + "/eve/v1/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": tgSecret },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 10, date: 1780000000,
          chat: { type: "private", id: tgSender },
          from: { id: tgSender, is_bot: false, first_name: "Mia" },
          text: `/start ${code}`,
        },
      }),
    });
    t.assert.equal(tgWebhookRes.status, 200);

    // Original web chat automatically resumes, confirms Telegram is linked, and updates the connect card to settled state!
    await memberReplies.filter({ hasText: "Telegram is now linked to your account." }).waitFor({ timeout: 60_000 });
    await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"]').nth(1).waitFor({ timeout: 30_000 });
    t.assert.equal(await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"] a').count(), 0);
    await memberPage.reload();
    await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"]').nth(1).waitFor({ timeout: 30_000 });
    t.assert.equal(await memberPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"] a').count(), 0);
    await t.screenshot(memberPage, "web-telegram-resumed", { caption: "After Telegram /start binding completes, the original web chat resumes and updates the connect card to connected." });
    await tgPopup.close();

    // 3. Admin: role check returns Admin, connect_chat_app exposes ["whatsapp", "telegram", "slack"], and Web Slack connect completes OAuth + resumes!
    const adminPage = await t.page(admin);
    await adminPage.goto(web.url + "/chat");
    const adminReplies = adminPage.locator(".is-assistant");
    await adminReplies.filter({ hasText: INTRO }).waitFor({ timeout: 90_000 });
    const adminInput = adminPage.getByRole("textbox", { name: "Message Waka" });
    await adminPage.getByRole("button", { name: "Send", exact: true }).waitFor();
    await adminInput.fill("Am I an admin? (admin check)");
    await adminInput.press("Enter");
    await adminReplies.filter({ hasText: "You are a team Admin." }).waitFor({ timeout: 60_000 });
    t.assert.deepEqual(observedAdminChatAppTools[0], ["whatsapp", "telegram", "slack"]);

    await adminPage.getByRole("button", { name: "Send", exact: true }).waitFor();
    await adminInput.fill("Connect Slack for our team");
    await adminInput.press("Enter");
    const slackCard = adminPage.locator('[data-slot="chat-sign-in-card"]').first();
    await slackCard.waitFor({ timeout: 60_000 });
    await t.screenshot(adminPage, "web-slack-card", { caption: "Admin sees the Slack connect card with Slack brand icon inside Web chat." });

    // Because the admin is already signed in as the link owner, clicking the card skips /connect/<token>
    // through GET /api/connect/start?token=... and lands directly on Slack OAuth approval.
    const slackPopupPromise = adminPage.context().waitForEvent("page");
    await slackCard.getByRole("link").click();
    const slackPopup = await slackPopupPromise;
    await slackPopup.getByRole("link", { name: "Allow" }).waitFor({ timeout: 30_000 });
    await slackPopup.getByRole("link", { name: "Allow" }).click();
    await slackPopup.waitForURL(/\/connect\/done\?.*state=connected.*svc=slack/, { timeout: 30_000 });
    await t.screenshot(slackPopup, "slack-connect-done", { caption: "After Slack OAuth approval, /connect/done displays the connected state with Slack icon." });

    // Original admin web chat automatically resumes, confirms Slack is connected, and updates the connect card to settled state!
    await adminReplies.filter({ hasText: "Slack workspace Chat Connect Workspace is now connected." }).waitFor({ timeout: 60_000 });
    await adminPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"]').first().waitFor({ timeout: 30_000 });
    t.assert.equal(await adminPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"] a').count(), 0);
    await adminPage.reload();
    await adminPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"]').first().waitFor({ timeout: 30_000 });
    t.assert.equal(await adminPage.locator('[data-slot="chat-sign-in-card"][data-state="connected"] a').count(), 0);
    await t.screenshot(adminPage, "web-slack-resumed", { caption: "Original admin web chat automatically resumes and updates the Slack connect card to connected." });

    t.assert.deepEqual(memberPage.errors, []);
    t.assert.deepEqual(adminPage.errors, []);
  } finally {
    await web?.stop();
    await slack.close();
    fake.closeAllConnections();
    await new Promise((resolve) => fake.close(resolve));
  }
}, { timeout: 360_000 });
