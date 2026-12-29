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
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({agent_cli: config, project_sources: [{path: projects, label: "fixture"}]}));
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18958, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18959",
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
  await poll(async()=> (await fetch('http://127.0.0.1:18958/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:18959/json/list')).json()).find(x=>x.type==='page'));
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
  await send('Page.navigate',{url:'http://127.0.0.1:18958/'});
  await poll(()=>evaluate("!!document.querySelector('[data-view=agent-config]')"));
  const assert = require('node:assert/strict');
  const base = 'http://127.0.0.1:18958/api';
  const request = async (route, body) => {
    const response = await fetch(base + route, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const project = (await request('/projects')).projects[0].id;
  await request('/projects', {ids:[project],status:'active'});
  const create = (title, status) => request(`/projects/${project}/tasks`, {title, status});
  for(let i=0;i<25;i++) await create("Before "+i,"todo");
  const target=await request("/projects/"+project+"/tasks",{title:"Long detail",status:"todo",notes:Array.from({length:100},(_,i)=>"Paragraph "+i+" "+("long content ".repeat(15))).join("\n\n")});
  for(let i=0;i<35;i++) await create("After "+i,"todo");
  await evaluate("switchView('board')");
  await poll(()=>evaluate("wb.board?.some(c=>c.tasks?.length>=61)"));
  await evaluate("wb.boardProjectFilter=['active'];boardGroupsPreference.grouping='none';renderBoard()");
  const row = "Array.from(document.querySelectorAll('.task-row')).find(n=>n.boardItem?.item.id==="+JSON.stringify(target.id)+")";
  const title = row+".querySelector('.task-row-title')";
  const pos = async expr=>evaluate(expr+".getBoundingClientRect().top");
  const shot=async name=>{if(!process.env.PACK_SCREENSHOTS)return;const s=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(process.env.PACK_SCREENSHOTS,name+'.png'),Buffer.from(s.data,'base64'))};
  for(const fraction of [0,.5,.95]) {
    await evaluate(row+".querySelector('.task-row-title').click()");
    await poll(()=>evaluate("!!document.querySelector('.task-sticky-title')"));
    await evaluate("(()=>{const p=document.querySelector('.task-sticky-title');p.scrollIntoView({block:'center'});window.scrollBy(0,document.querySelector('.board-editor-row').offsetHeight*"+fraction+")})()");
    await new Promise(r=>setTimeout(r,100));
    const before=await pos("document.querySelector('.task-sticky-title')");
    await shot("before-"+fraction);
    await evaluate("document.querySelector('.task-close-btn').click()");
    await poll(()=>evaluate("!wb.editing"));
    await new Promise(r=>setTimeout(r,150));
    const after=await pos(title);
    await shot("after-"+fraction);
    console.log({fraction,before,after,delta:Math.abs(after-before)});
    assert.ok(Math.abs(after-before)<=4);
  }
  await evaluate(row+".querySelector('.task-row-title').click()");
  await poll(()=>evaluate("!!document.querySelector('.task-sticky-title')"));
  await evaluate("Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{}},configurable:true});localStorage.setItem('wb-last-dispatch-planning','copy')");
  await evaluate("document.querySelector('.task-sticky-actions .primary').click()");
  await poll(()=>evaluate("!wb.editing"));
  await new Promise(r=>setTimeout(r,800));
  assert.equal(await evaluate("!!document.querySelector('.task-sticky-title')"),false);
  console.log("GUI copy and refresh collapse passed");
  await evaluate(row+".querySelector('.task-row-title').click()");
  await evaluate("Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw Error('denied')}},configurable:true})");
  await evaluate("document.querySelector('.task-sticky-actions .primary').click()");
  await poll(()=>evaluate("!!document.querySelector('dialog[open]')"));
  assert.ok(await evaluate("!!wb.editing"));
  await evaluate("document.querySelector('dialog').close()");
  await evaluate("window.originalApi=api; api=async (route,...args)=>route==='/agent-dispatch'?Promise.reject(Error('launch failed')):originalApi(route,...args)");
  await evaluate("dispatchCLIProjects([{body:{project_id:"+JSON.stringify(project)+",stage:'planning',tasks:["+JSON.stringify(target.id)+"]},name:'fixture'}],0)");
  assert.ok(await evaluate("!!wb.editing"));
  await evaluate("api=async (route,...args)=>route==='/agent-dispatch'?{}:originalApi(route,...args)");
  await evaluate("dispatchCLIProjects([{body:{project_id:"+JSON.stringify(project)+",stage:'planning',tasks:["+JSON.stringify(target.id)+"]},name:'fixture'}],0)");
  assert.equal(await evaluate("!!wb.editing"),false);
  console.log("copy failure, CLI failure and simulated CLI success passed");
  await evaluate("api=originalApi");
  const initial = "原始需求 Original paragraph\n第二行 Second line\n\n" + "Long requirement ".repeat(300);
  const returned = await request("/projects/"+project+"/tasks", {title:"Returned detail",status:"draft",notes:initial+"\n\n### 规划回应\n\n初次方案"});
  const imagePath="assets/"+returned.id+"/fixture.png";
  const imageFile=path.join(projects,"Fixture",".workbench","tasks",imagePath);
  fs.mkdirSync(path.dirname(imageFile),{recursive:true});
  fs.writeFileSync(imageFile,Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1sAAAAASUVORK5CYII=","base64"));
  const fixtureCard=path.join(projects,"Fixture",".workbench","tasks",returned.id+".md");
  fs.writeFileSync(fixtureCard,fs.readFileSync(fixtureCard,"utf8").replace(initial,initial+"\n\n![fixture]("+imagePath+")"));
  await request("/tasks/action",{project_id:project,task_id:returned.id,action:"reject",feedback:"退回意见 Review feedback"});
  await evaluate("loadWorkbench()");
  const returnedRow = "Array.from(document.querySelectorAll('.task-row')).find(n=>n.boardItem?.item.id==="+JSON.stringify(returned.id)+")";
  await poll(()=>evaluate("!!("+returnedRow+")"));
  await evaluate(returnedRow+".querySelector('.task-row-title').click()");
  await poll(()=>evaluate("document.querySelectorAll('.task-round').length===2"));
  const details = await evaluate(`(()=>{const rounds=[...document.querySelectorAll('.task-round')];return {
    first:rounds[0].textContent, second:rounds[1].textContent,
    outside:!!document.querySelector('.task-main-content > .task-user-bubble-wrap'),
    nav:[...document.querySelectorAll('.task-toc-item')].map(n=>n.textContent)
  }})()`);
  assert.match(details.first,/退回意见 Review feedback/);
  assert.doesNotMatch(details.first,/原始需求/);
  assert.match(details.second,/原始需求/);
  assert.equal(details.outside,false);
  assert.ok(details.nav.includes("需求说明") && details.nav.includes("审核意见"));
  // Resize the same open panel and check measured header and round anchors.
  for (const width of [1500, 900, 650]) {
    await send('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    await new Promise(r=>setTimeout(r,150));
    for (const fraction of [0, .5, 1, 0]) {
      const result = await evaluate(`(()=> {
        const panel=document.querySelector('.task-panel-v2');
        const buttons=[...panel.querySelectorAll(".task-toc-item, .task-mobile-toc-btn")].filter(b=>b.getClientRects().length);
        const btn=buttons[Math.round((buttons.length-1)*${fraction})];
        btn.click();
        return {id:btn.dataset.navTarget};
      })()`);
      await new Promise(r=>setTimeout(r,150));
      const bounds=await evaluate(`(()=>{
        const panel=document.querySelector('.task-panel-v2');
        const head=panel.querySelector('.task-sticky-head').getBoundingClientRect();
        const mast=document.querySelector('.masthead').getBoundingClientRect();
        const heading=document.querySelector('.page-heading');
        const toolbar=getComputedStyle(heading).position==='sticky'?heading.getBoundingClientRect().bottom:mast.bottom;
        const nav=panel.querySelector('.task-mobile-toc')?.getBoundingClientRect();
        const target=document.getElementById(${JSON.stringify(result.id)}).getBoundingClientRect();
        const close=panel.querySelector('.task-close-btn').getBoundingClientRect();
        return {toolbar,head:head.top,headBottom:head.bottom,target:target.top,
          navHeight:nav?.height||0, active:!!panel.querySelector('[data-nav-target="'+${JSON.stringify(result.id)}+'"].active'),
          clickable:!!document.elementFromPoint(close.x+close.width/2,close.y+close.height/2)?.closest('.task-close-btn')};
      })()`);
      console.log({width,fraction,...bounds});
      assert.ok(bounds.head >= bounds.toolbar-1);
      assert.ok(bounds.target >= bounds.headBottom+bounds.navHeight-1);
      assert.ok(bounds.active);
      assert.ok(bounds.clickable);
      await shot('sticky-'+width+'-'+fraction);
    }
  }
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1100,deviceScaleFactor:1,mobile:false});
  await new Promise(r=>setTimeout(r,150));
  await evaluate("document.querySelector('.task-sticky-title').scrollIntoView({block:'center'})");
  await shot("rounds-top");
  await evaluate("document.querySelector('.task-toc-item[data-nav-target$=r1-user]').click()");
  await new Promise(r=>setTimeout(r,350));
  await shot("rounds-first-nav");
  assert.equal(await evaluate("document.querySelectorAll('.task-round .md-image img').length"),1);
  await evaluate("document.querySelector('.task-round .md-image').click()");
  await poll(()=>evaluate("!!document.querySelector('dialog.task-image-preview[open]')"));
  await evaluate("document.querySelector('dialog.task-image-preview').close()");
  const style = selector=>evaluate(`(()=>{const c=getComputedStyle(document.querySelector(${JSON.stringify(selector)}));return ['fontFamily','fontSize','fontWeight','lineHeight','color'].map(k=>c[k])})()`);
  const feedbackStyle=await style(".task-feedback-content .md p");
  const viewStyle=await style(".task-round:nth-child(2) .task-user-bubble .md p");
  assert.deepEqual(viewStyle,feedbackStyle);
  await evaluate("document.querySelector('.task-feedback-controls button').click()");
  await poll(()=>evaluate("!!document.querySelector('.task-inline-feedback-editor textarea')"));
  const editStyle=await style(".task-inline-feedback-editor textarea");
  assert.deepEqual(editStyle.slice(0,4),feedbackStyle.slice(0,4));
  assert.ok(await evaluate("document.querySelector('.task-inline-feedback-editor').firstElementChild.matches('.editor-actions')"));
  const inlineGeometry = () => evaluate(`(()=> {
    const field = document.querySelector('.task-inline-feedback-editor');
    const input = field.querySelector('textarea').getBoundingClientRect();
    const bar = field.querySelector('.editor-actions').getBoundingClientRect();
    return Math.abs(input.top-bar.top)<2 && input.right<=bar.left;
  })()`);
  assert.ok(await inlineGeometry());
  await shot("rounds-edit");
  await evaluate("document.querySelector('.task-inline-feedback-editor [data-cancel]').click()");
  await poll(()=>evaluate("!document.querySelector('.task-inline-feedback-editor textarea')"));
  await evaluate("document.querySelector('.task-round-add-feedback button').click()");
  await poll(()=>evaluate("!!document.querySelector('.task-round-feedback-slot .task-user-bubble textarea')"));
  assert.ok(await inlineGeometry());
  await shot("rounds-add-feedback");
  await evaluate("document.querySelector('.task-inline-feedback-editor [data-cancel]').click()");
  await poll(()=>evaluate("!document.querySelector('.task-inline-feedback-editor textarea')"));
  const assertDraftFirst = async () => {
    const state = await evaluate(`(()=>{const draft=document.querySelector('.task-feedback-draft');
      const round=document.querySelector('.task-round');
      const input=draft.querySelector('textarea');
      const rect=input.getBoundingClientRect();
      const head=document.querySelector('.task-sticky-head').getBoundingClientRect();
      return {count:document.querySelectorAll('.task-feedback-draft').length,
        first:round.children[1]?.contains(draft),
        focused:document.activeElement===input, visible:rect.top>=head.bottom-1 && rect.bottom<=innerHeight};})()`);
    assert.deepEqual(state,{count:1,first:true,focused:true,visible:true});
  };
  fs.writeFileSync(fixtureCard,fs.readFileSync(fixtureCard,"utf8").replace(/^status: todo/m,"status: review"));
  await evaluate("loadWorkbench()");
  await evaluate("(()=>{const row="+returnedRow+";return runTaskAction(row.boardItem.item,'reject',taskActionLabels.reject)})()");
  await poll(()=>evaluate("!!document.querySelector('.task-feedback-draft textarea')"));
  assert.equal(await evaluate("document.querySelectorAll('.task-round').length"),2);
  assert.ok(await evaluate("!!document.querySelector('.task-panel-v2 .task-toc-item')"));
  const bubbleStyle=await evaluate("(()=>{const s=getComputedStyle(document.querySelector('.task-feedback-draft'));return [s.backgroundColor,s.borderRadius,s.padding]})()");
  assert.deepEqual(bubbleStyle,await evaluate("(()=>{const s=getComputedStyle(document.querySelector('.task-round .task-user-bubble'));return [s.backgroundColor,s.borderRadius,s.padding]})()"));
  await assertDraftFirst();
  await shot("return-draft-board-top");
  const draftGeometry = () => evaluate(`(()=>{
    const draft=document.querySelector('.task-feedback-draft');
    const field=draft.querySelector('.task-feedback-field');
    const input=field.querySelector('textarea');
    const bar=field.querySelector('.editor-actions');
    const f=field.getBoundingClientRect(), t=input.getBoundingClientRect(), a=bar.getBoundingClientRect();
    return {parallel:Math.abs(t.top-a.top)<2 && t.right<=a.left,
      contained:a.left>=f.left && a.right<=f.right && t.right<=f.right,
      buttons:[...bar.querySelectorAll('button')].every(b=>{
        const r=b.getBoundingClientRect();
        return [r.left+3,r.left+r.width/2,r.right-3].every(x=>
          document.elementFromPoint(x,r.top+r.height/2)?.closest('button')===b);
      }),
      textHit:document.elementFromPoint(t.left+10,t.top+15)===input};
  })()`);
  assert.deepEqual(await draftGeometry(),{parallel:true,contained:true,buttons:true,textHit:true});

  await evaluate("(()=>{const t=document.querySelector('.task-feedback-draft textarea');t.value='New feedback';t.dispatchEvent(new Event('input',{bubbles:true}))})()");
  await evaluate("renderWorkbench()");
  assert.equal(await evaluate("document.querySelector('.task-feedback-draft textarea').value"),"New feedback");
  assert.ok(await evaluate("document.querySelector('.task-round').children[1].querySelector('.task-feedback-draft')!==null"));
  await shot("return-draft-filled");
  await send('Emulation.setDeviceMetricsOverride',{width:650,height:1100,deviceScaleFactor:1,mobile:false});
  await evaluate("document.querySelector('.task-feedback-draft').scrollIntoView({block:'center'})");
  await new Promise(r=>setTimeout(r,200));
  await shot("return-draft-narrow");
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:1100,deviceScaleFactor:1,mobile:false});
  await new Promise(r=>setTimeout(r,200));
  await evaluate("document.querySelector('.task-feedback-draft').scrollIntoView({block:'center'})");
  await new Promise(r=>setTimeout(r,200));
  await shot("return-draft-375");
  assert.deepEqual(await draftGeometry(),{parallel:false,contained:true,buttons:true,textHit:true});

  await evaluate("document.querySelector('.task-feedback-draft [data-cancel]').click()");
  await poll(()=>evaluate("!document.querySelector('.task-feedback-draft')"));
  assert.match(fs.readFileSync(fixtureCard,"utf8"),/^status: review/m);
  assert.doesNotMatch(fs.readFileSync(fixtureCard,"utf8"),/New feedback/);
  await shot("return-draft-canceled");
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1100,deviceScaleFactor:1,mobile:false});
  // Today uses its own scrolling task list, so the page toolbar is outside its scrollport.
  await evaluate("document.querySelector('.task-close-btn').click();switchView('home')");
  const single=await request("/projects/"+project+"/tasks",{title:"Single review",status:"draft",notes:initial});
  const singleCard=path.join(projects,"Fixture",".workbench","tasks",single.id+".md");
  fs.writeFileSync(singleCard,fs.readFileSync(singleCard,"utf8").replace(/^status: draft/m,"status: review"));
  await evaluate("loadWorkbench()");
  const singleRow="Array.from(document.querySelectorAll('#home-view .task-row')).find(n=>n.boardItem?.item.id==="+JSON.stringify(single.id)+")";
  await poll(()=>evaluate("!!("+singleRow+")"));
  await evaluate(singleRow+".querySelector('.task-row-title').click()");
  await evaluate("(()=>{const row="+singleRow+";return runTaskAction(row.boardItem.item,'reject',taskActionLabels.reject)})()");
  await assertDraftFirst();
  await shot("return-draft-home-top");
  await evaluate("document.querySelector('.task-feedback-draft textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  await poll(()=>evaluate("!document.querySelector('.task-feedback-draft')"));
  assert.match(fs.readFileSync(singleCard,"utf8"),/^status: review/m);
  await evaluate("(()=>{const row="+singleRow+";return runTaskAction(row.boardItem.item,'reject',taskActionLabels.reject)})()");
  const png = fs.readFileSync(imageFile).toString('base64');
  await evaluate(`(()=>{const t=document.querySelector('.task-feedback-draft textarea');
    t.value='Final return';t.dispatchEvent(new Event('input',{bubbles:true}));t.setSelectionRange(t.value.length,t.value.length);
    const transfer=new DataTransfer();transfer.items.add(new File([Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0))],'paste.png',{type:'image/png'}));
    t.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));})()`);
  await poll(()=>evaluate("document.querySelector('.task-feedback-draft textarea').value.includes('![')"));
  const draftText=await evaluate("document.querySelector('.task-feedback-draft textarea').value");
  await evaluate("renderWorkbench()");
  assert.equal(await evaluate("document.querySelector('.task-feedback-draft textarea').value"),draftText);
  assert.ok(await evaluate("document.querySelector('.task-round').children[1].querySelector('.task-feedback-draft')!==null"));
  await evaluate("document.querySelector('.task-feedback-draft [data-save]').click()");
  await poll(()=>!fs.readFileSync(singleCard,"utf8").includes('status: review'));
  await poll(()=>evaluate("!document.querySelector('.task-feedback-draft')"));
  const savedCard=fs.readFileSync(singleCard,"utf8");
  assert.match(savedCard,/^status: todo/m);
  assert.ok(savedCard.includes(draftText.trim()));
  await evaluate("document.querySelector('.task-close-btn')?.click()");
  const homeRow= row.replace(".task-row", "#home-view .task-row");
  await poll(()=>evaluate("!!("+homeRow+")"));
  await evaluate(homeRow+".querySelector('.task-row-title').click()");
  await poll(()=>evaluate("!!document.querySelector('#home-view .task-sticky-head')"));
  const checkInner = async (selector, name) => {
    await evaluate(`(()=>{const root=document.querySelector(${JSON.stringify(selector)});
      const panel=root.querySelector('.task-panel-v2');
      root.scrollTop+=panel.getBoundingClientRect().top-root.getBoundingClientRect().top+panel.offsetHeight/2;
    })()`);
    await new Promise(r=>setTimeout(r,150));
    const geometry=await evaluate(`(()=>{const root=document.querySelector(${JSON.stringify(selector)});
      const head=root.querySelector('.task-sticky-head').getBoundingClientRect();
      return {root:root.getBoundingClientRect().top+root.clientTop+parseFloat(getComputedStyle(root).paddingTop),head:head.top,
        offset:getComputedStyle(root.querySelector('.task-panel-v2')).getPropertyValue('--td-sticky-top')};
    })()`);
    console.log(name,geometry);
    assert.equal(geometry.offset,'0px');
    assert.ok(Math.abs(geometry.root-geometry.head)<=1);
    await shot(name);
  };
  await checkInner('.home-task-groups','sticky-home');
  // Exercise the standalone drawer scrollport with the same real task renderer.
  await evaluate(`(()=>{const task=wb.active.flatMap(p=>p.tasks).find(t=>t.id===${JSON.stringify(target.id)});
    const drawer=el('div',{class:'task-drawer',style:'position:fixed;inset:120px 20px auto auto;width:850px;height:700px;z-index:100'});
    drawer.append(taskPanel(task,()=>{}, {withTitle:true}));
    document.body.append(drawer);
  })()`);
  await checkInner('.task-drawer','sticky-drawer');
  await evaluate("document.querySelector('.task-drawer').remove()");
  console.log({feedbackStyle,viewStyle,editStyle});
  await evaluate("openNewTask(" + JSON.stringify(project) + ")");
  await poll(()=>evaluate("!!document.querySelector('#dialog[open] .editor-actions')"));
  for (const width of [1500,650]) {
    await send('Emulation.setDeviceMetricsOverride',{width,height:520,deviceScaleFactor:1,mobile:false});
    await evaluate("(()=>{const t=document.querySelector('#dialog-content textarea');t.style.height='650px';t.value=Array.from({length:35},(_,i)=>'Paragraph '+i).join('\\n\\n')})()");
    if (width===1500) {
      await evaluate("(()=>{const c=document.querySelector('#dialog-content'),b=c.querySelector('.editor-actions');b.classList.remove('editor-actions');c.append(b);b.scrollIntoView({block:'end'})})()");
      await shot("new-task-before-layout");
      await evaluate("(()=>{const c=document.querySelector('#dialog-content'),b=c.querySelector('.form-actions');b.classList.add('editor-actions');c.prepend(b);c.scrollTop=0})()");
    }
    const geometry = () => evaluate(`(()=>{const c=document.querySelector('#dialog-content'),b=c.querySelector('.editor-actions'),r=b.getBoundingClientRect();
      const save=b.lastElementChild.getBoundingClientRect();
      return {first:c.firstElementChild===b,count:c.querySelectorAll('.editor-actions').length,top:r.top,
        right:Math.abs(r.right-save.right),visible:document.elementFromPoint(save.x+save.width/2,save.y+save.height/2)===b.lastElementChild};})()`);
    const before=await geometry(); assert.ok(before.first && before.count===1 && before.right<2 && before.visible);
    await shot("new-task-top-"+width);
    await evaluate("document.querySelector('#dialog-content').scrollTop=500");
    const after=await geometry(); assert.ok(after.visible && Math.abs(after.top-before.top)<25);
    await shot("new-task-scroll-"+width);
  }
  await evaluate("document.querySelector('#dialog .editor-actions button').click()");
  assert.ok(await evaluate("!document.querySelector('#dialog').open"));
  const todo = await request("/projects/"+project+"/todos", {title:"Editor placement fixture",notes:Array.from({length:35},(_,i)=>"Paragraph "+i).join("\n\n")});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:800,deviceScaleFactor:1,mobile:false});
  await evaluate("closeEditor()");
  await evaluate("switchView('board');loadWorkbench()");
  const todoRow = "Array.from(document.querySelectorAll('#board-view .todo-row')).find(n=>n.boardItem?.item.id==="+JSON.stringify(todo.id)+")";
  await poll(()=>evaluate("!!("+todoRow+")"));
  const openTodo = async () => {
    await evaluate(todoRow+".querySelector('.todo-title').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
    await poll(()=>evaluate("!!document.querySelector('#board-view [data-todo-notes]')"));
  };
  await openTodo();
  await evaluate("document.querySelector('#board-view [data-todo-notes]').closest('.board-editor').scrollIntoView({block:'start'})");
  assert.ok(await evaluate("document.querySelector('#board-view [data-todo-notes]').closest('.board-editor').firstElementChild.matches('.editor-actions')"));
  const todoClickable = () => evaluate("(()=>{const b=document.querySelector('#board-view [data-todo-notes]').closest('.board-editor').querySelector('[data-save]');const r=b.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b})()");
  await evaluate("(()=>{const e=document.querySelector('#board-view [data-todo-notes]').closest('.board-editor'),b=e.querySelector('.editor-actions'),t=e.querySelector('textarea');e.style.gridTemplateColumns='minmax(0, 1fr)';b.style.gridColumn='1';t.style.gridRow='2'})()");
  await shot("todo-before-layout");
  await evaluate("(()=>{const e=document.querySelector('#board-view [data-todo-notes]').closest('.board-editor');e.style.removeProperty('grid-template-columns');e.querySelector('.editor-actions').style.removeProperty('grid-column');e.querySelector('textarea').style.removeProperty('grid-row')})()");
  assert.ok(await evaluate("(()=>{const t=document.querySelector('#board-view [data-todo-notes]').getBoundingClientRect(),b=document.querySelector('#board-view [data-todo-notes]').closest('.board-editor').querySelector('.editor-actions').getBoundingClientRect();return t.right<=b.left && t.top<b.bottom && b.top<t.bottom})()"));
  await new Promise(r=>setTimeout(r,150));
  assert.ok(await todoClickable());
  await shot("todo-top");
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:800,deviceScaleFactor:1,mobile:false});
  await evaluate("document.querySelector('#board-view [data-todo-notes]').closest('.board-editor').scrollIntoView({block:'start'})");
  await new Promise(r=>setTimeout(r,150));
  await shot("todo-375");
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:800,deviceScaleFactor:1,mobile:false});
  await evaluate("document.querySelector('#board-view [data-todo-notes]').scrollTop=300;window.scrollBy(0,150)");
  await new Promise(r=>setTimeout(r,150));
  await shot("todo-scroll");
  assert.ok(await todoClickable());
  await evaluate("(()=>{const t=document.querySelector('#board-view [data-todo-notes]');t.value+=' saved';t.dispatchEvent(new Event('input',{bubbles:true}));t.closest('.board-editor').querySelector('[data-save]').click()})()");
  await poll(()=>evaluate("wb.editing?.mode==='view'"));
  await openTodo();
  assert.ok(await evaluate("document.querySelector('#board-view [data-todo-notes]').value.endsWith(' saved')"));
  await evaluate("(()=>{const t=document.querySelector('#board-view [data-todo-notes]');t.value+=' discarded';t.dispatchEvent(new Event('input',{bubbles:true}));t.closest('.board-editor').querySelector('[data-cancel]').click()})()");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await evaluate("document.querySelector('#confirm-accept').click()");
  await poll(()=>evaluate("wb.editing?.mode==='view'"));
  await openTodo();
  assert.ok(await evaluate("document.querySelector('#board-view [data-todo-notes]').value.endsWith(' saved')"));
  ws.close();
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
