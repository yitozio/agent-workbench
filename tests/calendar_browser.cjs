const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require(process.env.CALENDAR_PLAYWRIGHT || "playwright");

async function main() {
  const browser = await chromium.launch({executablePath: process.env.CALENDAR_CHROMIUM, channel: process.env.CALENDAR_CHROMIUM ? undefined : "msedge"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 1050}, reducedMotion: "reduce"});
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const url = process.env.CALENDAR_TEST_URL || "http://127.0.0.1:18766";
    const seed = await page.request.post(url + "/api/outlook/pull");
    assert.ok(seed.ok(), await seed.text());
    const state = async () => (await (await page.request.get(url + "/api/state")).json()).items;
    const before = await state();
    const toast = page.locator("#toast");
    const menu = page.locator(".context-menu");
    const confirmation = page.locator("#confirm-dialog");
    const find = (items, title) => items.find(item => item.title === "Fixture " + title);
    const bar = page.locator("#calendar-selection");
    const card = title => page.locator(".event").filter({hasText: "Fixture " + title});
    const day = index => page.locator(".day[data-day]").nth(index);
    const mode = name => page.locator('[data-mode="' + name + '"]').click();
    const gridShots = process.env.CALENDAR_GRID_SCREENSHOTS;
    const shots = process.env.CALENDAR_BATCH_SCREENSHOTS && path.resolve(process.env.CALENDAR_BATCH_SCREENSHOTS);
    const timeline = index => day(index).locator(".calendar-time-column");
    const pinnedMorning = () => page.locator("#calendar-grid").evaluate(async grid => {
      grid.scrollTop = grid.querySelector(".calendar-time-column").offsetHeight * 8 / 24;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const expectCount = async count => {
      await bar.getByText(new RegExp("^已选 " + count + " 条")).waitFor();
      assert.equal(await page.locator(".event-selected").count(), count);
    };
    const waitBatch = async act => {
      const response = page.waitForResponse(r => r.url().endsWith("/api/bulk") && r.request().method() === "POST");
      await act();
      const result = await response;
      assert.ok(result.ok(), await result.text());
      return result.request().postDataJSON();
    };
    async function boxThrough(lastDay, count, append = false) {
      await pinnedMorning();
      const first = await timeline(0).boundingBox();
      const last = await timeline(lastDay).boundingBox();
      const beta = await card("Beta").boundingBox();
      const x = first.x + 1;
      const y = first.y + 8.6 * first.height / 24;
      if (append) await page.keyboard.down("Control");
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 3, y);
      assert.equal(await page.locator(".calendar-marquee").count(), 0);
      await page.mouse.move(last.x + last.width - 2, beta.y + beta.height, {steps: 12});
      await page.locator(".calendar-marquee").waitFor();
      if (count === 3 && !append && process.env.CALENDAR_BATCH_SCREENSHOTS) await page.screenshot({path: path.join(shots, "01-marquee.png")});
      await page.mouse.up();
      if (append) await page.keyboard.up("Control");
      await expectCount(count);
    }
    await page.goto(url + "/#calendar");
    await mode("week");
    await card("Beta").waitFor();
    const scale = page.locator("#calendar-slot-minutes");
    const grid = page.locator("#calendar-grid");
    const assertFillsViewport = async () => {
      const layout = await grid.evaluate(node => {
        const viewport = node.closest(".calendar-scroll");
        const workspace = node.closest(".workspace");
        const rightRail = workspace.querySelector("#calendar-completions-panel:not([hidden])");
        const bottom = rightRail && innerWidth < 900
          ? rightRail.getBoundingClientRect().top : workspace.getBoundingClientRect().bottom;
        return {
          bottomGap: bottom - viewport.getBoundingClientRect().bottom,
          gridHeight: node.clientHeight, viewportHeight: viewport.clientHeight,
          pageOverflow: document.documentElement.scrollHeight - innerHeight,
          horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      assert.ok(Math.abs(layout.bottomGap) <= 2, JSON.stringify(layout));
      assert.ok(layout.pageOverflow <= 1 && layout.horizontalOverflow <= 1, JSON.stringify(layout));
      assert.equal(layout.gridHeight, layout.viewportHeight);
      return layout;
    };
    for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1080]]) {
      await page.setViewportSize({width, height});
      for (const view of ["day", "week"]) {
        await mode(view);
        const layout = await assertFillsViewport();
        if (width === 1440) assert.ok(layout.gridHeight > height * 0.68, JSON.stringify(layout));
      }
    }
    await scale.selectOption("60");
    assert.equal(await grid.evaluate(node => node.scrollHeight - node.clientHeight), 0);
    await scale.selectOption("30");
    const sticky = await grid.evaluate(node => {
      node.scrollTop = 200;
      const top = node.getBoundingClientRect().top;
      return [node.scrollTop,
        node.querySelector(".day-head").getBoundingClientRect().top - top,
        node.querySelector(".calendar-all-day").getBoundingClientRect().top - top,
        parseFloat(getComputedStyle(node).getPropertyValue("--day-header-height"))];
    });
    assert.ok(sticky[0] > 0 && Math.abs(sticky[1]) < 1 && Math.abs(sticky[2] - sticky[3]) < 1);
    await mode("month");
    await assertFillsViewport();
    const weeks = await grid.locator(".day:nth-child(7n + 1)").evaluateAll(
      days => days.map(node => node.getBoundingClientRect().height));
    assert.ok(weeks.length >= 4 && Math.max(...weeks) - Math.min(...weeks) <= 1);
    await page.setViewportSize({width: 850, height: 900});
    await mode("week");
    await assertFillsViewport();
    for (const toggle of ["#calendar-sidebar-toggle", "#calendar-completions-sidebar-toggle"]) {
      await page.locator(toggle).click();
      await assertFillsViewport();
      await page.locator(toggle).click();
      await assertFillsViewport();
    }
    await page.setViewportSize({width: 1440, height: 900});
    await scale.selectOption("60");
    if (process.env.CALENDAR_FILL_SCREENSHOT) await page.screenshot({path: process.env.CALENDAR_FILL_SCREENSHOT});
    await page.setViewportSize({width: 1440, height: 1050});
    const alpha = card("Alpha");
    const alphaHeight = () => alpha.evaluate(node => node.offsetHeight);
    async function verifyTimeGrid(minutes) {
      const grid = await timeline(0).evaluate(column => {
        const ruler = column.closest(".calendar-timeline").querySelectorAll(".calendar-time-ruler span");
        const ticks = [...ruler].map(tick => ({
          label: tick.textContent,
          y: tick.getBoundingClientRect().top,
          height: tick.offsetHeight,
        }));
        const style = getComputedStyle(column);
        return {ticks, top: column.getBoundingClientRect().top, height: column.offsetHeight,
          backgroundSize: style.backgroundSize, backgroundImage: style.backgroundImage};
      });
      const slotHeight = minutes === 120 ? 56 : 28;
      assert.equal(grid.ticks.length, 1440 / minutes);
      for (const [index, tick] of grid.ticks.entries()) {
        const minute = index * minutes;
        const label = String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
        assert.equal(tick.label, label);
        assert.equal(tick.height, slotHeight);
        assert.ok(Math.abs(tick.y - grid.top - index * slotHeight) < 1);
      }
      assert.equal(grid.height, grid.ticks.length * slotHeight);
      assert.match(grid.backgroundImage, /^url\("data:image\/svg\+xml/);
      assert.ok(grid.backgroundImage.includes("stroke-opacity='.18'"));
      if (minutes === 30) assert.match(grid.backgroundImage, /color-mix|0\.0[789]/);
      assert.ok(grid.backgroundSize.startsWith(minutes === 30 ? "9px 56px" : "9px 28px"));
    }
    await scale.selectOption("30");
    await verifyTimeGrid(30);
    if (gridShots) await page.screenshot({path: path.join(gridShots, "soft-half-hour-grid.png")});
    assert.ok(Math.abs(await alphaHeight() - 84) <= 1);
    assert.equal(await alpha.locator(".event-time").count(), 0);
    assert.match(await alpha.getAttribute("title"), /09:00–10:30/);
    if (shots) await page.screenshot({path: path.join(shots, "time-scale.png")});
    await scale.selectOption("120");
    await verifyTimeGrid(120);
    if (gridShots) await page.screenshot({path: path.join(gridShots, "soft-two-hour-grid.png")});
    if (shots) await page.screenshot({path: path.join(shots, "two-hour-grid.png")});
    assert.ok(Math.abs(await alphaHeight() - 42) <= 1);
    await page.reload();
    await alpha.waitFor();
    assert.equal(await scale.inputValue(), "120");
    await scale.selectOption("60");
    await verifyTimeGrid(60);
    assert.ok(Math.abs(await alphaHeight() - 42) <= 1);
    await pinnedMorning();
    if (process.env.CALENDAR_HOURLY_GRID_SCREENSHOT) await page.screenshot({path: process.env.CALENDAR_HOURLY_GRID_SCREENSHOT});
    const rightClick = title => card(title).click({button: "right"});
    const menuAction = name => menu.getByRole("menuitem", {name, exact: true});
    async function undo() {
      await toast.getByRole("button", {name: "撤销"}).click();
      await toast.getByText("已撤销上次本地编辑").waitFor();
      assert.deepEqual(await state(), before);
    }
    async function checkDayMove(payload) {
      assert.deepEqual([payload.action, payload.value, payload.ids], ["days", 1, [find(before, "Alpha").local_id]]);
      const moved = find(await state(), "Alpha");
      for (const field of ["start_at", "end_at"]) {
        assert.equal(Date.parse(moved[field]) - Date.parse(find(before, "Alpha")[field]), 86400000);
      }
      await undo();
    }
    async function confirmDelete(title) {
      await confirmation.getByText("删除日程「Fixture " + title + "」？").waitFor();
      const payload = await waitBatch(() => confirmation.getByRole("button", {name: "删除", exact: true}).click());
      assert.deepEqual(payload.ids, [find(before, title).local_id]);
      await toast.getByText("已删除 1 条，可撤销").waitFor();
    }

    await rightClick("Alpha");
    await menuAction("移动…").waitFor();
    assert.ok(await menuAction("删除").isEnabled());
    if (shots) await page.screenshot({path: path.join(shots, "05-single-menu.png")});
    await menuAction("移动…").click();
    await checkDayMove(await waitBatch(() => page.locator("#dialog").getByRole("button", {name: "移动", exact: true}).click()));
    await rightClick("Alpha");
    await menuAction("删除").click();
    await confirmDelete("Alpha");
    await card("Alpha").waitFor({state: "hidden"});
    await undo();

    await pinnedMorning();
    const single = await card("Alpha").boundingBox();
    const nextDay = await timeline(1).boundingBox();
    const snapped = await waitBatch(async () => {
      await page.mouse.move(single.x + 15, single.y + 7.5);
      await page.mouse.down();
      await page.mouse.move(nextDay.x + nextDay.width / 2, nextDay.y + 9.3 * nextDay.height / 24 + 7.5, {steps: 14});
      await page.locator(".calendar-drop-label").getByText(/移动 1 条到/).waitFor();
      if (shots) await page.screenshot({path: path.join(shots, "06-single-drag.png")});
      await page.mouse.up();
    });
    assert.deepEqual([snapped.action, snapped.value, snapped.ids.length], ["minutes", 1455, 1]);
    await undo();
    for (const title of ["Alpha", "Beta"]) await card(title).click({modifiers: ["Control"]});
    await expectCount(2);
    await rightClick("Gamma");
    await bar.waitFor({state: "hidden"});
    await menuAction("删除").click();
    await confirmDelete("Gamma");
    await card("Gamma").waitFor({state: "hidden"});
    assert.equal(await card("Alpha").count(), 1);
    assert.equal(await card("Beta").count(), 1);
    await undo();

    await rightClick("Readonly");
    assert.ok(await menuAction("查看日程").isEnabled());
    for (const label of ["移动…", "删除"]) {
      assert.ok(await menuAction(label).isDisabled());
      assert.equal(await menuAction(label).getAttribute("title"), "只读日程不能移动或删除");
    }
    await page.keyboard.press("Escape");
    await card("Alpha").focus();
    await page.keyboard.press("Delete");
    await confirmDelete("Alpha");
    await undo();

    const today = (await (await page.request.get(url + "/api/state")).json()).today;
    const offset = (Date.parse(today) - Date.parse(find(before, "Alpha").start_at.slice(0, 10))) / 86400000;
    if (offset) {
      const shift = await page.request.post(url + "/api/bulk", {
        data: {ids: [find(before, "Alpha").local_id], action: "days", value: offset},
      });
      assert.ok(shift.ok(), await shift.text());
    }
    await page.locator('[data-view="home"]').click();
    await page.reload();
    const todayRow = page.locator(".agenda-row").filter({hasText: "Fixture Alpha"});
    await todayRow.click({button: "right"});
    await menuAction("移动…").waitFor();
    if (shots) await page.screenshot({path: path.join(shots, "07-today-menu.png")});
    await menuAction("删除").click();
    await confirmDelete("Alpha");
    await todayRow.waitFor({state: "hidden"});
    await toast.getByRole("button", {name: "撤销"}).click();
    await todayRow.waitFor();
    if (offset) {
      const reset = await page.request.post(url + "/api/bulk", {
        data: {ids: [find(before, "Alpha").local_id], action: "days", value: -offset},
      });
      assert.ok(reset.ok(), await reset.text());
    }
    await page.locator('[data-view="calendar"]').click();
    await page.reload();
    await mode("week");
    await card("Beta").waitFor();
    await boxThrough(1, 3);
    if (process.env.CALENDAR_BATCH_SCREENSHOTS) await page.screenshot({path: path.join(shots, "02-toolbar.png")});
    await card("Alpha").click({button: "right"});
    assert.ok(await menuAction("编辑日程").isEnabled());
    await menuAction("更多批量操作…").click();
    await page.getByText("批量操作 · 已选 3 条").waitFor();
    await page.keyboard.press("Escape");
    const from = await card("Alpha").boundingBox();
    const target = await timeline(1).boundingBox();
    const move = await waitBatch(async () => {
      await page.mouse.move(from.x + 15, from.y + 7.5);
      await page.mouse.down();
      await page.mouse.move(target.x + target.width / 2, target.y + 9.01 * target.height / 24 + 7.5, {steps: 14});
      await page.locator(".calendar-drop-label").getByText(/移动 3 条到/).waitFor();
      if (process.env.CALENDAR_BATCH_SCREENSHOTS) await page.screenshot({path: path.join(shots, "03-drag.png")});
      await page.mouse.up();
    });
    assert.deepEqual([move.action, move.value, move.ids.length], ["minutes", 1440, 3]);
    const after = await state();
    for (const title of ["Alpha", "Beta", "Gamma"]) {
      for (const field of ["start_at", "end_at"]) {
        assert.equal(Date.parse(find(after, title)[field]) - Date.parse(find(before, title)[field]), 86400000);
      }
    }
    await page.locator("#toast").getByRole("button", {name: "撤销"}).click();
    await page.locator("#toast").getByText("已撤销上次本地编辑").waitFor();
    assert.deepEqual(await state(), before);
    await card("Readonly").click({modifiers: ["Control"]});
    await expectCount(1);
    assert.equal(await bar.getByRole("button", {name: "删除"}).isDisabled(), true);
    await boxThrough(1, 4, true);
    await page.keyboard.press("Escape");
    await bar.waitFor({state: "hidden"});
    await boxThrough(2, 4);
    await bar.getByText(/其中 1 条只读，将跳过/).waitFor();
    await bar.getByRole("button", {name: "移动…"}).click();
    await page.locator("#dialog select").selectOption("minutes");
    await page.locator("#dialog input[type=number]").fill("15");
    const minutes = await waitBatch(() => page.locator("#dialog").getByRole("button", {name: "移动", exact: true}).click());
    assert.equal(minutes.value, 15);
    assert.equal(minutes.ids.length, 3);
    assert.deepEqual(find(await state(), "Readonly"), find(before, "Readonly"));
    await page.locator("#toast").getByRole("button", {name: "撤销"}).click();
    await page.locator("#toast").getByText("已撤销上次本地编辑").waitFor();
    await page.keyboard.press("Control+a");
    await expectCount(4);
    await mode("month");
    await bar.waitFor({state: "hidden"});
    for (const title of ["Alpha", "Beta"]) await card(title).click({modifiers: ["Control"]});
    await expectCount(2);
    await page.keyboard.press("Delete");
    await confirmation.getByText("删除 2 条日程").waitFor();
    if (process.env.CALENDAR_BATCH_SCREENSHOTS) await page.screenshot({path: path.join(shots, "04-delete.png")});
    const deletion = await waitBatch(() => confirmation.getByRole("button", {name: "删除", exact: true}).click());
    assert.equal(deletion.ids.length, 2);
    await card("Alpha").waitFor({state: "hidden"});
    await card("Beta").waitFor({state: "hidden"});
    await page.locator("#toast").getByText(/已删除 2 条，可撤销/).waitFor();
    await card("Gamma").click();
    await page.locator("#item-dialog[open]").waitFor();
    assert.ok((await page.locator("#item-dialog input").evaluateAll(inputs => inputs.map(input => input.value))).includes("Fixture Gamma"));
    await page.keyboard.press("Escape");
    await page.locator(".day[data-day]").filter({hasNot: page.locator(".event")}).first().dblclick({position: {x: 10, y: 50}});
    await page.locator("#item-dialog[open]").waitFor();
    assert.match(await page.locator("#item-dialog-title").textContent(), /新建日程/);
    await page.keyboard.press("Escape");
    const date = find(before, "Alpha").start_at.slice(0, 10);
    for (const [title, start, end] of [["长日程", "09:00", "10:30"], ["重叠日程", "09:30", "11:00"]]) {
      const created = await page.request.post(url + "/api/items", {data: {kind: "event", title,
        start_at: date + "T" + start, end_at: date + "T" + end}});
      assert.ok(created.ok(), await created.text());
    }
    await page.reload();
    await mode("week");
    await pinnedMorning();
    const long = await page.locator(".event").filter({hasText: "长日程"}).boundingBox();
    const overlap = await page.locator(".event").filter({hasText: "重叠日程"}).boundingBox();
    const column = await timeline(0).boundingBox();
    assert.ok(Math.abs(long.y - column.y - 9 * column.height / 24) <= 1);
    assert.ok(Math.abs(long.height - 1.5 * column.height / 24) <= 1);
    assert.ok(long.x + long.width <= overlap.x + 1 || overlap.x + overlap.width <= long.x + 1);
    if (shots) await page.screenshot({path: path.join(shots, "time-grid.png")});
    await timeline(0).dblclick({position: {x: 8, y: 12.1 * column.height / 24}});
    await page.locator("#item-dialog[open]").waitFor();
    assert.deepEqual(errors, []);
    console.log("Playwright calendar selection, batch moves, undo, deletion and ordinary interactions passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
