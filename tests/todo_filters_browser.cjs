const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || process.env.TODO_FILTER_PLAYWRIGHT || "playwright");

// Top bar: one Outlook split button (body syncs, ▾ menu has the rest), no 新建, 退出 is the danger style.
async function checkTopbar(page, shots) {
  const bar = page.locator(".top-actions");
  const names = await bar.locator("button:visible").evaluateAll(nodes => nodes.map(node => node.id));
  assert.deepEqual(names, ["open-sync", "outlook-menu", "exit-app"]);
  assert.equal(await page.locator("[data-outlook-action], #new-item, #pull-now, #auto-pull-minutes").count(), 0);
  assert.ok(await page.locator("#exit-app.danger").count());
  const menu = page.locator(".context-menu");
  await page.locator("#outlook-menu").focus();
  await page.keyboard.press("Enter");
  await menu.waitFor();
  await page.keyboard.press("ArrowDown");
  assert.equal(await menu.locator(":focus").textContent(), "仅拉取");
  const labels = () => menu.locator("button").allTextContents();
  const shown = await labels();
  for (const label of ["同步（先拉取再推送）", "仅拉取", "仅推送…", "打开 Outlook 面板…"]) {
    assert.ok(shown.includes(label), label);
  }
  assert.ok(shown.some(label => label.includes("每 30 分钟")));
  for (const name of ["同步（先拉取再推送）", "仅拉取", "仅推送…"]) {
    assert.equal(await menu.getByRole("menuitem", {name}).isDisabled(), false, name);
  }
  await page.waitForTimeout(300);
  if (shots) await page.screenshot({path: path.join(shots, "topbar-menu.png"), clip: {x: 0, y: 0, width: 1440, height: 420}});
  await menu.getByRole("menuitemradio", {name: /每 30 分钟/}).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("auto-pull-minutes")), "30");
  await page.reload();
  await page.locator("#outlook-menu").click();
  assert.ok((await labels()).some(label => label.startsWith("✓ ") && label.includes("每 30 分钟")));
  await page.keyboard.press("Escape");
  assert.equal(await menu.count(), 0);
  await page.locator("#outlook-split").click({button: "right"});
  await menu.waitFor();
  await page.mouse.click(5, 300);
  assert.equal(await menu.count(), 0);
  await page.evaluate(() => localStorage.removeItem("auto-pull-minutes"));
  const previewResponse = page.waitForResponse(response => response.url().endsWith("/api/outlook/preview") &&
    response.request().method() === "POST");
  const sync = page.waitForResponse(response => response.url().endsWith("/api/outlook/job/pull?sync=true"));
  await page.locator("#open-sync").click();
  assert.equal((await sync).status(), 202);
  const preview = await (await previewResponse).json();
  assert.equal(preview.rows.filter(row => !row.blocked).length, 0);
  await page.locator("#outlook-menu").click();
  await menu.getByRole("menuitem", {name: "仅推送…"}).click();
  await page.getByRole("dialog", {name: "推送差异预览"}).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => latestOutlookJob?.kind === "sync" && latestOutlookJob.status === "success" && !document.querySelector("#open-sync").disabled);
  await page.locator('[data-view="calendar"]').first().click();
  assert.equal(await page.getByRole("button", {name: "立即拉取"}).count(), 0);
  await page.locator('[data-view="todo"]').first().click();
  await page.locator("#new-todo").click();
  await page.locator("#item-dialog[open]").getByRole("radio", {name: "待办", checked: true}).waitFor();
  await page.keyboard.press("Escape");
}

