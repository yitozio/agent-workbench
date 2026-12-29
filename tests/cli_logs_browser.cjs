const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-cli-logs-"));
const output = process.env.CLI_LOG_SCREENSHOTS;
const python = process.env.CLI_LOG_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.AGENT_STATS_CHROMIUM ||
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
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({agent_cli: config}));
const server = spawn(python, ["-c", [
  "import sys, uvicorn",
  "from pathlib import Path",
  "from web.app import create_app",
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18863, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18864",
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
  await poll(async()=> (await fetch('http://127.0.0.1:18863/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:18864/json/list')).json()).find(x=>x.type==='page'));
  const ws=new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
  let id=0;
  const send=(method,params={})=>new Promise((resolve,reject)=>{
    const current=++id;
    const onmessage=e=>{const data=JSON.parse(e.data);if(data.id!==current)return;ws.removeEventListener('message',onmessage);data.error?reject(data.error):resolve(data.result);};
    ws.addEventListener('message',onmessage);
    ws.send(JSON.stringify({id:current,method,params}));
  });
  const evaluate=async expression=>(await send('Runtime.evaluate',{expression,returnByValue:true})).result.value;
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1100,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:'http://127.0.0.1:18863/'});

  const assert = require("node:assert/strict");
  async function check(expression) {
    assert.equal(await evaluate(expression), true, expression);
  }
  async function screenshot(name) {
    if (!output) return;
    fs.writeFileSync(path.join(output, name + ".png"), Buffer.from((await send("Page.captureScreenshot", {format:"png"})).data, "base64"));
  }
  await poll(()=>evaluate("typeof renderAgentRow === 'function' && !!document.querySelector('#agent-stats-home')"));

  await evaluate(`window.runs = [
    {id:"a",agent:"claude",stage:"execution",result:"running",cwd:"D:/Project",started:"2026-12-26T21:00:00+08:00",tasks:["T01","T02"],task_statuses:[{id:"T01",status:"in-progress",label:"Running"},{id:"T02",status:"review",label:"Review"}],task_items:[{id:"T01",title:"First title"},{id:"T02",title:"Second title"}]},
    {id:"b",agent:"codex",stage:"execution",result:"completed",cwd:"D:/Project",started:"2026-12-26T21:00:00+08:00",tasks:["T03"],task_statuses:[{id:"T03",status:"missing",label:"Missing"}],task_items:[]}
  ]; window.logText=Array.from({length:100},(_,i)=>"line "+i+" "+ "x".repeat(100)).join("\\n")+"\\n"+"a".repeat(240)+"await\\nExpected END_RESULT";
  window.originalAPI=api; api=async (p,...args)=>p==="/agent-dispatch/runs"?{runs}:p.startsWith("/agent-dispatch/runs/")?{...runs.find(r=>p.includes("/"+r.id+"/")),output:logText}:originalAPI(p,...args);
  window.bottom=()=>{const b=document.querySelector(".cli-run-output");return b&&b.scrollHeight-b.clientHeight-b.scrollTop<=2};
  openCLIRuns(null,"a")`);
  await poll(()=>evaluate("bottom() && document.querySelector('.cli-run-output').textContent.endsWith('END_RESULT')"));
  await check("document.querySelector('.cli-run-output-head').textContent.includes('T01 \u00b7 First title \u00b7 Running') && document.querySelector('.cli-run-output-head').textContent.includes('T02 \u00b7 Second title \u00b7 Review')");
  await evaluate("Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>window.copied=value}}); [...document.querySelectorAll('.cli-output-actions button')][0].click()");
  await poll(()=>evaluate("window.copied===logText"));
  await screenshot("running");
  await evaluate("document.querySelector('.cli-run-output').scrollTop=100; logText+='\\nnew line'");
  await poll(()=>evaluate("document.querySelector('.cli-run-output').textContent.endsWith('new line')"));
  await check("document.querySelector('.cli-run-output').scrollTop===100");
  await evaluate("document.querySelector('.cli-run-output').scrollTop=999999; logText+='\\nfollow line'");
  await poll(()=>evaluate("document.querySelector('.cli-run-output').textContent.endsWith('follow line')"));
  await check("bottom()");
  await evaluate("document.querySelectorAll('.cli-filter-pill')[1].click(); document.querySelectorAll('.cli-run-item')[1].click()");
  await poll(()=>evaluate("bottom() && document.querySelector('.cli-run-output-head').textContent.includes('T03')"));
  await check("!document.querySelector('.cli-run-output-head').textContent.includes('First title')");
  await screenshot("completed");
  await evaluate("document.querySelector('dialog').close(); openCLIRuns(null,'a')");
  await poll(()=>evaluate("bottom() && document.querySelector('.cli-run-output-head').textContent.includes('First title')"));
  await evaluate(`runs.push({ ...runs[0], id:"c", tasks:["T04","T05"], task_statuses:[], task_items:[] });
    window.stopCalls=[];
    const beforeStopAPI=api;
    api=async (p,...args)=>{
      if(p.endsWith("/stop")){
        stopCalls.push(p);
        runs.find(r=>r.id==="c").result="stopped";
        return {ok:true};
      }
      return beforeStopAPI(p,...args);
    }`);
  await evaluate("[...document.querySelectorAll('#dialog .form-actions button')].find(b=>b.textContent==='刷新').click()");
  await poll(()=>evaluate("document.querySelectorAll('.cli-run-item').length===2"));
  const rightClick = "document.querySelectorAll('.cli-run-item')[1].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:250,clientY:250}))";
  await evaluate(rightClick);
  await check("document.querySelector('.context-menu').textContent.includes('中止此进程')");
  await screenshot("stop-menu");
  await evaluate("document.querySelector('.context-menu button').click()");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await check("document.querySelector('#confirm-message').textContent.includes('T04、T05') && document.querySelector('#confirm-message').textContent.includes('claude')");
  await screenshot("stop-confirm");
  await evaluate("document.querySelector('#confirm-cancel').click()");
  await check("stopCalls.length===0");
  await evaluate(rightClick);
  await evaluate("document.querySelector('.context-menu button').click()");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await evaluate("document.querySelector('#confirm-accept').click()");
  await poll(()=>evaluate("stopCalls.length===1 && document.querySelectorAll('.cli-run-item').length===1"));
  await check("stopCalls[0]==='/agent-dispatch/runs/c/stop' && runs[0].result==='running'");
  await evaluate("document.querySelectorAll('.cli-filter-pill')[1].click()");
  await poll(()=>evaluate("document.querySelectorAll('.cli-run-item').length===3"));
  await evaluate("document.querySelectorAll('.cli-run-item')[2].click()");
  await poll(()=>evaluate("document.querySelector('.cli-run-output-head').textContent.includes('已中止')"));
  await screenshot("stop-result");
  ws.close();
  console.log("CLI log browser checks passed.");
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
