const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert = require("node:assert/strict");
const path = require("node:path");

async function main() {
  const browser = await chromium.launch({channel:"msedge"});
  try {
    const page = await browser.newPage({viewport:{width:1366,height:768}, deviceScaleFactor:1});
    const time = hours => new Date(Date.now() - hours * 3600000).toISOString();
    const samples = [
      {agent:"codex",sampled:time(20),status:"ready",windows:[{label:"5h",remaining:20,reset:time(15)},{label:"week",remaining:60}]},
      {agent:"codex",sampled:time(10),status:"ready",windows:[{label:"5h",remaining:100,reset:time(5)},{label:"week",remaining:50}]},
      {agent:"codex",sampled:time(1),status:"ready",windows:[{label:"5h",remaining:75,reset:time(-4)}]},
      {agent:"antigravity",sampled:time(1),status:"ready",windows:[{label:"5h",remaining:70}]}
    ];
    const runs = [
      {id:"a",agent:"codex",stage:"execution",result:"ok",tasks:["T261228-05"],total:12000,started:time(1),cwd:"demo"},
      {id:"b",agent:"codex",stage:"execution",result:"ok",tasks:["T261228-06","T261228-07"],total:8000,shared:true,started:time(1),cwd:"demo"},
      {id:"c",agent:"antigravity",stage:"execution",result:"ok",tasks:["T261228-08"],total:null,started:time(1),cwd:"demo"}
    ];
    const today = new Intl.DateTimeFormat("sv-SE", {timeZone:"Asia/Shanghai"}).format(new Date());
    const entries = Array.from({length: 60}, (_, index) => {
      const date = new Date(Date.parse(today) - index * 86400000).toISOString().slice(0, 10);
      return {id:"row-" + index, date, time:date + "T08:00:00+08:00", kind:["task","event","todo"][index % 3],
        title:"示例活动 " + index, project_id:"demo", project_name:"演示项目"};
    });
    const requests = [];
    let quotaMode = "ok";
    let tokenMode = "ok";
    await page.route("**/api/workload?**", route => route.fulfill({json:{entries,
      years:[Number(today.slice(0, 4))], years_by_kind:{task:[Number(today.slice(0, 4))]}}}));
    await page.route("**/api/workload/quota?**", route => {
      requests.push(route.request().method());
      const q = new URL(route.request().url()).searchParams;
      if (quotaMode === "error") return route.fulfill({status:500, json:{detail:"额度服务不可用"}});
      const source = quotaMode === "mixed" ? [
        {agent:"codex",sampled:time(5),status:"ready",windows:[{label:"5h",remaining:0,reset:time(-3)}]},
        {agent:"codex",sampled:time(1),status:"ready",windows:[{label:"week",remaining:50}]},
        {agent:"antigravity",sampled:time(4),status:"failed",reason:"Codex 未返回可读取额度",windows:[]},
        {agent:"antigravity",sampled:time(3),status:"failed",reason:"Codex 未返回可读取额度",windows:[]},
        {agent:"claude",sampled:time(2),status:"failed",reason:"Codex 未返回可读取额度",windows:[]}
      ] : samples;
      return route.fulfill({json:{samples:q.get("start").startsWith("2020") ? [] : source.filter(s => Date.parse(s.sampled)>=Date.parse(q.get("start")) && Date.parse(s.sampled)<Date.parse(q.get("end")))}});
    });
    await page.route("**/api/workload/tokens?**", route => {
      requests.push(route.request().method());
      if (tokenMode === "error") return route.fulfill({status:500, json:{detail:"用量服务不可用"}});
      const q = new URL(route.request().url()).searchParams;
      return route.fulfill({json:q.get("start").startsWith("2020") ? {runs:[],total:0,shared:0,unknown:0} : {runs,total:20000,shared:8000,unknown:1}});
    });
    await page.goto((process.env.WORKBENCH_SMOKE_URL || "http://127.0.0.1:18768")+"/#workload");
    const panel = page.locator(".workload-metrics");
    await panel.locator("svg").waitFor();
    await panel.getByText("20,000 Token",{exact:true}).first().waitFor();
    // Metrics are the first section under the filters, before the activity heatmap.
    assert.ok(await page.evaluate(() => document.querySelector(".workload-metrics")
      .compareDocumentPosition(document.querySelector(".workload-chart")) & Node.DOCUMENT_POSITION_FOLLOWING));
    // Both metric cards and their charts are visible in the 1366x768 first screen.
    for (const card of await panel.locator(".workload-metric-card").all()) {
      const box = await card.boundingBox();
      assert.ok(box && box.y + box.height <= 768, "metric card visible in first screen: " + JSON.stringify(box));
    }
    assert.equal(await panel.locator("circle").count(),3);
    assert.match(await panel.locator("circle title").first().textContent(), /20%/);
    assert.ok(await panel.locator("line[stroke-dasharray]").count());
    const choice = panel.getByLabel("Agent 与额度窗口");
    await choice.selectOption({label:"codex · week"});
    assert.equal(await panel.locator("circle").count(),2);
    await choice.selectOption({label:"antigravity · 5h"});
    assert.equal(await panel.locator("circle").count(),1);
    await choice.selectOption({label:"codex · 5h"});
    await panel.locator("summary").click();
    await panel.getByText("用量未知",{exact:true}).waitFor();
    assert.match(await panel.innerText(),/共享运行.*T261228-06.*T261228-07/);
    await panel.locator("summary").click();
    // Completed-activity details stay collapsed until opened, and the page keeps one vertical scroll.
    assert.equal(await page.locator("#workload-view .workload-month details[open]").count(),0);
    const nestedScrollers = await page.evaluate(() => [...document.querySelectorAll("#workload-view *")]
      .filter(node => /(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1)
      .map(node => node.className || node.id));
    assert.deepEqual(nestedScrollers, [], "only the document should scroll vertically");
    await page.locator("#workload-view .workload-month details summary").first().click();
    assert.ok(await page.locator("#workload-view .workload-month details[open]").count() >= 1);
    await page.getByRole("button", {name:"显示更多"}).click();
    assert.equal(await page.locator(".workload-month").count(),2);
    const folder = process.env.WORKBENCH_METRIC_SCREENSHOTS;
    if (folder) await page.locator("#workload-view").screenshot({path:path.join(folder,"overview-wide.png")});
    await page.setViewportSize({width:430,height:900});
    assert.ok(await panel.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    if (folder) {
      await page.screenshot({path:path.join(folder,"overview-narrow.png")});
      await panel.screenshot({path:path.join(folder,"metrics.png")});
    }
    await page.setViewportSize({width:1366,height:768});
    // Zero, missing samples and failures: one aggregated notice, impact and handling spelled out.
    await panel.getByRole("group", {name:"额度时段"}).getByRole("button", {name:"近24小时"}).click();
    quotaMode = "mixed";
    await panel.getByRole("group", {name:"额度时段"}).getByRole("button", {name:"近7天"}).click();
    await panel.locator(".workload-metric-value strong").filter({hasText:/^0%$/}).waitFor();
    assert.equal(await panel.locator(".workload-metric-badge", {hasText:"已用尽"}).count(),1);
    const notices = panel.locator(".workload-notice");
    assert.equal(await notices.count(),1, "same failure reason is shown once");
    assert.match(await notices.innerText(), /额度读取失败：antigravity、claude/);
    assert.match(await notices.innerText(), /影响：.*不按 0%.*处理：/);
    assert.match(await panel.innerText(), /缺样 1 次/);
    // A successful refresh clears the earlier warning.
    quotaMode = "ok";
    await panel.getByRole("button", {name:"刷新额度与用量"}).click();
    await panel.locator("svg").waitFor();
    assert.equal(await panel.locator(".workload-notice").count(),0);
    // Read failure is reported once with impact and a retry control, then cleared on recovery.
    quotaMode = "error";
    tokenMode = "error";
    await panel.getByRole("button", {name:"刷新额度与用量"}).click();
    await panel.getByText("额度历史读取失败").waitFor();
    await panel.getByText("Token 用量读取失败").waitFor();
    assert.match(await panel.innerText(), /影响：无法显示该时段额度趋势/);
    quotaMode = "ok";
    tokenMode = "ok";
    await panel.getByRole("button", {name:"刷新额度与用量"}).click();
    await panel.locator("svg").waitFor();
    await panel.getByText("20,000 Token",{exact:true}).first().waitFor();
    assert.equal(await panel.locator(".workload-notice").count(),0);
    await panel.getByRole("group", {name:"额度时段"}).getByRole("button", {name:"近7天"}).click();
    await panel.locator("svg").waitFor();
    await panel.getByRole("group", {name:"Token 时段"}).getByRole("button", {name:"近7天"}).click();
    await panel.getByText("20,000 Token",{exact:true}).first().waitFor();
    await panel.getByLabel("统计日期").fill("2020-01-01");
    await panel.getByRole("group", {name:"额度时段"}).getByRole("button", {name:"指定日期"}).click();
    await panel.getByRole("group", {name:"Token 时段"}).getByRole("button", {name:"指定日期"}).click();
    await panel.getByText("该时段没有有效额度样本").waitFor();
    await panel.getByText("暂无已知用量").waitFor();
    assert.ok(requests.every(method => method === "GET"));
    console.log("Metric browser checks passed");
  } finally { await browser.close(); }
}
main().catch(error => {console.error(error);process.exitCode=1;});
