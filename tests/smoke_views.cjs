const {chromium}=require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert=require("node:assert/strict");
const {dirname, join}=require("node:path");

async function assertStyledButtons(page) {
  const defaults = await page.locator("button:visible").evaluateAll(buttons =>
    buttons.flatMap(button => {
      const style = getComputedStyle(button);
      const browserDefault = [style.borderTopStyle, style.borderRightStyle,
        style.borderBottomStyle, style.borderLeftStyle].includes("outset") ||
        ["buttonface", "rgb(239, 239, 239)"].includes(style.backgroundColor.toLowerCase());
      return browserDefault ? [{text: button.textContent.trim() || button.getAttribute("aria-label"),
        class: button.className}] : [];
    }));
  assert.deepEqual(defaults, [], "Buttons with browser defaults: " + JSON.stringify(defaults));
}

const views = {
  home:"今天",board:"项目看板",projects:"项目管理",calendar:"日历",
  todo:"待办",contacts:"联系人",workload:"工作量",
};

async function captureWorkload(browser, url, folder) {
  const context = await browser.newContext({viewport:{width:1440, height:1000}, deviceScaleFactor:2});
  const page = await context.newPage();
  try {
    const today = new Intl.DateTimeFormat("sv-SE", {timeZone:"Asia/Shanghai"}).format(new Date());
    const rows = [];
    for (let offset = 0; offset < 354; offset++) {
      const sample = Math.imul(offset + 1, 0x9e3779b1) >>> 0;
      if (offset && ((sample ^ (sample >>> 17)) >>> 0) % 29 > 16) continue;
      const date = new Date(Date.parse(today) - offset * 86400000).toISOString().slice(0, 10);
      for (let i = 0; i < 1 + (offset ? (sample >>> 16) % 7 : 0); i++) {
        const kind = offset === 0 ? "task" : ["task", "event", "todo"][i % 3];
        rows.push({id:offset + "-" + i, date, time:date + "T08:00:00+08:00", kind,
          title:["整理实验记录", "每周研究例会", "复核测量数据"][i % 3],
          project_id:"demo", project_name:"隔离验收项目"});
      }
    }
    await page.route("**/api/workload?**", route => {
      const query = new URL(route.request().url()).searchParams;
      return route.fulfill({json:{entries:rows.filter(row => row.date >= query.get("start") && row.date <= query.get("end")),
        years:[...new Set(rows.map(row => Number(row.date.slice(0,4))))].sort((a,b) => b-a)}});
    });
    await page.goto(url + "/#workload");
    const day = page.locator('.workload-day[data-day="' + today + '"]');
    await day.waitFor();
    const todayWidth = await day.evaluate(node => node.offsetWidth);
    assert.ok(todayWidth >= 18 && todayWidth <= 20, "Day cells are about 20px: " + todayWidth);
    await checkWorkloadDayGrid(page, rows);
    await page.screenshot({path:join(folder, "day-light.png"), fullPage:true});
    await page.emulateMedia({colorScheme:"dark"});
    assert.equal(await day.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(3, 58, 22)");
    await page.screenshot({path:join(folder, "day-dark.png"), fullPage:true});
    await page.emulateMedia({colorScheme:"light"});
    await day.click();
    await page.locator(".workload-selection").waitFor();
    assert.equal(await page.locator(".workload-entry").count(), 1);
    await page.screenshot({path:join(folder, "selected-day.png"), fullPage:true});
    await page.getByRole("button", {name:"清除日期选择"}).click();
    await page.getByRole("button", {name:"显示更多"}).click();
    assert.equal(await page.locator(".workload-month").count(), 2);
    await page.getByRole("button", {name:"周", exact:true}).click();
    await page.locator(".workload-column").first().waitFor();
    await checkWorkloadBarCounts(page);
    await page.screenshot({path:join(folder, "week.png"), fullPage:true});
    await page.getByRole("button", {name:"月", exact:true}).click();
    await page.locator(".workload-column").first().waitFor();
    await checkWorkloadBarCounts(page);
    await page.screenshot({path:join(folder, "month.png"), fullPage:true});
    await page.locator(".workload-years button").last().click();
    await page.locator(".workload-chart h2").filter({hasText:/年共/}).waitFor();
    await page.setViewportSize({width:430, height:900});
    await page.getByRole("button", {name:"最近一年", exact:true}).click();
    await page.getByRole("button", {name:"天", exact:true}).click();
    await day.waitFor();
    await page.waitForFunction(() => {
      const scroll = document.querySelector(".workload-scroll");
      const day = scroll.querySelector(".workload-day");
      return day.offsetWidth === 18 && scroll.scrollLeft > 0 && scroll.scrollLeft + scroll.clientWidth >= scroll.scrollWidth - 1;
    });
  } finally {
    await context.close();
  }
}

// Each day column starts on Monday (grid row 2); cells with records show their count.
async function checkWorkloadDayGrid(page, rows = null) {
  const cells = await page.locator(".workload-day[data-day]").evaluateAll(nodes => nodes.map(node =>
    ({day: node.dataset.day, row: getComputedStyle(node).gridRowStart, text: node.textContent, label: node.getAttribute("aria-label")})));
  assert.ok(cells.length > 300, "Day grid has a year of cells");
  for (const cell of cells) {
    const weekday = new Date(cell.day + "T00:00Z").getUTCDay();
    assert.equal(Number(cell.row), (weekday + 6) % 7 + 2, cell.day + " sits in its weekday row");
    const count = Number(/· (\d+) 项$/.exec(cell.label)?.[1] || 0);
    assert.equal(cell.text, count >= 100 ? "99+" : count ? String(count) : "", cell.day + " shows its count");
  }
  assert.ok(cells.some(cell => cell.row === "2" && new Date(cell.day + "T00:00Z").getUTCDay() === 1), "Mondays are in the first row");
  if (rows) {
    const today = cells.at(-1);
    assert.equal(today.text, String(rows.filter(row => row.date === today.day).length));
  }
  const labels = await page.locator(".workload-weekday").evaluateAll(nodes =>
    nodes.map(node => [node.textContent, getComputedStyle(node).gridRowStart]));
  assert.deepEqual(labels, [["一", "2"], ["三", "4"], ["五", "6"], ["日", "8"]]);
}

async function checkWorkloadBarCounts(page) {
  const columns = await page.locator(".workload-column").evaluateAll(nodes => nodes.map(node => {
    const count = node.querySelector(".workload-bar-count");
    const bar = node.querySelector(".workload-bar").getBoundingClientRect();
    const top = count?.getBoundingClientRect();
    const own = node.getBoundingClientRect();
    return {label: node.getAttribute("aria-label"), text: count?.textContent ?? "", inside: !top || top.top >= bar.top - 0.5,
      fits: bar.width <= own.width + 0.5};
  }));
  assert.ok(columns.some(column => column.text), "Some bars show a total");
  for (const column of columns) {
    const count = Number(/· (\d+) 项$/.exec(column.label)?.[1] || 0);
    assert.equal(column.text, count ? String(count) : "", column.label);
    assert.ok(column.inside, "Bar total is not clipped: " + column.label);
    assert.ok(column.fits, "Bar stays within its column: " + column.label);
  }
}

async function verifyDragScroll(browser, url) {
  const context = await browser.newContext({viewport: {width: 1200, height: 720}});
  const page = await context.newPage();
  try {
    await context.addInitScript(() =>
      localStorage.setItem("wb-board-project-filter", JSON.stringify(["active", "dormant"])));
    await page.goto(url + "/#board");
    const choosePopup = async (name, value) => {
      await page.getByRole("button", {name:new RegExp("^" + name + "：")}).click();
      await page.getByRole("option", {name:value, exact:true}).click();
    };
    await choosePopup("项目分组", "按来源目录");
    const groups = page.locator(".board-group");
    await groups.nth(24).waitFor({state: "attached"});
    assert.ok(await page.evaluate(() => document.scrollingElement.scrollHeight > innerHeight * 2));
    const projectCount = await groups.locator(".project-card").count();
    const order = () => groups.locator(".board-group-path").allTextContents();
    const before = await order();
    const handle = await groups.first().locator(".group-handle").boundingBox();
    const startX = handle.x + handle.width / 2;
    const startY = handle.y + handle.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 12, startY + 12, {steps: 5});
    await page.locator(".board-group.dragging").waitFor();
    const position = await page.evaluate(() => scrollY);
    await page.mouse.move(startX + 45, 708, {steps: 10});
    await page.mouse.move(startX + 46, 708);
    await page.waitForFunction(y => scrollY > y + 720, position);
    const highlighted = page.locator(".board-group:is(.drop-before, .drop-after)");
    await highlighted.waitFor();
    const screenshots = process.env.WORKBENCH_DRAG_SCREENSHOTS;
    if (screenshots) await page.screenshot({path: join(screenshots, "drag-scroll.png")});
    // Move into a visible group so the browser receives a native dragover at the new drop point.
    const drop = await page.waitForFunction(() => {
      const candidates = [...document.querySelectorAll(".board-group .board-group-title")].slice(3);
      const target = candidates.map(node => node.getBoundingClientRect())
        .find(rect => rect.top > 180 && rect.bottom < innerHeight - 80);
      return target ? {x:target.left + 60, y:target.top + target.height / 2} : null;
    });
    const dropPoint = await drop.jsonValue();
    await page.mouse.move(dropPoint.x, dropPoint.y);
    await page.mouse.move(dropPoint.x + 1, dropPoint.y);
    await page.waitForFunction(({x, y}) =>
      document.elementFromPoint(x + 1, y)?.closest(".board-group:is(.drop-before, .drop-after)"),
      dropPoint);
    const saved = page.waitForResponse(response =>
      response.url().endsWith("/api/board/layout") && response.request().method() === "PUT" && response.ok());
    await page.mouse.up();
    const layout = await (await saved).json();
    assert.ok(layout.group_order.indexOf(before[0]) > 1);
    await page.reload();
    await groups.nth(24).waitFor({state: "attached"});
    assert.deepEqual(await order(), layout.group_order);
    console.log("source groups: native drag scrolled over one viewport and saved the new order");
    const first = groups.first();
    const title = first.locator(".board-group-title");
    const toggle = title.locator(".board-item-group-toggle");
    await toggle.click();
    await first.locator(".project-card").waitFor({state: "hidden"});
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await page.reload();
    await groups.nth(24).waitFor({state: "attached"});
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await first.locator(".project-card").count(), 0);
    await groups.nth(1).locator(".project-card").waitFor();
    const collapseScreenshots = process.env.WORKBENCH_COLLAPSE_SCREENSHOTS;
    if (collapseScreenshots) await page.screenshot({path: join(collapseScreenshots, "project-groups-collapse.png")});

    await title.click({button: "right"});
    await page.getByText("展开全部分组", {exact: true}).click();
    assert.equal(await groups.locator(".project-card").count(), projectCount);
    await choosePopup("折叠选项", "折叠全部分组");
    assert.equal(await groups.locator(".project-card").count(), 0);
    const collapsedOrder = await order();
    const target = groups.nth(2);
    const targetBox = await target.boundingBox();
    const reordered = page.waitForResponse(response =>
      response.url().endsWith("/api/board/layout") && response.request().method() === "PUT" && response.ok());
    await first.locator(".group-handle").dragTo(target, {targetPosition: {x: 100, y: targetBox.height - 2}});
    const reorderedLayout = await (await reordered).json();
    assert.equal(reorderedLayout.group_order[2], collapsedOrder[0]);
    await page.reload();
    await groups.nth(24).waitFor({state: "attached"});
    assert.deepEqual(await order(), reorderedLayout.group_order);
    assert.equal(await groups.locator(".project-card").count(), 0);
    await choosePopup("折叠选项", "全部展开");
    assert.equal(await groups.locator(".project-card").count(), projectCount);

    await choosePopup("项目分组", "按任务状态");
    const statusGroups = page.locator(".board-cross-group");
    await statusGroups.nth(1).waitFor();
    await statusGroups.first().locator(".board-group-title").click({position: {x: 400, y: 12}});
    assert.equal(await statusGroups.first().locator(".board-item-group-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(await statusGroups.first().locator(":scope > li").count(), 1);
    await choosePopup("折叠选项", "折叠全部分组");
    const firstStatus = await statusGroups.first().getAttribute("aria-label");
    const secondStatus = statusGroups.nth(1);
    const statusBox = await secondStatus.boundingBox();
    await statusGroups.first().locator(".group-handle").dragTo(secondStatus,
      {targetPosition: {x: 100, y: statusBox.height - 2}});
    assert.equal(await statusGroups.nth(1).getAttribute("aria-label"), firstStatus);
    await page.reload();
    await statusGroups.nth(1).waitFor();
    assert.equal(await statusGroups.nth(1).getAttribute("aria-label"), firstStatus);
    assert.equal(await statusGroups.first().locator(".board-item-group-toggle").getAttribute("aria-expanded"), "false");
    await choosePopup("折叠选项", "展开全部分组");
    assert.ok(await statusGroups.first().locator(":scope > li").count() > 1);
    console.log("source and status groups: collapse, refresh, expand all and reorder while collapsed");
  } finally {
    await context.close();
  }
}

async function checkTodoSelection(page, url, folder) {
  const projectInfo = await page.request.get(url + "/api/projects?activity=false");
  const {projects} = await projectInfo.json();
  const project = projects.find(entry => entry.source === "Smoke" && entry.name === "smoke");
  assert.ok(project, "Missing isolated project");
  if (project.status !== "active") {
    const activated = await page.request.post(url + "/api/projects", {data: {ids: [project.id], status: "active"}});
    assert.ok(activated.ok(), await activated.text());
  }
  const titles = ["批量选择 01", "批量选择 02", "批量选择 03"];
  const seeded = [];
  for (const title of titles) {
    const response = await page.request.post(url + "/api/items", {data: {kind: "todo", title}});
    assert.ok(response.ok(), await response.text());
    seeded.push(await response.json());
  }
  await page.reload();
  const search = page.locator("#filter-text");
  await search.fill("批量选择");
  const rows = page.locator("#todo-items .outlook-list-row");
  await rows.nth(2).waitFor();
  const toolbar = page.locator("#todo-selection");
  await rows.nth(0).getByRole("button").click({modifiers: ["Control"]});
  await rows.nth(1).getByRole("button").click({modifiers: ["Control"]});
  assert.equal(await toolbar.getByRole("status").textContent(), "已选 2 条");
  await rows.nth(1).click({button: "right"});
  await page.getByRole("menuitem", {name: "移到项目待办"}).waitFor();
  await page.keyboard.press("Escape");
  await toolbar.waitFor({state: "hidden"});
  const first = await rows.nth(0).boundingBox();
  const last = await rows.nth(2).boundingBox();
  await page.mouse.move(first.x + first.width - 4, first.y + 4);
  await page.mouse.down();
  await page.mouse.move(last.x + last.width - 30, last.y + last.height - 4, {steps: 8});
  await page.locator(".task-marquee").waitFor();
  await page.mouse.up();
  assert.equal(await toolbar.getByRole("status").textContent(), "已选 3 条");
  await assertStyledButtons(page);
  if (folder) await page.screenshot({path: join(folder, "todo-selection.png"), fullPage: true});
  await toolbar.getByRole("button", {name: "移到项目待办"}).click();
  const dialog = page.locator("#dialog");
  await dialog.getByText(titles.join("、"), {exact: true}).waitFor();
  const destination = dialog.getByRole("radiogroup", {name:"目标项目"}).locator(`input[value="${project.id}"]`);
  await destination.check();
  assert.equal(await destination.locator("xpath=..").locator("small").textContent(), project.path);
  await assertStyledButtons(page);
  await dialog.getByRole("button", {name: "移动 3 条"}).click();
  await dialog.waitFor({state: "hidden"});
  const state = await (await page.request.get(url + "/api/state")).json();
  for (const item of seeded) {
    assert.equal(state.items.find(row => row.local_id === item.local_id).status, "completed");
  }
  const markdown = require("node:fs").readFileSync(
    join(project.path, ".workbench", "todos.md"), "utf8");
  for (const title of titles) assert.ok(markdown.includes(title), title);
  await search.fill(titles[1]);
  await toolbar.getByText("已选 1 条", {exact: true}).waitFor();
  assert.equal(await toolbar.getByRole("button", {name: "移到项目待办"}).count(), 0);
  const moved = await (await page.request.get(url + "/api/project-todos?status=open")).json();
  assert.equal(moved.todos.filter(todo => todo.project_id === project.id && todo.title === titles[1]).length, 1);
  await page.keyboard.press("Escape");
  await toolbar.waitFor({state: "hidden"});

  for (let index = 1; index <= 31; index++) {
    const title = "待办翻页 " + String(index).padStart(2, "0");
    const response = await page.request.post(url + "/api/items", {data: {kind: "todo", title}});
    assert.ok(response.ok(), await response.text());
  }
  await page.reload();
  await search.fill("待办翻页");
  await rows.nth(1).getByRole("button").click({modifiers: ["Control"]});
  await rows.nth(3).getByRole("button").click({modifiers: ["Shift"]});
  await toolbar.getByText("已选 3 条", {exact: true}).waitFor();
  await page.getByRole("button", {name: "下一页"}).click();
  await toolbar.getByText("已选 3 条", {exact: true}).waitFor();
  await rows.first().getByRole("button").click({modifiers: ["Control"]});
  await toolbar.getByText("已选 4 条", {exact: true}).waitFor();
  await search.fill("待办翻页 31");
  await toolbar.getByText("已选 1 条", {exact: true}).waitFor();
  await page.keyboard.press("Escape");
  await search.fill("");
}

async function verifyCalendarRecords(browser, url, folder) {
  const context = await browser.newContext({viewport: {width: 1280, height: 840}});
  await context.addInitScript(() => localStorage.setItem("wb-board-task-filter", JSON.stringify(["done"])));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const dialog = page.locator("#dialog");
  const report = async name => {
    if (folder) await page.screenshot({path: join(folder, name + ".png"), animations: "disabled"});
  };
  const rows = page.locator("#todo-items .outlook-list-row");
  const first = rows.filter({hasText: "校对实验方案"});
  const second = rows.filter({hasText: "备份原始读数"});
  const state = async () => (await page.request.get(url + "/api/state")).json();
  const undo = async () => {
    const response = await page.request.post(url + "/api/undo");
    assert.ok(response.ok(), await response.text());
    await page.reload();
  };
  const open = async row => {
    await row.click({button: "right"});
    await page.getByRole("menuitem", {name: "加入日历…"}).click();
    await dialog.getByRole("button", {name: "确认写入"}).waitFor();
    await dialog.locator(".calendar-record-fields").first().waitFor();
  };
  const confirm = async () => {
    await dialog.getByRole("button", {name: "确认写入"}).click();
    await dialog.waitFor({state: "hidden"});
  };
  try {
    await page.goto(url + "/#todo");
    await open(first);
    await report("create");
    await confirm();
    await first.getByText("已记入", {exact: true}).waitFor();
    await report("recorded");
    assert.ok((await state()).items.some(item => item.kind === "event" && item.title === "校对实验方案"));
    await undo();

    await first.getByRole("button", {name: "校对实验方案"}).click({modifiers: ["Control"]});
    await second.getByRole("button", {name: "备份原始读数"}).click({modifiers: ["Control"]});
    await page.locator("#todo-selection").getByRole("button", {name: "加入日历…"}).click();
    await dialog.getByRole("button", {name: "合成一条日程"}).click();
    await dialog.getByRole("textbox", {name: "标题"}).waitFor();
    await report("combine");
    await confirm();
    const combined = Object.values((await state()).calendar_records);
    assert.equal(combined.length, 2);
    assert.equal(new Set(combined.map(item => item.event_id)).size, 1);
    await undo();

    await open(first);
    await dialog.getByRole("button", {name: "并入已有日程"}).click();
    await dialog.getByRole("radio", {name: /校对实验方案会议/}).check();
    await report("merge");
    await confirm();
    const event = (await state()).items.find(item => item.title === "校对实验方案会议");
    assert.match(event.notes, /✓ 完成：校对实验方案（待办）/);
    await undo();

    const {projects} = await (await page.request.get(url + "/api/projects?activity=false")).json();
    const project = projects.find(entry => entry.source === "Smoke" && entry.name === "smoke");
    const activated = await page.request.post(url + "/api/projects", {data: {ids: [project.id], status: "active"}});
    assert.ok(activated.ok(), await activated.text());
    await page.locator('.nav[data-view="board"]').click();
    assert.equal(await page.locator("#board-toggle-status").count(), 0);
    const task = page.locator("#board-view .task-row").filter({hasText: "归档样品材料"});
    const other = page.locator("#board-view .task-row").filter({hasText: "复核样品编号"});
    await open(task);
    await report("board");
    await dialog.getByRole("button", {name: "取消"}).click();
    await dialog.waitFor({state: "hidden"});
    await page.keyboard.press("Escape");
    await task.locator(".todo-detail").click({modifiers: ["Control"]});
    await other.locator(".todo-detail").click({modifiers: ["Control"]});
    await other.click({button: "right"});
    await page.getByRole("menuitem", {name: "加入日历…"}).click();
    await dialog.locator(".calendar-record-fields").first().waitFor();
    await report("board-batch");
    await dialog.getByRole("button", {name: "确认写入"}).click();
    await dialog.waitFor({state: "hidden"});
    await task.getByText("已记入", {exact: true}).waitFor();
    await report("board-recorded");
    await undo();
    assert.deepEqual(errors, []);
    console.log("Calendar record workflows OK");
  } finally {
    await context.close();
  }
}

async function verifyCalendarSuggestions(browser, url, folder) {
  const context = await browser.newContext({viewport: {width: 1280, height: 900}});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const dialog = page.locator("#dialog");
  const entry = page.locator("#todo-calendar-suggest");
  const count = entry.locator(".calendar-suggest-count");
  const skippedTitle = "备份原始读数";
  const mergeTitle = "校对实验方案";
  const report = async name => {
    if (folder) await page.screenshot({path: join(folder, name + ".png"), animations: "disabled"});
  };
  const assertCount = expected => count.getByText(String(expected), {exact: true}).waitFor();
  const open = async () => {
    await entry.click();
    await dialog.getByRole("heading", {name: "整理到日历"}).waitFor();
  };
  try {
    await page.goto(url + "/#todo");
    await assertCount(4);
    await open();
    for (const name of ["并入已有", "合成", "新建"]) {
      await dialog.getByRole("heading", {name, exact: true}).waitFor();
    }
    assert.equal(await dialog.getByRole("checkbox", {checked: true}).count(), 0);
    assert.equal(await dialog.getByRole("button", {name: "写入日历（0）"}).isDisabled(), true);
    const toolbar = dialog.locator(".calendar-suggest-options");
    const firstGroup = dialog.getByRole("heading", {name: "并入已有", exact: true});
    for (const width of [1280, 390]) {
      await page.setViewportSize({width, height: 900});
      const tools = await toolbar.boundingBox();
      const group = await firstGroup.boundingBox();
      assert.ok(tools.y + tools.height <= group.y);
      if (width === 1280) assert.equal(await dialog.evaluate(node => node.offsetWidth), 1080);
    }
    await page.setViewportSize({width: 1280, height: 900});
    assert.ok((await dialog.locator(".ios-row-main").first().boundingBox()).height < 48);
    await report("suggestions-compact");
    await assertStyledButtons(page);
    const row = dialog.locator(".calendar-suggest-row").filter({has: page.getByRole("button", {name: "调整 " + mergeTitle})});
    await row.getByRole("button", {name: "调整 " + mergeTitle}).click();
    await row.getByRole("button", {name: "每条新建一条日程"}).click();
    await row.getByRole("textbox", {name: "标题"}).waitFor();
    await report("adjust");
    await row.getByRole("button", {name: "并入已有日程"}).click();
    await row.getByRole("radio", {name: /校对实验方案会议/}).check();
    await row.getByRole("button", {name: "应用修改"}).click();
    await dialog.getByRole("heading", {name: "合成", exact: true}).locator("..").getByRole("button", {name: "全选", exact: true}).click();
    await dialog.getByRole("status").getByText("已选 3 条", {exact: true}).waitFor();
    const write = dialog.getByRole("button", {name: "写入日历（3）"});
    await write.click();
    await dialog.getByRole("button", {name: "写入日历（0）"}).waitFor();
    await assertCount(1);
    const saved = Object.values((await (await page.request.get(url + "/api/state")).json()).calendar_records);
    assert.deepEqual(saved.map(row => row.method).sort(), ["combined", "combined", "merged"]);

    const skipped = dialog.locator(".calendar-suggest-row").filter({hasText: skippedTitle});
    await skipped.hover();
    const ignore = skipped.getByRole("button", {name: "忽略 " + skippedTitle});
    assert.equal(await ignore.evaluate(node => getComputedStyle(node.parentElement).opacity), "1");
    await ignore.click();
    await dialog.getByText("最近 14 天的已完成事项都已记入日历").waitFor();
    await page.reload();
    await open();
    await dialog.getByText("已忽略（1）").click();
    await report("ignored");
    await dialog.getByRole("button", {name: "恢复 " + skippedTitle}).click();
    await dialog.getByRole("checkbox", {name: "选择 " + skippedTitle}).waitFor();
    await dialog.getByRole("button", {name: "完成", exact: true}).click();
    await assertCount(1);

    await page.locator('.nav[data-view="board"]').click();
    assert.equal(await page.locator("#board-toggle-status").count(), 0);
    await page.locator("#board-calendar-suggest .calendar-suggest-count").getByText("1", {exact: true}).waitFor();
    await report("board-entry");
    await page.locator("#board-calendar-suggest").click();
    await dialog.getByRole("checkbox", {name: "选择 " + skippedTitle}).waitFor();
    const undone = await page.request.post(url + "/api/undo");
    assert.ok(undone.ok(), await undone.text());
    assert.deepEqual(errors, []);
    console.log("Calendar suggestion workflows OK");
  } finally {
    await context.close();
  }
}

async function until(check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

async function checkReviewSettings(page, folder) {
  await page.goto("/#projects");
  const row = page.getByRole("row").filter({has: page.getByText("smoke", {exact: true})});
  await row.getByText("smoke", {exact: true}).click();
  const settings = page.getByRole("button", {name: "审核设置…", exact: true});
  await settings.click();
  const dialog = page.getByRole("dialog", {name: /审核设置/});
  const command = dialog.getByLabel(/重启命令/);
  const restart = "powershell.exe\n-NoProfile\n-ExecutionPolicy\nBypass\n-File\nreview-fixture.ps1";
  await command.fill(restart);
  await page.screenshot({path: join(folder, "review-settings.png")});
  await dialog.getByRole("button", {name: "保存", exact: true}).click();
  await dialog.waitFor({state: "hidden"});
  await settings.click();
  assert.equal(await command.inputValue(), restart);
  await dialog.getByRole("button", {name: "取消", exact: true}).click();
}

async function checkReview(browser, url, folder) {
  const page = await browser.newPage({baseURL: url, viewport: {width: 1740, height: 960}});
  const launchFolder = process.env.WORKBENCH_REVIEW_LAUNCH_SCREENSHOTS;
  try {
    if (launchFolder) {
      const settingsPage = await browser.newPage({baseURL: url, viewport: {width: 1740, height: 960}});
      try {
        await checkReviewSettings(settingsPage, launchFolder);
      } finally {
        await settingsPage.close();
      }
    }
    await page.addInitScript(() =>
      localStorage.setItem("wb-board-project-filter", JSON.stringify(["active", "dormant"])));
    await page.goto(url + "/#board");
    assert.equal(await page.locator("#board-toggle-status").count(), 0);
    const card = page.locator(".task-row").filter({hasText: "审核交付示例"});
    await card.click();
    const panel = page.locator(".task-panel");
    await panel.getByRole("button", {name: "审核通过", exact: true}).waitFor();
    assert.equal(await panel.getByRole("button", {name: /开始审核|结束审核/}).count(), 0);
    assert.equal(await page.getByText("正审核", {exact: true}).count(), 0);
    assert.match(await panel.locator("button.primary").first().textContent(), /审核通过/);
    if (!folder) return;
    const dialog = page.locator("#confirm-dialog");
    const {projects} = await (await page.request.get(url + "/api/projects?activity=false")).json();
    const project = projects.find(entry => entry.name === "smoke");
    await panel.getByRole("button", {name: "打开交付仓库", exact: true}).waitFor();
    await panel.getByText(/交付：agent\/demo-review@/).waitFor();
    await page.screenshot({path: join(folder, "review-detail.png")});
    await card.click();
    await page.screenshot({path: join(folder, "board-sidebar.png")});
    await card.click();
    // 审核通过 only sets the status (the delivery is already on main): no confirmation, the toast names the commit.
    await panel.getByRole("button", {name: "审核通过", exact: true}).click();
    await page.locator("#toast").getByText(/T261205-99 已审核通过/).waitFor();
    assert.equal(await dialog.isVisible(), false);
    await page.screenshot({path: join(folder, "merge-toast.png")});
    const taskOf = async id => (await (await page.request.get(url + "/api/tasks?project=" + project.id)).json())
      .tasks.find(task => task.id === id);
    await until(async () => (await taskOf("T261205-99"))?.status === "done");
    const git = (...args) => require("node:child_process").execFileSync("git", ["-C", project.path, ...args],
      {encoding: "utf8"}).trim();
        // 清理已合并分支: the preview lists the merged branch, one confirmation deletes it.
    const projectsPage = await browser.newPage({baseURL: url, viewport: {width: 1740, height: 960}});
    try {
      await projectsPage.goto(url + "/#projects");
      await projectsPage.getByRole("row").filter({has: projectsPage.getByText("smoke", {exact: true})})
        .getByText("smoke", {exact: true}).click();
      await projectsPage.getByRole("button", {name: "清理已合并分支…", exact: true}).click();
      const cleanup = projectsPage.getByRole("dialog", {name: /清理已合并分支/});
      await cleanup.getByText(/agent\/old-merged [0-9a-f]{7}/).waitFor();
      await projectsPage.screenshot({path: join(folder, "branch-cleanup.png")});
      await cleanup.getByRole("button", {name: /^删除 \d+ 项$/}).click();
      await projectsPage.locator("#toast").getByText(/已删除 \d+ 个分支/).waitFor();
      assert.equal(git("branch", "--list", "agent/old-merged"), "");
    } finally {
      await projectsPage.close();
    }
    // Even a delivery that is not on main is approved at once: 审核通过 only sets the status.
    const other = page.locator(".task-row").filter({hasText: "冲突交付示例"});
    await other.click();
    await panel.getByRole("button", {name: "审核通过", exact: true}).click();
    await until(async () => (await taskOf("T261205-98"))?.status === "done");
    assert.equal(git("branch", "--show-current"), "main");
    const rows = ["批量示例 A", "批量示例 B"].map(title => page.locator(".task-row").filter({hasText: title}));
    for (const row of rows) await row.locator(".board-choice").check();
    const selection = page.locator("#board-selection");
    await selection.getByRole("button", {name: "审核通过（2）", exact: true}).waitFor();
    assert.equal(await selection.getByRole("button", {name: /组合审核/}).count(), 0);
    await rows[0].locator(".task-row-title").click({button: "right"});
    await page.locator(".context-menu").getByRole("menuitem", {name: "审核通过（2）", exact: true}).waitFor();
    await page.screenshot({path: join(folder, "batch-review.png")});
    await page.locator(".context-menu").getByRole("menuitem", {name: "审核通过（2）", exact: true}).click();
    await page.locator("#toast").getByText(/已审核通过 2 项/).waitFor();
    await until(async () => (await taskOf("T261205-97"))?.status === "done");
    assert.equal(git("branch", "--show-current"), "main");
    // No pending-release count and no publish action on the board.
    git("branch", "dev", "main~1");
    git("branch", "feat", "main");
    const settingsPath = url + "/api/projects/" + encodeURIComponent(project.id) + "/review-settings";
    const current = await (await page.request.get(settingsPath)).json();
    assert.ok((await page.request.put(settingsPath, {data: {...current, merge_branch: "feat", release_branch: "dev"}})).ok());
    const boardPage = await browser.newPage({baseURL: url, viewport: {width: 1740, height: 960}});
    try {
      await boardPage.addInitScript(() =>
        localStorage.setItem("wb-board-project-filter", JSON.stringify(["active", "dormant"])));
      await boardPage.goto(url + "/#board");
      const head = boardPage.locator(".project-head").filter({has: boardPage.getByText("smoke", {exact: true})});
      await head.waitFor();
      assert.equal(await head.locator(".project-release").count(), 0);
      assert.equal(await head.getByText(/待发布/).count(), 0);
      await assertStyledButtons(boardPage);
      if (folder) await boardPage.screenshot({path: join(folder, "board-no-release.png")});
      await head.locator(".project-path").click({button: "right"});
      const menu = boardPage.locator(".context-menu");
      await menu.getByText("审核设置…", {exact: true}).waitFor();
      assert.equal(await menu.getByText(/发布/).count(), 0);
      if (folder) {
        await menu.evaluate(node => Promise.all(node.getAnimations({subtree: true}).map(item => item.finished)));
        await boardPage.screenshot({path: join(folder, "board-release-menu.png")});
      }
    } finally {
      await boardPage.close();
    }
  } finally {
    await page.close();
  }
}

// Top tabs: drag 日历 before 今天, reopen "/" on 日历, then 恢复默认顺序 from the right-click menu.
async function checkNavOrder(browser, url, folder) {
  const context = await browser.newContext({viewport: {width: 1740, height: 960}});
  const page = await context.newPage();
  const tabs = () => page.locator(".masthead nav .nav").allTextContents();
  const tab = name => page.locator(".masthead nav .nav", {hasText: name});
  try {
    await page.goto(url + "/");
    await page.locator("#home-view").waitFor();
    assert.equal((await tabs())[0], "今天");
    await tab("日历").dragTo(tab("今天"), {targetPosition: {x: 4, y: 10}});
    assert.deepEqual((await tabs()).slice(0, 3), ["日历", "今天", "项目看板"]);
    await page.locator("#toast").getByText("打开页面时默认进入「日历」").waitFor();
    await tab("工作量").dragTo(tab("项目看板"), {targetPosition: {x: 60, y: 10}});
    assert.deepEqual((await tabs()).slice(0, 4), ["日历", "今天", "项目看板", "工作量"]);
    await page.goto(url + "/");
    await page.waitForFunction(() => location.hash === "#calendar");
    assert.equal(await page.locator(".nav.active").textContent(), "日历");
    await page.mouse.move(900, 600);
    if (folder) await page.screenshot({path: join(folder, "nav-order.png"), clip: {x: 0, y: 0, width: 1740, height: 120}});
    await page.goto(url + "/?check=nav-order#board"); // Force a navigation with an explicit initial view.
    await page.locator("#board-view").waitFor();
    assert.equal(await page.locator(".nav.active").textContent(), "项目看板");
    await tab("项目管理").click({button: "right"});
    await page.locator(".context-menu").getByText("自定义标签页…").click();
    const customize = page.getByRole("dialog", {name:"自定义标签页"});
    const projectRow = customize.locator(".nav-customize-row").filter({hasText:"项目管理"});
    const up = projectRow.getByRole("button", {name:"↑"});
    const projectIndex = (await tabs()).indexOf("项目管理");
    for (let i=0; i<projectIndex; i++) await up.click();
    assert.equal(await up.isDisabled(), true);
    await customize.getByRole("button", {name:"保存", exact:true}).click();
    assert.equal((await tabs())[0], "项目管理");
    await tab("今天").click({button: "right"});
    await page.locator(".context-menu").getByText("恢复默认显示和顺序").click();
    assert.deepEqual(await tabs(), ["今天", "项目看板", "项目管理", "日历", "待办", "联系人", "工作量", "配置"]);
    assert.equal(await page.evaluate(() => localStorage.getItem("wb-nav-order")), null);
    await page.goto(url + "/");
    await page.waitForFunction(() => location.hash === "#home");
  } finally {
    await context.close();
  }
}

async function verifyBoardTodoSave(browser, url, screenshot) {
  const page = await browser.newPage({baseURL: url, viewport: {width: 1360, height: 900}});
  try {
    const {projects} = await (await page.request.get("/api/projects")).json();
    const project = projects.find(item => item.name === "smoke");
    const activated = await page.request.post("/api/projects", {data: {ids: [project.id], status: "active"}});
    assert.ok(activated.ok(), await activated.text());
    await page.goto("/#board");
    const draft = page.getByRole("textbox", {name: "新增 smoke 的待办", exact: true});
    const title = page.locator("#board-view .inline-title-input");
    const posts = [];
    page.on("request", request => {
      if (request.method() === "POST" && /\/api\/projects\/[^/]+\/todos$/.test(request.url())) {
        posts.push(request.postDataJSON().title);
      }
    });

    await draft.evaluate(input => {
      window.addEventListener("keydown", event => {
        if (event.key.toLowerCase() === "s") input.dataset.savePrevented = String(event.defaultPrevented);
      });
    });
    await draft.press("Control+s");
    assert.equal(await draft.getAttribute("data-save-prevented"), "true");
    assert.deepEqual(posts, []);

    await draft.fill("快捷键添加的待办");
    await draft.dispatchEvent("keydown", {key: "s", ctrlKey: true, isComposing: true, bubbles: true});
    await draft.press("Control+s");
    await title.waitFor();
    assert.equal(await title.inputValue(), "快捷键添加的待办");
    assert.equal(await draft.inputValue(), "");
    assert.deepEqual(posts, ["快捷键添加的待办"]);
    const todo = title.locator("xpath=ancestor::li[contains(@class, 'board-todo')]");
    assert.equal((await todo.locator(".task-row-status .pill").textContent()).trim(), "待办");
    const agentTitle = todo.locator("xpath=..").locator(".task-row .todo-detail").first();
    const titleOffset = Math.abs((await title.boundingBox()).x - (await agentTitle.boundingBox()).x);
    assert.ok(titleOffset <= 2, "Project todo and Agent task titles align");
    if (screenshot) await page.screenshot({path: screenshot});

    await title.fill("快捷键保存的待办");
    await page.getByRole("navigation").getByRole("button", {name: "项目看板", exact: true}).focus();
    const saved = page.waitForResponse(response => response.request().method() === "PATCH" &&
      response.url().includes("/api/project-todos/"));
    await page.keyboard.press("Control+s");
    assert.ok((await saved).ok());
    await page.getByText("快捷键保存的待办", {exact: true}).waitFor();

    await draft.fill("回车添加的待办");
    await draft.press("Enter");
    await title.waitFor();
    assert.equal(await title.inputValue(), "回车添加的待办");
    assert.deepEqual(posts, ["快捷键添加的待办", "回车添加的待办"]);
    console.log("Board todo save shortcuts OK");
  } finally {
    await page.close();
  }
}

async function verifyHomeTodoLists(browser, url) {
  const page = await browser.newPage({baseURL: url, viewport: {width: 1360, height: 900}});
  try {
    const {projects} = await (await page.request.get("/api/projects")).json();
    const project = projects.find(item => item.name === "smoke");
    assert.ok((await page.request.post("/api/projects", {data: {ids: [project.id], status: "active"}})).ok());
    const created = await page.request.post("/api/projects/" + project.id + "/todos", {data: {title: "首页项目待办行高"}});
    assert.ok(created.ok(), await created.text());
    try {
      assert.ok((await page.request.post("/api/outlook/pull")).ok());
      await page.goto("/#home");
      const outlook = page.locator("#home-view .outlook-list-row").filter({hasText: "首页待办回归"});
      const other = page.locator("#home-view .outlook-list-row").filter({hasText: "第二清单待办"});
      const local = page.locator("#home-view .home-task-todo").filter({hasText: "首页项目待办行高"});
      await outlook.waitFor();
      await other.waitFor();
      await local.waitFor();
      assert.ok(Math.abs((await outlook.boundingBox()).height - (await local.boundingBox()).height) <= 2);
      await page.getByRole("button", {name: "列表：全部"}).click();
      const screenshot = process.env.WORKBENCH_HOME_TODO_SCREENSHOT;
      if (screenshot) await page.locator("#home-view .home-column").screenshot({path: screenshot});
      await page.getByRole("group", {name: "列表"}).getByRole("checkbox", {name: /第二清单/}).uncheck();
      await other.waitFor({state: "hidden"});
      await page.reload();
      await outlook.waitFor();
      assert.equal(await other.count(), 0);
    } finally {
      const todo = await created.json();
      await page.request.delete("/api/project-todos/" + todo.id);
    }
  } finally {
    await page.close();
  }
}

async function verifyHomeBatchToDos(browser, url) {
  const page = await browser.newPage({baseURL: url, viewport: {width: 1360, height: 900}});
  const ids = [];
  try {
    const {projects} = await (await page.request.get("/api/projects")).json();
    const project = projects.find(item => item.name === "smoke");
    for (const title of ["首页框选一", "首页框选二"]) {
      const response = await page.request.post("/api/projects/" + project.id + "/todos", {data: {title}});
      assert.ok(response.ok(), await response.text());
      ids.push((await response.json()).id);
    }
    await page.goto("/#home");
    const outlook = page.locator("#home-view .outlook-list-row");
    const local = page.locator("#home-view .home-task-todo").filter({hasText: "首页框选"});
    const tasks = page.locator("#home-view .task-row");
    const picked = page.locator("#home-view .todo-row.picked");
    const menu = page.getByRole("menu");
    await local.nth(1).waitFor();
    async function dragPair(rows) {
      await rows.nth(1).evaluate(row => row.scrollIntoView({block: "center"}));
      const first = await rows.nth(0).boundingBox();
      const second = await rows.nth(1).boundingBox();
      await page.mouse.move(first.x + 4, first.y + 4);
      await page.mouse.down();
      await page.mouse.move(second.x + 10, second.y + second.height - 4, {steps: 8});
      await page.locator(".task-marquee").waitFor();
      await page.mouse.up();
      assert.equal(await picked.count(), 2);
      assert.equal(await rows.nth(0).evaluate(row => row.classList.contains("picked")), true);
      assert.equal(await rows.nth(1).evaluate(row => row.classList.contains("picked")), true);
      await rows.nth(1).click({button: "right", position: {x: 4, y: 4}});
    }
    await dragPair(outlook);
    await menu.getByRole("menuitem", {name: "移到项目待办", exact: true}).waitFor();
    await page.keyboard.press("Escape");
    await dragPair(tasks);
    await menu.getByRole("menuitem", {name: "取消选择", exact: true}).waitFor();
    await page.keyboard.press("Escape");
    await dragPair(local);
    const finish = menu.getByRole("menuitem", {name: "完成待办（2）", exact: true});
    await finish.waitFor();
    const screenshot = process.env.WORKBENCH_HOME_BATCH_SCREENSHOT;
    if (screenshot) await page.screenshot({path: screenshot});
    await finish.click();
    await local.first().waitFor({state: "hidden"});
    const {todos} = await (await page.request.get("/api/project-todos?status=done")).json();
    assert.equal(todos.filter(todo => ids.includes(todo.id)).length, 2);
  } finally {
    for (const id of ids) await page.request.delete("/api/project-todos/" + id);
    await page.close();
  }
}

async function verifyVersionBadge(browser, url) {
  const page = await browser.newPage({baseURL: url});
  try {
    await page.goto("/#home");
    const badge = page.locator("#brand-version");
    await badge.waitFor();
    assert.match(await badge.textContent(), /^v\d+\.\d+\.\d+/);
    const info = await (await page.request.get("/api/version")).json();
    assert.equal(await badge.getAttribute("title"), info.branch + " · " + info.commit);
    const screenshot = process.env.WORKBENCH_VERSION_SCREENSHOT;
    if (screenshot) await page.locator(".masthead").screenshot({path: screenshot});
  } finally {
    await page.close();
  }
}

async function verifyScheduleTodo(browser, url) {
  const page = await browser.newPage({baseURL: url, viewport: {width: 1360, height: 900}});
  try {
    const response = await page.request.post("/api/items", {data: {kind: "todo", title: "浏览器安排测试"}});
    assert.ok(response.ok(), await response.text());
    const todo = await response.json();
    await page.goto("/#todo");
    await page.locator("#filter-text").fill(todo.title);
    const row = page.locator("#todo-items .outlook-list-row").filter({hasText: todo.title});
    await row.click({button: "right"});
    await page.getByRole("menuitem", {name: "安排到日历…"}).click();
    const dialog = page.getByRole("dialog", {name: "安排到日历"});
    await dialog.getByRole("checkbox", {name: "全天"}).check();
    await dialog.getByRole("button", {name: "确认安排"}).click();
    await row.getByText(/已排入 .*全天/).waitFor();
    const screenshot = process.env.WORKBENCH_TODO_SCHEDULE_SCREENSHOT;
    if (screenshot) await page.screenshot({path: screenshot});
    await row.click({button: "right"});
    await page.getByRole("menuitem", {name: "打开日程"}).click();
    const itemDialog = page.locator("#item-dialog");
    await itemDialog.getByRole("button", {name: "来自待办：" + todo.title}).waitFor();
    if (process.env.WORKBENCH_SCHEDULE_LINK_SCREENSHOT) await page.screenshot({path: process.env.WORKBENCH_SCHEDULE_LINK_SCREENSHOT});
    await itemDialog.getByRole("button", {name: "来自待办：" + todo.title}).click();
    await itemDialog.getByRole("textbox", {name: "标题"}).waitFor();
    await page.keyboard.press("Escape");
    await itemDialog.waitFor({state: "hidden"});
    await row.click({button: "right"});
    await page.getByRole("menuitem", {name: "取消安排"}).click();
    await row.getByText(/已排入/).waitFor({state: "hidden"});
  } finally {
    await page.close();
  }
}

async function verifyPushPreview(browser, url) {
  const page = await browser.newPage({baseURL: url});
  try {
    const created = await page.request.post("/api/items", {data: {kind: "todo", title: "预览标题", notes: "新备注"}});
    assert.ok(created.ok(), await created.text());
    const item = await created.json();
    await page.goto("/#todo");
    await page.waitForFunction(() => Boolean(state?.items.length));
    const payloads = [];
    await page.route("**/api/outlook/job/push", async route => {
      payloads.push(route.request().postDataJSON());
      await route.fulfill({json: {id: "preview-fixture", kind: "push", status: "queued"}});
    });
    await page.evaluate(item => {
      const after = {...item, sync_state: "modified"};
      const before = {...after, title: "原始标题", notes: "旧备注"};
      openPush({token: "fixture-34", deletes: 0, categories: [], rows: [{item: after, before, after, operation: "update"}]});
    }, item);
    const dialog = page.getByRole("dialog", {name: "推送差异预览"});
    const group = dialog.locator(".ios-group").filter({has: page.getByRole("heading", {name: "修改", exact: true})});
    await group.getByText("1 条", {exact: true}).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /\bnull\b/);
    const row = group.locator(".pending-grouped-row");
    await row.getByRole("button", {name: "修改", exact: true}).click();
    await row.locator(".preview-old").getByText("旧备注", {exact: true}).waitFor();
    await row.locator(".preview-new").getByText("新备注", {exact: true}).waitFor();
    await row.hover();
    assert.equal(await row.locator(".ios-row-actions").evaluate(node => getComputedStyle(node).opacity), "1");
    const screenshot = process.env.WORKBENCH_PUSH_PREVIEW_SCREENSHOT;
    if (screenshot) await page.screenshot({path: screenshot, animations: "disabled"});
    await dialog.getByRole("button", {name: "推送 1 条"}).click();
    await dialog.waitFor({state: "hidden"});
    assert.deepEqual(payloads, [{token: "fixture-34", confirmation: ""}]);
    console.log("Grouped push preview and token OK");
  } finally {
    await page.close();
  }
}

async function verifySyncRisk(browser, url) {
  const page = await browser.newPage({baseURL: url});
  try {
    await page.addInitScript(() => localStorage.setItem("auto-pull-minutes", "0"));
    await page.goto("/#todo");
    await page.waitForFunction(() => state?.configured);
    const pull = await page.request.post("/api/outlook/pull");
    assert.ok(pull.ok(), await pull.text());
    const response = await page.request.post("/api/items", {
      data: {kind: "todo", title: "同步风险验证"},
    });
    assert.ok(response.ok(), await response.text());
    const item = await response.json();
    const planned = await (await page.request.post("/api/outlook/preview")).json();
    assert.equal(planned.safe, true, JSON.stringify(planned.risks));
    await page.evaluate(() => outlookAction("sync"));
    const dialog = page.getByRole("dialog", {name: "推送差异预览"});
    await page.locator("#toast").getByText(/拉取 .*条 · 已推送/).waitFor();
    assert.equal(await dialog.isVisible(), false);
    await page.request.post("/api/bulk", {data: {ids: [item.local_id], action: "delete"}});
    await page.evaluate(() => outlookAction("sync"));
    await dialog.getByText("需要确认 · 含 1 条删除").waitFor();
    if (process.env.WORKBENCH_SYNC_RISK_SCREENSHOT) {
      await page.screenshot({path: process.env.WORKBENCH_SYNC_RISK_SCREENSHOT, animations: "disabled"});
    }
    await page.locator("#close-dialog").click();
    await page.evaluate(() => outlookAction("push"));
    await dialog.getByRole("button", {name: "推送 1 条"}).waitFor();
    console.log("Safe and risky Outlook sync flows OK");
  } finally {
    await page.close();
  }
}

async function verifyCalendarCompletionShelf(browser, url) {
  const page = await browser.newPage({baseURL: url, viewport: {width: 1360, height: 980}});
  try {
    const title = "当天已完成拖放";
    const created = await page.request.post("/api/items", {data: {kind: "todo", title, status: "completed"}});
    assert.ok(created.ok(), await created.text());
    const item = await created.json();
    await page.goto("/#calendar");
    const toggle = page.locator("#calendar-completions-toggle");
    const shelfItem = page.locator(".calendar-completion").filter({hasText: title});
    await page.waitForFunction(() => /已完成 · \d+/.test(document.querySelector("#calendar-completions-toggle").textContent));
    const right = page.locator("#calendar-completions-panel");
    const left = page.locator("#calendar-sidebar");
    assert.equal(await shelfItem.isVisible(), false);
    await toggle.click();
    await shelfItem.waitFor();
    const workspace = await page.locator(".workspace").boundingBox();
    for (const rail of [left, right]) {
      const bounds = await rail.boundingBox();
      assert.ok(Math.abs(bounds.height - workspace.height) <= 1);
      assert.notEqual(await rail.evaluate(node => getComputedStyle(node).position), "fixed");
    }
    await page.reload();
    await shelfItem.waitFor();
    await page.locator("#calendar-grid").evaluate(async grid => {
      grid.scrollTop = grid.querySelector(".calendar-time-column").offsetHeight * 8 / 24;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const column = page.locator(".day.today .calendar-time-column");
    const slot = await column.boundingBox();
    const chip = await shelfItem.boundingBox();
    await page.mouse.move(chip.x + 8, chip.y + 8);
    await page.mouse.down();
    await page.mouse.move(slot.x + 12, slot.y + slot.height * 10.05 / 24, {steps: 10});
    await page.mouse.up();
    await shelfItem.waitFor({state: "hidden"});
    const {records} = await (await page.request.get("/api/calendar-records")).json();
    assert.match(records["todo:" + item.local_id].start_at, /T10:00:00$/);
    await page.locator("#toast").getByText("已写入本地日历 1 条", {exact: true}).waitFor();
    await page.waitForLoadState("networkidle");
    const ignore = page.locator(".calendar-completion").filter({hasText: "备份原始读数"});
    await ignore.scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await ignore.click({button: "right"});
    await page.getByRole("menuitem", {name: "忽略", exact: true}).press("Enter");
    await ignore.waitFor({state: "hidden"});
    await page.waitForLoadState("networkidle");
    await page.locator("#calendar-completions-ignored").click();
    await page.getByRole("menuitem", {name: "已忽略…"}).press("Enter");
    await page.getByRole("button", {name: "恢复 备份原始读数"}).click();
    await page.getByText("没有已忽略的事项", {exact: true}).waitFor();
    await page.getByRole("button", {name: "关闭", exact: true}).click();
    await page.getByRole("dialog", {name: "已忽略"}).waitFor({state: "hidden"});
    await ignore.waitFor();
    const screenshot = process.env.WORKBENCH_CALENDAR_SHELF_SCREENSHOT;
    if (screenshot) await page.screenshot({path: screenshot, animations: "disabled"});
    await toggle.click();
    await ignore.waitFor({state: "hidden"});
  } finally {
    await page.close();
  }
}

async function verifyTaskOrder(browser, url) {
  const page = await browser.newPage({baseURL: url, viewport:{width:1440,height:1000}, permissions: ["clipboard-read", "clipboard-write"]});
  try {
    const {projects} = await (await page.request.get("/api/projects")).json();
    const project = projects.find(entry => entry.name === "smoke");
    const create = async (title, depends = "") => {
      const response = await page.request.post("/api/projects/" + project.id + "/tasks", {data: {title, depends, goal: "验证"}});
      assert.ok(response.ok(), await response.text());
      return response.json();
    };
    const first = await create("任务排序前置");
    const second = await create("任务排序后置", first.id);
    const third = await create("任务排序独立");
    const fourth = await create("任务排序跨状态");
    assert.ok((await page.request.post("/api/tasks/action", {data: {project_id: project.id, task_id: fourth.id, action: "approve"}})).ok());
    const row = title => page.locator(".task-row:visible").filter({hasText: title});
    const drag = async (source, target, after = false, handleSelector = ".task-row-title", checkIndicators = false) => {
      const targetRow = row(target.title);
      const sourceRow = row(source.title);
      await sourceRow.scrollIntoViewIfNeeded();
      const rect = await targetRow.boundingBox();
      assert.equal(await sourceRow.locator(".task-drag-handle").count(), 0);
      assert.equal(await sourceRow.getAttribute("draggable"), null);
      assert.equal(await sourceRow.locator(".task-row-title").getAttribute("draggable"), "true");
      assert.equal(await sourceRow.locator(".task-row-status").getAttribute("draggable"), "true");
      const handle = sourceRow.locator(handleSelector);
      const handleBox = await handle.boundingBox();
      assert.equal(await handle.evaluate(node => getComputedStyle(node).cursor), "grab");
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(rect.x + 145, rect.y + (after ? rect.height - 4 : 4), {steps: 10});
      if (checkIndicators || (source.id === third.id && target.id === first.id)) {
        await sourceRow.locator("xpath=self::*[contains(@class, 'dragging')]").waitFor();
        await targetRow.locator(after ? "xpath=self::*[contains(@class, 'drop-after')]" : "xpath=self::*[contains(@class, 'drop-before')]").waitFor();
        await page.locator(".task-drop-zone").first().waitFor();
        assert.ok(parseFloat(await sourceRow.evaluate(node => getComputedStyle(node).opacity)) < 0.9);
        assert.notEqual(await targetRow.evaluate(node => getComputedStyle(node).boxShadow), "none");
        if (source.id === third.id && target.id === first.id && process.env.WORKBENCH_TASK_ORDER_SCREENSHOT) {
          await page.screenshot({path:process.env.WORKBENCH_TASK_ORDER_SCREENSHOT});
        }
      } else {
        await page.waitForTimeout(100);
      }
      await page.mouse.up();
      assert.equal(await page.locator(".task-row.dragging, .task-row.drop-before, .task-row.drop-after, .task-drop-zone").count(), 0);
      assert.equal(await sourceRow.getAttribute("draggable"), null);
    };
    const before = async (a, b) =>
      assert.ok((await row(a.title).boundingBox()).y < (await row(b.title).boundingBox()).y);
    const popup = name => page.getByRole("button", {name:new RegExp("^" + name + "：")});
    const sort = popup("任务排序");
    const grouping = popup("项目分组");
    const select = async (control, value) => {
      await control.click();
      await page.getByRole("option", {name:value, exact:true}).click();
    };
    await page.goto("/#board");
    await row(first.title).waitFor();
    assert.match(await sort.getAttribute("aria-label"), /按状态$/);
    await before(fourth, third);
    await drag(third, first);
    await page.locator("#toast").getByText("已保存任务顺序").waitFor();
    await page.reload();
    await row(first.title).waitFor();
    assert.match(await sort.getAttribute("aria-label"), /按状态$/);
    await before(third, first);
    await drag(fourth, first, true);
    await page.locator("#toast").getByText("已保存任务顺序").waitFor();
    assert.match(await sort.getAttribute("aria-label"), /手动$/);
    await before(first, fourth);
    await select(sort, "按状态");
    await before(fourth, first);
    await select(sort, "手动");
    await before(first, fourth);
    await page.reload();
    await row(first.title).waitFor();
    assert.match(await sort.getAttribute("aria-label"), /手动$/);
    await before(first, fourth);
    await select(grouping, "按任务状态");
    assert.equal(await sort.isDisabled(), true);
    await select(grouping, "不分组");
    assert.equal(await sort.isEnabled(), true);
    if (process.env.WORKBENCH_TASK_ORDER_SCREENSHOT) {
      await page.screenshot({path:join(dirname(process.env.WORKBENCH_TASK_ORDER_SCREENSHOT), "task-sort-mode.png")});
    }
    // A dependency pair moves as a pack; dropping on its own member leaves the order intact.
    assert.deepEqual(await row(second.title).evaluate(node => node.packUnit.tasks.map(task => task.id)), [first.id, second.id]);
    await drag(second, first, false, ".task-row-status");
    await before(first, second);
    // Marquee selection from the blank space to the right of the task title inside a task row.
    const firstTitleBox = await row(first.title).locator(".task-row-title").boundingBox();
    const firstDetailBox = await row(first.title).locator(".todo-detail").boundingBox();
    const thirdRowBox = await row(third.title).boundingBox();
    assert.ok(firstDetailBox.x + firstDetailBox.width - (firstTitleBox.x + firstTitleBox.width) > 40);
    assert.notEqual(await row(first.title).evaluate(node => getComputedStyle(node).cursor), "grab");
    await page.mouse.move(firstTitleBox.x + firstTitleBox.width + 24, firstTitleBox.y + firstTitleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(firstTitleBox.x + firstTitleBox.width + 40, thirdRowBox.y + thirdRowBox.height - 4, {steps: 8});
    await page.locator(".task-marquee").waitFor();
    if (process.env.WORKBENCH_TASK_ORDER_SCREENSHOT) {
      await page.screenshot({path:join(dirname(process.env.WORKBENCH_TASK_ORDER_SCREENSHOT), "direct-task-rows.png")});
    }
    await page.mouse.up();
    assert.equal(await row(first.title).evaluate(node => node.classList.contains("picked")), true);
    assert.equal(await row(third.title).evaluate(node => node.classList.contains("picked")), true);
    await page.keyboard.press("Escape");
    await before(first, second);
    const number = row(first.title).locator(".task-number");
    assert.equal(await number.evaluate(node => getComputedStyle(node).userSelect), "text");
    await number.dblclick();
    assert.equal(await page.evaluate(() => getSelection().toString()), first.id);
    await number.click({button: "right"});
    await page.getByRole("menuitem", {name: "复制编号"}).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), first.id);
    await page.evaluate(() => getSelection().removeAllRanges());
    await row(first.title).getByText(first.title, {exact: true}).click();
    await page.getByRole("button", {name: "复制任务编号 " + first.id}).waitFor();
    await page.goto("/#home");
    await page.reload();
    await page.locator("#home-view .task-row").filter({hasText: third.title}).waitFor();
    await page.waitForLoadState("networkidle");
    await drag(third, second, true, ".task-row-title", true);
    await page.locator("#toast").getByText("已保存任务顺序").waitFor();
    await before(second, third);
    const other = projects.find(entry => entry.id !== project.id);
    const activate = await page.request.post("/api/projects", {data: {ids: [other.id], status: "active"}});
    assert.ok(activate.ok());
    const created = await page.request.post("/api/projects/" + other.id + "/tasks", {data: {title: "跨项目排序用任务"}});
    assert.ok(created.ok());
    const cross = await created.json();
    await page.reload();
    await row(cross.title).waitFor();
    await drag(cross, first);
    await page.locator("#toast").getByText("已保存任务顺序").waitFor();
    await page.reload();
    await row(first.title).waitFor();
    await before(cross, first);
    console.log("Board and Today task order, dependency and task number OK");
  } finally {
    await page.close();
  }
}

async function verifyDependencyMarkers(browser, url) {
  const page = await browser.newPage();
  try {
    const {projects} = await (await page.request.get(url + "/api/projects")).json();
    const project = projects.find(entry => entry.name === "smoke");
    const activated = await page.request.post(url + "/api/projects", {data: {ids: [project.id], status: "active"}});
    assert.ok(activated.ok(), await activated.text());
    await page.goto(url + "/#board");
    await page.locator("#board-view .board-rows").first().waitFor();
    await page.evaluate(() => {
      const id = "T261208-99";
      const project_id = "marker-fixture";
      const dependencies = [1, 2, 3, 4, 5].map(number => ({
        id: "T261208-0" + number, title: "前置任务 " + number, status: "queued", label: "已派发",
      }));
      const group = el("ul", {class: "board-rows"});
      function fixtureRow(key, title, markers) {
        return el("li", {class: "todo-row wb-todo task-row", "data-key": key, tabindex: "0"},
          el("div", {class: "todo-detail"}, title), el("span", {class: "todo-meta task-row-id"}, markers));
      }
      for (const dependency of dependencies) {
        group.append(fixtureRow(boardItemKey("task", {...dependency, project_id}), dependency.title));
      }
      group.append(fixtureRow("two", "两个依赖", taskDependencyMarkers({id, project_id, dependencies: dependencies.slice(0, 2)})),
        fixtureRow("five", "五个依赖", taskDependencyMarkers({id, project_id, dependencies})));
      $("board-view").prepend(group);
    });
    const two = page.locator('[data-key="two"]');
    const five = page.locator('[data-key="five"]');
    assert.equal(await two.locator(".task-dependency-marker").count(), 2);
    assert.equal(await five.locator(".task-dependency-marker").count(), 4);
    assert.equal(await five.getByText("+2", {exact: true}).count(), 1);
    assert.equal((await two.boundingBox()).height, (await five.boundingBox()).height);
    await two.locator(".task-dependency-marker").nth(1).click();
    await page.locator(".task-created-highlight").getByText("前置任务 2", {exact: true}).waitFor();
    const screenshot = process.env.WORKBENCH_DEPENDENCY_SCREENSHOT;
    if (screenshot) await page.screenshot({path: screenshot, animations: "disabled"});
    console.log("Dependency markers OK");
  } finally {
    await page.close();
  }
}

async function verifyProjectGitBadges(browser, url) {
  const page = await browser.newPage({baseURL: url});
  try {
    const {projects} = await (await page.request.get("/api/projects")).json();
    const project = projects.find(entry => entry.name === "smoke");
    assert.ok(project);
    const activate = await page.request.post("/api/projects", {data: {ids: [project.id], status: "active"}});
    assert.ok(activate.ok(), await activate.text());
    await page.goto("/#projects");
    const row = page.locator(".mac-row").filter({hasText: "smoke"});
    const badge = row.locator(".project-git-badge").first();
    await badge.waitFor();
    assert.equal(await page.locator("#projects-review-flow").count(), 0);
    if (!project.git) {
      assert.equal(await badge.textContent(), "非 git");
      await badge.click();
      const confirm = page.locator("#confirm-dialog");
      await confirm.getByText(/main \/ dev/).waitFor();
      await confirm.getByRole("button", {name: "取消"}).click();
    }
    const screenshot = process.env.WORKBENCH_PROJECT_GIT_SCREENSHOT;
    if (screenshot) await page.screenshot({path: screenshot, animations: "disabled"});
    await page.locator('.nav[data-view="board"]').click();
    await page.locator(".project-head .project-git-badge").first().waitFor();
    console.log("Project Git status and setup preview OK");
  } finally {
    await page.close();
  }
}

async function verifyProjectAgentLock(browser, url, screenshot) {
  const page = await browser.newPage({baseURL: url});
  try {
    const {projects} = await (await page.request.get("/api/projects")).json();
    const project = projects.find(entry => entry.name === "non-git-lock");
    assert.equal(project.agent_lock.task_id, "T261207-31");
    const activate = await page.request.post("/api/projects", {data: {ids: [project.id], status: "active"}});
    assert.ok(activate.ok(), await activate.text());
    await page.goto("/#board");
    const head = page.locator(".project-head").filter({hasText: "non-git-lock"});
    await head.waitFor();
    await head.getByText("非 git", {exact: true}).waitFor();
    assert.equal(await head.getByText("T261207-31 执行中", {exact: true}).count(), 0);
    await head.scrollIntoViewIfNeeded();
    if (screenshot) await page.screenshot({path: screenshot, animations: "disabled"});
    const restore = await page.request.post("/api/projects", {data: {ids: [project.id], status: project.status}});
    assert.ok(restore.ok(), await restore.text());
    console.log("Non-Git project lock badge OK");
  } finally {
    await page.close();
  }
}

async function verifyBoardTodoPlanner(browser, url, folder) {
  const page = await browser.newPage({viewport:{width:1440,height:950}, permissions:["clipboard-read","clipboard-write"]});
  try {
    const request = async (method, path, data) => {
      const response = await page.request[method](url+path,{data});
      assert.ok(response.ok(),await response.text());
      return response.json();
    };
    const {projects} = await request("get","/api/projects");
    const project = projects.find(item=>item.name==="smoke");
    await request("post","/api/projects",{ids:[project.id],status:"active"});
    const existingTitle = "快捷规划已有任务";
    const projectUrl = "/api/projects/" + project.id;
    await request("post", projectUrl + "/tasks", {title: existingTitle, status: "todo"});
    const titles = ["快捷规划单条", "快捷规划批量甲", "快捷规划批量乙"];
    for (const title of titles) {
      const todo = await request("post", projectUrl + "/todos", {title, notes:"保留待办说明"});
      if (title === titles[0]) {
        const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH6kAAAAASUVORK5CYII=", "base64");
        const upload = await page.request.post(url+"/api/project-todos/image", {multipart: {
          project_id: project.id, todo_id: String(todo.id), image: {name:"sample.png", mimeType:"image/png", buffer:image},
        }});
        assert.ok(upload.ok(), await upload.text());
        const {path} = await upload.json();
        await request("patch", "/api/project-todos/"+todo.id, {notes:"保留待办说明\n\n![截图]("+path+")"});
      }
    }
    const doneTitle = "快捷规划已完成待办";
    const done = await request("post", projectUrl + "/todos", {title:doneTitle});
    await request("patch", "/api/project-todos/" + done.id, {status:"done"});
    await page.goto(url + "/#board");
    const todo = title => page.locator(".board-todo").filter({hasText:title});
    const option = (container, label) => container.getByText(label,{exact:true});
    const menu = page.locator(".context-menu");
    const bar = page.locator("#board-selection");
    const label = n => "转为任务并复制规划提示词（"+n+"）";
    const clickAndCheck = async (control, expected) => {
      const planned = page.waitForResponse(r=>r.url().endsWith("/prompts/planner") && r.request().method()==="POST");
      await control.click();
      const response = await planned;
      assert.ok(response.ok(),await response.text());
      const {prompt} = await response.json();
      const ids = response.request().postDataJSON().tasks.map(t=>t.task_id);
      assert.equal(ids.length,expected);
      ids.forEach(id=>assert.ok(prompt.includes(id)));
      await page.waitForFunction(async text => await navigator.clipboard.readText() === text, prompt);
      assert.match(prompt, /本条提示词是工作台当前最新要求/);
      if (expected === 1) {
        await page.getByRole("button", {name: "查看提示词"}).click();
        const refreshed = page.waitForResponse(r => r.url().endsWith("/prompts/planner") && r.request().method() === "POST");
        await page.getByRole("button", {name: "再次复制"}).click();
        const latest = await refreshed;
        assert.ok(latest.ok(), await latest.text());
        assert.deepEqual(latest.request().postDataJSON(), response.request().postDataJSON());
        const {prompt: latestPrompt} = await latest.json();
        await page.waitForFunction(async text => await navigator.clipboard.readText() === text, latestPrompt);
      }
      const {tasks} = await request("get","/api/tasks");
      for (const id of ids) {
        const task = tasks.find(t=>t.id===id);
        assert.equal(task.status,"planning");
        assert.match(task.sections["说明"],/保留待办说明/);
        if (task.title === titles[0]) {
          const path = task.sections["说明"].match(/\]\((assets\/[^)]+)\)/)[1];
          const image = await page.request.get(url+"/api/tasks/image", {params:{project_id:project.id,path}});
          assert.ok(image.ok());
        }
        assert.equal(tasks.filter(t=>t.title===task.title && t.project_id===project.id).length,1);
      }
    };
    const completed = page.locator("#board-filters [data-filter=boardTaskFilter] input[value=done]");
    await completed.check();
    await todo(doneTitle).locator(".todo-title").click({button:"right"});
    await menu.waitFor();
    assert.equal(await option(menu, "仅转为 Agent 任务").count(), 0);
    assert.equal(await option(menu, "转为任务并规划").count(), 0);
    await todo(titles[0]).locator(".todo-title").click({button:"right"});
    await option(menu,"仅转为 Agent 任务").waitFor();
    await option(menu,"转为任务并规划").waitFor();
    if (folder) await page.screenshot({path:join(folder, "todo-planning-menu.png")});
    await clickAndCheck(option(menu,"转为任务并规划"),1);
    await todo(titles[0]).waitFor({state:"hidden"});
    const clear = bar.getByRole("button",{name:"取消选择",exact:true});
    if (await clear.isVisible()) await clear.click();
    const existing = page.locator(".task-row").filter({hasText:existingTitle});
    await existing.locator(".board-choice").check();
    await option(bar, "复制规划提示词（1）").waitFor();
    await option(bar, "转回待办（1）").waitFor();
    await todo(titles[1]).locator(".board-choice").check();
    await option(bar, "仅转为 Agent 任务（1）").waitFor();
    await option(bar, label(2)).waitFor();
    await existing.locator(".board-choice").uncheck();
    await todo(titles[2]).locator(".board-choice").check();
    await option(bar,"仅转为 Agent 任务（2）").waitFor();
    await option(bar,label(2)).waitFor();
    await todo(titles[1]).locator(".todo-title").click({button:"right"});
    await option(menu,"转为任务并规划（2）").waitFor();
    if (folder) await page.screenshot({path:join(folder, "todo-planning-batch.png")});
    await page.evaluate(() => closeContextMenu());
    await clickAndCheck(option(bar,label(2)),2);
    const {todos} = await request("get","/api/project-todos?status=open");
    assert.ok(!todos.some(item=>titles.includes(item.title)));
    console.log("Board todo planner shortcuts OK");
  } finally {
    await page.close();
  }
}


