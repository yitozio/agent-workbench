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
fs.mkdirSync(path.join(projects, "Middle"), {recursive: true});
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({agent_cli: config, project_sources: [{path: projects, label: "fixture"}]}));
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=19682, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=19683",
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
  await poll(async()=> (await fetch('http://127.0.0.1:19682/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:19683/json/list')).json()).find(x=>x.type==='page'));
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
  await send('Page.navigate',{url:'http://127.0.0.1:19682/'});
  await poll(()=>evaluate("!!document.querySelector('[data-view=agent-config]')"));
  const assert = require('node:assert/strict');
  const base = 'http://127.0.0.1:19682/api';
  const request = async (route, body) => {
    const response = await fetch(base + route, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const available = (await request('/projects')).projects;
  const source = available.find(p=>p.name==='Fixture').id;
  const target = available.find(p=>p.name==='Other').id;
  const middle = available.find(p=>p.name==='Middle').id;
  await request('/projects', {ids:[source,middle,target],status:'active'});
  const create = (project,title) => request('/projects/'+project+'/tasks', {title,status:'draft'});
  const anchor = await create(target,'Review anchor');
  fs.writeFileSync(anchor.file,fs.readFileSync(anchor.file,'utf8').replace('status: draft','status: review'));
  const collision = await create(source,'Source stays');
  const moving = await create(source,'Move this task');
  const appendTask = await create(source,'Append this task');
  const middleTask = await create(middle,'Middle stays');
  await request('/tasks/action',{project_id:source,task_id:moving.id,action:'approve'});
  const imageDir=path.join(projects,'Fixture','.workbench','tasks','assets',moving.id);
  fs.mkdirSync(imageDir,{recursive:true});
  fs.writeFileSync(path.join(imageDir,'image.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB3szAAAAAElFTkSuQmCC','base64'));
  fs.appendFileSync(moving.file,'\n![image](assets/'+moving.id+'/image.png)\n');
  const delivery = '交付：仓库 '+path.join(projects,'Fixture')+'，分支 agent/'+moving.id+'，提交 9138106，基于 dev@f6065ed';
  fs.writeFileSync(moving.file,fs.readFileSync(moving.file,'utf8').replace('## 执行记录','## 执行记录\n\n'+delivery));
  await poll(()=>evaluate("!!state"));
  await evaluate("switchView('board')");
  await poll(()=>evaluate("wb.board?.some(c=>c.tasks?.length===3)"));
  await evaluate("wb.boardProjectFilter=['active'];boardGroupsPreference.grouping='none';renderBoard()");
  const row=(project,id)=>"[...document.querySelectorAll('#board-view .board-rows > .task-row')].find(r=>r.boardItem.item.project_id==="+JSON.stringify(project)+" && r.boardItem.item.id==="+JSON.stringify(id)+")";
  const start=row(source,moving.id), end=row(target,anchor.id);
  await new Promise(resolve=>setTimeout(resolve,500));
  const shot=async name=>{if(!process.env.TRANSFER_SCREENSHOTS)return;const s=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(process.env.TRANSFER_SCREENSHOTS,name+'.png'),Buffer.from(s.data,'base64'))};
  const point = (selector, fraction=0.5) => evaluate("(()=>{const r=("+selector+").getBoundingClientRect();return {x:r.left+Math.min(150,r.width/2),y:r.top+r.height*"+fraction+"}})()");
  const mouse = (type, p, pressed=false, modifiers=0) => send('Input.dispatchMouseEvent',{type,...p,modifiers,button:pressed||type==='mouseReleased'?'left':'none',buttons:pressed?1:0,clickCount:type==='mouseMoved'?0:1});
  const from = await point(start+".querySelector('.task-row-title')");
  const across = await point(row(middle,middleTask.id));
  const to = await point(end,0.8);
  const header = await point(end+".closest('.project-card').querySelector('.project-head')");
  const drag = async (type,p) => {
    await mouse(type === 'drop' ? 'mouseReleased' : 'mouseMoved', p, type !== 'drop');
  };
  const picked = () => evaluate("[...tk.picked].sort()");
  const assertGesture = async (initial, count=1) => {
    assert.deepEqual(await picked(),initial);
    assert.equal(await evaluate("!!document.querySelector('.task-marquee')"),false);
    assert.equal(await evaluate("document.querySelector('.dep-drag-badge')?.textContent"),"移动 "+count+" 项");
    assert.ok(await evaluate("document.querySelectorAll('.task-transfer-before,.task-transfer-after,.drop-before,.drop-after').length<=1"));
  };
  const begin = async (origin=from) => {
    const initial = await picked();
    await mouse('mouseMoved',origin);
    await mouse('mousePressed',origin,true);
    for (const dx of [2,4,6,8,12]) {
      await mouse('mouseMoved',{x:origin.x+dx,y:origin.y},true);
      assert.deepEqual(await picked(),initial);
      assert.equal(await evaluate("!!document.querySelector('.task-marquee')"),false);
    }
    for (let i=1;i<=12;i++) {
      await drag('dragOver',{x:origin.x+(across.x-origin.x)*i/12,y:origin.y+(across.y-origin.y)*i/12});
      await assertGesture(initial);
    }
    await poll(()=>evaluate("!!taskDrag"));
    assert.equal(await evaluate("document.querySelector('.dep-drag-badge').textContent"),"移动 1 项");
  };
  await send('Network.enable');
  const requests=[];
  ws.addEventListener('message',e=>{const event=JSON.parse(e.data);if(event.method==='Network.requestWillBeSent' && /task-transfer|task-packs/.test(event.params.request.url)) requests.push(event.params.request);});
  await begin();
  await drag('dragOver',to);
  await poll(()=>evaluate(end+".classList.contains('task-transfer-after')"));
  await drag('dragOver',header);
  await poll(()=>evaluate("document.querySelectorAll('.task-transfer-before,.task-transfer-after').length===0"));
  await shot('pointer-hover-append');
  await drag('dragOver',to);
  await poll(()=>evaluate(end+".classList.contains('task-transfer-after')"));
  await assertGesture([]);
  await shot('no-marquee-cross-row');
  await shot('pointer-target');
  await drag('drop',to);

  await poll(()=>evaluate("!!"+row(target,moving.id)));
  assert.equal(requests.length,1);
  console.log('Transfer payload:',requests[0].postData);
  assert.equal(JSON.parse(requests[0].postData).target,anchor.id);
  assert.deepEqual(JSON.parse(requests[0].postData).ids,[moving.id]);
  const rejectFrom=await point(row(source,collision.id)+".querySelector('.task-row-title')");
  const rejectTo=await point(row(target,anchor.id),0.2);
  await begin(rejectFrom);
  await drag('dragOver',rejectTo);
  await drag('drop',rejectTo);

  await poll(()=>evaluate("document.body.textContent.includes('新编号')"));
  await shot('transfer-renumbered');
  assert.equal(requests.length,2);
  assert.equal(await evaluate("!!"+row(source,collision.id)),false);
  const renamed = (await request('/tasks?project='+target)).tasks.find(t=>t.title==='Source stays').id;
  const appendFrom = await point(row(source,appendTask.id)+".querySelector('.task-row-status')");
  const appendTo = await point(row(target,anchor.id)+".closest('.project-card').querySelector('.project-head')");
  await begin(appendFrom);
  await drag('dragOver',appendTo);
  await poll(()=>evaluate("document.querySelectorAll('.task-transfer-target').length===1 && !document.querySelector('.task-transfer-before,.task-transfer-after')"));
  await drag('drop',appendTo);

  await poll(()=>evaluate("!!"+row(target,appendTask.id)));
  assert.equal(requests.length,3);
  assert.equal(JSON.parse(requests[2].postData).target,null);
  await send('Page.reload');
  await poll(()=>evaluate("typeof switchView==='function' && !!state"));
  await poll(()=>evaluate("!!state"));
  await evaluate("switchView('board')");
  await poll(()=>evaluate("!!"+row(target,moving.id)));
  assert.equal(await evaluate("!!"+start),false);
  assert.ok(await evaluate(row(target,moving.id)+".boardItem.item.status==='approved'"));
  const order = await evaluate("[...document.querySelectorAll('#board-view .task-row')].filter(r=>r.boardItem.item.project_id==="+JSON.stringify(target)+").map(r=>r.boardItem.item.id)");
  assert.deepEqual(order,[renamed,anchor.id,moving.id,appendTask.id]);
  await shot('pointer-after-refresh');
  // Add enough rows to require actual wheel scrolling while holding the pointer.
  for(let i=0;i<28;i++) await create(middle,'Scroll filler '+i);
  await evaluate("loadWorkbench({background:true})");
  await poll(()=>evaluate("document.querySelectorAll('#board-view .task-row').length>30"));
  const sourceRow=row(middle,(await request('/tasks?project='+middle)).tasks.find(t=>t.title==='Scroll filler 8').id);
  await evaluate(sourceRow+".scrollIntoView({block:'center'})");
  await evaluate(row(middle,middleTask.id)+".querySelector('.task-row-title').click()");
  await poll(()=>evaluate("!!document.querySelector('#board-view .board-editor-row')"));
  await evaluate(sourceRow+".scrollIntoView({block:'center'})");
  const scrollStart=await point(sourceRow+".querySelector('.task-row-title')");
  await mouse('mouseMoved',scrollStart);
  await mouse('mousePressed',scrollStart,true);
  await mouse('mouseMoved',{x:scrollStart.x+12,y:scrollStart.y},true);
  await poll(()=>evaluate("!!taskDrag"));
  assert.equal(await evaluate("[...document.querySelectorAll('#board-view .board-editor-row')].every(n=>getComputedStyle(n).display==='none')"),true);
  await shot('pointer-details-collapsed');
  const wheelPoint={x:scrollStart.x+12,y:550};
  await mouse('mouseMoved',wheelPoint,true);
  const before=await evaluate(sourceRow+".getBoundingClientRect().top");
  await send('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:0,deltaY:600,buttons:1});
  await poll(async()=>Math.abs(await evaluate(sourceRow+".getBoundingClientRect().top")-before)>100);
  await shot('pointer-scroll-down');
  const down=await evaluate(sourceRow+".getBoundingClientRect().top");
  await send('Input.dispatchMouseEvent',{type:'mouseWheel',...wheelPoint,deltaX:0,deltaY:-500,buttons:1});
  await poll(async()=>await evaluate(sourceRow+".getBoundingClientRect().top")>down+100);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await mouse('mouseReleased',wheelPoint);
  assert.equal(await evaluate("!!taskDrag"),false);
  assert.equal(await evaluate("!!document.querySelector('.task-transfer-target,.task-transfer-before,.task-transfer-after,.dep-drag-badge')"),false);
  assert.equal(requests.length,3);
  await shot('pointer-scroll-cancel');
  assert.equal(await evaluate("!!document.querySelector('#board-view .board-editor-row')"),true);
  // Select two adjacent independent rows using normal Ctrl/Shift clicks.
  const fillers = (await request('/tasks?project='+middle)).tasks.filter(t=>t.title.startsWith('Scroll filler'));
  const first = row(middle,fillers[8].id), second = row(middle,fillers[9].id);
  await evaluate("clearPicked();"+first+".scrollIntoView({block:'center'})");
  const click = async (p, modifiers=0) => {
    await mouse('mousePressed',p,true,modifiers);
    await mouse('mouseReleased',p,false,modifiers);
  };
  await click(await point(first+".querySelector('.task-row-title')"),2);
  await click(await point(second+".querySelector('.task-row-title')"),8);
  const selected = await picked();
  assert.equal(selected.length,2);
  const multiStart = await point(first+".querySelector('.task-row-status')");
  await mouse('mousePressed',multiStart,true);
  await mouse('mouseMoved',{x:multiStart.x+10,y:multiStart.y},true);
  for (let dy=20;dy<=150;dy+=15) {
    await mouse('mouseMoved',{x:multiStart.x+100,y:multiStart.y+dy},true);
    await assertGesture(selected,2);
  }
  await evaluate("window.dispatchEvent(new Event('blur'))");
  await mouse('mouseReleased',{x:multiStart.x+100,y:multiStart.y+150});
  assert.deepEqual(await picked(),selected);
  assert.equal(await evaluate("!!taskDrag || !!document.querySelector('.task-marquee,.dep-drag-badge,.task-transfer-target,.drop-before,.drop-after')"),false);
  assert.equal(requests.length,3);

  // A gesture that begins in a row's empty space still owns marquee selection.
  await evaluate("clearPicked();"+first+".scrollIntoView({block:'center'})");
  const blank = await evaluate("(()=>{const r="+first+".getBoundingClientRect();for(let x=r.right-5;x>r.left;x-=4){const y=r.top+r.height/2;const hit=document.elementFromPoint(x,y);if(hit?.closest('.task-row')==="+first+" && !hit.closest('button,input,select,a,textarea,.task-number,[draggable=true]'))return {x,y}}})()");
  assert.ok(blank);
  const selectionEnd = await point(second+".querySelector('.task-row-title')");
  await mouse('mousePressed',blank,true);
  await mouse('mouseMoved',selectionEnd,true);
  await poll(()=>evaluate("!!document.querySelector('.task-marquee')"));
  assert.equal(await evaluate("!!taskDrag || !!document.querySelector('.dep-drag-badge')"),false);
  assert.ok((await picked()).length>=2);
  await shot('normal-marquee');
  await mouse('mouseReleased',selectionEnd);
  assert.equal(await evaluate("!!document.querySelector('.task-marquee')"),false);
  assert.equal(requests.length,3);
  const wheelToTarget = async (selector, fraction, count, initial) => {
    const wheel = {x:multiStart.x+100,y:550};
    await mouse('mouseMoved',wheel,true);
    for (let attempt=0;attempt<20;attempt++) {
      const destination = await point(selector,fraction);
      if (destination.y>250 && destination.y<850) {
        await mouse('mouseMoved',{x:destination.x-2,y:destination.y},true);
        await mouse('mouseMoved',destination,true);
        await assertGesture(initial,count);
        return destination;
      }
      await send('Input.dispatchMouseEvent',{type:'mouseWheel',...wheel,deltaX:0,deltaY:Math.max(-450,Math.min(450,destination.y-550)),buttons:1});
      await new Promise(resolve=>setTimeout(resolve,400));
      await assertGesture(initial,count);
    }
    throw new Error('Wheel did not reach destination');
  };
  await evaluate("clearPicked();"+first+".scrollIntoView({block:'center'})");
  await click(await point(first+".querySelector('.task-row-title')"),2);
  await click(await point(second+".querySelector('.task-row-title')"),8);
  const movingSelection=await picked();
  assert.deepEqual(movingSelection,selected);
  const dragStart=await point(first+".querySelector('.task-row-title')");
  await mouse('mousePressed',dragStart,true);
  await mouse('mouseMoved',{x:dragStart.x+12,y:dragStart.y},true);
  const scrolledRow=await wheelToTarget(end,0.8,2,movingSelection);
  await shot('scroll-multi-target');
  await poll(()=>evaluate(end+".classList.contains('task-transfer-after')"));
  await mouse('mouseReleased',scrolledRow);
  await poll(()=>evaluate("!"+first+" && !"+second));
  assert.equal(requests.length,4);
  const multiPayload=JSON.parse(requests[3].postData);
  assert.deepEqual([...multiPayload.ids].sort(),[fillers[8].id,fillers[9].id].sort());
  assert.equal(multiPayload.target,anchor.id);
  assert.equal(multiPayload.after,true);
  assert.equal(multiPayload.target_id,target);

  const remaining=row(middle,fillers[12].id);
  await evaluate("clearPicked();"+remaining+".scrollIntoView({block:'center'})");
  const singleStart=await point(remaining+".querySelector('.task-row-status')");
  await mouse('mousePressed',singleStart,true);
  await mouse('mouseMoved',{x:singleStart.x+12,y:singleStart.y},true);
  const scrolledHeader=await wheelToTarget(end+".closest('.project-card').querySelector('.project-head')",0.5,1,[]);
  await mouse('mouseReleased',scrolledHeader);
  await poll(()=>evaluate("!"+remaining));
  assert.equal(requests.length,5);
  const singlePayload=JSON.parse(requests[4].postData);
  assert.deepEqual(singlePayload.ids,[fillers[12].id]);
  assert.equal(singlePayload.target,null);
  assert.equal(singlePayload.target_id,target);
  await send('Page.reload');
  await poll(()=>evaluate("typeof switchView==='function' && !!state"));
  await evaluate("switchView('board')");
  await poll(()=>evaluate("!!"+end));
  const finalTasks=(await request('/tasks?project='+target)).tasks;
  for (const filler of [fillers[8],fillers[9],fillers[12]]) assert.equal(finalTasks.filter(t=>t.title===filler.title).length,1);
  await shot('scroll-transfer-refresh');
  console.log('Transfer drag target and reload passed');
  ws.close();
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
