const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || process.env.TODO_FILTER_PLAYWRIGHT || "playwright");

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
      "filter-text", "分类：全部", "状态：全部", "todo-calendar-suggest", "open-categories",
      "quick-open", "pull-now", "auto-pull-minutes",
    ]);
    const search = await toolbar.locator("#item-search").boundingBox();
    assert.ok(search.width >= 160 && search.width <= 200);
    assert.ok(search.x < (await pill("分类").boundingBox()).x);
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
    await pill("分类").click();
    await option("分类", "无分类 4$").waitFor();
    await assertPanelDots("分类");
    assert.equal(await dotColor(panel("分类").locator("label").filter({hasText: "工作"}).locator(".dot")),
      "rgb(231, 72, 86)");
    const tag = page.locator(".todo-category-tag").filter({hasText: "工作"});
    assert.equal(await tag.evaluate(node => node.style.getPropertyValue("--category-color").trim()), "#e74856");
    await page.locator("#filter-text").click();
    await panel("分类").waitFor({state: "hidden"});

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
    for (const label of ["状态", "分类"]) {
      if (label !== "状态") await pill(label).click();
      await assertPanelDots(label);
    }
    await pill("状态").click();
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
      const board = page.locator("#board-filters");
      const button = pill(label, board);
      await button.click();
      const all = option(label, "全部$");
      await all.waitFor();
      const before = await all.isChecked();
      await all.click();
      assert.equal(await all.isChecked(), !before);
      if (await all.isChecked()) await all.click();
      const choice = panel(label).locator("label").nth(1);
      await choice.click();
      assert.equal(await button.locator(".dot").count(), 1);
      assert.equal(await dotColor(button.locator(".dot")), await dotColor(choice.locator(".dot")));
      assert.ok(await page.evaluate(storageKey => localStorage.getItem(storageKey), key));
      await page.keyboard.press("Escape");
      await panel(label).waitFor({state: "hidden"});
    }
    await verifyBoardFilter("项目状态", "wb-board-project-filter");
    await verifyBoardFilter("任务状态", "wb-board-task-filter");
    await page.locator('[data-view="projects"]').first().click();
    await pill("状态", page.locator("#projects-view")).click();
    await option("状态", "全部$").waitFor();
    await page.keyboard.press("Escape");
    await panel("状态").waitFor({state: "hidden"});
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
    await page.locator("#filter-category").waitFor();
    assert.equal(await toolbar.locator("#todo-filters").isVisible(), false);
    assert.equal(await toolbar.getByRole("button", {name: /^日历 ·/}).count(), 0);
    await toolbar.locator("#open-categories").waitFor();
    await page.locator('[data-view="contacts"]').first().click();
    await page.locator("#filter-contact-query").waitFor();
    assert.deepEqual(await visibleControls(), ["filter-contact-folder", "filter-contact-query"]);
    assert.equal(await page.locator(".view-sidebar:visible").count(), 0);
    assert.deepEqual(errors, []);
    console.log("Edge calendar and todo sidebars, board filters and contacts regression passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