async function main() {
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 850}});
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const url = "http://127.0.0.1:18769";
    const pull = await page.request.post(url + "/api/outlook/pull");
    assert.ok(pull.ok(), await pull.text());
    await page.addInitScript(() => localStorage.setItem("todo-filter-category", JSON.stringify(["旧分类"])));
    await page.goto(url + "/#todo");
    const toolbar = page.locator("#filters");
    const pill = (label, area = toolbar) => area.getByRole("button", {name: new RegExp("^" + label + "：")});
    const panel = label => page.getByRole("group", {name: label, exact: true});
    const option = (label, prefix) => panel(label).getByRole("checkbox", {name: new RegExp("^" + prefix)});
    const sidebar = page.locator("#todo-sidebar");
    const secondList = sidebar.getByRole("checkbox", {name: "第二清单"});
    const rows = page.locator("#todo-items .todo-title");
    const titles = async expected => assert.deepEqual((await rows.allTextContents()).sort(), expected.sort());
    await sidebar.getByRole("checkbox", {name: "第二清单"}).waitFor();
    await titles(["过期待办", "今日待办", "另一清单今日待办", "未来待办", "已完成待办"]);
    assert.equal(await page.locator("#view-summary").textContent(), "共 5 条待办");
    const shots = process.env.WORKBENCH_SCREENSHOTS;
    if (shots) await fs.mkdir(shots, {recursive: true});
    const visibleControls = () => toolbar.locator("button:visible, input:visible, select:visible")
      .evaluateAll(nodes => nodes.map(node => node.id || node.textContent));
    assert.deepEqual(await visibleControls(), [
      "filter-text", "状态：全部", "new-todo", "todo-calendar-suggest", "quick-open",
    ]);
    const search = await toolbar.locator("#item-search").boundingBox();
    assert.ok(search.width >= 160 && search.width <= 200);
    assert.ok(search.x < (await pill("状态").boundingBox()).x);
    const dotColor = dot => dot.evaluate(node => getComputedStyle(node).backgroundColor);
    const assertPanelDots = label => panel(label).locator("label").evaluateAll(options => {
      if (options.length < 2 || options[0].querySelector(".dot")) throw new Error("Invalid 全部 option");
      for (const option of options.slice(1)) {
        const dot = option.querySelector(".dot");
        if (!dot || getComputedStyle(dot).backgroundColor === "rgba(0, 0, 0, 0)") {
          throw new Error("Missing visible color: " + option.textContent);
        }
      }
    });
    const secondRow = secondList.locator("xpath=../..");
    assert.equal(await secondRow.locator(".view-sidebar-count").textContent(), "1");
    assert.equal(await sidebar.locator(".view-sidebar-count").first().textContent(), "3");
    assert.equal(await dotColor(secondRow.locator(".dot")), await dotColor(
      page.locator("#todo-items .todo-list-name").filter({hasText: "第二清单"}).locator(".dot")));
    if (shots) await page.screenshot({path: path.join(shots, "todo-sidebar.png")});
    assert.equal(await page.locator("#todo-items .todo-category-tag").count(), 0);

    await pill("状态").click();
    await assertPanelDots("状态");
    const lastOption = panel("状态").locator("label").last();
    assert.ok(await lastOption.evaluate(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), "The last status option must not be clipped by the workspace");
    assert.equal(await page.locator("#filter-text").evaluate(node => getComputedStyle(node).backgroundColor),
      "rgba(0, 0, 0, 0)");
    await page.emulateMedia({colorScheme: "dark"});
    await assertPanelDots("状态");
    await page.emulateMedia({colorScheme: "light"});
    await page.keyboard.press("Escape");
    await panel("状态").waitFor({state: "hidden"});
    await pill("状态").click();
    await option("状态", "全部$").click();
    await page.getByText("没有符合筛选的待办", {exact: true}).waitFor();
    assert.equal(await pill("状态").locator(".dot").count(), 0);
    await option("状态", "已过期 1$").click();
    assert.equal(await pill("状态").locator(".dot").count(), 1);
    assert.equal(await dotColor(pill("状态").locator(".dot")),
      await dotColor(panel("状态").locator("label").filter({hasText: "已过期"}).locator(".dot")));
    await option("状态", "今天到期 2$").click();
    await titles(["过期待办", "今日待办", "另一清单今日待办"]);
    await sidebar.getByRole("button", {name: "清空"}).click();
    // Native checkbox: tab from 清空 through the first row to the second row, then toggle with Space.
    for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
    assert.ok(await secondList.evaluate(node => node === document.activeElement));
    await page.keyboard.press("Space");
    assert.equal(await secondList.isChecked(), true);
    await titles(["另一清单今日待办"]);
    assert.equal(await page.locator("#view-summary").textContent(), "共 5 条待办 · 显示 1 条");

    await page.reload();
    await sidebar.getByRole("checkbox", {name: "第二清单"}).waitFor();
    await titles(["另一清单今日待办"]);
    assert.equal(await secondList.isChecked(), true);
    assert.equal(await sidebar.getByRole("checkbox").first().isChecked(), false);
    await sidebar.locator("#todo-sidebar-toggle").click();
    await page.reload();
    await page.locator("#todo-view").waitFor();
    assert.equal(await sidebar.locator("#todo-sidebar-toggle").getAttribute("aria-expanded"), "false");
    await sidebar.locator("#todo-sidebar-toggle").click();
    await page.reload();
    await secondList.waitFor();
    assert.equal(await pill("状态").textContent(), "状态：2 项");
    await page.evaluate(() => localStorage.setItem("todo-filter-list", JSON.stringify(["removed", "other-list"])));
    await page.reload();
    await sidebar.getByRole("checkbox", {name: "第二清单"}).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("todo-filter-list")), '["other-list"]');
    await sidebar.getByRole("button", {name: "全部", exact: true}).click();
    await secondList.locator("xpath=../..").hover();
    await sidebar.getByRole("button", {name: "仅看第二清单"}).click();
    await titles(["另一清单今日待办"]);

    await page.locator('[data-view="board"]').first().click();
    async function verifyBoardFilter(label, key) {
      const group = page.locator("#board-sidebar").getByRole("group", {name: label});
      const all = group.getByRole("checkbox", {name: "全选", exact: true});
      await all.check();
      await all.uncheck();
      assert.equal(await page.evaluate(storageKey => localStorage.getItem(storageKey), key), '"none"');
      const choice = group.getByRole("checkbox").nth(1);
      await choice.check();
      assert.equal(await choice.isChecked(), true);
      assert.deepEqual(JSON.parse(await page.evaluate(storageKey => localStorage.getItem(storageKey), key)),
        [await choice.inputValue()]);
      assert.equal(await all.evaluate(box => box.indeterminate), true);
    }
    await verifyBoardFilter("项目状态", "wb-board-project-filter");
    await verifyBoardFilter("任务状态", "wb-board-task-filter");
    await page.locator('[data-view="projects"]').first().click();
    const projectStatus = page.locator("#projects-sidebar").getByRole("group", {name:"状态", exact:true});
    const projectAll = projectStatus.getByRole("checkbox", {name:"全选", exact:true});
    await projectAll.waitFor();
    await projectAll.uncheck();
    assert.equal(await projectAll.isChecked(), false);
    await projectAll.check();
    assert.equal(await projectAll.isChecked(), true);
    await page.locator('[data-view="calendar"]').first().click();
    const calendar = page.locator("#calendar-sidebar");
    const readOnly = calendar.getByRole("checkbox", {name: "第二日历"});
    const event = page.locator("#calendar-grid").getByText("第二日历日程", {exact: true});
    const firstEvent = page.locator("#calendar-grid").getByText("主日历日程", {exact: true});
    await event.waitFor();
    await firstEvent.waitFor();
    await calendar.getByRole("img", {name: "只读"}).waitFor();
    if (shots) await page.screenshot({path: path.join(shots, "calendar-sidebar.png")});
    await readOnly.uncheck();
    await event.waitFor({state: "hidden"});
    await page.reload();
    await firstEvent.waitFor();
    assert.equal(await event.count(), 0);
    assert.equal(await readOnly.isChecked(), false);
    await readOnly.locator("xpath=../..").hover();
    await calendar.getByRole("button", {name: "仅看第二日历"}).click();
    await event.waitFor();
    assert.equal(await firstEvent.count(), 0);
    await calendar.getByRole("button", {name: "全选"}).click();
    await firstEvent.waitFor();
    const compact = await browser.newPage({viewport: {width: 899, height: 850}});
    try {
      await compact.goto(url + "/#calendar");
      const toggle = compact.locator("#calendar-sidebar-toggle");
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      await toggle.click();
      await compact.reload();
      await compact.locator("#calendar-choices").waitFor();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      await compact.locator('[data-view="todo"]').click();
      const todoToggle = compact.locator("#todo-sidebar-toggle");
      await todoToggle.waitFor();
      assert.equal(await todoToggle.getAttribute("aria-expanded"), "false");
    } finally {
      await compact.close();
    }
    assert.equal(await page.locator("#filter-category").count(), 0);
    assert.equal(await toolbar.locator("#todo-filters").isVisible(), false);
    assert.equal(await toolbar.getByRole("button", {name: /^日历 ·/}).count(), 0);
    assert.equal(await toolbar.locator("#open-categories").count(), 0);
    await page.locator('[data-view="contacts"]').first().click();
    await page.locator("#filter-contact-query").waitFor();
    assert.deepEqual(await visibleControls(), ["filter-contact-folder", "filter-contact-query"]);
    assert.equal(await page.locator(".view-sidebar:visible").count(), 0);
    await page.locator("#new-contact").click();
    await page.locator("#drawer").getByRole("heading", {name: "新建联系人"}).waitFor();
    await page.locator("#drawer").getByRole("button", {name: "关闭编辑"}).click();
    await checkTopbar(page, shots);
    assert.deepEqual(errors, []);
    console.log("Edge calendar and todo sidebars, board filters and contacts regression passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
