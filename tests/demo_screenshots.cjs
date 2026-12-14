// README screenshots from tests/demo_fixture.py (made-up data only).
// WORKBENCH_PLAYWRIGHT: path of the playwright module; WORKBENCH_BROWSER: browser channel (default msedge).
// Restart the fixture before each run: the walkthrough dispatches and starts reviewing demo tasks.
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const path = require("path");
const fs = require("fs");

const url = process.env.WORKBENCH_DEMO_URL || "http://127.0.0.1:18770/";
const out = path.resolve(process.argv[2] || "docs/images");
// Anything that would identify the machine or its user must not reach a screenshot.
const forbidden = [/[A-Za-z]:\\Users\\/i, /AppData/i, /workbench-demo-/, /[\w.+-]+@[\w-]+\.[a-z]{2,}/i];

async function check(page, name) {
  const text = await page.locator("body").innerText();
  const hit = forbidden.find(pattern => pattern.test(text));
  if (hit) throw new Error(`${name}: page text matches ${hit}`);
}

async function shot(page, name) {
  await page.waitForTimeout(600);
  await check(page, name);
  await page.screenshot({path: path.join(out, name + ".png")});
  console.log("saved", name);
}

async function open(page, label) {
  await page.getByRole("button", {name: label, exact: true}).first().click();
  await page.waitForTimeout(1500);
}

async function closeDialog(page) {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
}

async function task(page, title) {
  await page.locator("#board-view .task-row", {hasText: title}).first().click();
  await page.waitForTimeout(1000);
}

// The selected task's detail panel, whose action buttons carry the labels from tasks.js.
async function taskAction(page, label) {
  await page.locator("#board-view").getByRole("button", {name: label, exact: true}).first().click();
  await page.waitForTimeout(1500);
}

async function selectProject(page, name) {
  // Click the name cell: the row's centre now falls on the status picker.
  await page.locator("#projects-view .mac-row", {hasText: name}).first().locator(".mac-name").click();
  await page.waitForTimeout(500);
}

(async () => {
  fs.mkdirSync(out, {recursive: true});
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  const context = await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1,
    colorScheme: "light", permissions: ["clipboard-read", "clipboard-write"]});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url);
  await page.waitForTimeout(2000);
  if (process.argv.includes("--calendar-only")) {
    await open(page, "日历");
    await shot(page, "calendar");
    await browser.close();
    if (errors.length) throw new Error("page errors: " + errors.join("; "));
    return;
  }
  // 启动后的「今天」
  await shot(page, "today");

  // 项目管理：来源目录、活动/休眠/存档，选中项目后的审核设置、清理、发布
  await open(page, "项目管理");
  // A click outside the panel closes it, so select first.
  await selectProject(page, "示例项目 A");
  await page.locator("#projects-sources").click();
  await page.waitForTimeout(800);
  await shot(page, "projects");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await page.locator("#projects-view").getByRole("radio", {name: "甘特图", exact: true}).click();
  await page.waitForTimeout(800);
  await shot(page, "gantt");
  await page.locator("#projects-view").getByRole("radio", {name: "列表", exact: true}).click();
  await page.waitForTimeout(500);
  await selectProject(page, "示例项目 A");

  await page.getByRole("button", {name: "清理已合并分支…", exact: true}).first().click();
  await page.waitForTimeout(1200);
  await shot(page, "cleanup");
  await closeDialog(page);

  await open(page, "项目看板");
  await shot(page, "board");

  // 新建任务
  await page.locator("#tasks-new").click();
  await page.waitForTimeout(800);
  await shot(page, "new-task");
  await closeDialog(page);

  // 规划后待确认：核对后批准
  await task(page, "生成相册目录页");
  await shot(page, "approve");
  await page.keyboard.press("Escape");

  // 待执行任务：复制执行提示词
  await task(page, "分类图标和颜色");
  await taskAction(page, "复制执行提示词");
  await shot(page, "execute");
  await closeDialog(page);

  // 待审核：开始审核只改状态（交付已在集成分支），然后审核通过或退回
  await task(page, "支持导出 CSV");
  await shot(page, "task-detail");
  await taskAction(page, "开始审核");
  await page.waitForTimeout(1500);
  if (!await page.locator("#board-view").getByRole("button", {name: "审核通过", exact: true}).count())
    await task(page, "支持导出 CSV");
  await shot(page, "review");
  await page.keyboard.press("Escape");

  await open(page, "工作量");
  await shot(page, "workload");
  await open(page, "日历");
  await shot(page, "calendar");

  // Outlook 同步
  await page.locator("#outlook-menu").click();
  await page.getByRole("menuitem", {name: "打开 Outlook 面板…"}).click();
  await page.waitForTimeout(1200);
  await shot(page, "outlook");
  await browser.close();
  if (errors.length) throw new Error("page errors: " + errors.join("; "));
})().catch(error => {
  console.error(error);
  process.exit(1);
});
