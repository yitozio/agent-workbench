const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-agent-stage-"));
const output = process.env.AGENT_STAGE_SCREENSHOTS;
const python = process.env.AGENT_STAGE_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
const chromium = process.env.AGENT_STAGE_CHROMIUM ||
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
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18785, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18786",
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
  await poll(async()=> (await fetch('http://127.0.0.1:18785/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:18786/json/list')).json()).find(x=>x.type==='page'));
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
  await send('Page.navigate',{url:'http://127.0.0.1:18785/'});
  await poll(()=>evaluate("!!document.querySelector('[data-view=agent-config]')"));
  await evaluate("document.querySelector('[data-view=agent-config]').click()");
  const assert=require('node:assert/strict');
  await poll(async()=>{
    await evaluate("if(typeof switchView === 'function' && view !== 'agent-config') switchView('agent-config')");
    return evaluate("document.querySelectorAll('.agent-cli-stage-trigger').length === 6");
  });
  if (output) fs.mkdirSync(output, {recursive: true});
  const screenshot=async name=>{
    if (!output) return;
    const shot=await send('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(output,name+'.png'),Buffer.from(shot.data,'base64'));
  };
  assert.equal(await evaluate("document.querySelector('[popovertarget=agent-cli-planning-codex] .agent-cli-stage-model').title"), "gpt-5.4");
  assert.match(await evaluate("document.querySelector('[popovertarget=agent-cli-execution-claude]').textContent"), /low/);
  const verifyRows = async () => {
    assert.equal(await evaluate(`[...document.querySelectorAll(".agent-cli-stage-buttons")].every(group => {
      const rows = [...group.querySelectorAll(".agent-cli-stage-trigger")];
      return rows.every((row, i) => {
        const bounds = row.getBoundingClientRect();
        const cells = [...row.children];
        return !row.textContent.includes("默认") &&
          cells.every(cell => getComputedStyle(cell).whiteSpace === "nowrap" &&
            cell.getBoundingClientRect().top === cells[0].getBoundingClientRect().top) &&
          bounds.width === group.getBoundingClientRect().width &&
          (!i || bounds.top >= rows[i - 1].getBoundingClientRect().bottom);
      });
    })`), true);
  };
  await verifyRows();
  await screenshot('stage-buttons-row');
  const open=async id=>{
    await evaluate(`document.querySelector('[popovertarget="${id}"]').click()`);
    await poll(()=>evaluate(`document.getElementById('${id}').matches(':popover-open')`));
  };
  const planning='agent-cli-planning-claude';
  const execution='agent-cli-execution-claude';
  await evaluate("document.querySelector('[popovertarget=agent-cli-planning-claude]').focus()");
  await send("Input.dispatchKeyEvent", {type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r"});
  await send("Input.dispatchKeyEvent", {type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13});
  await poll(() => evaluate("document.getElementById('agent-cli-planning-claude').matches(':popover-open')"));
  await screenshot("stage-menu");
  await evaluate("(()=>{const s=document.querySelector(':popover-open .agent-cli-model-field select');s.value='__custom__';s.dispatchEvent(new Event('change'));const i=document.querySelector(':popover-open .agent-cli-model-custom');i.value='temporary';i.dispatchEvent(new Event('input'));})()");
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await poll(()=>evaluate("!document.querySelector(':popover-open') && document.activeElement.getAttribute('popovertarget')==='agent-cli-planning-claude'"));
  assert.equal(await evaluate("agentCLISettings.planning_alternatives[0].model"),'sonnet');
  await open(planning);
  await evaluate("(()=>{const s=document.querySelector(':popover-open .agent-cli-model-field select');s.value='__custom__';s.dispatchEvent(new Event('change'));const i=document.querySelector(':popover-open .agent-cli-model-custom');i.value='planned';i.dispatchEvent(new Event('input'));[...document.querySelectorAll(':popover-open button')].find(e=>e.innerText==='\u5e94\u7528').click()})()");
  assert.equal(await evaluate("agentCLISettings.planning_alternatives[0].model"),'planned');
  assert.equal(await evaluate("agentCLISettings.execution.model"),'sonnet');
  await open(planning);
  await evaluate("document.querySelector(':popover-open [aria-label=顺序]').value='0';document.querySelector(':popover-open .agent-cli-stage-actions button:last-child').click()");
  assert.equal(await evaluate("agentCLISettings.planning.agent"), "claude");
  assert.match(await evaluate("document.querySelector('[popovertarget=agent-cli-planning-claude]').textContent"), /Claude.*planned.*medium/);
  await open(planning);
  await evaluate("document.querySelector(':popover-open .agent-cli-stage-actions button:first-child').click()");
  assert.equal(await evaluate("agentCLISettings.planning.agent"), "codex");
  await open(execution);
  await evaluate("updateAgentCLI(true)");
  await poll(()=>evaluate("!agentCLIBusy"));
  const saved=await (await fetch('http://127.0.0.1:18785/api/settings/agent-cli')).json();
  assert.equal(saved.planning.agent,'codex');
  assert.equal(saved.planning_alternatives[0].agent,'antigravity');
  assert.equal(saved.execution.model,'sonnet');
  assert.equal(saved.agents.some(a=>a.enabled),false);
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:760,deviceScaleFactor:1,mobile:false});
  await send('Page.reload');
  await poll(async () => {
    await evaluate("if(typeof switchView === 'function' && view !== 'agent-config') switchView('agent-config')");
    return evaluate("document.querySelector('[popovertarget=agent-cli-planning-codex] .agent-cli-stage-model')?.title === 'gpt-5.4'");
  });
  await verifyRows();
  await evaluate("document.querySelector('[popovertarget=agent-cli-planning-codex]').scrollIntoView()");
  await screenshot("stage-buttons-row-narrow");
  await open('agent-cli-planning-codex');
  await poll(()=>evaluate("(()=>{const r=document.querySelector(':popover-open').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight})()"));
  await screenshot('stage-menu-narrow');
  await send("Input.dispatchMouseEvent", {type:"mousePressed", x:3, y:3, button:"left", clickCount:1});
  await send("Input.dispatchMouseEvent", {type:"mouseReleased", x:3, y:3, button:"left", clickCount:1});
  await poll(() => evaluate("!document.querySelector(':popover-open')"));
  ws.close();
  console.log("Agent stage browser checks passed.");
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
