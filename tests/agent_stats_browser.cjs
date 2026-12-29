const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-agent-stats-"));
const output = process.env.AGENT_STATS_SCREENSHOTS;
const python = process.env.AGENT_STATS_PYTHON || path.join(root, ".venv", "Scripts", "python.exe");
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
  "uvicorn.run(create_app(home=Path(sys.argv[1])), port=18795, access_log=False)",
].join("\n"), home], {cwd: root, windowsHide: true, stdio: "inherit"});
const edge = spawn(chromium, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=18796",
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
  await poll(async()=> (await fetch('http://127.0.0.1:18795/')).ok);
  const tab=await poll(async()=> (await (await fetch('http://127.0.0.1:18796/json/list')).json()).find(x=>x.type==='page'));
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
  await send('Network.enable');
  await send('Network.setBlockedURLs', {urls:['https://*']});
  await send('Page.navigate',{url:'http://127.0.0.1:18795/'});

  const assert = require("node:assert/strict");
  async function check(expression) {
    assert.equal(await evaluate(expression), true, expression);
  }
  async function screenshot(name, host = null) {
    if (!output || !name.endsWith("-final")) return;
    const clip = host ? await evaluate(`(()=>{const r=document.querySelector('${host}').getBoundingClientRect();return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:1}})()`) : undefined;
    fs.writeFileSync(path.join(output, "compact-spacing-" + name + ".png"), Buffer.from((await send("Page.captureScreenshot", {format:"png",clip})).data, "base64"));
  }
  await poll(()=>evaluate("typeof renderAgentRow === 'function' && !!document.querySelector('#agent-stats-home')"));
  for (const [status, short, label] of [
    ["todo", "拟", "待规划"], ["planning", "规", "规划中"], ["draft", "确", "待确认"],
    ["approved", "候", "待执行"], ["queued", "派", "已派发"], ["in-progress", "执", "执行中"],
    ["blocked", "阻", "阻塞"], ["review", "审", "待审核"], ["done", "完", "已完成"],
    ["closed", "弃", "已放弃"], ["archived", "档", "存档"], ["missing", "缺", "任务卡缺失"],
    ["future-status", "未", "未知（future-status）"], ["toString", "未", "未知（toString）"],
  ]) {
    await check(`(()=>{const badge=makeAgentJobStatusBadge(${JSON.stringify(status)});return badge.textContent===${JSON.stringify(short)} && badge.title===${JSON.stringify("任务状态："+label)}})()`);
  }
  await poll(()=>evaluate("!agentStatsPollRequest"));
  await evaluate(`window.fixture = {id:"codex", name:"Codex", active:true, enabled:true, state:"available", quota:{status:"ready",windows:[]}, planning:2, execution:2, active_runs:[
    {id:"plan-1",stage:"planning",result:"running",cwd:"D:/PlanningProject",started:"2026-12-26T21:00:00+08:00",task_items:[{id:"T261226-01",title:"Long planning task title",status:"planning"},{id:"T261226-02",title:"Second planning task",status:"planning"}]},
    {id:"exec-1",stage:"execution",result:"running",cwd:"D:/ExecutionProject",started:"2026-12-26T21:05:00+08:00",task_items:[{id:"T261226-06",title:"Reviewed task",status:"review"},{id:"T261226-03",title:"Execution task with a long title",status:"in-progress"},{id:"T261226-04",title:"Queued task",status:"queued"}]},
    {id:"unknown-1",stage:"execution",result:"unknown",cwd:"D:/Unknown",started:"2026-12-26T21:10:00+08:00",task_items:[{id:"T261226-05",title:"Unknown run",status:"queued"}]}
  ]}; loadAgentStats=async()=>applyAgentStatsResponse({agents:[fixture]}); window.fixtureHost = document.querySelector("#agent-stats-home"); fixtureHost.replaceChildren(renderAgentRow(fixture,Date.now())); fixtureHost.style.cssText="position:fixed;left:20px;top:60px;width:330px;z-index:1000"; openAgentStatsPopover(fixtureHost.firstChild,fixture);`);
  await check("Array.from(fixtureHost.querySelectorAll('.agent-stats-count strong')).map(x=>x.textContent).join(',')==='1,1'");
  await check("document.querySelectorAll('.agent-stats-run-job').length===6 && [...document.querySelectorAll('.agent-stats-run-job')].every(x=>x.offsetHeight>0)");
  await check("[...document.querySelectorAll('[data-run=exec-1] .agent-stats-job-status')].map(x=>x.textContent).join('')==='审执派'");
  await check("[...document.querySelectorAll('[data-run=exec-1] .agent-stats-job-status')].map(x=>x.title).join(',')==='任务状态：待审核,任务状态：执行中,任务状态：已派发'");
  await check("[...document.querySelectorAll('.agent-stats-run-job')].every(x=>x.scrollWidth<=x.clientWidth+1 && x.offsetHeight<25)");
  await evaluate("fixture.active_runs[1].cwd='D:/'+ 'LongProjectName'.repeat(12);fixture.active_runs[1].task_items[0].title='LongTitle'.repeat(30);openAgentStatsPopover(fixtureHost.firstChild,fixture,null,true)");
  await check("(()=>{const row=document.querySelector('[data-task=T261226-06]');const title=row.querySelector('.agent-stats-run-job-title');const project=row.querySelector('.agent-stats-run-meta');return title.scrollWidth>title.clientWidth && project.scrollWidth>project.clientWidth && row.title.includes('LongTitle'.repeat(30)) && row.title.includes('LongProjectName'.repeat(12)) && row.scrollWidth<=row.clientWidth+1})()");
  await evaluate("fixture.active_runs[1].cwd='D:/ExecutionProject';fixture.active_runs[1].task_items[0].title='Reviewed task';openAgentStatsPopover(fixtureHost.firstChild,fixture,null,true)");
  await screenshot("expanded");
  await check("fixtureHost.querySelector('.agent-stats-counts').title.includes('规划中 1 · 执行中 1') && fixtureHost.querySelector('.agent-stats-counts').getAttribute('aria-label').includes('规划中 1，执行中 1')");
  await check("['planning','execution','unknown'].every(group=>document.querySelector('[data-group='+group+'] .agent-stats-run-group-count').textContent==='1')");
  await evaluate("document.querySelector('.agent-stats-run-toggle').click();");
  await check("[...document.querySelectorAll('.agent-stats-run-job')].filter(x=>x.offsetHeight>0).length===3");
  await evaluate("applyAgentStatsResponse({agents:[fixture]})");
  await check("document.querySelector('.agent-stats-run-panel').classList.contains('is-collapsed')");
  await screenshot("collapsed");
  await evaluate("closeAgentStatsPopover();fixtureHost.replaceChildren(renderAgentRow(fixture,Date.now()));openAgentStatsPopover(fixtureHost.firstChild,fixture)");
  await check("!document.querySelector('.agent-stats-run-panel').classList.contains('is-collapsed')");
  await evaluate("window.openedRun=null; openCLIRuns=(agent,run)=>{openedRun=run}; document.querySelector('[data-run=exec-1]').click()");
  await check("openedRun==='exec-1'");
  await evaluate("window.originalQuotaTestApi=api; window.disablePosts=0; api=async (path,method)=>{if(method==='POST'){disablePosts++;return {stopped_runs:2}};return {agents:[fixture]}}; window.closing=disableAgentFromStats(fixture)");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await check("document.querySelector('#confirm-message').textContent.split('\\n').filter(x=>x.includes('plan-1')||x.includes('exec-1')).length===2");
  await check("document.querySelector('#confirm-message').textContent.includes('2 个 CLI，涉及 5 项任务')");
  await screenshot("close-confirm");
  await evaluate("document.querySelector('#confirm-cancel').click()");
  await check("disablePosts===0");
  await evaluate("window.closing=disableAgentFromStats(fixture)");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await evaluate("document.querySelector('#confirm-accept').click()");
  await poll(()=>evaluate("disablePosts===1"));
  await evaluate("fixture.active_runs=fixture.active_runs.filter(x=>x.id!=='exec-1');fixtureHost.replaceChildren(renderAgentRow(fixture,Date.now()))");
  await check("Array.from(fixtureHost.querySelectorAll('.agent-stats-count strong')).map(x=>x.textContent).join(',')==='1,0'");
  await evaluate("fixture.scheduled_at='2099-01-01T00:00:00+08:00';fixture.active_runs=[];fixtureHost.replaceChildren(renderAgentRow(fixture,Date.now()));openAgentStatsPopover(fixtureHost.firstChild,fixture)");
  await check("Array.from(fixtureHost.querySelectorAll('.agent-stats-count strong')).map(x=>x.textContent).join(',')==='0,0' && !document.querySelector('.agent-stats-run-job')");
  await evaluate("fixture.active_runs=[{id:'scheduled-started',stage:'execution',result:'running',tasks:['T261226-07'],task_statuses:[{id:'T261226-07',status:'in-progress'}]}];fixtureHost.replaceChildren(renderAgentRow(fixture,Date.now()));openAgentStatsPopover(fixtureHost.firstChild,fixture,null,true)");
  await check("document.querySelector('.agent-stats-job-status').textContent==='执' && Array.from(fixtureHost.querySelectorAll('.agent-stats-count strong')).map(x=>x.textContent).join(',')==='0,1'");
  await evaluate("fixture.active_runs[0].task_statuses[0].status='review';openAgentStatsPopover(fixtureHost.firstChild,fixture,null,true);fixtureHost.replaceChildren(renderAgentRow(fixture,Date.now()))");
  await check("document.querySelector('.agent-stats-job-status').textContent==='审' && Array.from(fixtureHost.querySelectorAll('.agent-stats-count strong')).map(x=>x.textContent).join(',')==='0,1'");
  await evaluate("closeAgentStatsPopover();fixture.active_runs=[];window.closing=disableAgentFromStats(fixture)");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await check("!document.querySelector('#confirm-message').textContent.includes('CLI')");
  await evaluate("document.querySelector('#confirm-cancel').click()");
  await evaluate("fixture.active_runs=[];openAgentStatsPopover(fixtureHost.firstChild,fixture)");
  await check("!document.querySelector('.agent-stats-run-toggle') && !!document.querySelector('.agent-stats-run-history')");
  await evaluate("fixture.active_runs=Array.from({length:30},(_,i)=>({id:'run-'+i,stage:'execution',result:'running',cwd:'D:/LongProject',tasks:['T'+i]}));openAgentStatsPopover(fixtureHost.firstChild,fixture)");
  await check("(()=>{const g=document.querySelector('.agent-stats-run-groups');g.scrollTop=g.scrollHeight;return g.scrollTop>0 && g.scrollWidth<=g.clientWidth+1 && document.querySelector('[data-run=run-29]').getBoundingClientRect().bottom<=g.getBoundingClientRect().bottom+1})()");
  await evaluate("closeAgentStatsPopover();window.closing=disableAgentFromStats(fixture)");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await check("(()=>{const g=document.querySelector('#confirm-message');g.scrollTop=g.scrollHeight;return g.scrollTop>0 && document.querySelector('#confirm-accept').getBoundingClientRect().bottom<innerHeight})()");
  await evaluate("document.querySelector('#confirm-cancel').click()");
  await evaluate("fixture.active_runs=[];window.closing=disableAgentFromStats(fixture)");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await check("!document.querySelector('#confirm-message').textContent.includes('CLI')");
  await evaluate("document.querySelector('#confirm-cancel').click()");
  // Stop from the popover while the CLI log window stays closed.
  await evaluate(`window.stopCalls=[]; window.taskRefreshes=0; window.stoppedRuns=[];
    fixture.active_runs=[
      {id:"a",agent:"codex",stage:"execution",result:"running",tasks:["A"]},
      {id:"b",agent:"codex",stage:"planning",result:"running",tasks:["B1","B2"],task_items:[{id:"B1",title:"First planning task"},{id:"B2",title:"Second planning task"}]},
      {id:"c",agent:"codex",stage:"execution",result:"running",tasks:["C1","C2"]},
      {id:"unknown",result:"unknown",tasks:["U"]}];
    api=async (p,method)=>{
      if(p.endsWith("/stop")){stopCalls.push(p);const id=p.split("/")[3];setTimeout(()=>{const run=fixture.active_runs.find(r=>r.id===id);run.result="stopped";stoppedRuns.push(run);fixture.active_runs=fixture.active_runs.filter(r=>r.id!==id)},400);return {ok:true}}
      if(p==="/agent-dispatch/runs")return {runs:[...fixture.active_runs,...stoppedRuns]};
      return {agents:[fixture]};
    };
    refreshTasks=async()=>{taskRefreshes++};
    loadAgentStats=async()=>applyAgentStatsResponse({agents:[fixture]});
    applyAgentStatsResponse({agents:[fixture]});openAgentStatsPopover(fixtureHost.querySelector(".agent-stats-row"),fixture)`);
  const rightClick = selector => evaluate(`(()=>{const row=document.querySelector(${JSON.stringify(selector)});const rect=row.getBoundingClientRect();row.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:rect.x+10,clientY:rect.y+10}))})()`);
  await rightClick('[data-run=unknown]');
  await check("!document.querySelector('.context-menu')");
  await evaluate("openAgentStatsPopover(fixtureHost.querySelector('.agent-stats-row'),fixture)");
  await rightClick('[data-task=B2] .agent-stats-run-job-title');
  await check("document.querySelector('.context-menu').textContent==='中止此进程'");
  await screenshot("popover-stop-menu");
  await evaluate("openAgentStatsPopover(fixtureHost.querySelector('.agent-stats-row'),fixture)");
  await rightClick('[data-task=B2] .agent-stats-run-job-title');
  await evaluate("document.querySelector('.agent-stats-popover').dispatchEvent(new MouseEvent('mouseleave'));");
  await new Promise(resolve=>setTimeout(resolve,250));
  await check("!!document.querySelector('.context-menu button')");
  await evaluate("document.querySelector('.context-menu button').click()");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await check("document.querySelector('#confirm-message').textContent.includes('B1、B2') && document.querySelector('#confirm-message').textContent.includes('codex · 规划')");
  await screenshot("popover-stop-confirm");
  await evaluate("document.querySelector('#confirm-cancel').click()");
  await check("stopCalls.length===0");
  await evaluate("openAgentStatsPopover(fixtureHost.querySelector('.agent-stats-row'),fixture)");
  await rightClick('[data-run=b] .agent-stats-run-job-id');
  await evaluate("document.querySelector('.context-menu button').click()");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await evaluate("document.querySelector('#confirm-accept').click()");
  await poll(()=>evaluate("stopCalls.length===1"));
  await evaluate("stopCLIRun(fixture.active_runs.find(r=>r.id==='b'))");
  await poll(()=>evaluate("taskRefreshes===1 && !fixture.active_runs.some(r=>r.id==='b')"));
  await check("stopCalls[0]==='/agent-dispatch/runs/b/stop' && fixture.active_runs.some(r=>r.id==='a') && !document.querySelector('dialog.cli-runs-dialog')");
  await evaluate("openAgentStatsPopover(fixtureHost.querySelector('.agent-stats-row'),fixture)");
  await rightClick('[data-run=c]');
  await evaluate("document.querySelector('.context-menu button').click()");
  await poll(()=>evaluate("document.querySelector('#confirm-dialog').open"));
  await evaluate("document.querySelector('#confirm-accept').click()");
  await poll(()=>evaluate("taskRefreshes===2 && stopCalls.length===2"));
  await check("stopCalls[1]==='/agent-dispatch/runs/c/stop' && fixture.active_runs.some(r=>r.id==='a')");
  await evaluate("openAgentStatsPopover(fixtureHost.querySelector('.agent-stats-row'),fixture)");
  await check("document.querySelector('.agent-stats-run-title').textContent.includes('CLI 运行中 (1)')");
  await screenshot("popover-stop-result");
  // Quota rendering uses synthetic snapshots, never live quota calls.
  await evaluate(`closeAgentStatsPopover(); fixtureHost.removeAttribute("style"); api=originalQuotaTestApi;
    window.quotaFixture = (id, a, b) => ({...fixture, id, name:id, active:true,
      quota:{status:"ready",windows:[{window_minutes:300,remaining:a},{window_minutes:10080,remaining:b}]}});
    window.quotaAgents=[quotaFixture("codex",7,85),quotaFixture("claude",62,61),quotaFixture("antigravity",100,0)];
    loadAgentStats=async()=>applyAgentStatsResponse({agents:quotaAgents});
    applyAgentStatsResponse({agents:[...quotaAgents,{...quotaFixture("hidden",99,99),active:false}]});
  `);
  await check("document.querySelectorAll('#agent-stats-home .agent-stats-ring').length===3 && !document.querySelector('[data-agent=hidden]')");
  await check("[...document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill')].map(x=>x.getAttribute('stroke-dasharray')).join(',')==='7 100,85 100,62 100,61 100,100 100'");
  await check("[...document.querySelectorAll('#agent-stats-home .agent-stats-ring')].every(r=>!r.textContent.trim() && !r.querySelector('.agent-stats-pct'))");
  await poll(()=>evaluate("[...document.querySelectorAll('#agent-stats-home .agent-stats-icon img')].length===3 && [...document.querySelectorAll('#agent-stats-home .agent-stats-icon img')].every(x=>x.complete && x.naturalWidth>0 && new URL(x.src).origin===location.origin)"));
  const geometry = `[...document.querySelectorAll('#agent-stats-home .agent-stats-ring')].every(r=>{
    const [top,bottom]=r.querySelectorAll('.agent-stats-arc-track');
    const scale=r.getBoundingClientRect().width/64;
    const paths=[...r.querySelectorAll('svg > path')];
    return paths.every(p=>getComputedStyle(p).strokeLinecap==='round' && (p.classList.contains('agent-stats-arc-track') || [...[top,bottom]].some(t=>t.getAttribute('d')===p.getAttribute('d')))) &&
      [0,1].every(f=>{const a=top.getPointAtLength(top.getTotalLength()*f),b=bottom.getPointAtLength(bottom.getTotalLength()*f);return Math.abs(a.x-b.x)<.01 && Math.abs(a.y+b.y-64)<.01 && (b.y-a.y-parseFloat(getComputedStyle(top).strokeWidth))*scale>=2;});
  })`;
  const outsideGeometry = `[...document.querySelectorAll('#agent-stats-home .agent-stats-circle')].every(c=>{
    const ring=c.querySelector('.agent-stats-ring').getBoundingClientRect();
    const [top,bottom]=[...c.querySelectorAll('.agent-stats-circle-value')].map(p=>p.getBoundingClientRect());
    return [top,bottom].every(b=>Math.abs(b.x+b.width/2-ring.x-ring.width/2)<=2)
      && top.bottom<ring.top && bottom.top>ring.bottom
      && !c.querySelector('.agent-stats-ring').textContent.trim();
  })`;
  async function outsideValues(a,b) {
    await check(`[...document.querySelectorAll('#agent-stats-home [data-agent=codex] .agent-stats-circle-value')].map(p=>p.textContent).join(',')===${JSON.stringify([a,b].map(v=>v===null?"":v+"%").join(","))}`);
    await check(outsideGeometry);
  }
  for (const width of [1500,720]) {
    await send('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    for (const [a,b] of [[100,100],[0,0],[null,null],[7,85],[3,59],[25,25],[50,50]]) {
      await evaluate(`quotaAgents=[quotaFixture("codex",${a},${b})];applyAgentStatsResponse({agents:quotaAgents})`);
      await check(geometry);
      await outsideValues(a,b);
      await check(`[...document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill')].map(p=>Number(p.getAttribute('stroke-dasharray').split(' ')[0])).join(',')===${JSON.stringify([a,b].filter(v=>v>0).join(','))}`);
      if(a===50) await check("[...document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill')].every(p=>Math.abs(p.getPointAtLength(p.getTotalLength()/2).x-32)<.02)");
      if(a===100) await screenshot("quota-full-"+width+"-final");
    }
  }
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1100,deviceScaleFactor:1,mobile:false});
  for (const [a,b] of [[null,85],[0,null],[null,null],[7,85]]) {
    await evaluate(`quotaAgents=[quotaFixture("codex",${a},${b})];applyAgentStatsResponse({agents:quotaAgents});document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))`);
    await outsideValues(a,b);
    await check(`document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label').includes(${JSON.stringify("5 小时 "+(a===null?"暂无数据":a+"%"))})`);
    await check(`[...document.querySelectorAll('.agent-stats-pop-val')].map(x=>x.textContent).join(',')===${JSON.stringify([a,b].map(x=>x===null?"暂无数据":x+"%").join(","))}`);
    await check(`document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill').length===${[a,b].filter(x=>x>0).length}`);
  }
  await evaluate(`quotaAgents=[quotaFixture("codex",7,85),quotaFixture("claude",31,59)];quotaAgents[0].quota.windows[0].reset=new Date(Date.now()+3600000).toISOString();applyAgentStatsResponse({agents:quotaAgents});document.querySelector('#agent-stats-home [data-agent=codex]').dispatchEvent(new MouseEvent('mouseenter'))`);
  await check("document.querySelector('.agent-stats-pop-reset').textContent.includes('min')");
  // Fixed local clock and independent quota periods, including a year boundary.
  await evaluate(`window.quotaNow = Date.now; Date.now = () => new Date(2026,11,28,7,25).getTime();
    window.hoverFixture = quotaFixture("codex",9,100);
    window.showHover = () => {
      applyAgentStatsResponse({agents:[hoverFixture]});
      openAgentStatsPopover(document.querySelector('#agent-stats-home [data-agent=codex]'),hoverFixture);
    };
    hoverFixture.quota.windows[0].reset = new Date(2026,11,28,11,52).toISOString();
    hoverFixture.quota.windows[1].reset = new Date(Date.now()+ (6*86400+3*3600+22*60)*1000).toISOString();
    showHover();`);
  await check("[...document.querySelectorAll('.agent-stats-pop-label')].map(x=>x.textContent).join(',')==='5h 额度,7d 额度'");
  await check("[...document.querySelectorAll('.agent-stats-pop-countdown')].map(x=>x.textContent.trim()).join(',')==='4h,27min,6d,3h'");
  const quotaAligned = `(()=>{
    const rows=[...document.querySelectorAll('.agent-stats-pop-row,.agent-stats-pop-primary')];
    const bounds=(row,selector)=>{
      const element=row.querySelector(selector);
      if (element.classList.contains('agent-stats-pop-unit')) return element.getBoundingClientRect();
      const range=document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect();
    };
    const same=(selector,edge)=>Math.abs(bounds(rows[0],selector)[edge]-bounds(rows[1],selector)[edge])<1;
    return same('.agent-stats-pop-label','left') && same('.agent-stats-pop-val','right')
      && same('.agent-stats-pop-countdown:nth-child(1) .agent-stats-pop-unit','left')
      && same('.agent-stats-pop-countdown:nth-child(2) .agent-stats-pop-unit','left')
      && same('.agent-stats-pop-date','left') && same('.agent-stats-pop-time','left')
      && bounds(rows[0],'.agent-stats-pop-time').right<=document.querySelector('.agent-stats-run-panel').getBoundingClientRect().left;
  })()`;
  await evaluate("hoverFixture.quota.updated=new Date(Date.now()).toISOString();hoverFixture.quota.windows[0].remaining=91;hoverFixture.quota.windows[1].remaining=99;showHover()");
  const gaps = await evaluate(`(()=>{
    const textBounds = element => { const range=document.createRange();range.selectNodeContents(element);return range.getBoundingClientRect(); };
    const panel=document.querySelector('.agent-stats-run-panel').getBoundingClientRect();
    return [...document.querySelectorAll('.agent-stats-pop-row,.agent-stats-pop-primary')].map(row=>({
      labelToPercent:textBounds(row.querySelector('.agent-stats-pop-val')).left-textBounds(row.querySelector('.agent-stats-pop-label')).right,
      timeToCLI:panel.left-textBounds(row.querySelector('.agent-stats-pop-time')).right
    }));
  })()`);
  console.log("840px quota gaps:", JSON.stringify(gaps));
  await screenshot("quota-hover-91-99-final", ".agent-stats-popover");
  assert.ok(gaps.length===2 && gaps.every(gap=>gap.labelToPercent>=6 && gap.labelToPercent<=16 && gap.timeToCLI>=12 && gap.timeToCLI<=24), JSON.stringify(gaps));
  await evaluate("hoverFixture.quota.windows[0].remaining=9;hoverFixture.quota.windows[1].remaining=100;showHover()");
  await check(quotaAligned);
  await screenshot("quota-hover-normal-final", ".agent-stats-popover");
  await evaluate(`hoverFixture.quota.windows[0].remaining=17;
    hoverFixture.quota.windows[0].reset=new Date(Date.now()+8*60000).toISOString();
    hoverFixture.quota.windows[1].reset=new Date(Date.now()+(23*60+59)*60000).toISOString();showHover()`);
  await check("[...document.querySelectorAll('.agent-stats-pop-countdown')].map(x=>x.textContent.trim()).join(',')===',8min,0d,23h'");
  await check(quotaAligned);
  await screenshot("quota-hover-boundary-final", ".agent-stats-popover");
  for (const [seconds, expected] of [
    [59*60, ",59min"], [3*60, ",3min"], [30, ",0min"],
    [3600, "1h,0min"], [63*60, "1h,3min"],
  ]) {
    await evaluate(`hoverFixture.quota.windows[0].reset=new Date(Date.now()+${seconds}*1000).toISOString();
      hoverFixture.quota.windows[1].reset=new Date(Date.now()+(6*86400+19*3600)*1000).toISOString();showHover()`);
    await check(`[...document.querySelectorAll('.agent-stats-pop-countdown')].map(x=>x.textContent.trim()).join(',')===${JSON.stringify(expected+",6d,19h")}`);
    await check(quotaAligned);
    if (seconds === 3*60) await screenshot("quota-hover-zero-hour-final", ".agent-stats-popover");
  }
  await evaluate(`hoverFixture.quota.windows[1].reset=new Date(Date.now()+6*86400*1000).toISOString();showHover()`);
  await check("[...document.querySelectorAll('.agent-stats-pop-countdown')].map(x=>x.textContent.trim()).join(',')==='1h,3min,6d,'");
  await check(quotaAligned);
  await evaluate(`hoverFixture.quota.windows[0].reset=new Date(2026,11,28,11,52).toISOString();
    hoverFixture.quota.windows[1].reset=new Date(2027,0,3,10,47).toISOString();showHover();applyAgentStatsResponse({agents:[hoverFixture]})`);
  await check("[...document.querySelectorAll('.agent-stats-pop-date,.agent-stats-pop-time')].map(x=>x.textContent).join(',')==='12/28,11:52,01/03,10:47'");
  await check(quotaAligned);
  await screenshot("quota-hover-year-final", ".agent-stats-popover");
  const normalColumn = await evaluate("document.querySelectorAll('.agent-stats-pop-time')[1].offsetLeft");
  for (const [name,remaining,reset,message] of [
    ["unused",100,null,"未使用"], ["unknown",17,null,"重置时间未知"],
    ["expired",9,"2026-01-01T00:00:00Z","已重置，请刷新"],
  ]) {
    await evaluate(`Object.assign(hoverFixture.quota.windows[0],{remaining:${remaining},reset:${JSON.stringify(reset)}});showHover();applyAgentStatsResponse({agents:[hoverFixture]})`);
    await check(`document.querySelector('.agent-stats-pop-reset').textContent===${JSON.stringify(message)} && document.querySelector('.agent-stats-pop-time').offsetLeft===${normalColumn} && [...document.querySelectorAll('.agent-stats-pop-label')].map(x=>x.textContent).join(',')==='5h 额度,7d 额度'`);
    await screenshot("quota-hover-"+name+"-final", ".agent-stats-popover");
  }
  await evaluate(`hoverFixture.quota.windows = [
    ...hoverFixture.quota.windows.map((w,i)=>({...w,key:i?"gemini-7d":"gemini-5h", remaining:i?100:9, reset:new Date(Date.now()+3600000).toISOString()})),
    ...hoverFixture.quota.windows.map((w,i)=>({...w,key:i?"3p-7d":"3p-5h", remaining:i?17:100, reset:new Date(Date.now()+3600000).toISOString()}))
  ];showHover()`);
  await check("[...document.querySelectorAll('.agent-stats-pop-label')].map(x=>x.textContent).join(',')==='Gemini 5h 额度,Gemini 7d 额度,三方 5h 额度,三方 7d 额度'");
  await check(quotaAligned);
  await check("[...document.querySelectorAll('.agent-stats-pop-time')].every(x=>x.getBoundingClientRect().right<=document.querySelector('.agent-stats-run-panel').getBoundingClientRect().left)");
  await screenshot("quota-hover-grouped-final", ".agent-stats-popover");
  const noQuotaOverflow = `(()=>{
    const pop=document.querySelector('.agent-stats-popover');
    const quota=pop.querySelector('.agent-stats-quota-panel');
    return pop.scrollWidth<=pop.clientWidth+1 && quota.scrollWidth<=quota.clientWidth+1
      && [...quota.querySelectorAll('.agent-stats-pop-row,.agent-stats-pop-primary')].every(row=>row.scrollWidth<=row.clientWidth+1 && row.offsetHeight<20);
  })()`;
  await check(noQuotaOverflow);
  {
    await evaluate("hoverFixture.active_runs=[];showHover()");
    await check(noQuotaOverflow);
    await check("document.querySelector('.agent-stats-pop-updated').offsetWidth>0 && !document.querySelector('.agent-stats-run-job')");
    await screenshot("quota-hover-empty-final", ".agent-stats-popover");
    await send('Emulation.setDeviceMetricsOverride',{width:683,height:900,deviceScaleFactor:1,mobile:false});
    await evaluate("showHover()");
    await check(noQuotaOverflow);
    await check("document.querySelector('.agent-stats-run-panel').getBoundingClientRect().top>=document.querySelector('.agent-stats-quota-panel').getBoundingClientRect().bottom");
    await screenshot("quota-hover-narrow-final", ".agent-stats-popover");
    await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1100,deviceScaleFactor:1,mobile:false});
  }
  await evaluate("Date.now=quotaNow;applyAgentStatsResponse({agents:quotaAgents});document.querySelector('#agent-stats-home [data-agent=codex]').dispatchEvent(new MouseEvent('mouseenter'))");

  await evaluate(`applyAgentStatsResponse({agents:[quotaFixture("codex",3,85)]},"codex")`);
  await check("[...document.querySelectorAll('.agent-stats-pop-val')].map(p=>p.textContent).join(',')==='3%,85%' && document.querySelector('#agent-stats-home [data-agent=claude] .agent-stats-arc-fill').getAttribute('stroke-dasharray')==='31 100'");
  await evaluate("document.querySelector('#agent-stats-home [data-agent=claude]').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("document.querySelector('.agent-stats-popover').dataset.agent==='claude' && [...document.querySelectorAll('.agent-stats-pop-val')].map(p=>p.textContent).join(',')==='31%,59%'");
  await evaluate("applyAgentStatsResponse({agents:[{...quotaFixture('claude',0,null),quota:{status:'ready',windows:[{window_minutes:300,remaining:0}]}}]},'claude')");
  await check("[...document.querySelectorAll('.agent-stats-pop-val')].map(p=>p.textContent).join(',')==='0%,暂无数据'");
  await evaluate(`closeAgentStatsPopover();quotaAgents=[quotaFixture("codex",7,85),quotaFixture("claude",62,61),quotaFixture("antigravity",100,0)];quotaAgents[0].active_runs=Array.from({length:3},()=>({stage:"execution"}));quotaAgents[1].active_runs=[];quotaAgents[2].active_runs=Array.from({length:12},()=>({stage:"planning"}));applyAgentStatsResponse({agents:quotaAgents})`);
  const centered = `[...document.querySelectorAll('#agent-stats-home .agent-stats-row')].every(row=>{const ring=row.querySelector('.agent-stats-ring').getBoundingClientRect(),counts=row.querySelector('.agent-stats-counts'),b=counts.getBoundingClientRect();return Math.abs(ring.x+ring.width/2-b.x-b.width/2)<=2 && counts.textContent.includes("\u89c4\u5212") && counts.textContent.includes("\u6267\u884c") && counts.scrollWidth<=counts.clientWidth+1})`;
  await check(centered);
  await new Promise(resolve=>setTimeout(resolve,3200));
  await screenshot("quota-home-final");
  await send('Emulation.setDeviceMetricsOverride',{width:720,height:1000,deviceScaleFactor:1,mobile:false});
  await check("[...document.querySelectorAll('#agent-stats-home .agent-stats-row')].every(x=>x.scrollWidth<=x.clientWidth+1)");
  await evaluate("fixtureHost.scrollIntoView({block:'center'})");
  await check(centered);
  await check(outsideGeometry);
  await screenshot("quota-home-narrow-final");
  await evaluate(`quotaAgents=[quotaFixture("codex",0,null),quotaFixture("claude",null,85),quotaFixture("antigravity",null,null)];quotaAgents[2].quota.status="loading";applyAgentStatsResponse({agents:quotaAgents})`);
  await outsideValues(0,null);
  await check("[...document.querySelectorAll('#agent-stats-home .agent-stats-circle-value')].map(x=>x.textContent).join(',')==='0%,,,85%,,'");
  await check("new Set([...document.querySelectorAll('#agent-stats-home .agent-stats-ring')].map(r=>r.getBoundingClientRect().top)).size===1");
  await screenshot("quota-mixed-final");
  await evaluate(`quotaAgents=[quotaFixture("codex",7,85),quotaFixture("claude",62,61),quotaFixture("antigravity",100,0)];applyAgentStatsResponse({agents:quotaAgents})`);
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1100,deviceScaleFactor:1,mobile:false});
  await evaluate("switchView('board')");
  await poll(()=>evaluate("document.querySelector('#agent-stats-board').getBoundingClientRect().width>0"));
  await screenshot("quota-board-final");
  for (const [value, tone, color] of [[100,"is-full","rgb(29, 29, 31)"],[31,"is-good","rgb(29, 29, 31)"],[30,"is-warn","rgb(245, 158, 11)"],[16,"is-warn","rgb(245, 158, 11)"],[15,"is-danger","rgb(185, 28, 28)"],[0,"is-danger","rgb(185, 28, 28)"],[100,"is-full","rgb(29, 29, 31)"]]) {
    await evaluate(`quotaAgents=[quotaFixture("codex",${value},${value})];applyAgentStatsResponse({agents:quotaAgents})`);
    await check(`[...document.querySelectorAll('#agent-stats-board .agent-stats-pct')].every(p=>p.textContent==='${value}%' && p.classList.contains('${tone}') && getComputedStyle(p).color==='${color}')`);
    const fillColor = value<=15?"rgb(185, 28, 28)":value<=30?"rgb(245, 158, 11)":value===100?"rgb(52, 199, 89)":"rgb(0, 122, 255)";
    await check(`[...document.querySelectorAll('#agent-stats-board .agent-stats-fill')].every(p=>getComputedStyle(p).backgroundColor==='${fillColor}' && p.style.width==='${value}%')`);
    if(value===0) await check("[...document.querySelectorAll('#agent-stats-board .agent-stats-fill')].every(p=>p.getBoundingClientRect().width===0)");
    if(value>0 && value<=15) await check("[...document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill')].every(p=>getComputedStyle(p).stroke==='rgb(255, 59, 48)')");
    await check(`[...document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill')].every(p=>p.classList.contains('${tone}'))`);
    await check(`document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill').length===${value===0?0:2}`);
  }
  for (const narrow of [false,true]) {
    if(narrow) await evaluate("document.querySelector('#agent-stats-board').style.width='146px'");
    for(const pair of [[10,55],[55,10]]) {
      await evaluate(`quotaAgents=[quotaFixture("codex",${pair[0]},${pair[1]})];applyAgentStatsResponse({agents:quotaAgents})`);
      for(const [index,value] of pair.entries()) {
        const color=value===10?"rgb(185, 28, 28)":"rgb(29, 29, 31)";
        const fill=value===10?"rgb(185, 28, 28)":"rgb(0, 122, 255)";
        await check(`(()=>{const p=document.querySelectorAll('#agent-stats-board .agent-stats-pct')[${index}],f=document.querySelectorAll('#agent-stats-board .agent-stats-fill')[${index}];return p.textContent==='${value}%' && getComputedStyle(p).color==='${color}' && getComputedStyle(f).backgroundColor==='${fill}'})()`);
      }
      if(narrow) {
        await evaluate("window.oldQuotaStyle=document.createElement('style');oldQuotaStyle.textContent='.agent-stats-fill.is-danger{background:#ff3b30}.agent-stats-pct.is-danger{color:#ff3b30}';document.head.append(oldQuotaStyle)");
        await screenshot("quota-color-"+pair.join("-")+"-before-final","#agent-stats-board");
        await evaluate("oldQuotaStyle.remove()");
        await screenshot("quota-color-"+pair.join("-")+"-after-final","#agent-stats-board");
      }
    }
  }
  await evaluate("document.querySelector('#agent-stats-board').style.removeProperty('width')");
  await evaluate("switchView('home')");
  for (const index of [0,1]) {
    for (const value of [100,31,30,16,15,0,100]) {
      const pair=index===0?[value,85]:[85,value];
      await evaluate(`quotaAgents=[quotaFixture("codex",${pair[0]},${pair[1]})];applyAgentStatsResponse({agents:quotaAgents})`);
      await outsideValues(...pair);
      const color=value<=15?"rgb(185, 28, 28)":value<=30?"rgb(161, 98, 7)":"rgb(29, 29, 31)";
      await check(`(()=>{const p=document.querySelectorAll('#agent-stats-home .agent-stats-circle-value');return getComputedStyle(p[${index}]).color==='${color}' && getComputedStyle(p[${1-index}]).color==='rgb(29, 29, 31)' && getComputedStyle(p[${index}]).backgroundColor==='rgba(0, 0, 0, 0)'})()`);
    }
  }
  await evaluate("quotaAgents=[quotaFixture('codex',null,61)];applyAgentStatsResponse({agents:quotaAgents})");
  await check("document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label').includes('5 小时 暂无数据') && document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill').length===1");
  for (const [status, paused, message] of [["unsupported",false,"无额度"],["loading",false,"查询中"],["pending",true,"已停止"],["failed",false,"查询失败"],["disabled",false,"未开启"]]) {
    await evaluate(`quotaAgents=[{...quotaFixture("codex",null,null),quota:{status:"${status}",paused:${paused},windows:[]}}];applyAgentStatsResponse({agents:quotaAgents})`);
    await check(`document.querySelector('#agent-stats-home .agent-stats-row').textContent.includes('${message}') && !document.querySelector('#agent-stats-home .agent-stats-arc-fill')`);
  }
  await evaluate("quotaAgents=[quotaFixture('codex',7,85)];quotaAgents[0].quota.status='failed';applyAgentStatsResponse({agents:quotaAgents})");
  await outsideValues(null,null);
  await check("document.querySelector('#agent-stats-home .agent-stats-circle.is-stale') && document.querySelector('#agent-stats-home .agent-stats-row-msg').textContent.includes('\u65e7\u5feb\u7167') && document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill').length===2");
  await evaluate("quotaAgents=[quotaFixture('codex',7,85)];applyAgentStatsResponse({agents:quotaAgents})");
  await outsideValues(7,85);
  await evaluate("quotaAgents=[quotaFixture('codex',7,85)];quotaAgents[0].quota.stale=true;applyAgentStatsResponse({agents:quotaAgents})");
  await check("!!document.querySelector('#agent-stats-home .agent-stats-circle.is-stale')");
  // Weekly-only quota renders one full ring from the weekly arc start/direction and stays consistent across views.
  await evaluate(`window.weeklyFixture = (id, remaining, key = null) => {
    const name = id === "antigravity" ? "Gemini" : id === "codex" ? "Codex" : id;
    const w = {window_minutes: 10080, remaining};
    if (key) w.key = key;
    return {...fixture, id, name, active: true, enabled: true, state: "available", active_runs: [], quota: {status: "ready", windows: [w]}};
  };`);
  const singleGeometry = `(()=>{
    const circle=document.querySelector('#agent-stats-home .agent-stats-circle');
    if(!circle) return false;
    const ring=circle.querySelector('.agent-stats-ring');
    const tracks=[...ring.querySelectorAll('.agent-stats-arc-track')];
    const fills=[...ring.querySelectorAll('.agent-stats-arc-fill')];
    if(tracks.length!==1) return false;
    const track=tracks[0], d=track.getAttribute('d');
    const total=track.getTotalLength();
    const near=(p,x,y)=>Math.abs(p.x-x)<0.02 && Math.abs(p.y-y)<0.02;
    const start=track.getPointAtLength(0), quarter=track.getPointAtLength(total*0.25);
    const half=track.getPointAtLength(total*0.5), threeQuarter=track.getPointAtLength(total*0.75);
    const end=track.getPointAtLength(total);
    if(!(Math.abs(total-2*Math.PI*29)<.15 && near(start,3.351,36.5) && quarter.x>32 && quarter.y>32
      && near(half,60.649,27.5) && threeQuarter.x<32 && threeQuarter.y<32 && near(end,3.351,36.5))) return false;
    if(d!=='M3.351 36.5 A29 29 0 0 0 60.649 27.5 A29 29 0 0 0 3.351 36.5') return false;
    const ringRect=ring.getBoundingClientRect(), svgRect=ring.querySelector('svg').getBoundingClientRect();
    if(Math.abs(svgRect.width-ringRect.width)>1 || Math.abs(svgRect.height-ringRect.height)>1) return false;
    const icon=ring.querySelector('.agent-stats-icon').getBoundingClientRect();
    const cx=ringRect.x+ringRect.width/2, cy=ringRect.y+ringRect.height/2;
    if(Math.abs(icon.x+icon.width/2-cx)>1 || Math.abs(icon.y+icon.height/2-cy)>1) return false;
    const inner=ringRect.width/2*(26/32);
    const corners=[[icon.left,icon.top],[icon.right,icon.top],[icon.left,icon.bottom],[icon.right,icon.bottom]];
    if(!corners.every(([x,y])=>Math.hypot(x-cx,y-cy)<inner)) return false;
    const values=[...circle.querySelectorAll('.agent-stats-circle-value')];
    const shown=values.filter(v=>v.textContent.trim());
    if(values.length!==2 || shown.length!==1 || !shown.every(v=>v.getBoundingClientRect().top>=ringRect.bottom)) return false;
    return fills.every(f=>f.getAttribute('d')===d && f.getAttribute('pathLength')==='100');
  })()`;
  for (const [id, key, name] of [["codex", null, "Codex"], ["antigravity", "gemini-7d", "Gemini"]]) {
    for (const [pct, tone] of [[0, "is-danger"], [25, "is-warn"], [50, "is-good"], [100, "is-full"]]) {
      await evaluate(`quotaAgents=[weeklyFixture(${JSON.stringify(id)},${pct},${JSON.stringify(key)})];applyAgentStatsResponse({agents:quotaAgents})`);
      await check(singleGeometry);
      await check(`(()=>{
        const c=document.querySelector('#agent-stats-home .agent-stats-circle');
        const label=c.getAttribute('aria-label');
        const shown=[...c.querySelectorAll('.agent-stats-circle-value')].filter(v=>v.textContent.trim());
        const fills=[...c.querySelectorAll('.agent-stats-arc-fill')];
        const track=c.querySelector('.agent-stats-arc-track');
        return label===${JSON.stringify(`${name}, 7 天 ${pct}%`)} && !label.includes('5 小时') && !label.includes('暂无数据')
          && shown.length===1 && shown[0].textContent==='${pct}%' && shown[0].classList.contains('${tone}')
          && (${pct}===0 ? fills.length===0
            : fills.length===1 && fills[0].getAttribute('stroke-dasharray')==='${pct} 100'
              && fills[0].classList.contains('${tone}')
              && Math.abs(fills[0].getPointAtLength(fills[0].getTotalLength()*${pct / 100}).x-track.getPointAtLength(track.getTotalLength()*${pct / 100}).x)<0.02
              && Math.abs(fills[0].getPointAtLength(fills[0].getTotalLength()*${pct / 100}).y-track.getPointAtLength(track.getTotalLength()*${pct / 100}).y)<0.02);
      })()`);
      if (id === "codex" && pct === 50) await screenshot("quota-single-week-50-final", "#agent-stats-home");
      if (id === "codex" && pct === 100) await screenshot("quota-single-week-100-final", "#agent-stats-home");
      if (id === "antigravity" && pct === 50) await screenshot("quota-single-week-gemini-final", "#agent-stats-home");
    }
    await evaluate(`quotaAgents=[weeklyFixture(${JSON.stringify(id)},50,${JSON.stringify(key)})];applyAgentStatsResponse({agents:quotaAgents});document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))`);
    await check("document.querySelectorAll('.agent-stats-pop-row').length===1 && document.querySelector('.agent-stats-pop-label').textContent==='7d 额度' && document.querySelector('.agent-stats-pop-val').textContent==='50%' && !document.querySelector('.agent-stats-pop-list').textContent.includes('5h') && !document.querySelector('.agent-stats-pop-list').textContent.includes('暂无数据')");
    if (id === "codex") await screenshot("quota-single-week-popover-final", ".agent-stats-popover");
    await evaluate("closeAgentStatsPopover()");
  }
  await evaluate("quotaAgents=[weeklyFixture('codex',null)];applyAgentStatsResponse({agents:quotaAgents})");
  await check("document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label')==='Codex, 7 天 暂无数据' && [...document.querySelectorAll('#agent-stats-home .agent-stats-circle-value')].every(v=>!v.textContent.trim()) && document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill').length===0");
  await evaluate("applyAgentStatsResponse({agents:quotaAgents});document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("document.querySelectorAll('.agent-stats-pop-row').length===1 && document.querySelector('.agent-stats-pop-val').textContent==='暂无数据' && !document.querySelector('.agent-stats-pop-list').textContent.includes('5h')");
  await evaluate("closeAgentStatsPopover()");
  // Bar mode: only the weekly bar and weekly labels.
  await evaluate("switchView('board')");
  await poll(()=>evaluate("document.querySelector('#agent-stats-board').getBoundingClientRect().width>0"));
  await evaluate("quotaAgents=[weeklyFixture('codex',50)];applyAgentStatsResponse({agents:quotaAgents})");
  await check("document.querySelectorAll('#agent-stats-board .agent-stats-dual-line').length===1 && document.querySelector('#agent-stats-board .agent-stats-dual-line').getAttribute('aria-label').includes('1 周额度 50%') && !document.querySelector('#agent-stats-board .agent-stats-dual-bars').textContent.includes('5h') && !document.querySelector('#agent-stats-board .agent-stats-dual-bars').getAttribute('aria-label')?.includes('5h')");
  await check("document.querySelector('#agent-stats-board .agent-stats-track').getAttribute('aria-label')==='Codex 1 周额度 剩余 50%' && document.querySelector('#agent-stats-board .agent-stats-track').getAttribute('aria-valuenow')==='50' && document.querySelector('#agent-stats-board .agent-stats-fill').style.width==='50%' && document.querySelector('#agent-stats-board .agent-stats-pct').textContent==='50%'");
  await evaluate("document.querySelector('#agent-stats-board .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("document.querySelectorAll('.agent-stats-pop-row').length===1 && document.querySelector('.agent-stats-pop-label').textContent==='7d 额度' && document.querySelector('.agent-stats-pop-val').textContent==='50%' && !document.querySelector('.agent-stats-pop-list').textContent.includes('5h')");
  await screenshot("quota-single-week-board-final", "#agent-stats-board");
  await screenshot("quota-single-week-board-popover-final", ".agent-stats-popover");
  await evaluate("closeAgentStatsPopover()");
  // Refresh response adding a 0% five-hour window restores both cycles.
  await evaluate("switchView('home')");
  await poll(()=>evaluate("view==='home' && document.querySelector('#agent-stats-home').getBoundingClientRect().width>0"));
  await evaluate(`window.quotaRestoreApi=api;
    window.restoredFixture={...weeklyFixture("codex",50),quota:{status:"ready",windows:[{window_minutes:300,remaining:0},{window_minutes:10080,remaining:50}]}};
    quotaAgents=[restoredFixture];
    api=async (p,m)=>p.startsWith("/agent-stats/refresh-quota")&&m==="POST" ? {agents:[restoredFixture]} : quotaRestoreApi(p,m);
    window.pendingRestore=refreshAgentQuota(restoredFixture);`);
  await poll(()=>evaluate("!agentStatsRefreshingIds.size"));
  await check("document.querySelectorAll('#agent-stats-home .agent-stats-arc-track').length===2 && document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label')==='Codex, 5 小时 0%, 7 天 50%' && document.querySelectorAll('#agent-stats-home .agent-stats-arc-fill').length===1 && [...document.querySelectorAll('#agent-stats-home .agent-stats-circle-value')].filter(v=>v.textContent.trim()).map(v=>v.textContent).join(',')==='0%,50%'");
  await evaluate("document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("[...document.querySelectorAll('.agent-stats-pop-label')].map(x=>x.textContent).join(',')==='5h 额度,7d 额度' && [...document.querySelectorAll('.agent-stats-pop-val')].map(x=>x.textContent).join(',')==='0%,50%'");
  await screenshot("quota-dual-cycle-final", "#agent-stats-home");
  await evaluate("closeAgentStatsPopover()");
  await evaluate("switchView('board')");
  await poll(()=>evaluate("document.querySelector('#agent-stats-board').getBoundingClientRect().width>0"));
  await check("document.querySelectorAll('#agent-stats-board .agent-stats-dual-line').length===2 && [...document.querySelectorAll('#agent-stats-board .agent-stats-dual-line')].map(x=>x.getAttribute('aria-label').includes('5h 额度 0%')||x.getAttribute('aria-label').includes('1 周额度 50%')).every(Boolean)");
  await evaluate("api=quotaRestoreApi;switchView('home')");
  await poll(()=>evaluate("view==='home'"));
  // Regression: five-hour only, empty data, failed reads and disabled state keep their original wording.
  await evaluate(`quotaAgents=[{...weeklyFixture("codex",50),quota:{status:"ready",windows:[{window_minutes:300,remaining:40}]}}];applyAgentStatsResponse({agents:quotaAgents})`);
  await check("document.querySelectorAll('#agent-stats-home .agent-stats-arc-track').length===2 && document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label')==='Codex, 5 小时 40%, 7 天 暂无数据' && [...document.querySelectorAll('#agent-stats-home .agent-stats-circle-value')].filter(v=>v.textContent.trim()).map(v=>v.textContent).join(',')==='40%'");
  await evaluate("document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("[...document.querySelectorAll('.agent-stats-pop-label')].map(x=>x.textContent).join(',')==='5h 额度,7d 额度' && [...document.querySelectorAll('.agent-stats-pop-val')].map(x=>x.textContent).join(',')==='40%,暂无数据'");
  await evaluate("closeAgentStatsPopover();quotaAgents=[{...weeklyFixture('codex',50),quota:{status:'ready',windows:[]}}];applyAgentStatsResponse({agents:quotaAgents})");
  await check("document.querySelectorAll('#agent-stats-home .agent-stats-arc-track').length===2 && document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label')==='Codex, 5 小时 暂无数据, 7 天 暂无数据'");
  await evaluate("document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("document.querySelectorAll('.agent-stats-pop-row').length===2 && [...document.querySelectorAll('.agent-stats-pop-val')].map(x=>x.textContent).join(',')==='暂无数据,暂无数据'");
  await evaluate("closeAgentStatsPopover();quotaAgents=[{...weeklyFixture('codex',50),quota:{status:'failed',windows:[{window_minutes:10080,remaining:50}]}}];applyAgentStatsResponse({agents:quotaAgents})");
  await check("document.querySelector('#agent-stats-home .agent-stats-circle.is-stale') && document.querySelector('#agent-stats-home .agent-stats-row-msg').textContent==='失败·旧快照' && document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label')==='Codex, 7 天 50%'");
  await evaluate("quotaAgents=[{...weeklyFixture('codex',null),quota:{status:'failed',windows:[]}}];applyAgentStatsResponse({agents:quotaAgents})");
  await check("document.querySelector('#agent-stats-home .agent-stats-row-msg').textContent==='查询失败' && !document.querySelector('#agent-stats-home .agent-stats-arc-fill')");
  await evaluate("quotaAgents=[{...weeklyFixture('codex',null),quota:{status:'disabled',windows:[]}}];applyAgentStatsResponse({agents:quotaAgents})");
  await check("document.querySelector('#agent-stats-home .agent-stats-row-msg').textContent==='未开启' && !document.querySelector('#agent-stats-home .agent-stats-arc-fill') && document.querySelectorAll('#agent-stats-home .agent-stats-arc-track').length===2 && document.querySelector('#agent-stats-home .agent-stats-circle').getAttribute('aria-label')==='Codex, 5 小时 暂无数据, 7 天 暂无数据'");
  await evaluate("quotaAgents=[quotaFixture('codex',7,85),quotaFixture('claude',62,61),quotaFixture('antigravity',100,0)];applyAgentStatsResponse({agents:quotaAgents})");
  await evaluate("switchView('home');document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("!!document.querySelector('.agent-stats-popover')");
  await screenshot("quota-hover-final");
  await evaluate("document.querySelector('#agent-stats-home .agent-stats-row').dispatchEvent(new MouseEvent('mouseleave'))");
  await poll(()=>evaluate("!document.querySelector('.agent-stats-popover')"));
  // Keep real refresh state transitions, but gate fixture API responses.
  await evaluate(`quotaAgents=[quotaFixture("codex",7,85),quotaFixture("claude",62,61),quotaFixture("antigravity",100,0)];
    quotaAgents[2].quota.paused=true;
    applyAgentStatsResponse({agents:quotaAgents});
    api=(p,m)=>p.startsWith("/agent-stats/refresh-quota") && m==="POST" ? new Promise((resolve,reject)=>{window.finishQuota=()=>resolve({agents:quotaAgents});window.failQuota=()=>reject(new Error("fixture failure"))}) : p==="/agent-stats" ? Promise.resolve({agents:quotaAgents}) : originalQuotaTestApi(p,m);
    window.spinGeometry=(host)=> [...document.querySelectorAll(host+" .agent-stats-quota-spinner")].map(spin=>{
      const r=spin.getBoundingClientRect(), q=spin.parentElement.getBoundingClientRect(), css=getComputedStyle(spin);
      const tracks=[...spin.parentElement.querySelectorAll(".agent-stats-track")].map(t=>t.getBoundingClientRect());
      const cx=r.x+r.width/2, cy=r.y+r.height/2;
      const trackX=tracks.length?(Math.min(...tracks.map(t=>t.left))+Math.max(...tracks.map(t=>t.right)))/2:null;
      const trackY=tracks.length?(Math.min(...tracks.map(t=>t.top))+Math.max(...tracks.map(t=>t.bottom)))/2:null;
      const pct=spin.parentElement.querySelector(".agent-stats-pct")?.getBoundingClientRect();
      const counts=spin.closest(".agent-stats-row").querySelector(".agent-stats-counts").getBoundingClientRect();
      const panel=spin.closest(".agent-stats").getBoundingClientRect();
      return {trackX:trackX===null?null:cx-trackX,trackY:trackY===null?null:cy-trackY,
        clear:(!pct||cx+7<=pct.left)&&cx+7<=counts.left,
        contained:cx-7>=panel.left&&cx+7<=panel.right&&cy-7>=panel.top&&cy+7<=panel.bottom,
        right:q.right-cx,top:cy-q.top,height:spin.offsetHeight,border:css.borderTopWidth,rightColor:css.borderRightColor,
        id:spin.closest(".agent-stats-row").dataset.agent,x:r.x+r.width/2-q.x,y:r.y+r.height/2-q.y,size:spin.offsetWidth,time:spin.getAnimations()[0]?.currentTime,transform:css.transform,color:css.borderTopColor,background:getComputedStyle(spin.closest(".agent-stats-row")).backgroundColor,label:spin.getAttribute("aria-label")};
    });
    window.quotaLayout=(host)=>[...document.querySelectorAll(host+" .agent-stats-pct, "+host+" .agent-stats-circle-value, "+host+" .agent-stats-counts, "+host+" .agent-stats-track, "+host+" .agent-stats-ring")].map(x=>{const r=x.getBoundingClientRect();return [r.x,r.y,r.width,r.height]});
  `);
  for (const [viewName, narrow] of [["home",false],["board",false],["board",true]]) {
    const host = "#agent-stats-"+viewName;
    await evaluate(`switchView('${viewName}')`);
    await poll(()=>evaluate(`document.querySelector('${host}').getBoundingClientRect().width>0`));
    if (viewName==="board") {
      if (narrow) await evaluate("document.querySelector('#agent-stats-board').style.width='146px'");
      const widths = await evaluate(`(()=>[...document.querySelectorAll('#agent-stats-board .agent-stats-quota:has(.agent-stats-dual-bars)')].map(q=>{
        const track=q.querySelector('.agent-stats-track'),pct=q.querySelector('.agent-stats-pct'),counts=q.closest('.agent-stats-row').querySelector('.agent-stats-counts');
        const width=track.getBoundingClientRect().width, gap=counts.getBoundingClientRect().left-pct.getBoundingClientRect().right;
        const padding=getComputedStyle(q).paddingRight;
        q.style.paddingRight='18px';
        const oldWidth=track.getBoundingClientRect().width;
        q.style.removeProperty('padding-right');
        return {width,oldWidth,gap,padding};
      }))()`);
      assert.ok(widths.length>=2);
      for (const w of widths) {
        assert.equal(w.padding,"0px");
        assert.ok(Math.abs(w.width-w.oldWidth-18)<=1 && w.gap<=5,JSON.stringify(w));
      }
      console.log("board width", narrow?"narrow":"normal",JSON.stringify(widths));
    }
    for (const all of [false,true]) {
      const name = "spinner-"+viewName+(narrow?"-narrow":"")+"-"+(all?"all":"single");
      const layout = await evaluate(`quotaLayout('${host}')`);
      await screenshot(name+"-before-final",host);
      await evaluate(all ? "window.pendingQuota=refreshAllAgentQuota()" : "window.pendingQuota=refreshAgentQuota(quotaAgents[0])");
      const samples = [];
      for (let i=0;i<=8;i++) {
        if(i) await new Promise(resolve=>setTimeout(resolve,188));
        const sample = await evaluate(`spinGeometry('${host}')`);
        assert.equal(sample.length,all?2:1);
        for (const [j,spin] of sample.entries()) {
          assert.ok(spin.size===14 && spin.height===14 && spin.border==="2px" && spin.label==="正在查询额度");
          assert.equal(spin.color,"rgb(0, 86, 179)");
          assert.equal(spin.rightColor,"rgb(0, 86, 179)");
          assert.ok(spin.contained,JSON.stringify(spin));
          if(viewName==="board") {
            assert.ok(Math.abs(spin.trackX)<=1 && Math.abs(spin.trackY)<=1 && spin.clear,JSON.stringify(spin));
          } else {
            assert.ok(Math.abs(spin.right-7)<=1 && Math.abs(spin.top-7)<=1,JSON.stringify(spin));
          }
          if(i) {
            assert.ok(Math.abs(spin.x-samples[0][j].x)<=1);
            assert.ok(Math.abs(spin.y-samples[0][j].y)<=1);
          }
        }
        assert.deepEqual(await evaluate(`quotaLayout('${host}')`), layout);
        samples.push(sample);
        if(i===1) await screenshot(name+"-during-final",host);
      }
      assert.deepEqual(await evaluate(`quotaLayout('${host}')`), layout);
      await evaluate("finishQuota()");
      await poll(()=>evaluate("!agentStatsAllRefreshing && !agentStatsRefreshingIds.size"));
      await check(`!document.querySelector('${host} .agent-stats-quota-spinner')`);
      assert.deepEqual(await evaluate(`quotaLayout('${host}')`), layout);
      await screenshot(name+"-after-final",host);
      assert.ok(samples[8][0].time-samples[0][0].time>=1500);
      assert.ok(new Set(samples.map(sample=>sample[0].transform)).size>=8);
      console.log(name, JSON.stringify(samples));
    }
  }
  await evaluate("agentStatsData=null;drawAgentStats()");
  await check("[...document.querySelectorAll('.agent-stats-loading .agent-stats-spinner')].length===2 && [...document.querySelectorAll('.agent-stats-loading .agent-stats-spinner')].every(s=>parseFloat(getComputedStyle(s).width)>=12 && s.getAttribute('aria-label'))");
  await evaluate("applyAgentStatsResponse({agents:quotaAgents})");
  await send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
  await evaluate("refreshAgentQuota(quotaAgents[0],{automatic:true})");
  await check("[...document.querySelectorAll('.agent-stats-quota-spinner')].every(s=>getComputedStyle(s).animationName==='none' && s.getAttribute('aria-label'))");
  await evaluate("failQuota()");
  await poll(()=>evaluate("!agentStatsRefreshingIds.size"));
  await check("!document.querySelector('.agent-stats-quota-spinner')");
  await send("Emulation.setEmulatedMedia",{features:[]});
  await evaluate("refreshAgentQuota(quotaAgents[0])");
  await evaluate("failQuota()");
  await poll(()=>evaluate("!agentStatsRefreshingIds.size"));
  await check("!document.querySelector('.agent-stats-quota-spinner') && agentStatsError.includes('fixture failure')");
  await evaluate("applyAgentStatsResponse({agents:quotaAgents});switchView('home')");
  await evaluate("window.quotaLog=null;openCLIRuns=id=>quotaLog=id;document.querySelector('#agent-stats-home .agent-stats-counts').click()");
  await check("quotaLog==='codex'");
  await evaluate("window.quotaRefresh=null;loadAgentStats=(refresh,agent)=>quotaRefresh=[refresh,agent.id];document.querySelector('#agent-stats-home .agent-stats-ring').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
  await check("quotaRefresh.join(',')==='true,codex'");
  await rightClick('#agent-stats-home .agent-stats-ring');
  await check("!!document.querySelector('.context-menu')");
  // Confirm the real layout releases the panel's height, including on navigation.
  await evaluate(`closeContextMenu();closeAgentStatsPopover();
    window.visibilityAgents=[{...quotaFixture("codex",null,null),active:true,enabled:false,state:"off",quota:{status:"disabled"},active_runs:[]},
      {...quotaFixture("claude",85,85),active:false}];
    loadAgentStats=async()=>applyAgentStatsResponse({agents:visibilityAgents});
    document.querySelector("#agent-stats-home").removeAttribute("style");
    applyAgentStatsResponse({agents:visibilityAgents});
    window.fillVisibilityList=selector=>{
      const list=document.querySelector(selector);
      list.replaceChildren(...Array.from({length:80},(_,i)=>el("div",{style:"height:28px;min-height:28px"}, "Fixture item "+(i+1))));
      return list;
    };
    window.checkEnd=selector=>{const list=document.querySelector(selector);list.scrollTop=list.scrollHeight;
      return list.scrollTop>0 && list.lastElementChild.getBoundingClientRect().bottom<=list.getBoundingClientRect().bottom+1};
    window.hiddenPanels=()=>[...document.querySelectorAll(".agent-stats")].every(host=>host.hidden && !host.childElementCount && host.getBoundingClientRect().height===0);
  `);
  await send("Emulation.setDeviceMetricsOverride",{width:1500,height:800,deviceScaleFactor:1,mobile:false});
  await check("[...document.querySelectorAll('.agent-stats')].every(h=>h.querySelectorAll('.agent-stats-row').length===1 && h.querySelector('[data-agent=codex]'))");
  const agendaList="#home-view .home-agenda > :not(.wb-panel-head)";
  const todoList="#home-view .home-outlook-todos > :not(.wb-panel-head)";
  await evaluate(`fillVisibilityList('${agendaList}');fillVisibilityList('${todoList}')`);
  const homeDimensions=()=>evaluate("['.home-column','.home-grid > :last-child'].map(sel=>document.querySelector(sel).getBoundingClientRect().height)");
  const homeBefore=await homeDimensions();
  await screenshot("visibility-home-active-final");
  await evaluate("openAgentStatsPopover(document.querySelector('#agent-stats-home .agent-stats-row'),visibilityAgents[0]);visibilityAgents[0].active=false;applyAgentStatsResponse({agents:visibilityAgents})");
  await check("hiddenPanels() && !document.querySelector('.agent-stats-popover')");
  const homeAfter=await homeDimensions();
  assert.ok(homeAfter[0]>homeBefore[0] && homeAfter[1]===homeBefore[1], JSON.stringify({homeBefore,homeAfter}));
  await check(`checkEnd('${agendaList}') && checkEnd('${todoList}')`);
  await screenshot("visibility-home-empty-final");
  await evaluate("switchView('board')");
  await poll(()=>evaluate("view==='board' && !document.querySelector('#board-sidebar').hidden"));
  await evaluate("document.querySelector('#board-sidebar').classList.remove('collapsed');visibilityAgents[0].active=true;applyAgentStatsResponse({agents:visibilityAgents});fillVisibilityList('#board-filters')");
  const boardBefore=await evaluate("document.querySelector('#board-filters').clientHeight");
  await screenshot("visibility-board-active-final");
  await evaluate("visibilityAgents[0].active=false;applyAgentStatsResponse({agents:visibilityAgents})");
  await check("hiddenPanels() && checkEnd('#board-filters')");
  const boardAfter=await evaluate("document.querySelector('#board-filters').clientHeight");
  assert.ok(boardAfter>boardBefore, JSON.stringify({boardBefore,boardAfter}));
  await screenshot("visibility-board-empty-final");
  await evaluate("document.querySelector('#board-sidebar-toggle').click();document.querySelector('#board-sidebar-toggle').click()");
  await check("hiddenPanels()");
  await evaluate("switchView('home')");
  await poll(()=>evaluate("view==='home' && !document.querySelector('#home-view').hidden"));
  await check("hiddenPanels()");
  await send("Emulation.setDeviceMetricsOverride",{width:480,height:800,deviceScaleFactor:1,mobile:false});
  await check("hiddenPanels()");
  await screenshot("visibility-home-narrow-final");
  await evaluate("visibilityAgents[0].active=true;applyAgentStatsResponse({agents:visibilityAgents})");
  await check("!document.querySelector('#agent-stats-home').hidden && document.querySelectorAll('#agent-stats-home .agent-stats-row').length===1");
  await evaluate("agentStatsData=undefined;agentStatsError='';drawAgentStats()");
  await check("[...document.querySelectorAll('.agent-stats')].every(h=>!h.hidden && h.querySelector('.agent-stats-loading'))");
  await evaluate("agentStatsError='fixture error';drawAgentStats()");
  await check("[...document.querySelectorAll('.agent-stats')].every(h=>!h.hidden && h.querySelector('.agent-stats-error'))");
  console.log("Visibility dimensions", {homeBefore,homeAfter,boardBefore,boardAfter});
  // Restore the real API and exercise persisted configuration in the isolated server.
  await send("Page.navigate",{url:"http://127.0.0.1:18795/?visibility=1#agent-config"});
  await poll(()=>evaluate("view==='agent-config' && !!agentCLISettings && !!document.querySelector('#config-cli-panel form')"));
  for (const active of [true,false,true]) {
    await evaluate(`agentCLISettings.agents.forEach(agent=>agent.active=${active} && agent.id==="codex");renderAgentCLI();window.savingVisibility=updateAgentCLI(true)`);
    await poll(()=>evaluate("!agentCLIBusy && agentCLIMessage===String.fromCharCode(0x5df2,0x4fdd,0x5b58)"));
    await evaluate("switchView('home')");
    await poll(()=>evaluate(`view==='home' && document.querySelector('#agent-stats-home').hidden===${!active}`));
    await check(`document.querySelectorAll('#agent-stats-home .agent-stats-row').length===${active?1:0}`);
    if (!active) {
      await send("Page.reload");
      await poll(()=>evaluate("view==='home' && Array.isArray(agentStatsData?.agents) && document.querySelector('#agent-stats-home').hidden"));
      await check("!document.querySelector('#agent-stats-home').childElementCount");
    }
    await evaluate("switchView('board')");
    await poll(()=>evaluate(`view==='board' && document.querySelector('#agent-stats-board').hidden===${!active}`));
    await evaluate("switchView('agent-config')");
    await poll(()=>evaluate("view==='agent-config' && !!agentCLISettings && !!document.querySelector('#config-cli-panel form')"));
  }
  // Global toast placement uses the actual visible quota bounds.
  for (const page of ["board", "home"]) {
    await evaluate(`switchView('${page}')`);
    await poll(()=>evaluate(`view==='${page}' && !document.querySelector('#agent-stats-${page}').hidden`));
    for (const [width,height] of [[1440,900],[1024,768],[683,512]]) {
      await send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
      await evaluate("toast('Saved', 'success', null, 100)");
      await check(`(()=>{const t=$('toast').getBoundingClientRect(),q=$('agent-stats-${page}').getBoundingClientRect();return t.left>=0 && t.right<=innerWidth && t.top>=0 && t.bottom<=innerHeight && (t.right<=q.left || t.left>=q.right || t.bottom<=q.top || t.top>=q.bottom)})()`);
      await poll(()=>evaluate("!$('toast').matches(':popover-open')"));
      await evaluate("toast('Error\\n'+ 'Long detail\\n'.repeat(100),'error')");
      await check(`(()=>{const t=$('toast').getBoundingClientRect(),q=$('agent-stats-${page}').getBoundingClientRect();return t.left>=0 && t.right<=innerWidth && t.top>=0 && t.bottom<=innerHeight && (t.right<=q.left || t.left>=q.right || t.bottom<=q.top || t.top>=q.bottom) && $('toast').querySelector('.toast-detail').scrollHeight>$('toast').querySelector('.toast-detail').clientHeight})()`);
      await screenshot(`toast-${page}-${width}-final`);
      await check(`(()=>{const q=$('agent-stats-${page}').getBoundingClientRect();const x=q.left+q.width/2,y=q.top+q.height/2;return y>=innerHeight || y<0 || !document.elementFromPoint(x,y)?.closest('#toast')})()`);
      if (width===1440) {
        await send("Emulation.setDeviceMetricsOverride",{width:960,height:600,deviceScaleFactor:1,mobile:false});
        await poll(()=>evaluate(`(()=>{const t=$('toast').getBoundingClientRect(),q=$('agent-stats-${page}').getBoundingClientRect();return t.left>=0 && t.right<=innerWidth && t.top>=0 && t.bottom<=innerHeight && (t.right<=q.left || t.left>=q.right || t.bottom<=q.top || t.top>=q.bottom)})()`));
        await screenshot(`toast-${page}-resize-final`);
      }
      await evaluate("$('toast').querySelector('.toast-close').click()");
      await check("!$('toast').matches(':popover-open')");
    }
  }
  await evaluate("window.toastInput=document.createElement('input');document.body.append(toastInput);toastInput.focus();toast('Saved','success')");
  await check("document.activeElement===toastInput");
  await evaluate("window.toastDialog=document.createElement('dialog');toastDialog.append(document.createElement('input'));document.body.append(toastDialog);toastDialog.showModal();toastDialog.firstChild.focus();toast('Error','error')");
  await check("document.activeElement===toastDialog.firstChild && $('toast').parentElement===toastDialog");
  await evaluate("$('toast').querySelector('.toast-close').click();toastDialog.close()");
  ws.close();
  console.log("Agent stats browser checks passed.");
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
