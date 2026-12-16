import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { FAKE_MCP_TOKEN } from "../fake-mcp.mjs";
import { test, waitFor } from "../harness.mjs";

const modelId = "anthropic/claude-sonnet-5.5";

/** The latest user text in an AI Gateway language-model request. */
function lastUserText(prompt) {
  const user = prompt.filter((message) => message.role === "user").at(-1);
  const content = Array.isArray(user?.content) ? user.content : [{ type: "text", text: String(user?.content ?? "") }];
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

function finish(toolCalls, cost = "0.000080") {
  return {
    type: "finish",
    finishReason: { unified: toolCalls ? "tool-calls" : "stop" },
    providerMetadata: { gateway: { cost } },
    usage: { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 5, text: 5 } },
  };
}

const sse = (part) => `data: ${JSON.stringify(part)}\n\n`;

const COUNT = ["One, ", "two, ", "three, ", "four, ", "five, ", "six, ", "seven, ", "eight."];
/** The conversation settles scrolled to its end: a page at the bottom stays there when a message arrives. */
async function settlesAtBottom(page) {
  await page.waitForFunction(() => {
    let box = document.querySelector(".is-assistant")?.parentElement;
    while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    return box ? box.scrollHeight - box.scrollTop - box.clientHeight < 2 : false;
  }, null, { timeout: 10_000 });
}

// Let the POST reach Eve, then close the browser's reader before it sees the first frame.
async function disconnectNextChatStream(page) {
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (args[1]?.method !== "POST" || !response.url.endsWith("/eve/v1/web")) return response;
      window.fetch = original;
      await response.body.cancel();
      return new Response("", { headers: response.headers });
    };
  });
}

const INTRO = "Hi, I'm Waka, your team's AI coworker. I can find new customers, break down the ads a competitor is running, or compare websites. Try a suggestion below, or tell me what you need.";

test("web chat approves a scheduled task and shows its background result on the open page and after reload", async (t) => {
  const owner = await t.user("Web Schedule Owner");
  const team = await t.team(owner, "Web Schedules");
  const teammate = await t.member(owner, team, "Web Schedule Teammate");
  const title = "Morning stock check";
  const result = "The stock check found one backordered item.";
  let modelCalls = 0;
  const gateway = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models/catalog") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        models: [{ slug: modelId, providers: [{ provider: "anthropic", providerModelId: "claude-sonnet-5.5", contextWindowTokens: 200_000 }] }],
        providerAliases: {},
      }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== "POST" || !req.url?.endsWith("/language-model")) {
      res.writeHead(404).end();
      return;
    }
    const { prompt } = JSON.parse(Buffer.concat(chunks).toString());
    modelCalls++;
    const said = lastUserText(prompt);
    const approved = JSON.stringify(prompt).includes("web-schedule-create");
    if (said.includes("#e2e fail-model")) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Mock model error" } }));
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    if (said.includes("Schedule the morning stock check") && !approved) {
      res.end(sse({
        type: "tool-call", toolCallId: "web-schedule-create", toolName: "schedule_task",
        input: JSON.stringify({ title, instruction: "Check mock inventory.", kind: "interval", everyMinutes: 60 }),
      }) + sse(finish(true)));
      return;
    }
    if (said.includes("Run silently.")) {
      res.end(sse({ type: "tool-call", toolCallId: "web-schedule-silent", toolName: "no_reply", input: "{}" }) + sse(finish(true)));
      return;
    }
    const text = said.includes("Check mock inventory.") ? result : approved ? "The stock check is scheduled." : INTRO;
    res.end(sse({ type: "text-start", id: "r" }) + sse({ type: "text-delta", id: "r", delta: text }) +
      sse({ type: "text-end", id: "r" }) + sse(finish(false)));
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  let web;
  try {
    const { PORT, BETTER_AUTH_URL, WAKA_NEXT_DIST_DIR, ...stackEnv } = t.stack.env;
    web = await t.stack.startWeb("web-schedule", {
      ...stackEnv,
      WAKA_E2E_GATEWAY_ORIGIN: `http://127.0.0.1:${gateway.address().port}`,
      WAKA_MODEL: modelId,
      AI_GATEWAY_API_KEY: "test-gateway-key",
      RESEND_API_KEY: "",
      WAKA_BILLING: "1",
    }, { cleanEnv: true });
    const page = await t.page(owner);
    await page.goto(web.url + "/chat");
    const input = page.getByRole("textbox", { name: "Message Waka" });
    const replies = page.locator(".is-assistant");
    await replies.filter({ hasText: INTRO }).waitFor({ timeout: 60_000 });
    // The introduction's text shows before its stream ends, and Enter does nothing until then.
    await page.getByRole("button", { name: "Send" }).waitFor();
    await input.fill("Schedule the morning stock check");
    await input.press("Enter");
    await replies.filter({ hasText: `Schedule ${title}?` }).getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 60_000 });
    t.assert.deepEqual(await t.query('SELECT id FROM reminder WHERE "organizationId" = $1 AND title = $2', [team.id, title]), []);
    await page.getByRole("button", { name: "Send" }).waitFor();
    await input.fill("1");
    await input.press("Enter");
    await replies.filter({ hasText: "The stock check is scheduled." }).waitFor({ timeout: 60_000 });

    const tasksPath = `/api/orgs/${team.id}/reminders`;
    const tasks = await t.api(owner, tasksPath);
    const task = tasks.items.find((item) => item.title === title);
    t.assert.equal(task.channel, "web");
    t.assert.deepEqual(tasks.targets, [{ platform: "web" }]);
    const { reminder: silent } = await t.api(owner, tasksPath, {
      method: "POST",
      body: { title: "Quiet check", instruction: "Run silently.", schedule: { kind: "interval", everyMinutes: 60 }, platform: "web" },
    });
    // A run is unique per slot, so a second run of the same task needs an earlier slot.
    const makeDue = (id, minutesAgo = 1) => t.query(`UPDATE reminder SET "localStart" = date_trunc('minute', now() AT TIME ZONE "timeZone") - make_interval(mins => $2),
      "nextRunAt" = date_trunc('minute', now()) - make_interval(mins => $2) WHERE id = $1`, [id, minutesAgo]);
    const tickSchedules = async () => {
      const tick = await fetch(web.url + "/eve/v1/dev/schedules/reminders", { method: "POST" });
      const tickBody = await tick.text();
      t.assert.equal(tick.status, 200, tickBody);
    };
    for (const id of [task.id, silent.id]) await makeDue(id);
    // The page stays open with an unsent draft while the results arrive in the background.
    const draft = "A draft I have not sent yet";
    await input.fill(draft);
    await tickSchedules();
    await waitFor(async () => {
      const list = (await t.api(owner, tasksPath)).items;
      t.assert.equal(list.find((item) => item.id === task.id)?.runs[0]?.status, "delivered");
      t.assert.equal(list.find((item) => item.id === silent.id)?.runs[0]?.status, "completed");
      return true;
    }, { timeout: 60_000, message: "both web scheduled turns to settle" });
    const delivered = replies.filter({ hasText: result });
    // No reload: the open page rereads the history (every 30 s while visible).
    await delivered.getByText(`Scheduled task “${title}”`, { exact: true }).waitFor({ timeout: 45_000 });
    t.assert.equal(await delivered.count(), 1);
    t.assert.equal(await replies.filter({ hasText: "The stock check is scheduled." }).count(), 1);
    t.assert.equal(await input.inputValue(), draft);
    await settlesAtBottom(page);
    await t.screenshot(page, "scheduled-result-live", { caption: "A scheduled task's result appears in the open chat under a small label, without a reload; the unsent draft stays." });
    await page.reload();
    await delivered.getByText(`Scheduled task “${title}”`, { exact: true }).waitFor();
    t.assert.equal(await delivered.count(), 1);
    t.assert.equal(await replies.filter({ hasText: "Quiet check" }).count(), 0);
    const otherHistory = await fetch(web.url + "/eve/v1/web", { headers: { cookie: teammate.cookie } });
    t.assert.equal(otherHistory.status, 200);
    t.assert.doesNotMatch(await otherHistory.text(), /backordered item/);

    // The task's run history points to web chat for the reply.
    await page.goto(`${web.url}/reminders/${task.id}?tab=runs`);
    const openChat = page.getByRole("link", { name: "Open in web chat" });
    await openChat.waitFor({ timeout: 60_000 });
    await t.screenshot(page, "web-run-history", { caption: "A delivered web-chat run links to the reply in web chat." });
    await openChat.click();
    await page.waitForURL(/\/chat$/);
    t.assert.deepEqual(page.errors, []);

    // A member who reads Chinese gets the heading in Chinese, again on the open page.
    await t.query('UPDATE "user" SET locale = $1 WHERE id = $2', ["zh", owner.userId]);
    const zh = await t.page(owner, { locale: "zh" });
    await zh.goto(web.url + "/chat");
    await zh.locator(".is-assistant").filter({ hasText: result }).first().waitFor({ timeout: 60_000 });
    await makeDue(task.id, 10);
    await tickSchedules();
    await zh.locator(".is-assistant").getByText(`定时任务「${title}」`, { exact: true }).waitFor({ timeout: 75_000 });
    await settlesAtBottom(zh);
    await t.screenshot(zh, "scheduled-result-live-zh", { caption: "中文用户的定时任务结果同样直接出现在打开着的聊天页，标签为「定时任务」。" });
    t.assert.deepEqual(zh.errors, []);

    const failedTask = async (title, instruction) => {
      const { reminder } = await t.api(owner, tasksPath, {
        method: "POST",
        body: { title, instruction, schedule: { kind: "once", at: new Date(Date.now() + 172_800_000).toISOString().slice(0, 16) }, platform: "web" },
      });
      await makeDue(reminder.id);
      return reminder.id;
    };

    const modelFailure = await failedTask("Model check", "#e2e fail-model");
    await tickSchedules();
    const zhNotice = "「Model check」运行时出错，未能完成。请重试或查看任务。";
    await zh.reload();
    await zh.getByText(zhNotice, { exact: true }).waitFor({ timeout: 60_000 });
    await settlesAtBottom(zh);
    await t.screenshot(zh, "scheduled-failure-zh", { caption: "定时任务运行出错时，目标聊天收到一条中文提示。" });

    await t.query('UPDATE "user" SET locale = $1 WHERE id = $2', ["en", owner.userId]);
    await t.query('UPDATE credit_grant SET "remainingMicros" = 0 WHERE "organizationId" = $1', [team.id]);
    const creditFailure = await failedTask("Evening reminder", "Remind me to close the shop.");
    const beforeCredits = modelCalls;
    await tickSchedules();
    await tickSchedules();
    const enNotice = "“Evening reminder” couldn’t run because your team is out of credits. Ask an admin to add credits.";
    await page.goto(web.url + "/chat");
    await page.getByText(enNotice, { exact: true }).waitFor({ timeout: 60_000 });
    t.assert.equal(await page.getByText(enNotice, { exact: true }).count(), 1);
    t.assert.equal(modelCalls, beforeCredits);
    await settlesAtBottom(page);
    await t.screenshot(page, "scheduled-failure-en", { caption: "积分耗尽时，目标聊天只收到一条联系管理员充值的提示，模型不运行。" });
    const { items } = await t.api(owner, tasksPath);
    t.assert.equal(items.find(({ id }) => id === modelFailure)?.runs[0]?.status, "failed");
    const failed = items.find(({ id }) => id === creditFailure);
    t.assert.equal(failed?.status, "completed");
    t.assert.equal(failed?.runs[0]?.reason, "credits_exhausted");
    await page.goto(web.url + "/reminders");
    const row = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Open Evening reminder", exact: true }) });
    await row.getByText("Failing", { exact: true }).waitFor();
    t.assert.equal(await row.getByText("Completed", { exact: true }).count(), 0);
    await t.screenshot(page, "one-time-task-failure", { caption: "一次性提醒的结果是失败时，任务列表显示失败徽标和原因。" });
  } finally {
    await web?.stop();
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
  }
}, { timeout: 360_000 });

