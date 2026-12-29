const {chromium}=require(process.env.WORKBENCH_PLAYWRIGHT || "playwright");
const assert=require("node:assert/strict");
const path=require("node:path");
const {spawn}=require("node:child_process");
const server=spawn(process.env.BOARD_PYTHON,["tests/demo_fixture.py"],{env:{...process.env,WORKBENCH_DEMO_PORT:"18823"},windowsHide:true,stdio:"inherit"});
(async()=>{
 for(let i=0;i<60;i++){try{if((await fetch("http://127.0.0.1:18823/")).ok)break;}catch{} await new Promise(r=>setTimeout(r,500));}
 const browser=await chromium.launch({channel:"msedge"});
 try {
  for(const width of [1440,850]){
   const page=await browser.newPage({viewport:{width,height:900},deviceScaleFactor:1});
   await page.goto("http://127.0.0.1:18823/#board");
   await page.locator("#board-filters .view-sidebar-name").first().waitFor({state:"attached"});
   if(await page.locator("#board-sidebar").evaluate(e=>e.classList.contains("collapsed"))) await page.locator("#board-sidebar-toggle").click();
   await page.locator("#board-filters .view-sidebar-name").first().waitFor();
   await page.locator("#board-view .task-row-title").first().waitFor();
   const shot=async name=>{if(process.env.BOARD_SHOTS)await page.screenshot({path:path.join(process.env.BOARD_SHOTS,name+"-"+width+".png")});};
   const fonts=()=>page.evaluate(()=>["body","#board-view .task-row-title","#board-view .todo-row .todo-title","#board-filters .view-sidebar-name"].map(selector=>{const e=document.querySelector(selector);const s=getComputedStyle(e);return [selector,s.fontSize,s.fontFamily];}));
   const old=await page.addStyleTag({content:"body{font-size:16px} #board-filters .view-sidebar-name{font-size:13px}"});
   console.log("before",width,await fonts()); await shot("before");
   await old.evaluate(e=>e.remove());
   const actual=await fonts(); console.log("after",width,actual);
   assert.ok(actual.every(x=>x[1]==="14px" && x[2]===actual[0][2]));
   assert.ok(await page.locator("#board-filters .view-sidebar-name").evaluateAll(es=>es.every(e=>getComputedStyle(e).fontSize==="14px" && getComputedStyle(e).fontFamily===getComputedStyle(document.body).fontFamily)));
   for(const group of await page.locator("#board-filters fieldset").all()) { const all=group.locator("input").first(); if(!await all.isChecked()) await group.locator("label").first().locator(".view-sidebar-name").click(); }
   await shot("all");
   for(const group of await page.locator("#board-filters fieldset").all()){
    const all=group.locator("input").first();
    const first=group.locator("label").nth(1);
    const state=()=>all.evaluate(e=>{const s=getComputedStyle(e),p=getComputedStyle(e,"::after");return {checked:e.checked,partial:e.indeterminate,w:s.width,h:s.height,r:s.borderRadius,pw:p.width,ph:p.height,bg:s.backgroundColor};});
    if(!(await state()).checked) await group.locator("label").first().locator(".view-sidebar-name").click();
    assert.equal((await state()).checked,true);
    const initial=await all.boundingBox(); assert.equal(initial.width,8); assert.equal(initial.height,8);
    await first.locator(".view-sidebar-name").click();
    await page.waitForTimeout(300);
    let a=await state(); console.log("partial",a); assert.ok(a.partial && a.r==="0px" && a.pw==="4px" && a.ph==="4px");
    await shot("partial-"+await group.getAttribute("data-filter"));
    await page.reload(); await all.waitFor({state:"attached"}); if(await page.locator("#board-sidebar").evaluate(e=>e.classList.contains("collapsed"))) await page.locator("#board-sidebar-toggle").click(); await all.waitFor(); assert.equal((await state()).partial,true);
    await all.focus(); assert.ok(await all.evaluate(e=>e.matches(":focus-visible") && getComputedStyle(e).outlineStyle!=="none")); await page.keyboard.press("Space");
    if(!(await state()).checked) await group.locator("label").first().locator(".view-sidebar-name").click();
    assert.equal((await state()).checked,true);
    await all.focus(); assert.ok(await all.evaluate(e=>e.matches(":focus-visible") && getComputedStyle(e).outlineStyle!=="none")); await page.keyboard.press("Space");
    assert.equal((await state()).checked,false); assert.equal((await state()).partial,false);
    await page.waitForFunction(()=>document.querySelector("#board-view").textContent.includes("未选择任何"));
    await shot("none-"+await group.getAttribute("data-filter"));
    await group.locator("label").first().locator(".view-sidebar-name").click();
    if(!(await state()).checked) await group.locator("label").first().locator(".view-sidebar-name").click();
    assert.equal((await state()).checked,true);
    await group.locator("label").last().scrollIntoViewIfNeeded();
    const last=await group.locator("label").last().boundingBox(); assert.ok(last.y>=0 && last.y+last.height<=900);
   }
   await page.close();
  }
 } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.kill());