async function verifyExpiryPage(browser, url) {
  const page = await browser.newPage({baseURL: url});
  try {
    await page.goto("/#calendar");
    await page.locator("#calendar-expiries").click();
    const expiry = page.locator("#calendar-expiry-view");
    await expiry.waitFor();
    assert.equal(await page.locator("#calendar-grid").isVisible(), false);
    assert.equal(await page.locator("#calendar-today").isVisible(), false);
    assert.equal(await page.locator("#dialog").isVisible(), false);
    await expiry.getByRole("button", {name: "新增到期事项"}).click();
    const editor = page.locator("#dialog");
    const initialDue = await editor.getByLabel("截止日期").inputValue();
    await editor.getByLabel("标题", {exact:true}).fill("到期子页续期验证");
    await editor.getByLabel("重复周期").selectOption("monthly");
    await editor.getByRole("button", {name: "保存", exact:true}).click();
    const recurring = expiry.locator(".expiry-page-row").filter({hasText:"到期子页续期验证"});
    await recurring.waitFor();
    const created = await page.request.post("/api/expiries", {data: {title:"到期子页已处理验证", due_date:initialDue}});
    assert.ok(created.ok(), await created.text());
    await page.locator('[data-view="home"]').click();
    const panel = page.locator(".home-agenda");
    await panel.getByRole("button", {name:"全部到期事项", exact:true}).click();
    await expiry.waitFor();
    if (process.env.WORKBENCH_EXPIRY_SCREENSHOT) {
      await page.screenshot({path:process.env.WORKBENCH_EXPIRY_SCREENSHOT});
    }
    await recurring.getByRole("button", {name:"续期", exact:true}).click();
    await editor.getByRole("button", {name:"确认续期", exact:true}).click();
    await editor.waitFor({state:"hidden"});
    assert.match(await recurring.textContent(), /第 2 期/);
    const once = expiry.locator(".expiry-page-row").filter({hasText:"到期子页已处理验证"});
    await once.getByRole("button", {name:"已处理", exact:true}).click();
    await once.waitFor({state:"hidden"});
    await expiry.getByRole("combobox", {name:"筛选到期事项"}).selectOption("done");
    await once.waitFor();
    await once.getByRole("button", {name:"删除", exact:true}).click();
    await page.locator("#confirm-dialog").getByRole("button", {name:"删除", exact:true}).click();
    await once.waitFor({state:"hidden"});
    await page.locator('[data-calendar-page="calendar"]').click();
    await page.locator('[data-mode="week"]').click();
    await page.locator("#calendar-grid").waitFor();
    console.log("Calendar expiry management page OK");
  } finally {
    await page.close();
  }
}

