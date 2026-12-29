// Browser check for folders renamed outside the workbench (T261208-06). Needs tests/relink_fixture.py
// (port 18772); restart the fixture before each run. WORKBENCH_SCREENSHOTS=<folder> saves screenshots.
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert = require("node:assert/strict");
const {join} = require("node:path");

async function main(url) {
  const shots = process.env.WORKBENCH_SCREENSHOTS;
  const shot = async (page, name) => { if (shots) await page.screenshot({path: join(shots, name)}); };
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  const page = await browser.newPage({viewport: {width: 1280, height: 860}});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const toast = page.locator("#toast:popover-open");
  const row = name => page.locator(".mac-row[data-id]", {has: page.getByText(name, {exact: true})});
  try {
    // Board: an active project whose folder is gone shows the state in place of the picker.
    assert.ok((await page.request.post(url + "/api/projects/rescan")).ok());
    await page.goto(url + "/#board");
    const card = page.locator(".project-card", {has: page.getByText("260618_示例课题_旧名", {exact: true})});
    await card.locator(".missing-state", {hasText: "目录不存在"}).waitFor({timeout: 10000});
    await shot(page, "board-missing.png");

    await page.goto(url + "/#projects");
    await page.reload();
    const old = row("260618_示例课题_旧名");
    await old.locator(".missing-state", {hasText: "目录不存在"}).waitFor({timeout: 10000});
    await old.getByText("原：活动", {exact: true}).waitFor();
    assert.equal(await old.locator(".state-picker").count(), 0);
    await page.locator(".missing-banner").getByText("有 3 个项目的目录不存在", {exact: false}).waitFor();
    await shot(page, "projects-missing.png");

    // Status filter has the 「目录不存在」 entry with its count.
    const status = page.locator("#projects-sidebar").getByRole("group", {name:"状态", exact:true});
    const missing = status.locator(".project-filter-row").filter({hasText:"目录不存在"});
    assert.equal(await missing.locator(".view-sidebar-count").textContent(), "3");
    const all = status.getByRole("checkbox", {name:"全选", exact:true});
    await all.uncheck();
    await missing.getByRole("checkbox").check();
    assert.equal(await page.locator(".mac-row .missing-state").count(), 3);
    await all.check();

    // Relink the renamed project from its fix button.
    await old.getByRole("button", {name: "修复…"}).click();
    const dialog = page.locator("#dialog");
    const best = dialog.locator(".relink-candidate").first();
    await best.getByText("260618_示例课题_新名", {exact: true}).waitFor({timeout: 5000});
    await best.getByText("开头编号相同（260618_）").waitFor();
    assert.ok(await best.locator("input[type=radio]").isChecked());
    await shot(page, "relink-dialog.png");
    await dialog.getByRole("button", {name: "重新关联", exact: true}).click();
    await toast.filter({hasText: "已把「260618_示例课题_旧名」关联到 260618_示例课题_新名"}).waitFor({timeout: 10000});
    const fixed = row("260618_示例课题_新名");
    await fixed.locator(".state-picker").waitFor();
    assert.equal(await fixed.locator(".missing-state").count(), 0);
    assert.equal(await row("260618_示例课题_旧名").count(), 0);
    assert.equal(await fixed.getByRole("textbox", {name:"260618_示例课题_新名 的备注", exact:true}).inputValue(), "保留的备注 260618_示例课题_旧名");
    await shot(page, "relinked.png");

    // The source folder that was renamed: relocate it and its projects come back.
    await page.getByRole("radio", {name: "来源目录"}).click();
    const panel = page.getByRole("region", {name: "来源目录"});
    const gone = panel.locator(".source-row.missing");
    await gone.getByText("目录不存在").waitFor({timeout: 5000});
    await shot(page, "source-missing.png");
    await gone.getByRole("button", {name: "重新定位…"}).click();
    const target = dialog.getByRole("textbox", {name: "来源目录新位置"});
    assert.match(await target.inputValue(), /论文新$/);
    await shot(page, "source-relocate.png");
    await dialog.getByRole("button", {name: "改到新位置"}).click();
    await toast.filter({hasText: "重新关联 2 个项目"}).waitFor({timeout: 10000});
    await page.getByRole("radio", {name: "列表"}).click();
    const moved = row("261109_示例报告");
    await moved.locator(".state-picker").waitFor({timeout: 10000});
    assert.equal(await page.locator(".mac-row .missing-state").count(), 0);
    assert.equal(await page.locator(".missing-banner").count(), 0);
    await shot(page, "source-relocated.png");
    assert.deepEqual(errors, []);
    console.log("relink OK");
  } finally {
    await browser.close();
  }
}

main(process.env.WORKBENCH_SMOKE_URL || "http://127.0.0.1:18772").catch(error => {
  console.error(error);
  process.exitCode = 1;
});
