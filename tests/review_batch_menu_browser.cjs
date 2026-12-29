const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-dispatch-menu-"));
const output = process.env.REVIEW_MENU_SCREENSHOTS;
const python = process.env.REVIEW_MENU_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.REVIEW_MENU_CHROMIUM ||
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const config = {
  planning: {agent: "codex", model: "gpt-5.4", effort: "high"},
  execution: {agent: "claude", model: "sonnet", effort: "low"},
  planning_alternatives: [
    {agent: "claude", model: "sonnet", effort: "medium"},
    {agent: "antigravity", model: "gemini"},
  ],
  execution_alternatives: [
    {agent: "codex", model: "gpt-5.4", effort: "low"},
    {agent: "antigravity"},
  ],
};
const home = path.join(scratch, "home");
fs.mkdirSync(home);
const projects = path.join(scratch, "projects");
fs.mkdirSync(path.join(projects, "Fixture"), {recursive: true});
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({agent_cli: config, project_sources: [{path: projects, label: "fixture"}]}));
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18878, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18879",
  "--user-data-dir=" + path.join(scratch, "profile"), "about:blank",
], {windowsHide: true, stdio: "ignore"});

async function poll(check) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // The browser and fixture server may still be starting.
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error("Timed out waiting for the browser or fixture");
}

