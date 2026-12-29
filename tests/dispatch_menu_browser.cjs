const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-dispatch-menu-"));
const output = process.env.DISPATCH_MENU_SCREENSHOTS;
const python = process.env.DISPATCH_MENU_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.DISPATCH_MENU_CHROMIUM ||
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
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18868, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18869",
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
  await poll(async()=> (await fetch('http://127.0.0.1:18868/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:18869/json/list')).json()).find(x=>x.type==='page'));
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
  await send('Page.navigate',{url:'http://127.0.0.1:18868/'});
  await poll(()=>evaluate("!!document.querySelector('[data-view=agent-config]')"));
  const assert = require('node:assert/strict');
  const base = 'http://127.0.0.1:18868/api';
  const request = async (route, body) => {
    const response = await fetch(base + route, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const project = (await request('/projects')).projects[0].id;
  await request('/projects', {ids:[project],status:'active'});
  const create = (title, status) => request(`/projects/${project}/tasks`, {title, status});
  const plan = await create('Plan fixture', 'todo');
  const again = await create('Replan fixture', 'todo');
  await request('/prompts/planner', {tasks: [{project_id: project, task_id: again.id}]});
  const draft = await create('Approve fixture', 'draft');
  const fallback = await create('Fallback fixture', 'todo');
  const cli = await create('CLI fixture', 'todo');
  const todo = await request(`/projects/${project}/todos`, {title: 'Todo fixture'});
  await send('Browser.grantPermissions', {origin: 'http://127.0.0.1:18868', permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']});
  await evaluate("localStorage.setItem('wb-last-dispatch-planning','copy'); localStorage.setItem('wb-last-dispatch-execution','copy'); switchView('board')");
  await send("Page.reload");
  await poll(() => evaluate("typeof switchView === 'function'"));
  await evaluate("switchView('board')");
  await evaluate("loadWorkbench()");
  await evaluate(`(()=>{const original=api; window.dispatchCalls=[]; window.copiedPrompts=[]; window.cliAvailable=false; navigator.clipboard.writeText=async text=>copiedPrompts.push(text); api=(url,method,body)=>{dispatchCalls.push({url,method,body}); if(url==='/settings/agent-cli') return Promise.resolve({...${JSON.stringify(config)},agents:[{id:'codex',name:'Codex',enabled:cliAvailable,probe:{state:cliAvailable?'available':'disabled'}}]}); if(url==='/agent-dispatch/preview') return Promise.resolve({decision:{mode:'directory'},tasks:body.tasks,project:'Fixture',preview_token:'fixture'}); if(url==='/agent-dispatch') return new Promise(resolve=>setTimeout(()=>resolve({}),100)); return original(url,method,body);};})()`);
  await evaluate("wb.boardProjectFilter = ['active', 'dormant']; renderBoard()");
  const open = async title => {
    await poll(() => evaluate(`!![...document.querySelectorAll('#board-view .board-selectable')].find(e=>e.boardItem?.item.title === ${JSON.stringify(title)})`));
    await evaluate(`(()=>{const row=[...document.querySelectorAll('#board-view .board-selectable')].find(e=>e.boardItem?.item.title === ${JSON.stringify(title)});const rect=row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:rect.x+200,clientY:rect.bottom}));})()`);
    assert.ok(await evaluate("!!document.querySelector('.context-menu .primary-item')"), await evaluate("document.querySelector('.context-menu')?.textContent"));
  };
  const click = async () => {
    await evaluate("document.querySelector('.context-menu .primary-item').dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}))");
    await poll(() => evaluate("!busy"));
    await poll(() => evaluate("document.querySelector('#toast')?.textContent.includes('已复制')"));
  };
  const status = async (id, expected) => poll(async () => (await request('/tasks')).tasks.some(t => t.id === id && t.status === expected));
  await open('Replan fixture');
  assert.equal(await evaluate("document.querySelector('.context-menu .primary-item .context-menu-label').textContent"), '再次规划');
  assert.equal(await evaluate("document.querySelector('.context-menu').textContent.includes('再次复制规划提示词')"), false);
  await evaluate("document.querySelector('.context-menu .primary-item').click()");
  await poll(() => evaluate("document.querySelector('.context-submenu')?.textContent.includes('复制提示词（GUI）')"));
  if (output) {
    await new Promise(resolve => setTimeout(resolve, 350));
    const shot = await send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(output,'dispatch-menu.png'),Buffer.from(shot.data,'base64'));
  }
  await evaluate("closeContextMenu()");
  await open('Replan fixture');
  await click();
  await status(again.id, 'planning');
  await open('Plan fixture'); await click(); await status(plan.id, 'planning');
  await open('Approve fixture'); await click(); await status(draft.id, 'queued');
  await open('Todo fixture'); await click();
  await poll(async () => (await request('/tasks')).tasks.some(t => t.title === 'Todo fixture' && t.status === 'planning'));
  await evaluate("localStorage.setItem('wb-last-dispatch-planning','codex')");
  await open('Fallback fixture'); await click(); await status(fallback.id, 'planning');
  assert.deepEqual(await evaluate("dispatchCalls.filter(c=>c.url==='/tasks/action'||c.url.startsWith('/prompts/')).map(c=>[c.url,c.body.action||''])"), [
    ['/prompts/planner',''], ['/prompts/planner',''], ['/tasks/action','approve'], ['/prompts/executor',''], ['/prompts/planner',''], ['/prompts/planner',''],
  ]);
  assert.equal(await evaluate('copiedPrompts.length'), 5);
  await evaluate("cliAvailable=true; localStorage.setItem('wb-last-dispatch-planning','codex'); refreshCachedAgentCLIConfig()");
  await open('CLI fixture');
  await evaluate(`(()=>{const button=document.querySelector('.context-menu .primary-item');const event=new MouseEvent('click',{bubbles:true,detail:1});button.dispatchEvent(event);button.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));})()`);
  await poll(() => evaluate('!busy'));
  assert.equal(await evaluate("dispatchCalls.filter(c=>c.url==='/agent-dispatch').length"), 1);
  ws.close();
  console.log('Dispatch menu browser checks passed.');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
