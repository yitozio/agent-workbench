const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert = require("node:assert/strict");
const {join} = require("node:path");

async function run(url, screenshotDir) {
  const browser = await chromium.launch({channel: "msedge", headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1440, height: 960}, deviceScaleFactor: 2});
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    page.on("console", msg => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    await page.goto(url + "/#calendar", {waitUntil: "networkidle"});
    await page.getByRole("button", {name: "到期事项"}).click();
    await page.getByRole("button", {name: "新增到期事项"}).click();

    const dialog = page.locator("#dialog");
    await dialog.waitFor({state: "visible"});
    await dialog.getByLabel("标题").fill("SSL证书");
    await dialog.getByLabel("开始日期（可选）").fill("2026-01-31");
    await dialog.getByLabel("月", {exact: true}).fill("1");
    assert.equal(await dialog.getByLabel("截止日期").inputValue(), "2026-02-28");
    const legalDisabled = await dialog.getByLabel("计算方式").locator('option[value="legal"]').isDisabled();
    assert.equal(legalDisabled, true, "legal calc mode option must be disabled");
    await dialog.getByLabel("本期备注").fill("第1期初始购买");
    await dialog.getByRole("button", {name: "保存"}).click();
    await dialog.waitFor({state: "hidden"});

    const row = page.locator(".expiry-page-row", {hasText: "SSL证书"});
    await row.waitFor({state: "visible"});
    assert.match(await row.textContent(), /第 1 期/);
    assert.match(await row.textContent(), /2026-01-31 ~ 2026-02-28/);

    // Trigger renewal confirmation flow
    await row.getByRole("button", {name: "续期"}).click();
    await dialog.waitFor({state: "visible"});
    const usePrev = dialog.getByLabel(/沿用上期截止日期（2026-02-28）/);
    assert.equal(await usePrev.isChecked(), true);
    await dialog.getByLabel("月", {exact: true}).fill("1");
    assert.equal(await dialog.getByLabel("新截止日期").inputValue(), "2026-03-28");
    await dialog.getByLabel("本期备注").fill("第2期续费100元");
    if (screenshotDir) {
      await dialog.screenshot({path: join(screenshotDir, "renew-dialog.png")});
    }
    await dialog.getByRole("button", {name: "确认续期"}).click();
    await dialog.waitFor({state: "hidden"});

    await row.waitFor({state: "visible"});
    assert.match(await row.textContent(), /第 2 期/);
    assert.match(await row.textContent(), /2026-02-28 ~ 2026-03-28/);

    // Open detail dialog, verify periods list and edit period 1 note
    await row.getByRole("button", {name: "编辑"}).click();
    await dialog.waitFor({state: "visible"});
    await dialog.getByText("各期记录（共 2 期）").waitFor({state: "visible"});
    const periodCards = dialog.locator(".expiry-period-card");
    assert.equal(await periodCards.count(), 2);
    const p1Card = periodCards.nth(0);
    await p1Card.locator("textarea").fill("第1期补录发票号");
    await p1Card.getByRole("button", {name: "保存本期备注"}).click();
    await page.getByText("已保存第 1 期备注").waitFor({state: "visible"});
    if (screenshotDir) {
      await dialog.screenshot({path: join(screenshotDir, "detail-periods.png")});
    }

    // Reload and verify persistence
    await page.reload({waitUntil: "networkidle"});
    await page.getByRole("button", {name: "到期事项"}).click();
    await page.locator(".expiry-page-row", {hasText: "SSL证书"}).getByRole("button", {name: "编辑"}).click();
    await dialog.waitFor({state: "visible"});
    assert.equal(await dialog.locator(".expiry-period-card").nth(0).locator("textarea").inputValue(), "第1期补录发票号");
    assert.equal(await dialog.locator(".expiry-period-card").nth(1).locator("textarea").inputValue(), "第2期续费100元");

    assert.deepEqual(errors, [], "Browser console/page errors: " + JSON.stringify(errors));
    console.log("expiries browser e2e passed");
  } finally {
    await browser.close();
  }
}

run(process.env.WORKBENCH_SMOKE_URL || "http://127.0.0.1:18768", process.env.WORKBENCH_EXPIRY_SCREENSHOTS)
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
