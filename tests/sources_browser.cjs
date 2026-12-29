// Browser check for the 「来源目录」 panel (T261208-09). Needs the smoke fixture:
//   uv run --locked --default-index https://pypi.org/simple python tests/smoke_views_fixture.py
//   node tests/sources_browser.cjs
// WORKBENCH_SCREENSHOTS=<folder> also saves screenshots.
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert = require("node:assert/strict");
const {mkdtempSync, mkdirSync, rmSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");

async function main(url) {
  const folder = mkdtempSync(join(tmpdir(), "来源 测试-"));
  mkdirSync(join(folder, "浏览器新项目"));
  const shots = process.env.WORKBENCH_SCREENSHOTS;
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  const page = await browser.newPage({viewport: {width: 1280, height: 860}});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const toast = page.locator("#toast:popover-open");
  try {
    await page.goto(url + "/#projects");
    await page.getByRole("radio", {name: "来源目录"}).click();
    const panel = page.getByRole("region", {name: "来源目录"});
    await panel.waitFor();
    const before = await panel.locator(".source-row:not(.source-add) code").count();
    const path = panel.getByRole("textbox", {name: "新来源目录路径"});
    const alias = panel.getByRole("textbox", {name: "新来源目录别名"});

    // A path that does not exist: the server's Chinese message is shown as is.
    await path.fill(join(folder, "不存在"));
    await panel.getByRole("button", {name: "添加", exact: true}).click();
    await toast.filter({hasText: "目录不存在或无法访问"}).waitFor({timeout: 5000});
    if (shots) await page.screenshot({path: join(shots, "missing-path.png")});

    // A plain-text 500 (as before the fix) shows a short Chinese message with 「查看日志」, not a JSON error.
    await page.route("**/api/project-sources", route => route.fulfill({status: 500, contentType: "text/plain",
      body: "Internal Server Error"}));
    await path.fill(folder);
    await panel.getByRole("button", {name: "添加", exact: true}).click();
    const crash = toast.filter({hasText: "服务器内部错误（HTTP 500），详情见日志"});
    await crash.waitFor({timeout: 5000});
    assert.equal(await toast.filter({hasText: "is not valid JSON"}).count(), 0);
    await crash.getByRole("button", {name: "查看日志"}).waitFor();
    if (shots) await page.screenshot({path: join(shots, "internal-error.png")});
    await page.unroute("**/api/project-sources");

    // Adding a real folder works and its project shows up.
    await alias.fill("浏览器来源");
    await panel.getByRole("button", {name: "添加", exact: true}).click();
    await toast.filter({hasText: "已添加来源目录「浏览器来源」"}).waitFor({timeout: 10000});
    await panel.locator("code", {hasText: folder}).waitFor();
    assert.equal(await panel.locator(".source-row:not(.source-add) code").count(), before + 1);
    await panel.getByRole("button", {name: "打开日志文件夹"}).waitFor();
    if (shots) await page.screenshot({path: join(shots, "source-added.png")});
    await page.getByRole("radio", {name: "列表"}).click();
    await page.getByText("浏览器新项目", {exact: true}).first().waitFor({timeout: 10000});
    if (shots) await page.screenshot({path: join(shots, "project-listed.png")});

    // Leave the fixture as it was.
    await page.getByRole("radio", {name: "来源目录"}).click();
    const row = panel.locator(".source-row", {has: page.locator("code", {hasText: folder})});
    await row.getByRole("button", {name: "移除"}).click();
    await toast.filter({hasText: "已移除来源「浏览器来源」"}).waitFor({timeout: 10000});
    assert.deepEqual(errors, []);
    console.log("sources OK");
  } finally {
    await browser.close();
    rmSync(folder, {recursive: true, force: true});
  }
}

main(process.env.WORKBENCH_SMOKE_URL || "http://127.0.0.1:18768").catch(error => {
  console.error(error);
  process.exitCode = 1;
});
