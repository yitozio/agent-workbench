const {spawn} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");

const root = path.resolve(__dirname, "..");
const output = process.env.AGENT_STAGE_SCREENSHOTS;
const python = process.env.AGENT_STAGE_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-config-tabs-"));
const home = path.join(scratch, "home");
fs.mkdirSync(home);
const config = {
  planning: {agent: "codex", model: "gpt-5.4", effort: "high"},
  execution: {agent: "claude", model: "sonnet", effort: "low"},
  planning_alternatives: [
    {agent: "claude", model: "sonnet", effort: "medium"},
    {agent: "antigravity", model: "gemini"},
  ],
  execution_alternatives: [
    {agent: "codex", model: "gpt-5.4", effort: "low"},
    {agent: "antigravity"},
  ],
};
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({agent_cli: config}));
const base = "http://127.0.0.1:18785";
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "sys.path.insert(0, str(Path.cwd()))",
  "sys.path.insert(0, str(Path.cwd() / 'tests'))",
  "from test_workflow import Mailbox",
  "from web.app import create_app",
  "mailbox = Mailbox()",
  "mailbox.seed('todo', 'test-list', '同步测试待办')",
  "mailbox.seed('event', 'test-cal', '模拟日程')",
  "uvicorn.run(create_app(connector_factory=lambda: mailbox, home=Path(sys.argv[1])), port=18785, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});

async function poll(check, label = "condition", attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // Browser or fixture may still be starting.
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("Timed out waiting for " + label);
}

