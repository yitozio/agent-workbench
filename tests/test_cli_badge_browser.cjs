// Run against tests/demo_fixture.py with WORKBENCH_BADGE_CLI=1 for the real dispatch refresh check.
const assert = require("node:assert/strict");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const path = require("node:path");

(async () => {
  const browser = await chromium.launch({channel: "msedge"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}});
    const base = process.env.WORKBENCH_DEMO_URL || "http://127.0.0.1:18770";
    const assets = process.argv[2];
    const shot = name => assets && page.screenshot({path: path.join(assets, name + ".png")});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      // Include the done group so completed tasks with historical dispatch snapshots are checked too.
      localStorage.setItem("wb-board-task-filter", JSON.stringify([
        "scheduled-planning", "scheduled-execution", "review", "blocked", "in-progress", "queued",
        "approved", "todo", "planning", "draft", "done", "project-todo"]));
    });
    await page.goto(base + "/#board");
    await page.locator("#board-view .task-row").first().waitFor();
    await page.evaluate(() => { fetchAgentStats = async () => {}; clearInterval(tk.timer); watchTasks = () => {}; });
    await page.waitForFunction(() => !wb.loading);
    const planTaskId = process.env.WORKBENCH_BADGE_CLI ? "T000001-12" : "T000002-03";
    const runs = await page.evaluate(() => {
      const rows = wb.board.flatMap(card => card.tasks);
      return ["T000001-04", "T000001-05", "T000003-02"].map((id, index) => {
        const task = rows.find(item => item.id === id);
        return {id: `mock-${index}`, project: task.project_id, tasks: [task.id],
          model: ["model-A", "model-B-" + "very-long-model-name-".repeat(6), ""][index],
          effort: ["high", "low", ""][index], agent: "codex", result: "running", started: new Date().toISOString(),
          stage: index === 1 ? undefined : "execution"};
      });
    });
    const seed = () => page.evaluate(runs => {
      agentStatsMutationSeq++;
      const rows = wb.board.flatMap(card => card.tasks);
      const plan = rows.find(task => task.id === "T000001-12") || rows.find(task => task.id === "T000002-03");
      const allRuns = [...runs];
      if (!allRuns.some(run => run.id === "mock-plan") && plan) {
        allRuns.push({id: "mock-plan", project: plan.project_id, tasks: [plan.id], model: "plan-model", effort: "high",
          agent: "codex", stage: "planning", result: "running", started: new Date().toISOString()});
      }
      if (plan && plan.id === "T000002-03") {
        Object.assign(plan, {status: "planning", planner: "Codex", dispatched: new Date().toISOString(),
          dispatch_identity_stage: "planning", dispatch_agent: "Codex", dispatch_model: "old-plan-model", dispatch_effort: "high"});
        plan.dispatch_identity_at = plan.dispatched;
      }
      agentStatsData = {agents: [{id: "codex", name: "Codex", active_runs: allRuns}]};
      for (const [id, stage, model] of [["T000001-01", "planning", "model-A"], ["T000001-02", "execution", "model-A"]]) {
        const task = rows.find(task => task.id === id);
        task.status = stage === "planning" ? "todo" : "approved";
        task.schedule = {id, stage, status: "pending", agent_name: "Codex", model, effort: stage === "planning" ? "high" : "low", due: new Date(Date.now() + 3600000).toISOString()};
      }
      renderBoard();
    }, runs);
    const badge = index => page.locator(`#board-view .is-cli[data-run="mock-${index}"]`);
    const planBadge = page.locator('#board-view .is-cli[data-run="mock-plan"]');
    const rowInfo = id => page.evaluate(id => {
      const row = [...document.querySelectorAll("#board-view .task-row")]
        .find(node => node.querySelector(".task-number")?.textContent === id);
      if (!row) return null;
      const meta = row.querySelector(".todo-meta.task-row-id");
      const number = row.querySelector(".task-number");
      const markers = [...row.querySelectorAll(".task-dispatch-mark")];
      const numberRect = number?.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const hintsLeft = [...(meta?.children || [])].filter(node => node !== number)
        .every(node => node.getBoundingClientRect().right <= numberRect.left + .25);
      return {number: number?.textContent || "", text: (meta?.textContent || "").trim(),
        labels: markers.map(marker => marker.textContent), classes: markers.map(marker => marker.className),
        dependencies: [...row.querySelectorAll(".task-dependency-marker")].map(marker => marker.textContent),
        lastIsNumber: meta?.lastElementChild === number, hintsLeft,
        numberInsideRow: Boolean(numberRect) && numberRect.left >= rowRect.left - .5 && numberRect.right <= rowRect.right + .5};
    }, id);
    const historicalIds = ["T000001-06", "T000001-07", "T000001-08", "T000001-09", "T000001-10", "T000001-11"];
    const historicalSnapshots = () => page.evaluate(() => wb.board.flatMap(card => card.tasks)
      .filter(task => task.dispatch_identity_at)
      .map(task => [task.id, task.dispatch_identity_at, task.dispatch_identity_stage, task.dispatch_agent, task.dispatch_model, task.dispatch_effort])
      .sort());
    const assertNoHistory = async (id, {anomaly = false} = {}) => {
      const info = await rowInfo(id);
      assert.ok(info, "row missing: " + id);
      assert.equal(info.number, id);
      assert.ok(info.lastIsNumber && info.hintsLeft && info.numberInsideRow,
        "task number not kept at the far right of " + id + ": " + info.text);
      assert.ok(info.text.includes(id), "task number retained in " + id + ": " + info.text);
      assert.ok(!/Codex|model-A|model-B|plan-model|old-plan-model|old-exec-model|已规划|已派发|运行中|静默/.test(info.text),
        "historical identity rendered on " + id + ": " + info.text);
      assert.ok(!/(?:^|[^\d])\d{2}:\d{2}(?:$|[^\d])/.test(info.text), "historical time rendered on " + id + ": " + info.text);
      assert.equal(info.labels.filter(label => label === "可能已中断").length, anomaly ? 1 : 0, "anomaly marker on " + id + ": " + info.labels.join(" | "));
      assert.ok(info.labels.every(label => label === "可能已中断" || label === "规划超时" || label === "派发超时"),
        "unexpected dispatch marker on " + id + ": " + info.labels.join(" | "));
      return info;
    };
    await seed();
    await badge(0).waitFor();
    assert.equal(await badge(0).textContent(), "Codex 运行中");
    await planBadge.waitFor();
    assert.equal(await planBadge.textContent(), "Codex 运行中");
    assert.deepEqual((await rowInfo(planTaskId)).labels, ["Codex 运行中"]);
    await shot("agent");
    if (process.env.WORKBENCH_BADGE_CLI) {
      for (const id of historicalIds) await assertNoHistory(id);
      assert.deepEqual((await rowInfo("T000001-11")).dependencies, ["等 -06"]);
      assert.equal((await rowInfo("T000001-01")).labels.length, 1, "scheduled marker kept");
    }
    const config = async () => {
      await page.locator('button[data-view="agent-config"]').click();
      await page.locator(".agent-cli-badge-panel").waitFor();
      assert.equal(await page.locator(".agent-cli-badge-panel").count(), 1);
      assert.equal(await page.locator("#workbench-settings").count(), 0);
    };
    const board = async () => {
      await page.locator('button[data-view="board"]').click();
      await page.locator("#board-view .task-row").first().waitFor();
      await page.waitForFunction(() => !wb.loading);
      await seed();
    };
    const panel = page.locator(".agent-cli-badge-panel");
    const radio = mode => panel.locator(`input[value="${mode}"]`);
    const select = async (mode, capture = false) => {
      await config();
      await radio(mode).check();
      if (capture) await shot("settings");
      if (await page.locator("#config-save").isEnabled()) {
        await page.locator("#config-save").click();
        await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
      }
      await board();
    };
    await page.evaluate(() => writeStored("wb-board-cli-badge", "model"));
    await config();
    assert.ok(await radio("model").isChecked());
    await radio("both").check();
    await page.locator("#config-discard").click();
    await page.waitForFunction(() => configBadgeDraft === "model" && !configSaving);
    assert.ok(await radio("model").isChecked());
    await page.evaluate(() => writeStored("wb-board-cli-badge", "both"));
    await page.reload();
    await panel.waitFor();
    assert.ok(await radio("both").isChecked());
    await page.locator('.agent-cli-row[data-agent-id="codex"] .agent-cli-config-toggle').click();
    await page.locator("#agent-cli-detail-codex").waitFor();
    const pathInput = page.locator("#agent-cli-detail-codex .agent-cli-path-input");
    await pathInput.fill("unsaved-test-command");
    await radio("agent").check();
    await page.locator("#config-save").click();
    await page.waitForFunction(() => configSavedText === "已保存" && !configSaving);
    assert.equal(await pathInput.inputValue(), "unsaved-test-command");
    await page.locator('.agent-cli-row[data-agent-id="codex"] .agent-cli-config-toggle').click();
    assert.ok(await radio("agent").isChecked());
    await board();
    assert.equal(await badge(0).textContent(), "Codex 运行中");

    // The task number stays at the right edge: a running row between two idle rows must line up
    // with both neighbours in a normal card, a narrow window and a narrow card.
    const setRunResults = map => page.evaluate(map => {
      for (const run of agentStatsData.agents[0].active_runs) run.result = map[run.id] || "completed";
      renderBoard();
    }, map);
    const alignment = async label => {
      const info = await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#board-view .task-row")];
        const working = rows.find(node => node.querySelector(".task-number")?.textContent === "T000001-04");
        const card = working?.closest(".project-card");
        if (!card) return null;
        const cardRows = [...card.querySelectorAll(".task-row")];
        const index = cardRows.indexOf(working);
        const trio = [cardRows[index - 1], working, cardRows[index + 1]].map(row => {
          if (!row) return null;
          const number = row.querySelector(".task-number");
          const nr = number.getBoundingClientRect(), rr = row.getBoundingClientRect();
          return {id: number.textContent, right: nr.right, width: nr.width,
            running: Boolean(row.querySelector(".is-cli")),
            inside: nr.left >= rr.left - .5 && nr.right <= rr.right + .5};
        });
        return {cardWidth: card.getBoundingClientRect().width, trio,
          pageOverflow: document.documentElement.scrollWidth > innerWidth};
      });
      assert.ok(info, label + ": card with running row missing");
      assert.ok(info.trio.every(Boolean), label + ": running row is not between two idle rows");
      const [before, running, after] = info.trio;
      assert.equal(before.running, false, label + ": row before the running row is active");
      assert.equal(running.running, true, label + ": middle row is not running");
      assert.equal(after.running, false, label + ": row after the running row is active");
      assert.ok(info.trio.every(item => item.inside && item.width > 0), label + ": number clipped");
      assert.ok(Math.abs(before.right - running.right) <= 1 && Math.abs(after.right - running.right) <= 1,
        `${label}: task number right edges differ ${info.trio.map(item => item.right).join(", ")}`);
      assert.ok(info.cardWidth > 250, label + ": card too narrow to inspect");
      return info;
    };
    const longModelNumber = async label => {
      const info = await page.evaluate(() => {
        const badge = document.querySelector('#board-view .is-cli[data-run="mock-1"]');
        if (!badge) return null;
        const row = badge.closest(".task-row");
        const card = row.closest(".project-card");
        const meta = row.querySelector(".task-row-id");
        const number = row.querySelector(".task-number");
        const nr = number.getBoundingClientRect(), br = badge.getBoundingClientRect(), rr = row.getBoundingClientRect();
        const sibling = [...card.querySelectorAll(".task-row")]
          .find(node => node !== row && node.querySelector(".task-number"));
        const sr = sibling?.querySelector(".task-number").getBoundingClientRect() || null;
        return {id: number.textContent, width: nr.width,
          inside: nr.left >= rr.left - .5 && nr.right <= rr.right + .5,
          lastIsNumber: meta.lastElementChild === number,
          noOverlap: br.right <= nr.left + .5,
          truncated: badge.scrollWidth > badge.clientWidth,
          delta: sr ? Math.abs(sr.right - nr.right) : null,
          cardWidth: card.getBoundingClientRect().width,
          pageOverflow: document.documentElement.scrollWidth > innerWidth};
      });
      assert.ok(info, label + ": long model row missing");
      assert.equal(info.id, "T000001-05");
      assert.ok(info.width > 0 && info.inside && info.lastIsNumber, label + ": number hidden " + JSON.stringify(info));
      assert.ok(info.noOverlap, label + ": badge overlaps number " + JSON.stringify(info));
      assert.ok(info.truncated, label + ": long model badge was not truncated");
      assert.ok(info.delta === null || info.delta <= 1, label + ": number right edge differs by " + info.delta);
      return info;
    };
    const narrowCardStyle = "#board-view .project-card { max-width: 380px; }";
    await setRunResults({"mock-0": "running"});
    for (const width of [1440, 850]) {
      await page.setViewportSize({width, height: 900});
      await alignment(width + "px");
      await shot("aligned-" + (width === 1440 ? "running" : "narrow"));
    }
    await page.setViewportSize({width: 1440, height: 900});
    let narrowStyle = await page.addStyleTag({content: narrowCardStyle});
    const narrowCard = await alignment("窄卡片");
    assert.ok(narrowCard.cardWidth >= 300 && narrowCard.cardWidth <= 400);
    await shot("aligned-narrow-card");
    await narrowStyle.evaluate(node => node.remove());
    await page.evaluate(() => writeStored("wb-board-cli-badge", "both"));
    await setRunResults({"mock-1": "running"});
    for (const width of [1440, 850]) {
      await page.setViewportSize({width, height: 900});
      await longModelNumber(width + "px");
    }
    await page.setViewportSize({width: 1440, height: 900});
    narrowStyle = await page.addStyleTag({content: narrowCardStyle});
    const narrowLong = await longModelNumber("窄卡片");
    assert.ok(narrowLong.cardWidth >= 300 && narrowLong.cardWidth <= 400);
    await shot("aligned-long-narrow-card");
    await narrowStyle.evaluate(node => node.remove());
    await page.setViewportSize({width: 1440, height: 900});
    await seed();
    await badge(0).waitFor();

    // Other markers stay left of the number and keep their existing interactions.
    const hintGeometry = await page.evaluate(() => {
      const rows = [...document.querySelectorAll("#board-view .task-row")];
      const inspect = id => {
        const row = rows.find(node => node.querySelector(".task-number")?.textContent === id);
        const meta = row?.querySelector(".task-row-id");
        if (!meta) return null;
        const number = meta.querySelector(".task-number");
        const nr = number.getBoundingClientRect();
        const hints = [...meta.children].filter(child => child !== number).map(child => ({
          cls: child.className, text: child.textContent, right: child.getBoundingClientRect().right}));
        return {id, lastIsNumber: meta.lastElementChild === number, numberLeft: nr.left,
          hintsLeft: hints.every(hint => hint.right <= nr.left + .25), hints};
      };
      return {scheduled: inspect("T000001-01"), running: inspect("T000001-04")};
    });
    assert.ok(hintGeometry.scheduled && hintGeometry.scheduled.lastIsNumber && hintGeometry.scheduled.hintsLeft);
    assert.equal(hintGeometry.scheduled.hints.length, 1);
    assert.match(hintGeometry.scheduled.hints[0].text, /Codex · model-A \(high\) 定时规划/);
    assert.ok(hintGeometry.running && hintGeometry.running.lastIsNumber && hintGeometry.running.hintsLeft);
    assert.ok(hintGeometry.running.hints.some(hint => hint.cls.includes("is-cli") && hint.text.includes("运行中")));

    const dependency = await page.evaluate(() => {
      const task = wb.board.flatMap(card => card.tasks).find(item => item.id === "T000001-03");
      window.__savedDependencies = task.dependencies;
      task.dependencies = [{id: "T000001-01", title: "设计数据表结构", label: "已完成", status: "done", satisfied: false}];
      renderBoard();
      const row = [...document.querySelectorAll("#board-view .task-row")]
        .find(node => node.querySelector(".task-number")?.textContent === "T000001-03");
      const meta = row.querySelector(".task-row-id");
      const marker = meta.querySelector(".task-dependency-marker");
      const number = meta.querySelector(".task-number");
      const mr = marker.getBoundingClientRect(), nr = number.getBoundingClientRect();
      const result = {lastIsNumber: meta.lastElementChild === number, leftOfNumber: mr.right <= nr.left + .25,
        text: marker.textContent};
      marker.click();
      const target = document.querySelector('#board-view .task-row[data-key="' +
        CSS.escape(boardItemKey("task", {project_id: task.project_id, id: "T000001-01"})) + '"]');
      result.highlighted = Boolean(target?.classList.contains("task-created-highlight"));
      result.notEditing = !row.classList.contains("editing");
      return result;
    });
    assert.ok(dependency.lastIsNumber && dependency.leftOfNumber, "dependency marker is not left of the number");
    assert.equal(dependency.text, "等 -01");
    assert.ok(dependency.highlighted && dependency.notEditing, "dependency marker interaction failed");
    await page.evaluate(() => {
      const task = wb.board.flatMap(card => card.tasks).find(item => item.id === "T000001-03");
      task.dependencies = window.__savedDependencies;
      renderBoard();
    });

    const calendar = await page.evaluate(() => {
      const task = wb.board.flatMap(card => card.tasks).find(item => item.id === "T000003-01");
      window.__savedCalendarRecords = state.calendar_records;
      state.calendar_records = {...(state.calendar_records || {}), [calendarSourceKey(task, "task")]: {
        event_id: "mock-event", title: "示例日程", start_at: "2026-12-28T09:00:00+08:00", all_day: false, method: "marked"}};
      renderBoard();
      const row = [...document.querySelectorAll("#board-view .task-row")]
        .find(node => node.querySelector(".task-number")?.textContent === "T000003-01");
      const meta = row.querySelector(".task-row-id");
      const mark = meta.querySelector(".calendar-record-mark");
      const number = meta.querySelector(".task-number");
      const mr = mark.getBoundingClientRect(), nr = number.getBoundingClientRect();
      return {lastIsNumber: meta.lastElementChild === number, leftOfNumber: mr.right <= nr.left + .25,
        text: mark.textContent, title: mark.title};
    });
    assert.ok(calendar.lastIsNumber && calendar.leftOfNumber, "calendar mark is not left of the number");
    assert.equal(calendar.text, "已记入");
    assert.match(calendar.title, /示例日程 · 12\/28 09:00/);
    await page.evaluate(() => {
      state.calendar_records = window.__savedCalendarRecords;
      renderBoard();
    });

    // Queue positions appear for approved tasks in the status-grouped board and stay left of the number.
    await page.evaluate(() => {
      boardGroupsPreference.grouping = "status";
      renderBoard();
    });
    const queue = await page.evaluate(() => {
      const row = [...document.querySelectorAll("#board-view .task-row")]
        .find(node => node.querySelector(".task-number")?.textContent === "T000001-05");
      const meta = row?.querySelector(".task-row-id");
      if (!meta) return null;
      const number = meta.querySelector(".task-number");
      const position = [...meta.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
      let positionRight = null;
      if (position) {
        const range = document.createRange();
        range.selectNodeContents(position);
        positionRight = range.getBoundingClientRect().right;
      }
      return {text: meta.textContent.trim(), position: position?.textContent.trim() || "",
        lastIsNumber: meta.lastElementChild === number,
        positionRight, numberLeft: number.getBoundingClientRect().left};
    });
    assert.ok(queue, "approved row missing in status grouping");
    assert.ok(queue.lastIsNumber, "number is not last after queue position");
    assert.ok(queue.position.endsWith("·"), "queue position missing: " + JSON.stringify(queue));
    assert.ok(queue.text.endsWith("T000001-05"));
    assert.ok(queue.positionRight === null || queue.positionRight <= queue.numberLeft + .25,
      "queue position is right of the number");
    await page.evaluate(() => {
      boardGroupsPreference.grouping = "none";
      renderBoard();
    });

    // The home page keeps its separate project column after the task id.
    await page.locator('.nav[data-view="home"]').click();
    await page.locator("#home-view .task-row").first().waitFor();
    const home = await page.evaluate(() => [...document.querySelectorAll("#home-view .home-task-groups .task-row")]
      .map(row => {
        const meta = row.querySelector(".task-row-id");
        const number = meta?.querySelector(".task-number");
        const project = row.querySelector(".home-task-project");
        if (!meta || !number || !project) return null;
        return {id: number.textContent, lastIsNumber: meta.lastElementChild === number,
          projectVisible: project.getBoundingClientRect().width > 0 && project.textContent.trim().length > 0,
          projectLast: row.lastElementChild === project,
          metaBeforeProject: meta.getBoundingClientRect().right <= project.getBoundingClientRect().left + .5,
          columns: getComputedStyle(row).gridTemplateColumns.split(" ").length};
      }).filter(Boolean));
    assert.ok(home.length >= 2, "home task rows missing");
    for (const item of home) {
      assert.ok(item.lastIsNumber, "home task number is not last: " + item.id);
      assert.ok(item.projectVisible && item.projectLast && item.metaBeforeProject,
        "home project column moved or overlapped: " + item.id);
      assert.ok(item.columns >= 4, "home row lost its separate project column: " + item.id);
    }
    await board();
    await badge(0).waitFor();

    // The task number stays text-selectable and its context menu copies it.
    const numberInteraction = await page.evaluate(async () => {
      const row = [...document.querySelectorAll("#board-view .task-row")]
        .find(node => node.querySelector(".task-number")?.textContent === "T000001-03");
      const number = row.querySelector(".task-number");
      const original = navigator.clipboard.writeText;
      let copied = null;
      navigator.clipboard.writeText = text => { copied = text; return Promise.resolve(); };
      number.dispatchEvent(new MouseEvent("dblclick", {bubbles: true, cancelable: true}));
      const selected = getSelection().toString();
      const editingAfterSelect = row.classList.contains("editing");
      number.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true, clientX: 200, clientY: 200}));
      const item = [...document.querySelectorAll(".context-menu button, .context-menu [role=menuitem]")]
        .find(node => node.textContent.trim() === "复制编号");
      const found = Boolean(item);
      item?.click();
      await new Promise(resolve => setTimeout(resolve, 0));
      navigator.clipboard.writeText = original;
      return {userSelect: getComputedStyle(number).userSelect, selected, editingAfterSelect, found, copied};
    });
    assert.equal(numberInteraction.userSelect, "text");
    assert.equal(numberInteraction.selected, "T000001-03");
    assert.equal(numberInteraction.editingAfterSelect, false);
    assert.ok(numberInteraction.found, "copy number menu item missing");
    assert.equal(numberInteraction.copied, "T000001-03");
    await page.evaluate(() => { if (!document.querySelector(".context-menu")) return; document.body.click(); });

    await select("both", true);
    assert.equal(await badge(0).textContent(), "Codex · model-A (high) 运行中");
    assert.equal(await badge(1).textContent(), "Codex · model-B-" + "very-long-model-name-".repeat(6) + " (low) 运行中");
    assert.equal(await badge(2).textContent(), "Codex · CLI 默认 运行中");
    assert.equal(await planBadge.textContent(), "Codex · plan-model (high) 运行中");
    assert.match(await page.locator("#board-view .is-scheduled").first().textContent(), /Codex · model-A \(high\)/);
    if (process.env.WORKBENCH_BADGE_CLI) {
      for (const id of ["T000001-06", "T000001-07", "T000001-08", "T000001-09", "T000001-10", "T000001-11"]) {
        await assertNoHistory(id);
      }
    }
    await shot("both");
    await select("model");
    assert.equal(await badge(0).textContent(), "model-A (high) 运行中");
    assert.equal(await badge(2).textContent(), "CLI 默认 运行中");
    assert.equal(await planBadge.textContent(), "plan-model (high) 运行中");
    await shot("model");
    await page.reload();
    await page.locator("#board-view .task-row").first().waitFor();
    await page.evaluate(() => { fetchAgentStats = async () => {}; clearInterval(tk.timer); watchTasks = () => {}; });
    await page.waitForFunction(() => !wb.loading);
    if (process.env.WORKBENCH_BADGE_CLI) {
      // Persistent dispatch snapshots come back from the task files on reload and stay hidden.
      const persisted = await historicalSnapshots();
      assert.ok(persisted.some(item => item[0] === "T000001-06" && item[3] === "Codex" && item[4] === "old-plan-model"));
      for (const id of [...historicalIds, "T000001-12"]) await assertNoHistory(id);
    }
    await page.waitForFunction(() => !wb.loading);
    await seed();
    assert.equal(await badge(0).textContent(), "model-A (high) 运行中");
    await page.setViewportSize({width: 850, height: 900});
    const layout = await badge(1).evaluate(node => {
      const row = node.closest(".task-row");
      const r = row.getBoundingClientRect(), b = node.getBoundingClientRect();
      return {fits: b.right <= r.right, height: r.height, truncated: node.scrollWidth > node.clientWidth, title: node.title};
    });
    assert.ok(layout.fits && layout.height < 45 && layout.truncated);
    assert.match(layout.title, /model-B-very-long-model-name/);
    await shot("narrow");
    await select("agent");
    assert.equal(await badge(0).textContent(), "Codex 运行中");
    assert.equal(await planBadge.textContent(), "Codex 运行中");
    await page.evaluate(() => {
      openCLIRuns = (agent, id) => { window.clickedRun = [agent, id]; };
    });
    await badge(0).click();
    assert.deepEqual(await page.evaluate(() => window.clickedRun), ["codex", "mock-0"]);
    await planBadge.evaluate(node => node.click());
    assert.deepEqual(await page.evaluate(() => window.clickedRun), ["codex", "mock-plan"]);
    assert.equal(await page.locator("#board-view .board-editor-row").count(), 0);
    await page.evaluate(() => {
      agentStatsData.agents[0].active_runs[0].last_output_at = new Date(Date.now() - 360000).toISOString();
      renderBoard();
    });
    assert.equal(await badge(0).textContent(), "CLI 静默 6m");
    assert.ok(await badge(0).evaluate(node => node.classList.contains("is-quiet")));
    assert.match(await badge(0).getAttribute("title"), /Codex · model-A \(high\) 进程仍在运行但已 6 分钟无新输出/);

    // Running vs ended comparison in the same display mode.
    await page.evaluate(() => {
      writeStored("wb-board-cli-badge", "both");
      for (const run of agentStatsData.agents[0].active_runs) run.result = "running";
      agentStatsData.agents[0].active_runs[0].last_output_at = new Date().toISOString();
      renderBoard();
    });
    assert.equal(await badge(0).textContent(), "Codex · model-A (high) 运行中");
    assert.equal(await planBadge.textContent(), "Codex · plan-model (high) 运行中");
    await shot("running-both");
    const snapshotsBefore = await historicalSnapshots();
    await page.evaluate(() => {
      const results = {"mock-0": "completed", "mock-1": "failed", "mock-2": "stopped", "mock-plan": "stopped"};
      for (const run of agentStatsData.agents[0].active_runs) run.result = results[run.id] || "completed";
      renderBoard();
    });
    for (const run of ["mock-0", "mock-1", "mock-2", "mock-plan"]) {
      assert.equal(await page.locator(`#board-view .is-cli[data-run="${run}"]`).count(), 0, run + " badge must disappear after ending");
    }
    assert.deepEqual(await historicalSnapshots(), snapshotsBefore, "dispatch snapshots preserved");
    await assertNoHistory("T000001-04", {anomaly: true});
    await assertNoHistory("T000001-05");
    await assertNoHistory("T000003-02");
    const endedPlan = await rowInfo(planTaskId);
    assert.equal(endedPlan.number, planTaskId);
    assert.deepEqual(endedPlan.labels, []);
    assert.ok(!/Codex|plan-model|已规划|已派发/.test(endedPlan.text));
    if (process.env.WORKBENCH_BADGE_CLI) {
      for (const id of historicalIds) await assertNoHistory(id);
    }
    assert.ok(await page.locator("#board-view .is-scheduled").count() >= 2, "scheduled entries kept after runs end");
    if (process.env.WORKBENCH_BADGE_CLI) {
      assert.deepEqual((await rowInfo("T000001-11")).dependencies, ["等 -06"]);
    }
    await shot("ended-both");
    // A new round shows only its own identity, model and effort.
    await page.evaluate(() => {
      const run = agentStatsData.agents[0].active_runs.find(item => item.id === "mock-0");
      Object.assign(run, {result: "running", model: "model-C", effort: "medium", started: new Date().toISOString(), last_output_at: new Date().toISOString()});
      renderBoard();
    });
    assert.equal(await badge(0).textContent(), "Codex · model-C (medium) 运行中");
    const fresh = await rowInfo("T000001-04");
    assert.deepEqual(fresh.labels, ["Codex · model-C (medium) 运行中"]);
    assert.ok(!/model-A|已规划|已派发|\d{2}:\d{2}/.test(fresh.text));
    assert.deepEqual(await historicalSnapshots(), snapshotsBefore, "new round does not rewrite snapshots");
    if (process.env.WORKBENCH_BADGE_CLI) {
      await page.setViewportSize({width: 1440, height: 900});
      await page.evaluate(() => writeStored("wb-board-cli-badge", "agent"));
      await page.reload();
      await page.locator("#board-view .task-row").first().waitFor();
      const task = await page.evaluate(() => wb.board.flatMap(card => card.tasks).find(t => t.title === "CLI 规划刷新验证"));
      const request = {project_id: task.project_id, stage: "planning", tasks: [task.id], agent: "codex", accept_directory: true};
      const response = await page.request.post(base + "/api/agent-dispatch", {data: request});
      assert.ok(response.ok(), await response.text());
      const {run_id} = await response.json();
      await page.reload();
      await page.evaluate(() => fetchAgentStats());
      const actual = page.locator(`#board-view .is-cli[data-run="${run_id}"]`);
      await actual.waitFor();
      assert.match(await actual.textContent(), /Codex 运行中/);
      await shot("planning-running");
      await actual.click();
      await page.locator("dialog[open]").waitFor();
      await page.request.post(base + "/api/agent-dispatch/runs/" + run_id + "/stop");
      await page.reload();
      await page.locator("#board-view .task-row").first().waitFor();
      await page.evaluate(() => fetchAgentStats());
      const stoppedRow = await page.evaluate(() => {
        const row = [...document.querySelectorAll("#board-view .task-row")]
          .find(node => node.querySelector(".todo-detail")?.textContent === "CLI 规划刷新验证");
        const meta = row?.querySelector(".todo-meta.task-row-id");
        return {text: (meta?.textContent || "").trim(), markers: row?.querySelectorAll(".task-dispatch-mark").length ?? -1};
      });
      assert.equal(stoppedRow.markers, 0);
      assert.ok(stoppedRow.text.includes("T"), "task number retained after stop: " + stoppedRow.text);
      assert.ok(!/Codex|model-A|已规划|已派发|\d{2}:\d{2}/.test(stoppedRow.text), stoppedRow.text);
      await shot("planning-stopped");
    }
    assert.deepEqual(errors, []);
    console.log("CLI badge browser checks passed");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
