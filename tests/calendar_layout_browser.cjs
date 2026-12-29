const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");

function shiftDay(day, amount) {
  const value = new Date(day + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}

async function main() {
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  const shots = process.env.CALENDAR_LAYOUT_SCREENSHOTS
    ? path.resolve(process.env.CALENDAR_LAYOUT_SCREENSHOTS) : null;
  if (shots) fs.mkdirSync(shots, {recursive: true});
  const url = process.env.CALENDAR_LAYOUT_URL || "http://127.0.0.1:18774";
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 900}, reducedMotion: "reduce"});
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const report = async name => {
      if (shots) await page.screenshot({path: path.join(shots, name + ".png"), animations: "disabled"});
    };
    await page.goto(url + "/#calendar");
    const pull = await page.request.post(url + "/api/outlook/pull");
    assert.ok(pull.ok(), await pull.text());
    await page.reload();
    await page.locator("#calendar-grid .day").first().waitFor();
    const state = await (await page.request.get(url + "/api/state")).json();
    const today = state.today;
    const weekStart = shiftDay(today, -((new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7));
    const singleDay = weekStart;
    const blankDay = shiftDay(weekStart, 1);
    const multiDay = shiftDay(weekStart, 2);
    const locationDay = shiftDay(weekStart, 3);
    const createAllDay = async (title, day, location = "") => {
      const response = await page.request.post(url + "/api/items", {
        data: {kind: "event", title, location, container_id: "test-cal",
          start_at: day + "T00:00", end_at: shiftDay(day, 1) + "T00:00", all_day: true},
      });
      assert.ok(response.ok(), await response.text());
      return response.json();
    };
    const singleEvent = await createAllDay("短日程", singleDay);
    await createAllDay("Holiday", locationDay, "China");
    for (let index = 1; index <= 6; index++) await createAllDay("溢出日程 " + index, multiDay);
    await page.reload();
    await page.locator(`.day[data-day="${singleDay}"] .calendar-all-day .event`).waitFor();

    const calendarTab = page.locator("#calendar-tab-calendar");
    const expiryTab = page.locator("#calendar-expiries");
    const mode = name => page.locator(`[data-mode="${name}"]`).click();
    const cell = day => page.locator(`.day[data-day="${day}"] .calendar-all-day`);
    const readCell = day => cell(day).evaluate(node => {
      const rect = node.getBoundingClientRect();
      const events = [...node.querySelectorAll(".event")].map(event => {
        const box = event.getBoundingClientRect();
        return {title: event.querySelector(".event-title")?.textContent.trim(),
          top: box.top, bottom: box.bottom, height: box.height};
      });
      return {height: node.offsetHeight, clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight, scrollTop: node.scrollTop,
        scrollable: node.scrollHeight > node.clientHeight,
        overflowY: getComputedStyle(node).overflowY,
        top: rect.top, bottom: rect.bottom, events};
    });
    const assertSingleFits = async day => {
      const info = await readCell(day);
      assert.equal(info.events.length, 1, JSON.stringify(info));
      assert.equal(info.events[0].title, "短日程");
      assert.ok(info.scrollHeight <= info.clientHeight + 1, JSON.stringify(info));
      assert.equal(info.scrollable, false, JSON.stringify(info));
      assert.ok(info.events[0].top >= info.top - 1 && info.events[0].bottom <= info.bottom + 1, JSON.stringify(info));
      return info;
    };
    const assertBlank = async day => {
      const info = await readCell(day);
      assert.equal(info.events.length, 0);
      assert.ok(info.scrollHeight <= info.clientHeight + 1, JSON.stringify(info));
      assert.equal(info.scrollable, false, JSON.stringify(info));
      return info;
    };
    const assertOverflow = async day => {
      const info = await readCell(day);
      assert.equal(info.events.length, 6, JSON.stringify(info));
      assert.equal(info.scrollable, true, JSON.stringify(info));
      assert.ok(info.height <= 100 && info.height >= 28, JSON.stringify(info));
      await cell(day).evaluate(node => { node.scrollTop = node.scrollHeight; });
      const scrolled = await readCell(day);
      assert.ok(scrolled.scrollTop > 0, JSON.stringify(scrolled));
      const last = scrolled.events.at(-1);
      assert.equal(last.title, "溢出日程 6");
      assert.ok(last.top >= scrolled.top - 1 && last.bottom <= scrolled.bottom + 1, JSON.stringify(scrolled));
      await cell(day).evaluate(node => { node.scrollTop = 0; });
      return info;
    };

    const assertLocationFits = async reference => {
      const card = cell(locationDay).locator(".event");
      const layout = await card.evaluate(node => {
        const title = node.querySelector(".event-title");
        const detail = node.querySelector(".event-detail");
        const t = title.getBoundingClientRect();
        const d = detail.getBoundingClientRect();
        return {height: node.getBoundingClientRect().height, titleTop: t.top, titleBottom: t.bottom,
          titleRight: t.right, detailTop: d.top, detailBottom: d.bottom, detailLeft: d.left,
          nowrap: [title, detail].every(el => getComputedStyle(el).whiteSpace === "nowrap"),
          tooltip: node.title};
      });
      assert.equal(layout.height, reference.events[0].height, JSON.stringify(layout));
      assert.ok(layout.titleTop < layout.detailBottom && layout.detailTop < layout.titleBottom, JSON.stringify(layout));
      assert.ok(layout.titleRight <= layout.detailLeft, JSON.stringify(layout));
      assert.ok(layout.nowrap && layout.tooltip.includes("China"), JSON.stringify(layout));
      const info = await readCell(locationDay);
      assert.equal(info.scrollable, false, JSON.stringify(info));
    };

    // 1. Sub-tabs: clear spacing, mouse and keyboard switching at wide and narrow widths.
    for (const [width, height, name] of [[1280, 900, "wide"], [390, 844, "narrow"]]) {
      await page.setViewportSize({width, height});
      if (!await page.locator("#calendar-grid").isVisible()) await calendarTab.click();
      await page.locator("#calendar-grid").waitFor();
      assert.equal(await page.locator("#calendar-subtabs").isVisible(), true);
      const layout = await page.evaluate(() => {
        const bar = document.querySelector("#calendar-subtabs");
        const buttons = [...bar.querySelectorAll("button")].map(button => button.getBoundingClientRect());
        const style = getComputedStyle(bar);
        return {gap: parseFloat(style.gap), left: buttons[0].left, right: buttons.at(-1).right,
          distance: buttons[1].left - buttons[0].right, innerWidth, barLeft: bar.getBoundingClientRect().left,
          barRight: bar.getBoundingClientRect().right};
      });
      assert.ok(layout.gap >= 6, JSON.stringify(layout));
      assert.ok(layout.distance >= 6, JSON.stringify(layout));
      assert.ok(layout.left >= 0 && layout.right <= layout.innerWidth + 0.5, JSON.stringify(layout));
      await report("subtabs-" + name);
      await expiryTab.click();
      await page.locator("#calendar-expiry-view").waitFor();
      assert.equal(await calendarTab.getAttribute("aria-pressed"), "false");
      assert.equal(await expiryTab.getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator("#calendar-grid").isVisible(), false);
      const pressed = await page.evaluate(() => {
        const active = document.querySelector('#calendar-subtabs button[aria-pressed="true"]');
        const idle = document.querySelector('#calendar-subtabs button[aria-pressed="false"]');
        return {active: getComputedStyle(active).backgroundColor, idle: getComputedStyle(idle).backgroundColor};
      });
      assert.notEqual(pressed.active, pressed.idle);
      await calendarTab.click();
      await page.locator("#calendar-grid").waitFor();
      assert.equal(await calendarTab.getAttribute("aria-pressed"), "true");
      assert.equal(await expiryTab.getAttribute("aria-pressed"), "false");
      await calendarTab.focus();
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.id), "calendar-expiries");
      await page.keyboard.press("Enter");
      await page.locator("#calendar-expiry-view").waitFor();
      assert.equal(await expiryTab.getAttribute("aria-pressed"), "true");
      await page.keyboard.press("Shift+Tab");
      assert.equal(await page.evaluate(() => document.activeElement.id), "calendar-tab-calendar");
      await page.keyboard.press("Space");
      await page.locator("#calendar-grid").waitFor();
      assert.equal(await calendarTab.getAttribute("aria-pressed"), "true");
    }

    // 2. Week view: blank, single short event and overflowing all-day cells.
    await page.setViewportSize({width: 1280, height: 900});
    await mode("week");
    await page.locator(`.day[data-day="${singleDay}"] .calendar-all-day .event`).waitFor();
    const weekBlank = await assertBlank(blankDay);
    const weekSingle = await assertSingleFits(singleDay);
    const weekOverflow = await assertOverflow(multiDay);
    await assertLocationFits(weekSingle);
    assert.equal(weekSingle.height, weekBlank.height);
    assert.equal(weekSingle.height, weekOverflow.height);
    await report("week-all-day");

    // 3. Day view: each day fits its own content without extra controls, overflow stays scrollable.
    const openDay = async day => {
      if (!await page.locator("#calendar-grid").isVisible()) await calendarTab.click();
      await mode("week");
      await page.locator(`.day[data-day="${day}"] .day-open`).click();
      await page.locator(`.day[data-day="${day}"] .calendar-all-day`).waitFor();
    };
    await openDay(singleDay);
    const daySingle = await assertSingleFits(singleDay);
    assert.ok(daySingle.height <= 60, JSON.stringify(daySingle));
    await report("day-single");
    await openDay(locationDay);
    await assertLocationFits(daySingle);
    await report("day-location");
    await openDay(blankDay);
    const dayBlank = await assertBlank(blankDay);
    assert.ok(dayBlank.height <= 30, JSON.stringify(dayBlank));
    await report("day-blank");
    await openDay(multiDay);
    const dayOverflow = await assertOverflow(multiDay);
    assert.ok(daySingle.height < dayOverflow.height, JSON.stringify({daySingle, dayOverflow}));
    await cell(multiDay).evaluate(node => { node.scrollTop = node.scrollHeight; });
    await report("day-overflow");

    // 4. Drag an all-day event into another day's all-day area.
    await mode("week");
    await page.locator(`.day[data-day="${singleDay}"] .calendar-all-day .event`).waitFor();
    const cardBox = await page.locator(`.day[data-day="${singleDay}"] .calendar-all-day .event`).boundingBox();
    const targetBox = await cell(blankDay).boundingBox();
    const bulk = page.waitForResponse(response =>
      response.url().endsWith("/api/bulk") && response.request().method() === "POST");
    await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + Math.min(30, targetBox.height / 2),
      {steps: 12});
    await page.locator(".calendar-drop-label").getByText(/移动 1 条到/).waitFor();
    await page.mouse.up();
    const moved = await bulk;
    assert.ok(moved.ok(), await moved.text());
    await page.locator("#toast").getByText(/已移动 1 条/).waitFor();
    const updated = (await (await page.request.get(url + "/api/state")).json())
      .items.find(item => item.local_id === singleEvent.local_id);
    assert.equal(updated.start_at, blankDay + "T00:00:00");
    assert.equal(updated.end_at, shiftDay(blankDay, 1) + "T00:00:00");
    await page.locator(`.day[data-day="${blankDay}"] .calendar-all-day .event`).waitFor();
    await assertBlank(singleDay);
    await assertSingleFits(blankDay);
    assert.deepEqual(errors, []);
    console.log("Calendar subtab spacing and all-day row fit checks passed");
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