(async () => {
  await poll(async () => (await fetch(base + "/")).ok, "fixture server");
  if (output) fs.mkdirSync(output, {recursive: true});
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  try {
    const context = await browser.newContext({viewport: {width: 1400, height: 1000}});
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.stack || error.message));
    page.on("console", message => {
      if (message.type() === "error" && !/status of 400/.test(message.text())) errors.push(message.text());
    });
    const puts = [];
    page.on("request", request => {
      if (request.method() === "PUT" && request.url().includes("/api/settings/")) {
        puts.push(new URL(request.url()).pathname);
      }
    });
    let failColors = false;
    await page.route("**/api/settings/**", async route => {
      const request = route.request();
      if (request.method() === "PUT") {
        await new Promise(resolve => setTimeout(resolve, 120));
        if (failColors && request.url().endsWith("/settings/status-colors")) {
          return route.fulfill({status: 400, json: {detail: "颜色格式应为 #RRGGBB"}});
        }
      }
      return route.continue();
    });
    const shot = async name => { if (output) await page.screenshot({path: path.join(output, name + ".png")}); };
    const apiGet = async route => (await page.request.get(base + "/api" + route)).json();
    const clickTab = async tab => {
      await page.locator(`[data-config-tab="${tab}"]`).click();
      await page.waitForFunction(t => !document.getElementById("config-" + t + "-panel").hidden, tab);
    };
    const statusText = () => page.locator("#config-save-status").innerText();

    await page.goto(base + "/#agent-config");
    await page.waitForFunction(() => Boolean(agentCLISettings) && Boolean(document.querySelector("#config-cli-panel form")));

    // A single save entry exists for the whole page, and the old footer Outlook link is gone.
    assert.equal(await page.locator("#agent-config-view button").filter({hasText: /^保存$/}).count(), 1);
    assert.equal(await page.locator("#agent-config-view button").filter({hasText: /应用并保存|保存写入权限|取消修改|检测已保存配置/}).count(), 0);
    assert.equal(await page.locator("#footer-sync").count(), 0);
    assert.ok(!/Outlook/.test(await page.locator(".app-footer").innerText()));
    await shot("cli");

    // Cross-page drafts: edit CLI (badge + quota refresh), colors, outlook targets and interaction.
    await page.locator('.agent-cli-badge-panel input[value="both"]').check();
    await page.getByRole("switch", {name: /^Codex 参与自动刷新额度/}).click();
    assert.equal(await page.getByRole("switch", {name: /^Codex 参与自动刷新额度/}).getAttribute("aria-checked"), "false");
    await clickTab("colors");
    await page.locator("#config-colors-panel .status-color-preview").waitFor();
    assert.equal(await page.locator("#config-colors-panel .status-color-first-row input[type=color]").count(), 5);
    assert.equal(await page.locator("#config-colors-panel .status-color-more").isHidden(), true);
    assert.equal(await page.locator("#config-colors-panel input[type=color]").count(), 15);
    const firstColor = page.locator("#config-colors-panel .status-color-first-row input[type=color]").first();
    const original = await firstColor.inputValue();
    const setFirstColor = value => page.evaluate(color => {
      const input = document.querySelector("#config-colors-panel .status-color-first-row input[type=color]");
      input.value = color;
      input.dispatchEvent(new Event("input", {bubbles: true}));
    }, value);
    await setFirstColor("#123456");
    assert.equal(await page.locator("#config-colors-panel .status-color-first-row .status-color-code").first().textContent(), "#123456");
    assert.match(await page.locator("#config-colors-panel .status-color-preview style").textContent(), /#123456/);
    await page.locator("#config-colors-panel .status-color-first-row .status-color-reset").first().click();
    assert.equal(await firstColor.inputValue(), original);
    assert.doesNotMatch(await page.locator("#config-colors-panel .status-color-preview style").textContent(), /#123456/);
    await setFirstColor("#123456");
    await page.getByRole("button", {name: /^展开其他颜色/}).click();
    assert.equal(await page.locator("#config-colors-panel .status-color-more").isVisible(), true);
    assert.equal(await page.locator("#config-colors-panel .status-color-more input[type=color]").count(), 7);
    await shot("colors");

    await clickTab("outlook");
    await page.locator("#config-outlook-panel select[aria-label='自动拉取间隔']").waitFor();
    await page.locator("#config-outlook-panel details").first().evaluate(node => { node.open = true; });
    await page.locator("#config-outlook-panel textarea").first().fill("calendar-id");
    await page.locator("#config-outlook-panel textarea").first().dispatchEvent("input");
    await shot("outlook");

    await clickTab("interaction");
    await page.getByRole("button", {name: "单击复制路径"}).click();
    assert.equal(await page.getByRole("button", {name: "单击复制路径"}).getAttribute("aria-pressed"), "true");
    await shot("interaction");

    // Round-trip across all tabs: drafts stay, there is still only one save button, and it is reachable.
    await clickTab("cli");
    assert.equal(await page.locator('.agent-cli-badge-panel input[value="both"]').isChecked(), true);
    assert.equal(await page.getByRole("switch", {name: /^Codex 参与自动刷新额度/}).getAttribute("aria-checked"), "false");
    await clickTab("colors");
    assert.equal(await firstColor.inputValue(), "#123456");
    assert.equal(await page.locator("#config-colors-panel .status-color-more").isVisible(), true);
    await clickTab("outlook");
    assert.equal(await page.locator("#config-outlook-panel textarea").first().inputValue(), "calendar-id");
    await clickTab("interaction");
    assert.equal(await page.getByRole("button", {name: "单击复制路径"}).getAttribute("aria-pressed"), "true");
    assert.equal(await statusText(), "有未保存的更改");
    assert.equal(await page.locator("#config-save").isEnabled(), true);
    const saveBox = await page.locator("#config-save").boundingBox();
    assert.ok(saveBox && saveBox.y >= 0 && saveBox.y + saveBox.height <= 1000);

    // One save persists every page; repeated clicks do not submit again.
    puts.length = 0;
    await page.evaluate(() => {
      const button = document.getElementById("config-save");
      button.click();
      button.click();
    });
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.equal(await statusText(), "已保存");
    assert.deepEqual(puts.sort(), ["/api/settings/agent-cli", "/api/settings/outlook-targets", "/api/settings/status-colors"]);
    assert.equal(await page.locator("#toast").innerText(), "设置已保存");
    assert.ok(await page.locator("#toast").isVisible());
    await shot("save-feedback");
    assert.equal(await page.evaluate(() => localStorage.getItem("wb-board-cli-badge")), JSON.stringify("both"));
    assert.equal(await page.evaluate(() => localStorage.getItem("task-path-click-mode")), "copy");

    // Reload: everything persisted and the save button stays disabled without new dirty changes.
    await page.reload();
    await page.waitForFunction(() => Boolean(agentCLISettings) && Boolean(document.querySelector("#config-cli-panel form")));
    assert.equal(await page.locator("#config-save").isDisabled(), true);
    assert.equal(await page.locator('.agent-cli-badge-panel input[value="both"]').isChecked(), true);
    assert.equal(await page.getByRole("switch", {name: /^Codex 参与自动刷新额度/}).getAttribute("aria-checked"), "false");
    await clickTab("colors");
    await page.locator("#config-colors-panel .status-color-preview").waitFor();
    assert.equal(await firstColor.inputValue(), "#123456");
    assert.match(await page.locator("#config-colors-panel .status-color-summary").innerText(), /已改 1 项/);
    await clickTab("outlook");
    await page.locator("#config-outlook-panel details").first().evaluate(node => { node.open = true; });
    assert.equal(await page.locator("#config-outlook-panel textarea").first().inputValue(), "calendar-id");
    await clickTab("interaction");
    assert.equal(await page.getByRole("button", {name: "单击复制路径"}).getAttribute("aria-pressed"), "true");
    const savedAgent = await apiGet("/settings/agent-cli");
    assert.equal(savedAgent.agents.find(agent => agent.id === "codex").quota_auto_refresh, false);
    const savedColors = await apiGet("/settings/status-colors");
    assert.equal(savedColors.effective_task_statuses.todo, "#123456");
    const savedState = await apiGet("/state");
    assert.ok(savedState.allow.event.includes("calendar-id"));

    // Partial save failure keeps the draft, names the failed item and retries only that item.
    failColors = true;
    await clickTab("colors");
    await setFirstColor("#abcdef");
    await clickTab("interaction");
    await page.getByRole("button", {name: "单击打开文件"}).click();
    puts.length = 0;
    await page.locator("#config-save").click();
    await page.waitForFunction(() => document.getElementById("config-save-status").dataset.kind === "error");
    assert.match(await statusText(), /部分设置保存失败：配色（颜色格式应为 #RRGGBB）。草稿已保留/);
    assert.ok((await page.locator("#config-save-status").boundingBox()).y + 60 < 1000);
    assert.equal(await page.locator("#toast").getAttribute("class"), "toast-error");
    assert.match(await page.locator("#toast").innerText(), /配色/);
    assert.equal(await page.locator("#config-save").isEnabled(), true);
    assert.equal(await page.evaluate(() => configStatusColors.draft.task.todo), "#abcdef");
    assert.equal(puts.length, 1);
    failColors = false;
    puts.length = 0;
    await page.locator("#config-save").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.deepEqual(puts, ["/api/settings/status-colors"]);
    assert.equal(await page.locator("#config-save-status").innerText(), "已保存");
    assert.equal(await page.evaluate(() => localStorage.getItem("task-path-click-mode")), "open");

    // Risk confirmation cancel performs no writes and keeps drafts.
    await clickTab("cli");
    await page.locator(".agent-cli-resume-switch").click();
    await page.locator("#config-save").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.equal((await apiGet("/settings/agent-cli")).agents.find(agent => agent.id === "codex").quota_auto_resume, true);
    await page.locator(".agent-cli-resume-switch").click();
    await clickTab("interaction");
    await page.getByRole("button", {name: "单击复制路径"}).click();
    puts.length = 0;
    await page.locator("#config-save").click();
    await page.locator("#confirm-dialog[open]").waitFor();
    assert.match(await page.locator("#confirm-message").innerText(), /Codex.*待启动的自动续跑预约将被取消，手动预约保留/);
    await page.locator("#confirm-cancel").click();
    await page.locator("#confirm-dialog[open]").waitFor({state: "hidden"});
    await page.waitForTimeout(400);
    assert.deepEqual(puts, []);
    assert.equal(await page.evaluate(() => localStorage.getItem("task-path-click-mode")), "open");
    assert.equal(await statusText(), "已取消保存，未写入更改");
    assert.equal(await page.getByRole("button", {name: "单击复制路径"}).getAttribute("aria-pressed"), "true");
    await page.locator("#config-save").click();
    await page.locator("#confirm-dialog[open]").waitFor();
    await page.locator("#confirm-accept").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.equal((await apiGet("/settings/agent-cli")).agents.find(agent => agent.id === "codex").quota_auto_resume, false);
    assert.equal(await page.evaluate(() => localStorage.getItem("task-path-click-mode")), "copy");

    // Top-bar Outlook button reaches the Outlook config tab directly (simulated connector, not a real account).
    await page.locator('[data-view="home"]').click();
    await page.waitForFunction(() => view === "home");
    await page.locator("#open-sync").click();
    await page.waitForFunction(() => view === "agent-config" && !document.getElementById("config-outlook-panel").hidden);
    assert.equal(await page.locator('[data-config-tab="outlook"]').getAttribute("aria-current"), "page");

    // Simulated pull, push, backup download and auto-pull setting.
    await page.getByRole("button", {name: "拉取", exact: true}).click();
    await poll(async () => (await apiGet("/state")).logs.some(row => row.action === "pull"), "simulated pull");
    await page.waitForFunction(() => !outlookBusy());
    assert.ok((await apiGet("/state")).items.some(item => item.title === "同步测试待办"));
    const created = await page.request.post(base + "/api/items", {data: {
      kind: "todo", title: "本地推送测试", container_id: "test-list",
    }});
    assert.ok(created.ok(), await created.text());
    await page.evaluate(() => reload());
    await page.getByRole("button", {name: "推送", exact: true}).click();
    await page.locator("#dialog[open]").waitFor();
    await page.getByRole("button", {name: /^推送 \d+ 条$/}).click();
    await page.locator("#dialog[open]").waitFor({state: "hidden"});
    await poll(async () => (await apiGet("/state")).logs.some(row => row.action === "push"), "simulated push");
    const pushed = await apiGet("/state");
    assert.ok(pushed.logs.some(row => row.action === "push"));
    assert.ok(pushed.backups.length >= 1, "push created a backup snapshot");
    await page.waitForFunction(() => state?.backups?.length >= 1 && !outlookBusy());
    await page.locator("#config-outlook-panel details").last().evaluate(node => { node.open = true; });
    const backup = page.locator("#config-outlook-panel a[download]").first();
    await backup.waitFor();
    const href = await backup.getAttribute("href");
    assert.match(href, /^\/api\/backups\/\d+$/);
    const downloaded = await page.request.get(base + href);
    assert.ok(downloaded.ok(), "backup download link responds");
    assert.ok(Array.isArray((await downloaded.json()).items));
    await page.locator("#config-outlook-panel select[aria-label='自动拉取间隔']").selectOption("30");
    assert.equal(await page.evaluate(() => autoPullMinutes()), 30);
    assert.equal(await page.evaluate(() => localStorage.getItem("auto-pull-minutes")), "30");
    await shot("outlook-synced");

    // Keyboard focus and narrow layout: no horizontal overflow, toolbar save reachable, focus outline visible.
    await page.evaluate(() => document.getElementById("toast").hidePopover());
    await page.setViewportSize({width: 390, height: 760});
    for (const tab of ["cli", "colors", "outlook", "interaction"]) {
      await clickTab(tab);
      await page.waitForTimeout(250);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
      assert.ok(overflow, "no horizontal overflow on " + tab);
      await shot(tab + "-narrow");
    }
    await clickTab("cli");
    await page.locator('.agent-cli-row[data-agent-id="codex"] .agent-cli-config-toggle').click();
    await page.locator("#agent-cli-detail-codex").waitFor();
    const pathInput = page.locator("#agent-cli-detail-codex .agent-cli-path-input");
    await pathInput.fill("C:\\很长的目录\\另一段很长的目录\\第三段目录\\agent-command-with-a-long-name.exe");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    const saveNarrow = await page.locator("#config-save").boundingBox();
    assert.ok(saveNarrow && saveNarrow.x >= 0 && saveNarrow.x + saveNarrow.width <= 390);
    await page.locator("#config-subtabs button").first().focus();
    await page.keyboard.press("Tab");
    const focusInfo = await page.evaluate(() => {
      const node = document.activeElement;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return {tag: node.tagName, visible: !!node.offsetWidth, outline: style.outlineStyle, width: parseFloat(style.outlineWidth) || 0,
        inside: rect.left >= -1 && rect.right <= innerWidth + 1};
    });
    assert.equal(focusInfo.visible, true);
    assert.ok(focusInfo.outline !== "none" && focusInfo.width >= 1, "keyboard focus shows an outline");
    assert.equal(focusInfo.inside, true);
    // A focused long-content field scrolls clear of the sticky toolbar.
    await clickTab("colors");
    await page.getByRole("button", {name: /^展开其他颜色/}).click();
    await page.evaluate(() => {
      const input = [...document.querySelectorAll("#config-colors-panel .status-color-more input[type=color]")].at(-1);
      input.focus();
    });
    await page.waitForTimeout(300);
    const focusClearance = await page.evaluate(() => {
      const toolbar = document.getElementById("config-toolbar").getBoundingClientRect();
      const active = document.activeElement.getBoundingClientRect();
      return {top: active.top, toolbarBottom: toolbar.bottom, h: active.height};
    });
    assert.ok(focusClearance.top >= focusClearance.toolbarBottom - 1, "focused field is not hidden by the toolbar: " + JSON.stringify(focusClearance));
    assert.deepEqual(errors, []);
    console.log("Configuration tab checks passed (unified save, drafts, failures, Outlook simulated sync, narrow layout).");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  server.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
});
