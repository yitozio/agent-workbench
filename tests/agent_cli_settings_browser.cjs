const {spawn} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");

const root = path.resolve(__dirname, "..");
const output = process.env.AGENT_CLI_SCREENSHOTS || process.env.AGENT_STAGE_SCREENSHOTS;
const python = process.env.AGENT_CLI_PYTHON || process.env.AGENT_STAGE_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-agent-cli-settings-"));
const home = path.join(scratch, "home");
fs.mkdirSync(path.join(home, "data"), {recursive: true});
const config = {
  agent_cli: {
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
    agents: [
      {id: "codex", name: "Codex", executable: "", active: true, quota_auto_refresh: true,
        quota_cycle_mode: "first_use", quota_auto_resume: true, quota_resume_delay: 5,
        quota_retry_interval: 10, quota_retry_mode: "count", quota_retry_count: 1, quota_retry_deadline: ""},
      {id: "antigravity", name: "Antigravity", executable: "", active: true, quota_auto_refresh: true,
        quota_cycle_mode: "fixed", quota_auto_resume: false, quota_resume_delay: 15,
        quota_retry_interval: 20, quota_retry_mode: "deadline", quota_retry_count: 3,
        quota_retry_deadline: "2099-01-01T00:00:00+08:00"},
    ],
  },
};
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
fs.writeFileSync(path.join(home, "data", "cli-schedules.json"), JSON.stringify([
  {id: "sched-manual", dispatch: {project_id: "p", stage: "planning", agent: "codex", tasks: ["T1"]},
    due: "2099-01-01T00:00:00+08:00", status: "pending", source: "manual", previous_run: null,
    snapshots: {}, results: [], cycle: null},
  {id: "sched-quota", dispatch: {project_id: "p", stage: "planning", agent: "codex", tasks: ["T2"]},
    due: "2099-01-01T00:00:00+08:00", status: "pending", source: "quota", previous_run: "run1",
    snapshots: {}, results: [], cycle: null},
]));
const base = "http://127.0.0.1:18797";
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "sys.path.insert(0, str(Path.cwd()))",
  "from workbench import agent_cli",
  "agent_cli.probe = lambda agent, cwd, timeout=None: {'id': agent.id, 'found': True, 'authentication': 'signed_in', 'noninteractive': True, 'model': True, 'efforts': ['low', 'medium', 'high'], 'permissions': ['turbo'], 'state': 'available', 'reason': 'fixture'}",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18797, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});

