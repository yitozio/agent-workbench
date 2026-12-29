const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-dispatch-menu-"));
const output = process.env.DISPATCH_MENU_SCREENSHOTS;
const python = process.env.PACK_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.PACK_CHROMIUM ||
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
fs.mkdirSync(path.join(projects, "Other"), {recursive: true});
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({agent_cli: config, project_sources: [{path: projects, label: "fixture"}]}));
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=19662, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=19663",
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
  await poll(async()=> (await fetch('http://127.0.0.1:19662/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:19663/json/list')).json()).find(x=>x.type==='page'));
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
  await send('Page.navigate',{url:'http://127.0.0.1:19662/'});
  await poll(()=>evaluate("!!document.querySelector('[data-view=agent-config]')"));
  const assert = require('node:assert/strict');
  const base = 'http://127.0.0.1:19662/api';
  const request = async (route, body) => {
    const response = await fetch(base + route, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const available = (await request('/projects')).projects;
  const project = available.find(p=>p.name==='Fixture').id;
  const other = available.find(p=>p.name==='Other').id;
  await request('/projects', {ids:[project,other],status:'active'});
  const create = (title, status) => request(`/projects/${project}/tasks`, {title, status});
  const a=await create('Automatic chain root','draft');
  const b=await request("/projects/"+project+"/tasks", {title:'Waiting child',status:'todo',depends:a.id});
  const tail=await request("/projects/"+project+"/tasks", {title:'Chain tail',status:'todo',depends:b.id});
  const duplicate=await request("/projects/"+other+"/tasks", {title:'Other project same ID',status:'draft'});
  assert.equal(duplicate.id,a.id);
  const c=await create('Manual approved','draft');
  const d=await request('/projects/'+project+'/tasks', {title:'Manual planning',status:'todo',depends:c.id});
  const e=await create('Outside task','todo'); await fetch(base+"/projects/"+project+"/task-packs",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({task_packs:[{id:"manual-demo",name:"Manual pack with a long title for testing count visibility",color:"#34a875",tasks:[c.id,d.id]}]})}).then(async r=>assert.ok(r.ok,await r.text()));
  await poll(()=>evaluate("!!state")); await evaluate("localStorage.setItem('wb-last-dispatch-execution','copy'); switchView('board')");
  await send("Page.reload"); await poll(()=>evaluate("typeof switchView === 'function' && !!state")); await evaluate("switchView('board')"); await poll(()=>evaluate("wb.board?.some(c=>c.tasks?.length>=5)"));
  await evaluate(`(()=>{wb.boardProjectFilter=['active'];boardGroupsPreference.grouping='none';renderBoard()})()`);
  const asset=process.env.PACK_SCREENSHOTS;
  const shot=async name=>{if(!asset)return;const s=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(asset,name+'.png'),Buffer.from(s.data,'base64'))};
  const ids=()=>evaluate("[...document.querySelectorAll('.board-rows > .task-row')].map(r=>r.boardItem.item).filter(t=>t.project_id==="+JSON.stringify(project)+").map(t=>t.id)");
  const assertRows=async()=>{
    const order=await ids();
    assert.equal(order.length,6);
    assert.equal(new Set(order).size,6);
    assert.equal(order.indexOf(b.id),order.indexOf(a.id)+1);
    assert.equal(order.indexOf(tail.id),order.indexOf(b.id)+1);
    assert.equal(order.indexOf(d.id),order.indexOf(c.id)+1);
    assert.equal(await evaluate("document.querySelectorAll('.task-pack,.task-pack-head,.task-pack-rows,.task-pack-choice').length"),0);
    assert.equal(await evaluate("new Set([...document.querySelectorAll('.board-rows > .task-row .board-choice')].map(r=>Math.round(r.getBoundingClientRect().x))).size"),1);
  };
  await evaluate(`localStorage.setItem('wb-task-pack-collapsed',JSON.stringify({${JSON.stringify(project+':manual-demo')}:true,${JSON.stringify(project+':auto:'+ [a.id,b.id].sort().join('+'))}:true}));renderBoard()`);
  await assertRows();
  await evaluate("setBoardTaskSort('manual');renderBoard()"); await assertRows();
  await evaluate("setBoardTaskSort('status');renderBoard()"); await assertRows();
  await shot('ordinary-rows');
  const rowExpr=id=>`[...document.querySelectorAll('.board-rows > .task-row')].find(r=>r.boardItem.item.project_id===${JSON.stringify(project)} && r.boardItem.item.id===${JSON.stringify(id)})`;
  const highlighted=()=>evaluate("[...document.querySelectorAll('.is-dep-linked-hover')].map(r=>[r.boardItem.item.project_id,r.boardItem.item.id])");
  const expectHighlight=async members=>assert.deepEqual(new Set((await highlighted()).map(row=>JSON.stringify(row))),new Set(members.map(id=>JSON.stringify([project,id]))));
  const hover=async (id,selector)=>{
    const point=await evaluate("(()=>{const row="+rowExpr(id)+";const rect="+(selector?"row.querySelector("+JSON.stringify(selector)+")":"row")+".getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2}})()");
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  };
  const leave=()=>send('Input.dispatchMouseEvent',{type:'mouseMoved',x:10,y:10});
  const chain=[a.id,b.id,tail.id];
  assert.ok(await evaluate("[...document.querySelectorAll('.task-row')].some(r=>r.boardItem?.item?.project_id==="+JSON.stringify(other)+")"));
  await leave(); await expectHighlight([]); await shot('dependency-hover-before');
  const originalStyle=await evaluate("getComputedStyle("+rowExpr(a.id)+").boxShadow");
  for(const id of chain){await hover(id,'.task-row-title');await expectHighlight(chain);}
  for(const selector of ['.task-row-status','.task-row-id','.task-number','.task-dependency-marker',null]){
    await hover(b.id,selector); await expectHighlight(chain);
  }
  assert.notEqual(await evaluate("getComputedStyle("+rowExpr(a.id)+").boxShadow"),originalStyle);
  await shot('dependency-hover-active');
  await evaluate("(()=>{const h="+rowExpr(a.id)+".querySelector('.task-row-title');h.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:new DataTransfer()}));})()");
  await poll(()=>evaluate("document.querySelectorAll('.is-dep-linked-drag').length===3"));
  await evaluate(rowExpr(a.id)+".querySelector('.task-row-title').dispatchEvent(new DragEvent('dragend',{bubbles:true}))");
  assert.equal(await evaluate("document.querySelectorAll('.is-dep-linked-drag,.is-dep-linked-hover,.dep-drag-badge').length"),0);
  await hover(c.id,'.task-row-title'); await expectHighlight([c.id,d.id]);
  await hover(e.id,'.task-row-title'); await expectHighlight([]);
  await hover(b.id,'.task-dependency-marker'); await expectHighlight(chain);
  await evaluate(rowExpr(b.id)+".querySelector('.task-dependency-marker').click()");
  assert.ok(await evaluate("document.activeElement==="+rowExpr(a.id)));
  await leave(); await expectHighlight([]);
  await hover(b.id,'.task-row-title');
  await evaluate("window.beforeFilter=wb.boardTaskFilter;wb.boardTaskFilter=['todo'];renderBoard()");
  assert.deepEqual(new Set(await ids()),new Set([b.id,tail.id,d.id,e.id]));
  await expectHighlight([]);
  await leave();
  await hover(b.id,'.task-row-title'); await expectHighlight([b.id,tail.id]);
  await leave();
  await evaluate("wb.boardTaskFilter=beforeFilter;renderBoard()"); await assertRows();
  await evaluate("document.querySelector('.project-fold-btn[aria-label$=\"Fixture\"]').click()"); assert.equal((await ids()).length,0);
  await evaluate("document.querySelector('.project-fold-btn[aria-label$=\"Fixture\"]').click()"); await assertRows();
  await evaluate("boardGroupsPreference.grouping='source';renderBoard();document.querySelector('.board-group-title .board-item-group-toggle').click()");
  assert.equal((await ids()).length,0);
  await evaluate("document.querySelector('.board-group-title .board-item-group-toggle').click();boardGroupsPreference.grouping='none';renderBoard()"); await assertRows();
  assert.ok(await evaluate(`${rowExpr(b.id)}.querySelector('.task-dependency-marker')!==null`));
  await evaluate(`${rowExpr(a.id)}.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));${rowExpr(b.id)}.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}))`);
  assert.equal(await evaluate("tk.picked.size"),2); await evaluate("clearPicked()");
  await evaluate(`${rowExpr(a.id)}.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true}));${rowExpr(b.id)}.dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}))`);
  assert.equal(await evaluate("tk.picked.size"),2); await evaluate("clearPicked()");
  const rect=await evaluate(`(()=>{const a=${rowExpr(a.id)}.getBoundingClientRect(),b=${rowExpr(b.id)}.getBoundingClientRect();return {x:a.right-100,y:a.top+3,x2:a.right-70,y2:b.bottom-3}})()`);
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:rect.x,y:rect.y,button:'left',clickCount:1});
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:rect.x2,y:rect.y2,button:'left',buttons:1});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:rect.x2,y:rect.y2,button:'left',clickCount:1});
  assert.equal(await evaluate("tk.picked.size"),2); await evaluate("clearPicked()");
  await evaluate(`${rowExpr(a.id)}.querySelector('.task-row-title').click()`);
  assert.ok(await evaluate("!!document.querySelector('.board-rows > .board-editor-row')"));
  await evaluate(`${rowExpr(a.id)}.querySelector('.task-row-title').click()`);
  await evaluate(`${rowExpr(a.id)}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:300}))`);
  await evaluate("[...document.querySelectorAll('.context-menu button')].find(b=>b.textContent.includes('\u4efb\u52a1\u5305\u64cd\u4f5c')).click()");
  assert.ok(await evaluate("document.querySelector('.context-submenu').textContent.includes('\u5168\u9009\u5305\u5185\u4efb\u52a1')"));
  await shot('member-menu');
  await evaluate("[...document.querySelectorAll('.context-submenu button')].find(b=>b.textContent.includes('\u5168\u9009\u5305\u5185\u4efb\u52a1')).click()");
  assert.equal(await evaluate("tk.picked.size"),3);
  await evaluate("clearPicked();window.packCalls=[];executeBoardItems=async(entries,source,mode)=>packCalls.push({ids:entries.map(e=>e.item.id),mode});localStorage.setItem('wb-last-dispatch-execution','copy')");
  await evaluate(`${rowExpr(a.id)}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:300}))`);
  await evaluate("[...document.querySelectorAll('.context-menu button')].find(b=>b.textContent.includes('\u4efb\u52a1\u5305\u64cd\u4f5c')).click();document.querySelector('.context-submenu .primary-item').dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}))");
  await poll(()=>evaluate("packCalls.length===1"));
  assert.deepEqual(await evaluate("packCalls[0]"),{ids:[a.id],mode:'approveCopy'});
  await evaluate(`clearPicked();${rowExpr(c.id)}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:300}))`);
  await evaluate("[...document.querySelectorAll('.context-menu button')].find(b=>b.textContent.includes('\u4efb\u52a1\u5305\u64cd\u4f5c')).click()");
  assert.ok(await evaluate("document.querySelector('.context-submenu').textContent.includes('\u89e3\u6563\u4efb\u52a1\u5305')"));
  await shot('manual-member-menu');
  await evaluate("closeContextMenu();clearPicked()");
  await evaluate(`(()=>{const r=${rowExpr(c.id)},t=${rowExpr(e.id)},h=r.querySelector('.task-row-title'),dt=new DataTransfer();h.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:dt}));if(taskDrag.picked.length!==2)throw Error('pack drag missing');const rect=t.getBoundingClientRect();t.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt,clientY:rect.bottom-1}));})()`);
  await poll(async()=> (await ids()).indexOf(c.id)>(await ids()).indexOf(e.id));
  await send('Page.reload'); await poll(()=>evaluate("typeof switchView==='function' && !!state")); await evaluate("switchView('board')"); await poll(()=>evaluate("wb.board?.some(c=>c.tasks?.length>=5)"));
  await evaluate("wb.boardProjectFilter=['active'];boardGroupsPreference.grouping='none';renderBoard()");
  await assertRows(); assert.ok((await ids()).indexOf(c.id)>(await ids()).indexOf(e.id));
  assert.deepEqual(await evaluate(`wb.board.find(c=>c.id===${JSON.stringify(project)}).task_packs[0].tasks`),[c.id,d.id]);
  console.log('Ordinary rows, old collapse state, sorting, member menu, selection, drag persistence and detail passed');
  ws.close();
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});