const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const {spawn} = require("node:child_process");
const long = "长标题状态宽度验收".repeat(8);
const extra = [
  ["示例项目 A", "T000001-10", "待规划态宽度验证", "todo", 0],
  ["示例项目 A", "T000001-11", "规划中态宽度验证", "planning", 0],
  ["示例项目 A", "T000001-12", "待确认态宽度验证", "draft", 0],
  ["示例项目 A", "T000001-13", "待执行态宽度验证", "approved", 0],
  ["示例项目 A", "T000001-14", "已派发态宽度验证", "queued", 0],
  ["示例项目 A", "T000001-15", "执行中态宽度验证", "in-progress", 0],
  ["示例项目 A", "T000001-16", "阻塞态宽度验证", "blocked", 0],
  ["示例项目 A", "T000001-17", "待审核态宽度验证", "review", 0],
  ["示例项目 A", "T000001-18", "已完成态宽度验证", "done", 0],
  ["示例项目 A", "T000001-19", "已存档态宽度验证", "done", 0],
  ["示例项目 A", "T000001-20", long, "queued", 0],
  ["示例项目 A", "T000001-21", "短标题", "queued", 0],
];
const extraPy = extra.map(row => "    (" + row.map(value => JSON.stringify(value)).join(", ") + "),").join("\n");
const server = spawn(process.env.BOARD_PYTHON || "python", ["-c", [
  "from pathlib import Path",
  "import sys; sys.path.insert(0, 'tests')",
  "p = Path('tests/demo_fixture.py')",
  "s = p.read_text(encoding='utf-8')",
  "s = s.replace('TASKS = [', " + JSON.stringify("TASKS = [\n" + extraPy) + ")",
  "s = s.replace(r\"archived: \\n---\", r\"archived: {'yes' if identifier == 'T000001-19' else ''}\\n---\")",
  "exec(compile(s,str(p),'exec'),{'__file__':str(p.resolve()),'__name__':'__main__'})",
].join("\n")], {env: {...process.env, WORKBENCH_DEMO_PORT: "18826", PYTHONUTF8: "1"}, windowsHide: true, stdio: "inherit"});
const statuses = [
  ["确认报表配色", "待办", "task-filter-neutral"],
  ["待规划态宽度验证", "待规划", "task-todo"],
  ["规划中态宽度验证", "规划中", "task-planning"],
  ["待确认态宽度验证", "待确认", "task-draft"],
  ["待执行态宽度验证", "待执行", "task-approved"],
  ["已派发态宽度验证", "已派发", "task-queued"],
  ["执行中态宽度验证", "执行中", "task-in-progress"],
  ["阻塞态宽度验证", "阻塞", "task-blocked"],
  ["待审核态宽度验证", "待审核", "task-review"],
  ["已完成态宽度验证", "已完成", "task-done"],
];
const archivedTitle = "已存档态宽度验证";
(async () => {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch("http://127.0.0.1:18826/")).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const browser = await chromium.launch({channel: "msedge"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1});
    await page.addInitScript(() => localStorage.setItem("wb-board-grouping", JSON.stringify("none")));
    await page.goto("http://127.0.0.1:18826/#board");
    await page.locator("#board-view .task-row").first().waitFor();
    if (await page.locator("#board-sidebar").evaluate(node => node.classList.contains("collapsed")))
      await page.locator("#board-sidebar-toggle").click();
    await page.evaluate(() => { wb.boardTaskFilter = []; renderBoard(); });
    await page.getByText(archivedTitle, {exact: true}).waitFor();
    const shot = async (name, width) => {
      if (!process.env.BOARD_SHOTS) return;
      await page.screenshot({path: path.join(process.env.BOARD_SHOTS, name + "-" + width + ".png")});
    };
    const measure = () => page.evaluate(({titles, archivedTitle, longTitle, shortTitle}) => {
      const rows = [...document.querySelectorAll("#board-view .task-row, #board-view .board-todo")];
      const rowByTitle = title => rows.find(row =>
        (row.querySelector(".task-row-title, .todo-title")?.textContent || "").trim() === title);
      const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const info = title => {
        const row = rowByTitle(title);
        if (!row) return {title, missing: true};
        const status = row.querySelector(".task-row-status");
        const pill = status?.querySelector(":scope > .pill");
        const dot = pill?.querySelector("i");
        const pillRect = pill.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(pill);
        const content = range.getBoundingClientRect();
        const detail = row.querySelector(".todo-detail");
        const detailRect = detail.getBoundingClientRect();
        const titleNode = row.querySelector(".task-row-title, .todo-title");
        const titleRect = titleNode.getBoundingClientRect();
        const right = row.querySelector(".task-row-id, .todo-tools");
        const rightRect = right?.getBoundingClientRect() || null;
        const mark = status.querySelector(".task-archived-mark");
        const rowRect = row.getBoundingClientRect();
        const markRect = mark?.getBoundingClientRect();
        const style = getComputedStyle(pill);
        return {
          title, text: pill.textContent.trim(), className: pill.className,
          width: pillRect.width, height: pillRect.height,
          centerDelta: Math.abs((content.left + content.right) / 2 - (pillRect.left + pillRect.right) / 2),
          contentInside: content.left >= pillRect.left - .5 && content.right <= pillRect.right + .5 &&
            content.top >= pillRect.top - .5 && content.bottom <= pillRect.bottom + .5,
          scrollOverflow: pill.scrollWidth > pill.clientWidth + .5,
          nowrap: style.whiteSpace, background: style.backgroundColor,
          dot: !!dot && dot.getBoundingClientRect().width > 0,
          detailLeft: detailRect.left,
          titleRight: titleRect.right, rightLeft: rightRect ? rightRect.left : null,
          mark: mark ? {
            text: mark.textContent.trim(),
            overlapsPill: overlap(markRect, pillRect),
            overlapsTitle: overlap(markRect, titleRect),
            overlapsRight: rightRect ? overlap(markRect, rightRect) : false,
            insideRow: markRect.left >= rowRect.left - .5 && markRect.right <= rowRect.right + .5 &&
              markRect.top >= rowRect.top - .5 && markRect.bottom <= rowRect.bottom + .5,
            rowHeight: rowRect.height,
          } : null,
        };
      };
      return {statuses: titles.map(info), archived: info(archivedTitle),
        long: info(longTitle), short: info(shortTitle)};
    }, {titles: statuses.map(row => row[0]), archivedTitle, longTitle: long, shortTitle: "短标题"});
    const baselineWidth = () => page.evaluate(() => {
      const style = document.createElement("style");
      style.textContent = "#board-view .board-rows .task-row-status > .pill { flex: 0 0 auto !important; width: auto !important; }";
      document.head.append(style);
      const rows = [...document.querySelectorAll("#board-view .task-row, #board-view .board-todo")];
      const row = rows.find(item =>
        (item.querySelector(".task-row-title, .todo-title")?.textContent || "").trim() === "待规划态宽度验证");
      const pill = row?.querySelector(".task-row-status > .pill");
      const value = pill ? pill.getBoundingClientRect().width : NaN;
      style.remove();
      return value;
    });
    for (const width of [1440, 820]) {
      await page.setViewportSize({width, height: 900});
      const target = page.getByText("待规划态宽度验证", {exact: true}).first();
      await target.scrollIntoViewIfNeeded();
      const baseline = await baselineWidth();
      const result = await measure();
      const items = result.statuses;
      for (const [index, [title, label, className]] of statuses.entries()) {
        const item = items[index];
        assert.ok(!item.missing, `${width}px 缺少行：${title}`);
        assert.equal(item.text, label);
        assert.ok(item.className.includes(className), `${label} 缺少配色类 ${className}`);
        assert.ok(!["transparent", "rgba(0, 0, 0, 0)"].includes(item.background), `${label} 底色透明`);
        assert.ok(item.dot, `${label} 缺少圆点`);
        assert.ok(item.nowrap === "nowrap");
        assert.ok(!item.scrollOverflow, `${label} 文字被截断`);
        assert.ok(item.height <= 24, `${label} 文字换行，高度 ${item.height}`);
        assert.ok(item.contentInside, `${label} 内容溢出底框`);
        assert.ok(item.centerDelta <= 1, `${label} 圆点与文字未居中：${item.centerDelta}`);
      }
      const widths = items.map(item => item.width);
      const spread = Math.max(...widths) - Math.min(...widths);
      console.log(width, "baseline", baseline, "pill widths", widths, "spread", spread, "archived", result.archived.width);
      assert.ok(baseline > 0 && baseline < 80, `${width}px 基准宽度异常：${baseline}`);
      for (const item of items)
        assert.ok(Math.abs(item.width - baseline) <= 1,
          `${width}px ${item.text} 宽度 ${item.width} 超出基准 ${baseline}`);
      assert.ok(spread <= 1, `${width}px 标签宽差 ${spread}`);
      assert.ok(Math.max(...widths) < 80, `${width}px 标签仍过宽：${Math.max(...widths)}`);
      assert.ok(Math.abs(result.archived.width - widths[0]) <= 1, "已存档行标签宽度不一致");
      const lefts = items.map(item => item.detailLeft);
      assert.ok(Math.max(...lefts) - Math.min(...lefts) <= 1, `${width}px 标题起点未对齐：${lefts}`);
      const archived = result.archived;
      assert.ok(archived.mark && archived.mark.text === "已存档");
      assert.equal(archived.text, "存档");
      assert.ok(!archived.mark.overlapsPill && !archived.mark.overlapsTitle && !archived.mark.overlapsRight);
      assert.ok(archived.mark.insideRow);
      for (const extraItem of [result.long, result.short]) {
        assert.ok(!extraItem.missing);
        assert.ok(Math.abs(extraItem.width - widths[0]) <= 1, `${width}px 长/短标题行标签宽度不一致`);
        assert.ok(extraItem.titleRight <= extraItem.rightLeft + .5, `${width}px 标题与右侧标记重叠`);
      }
      assert.ok(Math.abs(result.long.detailLeft - lefts[0]) <= 1, `${width}px 长标题行标题起点未对齐`);
      await shot("mixed", width);
    }
    await page.setViewportSize({width: 1440, height: 900});
    const longRow = page.getByText(long, {exact: true}).first().locator("xpath=ancestor::li");
    const shortRow = page.getByText("短标题", {exact: true}).first().locator("xpath=ancestor::li");
    await longRow.locator(".task-row-title").click();
    await page.locator(".task-sticky-title").waitFor();
    assert.equal(await page.locator(".task-sticky-title").textContent(), long);
    await page.locator(".task-close-btn").click();
    await shot("long-title", 1440);
    const beforeOrder = await page.locator("#board-view .task-row .task-row-title").evaluateAll(nodes => nodes.map(node => node.textContent.trim()));
    const source = page.getByText("待执行态宽度验证", {exact: true}).first().locator("xpath=ancestor::li");
    const target = page.getByText("待规划态宽度验证", {exact: true}).first().locator("xpath=ancestor::li");
    const pillBox = await source.locator(".task-row-status .pill").boundingBox();
    const targetBox = await target.boundingBox();
    await page.mouse.move(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(pillBox.x + pillBox.width / 2 + 12, pillBox.y + pillBox.height / 2 + 12, {steps: 4});
    await page.mouse.move(targetBox.x + 40, targetBox.y + targetBox.height - 4, {steps: 8});
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已保存任务顺序"));
    await page.waitForTimeout(200);
    assert.ok(await shortRow.count() === 1);
    console.log("before", beforeOrder.length, "Board status width regression passed");
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => server.kill());