async function verifyProjectSidebarOrder(browser, url) {
  const page = await browser.newPage({baseURL:url, viewport:{width:1440,height:960}});
  try {
    await page.goto("/#projects");
    const rail = page.locator("#projects-sidebar");
    const {sources, states} = await (await page.request.get("/api/projects")).json();
    const handle = name => rail.getByRole("button", {name:"调整「" + name + "」的顺序", exact:true});
    const moveBefore = async (moving, anchor, saved) => {
      const target = handle(anchor).locator("xpath=..");
      await handle(moving).dragTo(target, {targetPosition:{x:8,y:2}});
      await page.locator("#toast").getByText(saved, {exact:true}).waitFor();
      await page.waitForLoadState("networkidle");
    };
    const before = async (a, b) => {
      await handle(a).waitFor();
      await handle(b).waitFor();
      return await handle(a).evaluate((node, other) =>
        Array.from(node.closest("fieldset").querySelectorAll(".project-filter-handle")).findIndex(el => el === node) <
        Array.from(node.closest("fieldset").querySelectorAll(".project-filter-handle")).findIndex(el => el.getAttribute("aria-label") === other),
        "调整「" + b + "」的顺序");
    };
    await moveBefore(sources[1].label, sources[0].label, "已调整来源顺序");
    await moveBefore(states[1].label, states[0].label, "已调整状态顺序");
    await page.reload();
    assert.ok(await before(sources[1].label, sources[0].label));
    assert.ok(await before(states[1].label, states[0].label));
    await rail.getByRole("button", {name:"保存为默认排序"}).click();
    await page.locator("#toast").getByText("已保存为默认排序").waitFor();
    await moveBefore(sources[0].label, sources[1].label, "已调整来源顺序");
    await rail.getByRole("button", {name:"恢复默认排序"}).click();
    await page.locator("#toast").getByText("已恢复默认排序").waitFor();
    assert.ok(await before(sources[1].label, sources[0].label));
    if (process.env.WORKBENCH_PROJECT_SIDEBAR_SCREENSHOT) {
      await page.screenshot({path:process.env.WORKBENCH_PROJECT_SIDEBAR_SCREENSHOT});
    }
    console.log("Project sidebar filters and saved order OK");
  } finally {
    await page.close();
  }
}

