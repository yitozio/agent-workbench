const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT);
const assert = require("node:assert/strict");
const {join} = require("node:path");
const [url, vault, origin, todoId] = process.argv.slice(2);
(async () => {
  const browser = await chromium.launch({channel: "msedge"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}});
    await page.goto(url + "/#todo");
    await page.waitForFunction(() => state.items?.some(item => item.title === "整理笔记"));
    const open = () => page.evaluate(async () => {
      const items = state.items.filter(item => item.title === "整理笔记");
      const menu = await moveToProjectMenuChildren(items);
      menu.at(-1).run();
    });
    const radios = page.locator(".project-destination-list input");
    const target = page.locator('.project-destination-list input[value="' + vault + '"]');
    const cancel = () => page.getByRole("button", {name: "取消", exact: true}).click();
    await open();
    await radios.first().waitFor();
    assert.equal(await target.count(), 0);
    await cancel();
    assert.ok((await page.request.post(url + "/api/projects", {data: {ids: [vault], status: "active"}})).ok());
    await open();
    await target.waitFor();
    const all = (await (await page.request.get(url + "/api/projects?scan=false")).json()).projects;
    const expected = all.filter(p => p.status === "active" && !p.missing).map(p => p.id).sort();
    assert.deepEqual((await radios.evaluateAll(nodes => nodes.map(n => n.value))).sort(), expected);
    assert.equal(await target.count(), 1);
    assert.equal(await page.locator(".project-destination strong").filter({hasText: /^Notes$/}).count(), 2);
    assert.equal(await target.locator("..").locator("small").textContent(), all.find(p => p.id === vault).path);
    assert.equal(await radios.last().getAttribute("value"), vault);
    assert.equal(await page.locator(".project-destination-list h3").first().textContent(), "Source alias");
    assert.ok(all.some(p => p.name === "Missing" && p.missing));
    assert.ok(all.some(p => p.name === "Dormant" && p.status !== "active"));
    if (process.env.WORKBENCH_SCREENSHOTS) {
      await page.screenshot({path: join(process.env.WORKBENCH_SCREENSHOTS, "obsidian-picker-top.png")});
    }
    await target.check();
    if (process.env.WORKBENCH_SCREENSHOTS) {
      await page.screenshot({path: join(process.env.WORKBENCH_SCREENSHOTS, "obsidian-picker.png")});
    }
    await cancel();
    let response = await page.request.get(url + "/api/state");
    assert.notEqual((await response.json()).items.find(i => i.title === "整理笔记").status, "completed");
    await open();
    await target.check();
    await page.getByRole("button", {name: "移动 1 条", exact: true}).click();
    await page.locator("#dialog").waitFor({state: "hidden"});
    await page.evaluate(async ({origin, todoId}) => {
      await openProjectTodoMove([{kind: "todo", item: {project_id: origin, id: Number(todoId), title: "Project notes"}}]);
    }, {origin, todoId});
    await target.waitFor();
    assert.equal(await page.locator('.project-destination-list input[value="' + origin + '"]').count(), 0);
    await target.check();
    await page.getByRole("button", {name: "移动 1 条", exact: true}).click();
    await page.locator("#dialog").waitFor({state: "hidden"});
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
