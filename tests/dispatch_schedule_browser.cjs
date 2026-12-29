const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-schedule-browser-"));
const shots = process.env.SCHEDULE_SCREENSHOTS;
const python = process.env.SCHEDULE_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.SCHEDULE_CHROMIUM ||
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const home = path.join(scratch, "home");
fs.mkdirSync(home);
const projects = path.join(scratch, "projects");
fs.mkdirSync(path.join(projects, "Fixture"), {recursive: true});
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
  project_sources: [{path: projects, label: "fixture"}],
  agent_cli: {
    planning: {agent: "codex", model: "gpt-5.4", effort: "high"},
    execution: {agent: "codex", model: "gpt-5.4", effort: "low"},
    quota_refresh_mode: "after_run",
  },
}));
const fixture = [
  "import sys, uvicorn",
  "from pathlib import Path",
  "from datetime import datetime, timedelta, timezone",
  "from workbench import agent_cli, agent_usage",
  "def probe(agent, cwd, timeout=None):",
  "    return {'id': agent.id, 'found': True, 'authentication': 'signed_in', 'noninteractive': True,",
  "            'model': True, 'efforts': ['low', 'medium', 'high'], 'state': 'available', 'reason': 'fixture'}",
  "agent_cli.probe = probe",
  "def quota_status(agent, cwd, *, refresh=False):",
  "    if not refresh:",
  "        return {'source': 'fixture', 'status': 'pending', 'reason': '', 'updated': None, 'windows': []}",
  "    now = datetime.now(timezone.utc).replace(microsecond=0)",
  "    return {'source': 'fixture', 'status': 'ready', 'reason': '', 'updated': now.isoformat(),",
  "            'windows': [",
  "                {'label': '5h', 'remaining': 62, 'unit': '%', 'window_minutes': 300,",
  "                 'reset': (now + timedelta(hours=2)).isoformat()},",
  "                {'label': '1w', 'remaining': 85, 'unit': '%', 'window_minutes': 10080,",
  "                 'reset': (now + timedelta(days=7)).isoformat()}]}",
  "agent_usage.quota_status = quota_status",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18968, access_log=False)",
].join("\n");
const server = spawn(python, ["-c", fixture, home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18969",
  "--user-data-dir=" + path.join(scratch, "profile"), "about:blank",
], {windowsHide: true, stdio: "ignore"});
const base = "http://127.0.0.1:18968";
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
  const tab = await poll(async () => (await (await fetch("http://127.0.0.1:18969/json/list")).json()).find(item => item.type === "page"));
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
  await send("Emulation.setDeviceMetricsOverride", {width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false});
  await send("Page.navigate", {url: base + "/"});
  await poll(() => evaluate("typeof switchView === 'function' && typeof loadWorkbench === 'function' && typeof state !== 'undefined' && !!state"));
  await evaluate("switchView('board')");
  await poll(() => evaluate("typeof wb !== 'undefined' && Array.isArray(wb.board)"));

  const project = (await request("/projects")).projects.find(item => item.name === "Fixture");
  const projectId = project.id;
  await request("/projects", {method: "POST", body: {ids: [projectId], status: "active"}});
  const createTask = (title, status) => request(`/projects/${projectId}/tasks`, {method: "POST", body: {title, status}});
  const planTask = await createTask("规划：整理实验数据", "todo");
  const missedTask = await createTask("规划：复盘研究计划", "todo");
  const execTask = await createTask("执行：生成发布说明", "draft");
  const draftTask = await createTask("执行：补充附录", "draft");
  await request("/tasks/action", {method: "POST", body: {project_id: projectId, task_id: execTask.id, action: "approve"}});
  await request("/settings/agent-cli/codex/enable", {method: "POST"});
  for (let attempt = 0; attempt < 80; attempt++) {
    const stats = await request("/agent-stats");
    const quota = stats.agents.find(agent => agent.id === "codex")?.quota;
    if (quota?.status === "ready") break;
    await request("/agent-stats/refresh-quota?agent_id=codex", {method: "POST"}).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  await evaluate("(async () => { wb.boardProjectFilter = ['active']; boardGroupsPreference.grouping = 'none'; setBoardTaskSort('status'); await loadWorkbench(); renderBoard(); })()");
  await poll(() => evaluate("document.querySelectorAll('#board-view .task-row').length >= 4"));
  const rowExpr = title => `Array.from(document.querySelectorAll('#board-view .task-row')).find(row => row.boardItem?.item.title === ${JSON.stringify(title)})`;
  const openMenu = async title => {
    await evaluate(`(() => { const row = ${rowExpr(title)}; const rect = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: Math.min(620, rect.right), clientY: rect.bottom + 6})); })()`);
    await poll(() => evaluate("!!document.querySelector('.context-menu .primary-item')"));
  };

  // 1. Third-level agent dispatch menu: immediate dispatch + scheduled dispatch, no old flat schedule entry.
  await openMenu(planTask.title);
  await evaluate("document.querySelector('.context-menu .primary-item').dispatchEvent(new MouseEvent('click', {bubbles: true, detail: 0}))");
  await poll(() => evaluate("Array.from(document.querySelectorAll('.context-submenu')).some(menu => menu.textContent.includes('Codex') && menu.textContent.includes('管理定时任务…'))"));
  const secondLevelLabels = await evaluate("Array.from(document.querySelectorAll('.context-submenu .context-menu-label')).map(node => node.textContent)");
  assert.ok(secondLevelLabels.some(label => label.includes("Codex")), "agent item missing: " + JSON.stringify(secondLevelLabels));
  assert.ok(secondLevelLabels.includes("管理定时任务…"));
  assert.ok(!secondLevelLabels.includes("定时派发"), "old flat schedule entry still present");
  await evaluate(`(() => {
    const menu = Array.from(document.querySelectorAll('.context-submenu')).find(node => node.textContent.includes('Codex') && node.textContent.includes('管理定时任务…'));
    const agent = Array.from(menu.querySelectorAll('button')).find(node => node.textContent.includes('Codex'));
    agent.dispatchEvent(new PointerEvent('pointerenter', {bubbles: true, pointerType: 'mouse'}));
  })()`);
  await poll(() => evaluate("Array.from(document.querySelectorAll('.context-submenu')).some(menu => menu.textContent.includes('立即派发') && menu.textContent.includes('定时派发…'))"));
  await new Promise(resolve => setTimeout(resolve, 120));
  await shot("menu-third-level");

  // 2. Open schedule dialog from the third-level menu; verify inline errors and cancel does not write.
  await evaluate(`(() => {
    const submenu = Array.from(document.querySelectorAll('.context-submenu')).find(menu => menu.textContent.includes('定时派发…'));
    const entry = Array.from(submenu.querySelectorAll('button')).find(node => node.textContent.includes('定时派发…'));
    entry.click();
  })()`);
  await poll(() => evaluate("!!document.querySelector('.schedule-sheet')"));
  await poll(() => evaluate("!!document.querySelector('.schedule-summary-grid') && !document.body.textContent.includes('正在核对任务与额度') && !!document.querySelector('.schedule-task-list')"));
  await evaluate(`(() => { const input = document.querySelector('.schedule-sheet input[type=datetime-local]'); input.value = '2020-01-01T09:00'; input.dispatchEvent(new Event('input', {bubbles: true})); })()`);
  await poll(() => evaluate("document.querySelector('.schedule-error')?.textContent.includes('晚于当前时间')"));
  assert.equal(await evaluate("!!document.querySelector('.schedule-sheet')"), true);
  await shot("schedule-dialog-error");
  const futureValue = await evaluate(`(() => {
    const date = new Date(Date.now() + 35 * 60000);
    const pad = value => String(value).padStart(2, "0");
    const value = date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
    const input = document.querySelector('.schedule-sheet input[type=datetime-local]');
    input.value = value;
    input.dispatchEvent(new Event('input', {bubbles: true}));
    return value;
  })()`);
  await poll(() => evaluate("!document.querySelector('.schedule-error') && !!document.querySelector('.schedule-task-list')"));
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '取消').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  assert.equal((await request("/agent-schedules")).schedules.length, 0, "cancel should not persist a schedule");

  await evaluate(`(async () => {
    const task = wb.board.flatMap(card => card.tasks || []).find(task => task.id === ${JSON.stringify(draftTask.id)});
    await scheduleDispatch('execution', 'codex', [{kind: 'task', item: task}]);
  })()`);
  await poll(() => evaluate("document.querySelector('.schedule-sheet')?.textContent.includes('待确认，暂不能执行')"));
  assert.equal(await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '确认定时').disabled"), true);
  await shot("schedule-all-skipped");
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '取消').click()");
  assert.equal((await request("/agent-schedules")).schedules.length, 0);

  // 3. Mixed execution selection: qualified + skipped reason, fixed and window mode, inline validation, confirm writes.
  await evaluate(`(async () => {
    const tasks = wb.board.flatMap(card => card.tasks || []);
    const byId = new Map(tasks.map(task => [task.id, task]));
    await scheduleDispatch('execution', 'codex', [
      {kind: 'task', item: byId.get(${JSON.stringify(execTask.id)})},
      {kind: 'task', item: byId.get(${JSON.stringify(draftTask.id)})},
    ]);
  })()`);
  await poll(() => evaluate("!!document.querySelector('.schedule-sheet') && !!document.querySelector('.schedule-summary-grid') && !document.body.textContent.includes('正在核对任务与额度')"));
  await poll(() => evaluate(`document.querySelector('.schedule-task-list')?.textContent.includes(${JSON.stringify(execTask.id)})`));
  const dialogText = await evaluate("document.querySelector('.schedule-sheet').textContent");
  assert.ok(dialogText.includes("合格清单（1）"), dialogText);
  assert.ok(dialogText.includes("跳过清单（1）"), dialogText);
  assert.ok(dialogText.includes(draftTask.id) && dialogText.includes("待确认，暂不能执行。核对后拖到待执行，再派发"), dialogText);
  await shot("schedule-dialog");
  await evaluate("Array.from(document.querySelectorAll('.schedule-mode button')).find(node => node.textContent === '下次重置后').click()");
  await poll(() => evaluate("document.querySelectorAll('.schedule-window-option input[type=radio]').length === 2"));
  await poll(() => evaluate("document.body.textContent.includes('所选窗口')"));
  assert.ok((await evaluate("document.querySelector('.schedule-window-option input:checked').value")).startsWith("300|"));
  await send("Emulation.setDeviceMetricsOverride", {width: 1100, height: 900, deviceScaleFactor: 1, mobile: false});
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.schedule-window-list')).gridTemplateColumns.split(' ').length"), 2);
  await shot("schedule-dialog-window");
  await evaluate("Array.from(document.querySelectorAll('.schedule-window-option input')).find(node => node.value.startsWith('10080|')).click()");
  await poll(() => evaluate("document.querySelector('.schedule-summary-grid').textContent.includes('7d')"));
  await send("Emulation.setDeviceMetricsOverride", {width: 390, height: 815, deviceScaleFactor: 1, mobile: false});
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.schedule-window-list')).gridTemplateColumns.split(' ').length"), 1);
  assert.equal(await evaluate("document.querySelector('.schedule-body').scrollWidth <= document.querySelector('.schedule-body').clientWidth"), true);
  await shot("schedule-dialog-window-narrow");
  await send("Emulation.setDeviceMetricsOverride", {width: 1100, height: 900, deviceScaleFactor: 1, mobile: false});
  await evaluate("Array.from(document.querySelectorAll('.schedule-mode button')).find(node => node.textContent === '固定日期时间').click()");
  await poll(() => evaluate("!!document.querySelector('.schedule-sheet input[type=datetime-local]')"));
  await poll(() => evaluate("!document.body.textContent.includes('正在核对任务与额度')"));
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '确认定时').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  await poll(async () => (await request("/agent-schedules")).schedules.length === 1);
  const firstSchedule = (await request("/agent-schedules")).schedules[0];
  assert.equal(firstSchedule.dispatch.stage, "execution");
  assert.deepEqual(firstSchedule.dispatch.tasks, [execTask.id]);
  assert.equal(firstSchedule.dispatch.agent, "codex");
  const afterConfirmTasks = (await request("/tasks")).tasks;
  assert.equal(afterConfirmTasks.find(task => task.id === execTask.id).status, "approved");
  assert.equal(afterConfirmTasks.find(task => task.id === draftTask.id).status, "draft");

  // 4. Planning schedule and offline-missed schedule for board state, group and sort views.
  const planPreview = await request("/agent-schedules/preview", {method: "POST", body: {
    dispatch: {project_id: projectId, stage: "planning", agent: "codex", tasks: [planTask.id]},
    due: new Date(Date.now() + 45 * 60000).toISOString(),
  }});
  await request("/agent-schedules", {method: "POST", body: {dispatch: planPreview.dispatch, due: planPreview.due}});
  const missedPreview = await request("/agent-schedules/preview", {method: "POST", body: {
    dispatch: {project_id: projectId, stage: "planning", agent: "codex", tasks: [missedTask.id]},
    due: new Date(Date.now() + 55 * 60000).toISOString(),
  }});
  await request("/agent-schedules", {method: "POST", body: {dispatch: missedPreview.dispatch, due: missedPreview.due}});
  const scheduleFile = path.join(home, "data", "cli-schedules.json");
  const storedSchedules = JSON.parse(fs.readFileSync(scheduleFile, "utf8"));
  const missedRow = storedSchedules.find(row => row.dispatch.tasks.includes(missedTask.id));
  Object.assign(missedRow, {status: "missed", due: new Date(Date.now() - 60 * 60000).toISOString(),
    results: [{reason: "服务离线或启动中断，请检查运行记录后手动补跑"}]});
  fs.writeFileSync(scheduleFile, JSON.stringify(storedSchedules, null, 2), "utf8");
  await evaluate("loadWorkbench()");
  await poll(() => evaluate(`${rowExpr(planTask.title)}?.querySelector('.task-row-status .pill')?.textContent.includes('定时规划')`));
  await poll(() => evaluate(`${rowExpr(execTask.title)}?.querySelector('.task-row-status .pill')?.textContent.includes('定时执行')`));
  await poll(() => evaluate(`${rowExpr(missedTask.title)}?.querySelector('.task-dispatch-mark.is-missed')?.textContent.includes('已错过')`));
  assert.equal(await evaluate(`${rowExpr(planTask.title)}?.querySelector('.task-row-status')?.title.includes('待规划')`), true);
  const unchanged = (await request("/tasks")).tasks;
  assert.equal(unchanged.find(task => task.id === planTask.id).status, "todo");
  assert.equal(unchanged.find(task => task.id === missedTask.id).status, "todo");
  assert.equal(unchanged.find(task => task.id === execTask.id).status, "approved");
  await shot("board-scheduled-status");

  await evaluate("wb.boardTaskFilter = ['scheduled-planning']; renderBoard()");
  await poll(() => evaluate("document.querySelectorAll('#board-view .task-row').length === 2"));
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#board-view .task-row')).map(row => row.boardItem?.item.id).sort()"),
    [planTask.id, missedTask.id].sort());
  await evaluate("wb.boardTaskFilter = []; renderBoard()");
  await poll(() => evaluate("document.querySelectorAll('#board-view .task-row').length === 4"));

  await evaluate("boardGroupsPreference.grouping = 'status'; renderBoard()");
  await poll(() => evaluate("Array.from(document.querySelectorAll('.board-group-title')).some(node => node.textContent.includes('定时规划')) && Array.from(document.querySelectorAll('.board-group-title')).some(node => node.textContent.includes('定时执行'))"));
  await shot("board-group-status");

  await evaluate("boardGroupsPreference.grouping = 'scheduled'; renderBoard()");
  await poll(() => evaluate("document.querySelectorAll('.board-item-group').length === 2 && document.querySelectorAll('#board-view .task-row').length === 3"));
  const scheduledGroupLabels = await evaluate("Array.from(document.querySelectorAll('.board-item-group-toggle')).map(node => node.textContent)");
  assert.ok(scheduledGroupLabels.some(label => label.includes("定时规划")));
  assert.ok(scheduledGroupLabels.some(label => label.includes("定时执行")));
  await shot("board-group-scheduled");

  await evaluate("boardGroupsPreference.grouping = 'none'; setBoardTaskSort('scheduled'); renderBoard()");
  await poll(() => evaluate("document.body.textContent.includes('按定时时间')"));
  const orderedIds = await evaluate("Array.from(document.querySelectorAll('#board-view .task-row')).map(row => row.boardItem?.item.id)");
  assert.deepEqual(orderedIds.slice(0, 3), [missedTask.id, execTask.id, planTask.id]);
  await shot("board-sort-scheduled");
  await evaluate("setBoardTaskSort('status'); renderBoard()");

  await evaluate(`(() => {
    const rows = ${JSON.stringify([planTask.id, execTask.id])}.map(id =>
      Array.from(document.querySelectorAll('#board-view .task-row')).find(row => row.boardItem?.item.id === id));
    tk.picked = new Set(rows.map(row => row.dataset.key));
    tk.anchor = rows[0].dataset.key;
    paintPicked();
    const rect = rows[0].getBoundingClientRect();
    rows[0].dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: rect.right - 60, clientY: rect.bottom + 4}));
  })()`);
  await poll(() => evaluate("Array.from(document.querySelectorAll('.context-menu .context-menu-label')).some(node => node.textContent.includes('批量改期定时'))"));
  const batchLabels = await evaluate("Array.from(document.querySelectorAll('.context-menu .context-menu-label')).map(node => node.textContent)");
  assert.ok(batchLabels.some(label => label.includes("批量改期定时（2 个定时包）")), JSON.stringify(batchLabels));
  assert.ok(batchLabels.some(label => label.includes("批量取消所选任务的定时（2）")), JSON.stringify(batchLabels));
  assert.ok(batchLabels.includes("管理定时任务…"), JSON.stringify(batchLabels));
  await shot("board-batch-menu");
  await evaluate("closeContextMenu(); clearPicked();");

  // 5. Apple-style schedule manager: packages, missed marker, batch selection, reschedule dialog round-trip.
  await evaluate("document.querySelector('.task-dispatch-mark.is-scheduled')?.click()");
  await poll(() => evaluate("!!document.querySelector('.schedule-manager-sheet') && document.querySelectorAll('.schedule-card').length === 3"));
  const managerText = await evaluate("document.querySelector('.schedule-manager-sheet').textContent");
  assert.ok(managerText.includes("定时规划") && managerText.includes("定时执行"));
  assert.ok(managerText.includes("已错过") && managerText.includes("立即补跑") && managerText.includes("服务离线或启动中断"));
  await shot("schedule-manager");
  await evaluate("Array.from(document.querySelectorAll('.schedule-card')).find(card => card.textContent.includes('已错过')).querySelector('input[type=checkbox]').click()");
  await poll(() => evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button, .schedule-manager-sheet .sheet-footer button')).some(node => node.textContent.includes('改期所选（1）') && !node.disabled)"));
  await evaluate("Array.from(document.querySelectorAll('.schedule-manager-sheet .sheet-footer button')).find(node => node.textContent.includes('改期所选（1）')).click()");
  await poll(() => evaluate("!!document.querySelector('.schedule-sheet') && document.getElementById('dialog-title')?.textContent === '批量改期定时'"));
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '取消').click()");
  await poll(() => evaluate("!!document.querySelector('.schedule-manager-sheet') && document.querySelectorAll('.schedule-card').length === 3"));
  // Remember a successful execution schedule, then append a fresh task to the same package.
  await evaluate("document.querySelector('dialog').close()");
  const appendTask = await createTask("执行：追加预约", "draft");
  await request("/tasks/action", {method: "POST", body: {project_id: projectId, task_id: appendTask.id, action: "approve"}});
  await evaluate("loadWorkbench()");
  const appendEntries = `[ {kind: 'task', item: wb.board.flatMap(card => card.tasks || []).find(task => task.id === ${JSON.stringify(appendTask.id)})} ]`;
  assert.equal(await evaluate("getLastDispatchMode('execution')"), "schedule:codex");
  assert.equal(await evaluate("getLastDispatchMode('planning')"), "");
  await evaluate(`runRememberedDispatch('execution', ${appendEntries}, 0)`);
  await poll(() => evaluate("!!document.querySelector('.schedule-sheet input[type=datetime-local]')"));
  assert.equal(await evaluate("document.querySelector('.schedule-sheet input[type=datetime-local]').value"), await evaluate("rememberedSchedule('execution','codex').fixed"));
  await shot("remembered-schedule");
  await evaluate("document.querySelector('dialog').close()");
  await openMenu(appendTask.title);
  await evaluate("document.querySelector('.context-menu .primary-item').dispatchEvent(new MouseEvent('click', {bubbles:true,detail:0}))");
  await poll(() => evaluate("Array.from(document.querySelectorAll('.context-submenu')).some(menu => menu.textContent.includes('Codex'))"));
  await evaluate("Array.from(document.querySelectorAll('.context-submenu button')).find(node => node.textContent.includes('Codex')).dispatchEvent(new PointerEvent('pointerenter',{bubbles:true,pointerType:'mouse'}))");
  await poll(() => evaluate("Array.from(document.querySelectorAll('.context-submenu button')).some(node => node.textContent.includes('加入到'))"));
  await shot("append-package-menu");
  await evaluate("Array.from(document.querySelectorAll('.context-submenu button')).find(node => node.textContent.includes('加入到')).click()");
  await poll(() => evaluate(`document.querySelector('.schedule-sheet select')?.value === ${JSON.stringify(firstSchedule.id)}`));
  await poll(() => evaluate("!!document.querySelector('.schedule-task-list') && !document.body.textContent.includes('正在核对任务与额度')"));
  await shot("append-package-dialog");
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '确认定时').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  const appended = (await request("/agent-schedules")).schedules;
  assert.equal(appended.length, 3);
  assert.deepEqual(appended.find(row => row.id === firstSchedule.id).dispatch.tasks, [execTask.id, appendTask.id]);
  assert.equal(appended.find(row => row.id === firstSchedule.id).due, firstSchedule.due);
  const approveTask = await createTask("执行：确认时批准预约", "draft");
  await evaluate("loadWorkbench()");
  const approveEntries = `[{kind:'task',item:wb.board.flatMap(card=>card.tasks||[]).find(task=>task.id===${JSON.stringify(approveTask.id)})}]`;
  await evaluate(`runRememberedDispatch('execution', ${approveEntries}, 0, {approveFirst:true})`);
  await poll(() => evaluate("document.querySelector('.schedule-sheet')?.textContent.includes('确认时先批准的任务')"));
  await evaluate("document.querySelector('dialog').close()");
  assert.equal((await request("/tasks")).tasks.find(task=>task.id===approveTask.id).status, "draft");
  await evaluate(`runRememberedDispatch('execution', ${approveEntries}, 0, {approveFirst:true})`);
  await poll(() => evaluate("document.querySelector('.schedule-sheet')?.textContent.includes('确认时先批准的任务')"));
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '确认定时').click()");
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  assert.equal((await request("/tasks")).tasks.find(task=>task.id===approveTask.id).status, "approved");
  assert.equal((await request("/agent-schedules")).schedules.length, 4);
  // A stale destination must not silently create a new package or update memory.
  const staleTask = await createTask("执行：失效目标", "draft");
  await request("/tasks/action", {method: "POST", body: {project_id: projectId, task_id: staleTask.id, action: "approve"}});
  await evaluate("loadWorkbench()");
  const priorMemory = await evaluate("JSON.stringify(rememberedSchedule('execution','codex'))");
  const staleEntries = `[{kind:'task',item:wb.board.flatMap(card=>card.tasks||[]).find(task=>task.id===${JSON.stringify(staleTask.id)})}]`;
  await evaluate(`scheduleDispatch('execution','codex',${staleEntries},{destination:${JSON.stringify(firstSchedule.id)}})`);
  await poll(() => evaluate("!!document.querySelector('.schedule-task-list') && !document.body.textContent.includes('正在核对任务与额度')"));
  await request("/agent-schedules/" + firstSchedule.id, {method:"PATCH",body:{cancel:true}});
  await evaluate("Array.from(document.querySelectorAll('.schedule-sheet .sheet-footer button')).find(node => node.textContent === '确认定时').click()");
  await poll(() => evaluate("document.querySelector('.schedule-sheet')?.textContent.includes('请重新选择任务包')"));
  assert.equal(await evaluate("document.querySelector('.schedule-sheet select').value"), firstSchedule.id);
  assert.equal(await evaluate("JSON.stringify(rememberedSchedule('execution','codex'))"), priorMemory);
  assert.equal((await request("/agent-schedules")).schedules.length, 4);
  await shot("append-package-invalid");

  ws.close();
  console.log("Dispatch schedule browser checks passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  server.kill();
  edge.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
});