async function verifySidebarResize(browser, url) {
  const page = await browser.newPage({baseURL:url, viewport:{width:1440,height:900}});
  try {
    for (const [view, id, right] of [["board","board-sidebar"], ["projects","projects-sidebar"],
      ["todo","todo-sidebar"], ["calendar","calendar-sidebar"], ["calendar","calendar-completions-panel",true]]) {
      await page.goto("/?resize=" + id + "#" + view);
      const rail = page.locator("#" + id);
      const toggle = rail.locator("button[aria-controls]").first();
      await rail.waitFor();
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
      const divider = rail.getByRole("separator");
      const drag = async delta => {
        const bounds = await divider.boundingBox();
        const x = bounds.x + bounds.width / 2, y = bounds.y + 24;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(Math.max(2, Math.min(1438, x + delta)), y, {steps:8});
        await page.mouse.up();
      };
      const width = async () => (await rail.boundingBox()).width;
      const defaultWidth = await width();
      await drag(right ? -55 : 55);
      const expanded = await width();
      assert.ok(expanded > defaultWidth, id + " width: " + defaultWidth + " → " + expanded + " " + await rail.getAttribute("style"));
      await page.reload();
      await divider.waitFor();
      assert.equal(await width(), expanded);
      await toggle.click();
      await divider.waitFor({state:"hidden"});
      await toggle.click();
      await divider.waitFor();
      assert.equal(await width(), expanded);
      await drag(right ? 800 : -800);
      assert.ok(await width() >= 164);
      await drag(right ? -950 : 950);
      const workspace = await page.locator(".workspace").boundingBox();
      assert.ok(await width() <= workspace.width / 2);
      await page.setViewportSize({width:1000,height:900});
      await page.waitForFunction(id => {
        const sidebar = document.getElementById(id);
        return sidebar.offsetWidth <= sidebar.closest(".workspace").clientWidth / 2;
      }, id);
      await page.setViewportSize({width:1440,height:900});
      if (id === "calendar-completions-panel" && process.env.WORKBENCH_SIDEBAR_RESIZE_SCREENSHOT) {
        await page.screenshot({path:process.env.WORKBENCH_SIDEBAR_RESIZE_SCREENSHOT});
      }
      await divider.dblclick({position:{x:3,y:25}});
      assert.equal(await width(), defaultWidth);
      await page.setViewportSize({width:760,height:900});
      await divider.waitFor({state:"hidden"});
      await page.setViewportSize({width:1440,height:900});
    }
    console.log("Resizable left and right sidebars OK");
  } finally {
    await page.close();
  }
}

