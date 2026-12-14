const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const {mkdtemp, rm, writeFile} = require("node:fs/promises");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");

async function main() {
  const home = await mkdtemp(join(tmpdir(), "workbench-lifecycle-"));
  await writeFile(join(home, "config.json"), JSON.stringify({project_sources: []}));
  const browser = await chromium.launch({channel: process.env.WORKBENCH_BROWSER || "msedge"});
  const context = await browser.newContext();
  const page = await context.newPage();
  let server;
  async function start(port) {
    server = spawn(process.env.WORKBENCH_TEST_PYTHON || "python", ["-u", "-c",
      "from workbench import home; home.previous_homes=lambda: []; from web.launcher import launch; launch(port=" + port + ", open_page=lambda url: print(url, flush=True) or True)"],
      {env: {...process.env, AGENT_WORKBENCH_HOME: home}, stdio: ["ignore", "pipe", "inherit"]});
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("隔离服务启动超时")), 10000);
      server.once("error", reject);
      server.once("exit", code => reject(new Error("隔离服务退出 " + code)));
      server.stdout.once("data", chunk => {
        clearTimeout(timer);
        resolve(String(chunk).trim());
      });
    });
  }
  try {
    const url = await start(0);
    await page.goto(url);
    await page.reload();
    const second = await context.newPage();
    await second.goto(url);
    await page.close();
    const cdp = await context.newCDPSession(second);
    await cdp.send("Page.setWebLifecycleState", {state: "frozen"});
    await new Promise(resolve => setTimeout(resolve, 9000));
    await cdp.send("Page.setWebLifecycleState", {state: "active"});
    const first = await (await second.request.get(url + "api/runtime")).json();
    const exit = new Promise(resolve => server.once("exit", resolve));
    const request = await second.request.post(url + "api/exit?restart_pid=123&restart_command=lifecycle-browser");
    assert.ok(request.ok());
    await exit;
    await start(Number(new URL(url).port));
    const next = await (await second.request.get(url + "api/runtime")).json();
    assert.notEqual(first.instance, next.instance);
    await second.locator("#toast").getByText(/启动脚本请求重启.*lifecycle-browser/).waitFor({timeout: 30000});
    const screenshot = process.env.WORKBENCH_LIFECYCLE_SCREENSHOT;
    if (screenshot) await second.screenshot({path: screenshot});
    const stopped = new Promise(resolve => server.once("exit", resolve));
    await second.request.post(url + "api/exit");
    await stopped;
    console.log("Edge lifecycle refresh, multi-tab, freeze and restart notification OK");
  } finally {
    if (server && server.exitCode === null) {
      const exited = new Promise(resolve => server.once("exit", resolve));
      server.kill();
      await exited;
    }
    await browser.close();
    await rm(home, {recursive: true, force: true});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
