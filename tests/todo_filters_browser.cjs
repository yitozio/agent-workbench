const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {chromium} = require(process.env.TODO_FILTER_PLAYWRIGHT || "playwright");

async function main() {
  const browser = await chromium.launch({executablePath: process.env.TODO_FILTER_CHROMIUM});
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
    const rows = page.locator("#todo-items .todo-title");
    const titles = async expected => assert.deepEqual((await rows.allTextContents()).sort(), expected.sort());
    await pill("待办列表").waitFor();
    await titles(["过期待办", "今日待办", "另一清单今日待办", "未来待办", "已完成待办"]);
    assert.equal(await page.locator("#view-summary").textContent(), "共 5 条待办");
    const shots = path.resolve("progress/T261203-09");
    await fs.mkdir(shots, {recursive: true});
    const visibleControls = () => toolbar.locator("button:visible, input:visible, select:visible")
      .evaluateAll(nodes => nodes.map(node => node.id || node.textContent));
    assert.deepEqual(await visibleControls(), [
      "filter-text", "待办列表：全部", "分类：全部", "状态：全部", "open-categories",
      "quick-open", "pull-now", "auto-pull-minutes",
    ]);
    const search = await toolbar.locator("#item-search").boundingBox();
    assert.ok(search.width >= 160 && search.width <= 200);
    assert.ok(search.x < (await pill("待办列表").boundingBox()).x);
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
    const screenshotPanel = label => page.screenshot({
      path: path.join(shots, label + "-panel.png"), clip: {x: 0, y: 0, width: 1300, height: 500},
    });
    await toolbar.screenshot({path: path.join(shots, "toolbar.png")});

    await pill("待办列表").click();
    await panel("待办列表").waitFor();
    await assertPanelDots("待办列表");
    const secondListDot = panel("待办列表").locator("label").filter({hasText: "第二清单"}).locator(".dot");
    assert.equal(await dotColor(secondListDot), await dotColor(
      page.locator("#todo-items .todo-list-name").filter({hasText: "第二清单"}).locator(".dot")));
    await screenshotPanel("list");
    await pill("待办列表").click();
    await panel("待办列表").waitFor({state: "hidden"});
    await pill("分类").click();
    await option("分类", "无分类 4$").waitFor();
    await assertPanelDots("分类");
    assert.equal(await dotColor(panel("分类").locator("label").filter({hasText: "工作"}).locator(".dot")),
      "rgb(231, 72, 86)");
    const tag = page.locator(".todo-category-tag").filter({hasText: "工作"});
    assert.equal(await tag.evaluate(node => node.style.getPropertyValue("--category-color").trim()), "#e74856");
    await screenshotPanel("category");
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
    await screenshotPanel("status");
    await page.emulateMedia({colorScheme: "dark"});
    for (const label of ["状态", "分类", "待办列表"]) {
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
    await pill("待办列表").click();
    await option("待办列表", "全部$").click();
    await option("待办列表", "第二清单 1$").click();
    await titles(["另一清单今日待办"]);
    assert.equal(await page.locator("#view-summary").textContent(), "共 5 条待办 · 显示 1 条");

    await page.reload();
    await pill("待办列表").waitFor();
    await titles(["另一清单今日待办"]);
    assert.equal(await pill("待办列表").textContent(), "待办列表：第二清单");
    assert.equal(await pill("状态").textContent(), "状态：2 项");
    await page.evaluate(() => localStorage.setItem("todo-filter-list", JSON.stringify(["removed", "other-list"])));
    await page.reload();
    await pill("待办列表").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("todo-filter-list")), '["other-list"]');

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
    await page.locator("#calendar-picker-toggle").waitFor();
    await page.locator("#filter-category").waitFor();
    assert.equal(await toolbar.locator("#todo-filters").isVisible(), false);
    assert.deepEqual(await visibleControls(), [
      "calendar-picker-toggle", "filter-category", "open-categories", "quick-open",
      "pull-now", "auto-pull-minutes", "filter-text",
    ]);
    await page.locator('[data-view="table"]').first().click();
    await page.locator('[data-table-kind="todo"]').click();
    await page.locator("#filter-list").waitFor();
    await page.locator("#filter-status").waitFor();
    assert.deepEqual(await visibleControls(), [
      "日历事件", "待办事项", "filter-list", "filter-category", "open-categories", "filter-status", "filter-text",
    ]);
    await page.locator('[data-view="contacts"]').first().click();
    await page.locator("#filter-contact-query").waitFor();
    assert.deepEqual(await visibleControls(), ["filter-contact-folder", "filter-contact-query"]);
    assert.deepEqual(errors, []);
    console.log("Playwright todo filters and board, calendar and table regression passed");
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
