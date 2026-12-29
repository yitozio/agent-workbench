const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");

function nextDay(day) {
  const value = new Date(day + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

async function main() {
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  const shots = process.env.CALENDAR_RECORD_SCREENSHOTS
    ? path.resolve(process.env.CALENDAR_RECORD_SCREENSHOTS) : null;
  if (shots) fs.mkdirSync(shots, {recursive: true});
  const url = process.env.CALENDAR_RECORD_URL || "http://127.0.0.1:18773";
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 920}, reducedMotion: "reduce"});
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      if (sessionStorage.getItem("calendar-record-seeded")) return;
      localStorage.setItem("calendar-hidden-groups", JSON.stringify(["hidden-cal"]));
      localStorage.setItem("wb-record-calendar", "hidden-cal");
      localStorage.setItem("wb-suggest-calendar", "hidden-cal");
      sessionStorage.setItem("calendar-record-seeded", "1");
    });
    const report = async name => {
      if (shots) await page.screenshot({path: path.join(shots, name + ".png"), animations: "disabled"});
    };
    const pull = await page.request.post(url + "/api/outlook/pull");
    assert.ok(pull.ok(), await pull.text());
    await page.goto(url + "/#home");
    await page.reload();
    const apiState = async () => (await (await page.request.get(url + "/api/state")).json());
    const initial = await apiState();
    const today = initial.today;
    const tomorrow = nextDay(today);
    const todo = title => initial.items.find(item => item.kind === "todo" && item.title === title);
    const recordFor = async title => (await apiState()).calendar_records["todo:" + todo(title).local_id];
    const eventFor = async title => {
      const state = await apiState();
      return state.items.find(item => item.kind === "event" && item.title === title);
    };
    const dialog = page.locator("#dialog");
    const trigger = () => dialog.locator(".calendar-record-calendar-trigger");
    const openTodoMenu = async (title, label) => {
      await page.locator(".home-outlook-todos .outlook-list-row").filter({hasText: title})
        .click({button: "right"});
      await page.getByRole("menuitem", {name: label, exact: true}).click();
      await dialog.locator(".calendar-record-fields").waitFor();
    };
    const setWhen = async (kind, index, value) => {
      const input = dialog.locator(".calendar-record-when").filter({has: page.locator("span", {hasText: kind})})
        .locator(index ? 'input[type="time"]' : 'input[type="date"]');
      await input.fill(value);
    };
    const openPicker = async () => {
      await trigger().click();
      const options = dialog.locator(".calendar-record-calendar-options");
      await options.waitFor({state: "visible"});
      return options;
    };
    const swatchColor = node => getComputedStyle(node).backgroundColor;

    // 1. Today page scheduling: local date/time values, hidden/readonly calendar filtering and fallback.
    await openTodoMenu("今日待办A", "安排到日历…");
    assert.equal(await page.locator("#dialog-title").textContent(), "安排到日历");
    assert.equal(await dialog.getByLabel("开始日期").inputValue(), today);
    assert.match(await dialog.getByLabel("开始时间").inputValue(), /^\d{2}:\d{2}$/);
    assert.match(await dialog.getByLabel("结束日期").inputValue(), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(await dialog.getByLabel("结束时间").inputValue(), /^\d{2}:\d{2}$/);
    assert.equal(await dialog.getByLabel("全天").isChecked(), false);
    assert.equal(await dialog.getByLabel("开始时间").isVisible(), true);
    assert.equal(await trigger().getAttribute("aria-label"), "日历：橙色日历");
    assert.equal(await trigger().locator(".calendar-record-swatch").evaluate(swatchColor), "rgb(230, 119, 0)");
    await report("schedule-default");
    const options = await openPicker();
    const names = await options.locator(".calendar-record-calendar-name").allTextContents();
    assert.deepEqual(names, ["橙色日历", "蓝色日历"]);
    assert.deepEqual(await options.locator(".calendar-record-swatch")
      .evaluateAll(nodes => nodes.map(node => getComputedStyle(node).backgroundColor)),
      ["rgb(230, 119, 0)", "rgb(37, 99, 235)"]);
    assert.equal(await options.getByRole("option", {name: /隐藏日历|只读日历/}).count(), 0);
    await report("schedule-calendar-options");
    await options.locator(".calendar-record-calendar-option").filter({hasText: "蓝色日历"}).click();
    assert.equal(await trigger().getAttribute("aria-label"), "日历：蓝色日历");
    assert.equal(await trigger().locator(".calendar-record-swatch").evaluate(swatchColor), "rgb(37, 99, 235)");

    // 2. Invalid date/time and end before start block submission; cancel writes nothing.
    await setWhen("开始", 1, "14:00");
    await setWhen("结束", 1, "13:00");
    await dialog.getByRole("button", {name: "确认安排", exact: true}).click();
    await dialog.locator(".request-error").getByText("结束时间必须晚于开始时间").waitFor();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await recordFor("今日待办A"), undefined);
    await dialog.getByLabel("开始日期").fill("");
    await dialog.getByRole("button", {name: "确认安排", exact: true}).click();
    await dialog.locator(".request-error").getByText("请选择有效的开始日期").waitFor();
    await report("schedule-invalid");
    await dialog.getByRole("button", {name: "取消", exact: true}).click();
    await dialog.waitFor({state: "hidden"});
    assert.equal(await recordFor("今日待办A"), undefined);
    assert.equal(await eventFor("今日待办A"), undefined);

    // 3. Cross-day timed event keeps local date and time and saves into the selected visible calendar.
    await openTodoMenu("今日待办A", "安排到日历…");
    assert.equal(await trigger().getAttribute("aria-label"), "日历：蓝色日历");
    await setWhen("开始", 0, today);
    await setWhen("开始", 1, "14:00");
    await setWhen("结束", 0, tomorrow);
    await setWhen("结束", 1, "01:30");
    await report("schedule-cross-day");
    await dialog.getByRole("button", {name: "确认安排", exact: true}).click();
    await dialog.waitFor({state: "hidden"});
    await page.locator("#toast").getByText("已写入本地日历 1 条，需推送到 Outlook", {exact: true}).waitFor();
    const scheduledA = await eventFor("今日待办A");
    assert.equal(scheduledA.start_at, today + "T14:00:00");
    assert.equal(scheduledA.end_at, tomorrow + "T01:30:00");
    assert.equal(scheduledA.container_id, "blue-cal");
    assert.equal(scheduledA.all_day, false);
    assert.equal((await recordFor("今日待办A")).method, "scheduled");
    const shortDay = Number(today.slice(5, 7)) + "/" + Number(today.slice(8, 10));
    await page.locator(".home-outlook-todos .outlook-list-row").filter({hasText: "今日待办A"})
      .getByText("已排入 " + shortDay + " 14:00", {exact: true}).waitFor();
    await report("today-scheduled");

    // 4. All-day toggle hides time inputs; a single all-day date still ends at the next-day boundary.
    await openTodoMenu("今日待办B", "安排到日历…");
    await dialog.getByLabel("全天").check();
    assert.equal(await dialog.getByLabel("开始时间").isVisible(), false);
    assert.equal(await dialog.getByLabel("结束时间").isVisible(), false);
    assert.equal(await dialog.getByLabel("开始时间").isHidden(), true);
    await dialog.getByLabel("开始日期").fill(today);
    await dialog.getByLabel("结束日期").fill(today);
    assert.equal(await dialog.getByLabel("开始日期").isVisible(), true);
    assert.equal(await dialog.getByLabel("结束日期").isVisible(), true);
    await report("schedule-all-day");
    await dialog.getByRole("button", {name: "确认安排", exact: true}).click();
    await dialog.waitFor({state: "hidden"});
    const scheduledB = await eventFor("今日待办B");
    assert.equal(scheduledB.all_day, true);
    assert.equal(scheduledB.start_at, today + "T00:00:00");
    assert.equal(scheduledB.end_at, tomorrow + "T00:00:00");
    assert.equal(scheduledB.container_id, "blue-cal");
    await page.locator(".home-outlook-todos .outlook-list-row").filter({hasText: "今日待办B"})
      .getByText("已排入 " + shortDay + " 全天", {exact: true}).waitFor();

    // 5. Suggested target (整理到日历) also ignores hidden/read-only history and default calendar.
    await page.locator('.nav[data-view="todo"]').click();
    await page.locator("#todo-calendar-suggest").waitFor();
    await page.locator("#todo-calendar-suggest").click();
    await dialog.getByRole("heading", {name: "整理到日历"}).waitFor();
    const suggestTrigger = dialog.locator(".calendar-suggest-options .calendar-record-calendar-trigger");
    assert.equal(await suggestTrigger.getAttribute("aria-label"), "日历：橙色日历");
    await suggestTrigger.click();
    const suggestOptions = dialog.locator(".calendar-suggest-options .calendar-record-calendar-options");
    await suggestOptions.waitFor({state: "visible"});
    assert.deepEqual(await suggestOptions.locator(".calendar-record-calendar-name").allTextContents(),
      ["橙色日历", "蓝色日历"]);
    await report("suggest-calendar");
    await page.keyboard.press("Escape");
    await suggestOptions.waitFor({state: "hidden"});
    await dialog.getByRole("button", {name: "完成", exact: true}).click();
    await dialog.waitFor({state: "hidden"});

    // 6. Shared completed-record entry still records date and chosen target.
    const completedRow = page.locator(".outlook-list-row").filter({hasText: "已完成记录"});
    await completedRow.click({button: "right"});
    await page.getByRole("menuitem", {name: "加入日历…", exact: true}).click();
    await dialog.getByRole("heading", {name: "加入日历"}).waitFor();
    await dialog.locator(".calendar-record-fields").waitFor();
    assert.equal(await dialog.getByLabel("全天").isChecked(), true);
    assert.equal(await dialog.getByLabel("开始日期").inputValue(), today);
    assert.equal(await dialog.getByLabel("结束日期").inputValue(), today);
    assert.equal(await trigger().getAttribute("aria-label"), "日历：蓝色日历");
    await trigger().click();
    await dialog.locator(".calendar-record-calendar-options").waitFor({state: "visible"});
    await dialog.locator(".calendar-record-calendar-option").filter({hasText: "橙色日历"}).click();
    assert.equal(await trigger().getAttribute("aria-label"), "日历：橙色日历");
    await report("completed-record");
    await dialog.getByRole("button", {name: "确认写入", exact: true}).click();
    await dialog.waitFor({state: "hidden"});
    const recordedEvent = await eventFor("已完成记录");
    assert.equal(recordedEvent.container_id, "orange-cal");
    assert.equal(recordedEvent.start_at, today + "T00:00:00");
    assert.equal(recordedEvent.end_at, tomorrow + "T00:00:00");
    assert.equal(recordedEvent.all_day, true);
    assert.equal((await recordFor("已完成记录")).method, "created");

    // 7. When every writable calendar is hidden, explain why and disable confirmation/writes.
    const localTodo = await page.request.post(url + "/api/items", {
      data: {kind: "todo", title: "无日历待办", due_date: today, container_id: "test-list"},
    });
    assert.ok(localTodo.ok(), await localTodo.text());
    const localCompleted = await page.request.post(url + "/api/items", {
      data: {kind: "todo", title: "无日历完成", status: "completed", container_id: "test-list"},
    });
    assert.ok(localCompleted.ok(), await localCompleted.text());
    await page.evaluate(() => localStorage.setItem("calendar-hidden-groups",
      JSON.stringify(["hidden-cal", "orange-cal", "blue-cal"])));
    await page.goto(url + "/#home");
    await page.reload();
    await page.locator(".home-outlook-todos .outlook-list-row").filter({hasText: "无日历待办"})
      .click({button: "right"});
    await page.getByRole("menuitem", {name: "安排到日历…", exact: true}).click();
    await dialog.locator(".calendar-record-fields").waitFor();
    await dialog.locator(".calendar-record-fields").getByText(/可写入的日历均已隐藏/).waitFor();
    const confirm = dialog.getByRole("button", {name: "确认安排", exact: true});
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await dialog.locator(".calendar-record-calendar-trigger").count(), 0);
    await report("schedule-unavailable");
    await dialog.getByRole("button", {name: "取消", exact: true}).click();
    await dialog.waitFor({state: "hidden"});
    assert.equal((await apiState()).calendar_records["todo:" + (await localTodo.json()).local_id], undefined);

    await page.locator('.nav[data-view="todo"]').click();
    await page.locator("#todo-calendar-suggest").waitFor();
    await page.locator("#todo-calendar-suggest").click();
    await dialog.getByRole("heading", {name: "整理到日历"}).waitFor();
    await dialog.locator(".calendar-suggest-options").getByText(/写入到：可写入的日历均已隐藏/).waitFor();
    const suggestionRow = dialog.locator(".calendar-suggest-row").filter({hasText: "无日历完成"});
    await suggestionRow.waitFor();
    assert.equal(await suggestionRow.locator('input[type="checkbox"]').isDisabled(), true);
    assert.equal(await dialog.getByRole("button", {name: /写入日历（0）/}).isDisabled(), true);
    await report("suggest-unavailable");
    await dialog.getByRole("button", {name: "完成", exact: true}).click();
    assert.deepEqual(errors, []);
    console.log("Calendar record scheduling form, calendar fallback and shared record checks passed");
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