(async()=>{
  await poll(async()=> (await fetch('http://127.0.0.1:18878/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:18879/json/list')).json()).find(x=>x.type==='page'));
  const ws=new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
  let id=0;
  const send=(method,params={})=>new Promise((resolve,reject)=>{
    const current=++id;
    const onmessage=e=>{const data=JSON.parse(e.data);if(data.id!==current)return;ws.removeEventListener('message',onmessage);data.error?reject(data.error):resolve(data.result);};
    ws.addEventListener('message',onmessage);
    ws.send(JSON.stringify({id:current,method,params}));
  });
  const evaluate=async expression=>{const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true}); if(result.exceptionDetails) throw new Error(result.exceptionDetails.exception.description); return result.result.value;};
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1100,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:'http://127.0.0.1:18878/'});
  await poll(()=>evaluate("!!document.querySelector('[data-view=agent-config]')"));
  const assert = require('node:assert/strict');
  const base = 'http://127.0.0.1:18878/api';
  const request = async (route, body) => {
    const response = await fetch(base + route, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const project = (await request('/projects')).projects[0].id;
  await request('/projects', {ids:[project],status:'active'});
  const create = async (title, status) => {
    const task = await request(`/projects/${project}/tasks`, {title, status:"draft"});
    const file = path.join(projects,"Fixture",".workbench","tasks",task.id+".md");
    fs.writeFileSync(file,fs.readFileSync(file,"utf8").replace(/^status: draft$/m,"status: "+status));
    return task;
  };
  const reviews = [];
  for (let i = 0; i < 12; i++) reviews.push(await create("Review " + i, "review"));
  const running = await create("Running fixture", "in-progress");
  const untouched = await create("Untouched fixture", "review");
  await evaluate("switchView('board'); loadWorkbench()");
  await evaluate("wb.boardProjectFilter = ['active', 'dormant']; renderBoard()");
  await evaluate("window.taskActions=[]; const originalApi=api; api=(url,method,body)=>{if(url==='/tasks/action') taskActions.push(body); return originalApi(url,method,body)}");
  const shot = async name => {
    if (!output) return;
    const result = await send("Page.captureScreenshot",{format:"png"});
    fs.writeFileSync(path.join(output,name+".png"),Buffer.from(result.data,"base64"));
  };
  const open = async (tasks, count) => {
    const ids = tasks.map(t=>t.id);
    await evaluate("closeContextMenu();");
    await poll(()=>evaluate(`document.querySelectorAll('#board-view .board-selectable').length > 0`));
    const menu = await evaluate(`(()=>{
      const rows=[...document.querySelectorAll('#board-view .board-selectable')].filter(r=>${JSON.stringify(ids)}.includes(r.boardItem?.item.id));
      if(rows.length!==${ids.length}) throw Error('Missing rows: '+rows.length);
      tk.picked=new Set(rows.map(r=>r.dataset.key)); paintProjectSelection();
      const row=rows[0], rect=row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:rect.x+150,clientY:Math.min(rect.bottom,800)}));
      return [...document.querySelector('.context-menu').children].map(e=>e.tagName==='HR'?'-':e.disabled?'disabled':e.querySelector('.context-menu-label').textContent);
    })()`);
    assert.deepEqual(menu.slice(0,2),[`审核通过（${count}）`,`退回重新规划（${count}）`]);
    assert.equal(menu.filter(x=>x.startsWith('审核通过')).length,1);
    assert.equal(menu.filter(x=>x.startsWith('退回重新规划')).length,1);
    assert.ok(!menu.includes('disabled') && menu[0]!=='-' && menu.at(-1)!=='-' && !menu.some((x,i)=>x==='-'&&menu[i-1]==='-'));
    assert.ok(menu.includes('复制信息') && menu.includes('取消选择'));
  };
  const click = label => evaluate(`[...document.querySelectorAll('.context-menu button')].find(b=>b.textContent.includes(${JSON.stringify(label)})).click()`);
  const check = async (tasks,status) => poll(async()=>{
    const all=(await request('/tasks')).tasks;
    return tasks.every(t=>all.some(a=>a.id===t.id&&a.status===status));
  });
  await open(reviews.slice(0,3),3); await shot("review-menu");
  await click("审核通过"); await check(reviews.slice(0,3),"done"); await shot("accept-result");
  await open(reviews.slice(3,6),3); await click("退回重新规划");
  const before=await evaluate("taskActions.length");
  await evaluate("[...document.querySelectorAll('#dialog button')].find(b=>b.textContent==='取消').click()");
  assert.equal(await evaluate("taskActions.length"),before);
  await open(reviews.slice(3,6),3); await click("退回重新规划");
  await evaluate("document.querySelector('#dialog textarea').value='Batch feedback fixture'; document.querySelector('#dialog [data-save]').click()");
  await check(reviews.slice(3,6),"todo"); await shot("reject-result");
  await open([...reviews.slice(6,8),running],2); await shot("mixed-menu");
  await click("审核通过"); await check(reviews.slice(6,8),"done");
  await poll(()=>evaluate("document.querySelector('#toast')?.textContent.includes('跳过 1')")); await shot("mixed-accept");
  await open([...reviews.slice(8,10),running],2); await click("退回重新规划");
  await evaluate("document.querySelector('#dialog textarea').value='Mixed feedback fixture'; document.querySelector('#dialog [data-save]').click()");
  await check(reviews.slice(8,10),"todo");
  await poll(()=>evaluate("document.querySelector('#toast')?.textContent.includes('跳过 1')")); await shot("mixed-reject");
  await check([running],"in-progress"); await check([untouched],"review");
  const all=(await request('/tasks')).tasks;
  for(const t of reviews.slice(3,6)) assert.ok(JSON.stringify(all.find(a=>a.id===t.id)).includes("Batch feedback fixture"));
  for(const t of reviews.slice(8,10)) assert.ok(JSON.stringify(all.find(a=>a.id===t.id)).includes("Mixed feedback fixture"));
  const blockedMenu = await evaluate(`(()=>{
    const selected=[{kind:"task",item:{id:"wait-a",title:"Waiting A",status:"approved",project_id:"fixture",waiting_on:["missing"]}},{kind:"task",item:{id:"wait-b",title:"Waiting B",status:"approved",project_id:"fixture",waiting_on:["missing"]}}];
    showBoardBatchMenu(new MouseEvent("contextmenu",{clientX:100,clientY:100,cancelable:true}),selected);
    return [...document.querySelector(".context-menu").children].map(e=>e.tagName==="HR"?"-":e.disabled?"disabled":e.querySelector(".context-menu-label").textContent);
  })()`);
  assert.ok(!blockedMenu.some(label=>/执行任务|再次派发执行|审核通过|退回重新规划|disabled/.test(label)));
  assert.ok(blockedMenu.includes("复制信息") && blockedMenu.includes("取消选择"));
  await send("Page.reload");
  await poll(()=>evaluate("typeof switchView === 'function'"));
  await evaluate("switchView('board'); loadWorkbench()");
  await check(reviews.slice(0,3),"done");
  await check(reviews.slice(3,6),"todo");
  ws.close();
  console.log("Review batch menu browser checks passed.");
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});