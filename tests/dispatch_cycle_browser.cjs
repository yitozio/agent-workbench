const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-cycle-browser-"));
const shots = process.env.SCHEDULE_SCREENSHOTS;
const port = Number(process.env.SCHEDULE_PORT || 18970);
const debugPort = Number(process.env.SCHEDULE_DEBUG_PORT || 18971);
const python = process.env.SCHEDULE_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.SCHEDULE_CHROMIUM ||
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const home = path.join(scratch, "home");
fs.mkdirSync(home);
const projects = path.join(scratch, "projects");
fs.mkdirSync(path.join(projects, "Fixture"), {recursive: true});
const quotaFile = path.join(scratch, "quota.json");
const pad = value => String(value).padStart(2, "0");
const localInput = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
const formatFull = date => `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
fs.writeFileSync(quotaFile, JSON.stringify({
  windows: [
    {label: "1w", remaining: 100, unit: "%", window_minutes: 10080, reset: null},
    {label: "5h", remaining: 100, unit: "%", window_minutes: 300, reset: null},
  ],
}));
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
  project_sources: [{path: projects, label: "fixture"}],
  agent_cli: {
    planning: {agent: "codex", model: "gpt-5.4", effort: "high"},
    execution: {agent: "codex", model: "gpt-5.4", effort: "low"},
    quota_refresh_mode: "after_run",
    agents: [{id: "codex", name: "Codex", quota_cycle_mode: "first_use"}],
  },
}));
const fixture = [
  "import json, sys, uvicorn",
  "from pathlib import Path",
  "from datetime import datetime, timedelta, timezone",
  "from workbench import agent_cli, agent_usage",
  "def probe(agent, cwd, timeout=None):",
  "    return {'id': agent.id, 'found': True, 'authentication': 'signed_in', 'noninteractive': True,",
  "            'model': True, 'efforts': ['low', 'medium', 'high'], 'permissions': ['turbo'], 'state': 'available', 'reason': 'fixture'}",
  "agent_cli.probe = probe",
  "def quota_status(agent, cwd, *, refresh=False):",
  "    if not refresh:",
  "        return {'source': 'fixture', 'status': 'pending', 'reason': '', 'updated': None, 'windows': []}",
  "    state = json.loads(Path(sys.argv[2]).read_text(encoding='utf-8'))",
  "    now = datetime.now(timezone.utc).replace(microsecond=0)",
  "    return {'source': 'fixture', 'status': 'ready', 'reason': '', 'updated': now.isoformat(), 'windows': state['windows']}",
  "agent_usage.quota_status = quota_status",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=" + port + ", access_log=False)",
].join("\n");
const server = spawn(python, ["-c", fixture, home, quotaFile], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=" + debugPort,
  "--user-data-dir=" + path.join(scratch, "profile"), "about:blank",
], {windowsHide: true, stdio: "ignore"});
const base = "http://127.0.0.1:" + port;
async function poll(check) {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // Server and browser may still be starting.
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("Timed out waiting for browser fixture");
}

(async () => {
  await poll(async () => (await fetch(base + "/")).ok);
  const tab = await poll(async () => (await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json()).find(item => item.type === "page"));
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const onmessage = event => {
      const data = JSON.parse(event.data);
      if (data.id !== current) return;
      ws.removeEventListener("message", onmessage);
      data.error ? reject(data.error) : resolve(data.result);
    };
    ws.addEventListener("message", onmessage);
    ws.send(JSON.stringify({id: current, method, params}));
  });
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  };
  const shot = async name => {
    if (!shots) return;
    fs.mkdirSync(shots, {recursive: true});
    const result = await send("Page.captureScreenshot", {format: "png"});
    fs.writeFileSync(path.join(shots, name + ".png"), Buffer.from(result.data, "base64"));
  };
  const assert = require("node:assert/strict");
  const request = async (route, {method = "GET", body} = {}) => {
    const response = await fetch(base + "/api" + route, {
      method,
      headers: body !== undefined ? {"Content-Type": "application/json"} : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(method + " " + route + " → " + response.status + " " + text);
    return text ? JSON.parse(text) : {};
  };
  const refreshQuota = async predicate => {
    for (let attempt = 0; attempt < 60; attempt++) {
      await request("/agent-stats/refresh-quota?agent_id=codex", {method: "POST"}).catch(() => {});
      const stats = await request("/agent-stats");
      const quota = stats.agents.find(agent => agent.id === "codex")?.quota;
      if (quota?.status === "ready" && predicate(quota)) return quota;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error("Quota fixture did not refresh");
  };

  await send("Emulation.setDeviceMetricsOverride", {width: 1500, height: 1050, deviceScaleFactor: 1, mobile: false});
  await send("Page.navigate", {url: base + "/"});
  await poll(() => evaluate("typeof switchView === 'function' && typeof loadWorkbench === 'function' && typeof state !== 'undefined' && !!state && typeof scheduleDispatch === 'function'"));
  await evaluate("switchView('agent-config')");
  await poll(() => evaluate("!!document.querySelector('#config-cli-panel form')"));
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#config-subtabs button')].map(b => b.textContent.trim())"), ["CLI", "配色", "Outlook 同步", "交互"]);
  await shot("cli-off");
  await evaluate("document.querySelector('.agent-cli-resume-switch').click()");
  assert.ok(await evaluate("document.querySelector('.agent-cli-policy-summary').textContent.includes('14:05')"));
  for (const value of ["", "0", "1.5", "10081", "1", "10080"]) {
    const valid = await evaluate(`(() => { const input = document.querySelector('.agent-cli-resume-delay input'); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input')); return input.checkValidity(); })()`);
    assert.equal(valid, ["1", "10080"].includes(value), value);
  }
  await shot("cli-on");
  await evaluate("document.querySelector('[data-config-tab=colors]').click()");
  await poll(() => evaluate("!!document.querySelector('#config-colors-panel .status-color-preview')"));
  const original = await evaluate("document.querySelector('#config-colors-panel input[type=color]').value");
  await evaluate("document.querySelector('#config-colors-panel input[type=color]').value = '#123456'; document.querySelector('#config-colors-panel input[type=color]').dispatchEvent(new Event('input'))");
  await shot("colors");
  await evaluate("document.querySelector('#config-colors-panel .status-color-grid .status-color-reset').click()");
  await poll(() => evaluate(`document.querySelector('#config-colors-panel input[type=color]')?.value === ${JSON.stringify(original)}`));
  await evaluate("document.querySelectorAll('#config-colors-panel .status-preset-card')[1]?.click()");
  await evaluate(`(() => {
    const groups = document.querySelectorAll('#config-colors-panel .status-color-grid');
    for (const [group, color] of [[groups[0], '#123456'], [groups[1], '#654321']]) {
      const input = group.querySelector('input[type=color]');
      input.value = color; input.dispatchEvent(new Event('input'));
    }
  })()`);
  await evaluate("document.getElementById('config-save').click()");
  await poll(() => evaluate("configSavedText === '已保存' && !configSaving"));
  await poll(() => evaluate("document.querySelectorAll('#config-colors-panel .status-color-grid')[1]?.querySelector('input').value === '#654321'"));
  await poll(async () => {
    const data = await request("/settings/status-colors");
    return Object.values(data.project_colors).includes("#123456") && Object.values(data.effective_task_statuses).includes("#654321");
  });
  await shot("colors-saved");
  await evaluate("document.querySelector('[data-config-tab=cli]').click()");
  assert.equal(await evaluate("document.querySelector('.agent-cli-resume-delay input').value"), "10080");

  await send("Emulation.setDeviceMetricsOverride", {width: 655, height: 815, deviceScaleFactor: 1, mobile: false});
  await shot("cli-narrow");
  await send("Emulation.setDeviceMetricsOverride", {width: 1500, height: 1050, deviceScaleFactor: 1, mobile: false});
  await evaluate("document.querySelector('.agent-cli-resume-switch').click(); document.getElementById('config-save').click()");
  await poll(() => evaluate("document.getElementById('confirm-dialog').open"));
  await evaluate("document.getElementById('confirm-accept').click()");
  await poll(() => evaluate("configSavedText === '已保存' && !configSaving"));
  await send("Page.reload");
  await poll(() => evaluate("typeof switchView === 'function' && typeof state !== 'undefined' && !!state"));
  await evaluate("switchView('agent-config')");
  await poll(() => evaluate("!!document.querySelector('#config-cli-panel form')"));
  await evaluate("document.querySelector('[data-config-tab=colors]').click()");
  await poll(() => evaluate("document.querySelectorAll('#config-colors-panel .status-color-grid')[1]?.querySelector('input').value === '#654321'"));
  await evaluate("openTaskStatusColors(new MouseEvent('click'))");
  await poll(() => evaluate("document.querySelectorAll('#dialog .status-color-grid')[0]?.querySelector('input').value === '#123456'"));
  await evaluate("requestDialogClose(document.getElementById('dialog'))");
  await evaluate("switchView('board')");
  await poll(() => evaluate("typeof wb !== 'undefined' && Array.isArray(wb.board)"));

  const project = (await request("/projects")).projects.find(item => item.name === "Fixture");
  const projectId = project.id;
  await request("/projects", {method: "POST", body: {ids: [projectId], status: "active"}});
  const createTask = (title, status) => request(`/projects/${projectId}/tasks`, {method: "POST", body: {title, status}});
  const cycleTask = await createTask("规划：按重置时间倒推首次规划", "todo");
  const execTask = await createTask("执行：倒推首次执行", "draft");
  await request("/tasks/action", {method: "POST", body: {project_id: projectId, task_id: execTask.id, action: "approve"}});
  const activeTask = await createTask("规划：活跃周期说明", "todo");
  const otherTask = await createTask("规划：偏离核对示例", "todo");
  const draftTask = await createTask("草稿：无法倒推示例", "draft");
  await request("/settings/agent-cli/codex/enable", {method: "POST"});
  await refreshQuota(quota => (quota.windows || []).some(window => window.window_minutes === 300 && window.reset === null && window.remaining === 100));
  await evaluate("loadWorkbench()");
  await poll(() => evaluate(`wb.board.flatMap(card => card.tasks || []).some(task => task.id === ${JSON.stringify(cycleTask.id)})`));

  const openSchedule = async (taskId, stage = "planning") => {
    await evaluate(`(async () => {
      const task = wb.board.flatMap(card => card.tasks || []).find(item => item.id === ${JSON.stringify(taskId)});
      await scheduleDispatch(${JSON.stringify(stage)}, 'codex', [{kind: 'task', item: task}]);
    })()`);
    await poll(() => evaluate("!!document.querySelector('.schedule-sheet')"));
  };
  const clickCycleMode = async () => {
    await evaluate("Array.from(document.querySelectorAll('.schedule-mode button')).find(node => node.textContent === '倒推首次规划').click()");
    await poll(() => evaluate("!!document.querySelector('.schedule-sheet [data-cycle-estimate]')"));
  };
  const setCycleTarget = async value => {
    await evaluate(`(() => { const input = document.querySelector('.schedule-sheet input[type=datetime-local]'); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', {bubbles: true})); })()`);
  };

  const targetDay = new Date();
  targetDay.setDate(targetDay.getDate() + 1);
  targetDay.setHours(9, 0, 0, 0);
  const targetLater = new Date(targetDay.getTime());
  targetLater.setDate(targetLater.getDate() + 1);
  targetLater.setHours(2, 0, 0, 0);
  const expected9 = formatFull(new Date(targetDay.getTime() - 300 * 60000));
  const expected2 = formatFull(new Date(targetLater.getTime() - 300 * 60000));
  assert.ok(expected9.endsWith("04:00"), expected9);
  assert.ok(expected2.endsWith("21:00"), expected2);

  await send("Emulation.setDeviceMetricsOverride", {width: 655, height: 815, deviceScaleFactor: 1, mobile: false});
  await openSchedule(execTask.id, "execution");
  await evaluate("Array.from(document.querySelectorAll('.schedule-mode button')).find(node => node.textContent === '倒推首次执行').click()");
  await setCycleTarget(localInput(targetDay));
  await poll(() => evaluate("document.querySelector('.schedule-mode-panel')?.textContent.includes('到点调用会消耗')"));
  await shot("cycle-execution-dialog");
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '取消').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  // 1. Cycle mode shows period source, timezone, estimated start and quota hint; target/period changes recalculate.
  await openSchedule(cycleTask.id);
  await clickCycleMode();
  await setCycleTarget(localInput(targetDay));
  await poll(() => evaluate(`document.querySelector('.schedule-cycle-estimate')?.textContent.includes(${JSON.stringify(expected9)})`));
  await poll(() => evaluate(`document.querySelector('.schedule-summary-grid')?.textContent.includes(${JSON.stringify(expected9)}) && !document.querySelector('.schedule-summary-grid')?.textContent.includes('周期来源') && !document.querySelector('.schedule-summary-grid')?.textContent.includes('时区')`));
  await poll(() => evaluate(`document.querySelector('.schedule-task-list')?.textContent.includes(${JSON.stringify(cycleTask.id)})`));
  const dialogValidText = await evaluate("document.querySelector('.schedule-sheet').textContent");
  assert.ok(dialogValidText.includes("到点调用会消耗"), dialogValidText);
  assert.ok(dialogValidText.includes(cycleTask.id), "qualified task missing");
  await shot("cycle-dialog");
  // Minute adjustment crosses month boundaries and retains focus.
  const monthEnd = new Date(targetDay.getFullYear(), targetDay.getMonth() + 1, 0, 23, 59);
  const nextMonth = new Date(monthEnd.getTime() + 60000);
  await setCycleTarget(localInput(monthEnd));
  await evaluate("document.querySelector('.schedule-date-adjust input').focus()");
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowUp', bubbles:true}))");
  assert.equal(await evaluate("document.activeElement.value"), localInput(nextMonth));
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true}))");
  assert.equal(await evaluate("document.activeElement.value"), localInput(monthEnd));
  await setCycleTarget(localInput(targetDay));

  const initialValue = await evaluate("document.querySelector('[aria-label=\"目标重置日期时间\"]').value");
  await evaluate("document.querySelector('[aria-label=\"增加时间\"]').click()");
  await evaluate("document.querySelector('[aria-label=\"减少时间\"]').click()");
  assert.equal(await evaluate("document.querySelector('[aria-label=\"目标重置日期时间\"]').value"), initialValue);

  await setCycleTarget(localInput(targetLater));
  await poll(() => evaluate(`document.querySelector('.schedule-cycle-estimate')?.textContent.includes(${JSON.stringify(expected2)})`));
  const summaryAfterChange = await evaluate("document.querySelector('.schedule-summary-grid')?.textContent");
  assert.ok(summaryAfterChange.includes(expected2), summaryAfterChange);

  const pastTarget = new Date(Date.now() + 30 * 60000);
  await setCycleTarget(localInput(pastTarget));
  await poll(() => evaluate("document.querySelector('.schedule-preview-host .schedule-error')?.textContent.includes('倒推启动时间已过')"));
  assert.equal(await evaluate("!!document.querySelector('.schedule-sheet')"), true);
  assert.equal((await request("/agent-schedules")).schedules.length, 0, "past time must not create a schedule");
  await shot("cycle-past-error");

  // 2. Valid target confirms and persists without changing task Markdown status.
  await setCycleTarget(localInput(targetDay));
  await poll(() => evaluate(`document.querySelector('.schedule-summary-grid')?.textContent.includes(${JSON.stringify(expected9)}) && !document.body.textContent.includes('正在核对任务与额度') && !document.querySelector('.schedule-preview-host .schedule-error')`));
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '确认定时').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  await poll(async () => (await request("/agent-schedules")).schedules.length === 1);
  const saved = (await request("/agent-schedules")).schedules[0];
  assert.equal(saved.source, "cycle");
  assert.equal(saved.cycle.mechanism, "first_use");
  assert.equal(saved.cycle.minutes, 300);
  assert.equal(Date.parse(saved.cycle.target), targetDay.getTime());
  assert.equal(Date.parse(saved.due), targetDay.getTime() - 300 * 60000);
  assert.deepEqual(saved.dispatch.tasks, [cycleTask.id]);
  const tasksAfterSchedule = (await request("/tasks")).tasks;
  assert.equal(tasksAfterSchedule.find(task => task.id === cycleTask.id).status, "todo");

  assert.equal(await evaluate("getLastDispatchMode('planning')"), "schedule:codex");
  const appendCycleTask = await createTask("规划：追加倒推预约", "todo");
  await evaluate("loadWorkbench()");
  await openSchedule(appendCycleTask.id);
  assert.equal(await evaluate("document.querySelector('.schedule-sheet input[aria-label=\"目标重置日期时间\"]').value"), localInput(targetDay));
  await evaluate("document.querySelector('dialog').close()");
  const cycleEntries = `[{kind:'task',item:wb.board.flatMap(card=>card.tasks||[]).find(task=>task.id===${JSON.stringify(appendCycleTask.id)})}]`;
  await evaluate(`scheduleDispatch('planning','codex',${cycleEntries},{destination:${JSON.stringify(saved.id)}})`);
  await poll(() => evaluate("!!document.querySelector('.schedule-task-list') && !document.body.textContent.includes('正在核对任务与额度')"));
  assert.ok((await evaluate("document.querySelector('.schedule-mode-panel').textContent")).includes("目标重置"));
  await shot("append-cycle-package");
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '确认定时').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]') || !!document.querySelector('.schedule-preview-host .schedule-error')"));
  assert.ok(await evaluate("!document.querySelector('dialog[open]')"), await evaluate("document.querySelector('.schedule-preview-host .schedule-error')?.textContent"));
  const appendedCycle = (await request("/agent-schedules")).schedules;
  assert.equal(appendedCycle.length, 1);
  assert.deepEqual(appendedCycle[0].cycle, saved.cycle);
  assert.equal(appendedCycle[0].due, saved.due);
  assert.deepEqual(appendedCycle[0].dispatch.tasks, [cycleTask.id, appendCycleTask.id]);

  await evaluate("showDispatchSchedules()");
  await poll(() => evaluate("!!document.querySelector('.schedule-card')"));
  await evaluate("Array.from(document.querySelectorAll('.schedule-card button')).find(node => node.textContent.includes('改期') || node.textContent.includes('修改目标')).click()");
  await poll(() => evaluate("!!document.querySelector('.schedule-sheet input[aria-label=\"新的目标重置时间\"]')"));
  await shot("cycle-reschedule");
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '取消').click()");
  await poll(() => evaluate("!!document.querySelector('.schedule-card')"));
  await evaluate("document.querySelector('dialog').close()");

  // 3. Active cycle displays actual reset and deviation; ordinary modes remain available.
  const activeReset = new Date(targetDay);
  activeReset.setDate(activeReset.getDate() - 1);
  activeReset.setHours(20, 48, 0, 0);
  fs.writeFileSync(quotaFile, JSON.stringify({windows: [
    {label: "5h", remaining: 2, unit: "%", window_minutes: 300, reset: activeReset.toISOString()},
    {label: "1w", remaining: 80, unit: "%", window_minutes: 10080, reset: new Date(targetDay.getTime() + 7 * 86400000).toISOString()},
  ]}));
  await refreshQuota(quota => (quota.windows || []).some(window => window.window_minutes === 300 && window.reset === activeReset.toISOString()));
  await openSchedule(activeTask.id);
  await clickCycleMode();
  await setCycleTarget(localInput(targetDay));
  await poll(() => evaluate("document.querySelector('.schedule-mode-panel .schedule-error')?.textContent.includes('冲突')"));
  const activeText = await evaluate("document.querySelector('.schedule-sheet').textContent");
  assert.ok(activeText.includes("冲突"), activeText);
  assert.ok(activeText.includes(expected9), activeText);
  assert.ok(activeText.includes("固定日期时间") && activeText.includes("下次重置后"), "ordinary entries must remain");
  assert.equal(await evaluate("document.querySelectorAll('.schedule-timeline-row').length"), 3);
  assert.equal(await evaluate("document.querySelectorAll('.schedule-timeline-date').length"), 3);
  assert.ok(await evaluate("[...document.querySelectorAll('.schedule-timeline-band')].every(b => parseFloat(b.style.left) > 0 && parseFloat(b.style.left) + parseFloat(b.style.width) < 100)"));
  await send("Emulation.setDeviceMetricsOverride", {width: 1500, height: 1050, deviceScaleFactor: 1, mobile: false});
  assert.ok(await evaluate(`(() => {
    const start = new Date(Date.now() + 365 * 86400000);
    const span = 7 * 86400000;
    const due = new Date(start.getTime() + span * 5);
    const target = new Date(due.getTime() + span);
    const forecast = [0, 2].map(offset => ({
      source: 'reservation', start: new Date(start.getTime() + offset * span).toISOString(),
      end: new Date(start.getTime() + (offset + 1) * span).toISOString(), reservations: ['fixture']
    }));
    const node = renderCycleTimeline(null, target, due, 10080, 'ready', {windows: forecast});
    const bands = [...node.querySelectorAll('.schedule-timeline-band')];
    return bands.length === 3 && bands.every(b => Math.abs(parseFloat(b.style.width) - parseFloat(bands[0].style.width)) < .001)
      && bands.every(b => parseFloat(b.style.left) > 0 && parseFloat(b.style.left) + parseFloat(b.style.width) < 100)
      && node.querySelectorAll('.schedule-timeline-date').length === 3;
  })()`));
  await shot("cycle-review-default");
  assert.ok(await evaluate(`(() => {
    const reset = new Date(Date.now() + 3600000);
    const target = new Date(reset.getTime() + 300 * 60000);
    const node = renderCycleTimeline({reset:reset.toISOString()}, target, reset, 300, 'ready', null);
    const bands = [...node.querySelectorAll('.schedule-timeline-band')];
    const left = parseFloat(bands[0].style.left), width = parseFloat(bands[0].style.width);
    return Math.abs(width - parseFloat(bands[1].style.width)) < 0.001 &&
      Math.abs(left + width - parseFloat(bands[1].style.left)) < 0.001 &&
      node.querySelectorAll('.schedule-timeline-date').length === 2;
  })()`));

  const targetKey = "document.querySelector('.schedule-timeline-key.target')";
  const detail = "document.querySelector('.schedule-timeline-detail').textContent";
  const rect = await evaluate("document.querySelector('.schedule-timeline-marker.target').getBoundingClientRect().toJSON()");
  await send("Input.dispatchMouseEvent", {type: "mouseMoved", x: rect.x + rect.width / 2, y: rect.y + rect.height / 2});
  await poll(() => evaluate(detail + ".includes('延后 12 小时 12 分钟')"));
  await shot("cycle-review-hover");
  await send("Emulation.setDeviceMetricsOverride", {width: 390, height: 850, deviceScaleFactor: 1, mobile: false});
  await evaluate(targetKey + ".scrollIntoView({block:'center'})");
  await evaluate("document.querySelector('.schedule-timeline-label').focus()");
  assert.ok((await evaluate(detail)).includes("起点为推算值"));
  const touch = await evaluate(targetKey + ".getBoundingClientRect().toJSON()");
  await send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x: touch.x + touch.width / 2, y: touch.y + touch.height / 2}]});
  await send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
  assert.ok((await evaluate(detail)).includes("12 小时 12 分钟"));
  assert.ok(await evaluate("(()=>{const t=document.querySelector('.schedule-timeline');return t.scrollWidth <= t.clientWidth && document.querySelector('.schedule-body').scrollWidth <= document.querySelector('.schedule-body').clientWidth})()"), JSON.stringify(await evaluate("[...document.querySelectorAll('.schedule-body, .schedule-body *')].filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>[e.className,e.tagName,e.scrollWidth,e.clientWidth]).slice(0,20)")));
  await shot("cycle-review-touch");
  for (const offset of [-30, 0, 30, 60 * 24 * 7]) {
    await setCycleTarget(localInput(new Date(activeReset.getTime() + offset * 60000)));
    await evaluate(targetKey + ".focus()");
    const timeline = await evaluate(detail);
    assert.ok(timeline.includes(offset === 0 ? "重合" : offset < 0 ? "提前" : "延后"), timeline);
    if (offset > 1000) assert.ok(await evaluate("parseFloat(document.querySelector('.schedule-timeline-marker.target').style.left) < 100"), timeline);
  }
  await shot("cycle-distant-target");
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '取消').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));

  // 4. Fixed window and unknown mechanisms explain refusal while keeping ordinary scheduling entries.
  const putSettings = async cycleMode => {
    const current = await request("/settings/agent-cli");
    const agents = current.agents.map(agent => ({
      id: agent.id, name: agent.name, executable: agent.executable, active: agent.active,
      quota_auto_refresh: agent.quota_auto_refresh, quota_cycle_mode: agent.id === "codex" ? cycleMode : agent.quota_cycle_mode,
      quota_auto_resume: agent.quota_auto_resume, quota_resume_delay: agent.quota_resume_delay,
    }));
    await request("/settings/agent-cli", {method: "PUT", body: {
      agents,
      planning: current.planning,
      execution: current.execution,
      planning_alternatives: current.planning_alternatives,
      execution_alternatives: current.execution_alternatives,
      auto_fallback_on_quota: current.auto_fallback_on_quota,
      quota_refresh_mode: current.quota_refresh_mode,
      quota_refresh_interval_minutes: current.quota_refresh_interval_minutes,
    }});
  };
  for (const [mode, phrase] of [["fixed", "固定周期"], ["unknown", "尚未明确（当前为未知）"]]) {
    await putSettings(mode);
    await evaluate("loadWorkbench()");
    await openSchedule(activeTask.id);
    await clickCycleMode();
    await poll(() => evaluate(`document.querySelector('.schedule-preview-host .schedule-error')?.textContent.includes(${JSON.stringify(phrase)})`));
    const modeText = await evaluate("document.querySelector('.schedule-sheet').textContent");
    assert.ok(modeText.includes(phrase), modeText);
    assert.ok(modeText.includes("固定日期时间") && modeText.includes("下次重置后"));
    if (mode === "fixed") await shot("cycle-fixed-mode");
    await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '取消').click()");
    await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  }
  await putSettings("first_use");
  fs.writeFileSync(quotaFile, JSON.stringify({windows: [
    {label: "5h", remaining: 100, unit: "%", window_minutes: 300, reset: null},
    {label: "1w", remaining: 100, unit: "%", window_minutes: 10080, reset: null},
  ]}));
  await refreshQuota(quota => (quota.windows || []).some(window => window.window_minutes === 300 && window.reset === null));
  await evaluate("loadWorkbench()");

  // 5. Schedule manager shows cycle metadata and matched / deviated / unverified verification results.
  const scheduleFile = path.join(home, "data", "cli-schedules.json");
  const stored = JSON.parse(fs.readFileSync(scheduleFile, "utf8"));
  const finishedAt = new Date().toISOString();
  stored[0].status = "finished";
  stored[0].actual = finishedAt;
  stored[0].results = [{id: cycleTask.id, run_id: "fixture-run-1"}];
  stored[0].cycle_result = {status: "matched", actual_reset: stored[0].cycle.target, deviation_seconds: 0,
    reason: "实际重置点与目标吻合", verified_at: finishedAt};
  stored[0].quota_after = {status: "ready", reason: "", updated: finishedAt, windows: [
    {label: "5h", remaining: 90, unit: "%", window_minutes: 300, reset: stored[0].cycle.target},
  ]};
  const deviatedTarget = new Date(targetDay.getTime() + 3 * 3600000);
  const deviatedReset = new Date(deviatedTarget.getTime() + 5 * 60000);
  stored.push({
    id: "fixture-deviated",
    dispatch: {project_id: projectId, stage: "planning", agent: "codex", tasks: [otherTask.id], accept_directory: true},
    due: new Date(deviatedTarget.getTime() - 300 * 60000).toISOString(),
    snapshots: {},
    source: "cycle",
    previous_run: null,
    status: "finished",
    actual: finishedAt,
    results: [{id: otherTask.id, run_id: "fixture-run-2"}],
    cycle: {target: deviatedTarget.toISOString(), minutes: 300, label: "5h", mechanism: "first_use",
      source: "Agent 配置「已确认首次调用启动额度周期」"},
    cycle_result: {status: "deviated", actual_reset: deviatedReset.toISOString(), deviation_seconds: 300,
      reason: "实际重置点与目标偏离", verified_at: finishedAt},
    quota_after: {status: "ready", reason: "", updated: finishedAt, windows: [
      {label: "5h", remaining: 88, unit: "%", window_minutes: 300, reset: deviatedReset.toISOString()},
    ]},
  });
  stored.push({
    id: "fixture-unverified",
    dispatch: {project_id: projectId, stage: "planning", agent: "codex", tasks: [draftTask.id], accept_directory: true},
    due: new Date(targetDay.getTime() - 300 * 60000).toISOString(),
    snapshots: {},
    source: "cycle",
    previous_run: null,
    status: "finished",
    actual: finishedAt,
    results: [{id: draftTask.id, run_id: "fixture-run-3"}],
    cycle: {target: targetDay.toISOString(), minutes: 300, label: "5h", mechanism: "first_use",
      source: "Agent 配置「已确认首次调用启动额度周期」"},
    cycle_result: {status: "unverified", reason: "调用后额度快照未给出新的周期重置点", verified_at: finishedAt},
    quota_after: {status: "failed", reason: "额度查询失败", updated: finishedAt, windows: []},
  });
  fs.writeFileSync(scheduleFile, JSON.stringify(stored, null, 2), "utf8");
  await evaluate("showDispatchSchedules()");
  await poll(() => evaluate("!!document.querySelector('.schedule-manager-sheet') && document.querySelectorAll('.schedule-card').length === 3"));
  const managerText = await evaluate("document.querySelector('.schedule-manager-sheet').textContent");
  assert.ok(managerText.includes("倒推首次规划 · 5 小时"), managerText);
  assert.ok(managerText.includes("目标重置：") && managerText.includes("预计调用："), managerText);
  assert.ok(managerText.includes("周期来源：Agent 配置"), managerText);
  assert.ok(managerText.includes("实际吻合") && managerText.includes("实际重置"), managerText);
  assert.ok(managerText.includes("实际偏离") && managerText.includes("+5 分钟"), managerText);
  assert.ok(managerText.includes("无法核实") && managerText.includes("调用后额度快照未给出新的周期重置点"), managerText);
  await shot("cycle-manager");

  ws.close();
  console.log("Dispatch cycle browser checks passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  server.kill();
  edge.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
});
