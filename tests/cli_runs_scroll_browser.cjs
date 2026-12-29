// Browser regression for CLI runs badge totals and wheel containment (T261228-22).
// Uses headless Edge via raw CDP like cli_logs_browser.cjs; no Playwright dependency.
const {spawn} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const root = process.env.WORKBENCH_ROOT || path.resolve(__dirname, "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-cli-scroll-"));
const output = process.env.CLI_SCROLL_SCREENSHOTS;
const python = process.env.CLI_SCROLL_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.AGENT_STATS_CHROMIUM ||
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const home = path.join(scratch, "home");
fs.mkdirSync(home);
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({agent_cli: {}}));
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18871, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18872",
  "--user-data-dir=" + path.join(scratch, "profile"), "about:blank",
], {windowsHide: true, stdio: "ignore"});

const assert = require("node:assert/strict");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function poll(check, label = "condition") {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // The browser and fixture server may still be starting.
    }
    await sleep(150);
  }
  throw new Error("Timed out waiting for " + label);
}

(async () => {
  await poll(async () => (await fetch("http://127.0.0.1:18871/")).ok, "fixture server");
  const tab = await poll(async () => (await (await fetch("http://127.0.0.1:18872/json/list")).json())
    .find(x => x.type === "page"), "browser tab");
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pageErrors = [];
  ws.addEventListener("message", e => {
    const data = JSON.parse(e.data);
    if (data.method === "Runtime.exceptionThrown") {
      pageErrors.push(data.params?.exceptionDetails?.exception?.description || data.params?.exceptionDetails?.text);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const onmessage = e => {
      const data = JSON.parse(e.data);
      if (data.id !== current) return;
      ws.removeEventListener("message", onmessage);
      if (data.error) reject(new Error(JSON.stringify(data.error)));
      else resolve(data.result);
    };
    ws.addEventListener("message", onmessage);
    ws.send(JSON.stringify({id: current, method, params}));
  });
  await send("Runtime.enable");
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
    if (result.exceptionDetails) throw new Error("Page exception: " + JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const check = async expression => assert.equal(await evaluate(expression), true, expression);
  const screenshot = async name => {
    if (!output) return;
    fs.writeFileSync(path.join(output, name + ".png"),
      Buffer.from((await send("Page.captureScreenshot", {format: "png"})).data, "base64"));
  };
  const wheel = async (point, deltaY) => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      throw new Error("Invalid wheel point " + JSON.stringify(point));
    }
    try {
      await send("Input.dispatchMouseEvent", {
        type: "mouseWheel", x: point.x, y: point.y, deltaX: 0, deltaY, pointerType: "mouse",
      });
    } catch (error) {
      throw new Error("Wheel failed at " + JSON.stringify(point) + " delta " + deltaY + ": " + error.message);
    }
    await sleep(120);
  };
  const pressEscape = async () => {
    for (const type of ["keyDown", "keyUp"]) {
      await send("Input.dispatchKeyEvent", {
        type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      });
    }
    await sleep(150);
  };

  await send("Emulation.setDeviceMetricsOverride", {width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false});
  await send("Page.navigate", {url: "http://127.0.0.1:18871/"});
  await poll(() => evaluate("typeof openCLIRuns === 'function' && typeof renderAgentRow === 'function'"), "app scripts");
  await poll(() => evaluate("!!document.querySelector('#agent-stats-home')"), "home view");
  // Board view scrolls with the document, like the workbench page in the feedback.
  await evaluate("document.querySelector('button[data-view=\"board\"]').click()");
  await poll(() => evaluate("!document.querySelector('#board-view').hidden"), "board view");

  // Give the background workbench a scrollable body and park it in the middle.
  await evaluate(`(() => {
    const spacer = document.createElement("div");
    spacer.id = "scroll-test-spacer";
    spacer.style.height = "3000px";
    document.body.appendChild(spacer);
    window.scrollTo(0, 800);
    window.bgPoint = () => {
      const node = document.getElementById("scroll-test-spacer");
      for (let y = 20; y < innerHeight; y += 20) {
        for (let x = 20; x < innerWidth; x += 20) {
          const hit = document.elementFromPoint(x, y);
          if (hit === node || hit === document.body || hit === document.documentElement) return {x, y};
        }
      }
      return null;
    };
  })()`);
  const background = () => evaluate("Math.round(window.scrollY)");
  const bgPoint = await evaluate("window.bgPoint()");
  assert.ok(bgPoint, "background wheel point available");
  assert.equal(await background(), 800);

  // Fixture runs: long list, short list, long log and short log.
  await evaluate(`(() => {
    const longLog = Array.from({length: 220}, (_, i) => "log line " + i + " " + "x".repeat(90)).join("\\n") + "\\nEND_LONG";
    const shortLog = "short output line\\nEND_SHORT";
    const base = {agent: "codex", stage: "execution", result: "completed", cwd: "D:/Project",
      started: "2026-12-28T10:00:00+08:00", ended: "2026-12-28T10:05:00+08:00", task_items: []};
    window.logs = {long1: longLog, short1: shortLog, "claude-long": longLog, "claude-short": shortLog};
    window.runs = [];
    window.runs.push({...base, id: "long1", tasks: ["RUN_long1"],
      task_statuses: [
        {id: "T01", status: "done", label: "已完成"},
        {id: "T02", status: "queued", label: "已排队"},
        {id: "T03", status: "blocked", label: "待确认"},
        {id: "T04", status: "review", label: "待审核"},
        {id: "T05", status: "done", label: "已完成"},
      ]});
    window.runs.push({...base, id: "short1", tasks: ["RUN_short1"],
      task_statuses: [
        {id: "T06", status: "blocked", label: "待确认"},
        {id: "T07", status: "blocked", label: "待确认"},
      ]});
    for (let i = 0; i < 34; i++) {
      window.runs.push({...base, id: "filler-" + i, tasks: ["RUN_filler-" + i],
        task_statuses: [{id: "TF" + i, status: "blocked", label: "待确认"}]});
    }
    window.runs.push({...base, id: "no-tasks", tasks: ["RUN_no-tasks"], task_statuses: []});
    window.runs.push({...base, agent: "claude", id: "claude-long", tasks: ["RUN_claude-long"],
      task_statuses: [{id: "T08", status: "done", label: "已完成"}]});
    window.runs.push({...base, agent: "claude", id: "claude-short", tasks: ["RUN_claude-short"],
      task_statuses: [{id: "T09", status: "done", label: "已完成"}]});
    window.originalAPI = api;
    api = async (p, ...args) => {
      if (p === "/agent-dispatch/runs") return {runs: window.runs};
      const match = /^\\/agent-dispatch\\/runs\\/([^/]+)\\/output$/.exec(p);
      if (match) {
        const run = window.runs.find(r => r.id === decodeURIComponent(match[1]));
        return {...run, output: window.logs[run.id] || "（无输出日志）"};
      }
      return window.originalAPI(p, ...args);
    };
    window.bounds = () => {
      const left = document.querySelector(".cli-runs-left");
      const right = document.querySelector(".cli-run-output");
      return {
        bg: Math.round(window.scrollY),
        left: Math.round(left.scrollTop), leftMax: Math.round(left.scrollHeight - left.clientHeight),
        right: Math.round(right.scrollTop), rightMax: Math.round(right.scrollHeight - right.clientHeight),
      };
    };
    window.point = selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return {x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2)};
    };
  })()`);

  await evaluate("openCLIRuns(null, 'long1')");
  await poll(() => evaluate("document.querySelector('.cli-run-output')?.textContent.endsWith('END_LONG')"), "long log");

  // --- Badge totals ---
  const badge = async index => evaluate(`(() => {
    const item = document.querySelectorAll(".cli-run-item")[${index}];
    const node = item.querySelector(".cli-task-badge");
    return node ? {text: node.textContent, title: node.title, cls: node.className} : null;
  })()`);
  const rowTexts = () => evaluate("[...document.querySelectorAll('.cli-run-item')].slice(0, 6).map(n => n.textContent)");
  const mixed = await badge(0);
  assert.equal(mixed.text, "待确认 (5)");
  assert.equal(mixed.title, "T01：已完成\nT02：已排队\nT03：待确认\nT04：待审核\nT05：已完成");
  assert.match(mixed.cls, /task-blocked/);
  const same = await badge(1);
  assert.equal(same.text, "待确认 (2)");
  assert.equal(same.title, "T06：待确认\nT07：待确认");
  const single = await badge(2);
  assert.equal(single.text, "待确认");
  const none = await badge(36);
  assert.equal(none, null);
  assert.equal(await badge(37).then(item => item.text), "已完成");
  const texts = await rowTexts();
  assert.ok(!texts.some(text => text.includes("+4") || text.includes("×2")), JSON.stringify(texts));
  assert.ok(texts[0].includes("已完成") && texts[0].includes("待确认 (5)") && texts[0].includes("codex"), texts[0]);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.cli-filter-pill')].map(n => n.textContent)"),
    ["进行中 (0)", "全部 (39)", "已完成 (39)", "失败 (0)", "已中止 (0)", "其他 (0)"]);
  assert.equal(await evaluate("document.querySelector('.cli-run-item .cli-status-badge').textContent"), "已完成");
  // Detail badges keep one chip per task.
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.cli-run-output-head .cli-task-badge')].map(n => n.textContent)"),
    ["T01 · 已完成", "T02 · 已排队", "T03 · 待确认", "T04 · 待审核", "T05 · 已完成"]);
  await screenshot("badge-mixed");

  // --- Layout geometry ---
  const geo = await evaluate(`(() => {
    const dialog = document.querySelector("#dialog");
    const d = dialog.getBoundingClientRect();
    const left = document.querySelector(".cli-runs-left").getBoundingClientRect();
    const right = document.querySelector(".cli-run-output").getBoundingClientRect();
    const split = document.querySelector(".cli-runs-split").getBoundingClientRect();
    const p = selector => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 12))};
    };
    return {
      dialog: {left: d.left, top: d.top, right: d.right, bottom: d.bottom},
      left: {x: Math.round(left.left + left.width / 2), y: Math.round(left.top + left.height / 2)},
      right: {x: Math.round(right.left + right.width / 2), y: Math.round(right.top + right.height / 2)},
      header: p(".dialog-head"),
      toolbar: p(".cli-runs-toolbar"),
      outputHead: {x: Math.round(right.left + 12), y: Math.round(document.querySelector(".cli-run-output-head").getBoundingClientRect().top + 6)},
      gap: {x: Math.round(left.right + (right.left - left.right) / 2), y: Math.round(split.top + split.height / 2)},
      footer: p("#dialog .form-actions"),
      backdrop: {x: 6, y: 6},
    };
  })()`);
  assert.ok(geo.dialog.left > geo.backdrop.x && geo.dialog.top > geo.backdrop.y, "backdrop point outside dialog");
  assert.ok(geo.gap.x > 0, "gap point exists");

  const state = () => evaluate("window.bounds()");
  const expectUnchanged = async (before, message) => {
    const after = await state();
    assert.deepEqual(after, before, message + " " + JSON.stringify({before, after}));
  };

  // --- Middle: each region scrolls independently ---
  await evaluate("document.querySelector('.cli-runs-left').scrollTop = 120; document.querySelector('.cli-run-output').scrollTop = 200");
  await sleep(100);
  let before = await state();
  assert.ok(before.leftMax > 200 && before.rightMax > 300, JSON.stringify(before));
  await wheel(geo.left, 120);
  let after = await state();
  assert.ok(after.left > before.left, "left list scrolls down");
  assert.equal(after.right, before.right, "right untouched while left scrolls");
  assert.equal(after.bg, before.bg, "background untouched while left scrolls");
  await wheel(geo.left, -60);
  before = after;
  after = await state();
  assert.ok(after.left < before.left, "left list scrolls up");
  assert.equal(after.right, before.right);
  assert.equal(after.bg, before.bg);
  await screenshot("scroll-left");

  before = await state();
  await wheel(geo.right, 150);
  after = await state();
  assert.ok(after.right > before.right, "right output scrolls down");
  assert.equal(after.left, before.left, "left untouched while right scrolls");
  assert.equal(after.bg, before.bg, "background untouched while right scrolls");
  await wheel(geo.right, -80);
  before = after;
  after = await state();
  assert.ok(after.right < before.right, "right output scrolls up");
  assert.equal(after.left, before.left);
  assert.equal(after.bg, before.bg);
  await screenshot("scroll-right");

  // --- Boundaries ---
  await evaluate("document.querySelector('.cli-runs-left').scrollTop = 0; document.querySelector('.cli-run-output').scrollTop = 0");
  await sleep(100);
  before = await state();
  await wheel(geo.left, -200);
  await expectUnchanged(before, "left at top, wheel up");
  await wheel(geo.right, -200);
  await expectUnchanged(before, "right at top, wheel up");

  await evaluate("document.querySelector('.cli-runs-left').scrollTop = 999999; document.querySelector('.cli-run-output').scrollTop = 999999");
  await sleep(100);
  before = await state();
  assert.equal(before.left, before.leftMax);
  assert.equal(before.right, before.rightMax);
  await wheel(geo.left, 250);
  await expectUnchanged(before, "left at bottom, wheel down");
  await wheel(geo.right, 250);
  await expectUnchanged(before, "right at bottom, wheel down");

  // --- Non-scrollable areas inside dialog and backdrop ---
  await evaluate("document.querySelector('.cli-runs-left').scrollTop = 100; document.querySelector('.cli-run-output').scrollTop = 200");
  await sleep(100);
  before = await state();
  for (const [name, point] of Object.entries({
    header: geo.header, toolbar: geo.toolbar, outputHead: geo.outputHead, gap: geo.gap,
    footer: geo.footer, backdrop: geo.backdrop,
  })) {
    for (const delta of [180, -180]) {
      await wheel(point, delta);
      await expectUnchanged(before, `${name} wheel ${delta}`);
    }
  }
  await screenshot("blank-areas");

  // --- Short list (agent claude) with long log ---
  await evaluate(`(() => {
    const select = document.querySelector(".cli-agent-filter");
    select.value = "claude";
    select.dispatchEvent(new Event("change", {bubbles: true}));
  })()`);
  await poll(() => evaluate("document.querySelectorAll('.cli-run-item').length === 2 && document.querySelector('.cli-run-output').textContent.endsWith('END_LONG')"), "short list");
  await evaluate("document.querySelector('.cli-run-output').scrollTop = 150");
  await sleep(100);
  before = await state();
  assert.ok(before.leftMax <= 1, "short list does not scroll " + JSON.stringify(before));
  assert.ok(before.rightMax > 200);
  for (const delta of [180, -180]) {
    await wheel(geo.left, delta);
    await expectUnchanged(before, `short list wheel ${delta}`);
  }
  await wheel(geo.right, 100);
  after = await state();
  assert.ok(after.right > before.right, "long log still scrolls in short-list view");
  assert.equal(after.left, before.left);
  assert.equal(after.bg, before.bg);
  await screenshot("short-list");

  // --- Short log with long list ---
  await evaluate(`(() => {
    const select = document.querySelector(".cli-agent-filter");
    select.value = "";
    select.dispatchEvent(new Event("change", {bubbles: true}));
    const row = [...document.querySelectorAll(".cli-run-item")]
      .find(item => item.querySelector(".cli-run-tasks").textContent === "RUN_short1");
    row.click();
  })()`);
  await poll(() => evaluate("document.querySelector('.cli-run-output').textContent.endsWith('END_SHORT')"), "short log");
  await evaluate("document.querySelector('.cli-runs-left').scrollTop = 120; document.querySelector('.cli-run-output').scrollTop = 0");
  await sleep(100);
  before = await state();
  assert.ok(before.rightMax <= 1, "short log does not scroll " + JSON.stringify(before));
  assert.ok(before.leftMax > 200);
  for (const delta of [180, -180]) {
    await wheel(geo.right, delta);
    await expectUnchanged(before, `short log wheel ${delta}`);
  }
  await wheel(geo.left, 100);
  after = await state();
  assert.ok(after.left > before.left, "long list still scrolls with short log");
  assert.equal(after.right, before.right);
  assert.equal(after.bg, before.bg);
  await screenshot("short-log");

  // --- Close with button: background keeps position and scrolls again ---
  await evaluate("document.querySelector('.cli-runs-left').scrollTop = 0; document.querySelector('.cli-run-output').scrollTop = 999999");
  await sleep(100);
  const savedBg = await background();
  assert.equal(savedBg, 800);
  await evaluate("[...document.querySelectorAll('#dialog .form-actions button')].find(b => b.textContent === '关闭').click()");
  await poll(() => evaluate("!document.querySelector('#dialog').open && cliRunsWheelCleanup === null"), "close button");
  assert.equal(await background(), 800, "background keeps position after close button");
  await wheel(bgPoint, 220);
  const afterCloseDown = await background();
  assert.ok(afterCloseDown > 800, "background scrolls down after closing");
  await wheel(bgPoint, -120);
  const afterCloseUp = await background();
  assert.ok(afterCloseUp < afterCloseDown, "background scrolls up after closing");

  // --- Reopen: isolation still works, then close with Esc ---
  await evaluate("window.scrollTo(0, 800)");
  await sleep(100);
  await evaluate("openCLIRuns(null, 'long1')");
  await poll(() => evaluate("document.querySelector('.cli-run-output')?.textContent.endsWith('END_LONG')"), "reopen log");
  await evaluate("document.querySelector('.cli-runs-left').scrollTop = 120; document.querySelector('.cli-run-output').scrollTop = 150");
  await sleep(100);
  before = await state();
  await wheel(geo.backdrop, 200);
  await expectUnchanged(before, "reopen backdrop wheel");
  await wheel(geo.left, 100);
  after = await state();
  assert.ok(after.left > before.left, "reopen left scrolls");
  assert.equal(after.right, before.right);
  assert.equal(after.bg, before.bg);
  await pressEscape();
  await poll(() => evaluate("!document.querySelector('#dialog').open && cliRunsWheelCleanup === null"), "escape close");
  assert.equal(await background(), 800, "background keeps position after Esc");
  await wheel(bgPoint, 200);
  assert.ok(await background() > 800, "background scrolls after Esc close");

  // --- Other shared dialogs keep their original wheel behavior ---
  await evaluate("window.scrollTo(0, 800)");
  await sleep(100);
  await evaluate(`dialog("其它弹窗", el("div", {class: "other-dialog-body"}, "短内容"))`);
  await sleep(150);
  const dialogRect = await evaluate(`(() => {
    const r = document.querySelector("#dialog").getBoundingClientRect();
    return {left: r.left, top: r.top, right: r.right, bottom: r.bottom};
  })()`);
  const sharedPoint = {x: Math.round((dialogRect.left + dialogRect.right) / 2), y: Math.round(dialogRect.top + 20)};
  await wheel(sharedPoint, 200);
  const sharedBg = await background();
  // Before T261228-22 a modal dialog without its own scrollable area chained the wheel to the page.
  assert.ok(sharedBg > 800, "shared dialog keeps original background chaining");
  await evaluate("document.querySelector('#dialog').close()");

  // --- Replacing CLI content with another dialog clears the wheel guard ---
  await evaluate("window.scrollTo(0, 800)");
  await sleep(100);
  await evaluate("openCLIRuns(null, 'long1')");
  await poll(() => evaluate("document.querySelector('.cli-run-output')?.textContent.endsWith('END_LONG')"), "third open");
  await evaluate(`dialog("其它弹窗", el("div", {class: "other-dialog-body"}, "短内容"))`);
  await sleep(150);
  const replacedStart = await background();
  await wheel(sharedPoint, 200);
  const replacedDown = await background();
  assert.ok(replacedDown > replacedStart, "guard does not leak onto a replaced dialog");
  await wheel(sharedPoint, -100);
  assert.ok(await background() < replacedDown, "shared dialog scrolls back up after replacement");
  await evaluate("document.querySelector('#dialog').close()");

  // No page errors during the flow.
  assert.deepEqual(pageErrors, []);
  ws.close();
  console.log("CLI runs scroll browser checks passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  server.kill();
  edge.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
});
