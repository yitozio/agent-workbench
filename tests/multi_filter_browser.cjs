const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const {join} = require("node:path");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");

const url = process.env.WORKBENCH_SMOKE_URL || "http://127.0.0.1:18768";

async function checkMenu(page, button) {
  await button.click();
  const panel = page.locator(".project-filter-panel:popover-open");
  await panel.waitFor();
  const box = await panel.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width &&
    box.y + box.height <= viewport.height, JSON.stringify(box));
  return panel;
}

async function main() {
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  try {
    const shots = process.env.WORKBENCH_SCREENSHOTS;
    if (shots) await fs.mkdir(shots, {recursive: true});
    for (const viewport of [{width: 1280, height: 720}, {width: 900, height: 700}]) {
      const page = await browser.newPage({viewport});
      try {
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        const seed = await page.request.post(url + "/api/outlook/pull");
        assert.ok(seed.ok(), await seed.text());
        await page.route("**/api/state", async route => {
          const response = await route.fetch();
          const result = await response.json();
          const lists = Array.from({length: 22}, (_, index) =>
            ({id: "synthetic-" + index, name: "演示列表 " + (index + 1)}));
          result.catalog.todo_lists.splice(1, 0, ...lists);
          await route.fulfill({response, json: result});
        });
        await page.goto(url + "/#home");
        const outlook = page.locator(".home-outlook-todos");
        const anchor = outlook.getByRole("button", {name: /^列表：/});
        const panel = await checkMenu(page, anchor);
        const button = await anchor.boundingBox();
        const menu = await panel.boundingBox();
        assert.ok(Math.abs(button.x + button.width - menu.x - menu.width) < 2, JSON.stringify({button, menu}));
        const header = await outlook.locator(".home-todo-filter .todo-meta").boundingBox();
        assert.ok(Math.abs(header.y + header.height / 2 - button.y - button.height / 2) < 2);
        assert.equal((await panel.getByRole("checkbox").first().boundingBox()).width, 17);
        if (shots) await page.screenshot({path: join(shots, "today-list-" + viewport.width + ".png")});
        const last = panel.getByRole("checkbox").last();
        await last.scrollIntoViewIfNeeded();
        assert.ok(await last.evaluate(box => {
          const rect = box.getBoundingClientRect();
          return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === box;
        }));
        await last.uncheck();
        await outlook.getByText("第二清单待办", {exact: true}).waitFor({state: "hidden"});
        assert.equal(await last.isChecked(), false);
        await page.keyboard.press("Escape");
        await panel.waitFor({state: "hidden"});

        const verify = async (view, labels) => {
          await page.goto(url + "/?filter-check=" + view + "#" + view);
          await page.locator("#" + view + "-view").waitFor();
          await page.waitForFunction(() => !wb.loading);
          for (const label of labels) {
            await checkMenu(page, page.getByRole("button", {name: new RegExp("^" + label + "：")}));
            await page.keyboard.press("Escape");
          }
        };
        await verify("projects", ["来源", "状态"]);
        await page.goto(url + "/?filter-check=board#board");
        const sidebar = page.locator("#board-sidebar");
        for (const name of ["项目状态", "任务状态"]) {
          const group = sidebar.getByRole("group", {name, exact: true});
          const last = group.getByRole("checkbox").last();
          await last.scrollIntoViewIfNeeded();
          const rect = await last.boundingBox();
          assert.ok(rect.y >= 0 && rect.y + rect.height <= viewport.height, JSON.stringify(rect));
        }
        await verify("todo", ["状态"]);
        await verify("workload", ["类型", "项目", "日历 / 待办列表"]);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    }
    console.log("Edge shared filter menus passed at 1280×720 and 900×700");
  } finally {
    await browser.close();
  }
}
main().catch(error => {console.error(error); process.exitCode = 1;});
