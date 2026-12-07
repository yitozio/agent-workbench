const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require(process.env.CALENDAR_PLAYWRIGHT || "playwright");

async function main() {
  const browser = await chromium.launch({executablePath: process.env.CALENDAR_CHROMIUM});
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
    const shots = path.resolve("progress/T261203-08");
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
      const first = await day(0).boundingBox();
      const last = await day(lastDay).boundingBox();
      const beta = await card("Beta").boundingBox();
      const x = first.x + 1;
      const y = first.y + 37;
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
    await page.screenshot({path: path.join(shots, "05-single-menu.png")});
    await menuAction("移动…").click();
    await checkDayMove(await waitBatch(() => page.locator("#dialog").getByRole("button", {name: "移动", exact: true}).click()));
    await rightClick("Alpha");
    await menuAction("删除").click();
    await confirmDelete("Alpha");
    await card("Alpha").waitFor({state: "hidden"});
    await undo();

    const single = await card("Alpha").boundingBox();
    const nextDay = await day(1).boundingBox();
    await checkDayMove(await waitBatch(async () => {
      await page.mouse.move(single.x + 15, single.y + 15);
      await page.mouse.down();
      await page.mouse.move(nextDay.x + nextDay.width / 2, nextDay.y + 90, {steps: 14});
      await page.locator(".calendar-drop-label").getByText(/移动 1 条到/).waitFor();
      await page.screenshot({path: path.join(shots, "06-single-drag.png")});
      await page.mouse.up();
    }));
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
    await page.screenshot({path: path.join(shots, "07-today-menu.png")});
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
    const target = await day(1).boundingBox();
    const move = await waitBatch(async () => {
      await page.mouse.move(from.x + 15, from.y + 15);
      await page.mouse.down();
      await page.mouse.move(target.x + target.width / 2, target.y + 90, {steps: 14});
      await page.locator(".calendar-drop-label").getByText(/移动 3 条到/).waitFor();
      if (process.env.CALENDAR_BATCH_SCREENSHOTS) await page.screenshot({path: path.join(shots, "03-drag.png")});
      await page.mouse.up();
    });
    assert.deepEqual([move.action, move.value, move.ids.length], ["days", 1, 3]);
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
    assert.deepEqual(errors, []);
    console.log("Playwright calendar selection, batch moves, undo, deletion and ordinary interactions passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