test("web chat streams replies, recovers approvals after disconnect, charges credits and keeps members apart", async (t) => {
  const admin = await t.user("Web Chat Admin");
  const team = await t.team(admin, "Web Chat Team");
  const teammate = await t.member(admin, team, "Web Chat Teammate");
  const { server: mcpServer } = await t.api(admin, `/api/orgs/${team.id}/mcp-servers`, {
    method: "POST",
    body: { name: "Test orders", url: t.mcp.url, auth: { type: "bearer", token: FAKE_MCP_TOKEN } },
  });
  const mcpConnection = `team-mcp-${mcpServer.id}`;
  const mcpCallCount = t.mcp.calls.length;

  let releaseFirstReply;
  const firstReplyHeld = new Promise((resolve) => { releaseFirstReply = resolve; });
  const disconnectedReply = Promise.withResolvers();
  const holdApproval = Promise.withResolvers();
  const cancelStarted = Promise.withResolvers();
  const cancelHeld = Promise.withResolvers();
  const disconnectedPrefix = "The delivery report is ";
  const disconnectedSuffix = "**ready to review**.";
  const modelRequests = [];
  const gateway = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models/catalog") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        models: [{ slug: modelId, providers: [{ provider: "anthropic", providerModelId: "claude-sonnet-5.5", contextWindowTokens: 200_000 }] }],
        providerAliases: {},
      }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== "POST" || !req.url?.endsWith("/language-model")) {
      res.writeHead(404, { "content-type": "application/json" }).end("{}");
      return;
    }
    const input = JSON.parse(Buffer.concat(chunks).toString());
    modelRequests.push(input);
    const prompt = JSON.stringify(input.prompt);
    const said = lastUserText(input.prompt);
    res.setHeader("content-type", "text/event-stream");
    if (said.includes("opened web chat with you for the first time")) {
      res.end(sse({ type: "text-start", id: "intro" }) + sse({ type: "text-delta", id: "intro", delta: INTRO }) + sse({ type: "text-end", id: "intro" }) + sse(finish(false)));
      return;
    }
    if (said.includes("Count to eight")) {
      // Eight deltas, 150 ms apart, as a model streams tokens.
      res.write(sse({ type: "text-start", id: "count" }));
      for (const word of COUNT) {
        res.write(sse({ type: "text-delta", id: "count", delta: word }));
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      res.end(sse({ type: "text-end", id: "count" }) + sse(finish(false)));
      return;
    }
    if (said.includes("Say hello")) {
      // Hold the reply mid-stream so the test sees the first words before the turn ends.
      res.write(sse({ type: "text-start", id: "hello" }) + sse({ type: "text-delta", id: "hello", delta: "Hello from " }));
      await firstReplyHeld;
      res.end(sse({ type: "text-delta", id: "hello", delta: "**Waka**." }) + sse({ type: "text-end", id: "hello" }) + sse(finish(false)));
      return;
    }
    if (said.includes("#e2e disconnect")) {
      await disconnectedReply.promise;
      const fileTool = !prompt.includes("write-report-file") ? ["write-report-file", "write_file", { filePath: "outputs/report.txt", content: "Private report." }]
        : !prompt.includes("send-report-file") ? ["send-report-file", "send_file", { path: "outputs/report.txt" }] : null;
      if (fileTool) {
        res.end(sse({ type: "tool-call", toolCallId: fileTool[0], toolName: fileTool[1], input: JSON.stringify(fileTool[2]) }) + sse(finish(true)));
        return;
      }
      res.write(sse({ type: "text-start", id: "disconnect" }) + sse({ type: "text-delta", id: "disconnect", delta: disconnectedPrefix }));
      res.end(sse({ type: "text-delta", id: "disconnect", delta: disconnectedSuffix }) +
        sse({ type: "text-end", id: "disconnect" }) + sse(finish(false)));
      return;
    }
    if (said === "#e2e queued follow-up") {
      res.end(sse({ type: "text-start", id: "queued" }) + sse({ type: "text-delta", id: "queued", delta: "Queued follow-up finished." }) +
        sse({ type: "text-end", id: "queued" }) + sse(finish(false)));
      return;
    }
    if (said === "#e2e stop") {
      res.write(sse({ type: "text-start", id: "too-late" }));
      cancelStarted.resolve();
      await cancelHeld.promise;
      res.end(sse({ type: "text-delta", id: "too-late", delta: "Unexpected reply after Stop" }) +
        sse({ type: "text-end", id: "too-late" }) + sse(finish(false)));
      return;
    }
    const cancel = prompt.includes("Cancel order stock-17") && (
      !prompt.includes("cancel-search") ? ["cancel-search", "eve__search", { query: mcpConnection + "__" }]
        : !prompt.includes("cancel-write") ? ["cancel-write", "eve__tool", { name: mcpConnection + "__cancel_order", input: { id: "stock-17" } }]
        : null
    );
    if (cancel) {
      await holdApproval.promise;
      res.end(sse({ type: "tool-call", toolCallId: cancel[0], toolName: cancel[1], input: JSON.stringify(cancel[2]) }) + sse(finish(true)));
      return;
    }
    const reply = prompt.includes("Cancel order stock-17") ? "Order stock-17 is cancelled." : `echo: ${said}`;
    res.end(sse({ type: "text-start", id: "r" }) + sse({ type: "text-delta", id: "r", delta: reply }) + sse({ type: "text-end", id: "r" }) + sse(finish(false)));
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");

  // A web app and Eve of their own, so the agent talks to the fake AI Gateway with billing on.
  const { PORT, BETTER_AUTH_URL, WAKA_NEXT_DIST_DIR, ...stackEnv } = t.stack.env;
  const web = await t.stack.startWeb("web-chat", {
    ...stackEnv,
    WAKA_TRACE_CONTENT: "full",
    WAKA_AGENT_TRACES_ENDPOINT: t.otel.origin + "/agent/v1/traces",
    WAKA_AGENT_TRACES_HEADERS: "Authorization=Bearer%20test-token",
    WAKA_E2E_GATEWAY_ORIGIN: `http://127.0.0.1:${gateway.address().port}`,
    WAKA_MODEL: modelId,
    WAKA_BILLING: "1",
    WAKA_CREDIT_MARKUP: "1.25",
    AI_GATEWAY_API_KEY: "test-gateway-key",
    AISA_API_KEY: "",
    WAKA_E2E_BASE_SANDBOX: "1",
  }, { cleanEnv: true });
  try {
    const anonymous = await fetch(web.url + "/eve/v1/web", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "chat", messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] }] }),
    });
    t.assert.equal(anonymous.status, 401);
    t.assert.equal((await fetch(web.url + "/eve/v1/web")).status, 401);

    const page = await t.page(admin);
    await page.goto(web.url + "/chat");
    const input = page.getByRole("textbox", { name: "Message Waka" });
    const replies = page.locator(".is-assistant");
    // The first visit opens with Waka's introduction.
    await replies.filter({ hasText: INTRO }).waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Send" }).waitFor();
    await input.fill("Say hello");
    await input.press("Enter");
    await replies.filter({ hasText: "Hello from" }).waitFor({ timeout: 60_000 });
    // Still streaming: the first words are shown and the turn can be stopped.
    await page.getByRole("button", { name: "Stop" }).waitFor();
    t.assert.equal(await replies.filter({ hasText: "Waka." }).count(), 0);
    await t.screenshot(page, "streaming", { caption: "The first words of the reply stream in while the turn is still running." });

    // Send to the same thread from a second tab while the first model reply is held open.
    const secondTab = await t.page(admin);
    await secondTab.goto(web.url + "/chat");
    const secondInput = secondTab.getByRole("textbox", { name: "Message Waka" });
    const secondMessage = "#e2e second tab";
    await secondInput.fill(secondMessage);
    await secondInput.press("Enter");
    await waitFor(async () => {
      const { messages } = await (await secondTab.request.get(web.url + "/eve/v1/web")).json();
      return messages.some(({ role, parts }) => role === "user" && parts[0].text === secondMessage);
    }, { message: "the second tab's message to reach the web adapter" });
    t.assert.equal(modelRequests.filter((request) => lastUserText(request.prompt) === secondMessage).length, 0);
    releaseFirstReply();
    // The reply finishes as rendered markdown.
    await replies.filter({ hasText: "Hello from Waka." }).waitFor({ timeout: 30_000 });
    t.assert.equal(await replies.filter({ hasText: "**" }).count(), 0);
    await page.getByRole("button", { name: "Send" }).waitFor();
    await secondTab.locator(".is-assistant", { hasText: `echo: ${secondMessage}` }).waitFor({ timeout: 30_000 });
    await secondTab.getByRole("button", { name: "Send" }).waitFor();
    t.assert.equal(modelRequests.filter((request) => lastUserText(request.prompt) === secondMessage).length, 1);
    await secondTab.close();

    await waitFor(async () => {
      const [grant] = await t.query('SELECT "remainingMicros" FROM credit_grant WHERE "organizationId" = $1 AND source = $2', [team.id, "starter"]);
      t.assert.equal(grant?.remainingMicros, String(25_000_000 - modelRequests.length * 100));
      return true;
    }, { message: "the web turn's model cost to be deducted with markup" });
    const { messages: connectedHistory } = await (await page.request.get(web.url + "/eve/v1/web")).json();
    t.assert.equal(connectedHistory.filter(message => message.role === "assistant" &&
      message.parts[0].text === "Hello from **Waka**.").length, 1);
    const chats = await t.query('SELECT platform, "threadRootId" FROM chat WHERE "organizationId" = $1', [team.id]);
    const [adminMember] = await t.query('SELECT m.id FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = $1 AND u.email = $2', [team.id, admin.email]);
    t.assert.deepEqual(chats, [{ platform: "web", threadRootId: adminMember.id }]);

    // A send that fails before any reply puts the text back in the composer, without a stray bubble.
    const chatPost = (route) => (route.request().method() === "POST" ? route.abort("internetdisconnected") : route.continue());
    await page.route(/\/eve\/v1\/web$/, chatPost);
    await input.fill("Keep this draft");
    await t.screenshot(page, "send-before", { caption: "发送前：输入框里是「Keep this draft」（接下来模拟断网，发送会失败）。" });
    await input.press("Enter");
    await page.getByRole("alert").filter({ hasText: "The message wasn't sent. Try again." }).waitFor({ timeout: 30_000 });
    t.assert.equal(await input.inputValue(), "Keep this draft");
    t.assert.equal(await page.locator(".is-user", { hasText: "Keep this draft" }).count(), 0);
    await t.screenshot(page, "send-failed", { caption: "发送失败：消息回到输入框，并显示错误。" });
    await page.unroute(/\/eve\/v1\/web$/, chatPost);
    await input.press("Enter");
    await replies.filter({ hasText: "echo: Keep this draft" }).waitFor({ timeout: 60_000 });
    t.assert.equal(await input.inputValue(), "");
    t.assert.equal(await page.locator(".is-user", { hasText: "Keep this draft" }).count(), 1);
    await t.screenshot(page, "send-retried", { caption: "恢复网络后直接按回车重发：消息只出现一次，收到回复，输入框清空。" });
    await page.getByRole("button", { name: "Send" }).waitFor();

    // A user message may be stored before Eve rejects it. Both HTTP and in-stream rejections are terminal.
    for (const failure of ["http", "stream"]) {
      let stored;
      const rejectBeforeTurn = async route => {
        if (route.request().method() === "GET") {
          const response = await route.fetch();
          const history = await response.json();
          return route.fulfill({ json: { ...history, messages: [...history.messages, stored] } });
        }
        stored = route.request().postDataJSON().messages.at(-1);
        return failure === "http" ? route.fulfill({ status: 403, body: "Forbidden" })
          : route.fulfill({ contentType: "text/event-stream", body: sse({ type: "start" }) +
            sse({ type: "error", errorText: "Session rejected this send" }) });
      };
      await page.route(/\/eve\/v1\/web(?:\?|$)/, rejectBeforeTurn);
      await input.fill(`Rejected ${failure} send`);
      await input.press("Enter");
      await page.getByRole("alert").filter({ hasText: "The message wasn't sent." }).waitFor({ timeout: 3_000 });
      t.assert.equal(stored.parts[0].text, `Rejected ${failure} send`);
      t.assert.equal(await page.getByText("Still working…").count(), 0);
      t.assert.equal(await input.inputValue(), `Rejected ${failure} send`);
      t.assert.ok(await page.getByRole("button", { name: "Send", exact: true }).isEnabled());
      if (failure === "stream") await t.screenshot(page, "terminal-send-error", { caption: "消息已记录，但这一轮被拒绝。页面立即显示错误，发送按钮可用。" });
      await page.unroute(/\/eve\/v1\/web(?:\?|$)/, rejectBeforeTurn);
    }

    // Eve pauses after the browser loses its stream. Only the latest pending prompt becomes interactive.
    await disconnectNextChatStream(page);
    await input.fill("Cancel order stock-17");
    await input.press("Enter");
    await page.getByText("Still working…").waitFor();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    holdApproval.resolve();
    const approval = replies.filter({ hasText: "Cancel order?" });
    const approve = approval.getByRole("button", { name: "Approve", exact: true });
    const deny = approval.getByRole("button", { name: "Deny", exact: true });
    await approve.waitFor({ timeout: 30_000 });
    t.assert.ok(await approve.isEnabled() && await deny.isEnabled());
    t.assert.equal(await page.getByText("Still working…").count(), 0);
    t.assert.equal(t.mcp.calls.slice(mcpCallCount).length, 0);
    await t.screenshot(page, "approval-recovered", { caption: "断流后，页面从历史中找到了待审批消息，可以直接点击选项。" });

    // A rejected click unlocks the choices. A successful double click sends one answer.
    await page.route(/\/eve\/v1\/web$/, chatPost);
    await approve.click();
    await page.getByRole("alert").filter({ hasText: "The message wasn't sent." }).waitFor();
    t.assert.ok(await approve.isEnabled() && await deny.isEnabled());
    await page.unroute(/\/eve\/v1\/web$/, chatPost);
    await approve.evaluate(button => { button.click(); button.click(); });
    await page.locator(".is-user").getByText("Approve", { exact: true }).waitFor();
    t.assert.equal(await approval.locator('[data-slot="chat-approval-choices"]').count(), 0);
    await approval.locator('[data-slot="chat-approval-status"][data-outcome="approved"]').getByText("Approved", { exact: true }).waitFor();
    await t.screenshot(page, "approval-locked", { caption: "点击同意后，按钮替换为单一的「Approved」结果状态。" });
    await replies.filter({ hasText: "Order stock-17 is cancelled." }).waitFor({ timeout: 60_000 });
    t.assert.deepEqual(t.mcp.calls.slice(mcpCallCount).map((call) => [call.name, call.arguments]), [["cancel_order", { id: "stock-17" }]]);

    t.assert.equal(await page.locator(".is-user").getByText("Approve", { exact: true }).count(), 1);

    // History comes back after a reload, keeping the settled approval card status instead of a raw numbered list.
    await page.reload();
    await replies.filter({ hasText: "Order stock-17 is cancelled." }).waitFor({ timeout: 30_000 });
    await page.locator(".is-user", { hasText: "Say hello" }).waitFor();
    // Replies keep their markdown after the reload.
    await replies.locator("strong", { hasText: "Waka" }).or(replies.locator(".font-semibold", { hasText: "Waka" })).first().waitFor();
    const reloadedApproval = replies.filter({ hasText: "Cancel order?" });
    t.assert.equal(await reloadedApproval.locator("ol > li").count(), 0);
    await reloadedApproval.locator('[data-slot="chat-approval-status"][data-outcome="approved"]').getByText("Approved", { exact: true }).waitFor();
    await t.screenshot(page, "history", { caption: "After a reload the conversation is shown again." });

    // Tokens reach the page as the model produces them, not in one piece at the end.
    await page.evaluate(() => {
      const typing = { start: 0, samples: [] };
      window.__typing = typing;
      new MutationObserver(() => {
        const text = [...document.querySelectorAll(".is-assistant")].at(-1)?.textContent ?? "";
        if (text.startsWith("One") && typing.samples.at(-1)?.text !== text) typing.samples.push({ at: performance.now(), text });
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await input.fill("Count to eight");
    await page.evaluate(() => { window.__typing.start = performance.now(); });
    await input.press("Enter");
    await replies.filter({ hasText: "One, two" }).waitFor({ timeout: 30_000 });
    await page.waitForTimeout(300); // let the conversation's smooth scroll reach the new words
    await t.screenshot(page, "typing", { caption: "Mid-stream: the counted words appear one after another with a caret." });
    await replies.filter({ hasText: "One, two, three, four, five, six, seven, eight." }).waitFor({ timeout: 30_000 });
    await page.getByRole("button", { name: "Send" }).waitFor();
    const typing = await page.evaluate(() => window.__typing);
    const firstChar = Math.round(typing.samples[0].at - typing.start);
    const spread = Math.round(typing.samples.at(-1).at - typing.samples[0].at);
    console.log(`  web chat typing: ${typing.samples.length} increments, first character after ${firstChar} ms, spread over ${spread} ms`);
    t.assert.ok(typing.samples.length >= 5, JSON.stringify(typing.samples.map((sample) => sample.text)));
    t.assert.ok(spread >= 600, `increments spread over ${spread} ms`);

    // Sever the actual POST after its SSE headers. The browser receives EOF before any reply.
    const closingPage = await t.page(admin);
    await closingPage.goto(web.url + "/chat");
    await disconnectNextChatStream(closingPage);
    const closingInput = closingPage.getByRole("textbox", { name: "Message Waka" });
    await closingInput.fill("#e2e disconnect");
    await closingInput.press("Enter");
    await closingPage.getByText("Still working…").waitFor();
    await closingPage.getByRole("button", { name: "Stop" }).waitFor();
    await t.screenshot(closingPage, "waiting-for-history", { caption: "The stream has closed. Waka is still working, and Stop is available." });
    const historyRead = () => closingPage.waitForRequest(request =>
      request.method() === "GET" && new URL(request.url()).searchParams.has("watch"), { timeout: 9_000 });
    await historyRead();
    // A second send from the same tab reaches Eve while the first is still blocked.
    await disconnectNextChatStream(closingPage);
    const followUp = "#e2e queued follow-up";
    await closingInput.fill(followUp);
    await t.screenshot(closingPage, "send-while-waiting", { caption: "上一轮在后台处理时，同一页面可停止它，也可以继续发送新消息。" });
    await closingPage.getByRole("button", { name: "Send", exact: true }).click();
    await waitFor(async () => {
      const { messages } = await (await closingPage.request.get(web.url + "/eve/v1/web")).json();
      const queued = messages.find(m => m.role === "user" && m.parts[0].text === followUp);
      if (!queued) return false;
      const url = web.url + "/eve/v1/web?watch=" + encodeURIComponent(queued.id);
      const { pending } = await (await closingPage.request.get(url)).json();
      return pending.includes(queued.id);
    }, { message: "the follow-up to have an Eve receipt before the first turn finishes" });
    t.assert.equal(modelRequests.filter(request => lastUserText(request.prompt) === followUp).length, 0);
    disconnectedReply.resolve();
    await closingPage.locator(".is-assistant", { hasText: "Queued follow-up finished." }).waitFor({ timeout: 60_000 });
    await closingPage.locator(".is-assistant", { hasText: "The delivery report is ready to review." }).waitFor({ timeout: 60_000 });
    await closingPage.getByRole("button", { name: "Send" }).waitFor();
    await t.screenshot(closingPage, "recovered-from-history", { caption: "The complete reply appears from history without reloading." });
    const { messages: recovered } = await (await page.request.get(web.url + "/eve/v1/web")).json();
    const report = recovered.filter(m => m.role === "assistant" && m.parts[0].text.startsWith(disconnectedPrefix));
    t.assert.equal(report.length, 1);
    t.assert.ok(report[0].parts[0].text.includes(disconnectedPrefix + disconnectedSuffix));
    const file = closingPage.locator('[data-streamdown="link"]').filter({ hasText: "report.txt" });
    t.assert.equal(await file.count(), 1);
    const fileUrl = report[0].parts[0].text.match(/\[report\.txt\]\((https?:\/\/[^)]+)\)/)?.[1];
    t.assert.ok(fileUrl);
    t.assert.equal(await (await closingPage.request.get(fileUrl)).text(), "Private report.");

    // Stop a second turn after its stream closes. An unrelated member cannot cancel the same message.
    await disconnectNextChatStream(closingPage);
    await closingInput.fill("#e2e stop");
    await closingInput.press("Enter");
    await closingPage.getByText("Still working…").waitFor();
    await cancelStarted.promise;
    const stopResponse = closingPage.waitForResponse(response => response.request().method() === "DELETE");
    await closingPage.getByRole("button", { name: "Stop" }).click();
    const cancelled = await stopResponse;
    t.assert.equal(cancelled.status(), 202);
    t.assert.equal((await fetch(cancelled.url(), { method: "DELETE" })).status, 401);
    t.assert.equal((await fetch(cancelled.url(), { method: "DELETE", headers: { cookie: teammate.cookie } })).status, 409);
    await closingPage.getByRole("button", { name: "Send" }).waitFor();
    await waitFor(async () => {
      const log = await readFile(join(t.stack.logDir, "web-chat-eve.log"), "utf8");
      return log.split("\n").some(line => line.includes('"event":"waka.agent.turn"') && line.includes('"outcome":"cancelled"'));
    }, { message: "Eve to settle the stopped turn as cancelled" });
    cancelHeld.resolve();

    // A late turn can outlive the fast polling window.
    await closingPage.clock.install();
    await closingPage.route(/\/eve\/v1\/web(?:\?|$)/, async route => {
      if (route.request().method() === "POST") return route.fulfill({ contentType: "text/event-stream", body: "" });
      const ids = new URL(route.request().url()).searchParams.getAll("watch");
      const history = await (await route.fetch()).json();
      return route.fulfill({ json: { ...history, pending: ids } });
    });
    await closingInput.fill("#e2e wait limit");
    await closingInput.press("Enter");
    await closingPage.getByText("Still working…").waitFor();
    await closingPage.clock.fastForward(29 * 60_000);
    t.assert.ok(await closingPage.getByRole("button", { name: "Stop" }).isVisible());
    await closingPage.clock.fastForward(60_000);
    await closingPage.getByText("Still working…").waitFor({ state: "hidden" });
    await closingPage.close();

    // A new member lands on web chat and gets exactly one introduction, with no message of their own.
    const other = await t.page(teammate);
    await other.goto(web.url + "/overview");
    await other.waitForURL((url) => url.pathname === "/chat");
    const intro = other.locator(".is-assistant");
    await intro.filter({ hasText: INTRO }).waitFor({ timeout: 60_000 });
    await other.getByRole("button", { name: "Send" }).waitFor();
    t.assert.equal(await intro.count(), 1);
    t.assert.equal(await other.locator(".is-user").count(), 0);
    // Nothing is suggested above the composer before Waka has done anything for the member.
    const hint = other.getByRole("note");
    t.assert.equal(await hint.count(), 0);
    await t.screenshot(other, "introduction", { caption: "A new member's first visit: Waka introduces itself, with no hint above the composer yet." });
    const introRequests = modelRequests.filter((request) => lastUserText(request.prompt).includes("for the first time"));
    t.assert.equal(introRequests.length, 2);
    t.assert.ok(lastUserText(introRequests[1].prompt).includes("Web Chat Teammate") && lastUserText(introRequests[1].prompt).includes("English"));
    // The introduction stays on what Waka can do now, and tells the model how to answer a member who only says hello.
    t.assert.ok(lastUserText(introRequests[1].prompt).includes("at most 45 words"));
    t.assert.ok(lastUserText(introRequests[1].prompt).includes("just a greeting") && lastUserText(introRequests[1].prompt).includes("ask_question"));
    t.assert.ok(!/WhatsApp|Telegram|Slack/.test(lastUserText(introRequests[1].prompt)));
    t.assert.ok(modelRequests.every((request) => !JSON.stringify(request.prompt).includes("[waka:intro]")));

    // A reload, or the hidden first message sent again, doesn't introduce Waka twice.
    await other.reload();
    await intro.filter({ hasText: INTRO }).waitFor({ timeout: 30_000 });
    const requestsBeforeReplay = modelRequests.length;
    const replay = await other.request.post(web.url + "/eve/v1/web", {
      headers: { origin: web.url },
      data: { id: "chat", messages: [{ id: "intro-again", role: "user", parts: [{ type: "text", text: "[waka:intro]" }] }] },
    });
    t.assert.equal(replay.status(), 200);
    t.assert.ok(!(await replay.text()).includes("text-delta"));
    t.assert.equal(modelRequests.length, requestsBeforeReplay);
    t.assert.equal(await intro.count(), 1);
    t.assert.equal(await other.locator(".is-user").count(), 0);
    const teammateHistory = await (await other.request.get(web.url + "/eve/v1/web")).json();
    t.assert.deepEqual(teammateHistory.messages.map((message) => [message.role, message.parts[0].text]), [["assistant", INTRO]]);

    // The teammate's conversation is separate from the admin's.
    t.assert.equal(await other.getByText("Say hello").count(), 0);
    t.assert.equal(await other.getByText("Order stock-17 is cancelled.").count(), 0);
    const otherInput = other.getByRole("textbox", { name: "Message Waka" });
    const privateText = "Only mine https://test.invalid/join/e2e-secret-invite?state=e2e-secret-state https://assets.invalid/report(final).pdf?X-Amz-Signature=e2e-secret-asset “https://test.invalid/file?rlkey=e2e-secret-share” https://test.invalid/#access_token=e2e-secret-fragment";
    await otherInput.fill(privateText);
    await otherInput.press("Enter");
    await other.locator(".is-assistant", { hasText: "echo: Only mine" }).waitFor({ timeout: 60_000 });
    const adminHistory = await (await page.request.get(web.url + "/eve/v1/web")).json();
    t.assert.ok(adminHistory.messages.every((message) => !message.parts[0].text.includes("Only mine")));
    // The teammate's session never saw the admin's conversation.
    const teammateRequest = modelRequests.find((request) => lastUserText(request.prompt) === privateText);
    t.assert.ok(teammateRequest && !JSON.stringify(teammateRequest.prompt).includes("Say hello"));

    // After a reply, a member with no scheduled task is offered to repeat the work. Choosing it only drafts the request.
    await hint.getByText("Want me to do this regularly?").waitFor();
    await t.screenshot(other, "schedule-hint", { caption: "After Waka's reply, a member with no scheduled task sees one quiet offer to repeat the work." });
    await hint.getByRole("button", { name: "Set a time →" }).click();
    t.assert.equal(await otherInput.inputValue(), "Do this again every Monday at 9am and send me the new results.");
    t.assert.equal(await hint.count(), 0);
    await t.screenshot(other, "schedule-hint-draft", { caption: "Choosing the offer drafts the request in the composer for the member to edit and send." });
    await otherInput.fill("");
    await hint.getByText("Want me to do this regularly?").waitFor();
    // A teammate's shared task is visible to this member but is not theirs, so the offer stays.
    await t.api(admin, `/api/orgs/${team.id}/reminders`, {
      method: "POST",
      body: { title: "Team check", instruction: "Check for the team.", schedule: { kind: "once", at: "2030-01-01 09:00" }, platform: "web", visibility: "org" },
    });
    await other.reload();
    await hint.getByText("Want me to do this regularly?").waitFor({ timeout: 30_000 });
    // With a scheduled task of their own, the hint points to the chat app the member hasn't linked: WhatsApp, the only one set up here.
    await t.api(teammate, `/api/orgs/${team.id}/reminders`, {
      method: "POST",
      body: { title: "Later check", instruction: "Check later.", schedule: { kind: "once", at: "2030-01-01 09:00" }, platform: "web" },
    });
    await other.reload();
    await hint.getByText("You can also chat with Waka in WhatsApp.").waitFor({ timeout: 30_000 });
    t.assert.equal(await hint.getByRole("link", { name: "Chat apps →" }).getAttribute("href"), "/channels?connect=whatsapp");
    t.assert.equal(await other.getByText("Want me to do this regularly?").count(), 0);
    await t.screenshot(other, "chat-apps-hint", { caption: "Once the member has a scheduled task, the hint links to Chat apps instead." });
    // Dismissing the hint keeps it closed in this browser.
    await hint.getByRole("button", { name: "Dismiss" }).click();
    await hint.waitFor({ state: "detached" });
    await other.reload();
    await other.locator(".is-assistant", { hasText: "echo: Only mine" }).waitFor({ timeout: 30_000 });
    t.assert.equal(await other.getByRole("note").count(), 0);

    await otherInput.fill("/sk");
    await other.getByRole("option", { name: "/skill-creator" }).waitFor();
    await t.screenshot(other, "skill-completion", { caption: "输入 /sk 后，聊天框列出当前团队可以使用的匹配技能。" });
    await otherInput.press("ArrowDown");
    await otherInput.press("Enter");
    t.assert.equal(await otherInput.inputValue(), "/skill-creator ");
    await otherInput.fill("/skill-creator explain team skills");
    await otherInput.press("Enter");
    await intro.filter({ hasText: 'First load the "skill-creator" skill with eve__skill' }).waitFor({ timeout: 60_000 });
    t.assert.ok(modelRequests.some((request) => lastUserText(request.prompt).endsWith("\n\nexplain team skills")));
    await t.screenshot(other, "skill-command", { caption: "用户消息保留原始命令，测试模型的回显展示本轮收到的技能加载要求。" });

    // A drained team gets a chat reply without spending a model request.
    await other.getByRole("button", { name: "Send" }).waitFor();
    await t.query('UPDATE credit_grant SET "remainingMicros" = 0 WHERE "organizationId" = $1', [team.id]);
    await t.query('UPDATE "user" SET locale = $1 WHERE id = $2', ["zh", teammate.userId]);
    const requestsBeforeCancellation = modelRequests.length;
    await input.fill("Reply after credits run out");
    await input.press("Enter");
    const adminNotice = replies.filter({ hasText: "Your team is out of credits." });
    const billingLink = adminNotice.getByRole("link", { name: "Billing" });
    await billingLink.waitFor({ timeout: 30_000 });
    t.assert.equal(await billingLink.getAttribute("href"), "/billing");
    await t.screenshot(page, "out-of-credits-en", { caption: "团队积分用完后，管理员可通过站内链接直接打开账单页面。" });
    const [billingResponse] = await Promise.all([
      page.context().waitForEvent("response", response =>
        response.request().isNavigationRequest() && response.url() === web.url + "/billing"),
      billingLink.click(),
    ]);
    t.assert.equal(billingResponse.status(), 200);

    await otherInput.fill("积分用完后请回复");
    await otherInput.press("Enter");
    const memberNotice = other.locator(".is-assistant", { hasText: "你的团队积分已用完。请联系管理员充值。" });
    await memberNotice.waitFor({ timeout: 30_000 });
    t.assert.equal(await memberNotice.locator('[data-streamdown="link"]').count(), 0);
    await t.screenshot(other, "out-of-credits-zh", { caption: "普通成员收到使用账号语言显示的积分不足提示。" });
    t.assert.equal(modelRequests.length, requestsBeforeCancellation);

    t.assert.deepEqual(page.errors, []);
    const spans = t.otel.spans.filter((span) => span.path === "/agent/v1/traces");
    t.assert.ok(!JSON.stringify(spans).includes("e2e-secret-"));
    t.assert.ok(JSON.stringify(spans).includes("/join/[redacted]"));
    t.assert.ok(JSON.stringify(spans).includes("https://assets.invalid/report(final).pdf"));
    const deliveries = spans.filter((span) => span.name === "agent.channel.deliver");
    t.assert.ok(deliveries.length > 0);
    for (const delivery of deliveries) {
      const root = spans.find((span) => span.name.startsWith("invoke_agent") && span.traceId === delivery.traceId);
      t.assert.ok(root?.attributes["session.id"]);
      t.assert.equal(delivery.attributes["session.id"], root.attributes["session.id"]);
      // PostHog drops spans without a gen_ai.* attribute: delivery spans keep the standard conversation ID.
      t.assert.equal(delivery.attributes["gen_ai.conversation.id"], root.attributes["gen_ai.conversation.id"]);
    }
    const model = spans.find((span) => span.name.startsWith("chat ") && span.attributes["user.id"] === admin.userId);
    t.assert.ok(model, "the local OTLP collector received the member's model span");
    t.assert.ok(t.otel.requests.filter((request) => request.path === "/agent/v1/traces").every((request) => request.authorization === "Bearer test-token"));
    t.assert.equal(model.attributes["gen_ai.operation.name"], "chat");
    t.assert.equal(model.attributes["waka.org_id"], team.id);
    t.assert.equal(model.attributes["waka.channel"], "web");
    t.assert.ok(model.attributes["gen_ai.input.messages"]);
    t.assert.ok(model.attributes["gen_ai.output.messages"]);
    t.assert.ok(spans.every((span) => !Object.keys(span.attributes).some((key) => key.startsWith("langfuse."))));
    t.assert.ok(spans.some((span) => span.name.startsWith("agent.approval")));
    t.assert.ok(spans.every((span) => span.scope !== "eve.registration"));
    t.assert.ok(spans.some((span) => span.name.startsWith("invoke_agent") && span.traceId === model.traceId));
    const roots = spans.filter((span) => span.name.startsWith("invoke_agent"));
    const turns = roots.filter((root) => root.attributes["session.id"] === model.attributes["session.id"]);
    t.assert.ok(turns.length > 1);
    for (const turn of turns) {
      t.assert.equal(turn.attributes["waka.channel"], "web");
      t.assert.equal(turn.attributes["user.id"], admin.userId);
    }
    t.assert.equal(new Set(turns.map((root) => root.attributes["waka.turn_id"])).size, turns.length);
    t.assert.equal(new Set(turns.map((root) => root.traceId)).size, turns.length);
    t.assert.ok(spans.some((span) => span.name.startsWith("execute_tool ") && roots.some((root) => root.traceId === span.traceId)));
    t.assert.ok(new Set(spans.filter((span) => span.name.startsWith("invoke_agent")).map((span) => span.traceId)).size > 1);
    t.assert.deepEqual(other.errors, []);
  } finally {
    releaseFirstReply();
    holdApproval.resolve();
    disconnectedReply.resolve();
    cancelHeld.resolve();
    await web.stop();
    await new Promise((resolve) => gateway.close(resolve));
  }
}, { timeout: 300_000 });

