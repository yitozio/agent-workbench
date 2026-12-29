// README screenshots from tests/demo_fixture.py (made-up data only).
// WORKBENCH_PLAYWRIGHT: path of the playwright module; WORKBENCH_BROWSER: browser channel (default msedge).
// Restart the fixture before each run: the walkthrough dispatches demo tasks.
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
  await page.getByRole("radio", {name: "来源目录", exact: true}).click();
  await page.waitForTimeout(800);
  await shot(page, "projects");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await page.getByRole("radio", {name: "甘特图", exact: true}).click();
  await page.waitForTimeout(800);
  await shot(page, "gantt");
  await page.getByRole("radio", {name: "列表", exact: true}).click();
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
  await page.goto(url + "#board");
  await page.reload();

  // 待执行任务：打开派发下拉菜单，展示复制提示词与 CLI 执行入口
  await task(page, "分类图标和颜色");
  await page.waitForTimeout(600);
  const splitArrow = page.locator("#board-view .task-sticky-actions button").filter({hasText: /^▾$/}).first();
  if (await splitArrow.count()) {
    await splitArrow.click();
    await page.waitForTimeout(500);
  }
  await shot(page, "execute");
  await page.goto(url + "#board");
  await page.reload();

  // 待审核：交付已在集成分支，可直接审核通过或退回
  await task(page, "支持导出 CSV");
  await shot(page, "task-detail");
  await page.waitForTimeout(1500);
  if (!await page.locator("#board-view").getByRole("button", {name: "审核通过", exact: true}).count())
    await task(page, "支持导出 CSV");
  await shot(page, "review");
  await page.keyboard.press("Escape");

  await open(page, "工作量");
  await shot(page, "workload");
  await open(page, "日历");
  await shot(page, "calendar");

  await page.getByRole("button", {name: "到期事项", exact: true}).click();
  await shot(page, "expiries");
  await open(page, "配置");
  await shot(page, "agent-config");
  await page.getByRole("button", {name: "运行记录", exact: true}).click();
  await page.waitForTimeout(800);
  await page.locator(".cli-filter-pill", {hasText: /^全部/}).click();
  await page.waitForTimeout(600);
  const demoRunRow = page.locator(".cli-runs-list li", {hasText: "T000001-01"});
  if (await demoRunRow.count()) {
    await demoRunRow.first().click();
    await page.waitForTimeout(600);
  }
  await shot(page, "agent-runs");
  await closeDialog(page);
  await open(page, "项目管理");
  await page.getByRole("radio", {name: "定时任务", exact: true}).click();
  await shot(page, "schedule");
  await open(page, "日历");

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