async function verifyBoardSidebarStates(browser, url) {
  const page = await browser.newPage({baseURL:url, viewport:{width:1440,height:960}});
  try {
    const {projects} = await (await page.request.get("/api/projects")).json();
    const active = await page.request.post("/api/projects", {data:{ids:[projects.find(item => item.name === "smoke").id],status:"active"}});
    assert.ok(active.ok());
    await page.goto("/#board");
    const rail = page.locator("#board-filters");
    const project = rail.locator('[data-filter="boardProjectFilter"]');
    const task = rail.locator('[data-filter="boardTaskFilter"]');
    const {states} = await (await page.request.get("/api/project-states")).json();
    assert.deepEqual(Object.fromEntries(states.filter(state => state.builtin).map(state => [state.key, state.color])),
      {active:"#34c759", dormant:"#8e8e93", archived:"#5856d6"});
    const modal = page.locator("#dialog");
    await project.getByRole("button", {name:"管理项目状态"}).click();
    const custom = "侧栏状态验证";
    await modal.getByLabel("新状态名称", {exact:true}).fill(custom);
    await modal.getByRole("button", {name:"添加",exact:true}).click();
    let row = modal.locator(".state-row").filter({has:page.getByLabel(custom+" 的名称",{exact:true})});
    await row.waitFor();
    await row.getByLabel(custom+" 的颜色",{exact:true}).fill("#287744");
    await page.waitForFunction(async name => (await (await fetch("/api/project-states")).json()).states
      .some(entry => entry.label === name && entry.color === "#287744"),custom);
    await modal.getByRole("button", {name:"完成",exact:true}).click();
    const customBox = project.getByRole("checkbox", {name:new RegExp(custom)});
    await customBox.waitFor();
    const colorIs = async (value, color, matches = true) => page.waitForFunction(([value, color, matches]) =>
      [...document.querySelectorAll("#board-filters input")].some(node => node.value === value &&
        (getComputedStyle(node).borderColor === color) === matches), [value, color, matches]);
    await colorIs(await customBox.inputValue(), "rgb(40, 119, 68)");
    assert.equal(await rail.locator(".view-sidebar-choice .dot").count(),0);
    const checkboxes = task.locator("input.task-color");
    const palette = await checkboxes.evaluateAll(boxes => Object.fromEntries(boxes.map(box =>
      [box.value, getComputedStyle(box).getPropertyValue("--task").trim()])));
    assert.equal(Object.keys(palette).length, 13);
    assert.equal(new Set(Object.values(palette)).size, 13);
    assert.equal(palette["scheduled-planning"], "#af52de");
    assert.equal(palette["scheduled-execution"], "#ff9500");
    assert.equal(palette.draft, "#e8922f");
    assert.equal(palette["in-progress"], "#007aff");
    assert.equal(palette.planning, "#6366f1");
    assert.equal(palette.approved, "#3b82f6");
    assert.equal(palette.blocked, "#c97a16");
    assert.equal(palette.review, "#9b6bcc");
    assert.equal(palette["project-todo"], "#a2845e");
    if (process.env.WORKBENCH_STATE_FILTER_SCREENSHOT) {
      await page.screenshot({path:process.env.WORKBENCH_STATE_FILTER_SCREENSHOT, animations:"disabled"});
    }
    await task.getByRole("button", {name:"任务状态配色"}).click();
    await modal.locator(".status-color-dialog").waitFor();
    assert.equal(await modal.locator('input[type="color"]').count(), 15);
    await modal.getByLabel("待确认的颜色", {exact:true}).fill("#184773");
    const todoColor = modal.getByLabel("项目待办的颜色", {exact:true});
    assert.equal(await todoColor.inputValue(), palette["project-todo"]);
    await todoColor.fill("#814321");
    assert.match(await modal.locator(".status-color-summary").innerText(), /基于《苹果柔和》自定义（已改 2 项）/);
    await colorIs("draft", "rgb(24, 71, 115)", false);
    await modal.getByRole("button", {name:"应用并保存", exact:true}).click();
    await modal.locator(".status-color-dialog").waitFor({state:"hidden"});
    await colorIs("draft", "rgb(24, 71, 115)");
    await colorIs("project-todo", "rgb(129, 67, 33)");
    await page.reload();
    await colorIs("draft", "rgb(24, 71, 115)");
    await colorIs("project-todo", "rgb(129, 67, 33)");
    const badge = page.locator(".task-row .pill.task-draft").first();
    await badge.waitFor();
    assert.equal(await badge.evaluate(node => getComputedStyle(node).getPropertyValue("--task").trim()), "#184773");
    await task.getByRole("button", {name:"任务状态配色"}).click();
    await modal.locator(".status-color-dialog").waitFor();
    assert.match(await modal.locator(".status-color-summary").innerText(), /基于《苹果柔和》自定义（已改 2 项）/);
    await modal.getByRole("button", {name:"重置为当前预置", exact:true}).click();
    await modal.getByRole("button", {name:"应用并保存", exact:true}).click();
    await modal.locator(".status-color-dialog").waitFor({state:"hidden"});
    assert.deepEqual(await checkboxes.evaluateAll(boxes => Object.fromEntries(boxes.map(box =>
      [box.value, getComputedStyle(box).getPropertyValue("--task").trim()]))), palette);
    await project.getByRole("button", {name:"管理项目状态"}).click();
    row = modal.locator(".state-row").filter({has:page.getByLabel(custom+" 的名称",{exact:true})});
    await row.getByRole("button", {name:"删除",exact:true}).click();
    await row.waitFor({state:"hidden"});
    assert.equal(await customBox.count(),0);
    console.log("Board state filter colors and project state management OK");
  } finally {
    await page.close();
  }
}