test("personal scheduled tasks share web chat context without leaking across concurrent turns while team tasks stay isolated", async (t) => {
  const owner = await t.user("Shared Schedule Owner");
  const team = await t.team(owner, "Shared Schedule Team");
  const teammate = await t.member(owner, team, "Schedule First Teammate");
  const secretCode = "ORBIT-7421";
  const personalPrefix = `Personal sees ${secretCode} `;
  const personalSuffix = "and finishes cleanly.";
  const personalReply = personalPrefix + personalSuffix;
  const followUpPrompt = "What did we just discuss?";
  const followUpReply = `Follow-up sees both ${secretCode} and personal result.`;
  const teamReply = "Team run is isolated.";
  const scheduleFirstReply = "Schedule-first reminder delivered.";
  const manualAfterSchedulePrompt = "Manual reply after schedule.";
  const manualAfterScheduleReply = "Manual sees schedule-first reply.";
  const spansBefore = t.otel.spans.length;

  const personalStarted = Promise.withResolvers();
  const personalHeld = Promise.withResolvers();
  const modelRequests = [];

  const gateway = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models/catalog") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        models: [{ slug: modelId, providers: [{ provider: "anthropic", providerModelId: "claude-sonnet-5.5", contextWindowTokens: 200_000 }] }],
        providerAliases: {},
      }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== "POST" || !req.url?.endsWith("/language-model")) {
      res.writeHead(404).end();
      return;
    }
    const input = JSON.parse(Buffer.concat(chunks).toString());
    modelRequests.push(input);
    const fullPrompt = JSON.stringify(input.prompt);
    const said = lastUserText(input.prompt);
    res.setHeader("content-type", "text/event-stream");
    if (said.includes("opened web chat with you for the first time")) {
      res.end(sse({ type: "text-start", id: "intro" }) + sse({ type: "text-delta", id: "intro", delta: INTRO }) +
        sse({ type: "text-end", id: "intro" }) + sse(finish(false)));
      return;
    }
    if (said.includes("Check the remembered code.")) {
      const prefix = fullPrompt.includes(secretCode) ? personalPrefix : "Personal missed shared context ";
      res.write(sse({ type: "text-start", id: "personal" }) + sse({ type: "text-delta", id: "personal", delta: prefix }));
      personalStarted.resolve();
      await personalHeld.promise;
      res.end(sse({ type: "text-delta", id: "personal", delta: personalSuffix }) +
        sse({ type: "text-end", id: "personal" }) + sse(finish(false)));
      return;
    }
    if (said === followUpPrompt) {
      const text = fullPrompt.includes(secretCode) && fullPrompt.includes(personalReply)
        ? followUpReply
        : "Follow-up missing shared context.";
      res.end(sse({ type: "text-start", id: "follow-up" }) + sse({ type: "text-delta", id: "follow-up", delta: text }) +
        sse({ type: "text-end", id: "follow-up" }) + sse(finish(false)));
      return;
    }
    if (said.includes("Check if team run sees private code.")) {
      const text = fullPrompt.includes(secretCode) ? `LEAKED ${secretCode}` : teamReply;
      res.end(sse({ type: "text-start", id: "team" }) + sse({ type: "text-delta", id: "team", delta: text }) +
        sse({ type: "text-end", id: "team" }) + sse(finish(false)));
      return;
    }
    if (said.includes("Open session from schedule.")) {
      res.end(sse({ type: "text-start", id: "sched-first" }) + sse({ type: "text-delta", id: "sched-first", delta: scheduleFirstReply }) +
        sse({ type: "text-end", id: "sched-first" }) + sse(finish(false)));
      return;
    }
    if (said === manualAfterSchedulePrompt) {
      const text = fullPrompt.includes(scheduleFirstReply) ? manualAfterScheduleReply : "Manual missed schedule-first context.";
      res.end(sse({ type: "text-start", id: "manual-after" }) + sse({ type: "text-delta", id: "manual-after", delta: text }) +
        sse({ type: "text-end", id: "manual-after" }) + sse(finish(false)));
      return;
    }
    const text = said.includes(secretCode) ? `Saved ${secretCode}.` : `echo: ${said}`;
    res.end(sse({ type: "text-start", id: "r" }) + sse({ type: "text-delta", id: "r", delta: text }) +
      sse({ type: "text-end", id: "r" }) + sse(finish(false)));
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");

  let web;
  try {
    const { PORT, BETTER_AUTH_URL, WAKA_NEXT_DIST_DIR, ...stackEnv } = t.stack.env;
    web = await t.stack.startWeb("web-shared-schedule", {
      ...stackEnv,
      WAKA_TRACE_CONTENT: "full",
      WAKA_AGENT_TRACES_ENDPOINT: t.otel.origin + "/agent/v1/traces",
      WAKA_AGENT_TRACES_HEADERS: "Authorization=Bearer%20test-token",
      WAKA_E2E_GATEWAY_ORIGIN: `http://127.0.0.1:${gateway.address().port}`,
      WAKA_MODEL: modelId,
      AI_GATEWAY_API_KEY: "test-gateway-key",
      RESEND_API_KEY: "",
      WAKA_BILLING: "1",
    }, { cleanEnv: true });

    const page = await t.page(owner);
    await page.goto(web.url + "/chat");
    const input = page.getByRole("textbox", { name: "Message Waka" });
    const replies = page.locator(".is-assistant");
    await replies.filter({ hasText: INTRO }).waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Send" }).waitFor();

    await input.fill(`Remember code ${secretCode} for later.`);
    await input.press("Enter");
    await replies.filter({ hasText: `Saved ${secretCode}.` }).waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Send" }).waitFor();

    const tasksPath = `/api/orgs/${team.id}/reminders`;
    const makeDue = (id, minutesAgo = 1) => t.query(
      `UPDATE reminder SET "localStart" = date_trunc('minute', now() AT TIME ZONE "timeZone") - make_interval(mins => $2),
        "nextRunAt" = date_trunc('minute', now() AT TIME ZONE 'UTC') - make_interval(mins => $2) WHERE id = $1`,
      [id, minutesAgo],
    );
    const tickSchedules = async () => {
      const tick = await fetch(web.url + "/eve/v1/dev/schedules/reminders", { method: "POST" });
      const tickBody = await tick.text();
      t.assert.equal(tick.status, 200, tickBody);
    };

    const { reminder: personalTask } = await t.api(owner, tasksPath, {
      method: "POST",
      body: {
        title: "Personal followup",
        instruction: "Check the remembered code.",
        schedule: { kind: "interval", everyMinutes: 60 },
        platform: "web",
        visibility: "personal",
      },
    });
    t.assert.equal(personalTask.visibility, "personal");
    await makeDue(personalTask.id);

    // Start the personal scheduled run and hold it mid-stream while the user sends a concurrent web message.
    const tickPersonal = tickSchedules();
    await personalStarted.promise;

    const followUpPost = page.waitForResponse((response) =>
      response.url().endsWith("/eve/v1/web") && response.request().method() === "POST");
    await input.fill(followUpPrompt);
    await input.press("Enter");
    await waitFor(async () => {
      const { messages } = await (await page.request.get(web.url + "/eve/v1/web")).json();
      return messages.some(({ role, parts }) => role === "user" && parts[0]?.text === followUpPrompt);
    }, { timeout: 30_000, message: "the concurrent user message to reach the web adapter" });
    t.assert.equal(modelRequests.filter((request) => lastUserText(request.prompt) === followUpPrompt).length, 0);

    personalHeld.resolve();
    await tickPersonal;

    const postResponse = await followUpPost;
    t.assert.equal(postResponse.status(), 200);
    const postBody = await postResponse.text();
    t.assert.ok(postBody.includes(followUpReply), `expected user stream to contain follow-up reply, got: ${postBody}`);
    t.assert.ok(!postBody.includes(personalPrefix), `personal scheduled prefix leaked into user stream: ${postBody}`);
    t.assert.ok(!postBody.includes(personalSuffix), `personal scheduled suffix leaked into user stream: ${postBody}`);

    await replies.filter({ hasText: followUpReply }).waitFor({ timeout: 30_000 });
    await page.getByRole("button", { name: "Send" }).waitFor();
    await waitFor(async () => {
      const list = (await t.api(owner, tasksPath)).items;
      t.assert.equal(list.find((item) => item.id === personalTask.id)?.runs[0]?.status, "delivered");
      return true;
    }, { timeout: 60_000, message: "the personal scheduled run to settle as delivered" });

    await page.reload();
    const personalBubble = replies.filter({ hasText: personalReply });
    await personalBubble.getByText("Scheduled task “Personal followup”", { exact: true }).waitFor({ timeout: 30_000 });
    t.assert.equal(await personalBubble.count(), 1);
    t.assert.equal(await replies.filter({ hasText: followUpReply }).count(), 1);

    // Team (org) scheduled tasks stay in an isolated Eve session and do not see the personal web chat history.
    const { reminder: teamTask } = await t.api(owner, tasksPath, {
      method: "POST",
      body: {
        title: "Team isolated check",
        instruction: "Check if team run sees private code.",
        schedule: { kind: "interval", everyMinutes: 60 },
        platform: "web",
        visibility: "org",
      },
    });
    t.assert.equal(teamTask.visibility, "org");
    await makeDue(teamTask.id);
    await tickSchedules();
    await waitFor(async () => {
      const list = (await t.api(owner, tasksPath)).items;
      t.assert.equal(list.find((item) => item.id === teamTask.id)?.runs[0]?.status, "delivered");
      return true;
    }, { timeout: 60_000, message: "the team scheduled run to settle as delivered" });

    const teamRequest = modelRequests.find((request) => lastUserText(request.prompt).includes("Check if team run sees private code."));
    t.assert.ok(teamRequest, "expected a model request for the team scheduled task");
    const teamPromptJson = JSON.stringify(teamRequest.prompt);
    t.assert.ok(!teamPromptJson.includes(secretCode), "team scheduled session must not see earlier web chat secret");
    t.assert.ok(!teamPromptJson.includes(personalReply), "team scheduled session must not see personal scheduled reply");

    await page.reload();
    const teamBubble = replies.filter({ hasText: teamReply });
    await teamBubble.getByText("Scheduled task “Team isolated check”", { exact: true }).waitFor({ timeout: 30_000 });
    t.assert.equal(await teamBubble.count(), 1);
    t.assert.equal(await replies.filter({ hasText: `LEAKED ${secretCode}` }).count(), 0);
    await t.screenshot(page, "shared-and-isolated-scheduled-chat", {
      caption: "个人定时任务复用原聊天上下文且并发不串流，团队定时任务保持独立隔离。",
    });
    t.assert.deepEqual(page.errors, []);

    // Reverse order (Scenario 2): a personal scheduled task opens the member's web session before any manual chat.
    const { reminder: scheduleFirstTask } = await t.api(teammate, tasksPath, {
      method: "POST",
      body: {
        title: "Schedule first check",
        instruction: "Open session from schedule.",
        schedule: { kind: "interval", everyMinutes: 60 },
        platform: "web",
        visibility: "personal",
      },
    });
    await makeDue(scheduleFirstTask.id);
    await tickSchedules();
    await waitFor(async () => {
      const list = (await t.api(teammate, tasksPath)).items;
      t.assert.equal(list.find((item) => item.id === scheduleFirstTask.id)?.runs[0]?.status, "delivered");
      return true;
    }, { timeout: 60_000, message: "the schedule-first personal run to settle as delivered" });

    const otherPage = await t.page(teammate);
    await otherPage.goto(web.url + "/chat");
    const otherReplies = otherPage.locator(".is-assistant");
    await otherReplies.filter({ hasText: scheduleFirstReply }).waitFor({ timeout: 60_000 });
    const otherInput = otherPage.getByRole("textbox", { name: "Message Waka" });
    await otherInput.fill(manualAfterSchedulePrompt);
    await otherInput.press("Enter");
    await otherReplies.filter({ hasText: manualAfterScheduleReply }).waitFor({ timeout: 60_000 });
    await otherPage.getByRole("button", { name: "Send" }).waitFor();
    t.assert.deepEqual(otherPage.errors, []);

    // Cross-validate OTLP agent traces: shared sessions keep one session.id while each turn's root span gets its real trigger.
    const findTurnRoot = async (outputSnippet) => waitFor(() => {
      const spans = t.otel.spans.slice(spansBefore).filter((span) => span.path === "/agent/v1/traces");
      const chat = spans.find((span) =>
        span.name.startsWith("chat ") && String(span.attributes["gen_ai.output.messages"] ?? "").includes(outputSnippet));
      if (!chat) return null;
      return spans.find((span) => span.name.startsWith("invoke_agent") && span.traceId === chat.traceId) ?? null;
    }, { timeout: 30_000, message: `agent trace root span for "${outputSnippet}"` });

    const ownerRememberRoot = await findTurnRoot(`Saved ${secretCode}.`);
    const ownerPersonalRoot = await findTurnRoot(personalReply);
    const ownerFollowUpRoot = await findTurnRoot(followUpReply);
    const teamIsolatedRoot = await findTurnRoot(teamReply);
    const teammateScheduledRoot = await findTurnRoot(scheduleFirstReply);
    const teammateManualRoot = await findTurnRoot(manualAfterScheduleReply);

    t.assert.ok(ownerRememberRoot.attributes["session.id"]);
    t.assert.equal(ownerPersonalRoot.attributes["session.id"], ownerRememberRoot.attributes["session.id"]);
    t.assert.equal(ownerFollowUpRoot.attributes["session.id"], ownerRememberRoot.attributes["session.id"]);
    t.assert.notEqual(teamIsolatedRoot.attributes["session.id"], ownerRememberRoot.attributes["session.id"]);

    t.assert.equal(ownerRememberRoot.attributes["waka.trigger"], "message");
    t.assert.equal(ownerPersonalRoot.attributes["waka.trigger"], "scheduled");
    t.assert.equal(ownerFollowUpRoot.attributes["waka.trigger"], "message");
    t.assert.equal(teamIsolatedRoot.attributes["waka.trigger"], "scheduled");

    t.assert.ok(teammateScheduledRoot.attributes["session.id"]);
    t.assert.notEqual(teammateScheduledRoot.attributes["session.id"], ownerRememberRoot.attributes["session.id"]);
    t.assert.equal(teammateManualRoot.attributes["session.id"], teammateScheduledRoot.attributes["session.id"]);
    t.assert.equal(teammateScheduledRoot.attributes["waka.trigger"], "scheduled");
    t.assert.equal(teammateManualRoot.attributes["waka.trigger"], "message");
  } finally {
    personalStarted.resolve();
    personalHeld.resolve();
    await web?.stop();
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
  }
}, { timeout: 300_000 });

