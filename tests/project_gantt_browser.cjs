const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert = require("node:assert/strict");
const {join} = require("node:path");
const {mkdir} = require("node:fs/promises");
const url = process.env.WORKBENCH_SMOKE_URL || "http://127.0.0.1:18768";
const today = new Intl.DateTimeFormat("sv-SE", {timeZone: "Asia/Shanghai"}).format(new Date());
const day = offset => new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);

async function run() {
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, colorScheme: "light"});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(12000);
    const all = (await (await page.request.get(url + "/api/projects?activity=false")).json()).projects;
    const first = all.find(project => project.name === "smoke");
    const second = all.find(project => project.source === "拖动测试 01");
    let demo = null;
    await page.route(/\/api\/projects(?:\?.*)?$/, async route => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await page.request.get(url + "/api/projects?activity=false");
      const data = await response.json();
      data.projects = demo ?? data.projects.filter(project => [first.id, second.id].includes(project.id));
      await route.fulfill({response, json: data});
    });
    await page.route(/\/api\/tasks\?include_archived_projects=true$/, async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.tasks.push({project_id: first.id, status: "done", completed: day(3), title: "演示完成标记"});
      await route.fulfill({response, json: data});
    });
    const scheduleUrl = id => url + "/api/projects/" + id + "/schedule";
    async function write(id, dates) {
      assert.ok((await page.request.put(scheduleUrl(id), {data: dates})).ok());
    }
    const afterSave = (id, code = 200) => page.waitForResponse(response => response.url() === scheduleUrl(id) &&
      response.request().method() === "PUT" && response.status() === code);
    await write(first.id, {});
    await write(second.id, {});
    await page.goto(url + "/#projects");
    const start = page.getByLabel("smoke 开始日期", {exact: true});
    const end = page.getByLabel("smoke 结束日期", {exact: true});
    await start.waitFor();
    await Promise.all([afterSave(first.id), start.fill(day(-2))]);
    await page.getByText("已保存开始日期", {exact: true}).waitFor();
    await Promise.all([afterSave(first.id), end.fill(day(4))]);
    await page.getByText("已保存结束日期", {exact: true}).waitFor();
    const choose = label => page.getByRole("radio", {name: label, exact: true}).click();
    const enterGantt = async () => {
      await Promise.all([
        page.waitForResponse(response => response.url().includes("/api/tasks?include_archived_projects=true")),
        choose("甘特图"),
      ]);
      await page.waitForFunction(() => !wb.loading && document.querySelector(".gantt-today-label")?.offsetWidth);
    };
    const track = id => page.locator('.gantt-track[data-id="' + id + '"]');
    const bar = track(first.id).locator(".gantt-bar");
    const scroll = page.locator(".gantt-scroll");
    const tip = page.locator(".gantt-tooltip");
    const todayMark = page.locator(".gantt-today-label");
    const center = () => page.evaluate(() => {
      const node = document.querySelector(".gantt-today-label");
      const bounds = node.getBoundingClientRect();
      return bounds.x + bounds.width / 2;
    });
    await enterGantt();
    await bar.waitFor();
    const todayX = await center();
    for (const [label, name] of [["年", "year"], ["日", "day"], ["月", "month"]]) {
      await choose(label);
      await page.locator('.gantt-scroll[data-scale="' + name + '"]').waitFor();
      const mark = await center();
      assert.ok(Math.abs(mark - todayX) < 2, name + " center: " + mark + " vs " + todayX + " / " +
        JSON.stringify(await scroll.evaluate(node => [node.scrollLeft, node.clientWidth, node.scrollWidth, projectGantt.center])));
      assert.equal(await todayMark.isVisible(), true);
    }
    assert.ok(await page.locator(".gantt-cell.weekend").count() > 0);
    const scrollBox = await scroll.boundingBox();
    await page.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + scrollBox.height / 2);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -100);
    await page.keyboard.up("Control");
    await page.locator('.gantt-scroll[data-scale="day"]').waitFor();
    await choose("月");
    const width = await page.locator(".gantt-cell").first().evaluate(node => node.offsetWidth);

    async function beginDrag(locator, delta) {
      await locator.hover();
      const {x, y, width: w, height: h} = await locator.boundingBox();
      await page.mouse.move(x + w / 2, y + h / 2);
      await page.mouse.down();
      await page.mouse.move(x + w / 2 + delta, y + h / 2, {steps: 6});
      await tip.waitFor();
      const rect = await tip.boundingBox();
      const viewport = page.viewportSize();
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= viewport.width &&
        rect.y + rect.height <= viewport.height, JSON.stringify(rect));
      assert.equal(await page.getByRole("menu").count(), 0);
    }
    async function assertBar(a, b, locator = bar) {
      await locator.and(page.locator('[data-start="' + a + '"][data-end="' + b + '"]')).waitFor();
    }

    await assertBar(day(-2), day(4));
    await beginDrag(bar.locator(".gantt-handle.end"), 3 * width);
    assert.equal(await tip.locator("strong").getAttribute("data-date"), day(7));
    assert.match(await tip.innerText(), /结束 .* · 10 天/);
    assert.equal(await page.locator(".gantt-cell.landing").getAttribute("data-day"), day(7));
    await Promise.all([afterSave(first.id), page.mouse.up()]);
    await assertBar(day(-2), day(7));
    await choose("列表");
    assert.equal(await end.inputValue(), day(7));
    await enterGantt();
    await beginDrag(bar, 3 * width);
    assert.equal(await tip.locator(".gantt-offset").innerText(), "+3 天");
    await Promise.all([afterSave(first.id), page.mouse.up()]);
    await assertBar(day(1), day(10));
    await choose("列表");
    assert.equal(await start.inputValue(), day(1));
    assert.equal(await end.inputValue(), day(10));
    await enterGantt();

    let cancelledRequests = 0;
    const count = request => {
      if (request.url() === scheduleUrl(first.id) && request.method() === "PUT") cancelledRequests++;
    };
    page.on("request", count);
    await beginDrag(bar.locator(".gantt-handle.start"), -width);
    const edge = page.viewportSize().width - 2;
    const draggedRow = await bar.boundingBox();
    await page.mouse.move(edge, draggedRow.y + draggedRow.height / 2);
    const edgeTip = await tip.boundingBox();
    assert.ok(edgeTip.x >= 0 && edgeTip.x + edgeTip.width < edge);
    await bar.dispatchEvent("contextmenu", {button: 2, clientX: edge});
    assert.equal(await page.getByRole("menu").count(), 0);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await tip.waitFor({state: "hidden"});
    await assertBar(day(1), day(10));
    assert.equal(cancelledRequests, 0);
    page.off("request", count);

    const fail = route => route.fulfill({status: 400, json: {detail: "测试保存失败"}});
    await page.route(scheduleUrl(first.id), fail);
    await beginDrag(bar.locator(".gantt-handle.end"), width);
    await Promise.all([afterSave(first.id, 400), page.mouse.up()]);
    await page.getByText("测试保存失败", {exact: true}).waitFor();
    await page.locator(".gantt-preview").waitFor({state: "hidden"});
    await assertBar(day(1), day(10));
    await page.unroute(scheduleUrl(first.id), fail);

    const emptyTrack = track(second.id);
    const x = await center();
    const {y, height} = await emptyTrack.boundingBox();
    const beforePan = await scroll.evaluate(node => node.scrollLeft);
    await page.mouse.move(x + 2 * width, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + 6 * width, y + height / 2, {steps: 5});
    await page.mouse.up();
    assert.ok(await scroll.evaluate(node => node.scrollLeft) < beforePan);
    assert.equal(await tip.isVisible(), false);
    await page.mouse.dblclick(x, y + height / 2);
    const createDialog = page.locator("#dialog");
    await createDialog.getByLabel("开始日期", {exact:true}).fill(day(2));
    await createDialog.getByLabel("结束日期", {exact:true}).fill(day(6));
    await Promise.all([afterSave(second.id), createDialog.getByRole("button", {name:"保存", exact:true}).click()]);
    const created = emptyTrack.locator(".gantt-bar");
    await assertBar(day(2), day(6), created);

    await write(second.id, {end: day(6)});
    await page.reload();
    await assertBar("", day(6), created);
    await beginDrag(created.locator(".gantt-handle.start"), -2 * width);
    await Promise.all([afterSave(second.id), page.mouse.up()]);
    await assertBar(day(4), day(6), created);
    await choose("日");
    await page.reload();
    await page.locator('.gantt-scroll[data-scale="day"]').waitFor();
    await assertBar(day(1), day(10));

    await write(second.id, {start: "2028-01-01", end: "2028-01-31"});
    await page.reload();
    await assertBar("2028-01-01", "2028-01-31", created);
    await choose("年");
    const monthWidth = await page.locator(".gantt-cell").first().evaluate(node => node.offsetWidth);
    await beginDrag(created.locator(".gantt-handle.end"), monthWidth);
    assert.equal(await tip.locator("strong").getAttribute("data-date"), "2028-02-29");
    assert.equal(await page.locator(".gantt-cell.landing").getAttribute("data-day"), "2028-02-01");
    await Promise.all([afterSave(second.id), page.mouse.up()]);
    await assertBar("2028-01-01", "2028-02-29", created);

    const shots = process.env.WORKBENCH_SCREENSHOTS;
    if (shots) await mkdir(shots, {recursive: true});
    const row = id => page.locator('.gantt-row[data-id="' + id + '"]');
    const name = id => row(id).locator(".gantt-project");
    const menu = page.locator(".context-menu");
    await choose("月");
    await page.locator(".gantt-tools").getByRole("button", {name: "今天", exact: true}).click();
    const marker = bar.locator('.gantt-marker[title="演示完成标记"]');
    await marker.hover();
    assert.equal(await marker.getAttribute("aria-label"), "演示完成标记");
    await bar.click({button: "right"});
    await menu.getByRole("menuitem", {name: "设置开始日期…", exact: true}).waitFor();
    assert.equal(await row(first.id).getAttribute("aria-selected"), "true");
    assert.match(await bar.getAttribute("title"), /开放 Agent 任务/);
    assert.ok(await bar.locator(".gantt-marker[title]").count() > 0);
    if (shots) await page.screenshot({path: join(shots, "gantt-project-menu.png"), animations: "disabled"});
    const before = await bar.evaluate(node => Number.parseFloat(node.style.left));
    await menu.getByRole("menuitem", {name: "设置开始日期…", exact: true}).click();
    const dialog = page.locator("#dialog");
    await dialog.getByLabel("开始日期", {exact: true}).fill(day(2));
    await Promise.all([afterSave(first.id), dialog.getByRole("button", {name: "保存", exact: true}).click()]);
    await assertBar(day(2), day(10));
    assert.ok(await bar.evaluate((node, oldLeft) => Number.parseFloat(node.style.left) > oldLeft, before));

    await write(second.id, {});
    await page.reload();
    await name(second.id).click({button: "right"});
    await menu.getByRole("menuitem", {name: "项目详情与日期…", exact: true}).waitFor();
    assert.equal(await row(second.id).getAttribute("aria-selected"), "true");
    await page.keyboard.press("Escape");
    await name(first.id).click({modifiers: ["Control"]});
    await bar.click({button: "right"});
    await menu.getByRole("menuitem", {name: "批量设置开始日期…", exact: true}).waitFor();
    await page.keyboard.press("Escape");
    await name(first.id).click();
    await name(second.id).click({modifiers: ["Shift"]});
    assert.equal(await page.locator(".gantt-row[aria-selected=true]").count(), 2);
    await page.getByRole("button", {name: "取消选择", exact: true}).click();
    await name(first.id).click({button: "right"});
    const changed = page.waitForResponse(response => response.url() === url + "/api/projects" &&
      response.request().method() === "POST" && response.ok());
    await menu.getByRole("menuitem", {name: "设为休眠", exact: true}).click();
    await changed;
    await row(first.id).locator(".pill.state-dormant").waitFor();
    await choose("列表");
    const listRow = page.locator('.mac-row[data-id="' + first.id + '"]');
    assert.match(await listRow.getByRole("button", {name: "smoke 的状态"}).innerText(), /^休眠/);
    for (const control of [start, end]) {
      await control.click();
      assert.equal(await control.isEnabled(), true);
      await page.keyboard.press("Escape");
    }
    assert.equal(await start.inputValue(), day(2));
    assert.equal(await end.inputValue(), day(10));

    demo = all.map((project, index) => ({
      ...project, start: day(-2), end: day(8),
      status: ["active", "dormant", "archived"][index % 3],
    }));
    await page.reload();
    await enterGantt();
    const filter = label => page.locator("#projects-sidebar").getByRole("group", {name: label, exact:true});
    async function assertFilterRows(label) {
      const group = filter(label);
      const options = group.locator("label");
      await options.first().waitFor();
      for (const option of await options.all()) {
        await option.scrollIntoViewIfNeeded();
        assert.ok(await option.evaluate(node => {
          const r = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }), await option.innerText());
      }
      return group.getByRole("checkbox");
    }
    async function checkStatus() {
      const boxes = await assertFilterRows("状态");
      const last = boxes.last();
      const state = await last.inputValue();
      await boxes.first().uncheck();
      assert.equal(await page.locator(".gantt-row[data-id]").count(), 0);
      await last.check();
      const selected = await page.evaluate(() => wb.statusFilter);
      assert.deepEqual(selected, [state]);
      assert.equal(await page.locator(".gantt-row[data-id]").count(), demo.filter(project => project.status === state).length);
      await boxes.first().check();
      await page.keyboard.press("Escape");
    }
    for (const scale of ["年", "月", "日"]) {
      await choose(scale);
      await checkStatus();
    }
    await scroll.evaluate(node => { node.scrollTop = 240; });
    await page.waitForFunction(() => document.querySelector(".gantt-scroll").scrollTop > 0);
    assert.ok(await filter("状态").evaluate(node => {
      const r = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
    await assertFilterRows("来源");
    await page.keyboard.press("Escape");
    await checkStatus();
    await assertFilterRows("状态");
    if (shots) await page.screenshot({path: join(shots, "gantt-status-filter.png"), animations: "disabled"});
    await page.keyboard.press("Escape");

    const folder = process.env.WORKBENCH_GANTT_SCREENSHOTS;
    if (folder) {
      // Dates and labels below are demonstration data for screenshots only.
      demo = [
        ["产品设计与原型", -128, 34, "active"],
        ["数据归档与交接", -42, -11, "archived"],
        ["验收与问题复盘", -16, -3, "active"],
        ["交互细节打磨", -6, 5, "active"],
        ["可用性验证", -1, 12, "dormant"],
        ["下一阶段规划", 5, 48, "dormant"],
        ["使用说明更新", null, null, "dormant"],
      ].map(([name, from, to, status], index) => ({
        ...all[index], name, status, start: from === null ? null : day(from), end: to === null ? null : day(to),
      }));
      await page.reload();
      await page.getByRole("button", {name: demo[0].name, exact: true}).waitFor();
      for (const [label, name] of [["年", "year"], ["月", "month"], ["日", "day"]]) {
        await choose(label);
        await page.locator(".gantt-tools").getByRole("button", {name: "今天", exact: true}).click();
        assert.ok(await page.locator(".gantt-row:not(.gantt-head) .gantt-label").first().evaluate(node => {
          const r = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(r.left + 10, r.top + r.height / 2));
        }), "The fixed project column stays above scrolled bars");
        await page.locator(".gantt-panel").screenshot({path: join(folder, "gantt-" + name + ".png"), animations: "disabled"});
      }
      await page.emulateMedia({colorScheme: "dark"});
      assert.equal(await page.locator(".gantt-panel").evaluate(node =>
        getComputedStyle(node).getPropertyValue("--gantt-surface").trim()), "#25272d");
    }
    assert.deepEqual(errors, []);
    console.log("Edge Gantt filters, project menus, selection, scales, drag previews and saves passed");
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