async function verifyHomeUndatedTodos(browser, url) {
  const page = await browser.newPage({baseURL:url, viewport:{width:1360,height:900}});
  try {
    const pull = await page.request.post("/api/outlook/pull");
    assert.ok(pull.ok(), await pull.text());
    const {today, catalog} = await (await page.request.get("/api/state")).json();
    const [first, second] = catalog.todo_lists;
    const day = offset => new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
    for (const [suffix, list, due_date, importance, status] of [
      ["近期", first, day(7)], ["过期", first, day(-1)],
      ["高优先", second, null, "high"], ["普通", first, null, "normal"], ["低优先", first, null, "low"],
      ["远期", second, day(8)], ["完成", second, null, "normal", "completed"],
    ]) {
      const created = await page.request.post("/api/items", {data: {kind:"todo", title:"期限验证" + suffix,
        container_id:list.id, due_date, importance, status}});
      assert.ok(created.ok(), await created.text());
    }
    await page.goto("/#home");
    const panel = page.locator(".home-outlook-todos");
    const toggle = panel.getByRole("checkbox", {name:"含无日期"});
    const row = suffix => panel.locator(".outlook-list-row").filter({hasText:"期限验证" + suffix});
    const listFilter = panel.getByRole("button", {name:/^列表：/});
    const menu = page.getByRole("group", {name:"列表", exact:true});
    const listBox = menu.getByRole("checkbox", {name:new RegExp(second.name)});
    const count = () => listBox.evaluate(node => Number(node.closest("label").querySelector(".project-filter-count").textContent.trim()));
    await row("普通").waitFor();
    assert.equal(await toggle.isChecked(), true);
    const titles = await panel.locator(".outlook-todo-title-text").allTextContents();
    assert.deepEqual(titles.filter(title => title.startsWith("期限验证")),
      ["过期","近期","高优先","普通","低优先"].map(suffix => "期限验证" + suffix));
    assert.match(await row("高优先").innerText(), /无截止日期/);
    await listFilter.click();
    const withUndated = await count();
    await listBox.uncheck();
    await row("高优先").waitFor({state:"hidden"});
    await row("普通").waitFor();
    await listBox.check();
    await row("高优先").waitFor();
    await page.keyboard.press("Escape");
    if (process.env.WORKBENCH_HOME_UNDATED_SCREENSHOT) {
      await panel.screenshot({path:process.env.WORKBENCH_HOME_UNDATED_SCREENSHOT, animations:"disabled"});
    }
    await toggle.uncheck();
    await row("普通").waitFor({state:"hidden"});
    await row("近期").waitFor();
    await listFilter.click();
    assert.equal(await count(), withUndated - 1);
    await page.reload();
    await row("近期").waitFor();
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await row("高优先").count(), 0);
    await toggle.check();
    await row("高优先").getByRole("checkbox", {name:"选择 期限验证高优先"}).check();
    await row("高优先").click({button:"right"});
    await page.getByRole("menuitem", {name:"标记完成", exact:true}).click();
    await row("高优先").waitFor({state:"hidden"});
    console.log("Home Outlook undated tasks, priority, list counts and completion OK");
  } finally {
    await page.close();
  }
}

