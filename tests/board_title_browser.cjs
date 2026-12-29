const {chromium} = require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert = require("node:assert/strict");
const {spawn} = require("node:child_process");
const path = require("node:path");
const long = "项目看板长任务标题验收".repeat(12);
const short = "短标题验收";
const continuous = "ContinuousTaskTitle".repeat(7);
const server = spawn(process.env.BOARD_PYTHON, ["-c", [
  "from pathlib import Path", "import sys; sys.path.insert(0, 'tests')",
  "p = Path('tests/demo_fixture.py')",
  "s = p.read_text(encoding='utf-8')",
  "s = s.replace('with demo_directory() as directory:', " + JSON.stringify("TASKS.extend([('示例项目 A','T000001-06','" + long + "','queued',0),('示例项目 A','T000001-07','" + short + "','queued',0),('示例项目 A','T000001-08','" + continuous + "','draft',0)])\nwith demo_directory() as directory:") + ")",
  "s = s.replace(r'dispatched: \\ncompleted:', r'dispatched: {stamp(moment)}\\ncompleted:')",
  "s = s.replace(r'depends: \\ncreated:', r\"depends: {'T000001-05' if identifier in ('T000001-06','T000001-07') else ''}\\ncreated:\")",
  "exec(compile(s,str(p),'exec'),{'__file__':str(p.resolve()),'__name__':'__main__'})",
].join("\n")], {env:{...process.env, WORKBENCH_DEMO_PORT:"18824", PYTHONUTF8:"1"}, windowsHide:true, stdio:"inherit"});
(async () => {
  for (let i=0;i<60;i++) {
    try { if ((await fetch("http://127.0.0.1:18824/")).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve,500));
  }
  const browser = await chromium.launch({channel:"msedge"});
  try {
    const page = await browser.newPage({viewport:{width:1708,height:1000},deviceScaleFactor:1});
    await page.addInitScript(() => { localStorage.setItem("wb-board-grouping", JSON.stringify("status")); });
    await page.goto("http://127.0.0.1:18824/#board");
    const row = title => page.locator("#board-view .task-row").filter({has:page.locator(".task-row-title",{hasText:title})});
    const a = row(long), b = row(short);
    await a.waitFor();
    if (await page.locator("#board-sidebar").evaluate(e=>e.classList.contains("collapsed"))) await page.locator("#board-sidebar-toggle").click();
    const metrics = locator => locator.evaluate(e=>{
      const t=e.querySelector(".task-row-title"), tag=e.querySelector(".board-project-tag"), right=e.querySelector(".task-row-id");
      const r=e.getBoundingClientRect(), tr=t.getBoundingClientRect(), mr=right.getBoundingClientRect(), style=getComputedStyle(t);
      return {height:r.height, overflow:t.scrollWidth>t.clientWidth, nowrap:style.whiteSpace, ellipsis:style.textOverflow,
        tag:!tag || (tag.getBoundingClientRect().top>=r.top && tag.getBoundingClientRect().bottom<=r.bottom && tag.getBoundingClientRect().right<=mr.left),
        right:mr.right<=r.right && tr.right<=mr.left, marker:!!right.querySelector(".task-dispatch-mark"), dependency:!!right.querySelector(".task-dependency-marker"), hasTag:!!tag, tooltip:e.title,
        pageOverflow:document.documentElement.scrollWidth>innerWidth};
    });
    for(const width of [1708,1280]){
      await page.setViewportSize({width,height:1000});
      await a.scrollIntoViewIfNeeded();
      const x=await metrics(a), y=await metrics(b);
      console.log(width,x,y);
      assert.equal(x.height,y.height); assert.ok(x.overflow && !y.overflow);
      assert.ok(x.nowrap==="nowrap" && x.ellipsis==="ellipsis" && x.tag && y.tag && x.right && y.right && x.marker && y.marker && x.dependency && y.dependency && x.hasTag && y.hasTag && !x.pageOverflow);
      assert.ok(x.tooltip.includes(long));
      if(process.env.BOARD_SHOTS) await page.screenshot({path:path.join(process.env.BOARD_SHOTS,"status-"+width+".png")});
    }
    await page.evaluate(()=>{boardGroupsPreference.grouping="none";renderBoard();});
    const c=row(continuous);
    await c.waitFor();
    assert.ok((await metrics(c)).overflow);
    if(process.env.BOARD_SHOTS) await page.screenshot({path:path.join(process.env.BOARD_SHOTS,"project-narrow.png")});
    await page.setViewportSize({width:2300,height:1000});
    assert.ok(!(await metrics(c)).overflow);
    if(process.env.BOARD_SHOTS) await page.screenshot({path:path.join(process.env.BOARD_SHOTS,"project-wide.png")});
    await c.locator(".task-row-title").click();
    await page.locator(".task-sticky-title").waitFor();
    assert.equal(await page.locator(".task-sticky-title").textContent(),continuous);
    await page.locator(".task-close-btn").click();
    await c.waitFor();
    await c.locator(".task-row-title").dblclick();
    const input = page.locator(".task-sticky-head .inline-title-input");
    await input.waitFor();
    assert.equal(await input.inputValue(),continuous);
    await page.keyboard.press("Escape");
    await page.reload();
    await c.waitFor();
    assert.equal(await c.locator(".task-row-title").textContent(),continuous);
    console.log("Board title regression passed");
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>server.kill());
