const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-path-click-"));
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
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18978, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18979",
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
  await poll(async()=> (await fetch('http://127.0.0.1:18978/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:18979/json/list')).json()).find(x=>x.type==='page'));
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
  await send('Page.navigate',{url:'http://127.0.0.1:18978/'});
  await poll(()=>evaluate("!!document.querySelector('[data-view=agent-config]')"));
  const assert = require('node:assert/strict');
  const base = 'http://127.0.0.1:18978/api';
  const request = async (route, body) => {
    const response = await fetch(base + route, body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {});
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const project = (await request('/projects')).projects[0].id;
  await request('/projects', {ids:[project],status:'active'});

  const file = path.join(projects, "Fixture", "中文 空格.txt");
  fs.writeFileSync(file, "fixture");
  const target = await request("/projects/"+project+"/tasks",{title:"File links",status:"draft",notes:"打开 `"+file+"`，以及 https://example.com/"});
  const openConfig = async () => {
    await poll(()=>evaluate("typeof $ === 'function' && typeof switchView === 'function' && typeof taskPathClickMode === 'function'")); await evaluate("switchView('agent-config'); selectConfigTab('interaction')");
    await poll(()=>evaluate("!!document.querySelector('#task-path-click-mode button')"));
  };
  const getMode = async () => evaluate("[...document.querySelectorAll('#task-path-click-mode button')].find(b=>b.getAttribute('aria-pressed')==='true')?.dataset.value");
  const waitSaved = async () => poll(()=>evaluate("configSavedText === '已保存' && !configSaving"));
  const setMode = async mode => evaluate("(()=>{document.querySelector('#task-path-click-mode button[data-value="+JSON.stringify(mode)+"]').click();document.getElementById('config-save').click();})()");
  const screenshot = async name => {
    if (!output) return;
    const shot = await send("Page.captureScreenshot",{format:"png"});
    fs.writeFileSync(path.join(output,name+".png"),Buffer.from(shot.data,"base64"));
  };
  await openConfig();
  assert.equal(await getMode(),"open");
  await screenshot("default");
  const exercise = async mode => {
    await evaluate("(()=>{const host=el('div',{id:'path-fixture'});host.innerHTML=markdownHtml("+JSON.stringify("`"+file+"`")+" ,()=>'',{paths:true});document.body.append(withPathLinks(host,"+JSON.stringify({...target,project_id:project})+"))})()");
    await evaluate("window.copied=[];Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>copied.push(text)},configurable:true});window.calls=[];window.originalApi=api;api=async(route,...args)=>{if(route==='/tasks/open-path'){calls.push('open');const result=await originalApi('/tasks/resolve-path',...args);return {...result,opened:'file'}}if(route==='/tasks/resolve-path')calls.push('resolve');return originalApi(route,...args)}");
    const link = "document.querySelector('#path-fixture .md-path')";
    assert.ok(await evaluate("!!("+link+")"));
    for(const ctrl of [false,true]){
      await evaluate("calls.length=0;"+link+".dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:"+ctrl+"}))");
      const expected = ctrl === (mode==="copy") ? "open" : "resolve";
      await poll(()=>evaluate("calls.length===1"));
      if(expected==="resolve") await poll(()=>evaluate("copied.at(-1)==="+JSON.stringify(file)));
      await new Promise(r=>setTimeout(r,100));
      assert.deepEqual(await evaluate("calls"),[expected]);
    }
    await evaluate("window.notices=[];window.originalToast=toast;toast=(...args)=>notices.push(args);calls.length=0;"+link+".dataset.path='missing.txt';"+link+".click()");
    await poll(()=>evaluate("notices.some(n=>n[1]==='error')"));
    assert.deepEqual(await evaluate("calls"),[mode==="open"?"open":"resolve"]);
    await evaluate(link+".dataset.path="+JSON.stringify(file)+";calls.length=0;notices.length=0;navigator.clipboard.writeText=async()=>{throw Error('denied')};window.originalExec=document.execCommand;document.execCommand=()=>false;"+link+".dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:"+(mode==="open")+"}))");
    await poll(()=>evaluate("notices.some(n=>n[1]==='warning' && n[0].includes("+JSON.stringify(file)+"))"));
    assert.deepEqual(await evaluate("calls"),["resolve"]);
    await evaluate("api=originalApi;toast=originalToast;document.execCommand=originalExec;document.querySelector('#path-fixture').remove()");
  };
  await exercise("open");
  await openConfig();await setMode("copy");await waitSaved();await screenshot("copy");
  await send("Page.reload");
  await poll(()=>evaluate("typeof selectConfigTab==='function'"));
  await openConfig();assert.equal(await getMode(),"copy");
  await exercise("copy");
  await openConfig();await setMode("open");await waitSaved();
  await send("Page.reload");await poll(()=>evaluate("typeof selectConfigTab==='function'"));
  await openConfig();assert.equal(await getMode(),"open");
  await exercise("open");
  console.log("file click preferences, reload, clipboard payload and failure handling passed");
  ws.close();
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
