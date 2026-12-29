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
    const certificateTitle = "SSL证书 " + Date.now();
    await dialog.waitFor({state: "visible"});
    await dialog.getByLabel("标题").fill(certificateTitle);
    await dialog.getByLabel("开始日期（可选）").fill("2026-01-31");
    await dialog.getByLabel("月", {exact: true}).fill("1");
    assert.equal(await dialog.getByLabel("截止日期").inputValue(), "2026-02-28");
    const legalDisabled = await dialog.getByLabel("计算方式").locator('option[value="legal"]').evaluate(option => option.disabled);
    assert.equal(legalDisabled, true, "legal calc mode option must be disabled");
    await dialog.getByLabel("本期备注").fill("第1期初始购买");
    await dialog.getByRole("button", {name: "保存", exact: true}).click();
    await dialog.waitFor({state: "hidden"});

    const row = page.locator(".expiry-page-row", {hasText: certificateTitle});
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
    await page.locator(".expiry-page-row", {hasText: certificateTitle}).getByRole("button", {name: "编辑"}).click();
    await dialog.waitFor({state: "visible"});
    assert.equal(await dialog.locator(".expiry-period-card").nth(0).locator("textarea").inputValue(), "第1期补录发票号");
    assert.equal(await dialog.locator(".expiry-period-card").nth(1).locator("textarea").inputValue(), "第2期续费100元");

    await dialog.getByRole("button", {name: "取消"}).click();
    const samples = await page.evaluate(async () => {
      const create = (title, offset, calendar_id) => api("/expiries", "POST", {
        title, due_date: step(state.today, offset), remind_days: 30, calendar_id,
      });
      const linked = await create("证书", 0, "test-cal");
      const independent = await create("证书", 0, "");
      const upcoming = await create("后续日期" + "长标题".repeat(25), 2, "");
      const later = await create("更晚提醒", 10, "");
      const linkedUpcoming = await create("后续关联提醒", 3, "test-cal");
      return [linked, independent, upcoming, later, linkedUpcoming];
    });
    await page.reload({waitUntil: "networkidle"});
    await page.locator('[data-view="home"]').first().click();
    await page.waitForTimeout(700);
    const homeRow = entry => page.locator('#home-view .expiry-row[data-expiry-id="' + entry.id + '"]');
    const listRow = entry => page.locator('.expiry-page-row[data-expiry-id="' + entry.id + '"]');
    for (const entry of samples) {
      await homeRow(entry).waitFor({state: "visible"});
      assert.equal(await homeRow(entry).count(), 1);
      const title = homeRow(entry).locator(".expiry-title");
      assert.equal(await title.textContent(), "到期：" + entry.title);
      assert.equal(await title.getAttribute("title"), "到期：" + entry.title);
      assert.equal(await homeRow(entry).locator("button").count(), 1);
    }
    assert.match(await homeRow(samples[0]).textContent(), /全天/);
    assert.match(await homeRow(samples[4]).textContent(), /全天/);
    assert.equal(await homeRow(samples[0]).getAttribute("class").then(s => s.includes("agenda-expiry")), true);
    const configTab = page.locator('[data-view="agent-config"]').first();
    const homeTab = page.locator('[data-view="home"]').first();
    const configure = async (prefix, suffix, fail = false) => {
      await configTab.click();
      await page.locator('[data-config-tab="interaction"]').click();
      await page.getByLabel("标题前缀").fill(prefix);
      await page.getByLabel("标题后缀").fill(suffix);
      if (fail) await page.evaluate(() => {
        window.originalSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key === "wb-expiry-title") throw new Error("test failure");
          return window.originalSetItem.call(this, key, value);
        };
      });
      await page.locator("#config-save").click();
      await page.locator("#config-save-status").filter({hasText: fail ? /保存失败/ : "已保存"}).waitFor();
      if (fail) await page.evaluate(() => { Storage.prototype.setItem = window.originalSetItem; });
      if (screenshotDir && prefix === "提醒·" && suffix === "（到期）") {
        await page.locator("#config-interaction-panel").screenshot({path: join(screenshotDir, "expiry-config.png")});
      }
      if (fail) await page.locator("#config-discard").click();
      await homeTab.click();
      await homeRow(samples[0]).waitFor();
    };
    for (const [prefix, suffix] of [["提醒·", ""], ["", "（到期）"], ["提醒·", "（到期）"], ["", ""], ["<提醒>", "<到期>"]]) {
      await configure(prefix, suffix);
      await page.reload({waitUntil: "networkidle"});
      await homeTab.click();
      for (const entry of samples) {
        const title = homeRow(entry).locator(".expiry-title");
        assert.equal(await title.textContent(), prefix + entry.title + suffix);
      }
      await configTab.click();
      await page.locator('[data-config-tab="interaction"]').click();
      assert.equal(await page.getByLabel("标题前缀").inputValue(), prefix);
      assert.equal(await page.getByLabel("标题后缀").inputValue(), suffix);
      await homeTab.click();
    }
    await configure("失败", "", true);
    assert.equal(await homeRow(samples[0]).locator(".expiry-title").textContent(), "<提醒>证书<到期>");
    await configure("到期：", "");
    await page.setViewportSize({width: 850, height: 960});
    const narrowTitle = homeRow(samples[2]).locator(".expiry-title");
    await narrowTitle.waitFor({state: "visible"});
    await page.waitForFunction(id => {
      const node = document.querySelector('#home-view .expiry-row[data-expiry-id="' + id + '"] .expiry-title');
      return node && node.clientWidth > 0 && node.scrollWidth > node.clientWidth &&
        getComputedStyle(node).whiteSpace === "nowrap";
    }, samples[2].id);
    if (screenshotDir) await page.locator(".home-agenda").screenshot({path: join(screenshotDir, "today.png")});
    for (const entry of samples.slice(0, 2)) {
      await homeRow(entry).click();
      await listRow(entry).waitFor({state: "visible"});
      await listRow(entry).and(page.locator(".flash-highlight")).waitFor();
      assert.ok(await listRow(entry).evaluate(node => {
        const rect = node.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight;
      }));
      assert.equal(await dialog.isVisible(), false);
      if (screenshotDir) await page.locator("#calendar-expiry-view").screenshot({path: join(screenshotDir, "located.png")});
      await page.locator('[data-view="home"]').first().click();
    await page.waitForTimeout(700);
      await homeRow(entry).evaluate(node => node.scrollIntoView({block: "center"}));
      await page.waitForTimeout(200);
      await homeRow(entry).click({button: "right"});
      await page.getByRole("menuitem", {name: "编辑详情"}).click();
      assert.equal(await dialog.getByLabel("标题").inputValue(), entry.title);
      await dialog.getByLabel("标题").fill("修改" + entry.id);
      if (screenshotDir) await dialog.screenshot({path: join(screenshotDir, "edit.png")});
      await dialog.getByRole("button", {name: "保存", exact: true}).click();
      await dialog.waitFor({state: "hidden"});
      await homeRow(entry).getByText("修改" + entry.id).waitFor();
    }
    await page.reload({waitUntil: "networkidle"});
    await page.locator('[data-view="home"]').first().click();
    await page.waitForTimeout(700);
    await homeRow(samples[0]).getByText("修改" + samples[0].id).waitFor();
    await homeRow(samples[1]).getByText("修改" + samples[1].id).waitFor();
    await homeRow(samples[1]).evaluate(node => node.scrollIntoView({block: "center"}));
    await page.waitForTimeout(200);
    await homeRow(samples[1]).click({button: "right"});
    await page.getByRole("menuitem", {name: "编辑详情"}).click();
    await dialog.getByLabel("标题").fill("取消修改");
    await dialog.getByRole("button", {name: "取消"}).click();
    await homeRow(samples[1]).getByText("修改" + samples[1].id).waitFor();
    await page.getByRole("button", {name: "全部到期事项"}).click();
    await page.getByLabel("筛选到期事项").selectOption("done");
    await page.locator('[data-view="home"]').first().click();
    await page.waitForTimeout(700);
    await homeRow(samples[1]).click();
    await page.getByRole("button", {name: "显示目标"}).click();
    await listRow(samples[1]).waitFor({state: "visible"});
    await listRow(samples[1]).and(page.locator(".flash-highlight")).waitFor();
    await page.locator("#filter-text").fill("hidden search");
    await page.locator('[data-view="home"]').first().click();
    await page.waitForTimeout(700);
    await homeRow(samples[1]).click();
    await page.getByRole("button", {name: "显示目标"}).click();
    await listRow(samples[1]).and(page.locator(".flash-highlight")).waitFor();
    await listRow(samples[1]).getByRole("button", {name: "已处理"}).click();
    await listRow(samples[1]).getByRole("button", {name: "续期"}).waitFor({state: "hidden"});
    assert.equal(await listRow(samples[1]).getByRole("button", {name: "续期"}).count(), 0);
    await page.locator('[data-view="home"]').first().click();
    await page.waitForTimeout(700);
    const normal = page.locator("#home-view .agenda-title", {hasText: "校对实验方案会议"});
    await normal.click();
    await page.locator("#item-dialog").waitFor({state: "visible"});
    await page.locator("#item-dialog").evaluate(node => node.close());
    await normal.click({button: "right"});
    await page.getByRole("menuitem", {name: "编辑日程"}).click();
    await page.locator("#item-dialog").waitFor({state: "visible"});
    await page.locator("#item-dialog").evaluate(node => node.close());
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