async function verifyFileManagerSettings(browser, url) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  try {
    const endpoint = url + "/api/settings/file-manager";
    const {projects} = await (await page.request.get(url + "/api/projects")).json();
    const project = projects.find(entry => entry.name === "smoke");
    const executable = join(project.path, "Fixture Manager.exe");
    await page.goto(url + "/#projects");
    const open = () => page.getByRole("button", {name: "资源管理器配置", exact: true}).click();
    const dialog = page.getByRole("dialog", {name: "资源管理器配置"});
    const path = dialog.getByLabel("可执行文件路径");
    const args = dialog.getByLabel("启动参数模板（可选）");
    await open();
    assert.equal(await path.inputValue(), "");
    await path.fill(executable);
    const template = '--folder "{path}"';
    await args.fill(template);
    await dialog.getByRole("button", {name: "保存", exact: true}).click();
    await page.getByText("资源管理器配置已保存", {exact: true}).waitFor();
    await page.reload();
    await open();
    assert.equal(await path.inputValue(), executable);
    assert.equal(await args.inputValue(), template);
    if (process.env.WORKBENCH_FILE_MANAGER_SCREENSHOT) {
      await page.screenshot({path: process.env.WORKBENCH_FILE_MANAGER_SCREENSHOT, animations: "disabled"});
    }
    await dialog.getByRole("button", {name: "恢复默认"}).click();
    await page.getByText("已恢复 Windows 资源管理器", {exact: true}).waitFor();
    const restored = await (await page.request.get(endpoint)).json();
    assert.equal(restored.path, "");
    assert.equal(restored.args, "");
    console.log("File manager settings save, reload and restore OK");
  } finally {
    await page.close();
  }
}