test("web chat approves the usage limit and then a conversation AIsa budget", async (t) => {
  const owner = await t.user("AIsa Approver");
  await t.team(owner, "AIsa Approvals");
  const task = "#e2e quote and run the paid lookup";
  const approval = "Run this data lookup for an estimated US$0.11?";
  const detail = "• Keyword overview — 3 keywords (tenda, tenda atacado, …) · Brazil · pt";
  const done = "Paid lookup complete.";
  const budget = "This session has hit its usage limit";
  const calls = [{
    tool: "post_dataforseo_labs_google_keyword_overview_live",
    arguments: { body: [{ keywords: ["tenda", "tenda atacado", "tenda ofertas"], location_name: "Brazil", language_code: "pt" }] },
  }];
  const rpcCalls = [];
  const gateway = createServer(async (req, res) => {
    const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/v1/models/catalog") {
      return json({ models: [{ slug: modelId, providers: [{ provider: "anthropic", providerModelId: "claude-sonnet-5.5", contextWindowTokens: 200_000 }] }], providerAliases: {} });
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== "POST") return res.writeHead(404).end();
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === "/mcp") {
      const { name } = body.params;
      if (name !== "batch_quote" && name !== "batch_use") return res.writeHead(400).end();
      rpcCalls.push(name);
      const data = name === "batch_quote"
        ? { currency: "USD", estimated_cost_micros_usd: 110_000, may_exceed_estimate: false }
        : { answer: "paid-lookup-result" };
      return json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { results: [{ call_id: "c1", successful: true, data }] } } });
    }
    if (!req.url.endsWith("/language-model")) return res.writeHead(404).end();
    const prompt = JSON.stringify(body.prompt);
    const said = lastUserText(body.prompt);
    res.setHeader("content-type", "text/event-stream");
    const toolCall = (id, name, cost) => res.end(sse({
      type: "tool-call", toolCallId: id, toolName: name, input: JSON.stringify({ calls }),
    }) + sse(finish(true, cost)));
    if (said === task) {
      // Cross the session limit on the quote step. The next model step needs its own paid-tool approval.
      if (!prompt.includes("e2e-paid-quote")) return toolCall("e2e-paid-quote", "aisa_quote", "0.0100");
      if (!prompt.includes("e2e-paid-run")) return toolCall("e2e-paid-run", "aisa_run");
      if (prompt.includes("Request approval for this batch in the next step") && !prompt.includes("e2e-paid-retry")) {
        return toolCall("e2e-paid-retry", "aisa_run");
      }
    }
    const text = said.includes("opened web chat") ? INTRO : prompt.includes("paid-lookup-result") ? done : "Missing approved tool result.";
    res.end(sse({ type: "text-start", id: "r" }) + sse({ type: "text-delta", id: "r", delta: text }) +
      sse({ type: "text-end", id: "r" }) + sse(finish(false)));
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  let web;
  try {
    const { PORT, BETTER_AUTH_URL, WAKA_NEXT_DIST_DIR, ...stackEnv } = t.stack.env;
    const origin = `http://127.0.0.1:${gateway.address().port}`;
    web = await t.stack.startWeb("web-approvals", {
      ...stackEnv,
      WAKA_E2E_GATEWAY_ORIGIN: origin,
      WAKA_MODEL: modelId,
      AI_GATEWAY_API_KEY: "test-gateway-key",
      AISA_API_KEY: "test-aisa-key",
      AISA_MCP_URL: origin + "/mcp",
      WAKA_SESSION_USD_LIMIT: "0.010",
      RESEND_API_KEY: "",
    }, { cleanEnv: true });
    const page = await t.page(owner, { viewport: { width: 1280, height: 900 } });
    await page.goto(web.url + "/chat");
    const replies = page.locator(".is-assistant");
    await replies.filter({ hasText: INTRO }).waitFor({ timeout: 60_000 });
    const input = page.getByRole("textbox", { name: "Message Waka" });
    await input.fill(task);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const approve = (text) => replies.filter({ hasText: text }).getByRole("button", { name: "Approve", exact: true });
    await approve(budget).click({ timeout: 40_000 });
    await approve(approval).waitFor({ timeout: 40_000 });
    const card = page.locator('[data-slot="chat-approval-card"]').filter({ hasText: approval });
    t.assert.equal(await card.locator('[data-slot="chat-approval-details"]').innerText(), detail + "\n\nOptional conversation budget (7 days) · US$1");
    t.assert.doesNotMatch(await card.innerText(), /dataforseo|arguments|[{}]/);
    await t.screenshot(page, "paid-batch-preview", { caption: "The member can review the lookup, market and price before approving the batch." });
    t.assert.deepEqual(rpcCalls, ["batch_quote"], "continuing the session cannot authorize the paid batch");
    await card.getByRole("button", { name: "Approve up to US$1", exact: true }).click();
    await replies.filter({ hasText: done }).or(replies.filter({ hasText: approval }).nth(1)).waitFor({ timeout: 35_000 });
    t.assert.equal(await replies.filter({ hasText: approval }).count(), 1, "the paid approval must not reopen");
    await page.reload();
    await replies.filter({ hasText: done }).waitFor();
    t.assert.equal(await replies.filter({ hasText: budget }).count(), 1);
    t.assert.equal(await replies.filter({ hasText: approval }).count(), 1);
    t.assert.equal(await card.locator('[data-slot="chat-approval-details"]').innerText(), detail + "\n\nOptional conversation budget (7 days) · US$1");
    t.assert.equal(await page.locator(".is-user").getByText("Approve up to US$1", { exact: true }).count(), 1);
    t.assert.equal(await card.getAttribute("data-outcome"), "approved");
    t.assert.deepEqual(rpcCalls, ["batch_quote", "batch_use"]);
    await t.screenshot(page, "paid-batch-approved", { caption: "The session continued, then the member approved a US$1 conversation budget and received its result." });
  } finally {
    await web?.stop();
    gateway.closeAllConnections();
    await new Promise(resolve => gateway.close(resolve));
  }
}, { timeout: 240_000 });