async function poll(check, label = "condition", attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const result = await check();
      if (result) return result;
    } catch {}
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
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    const puts = [];
    const requests = [];
    page.on("request", request => {
      requests.push(request.url());
      if (request.method() === "PUT" && request.url().includes("/api/settings/")) {
        puts.push(new URL(request.url()).pathname);
      }
    });
    const shot = async name => { if (output) await page.screenshot({path: path.join(output, name + ".png")}); };
    const apiGet = async route => (await page.request.get(base + "/api" + route)).json();
    const apiSettings = () => apiGet("/settings/agent-cli");
    const agentById = (data, id) => data.agents.find(agent => agent.id === id);
    const row = id => page.locator(`.agent-cli-row[data-agent-id="${id}"]`);
    const expand = async id => {
      const toggle = row(id).locator(".agent-cli-config-toggle");
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      await page.locator(`#agent-cli-detail-${id}`).waitFor();
    };
    const collapse = async id => {
      const toggle = row(id).locator(".agent-cli-config-toggle");
      if (await toggle.getAttribute("aria-expanded") === "true") await toggle.click();
      await page.locator(`#agent-cli-detail-${id}`).waitFor({state: "hidden"});
    };

    const enabled = await page.request.post(base + "/api/settings/agent-cli/claude/enable");
    assert.ok(enabled.ok(), await enabled.text());
    await page.goto(base + "/#agent-config");
    await page.waitForFunction(() => Boolean(agentCLISettings) && !!document.querySelector("#config-cli-panel form"));

    // Rows: all agents listed without an activity filter; switches, lights and refresh eligibility.
    assert.equal(await page.locator(".agent-cli-row").count(), 3);
    assert.equal(await page.locator(".agent-cli-filters").count(), 0);
    assert.deepEqual((await page.locator(".agent-cli-head span").allTextContents()).filter(Boolean),
      ["启用", "状态", "Agent", "自动刷新", "配置"]);
    for (const id of ["codex", "antigravity", "claude"]) {
      assert.equal(await row(id).locator(".agent-cli-light").count(), 1);
      assert.equal(await row(id).locator(".agent-cli-config-toggle").count(), 1);
    }
    assert.equal(await row("codex").locator(".agent-cli-light").getAttribute("data-state"), "off");
    assert.equal(await row("codex").locator(".agent-cli-state-text").innerText(), "未开启");
    assert.equal(await row("codex").locator(".agent-cli-enable-switch").getAttribute("aria-checked"), "false");
    assert.equal(await row("codex").locator(".agent-cli-refresh-switch").getAttribute("aria-checked"), "true");
    assert.equal(await row("codex").locator(".agent-cli-refresh-switch").isDisabled(), false);
    assert.equal(await row("antigravity").locator(".agent-cli-refresh-switch").isDisabled(), false);
    assert.equal(await row("claude").locator(".agent-cli-enable-switch").getAttribute("aria-checked"), "true");
    assert.equal(await row("claude").locator(".agent-cli-light").getAttribute("data-state"), "available");
    assert.equal(await row("claude").locator(".agent-cli-refresh-switch").isDisabled(), true);
    assert.equal(await row("claude").locator(".agent-cli-refresh-reason").innerText(), "无额度来源");
    assert.match(await row("claude").locator(".agent-cli-refresh-switch").getAttribute("title"), /暂无额度来源/);
    await expand("claude");
    assert.match(await page.locator("#agent-cli-detail-claude").innerText(), /无额度来源.*不参与自动刷新、续跑与定时倒推/);
    await collapse("claude");

    // Detect button is labelled 检测 and checks the saved configuration.
    const detect = page.getByRole("button", {name: "检测保存配置"});
    assert.equal(await detect.count(), 0);
    const detectSaved = page.getByRole("button", {name: "检测已保存配置"});
    assert.equal(await detectSaved.innerText(), "检测");
    assert.equal(await detectSaved.getAttribute("title"), "检测已保存配置");

    // Shared policy shows mixed values for the differing Codex and Antigravity configuration.
    assert.equal(await page.locator(".agent-cli-resume-switch").getAttribute("data-mixed"), "true");
    assert.equal(await page.locator(".agent-cli-shared-state").innerText(), "混合（未统一）");
    assert.equal(await page.locator(".agent-cli-shared-delay").inputValue(), "");
    assert.equal(await page.locator(".agent-cli-shared-delay").getAttribute("placeholder"), "混合（未统一）");
    assert.equal(await page.getByLabel("重试间隔（分钟）").inputValue(), "");
    assert.equal(await page.getByLabel("停止策略").inputValue(), "");
    assert.equal(await page.getByLabel("尝试次数").inputValue(), "");
    assert.equal(await page.getByLabel("截止时间").inputValue(), "");
    assert.equal(await page.getByLabel("定时倒推周期机制").inputValue(), "");
    assert.equal(await page.locator(".agent-cli-policy-mixed").isVisible(), true);
    assert.match(await page.locator(".agent-cli-policy-mixed").innerText(), /当前值不一致.*保留各自差异.*统一应用到 Codex、Antigravity/);
    assert.match(await page.locator(".agent-cli-policy-scope").innerText(), /适用范围：Codex、Antigravity.*Claude Code 无额度来源/);
    await shot("cli-rows-wide");
    await shot("cli-shared-mixed");

    // A long command with spaces can be edited, collapsed, reopened, saved and reloaded.
    const longPath = "C:\\Program Files\\Agent Tools\\codex cli\\codex launcher.cmd";
    await expand("codex");
    const pathInput = page.locator("#agent-cli-detail-codex .agent-cli-path-input");
    await pathInput.fill(longPath);
    assert.equal(await pathInput.inputValue(), longPath);
    await shot("cli-expanded-wide");
    const resetCommand = page.locator("#agent-cli-detail-codex .agent-cli-reset-command");
    assert.equal(await resetCommand.isVisible(), true);
    await resetCommand.click();
    await page.locator("#agent-cli-detail-codex").waitFor();
    assert.equal(await page.locator("#agent-cli-detail-codex .agent-cli-path-input").inputValue(), "");
    assert.equal(await page.locator("#agent-cli-detail-codex .agent-cli-path-input").getAttribute("placeholder"), "codex");
    await page.locator("#agent-cli-detail-codex .agent-cli-path-input").fill(longPath);
    assert.equal(await page.locator("#agent-cli-detail-codex .agent-cli-path-input").inputValue(), longPath);
    await collapse("codex");
    await shot("cli-collapsed-wide");
    await expand("codex");
    assert.equal(await page.locator("#agent-cli-detail-codex .agent-cli-path-input").inputValue(), longPath);
    // Saving with mixed shared fields untouched keeps each Agent's original values.
    puts.length = 0;
    await page.locator("#config-save").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.deepEqual(puts, ["/api/settings/agent-cli"]);
    await page.reload();
    await page.waitForFunction(() => Boolean(agentCLISettings) && !!document.querySelector("#config-cli-panel form"));
    await expand("codex");
    assert.equal(await page.locator("#agent-cli-detail-codex .agent-cli-path-input").inputValue(), longPath);
    const savedMixed = await apiSettings();
    assert.equal(agentById(savedMixed, "codex").executable, longPath);
    assert.equal(agentById(savedMixed, "codex").quota_auto_resume, true);
    assert.equal(agentById(savedMixed, "codex").quota_resume_delay, 5);
    assert.equal(agentById(savedMixed, "antigravity").quota_auto_resume, false);
    assert.equal(agentById(savedMixed, "antigravity").quota_resume_delay, 15);
    assert.equal(agentById(savedMixed, "antigravity").quota_retry_mode, "deadline");
    assert.equal(agentById(savedMixed, "antigravity").quota_cycle_mode, "fixed");
    assert.equal(agentById(savedMixed, "claude").quota_auto_resume, false);
    assert.equal(await page.locator(".agent-cli-resume-switch").getAttribute("data-mixed"), "true");
    assert.equal(await page.getByLabel("停止策略").inputValue(), "");

    // 检测 runs against the saved configuration, keeps drafts, and does not trigger a quota refresh for Claude.
    const probeRequests = [];
    page.on("request", request => { if (request.url().endsWith("/api/settings/agent-cli/probe")) probeRequests.push(request); });
    await page.getByRole("button", {name: "检测已保存配置"}).click();
    await page.waitForFunction(() => agentCLIMessage === "检测完成" && !agentCLIBusy);
    assert.equal(probeRequests.length, 1);
    assert.equal(await page.locator("#agent-cli-detail-codex .agent-cli-path-input").inputValue(), longPath);
    assert.ok(!requests.some(url => url.includes("/refresh-quota") && url.includes("claude")), "no quota refresh for Claude");

    // Explicitly unify the shared policy; Claude's fields stay unchanged.
    await page.locator(".agent-cli-resume-switch").click();
    assert.equal(await page.locator(".agent-cli-shared-state").innerText(), "已开启");
    await page.locator(".agent-cli-shared-delay").fill("7");
    await page.locator(".agent-cli-shared-delay").dispatchEvent("input");
    await page.getByLabel("重试间隔（分钟）").fill("12");
    await page.getByLabel("重试间隔（分钟）").dispatchEvent("input");
    await page.getByLabel("停止策略").selectOption("count");
    await page.getByLabel("尝试次数").fill("2");
    await page.getByLabel("尝试次数").dispatchEvent("input");
    await page.getByLabel("定时倒推周期机制").selectOption("first_use");
    assert.equal(await page.locator(".agent-cli-policy-mixed").isVisible(), false);
    assert.equal(await page.locator(".agent-cli-shared-delay").inputValue(), "7");
    assert.equal(await page.getByLabel("重试间隔（分钟）").inputValue(), "12");
    assert.equal(await page.getByLabel("停止策略").inputValue(), "count");
    assert.equal(await page.getByLabel("尝试次数").inputValue(), "2");
    assert.equal(await page.getByLabel("定时倒推周期机制").inputValue(), "first_use");
    assert.match(await page.locator(".agent-cli-policy-summary").innerText(), /14:07/);
    await shot("cli-shared-unified");
    puts.length = 0;
    await page.locator("#config-save").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.deepEqual(puts, ["/api/settings/agent-cli"]);
    await page.reload();
    await page.waitForFunction(() => Boolean(agentCLISettings) && !!document.querySelector("#config-cli-panel form"));
    assert.equal(await page.locator(".agent-cli-resume-switch").getAttribute("aria-checked"), "true");
    assert.equal(await page.locator(".agent-cli-resume-switch").getAttribute("data-mixed"), "false");
    assert.equal(await page.locator(".agent-cli-shared-state").innerText(), "已开启");
    assert.equal(await page.locator(".agent-cli-shared-delay").inputValue(), "7");
    assert.equal(await page.getByLabel("重试间隔（分钟）").inputValue(), "12");
    assert.equal(await page.getByLabel("停止策略").inputValue(), "count");
    assert.equal(await page.getByLabel("尝试次数").inputValue(), "2");
    assert.equal(await page.getByLabel("定时倒推周期机制").inputValue(), "first_use");
    assert.equal(await page.locator(".agent-cli-policy-mixed").isVisible(), false);
    const unified = await apiSettings();
    for (const id of ["codex", "antigravity"]) {
      const agent = agentById(unified, id);
      assert.equal(agent.quota_auto_resume, true, id);
      assert.equal(agent.quota_resume_delay, 7, id);
      assert.equal(agent.quota_retry_interval, 12, id);
      assert.equal(agent.quota_retry_mode, "count", id);
      assert.equal(agent.quota_retry_count, 2, id);
      assert.equal(agent.quota_cycle_mode, "first_use", id);
    }
    const claude = agentById(unified, "claude");
    assert.equal(claude.quota_auto_resume, false);
    assert.equal(claude.quota_resume_delay, 5);
    assert.equal(claude.quota_retry_interval, 10);
    assert.equal(claude.quota_retry_mode, "count");
    assert.equal(claude.quota_retry_count, 1);
    assert.equal(claude.quota_cycle_mode, "unknown");
    let schedules = (await apiGet("/agent-schedules")).schedules;
    assert.equal(schedules.find(row => row.id === "sched-manual").status, "pending");
    assert.equal(schedules.find(row => row.id === "sched-quota").status, "pending");

    // Turning automatic resume off asks for confirmation; cancel writes nothing, confirming cancels
    // only quota reservations while manual reservations remain.
    await page.locator(".agent-cli-resume-switch").click();
    assert.equal(await page.locator(".agent-cli-shared-state").innerText(), "未开启");
    assert.equal(await page.locator(".agent-cli-shared-delay").isDisabled(), true);
    assert.equal(await page.getByLabel("停止策略").isDisabled(), true);
    assert.match(await page.locator(".agent-cli-policy-summary").innerText(), /保存后取消适用 Agent 待启动的自动续跑预约，手动预约保留/);
    puts.length = 0;
    await page.locator("#config-save").click();
    await page.locator("#confirm-dialog[open]").waitFor();
    assert.match(await page.locator("#confirm-message").innerText(), /Codex、Antigravity 待启动的自动续跑预约将被取消，手动预约保留/);
    await page.locator("#confirm-cancel").click();
    await page.locator("#confirm-dialog[open]").waitFor({state: "hidden"});
    await page.waitForTimeout(300);
    assert.deepEqual(puts, []);
    assert.equal(await page.locator(".agent-cli-resume-switch").getAttribute("aria-checked"), "false");
    schedules = (await apiGet("/agent-schedules")).schedules;
    assert.equal(schedules.find(row => row.id === "sched-manual").status, "pending");
    assert.equal(schedules.find(row => row.id === "sched-quota").status, "pending");
    assert.equal(agentById(await apiSettings(), "codex").quota_auto_resume, true);
    await page.locator("#config-save").click();
    await page.locator("#confirm-dialog[open]").waitFor();
    await page.locator("#confirm-accept").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.equal(agentById(await apiSettings(), "codex").quota_auto_resume, false);
    assert.equal(agentById(await apiSettings(), "antigravity").quota_auto_resume, false);
    schedules = (await apiGet("/agent-schedules")).schedules;
    assert.equal(schedules.find(row => row.id === "sched-manual").status, "pending");
    const cancelled = schedules.find(row => row.id === "sched-quota");
    assert.equal(cancelled.status, "cancelled");
    assert.ok(cancelled.results.some(entry => entry.reason === "自动续跑已关闭"));

    // Stage order, fallback and run history remain available.
    assert.equal(await page.locator(".agent-cli-stage-trigger").count(), 6);
    assert.equal(await page.locator(".agent-cli-fallback input").isChecked(), true);
    await page.locator(".agent-cli-fallback input").click();
    await page.locator("#config-save").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.equal((await apiSettings()).auto_fallback_on_quota, false);
    await page.locator(".agent-cli-fallback input").click();
    await page.locator("#config-save").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.equal((await apiSettings()).auto_fallback_on_quota, true);
    await page.getByRole("button", {name: "运行记录"}).click();
    await page.locator("#dialog[open]").waitFor();
    await page.locator("#close-dialog").click();
    await page.locator("#dialog[open]").waitFor({state: "hidden"});

    // Narrow layout keeps rows and expanded long command usable without horizontal overflow.
    await page.evaluate(() => document.getElementById("toast").hidePopover());
    await page.setViewportSize({width: 390, height: 760});
    await page.waitForTimeout(250);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await shot("cli-narrow");
    await expand("codex");
    const detail = page.locator("#agent-cli-detail-codex .agent-cli-path-input");
    await detail.fill(longPath);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    assert.equal(await detail.inputValue(), longPath);
    await shot("cli-expanded-narrow");
    assert.deepEqual(errors, []);
    console.log("Agent CLI settings browser checks passed (rows, long path, mixed policy, unify, resume confirmation, schedules).");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  server.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
});