async function smoke(url) {
  const browser=await chromium.launch({channel:process.env.WORKBENCH_BROWSER || "msedge"});
  try {
    if (process.env.WORKBENCH_REVIEW_ONLY) {
      return await checkReview(browser, url, process.env.WORKBENCH_REVIEW_SCREENSHOTS);
    }
    if (process.env.WORKBENCH_FILE_MANAGER_ONLY) return await verifyFileManagerSettings(browser, url);
    if (process.env.WORKBENCH_BOARD_TODO_PLANNER_ONLY) {
      return await verifyBoardTodoPlanner(browser, url, process.env.WORKBENCH_BOARD_TODO_PLANNER_SCREENSHOTS);
    }
    if (process.env.WORKBENCH_PROJECT_SIDEBAR_ONLY) return await verifyProjectSidebarOrder(browser, url);
    if (process.env.WORKBENCH_SIDEBAR_RESIZE_ONLY) return await verifySidebarResize(browser, url);
    if (process.env.WORKBENCH_BOARD_STATES_ONLY) return await verifyBoardSidebarStates(browser, url);
    if (process.env.WORKBENCH_HOME_UNDATED_ONLY) return await verifyHomeUndatedTodos(browser, url);
    await verifyDependencyMarkers(browser, url);
    if (process.env.WORKBENCH_TASK_ROW_DRAG_ONLY) return await verifyTaskOrder(browser, url);
    if (!process.env.WORKBENCH_SMOKE_READONLY) await verifyFileManagerSettings(browser, url);
    if (!process.env.WORKBENCH_SMOKE_READONLY) await verifyExpiryPage(browser, url);
    if (process.env.WORKBENCH_AGENT_LOCK_SCREENSHOT) {
      await verifyProjectAgentLock(browser, url, process.env.WORKBENCH_AGENT_LOCK_SCREENSHOT);
    }
    if (!process.env.WORKBENCH_SMOKE_READONLY) {
      await verifyProjectGitBadges(browser, url);
      await verifyBoardTodoSave(browser, url, process.env.WORKBENCH_BOARD_TODO_SCREENSHOT);
      await verifyHomeTodoLists(browser, url);
      await verifyHomeBatchToDos(browser, url);
      await verifyVersionBadge(browser, url);
      await verifyScheduleTodo(browser, url);
      await verifyCalendarRecords(browser, url, process.env.WORKBENCH_RECORD_SCREENSHOTS);
      if (process.env.WORKBENCH_RECORD_SMOKE_ONLY) return;
      await verifyCalendarSuggestions(browser, url, process.env.WORKBENCH_SUGGEST_SCREENSHOTS);
      await verifyPushPreview(browser, url);
      await verifyCalendarCompletionShelf(browser, url);
      await verifySyncRisk(browser, url);
      await verifyTaskOrder(browser, url);
      if (process.env.WORKBENCH_SUGGEST_SMOKE_ONLY) return;
    }
    await checkNavOrder(browser, url, process.env.WORKBENCH_NAV_SCREENSHOTS);
    console.log("nav order OK");
    if (process.env.WORKBENCH_WORKLOAD_SCREENSHOTS) {
      await captureWorkload(browser, url, process.env.WORKBENCH_WORKLOAD_SCREENSHOTS);
    }
    if (!process.env.WORKBENCH_SMOKE_READONLY) {
      await checkReview(browser, url, process.env.WORKBENCH_REVIEW_SCREENSHOTS);
      await verifyDragScroll(browser, url);
    }
    let interruptionExample = 0;
    for (const previous of ["", "table", "workload"]) {
      const context=await browser.newContext();
      const page=await context.newPage();
      const errors=[];
      page.on("pageerror",error=>errors.push(error.stack));
      page.on("console",message=>{if(message.type()==="error") errors.push(message.text() + " " + new URL(message.location().url || url).pathname);});
      page.on("response",response=>{if(!response.ok() && response.url().includes("/api/")) errors.push(response.status()+" "+new URL(response.url()).pathname);});
      if(process.env.WORKBENCH_SMOKE_READONLY) {
        await page.route("**/api/**", async route=>{
          const req=route.request();
          if(req.method() !== "GET" && new URL(req.url()).pathname.startsWith("/api/outlook/")) {
            return route.fulfill({json:{}});
          }
          return route.continue();
        });
      }
      if (!process.env.WORKBENCH_SMOKE_READONLY) {
        await page.route("**/api/projects/discoveries", route => route.fulfill({
          json:{projects:[{id:"smoke-discovery", name:"隔离的项目发现"}]},
        }));
        const seed = await page.request.post(url + "/api/outlook/pull");
        assert.ok(seed.ok(), await seed.text());
      }
      await context.addInitScript(value => localStorage.setItem("view", value), previous);
      await page.goto(url + "/#" + (previous || "home"));
      if (previous === "workload") {
        await page.locator(".workload-grid").waitFor({timeout:5000});
        await page.locator('[data-view="home"]').click();
      }
      await page.waitForURL("**/#home", {timeout:5000});
      for(const [view,title] of Object.entries(views)) {
        try {
          if(view !== "home") await page.locator('[data-view="'+view+'"]').click({timeout:5000});
          await page.waitForFunction(([view,title])=>{
            const section=document.getElementById(view+"-view");
            return !section.hidden && section.childElementCount &&
              document.title === title + " · AI Agent 工作台" && !document.querySelector(".page-heading h1");
          },[view,title],{timeout:5000});
          if (view === "todo" && !previous && !process.env.WORKBENCH_SMOKE_READONLY) {
            await checkTodoSelection(page, url, process.env.WORKBENCH_TODO_SCREENSHOTS);
          }
          if (view === "home" && !process.env.WORKBENCH_SMOKE_READONLY) {
            const row = page.locator("#home-view .outlook-list-row").filter({hasText:"首页待办回归"});
            await row.locator(".todo-list-name").waitFor({timeout:5000});
            await row.locator(".todo-category-tag").waitFor({timeout:5000});
          }
          if(view === "workload") await page.locator(".workload-grid").waitFor({timeout:5000});
          await page.waitForLoadState("networkidle",{timeout:6000});
          await assertStyledButtons(page);
          if (view === "workload") {
            await page.locator(".workload-month-label").first().waitFor({timeout:5000});
            await checkWorkloadDayGrid(page);
            const day = page.locator(".workload-day[data-day]").last();
            const hoverPeriod = async period => {
              await period.scrollIntoViewIfNeeded();
              await page.mouse.move(0, 0);
              await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
              await period.hover();
              await page.getByRole("tooltip").waitFor({timeout:5000});
            };
            await hoverPeriod(day);
            assert.equal(await page.getByRole("tooltip").textContent(), await day.getAttribute("aria-label"));
            await day.click();
            await page.getByRole("button", {name:"清除日期选择"}).click();
            for (const mode of ["周", "月"]) {
              await page.getByRole("button", {name:mode, exact:true}).click();
              const column = page.locator(".workload-column:enabled").last();
              await hoverPeriod(column);
              if (mode === "周") await checkWorkloadBarCounts(page);
              await column.click();
              await page.locator(".workload-selection").waitFor({timeout:5000});
              await assertStyledButtons(page);
              await page.getByRole("button", {name:"清除日期选择"}).click();
            }
          }
          if (view === "board" && !process.env.WORKBENCH_SMOKE_READONLY) {
            const discovery = page.locator(".project-discoveries");
            await discovery.locator(".plain").first().waitFor({timeout:5000});
            const screenshots = process.env.WORKBENCH_SMOKE_SCREENSHOTS;
            if (screenshots && !previous) {
              await discovery.screenshot({path:join(screenshots, "discovery-actions.png")});
            }
            await page.evaluate(() => localStorage.setItem("wb-board-project-filter", JSON.stringify(["active", "dormant"])));
            await page.reload();
            await page.locator(".task-row").first().waitFor({timeout:5000});
            assert.equal(await page.locator("#board-toggle-status").count(), 0);
            const planButton = page.locator("#board-plan"), executeButton = page.locator("#board-execute");
            assert.equal(await planButton.isVisible(), false, "Plan prompt button hidden without a selection");
            assert.equal(await executeButton.isVisible(), false, "Execute prompt button hidden without a selection");
            if (screenshots && !previous) await page.locator(".page-heading").screenshot({path:join(screenshots, "prompt-buttons-none.png")});
            const pickedRow = page.locator(".task-row").filter({hasText: "执行总结示例"});
            await pickedRow.locator(".todo-detail").click({modifiers:["Control"]});
            await executeButton.waitFor({timeout:5000});
            assert.match(await executeButton.textContent(), /（1）$/);
            assert.equal(await planButton.isVisible(), true);
            if (screenshots && !previous) await page.locator(".page-heading").screenshot({path:join(screenshots, "prompt-buttons-selected.png")});
            await page.locator("#board-selection").getByRole("button", {name:"取消选择", exact:true}).click();
            await executeButton.waitFor({state:"hidden", timeout:5000});
            assert.equal(await planButton.isVisible(), false);
            await pickedRow.locator(".todo-detail").click({modifiers:["Control"]});
            await executeButton.waitFor({timeout:5000});
            await page.keyboard.press("Escape");
            await executeButton.waitFor({state:"hidden", timeout:5000});
            const panel = page.locator(".task-panel");
            const rowIn = (title, label) => page.locator(".task-row").filter({hasText: title})
              .filter({has: page.locator(".task-row-status").getByText(label, {exact:true})});
            const runningTitle = "中断执行回归 " + ++interruptionExample;
            const runningCard = rowIn(runningTitle, "执行中");
            await runningCard.getByText("可能已中断", {exact:true}).waitFor({timeout:5000});
            await runningCard.scrollIntoViewIfNeeded();
            const menuActions = await runningCard.evaluate(card => {
              card.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true, clientX:400, clientY:240}));
              return [...document.querySelectorAll('.context-menu [role="menuitem"]')]
                .filter(item => item.title === "请先确认执行者已经停止").map(item => item.textContent);
            });
            assert.deepEqual(menuActions, ["中止并重新派发", "中止", "放弃"]);
            await page.keyboard.press("Escape");
            await runningCard.click();
            await panel.getByText("AI 正在处理", {exact:true}).waitFor({timeout:5000});
            for (const name of ["中止并重新派发", "中止", "放弃"]) {
              const button = panel.getByRole("button", {name, exact:true});
              assert.equal(await button.getAttribute("title"), "请先确认执行者已经停止");
            }
            if (screenshots && !previous) await page.screenshot({path:join(screenshots, "running-task-actions.png"), animations:"disabled"});
            await panel.getByRole("button", {name:"中止并重新派发", exact:true}).click();
            await rowIn(runningTitle, "已派发").waitFor({state:"attached", timeout:5000});
            const redispatched = page.locator("#toast");
            await redispatched.getByRole("button", {name:"复制执行提示词", exact:true}).waitFor({timeout:5000});
            assert.match(await redispatched.textContent(), /^已重新派发，可复制执行提示词/);
            await page.locator(".task-row").filter({hasText: "执行总结示例"}).click({timeout:5000});
            const executionSummary = panel.locator(".task-round > section").filter({has: page.getByRole("heading", {name:"执行结果", exact:true})});
            await executionSummary.getByRole("heading", {name:"执行结果", exact:true}).waitFor({timeout:5000});
            assert.match(await executionSummary.innerText(), /打开详情即可查看本轮结果/);
            const goal = panel.getByRole("heading", {name:"目标", exact:true});
            assert.ok((await goal.boundingBox()).y < (await executionSummary.boundingBox()).y);
            const record = panel.locator(".task-execution-record");
            await record.waitFor({state:"visible", timeout:5000});
            const summaryImage = executionSummary.locator(".md-image img");
            await summaryImage.waitFor({timeout:5000});
            await page.waitForFunction(image => image.complete && image.naturalWidth > 0,
              await summaryImage.elementHandle(), {timeout:5000});
            assert.equal(await summaryImage.getAttribute("alt"), "看板截图");
            if (screenshots && !previous) await panel.screenshot({path:join(screenshots, "execution-summary.png")});
            await summaryImage.click();
            const imagePreview = page.locator(".task-image-preview");
            await imagePreview.waitFor({timeout:5000});
            await page.waitForFunction(image => image.complete && image.naturalWidth > 0,
              await imagePreview.locator("img").elementHandle(), {timeout:5000});
            await page.waitForTimeout(400);
            if (screenshots && !previous) await page.screenshot({path:join(screenshots, "execution-summary-preview.png")});
            await imagePreview.getByRole("button", {name:"关闭", exact:true}).click();
            await imagePreview.waitFor({state:"detached", timeout:5000});
            await page.locator(".task-row").filter({hasText: "旧执行记录示例"}).click({timeout:5000});
            assert.equal(await panel.getByText("本轮尚无交付结果", {exact:true}).count(), 0);
            await panel.locator(".task-execution-record").waitFor({state:"visible", timeout:5000});
            const card = page.locator(".task-row").filter({hasText: "审核样式回归"});
            await card.click({timeout:5000});
            const feedback = page.locator(".task-feedback-merged-item").filter({hasText:"只使用隔离的审核数据。"});
            await feedback.getByRole("button", {name:"删除", exact:true}).waitFor({timeout:5000});
            await assertStyledButtons(page);
            const tops = await feedback.locator(".todo-meta, button").evaluateAll(nodes =>
              nodes.map(node => { const rect = node.getBoundingClientRect(); return rect.y + rect.height / 2; }));
            assert.ok(Math.max(...tops) - Math.min(...tops) < 2, "Feedback prefix and actions share a row");
            if (screenshots && !previous) {
              for (const scheme of ["light", "dark"]) {
                await page.emulateMedia({colorScheme:scheme});
                await assertStyledButtons(page);
                await feedback.screenshot({path:join(screenshots, "feedback-" + scheme + ".png")});
              }
              await page.emulateMedia({colorScheme:"light"});
            }
            await feedback.getByText("只使用隔离的审核数据。").dblclick();
            const editor = page.getByRole("textbox", {name:"审核意见"});
            await editor.waitFor({timeout:5000});
            await assertStyledButtons(page);
            await page.locator(".task-inline-feedback-editor").getByRole("button", {name:"取消", exact:true}).click();
            await feedback.click({button:"right"});
            const menu = page.locator(".context-menu");
            await menu.getByText("编辑审核意见", {exact:true}).waitFor({timeout:5000});
            await assertStyledButtons(page);
            await menu.getByText("编辑审核意见", {exact:true}).click();
            await editor.waitFor({timeout:5000});
            await page.locator(".task-inline-feedback-editor").getByRole("button", {name:"取消", exact:true}).click();
            const column = label => rowIn("审核样式回归", label);
            await panel.getByRole("button", {name:"退回重新规划", exact:true}).click();
            await page.getByRole("button", {name:"确认退回重新规划", exact:true}).click();
            await column("待规划").waitFor({state:"attached", timeout:5000});
            const undoReturn = page.locator("#toast").getByRole("button", {name:"撤销", exact:true});
            await undoReturn.waitFor({timeout:5000});
            await assertStyledButtons(page);
            await undoReturn.click();
            await column("待确认").waitFor({state:"attached", timeout:5000});
          }
          const failure = page.locator("#toast.toast-error:popover-open");
          assert.equal(await failure.count(), 0, await failure.allTextContents());
          assert.deepEqual(errors,[]);
          console.log((previous || "clean")+" "+view+" OK");
        } catch(error) {
          console.error((previous || "clean")+" "+view+": "+error.message, errors);
          process.exitCode=1;
          errors.length=0;
        }
      }
      await context.close();
    }
    if (!process.env.WORKBENCH_SMOKE_READONLY) {
      await verifyBoardTodoPlanner(browser, url, process.env.WORKBENCH_BOARD_TODO_PLANNER_SCREENSHOTS);
      await verifyProjectSidebarOrder(browser, url);
      await verifySidebarResize(browser, url);
      await verifyBoardSidebarStates(browser, url);
      await verifyHomeUndatedTodos(browser, url);
    }
  } finally {
    await browser.close();
  }
}

smoke(process.env.WORKBENCH_SMOKE_URL || "http://127.0.0.1:18768").catch(error=>{
  console.error(error);
  process.exitCode=1;
});
