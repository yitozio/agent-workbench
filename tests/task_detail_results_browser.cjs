const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, "..");
const os = require("node:os");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-detail-results-"));
const output = process.env.DETAIL_SCREENSHOTS;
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
  await poll(()=>evaluate("typeof el==='function' && typeof taskRounds==='function'"));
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
  const task = await create("任务详情优化验收", "draft");
  const folder = path.join(projects, "Fixture", ".workbench", "tasks", "assets", task.id);
  fs.mkdirSync(folder, {recursive: true});
  const sizes = [[480,180],[320,240],[180,320]];
  for (let i=0;i<sizes.length;i++) {
    const [width,height] = sizes[i];
    const png = await evaluate(`(()=>{const canvas=document.createElement('canvas');canvas.width=${width};canvas.height=${height};
      const ctx=canvas.getContext('2d');ctx.fillStyle='#e9edf4';ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.fillStyle='#246bc1';ctx.fillRect(12,12,canvas.width-24,32);ctx.fillStyle='#fff';ctx.font='18px sans-serif';
      ctx.fillText(['Initial','Expanded','Saved'][${i}],24,35);return canvas.toDataURL().split(',')[1]})()`);
    fs.writeFileSync(path.join(folder, `figure-${i}.png`), Buffer.from(png,"base64"));
  }
  const bullets = "- **第一项完成。** 补充说明。\n- **第二项完成。** 保留条件。";
  const result = [
    "- 做了什么：", "  - **新增设置。** 支持选择。", "  - **保存条件。** 再次打开仍保留。",
    "- 效果：",
    ...["初始页面显示默认条件。","点击展开高级设置。","保存后显示反馈。","缺图仍可阅读。"].flatMap((label,i)=>[
      "  - **"+label+"** 对应截图。", "    ![](assets/"+task.id+"/figure-"+i+".png)"
    ]),
    "- 验证：通过","- 未完成 / 风险：无","- 需要你做：无","- 如何验收：刷新页面"
  ].join("\n");
  await evaluate(`(()=>{const task=${JSON.stringify({...task, status:"review", project_id: project, sections:{}, rounds:[
    {index:2, request:"补充审核意见", plan:bullets, goal:bullets, criteria:bullets, result},
    {index:1, request:"历史原话", result:"旧版纯文本结果"}
  ]})};const host=el('div',{class:'task-panel-v2',style:'position:absolute;inset:0;background:var(--bg);overflow:auto;z-index:9999;padding:12px'});
  host.append(taskRounds(task).node);document.body.append(host);window.detailFixture=host;})()`);
  await poll(()=>evaluate("detailFixture.querySelectorAll('.md-image img').length===3 && [...detailFixture.querySelectorAll('.md-image img')].every(i=>i.complete&&i.naturalWidth) && detailFixture.textContent.includes('图片不存在')"));
  assert.equal(await evaluate("detailFixture.querySelectorAll('.task-ai-card strong').length"),12);
  assert.match(await evaluate("detailFixture.textContent"), /历史原话[\s\S]*旧版纯文本结果/);
  for (const width of [1100,420]) {
    await send('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
    const rectangles=await evaluate(`(()=>[...detailFixture.querySelectorAll('.md-image img')].map(i=>{const r=i.getBoundingClientRect();return {left:r.left,right:r.right,ratio:r.width/r.height,natural:i.naturalWidth/i.naturalHeight}}))()`);
    assert.equal(rectangles.length,3);
    for (const rect of rectangles) {
      assert.ok(Math.abs(rect.left-rectangles[0].left)<1,JSON.stringify(rectangles));
      assert.ok(rect.right<=width && Math.abs(rect.ratio-rect.natural)<.02,JSON.stringify(rect));
    }
    await evaluate("detailFixture.querySelector('.md-image').closest('li').scrollIntoView({block:'start'})");
    if (output) {
      const shot=await send('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(output,'detail-'+width+'.png'),Buffer.from(shot.data,'base64'));
      if(width===1100) {
        await evaluate("detailFixture.scrollTop=0");
        const planShot=await send('Page.captureScreenshot',{format:'png'});
        fs.writeFileSync(path.join(output,'detail-plan.png'),Buffer.from(planShot.data,'base64'));
      }
    }
    for(let i=0;i<3;i++) {
      assert.equal(await evaluate(`(()=>{const image=detailFixture.querySelectorAll('.md-image img')[${i}];image.closest('button').click();return document.querySelector('.task-image-preview img').src===image.src})()`),true);
      await evaluate("document.querySelector('.task-image-preview button').click()");
      await poll(()=>evaluate("!document.querySelector('.task-image-preview')"));
    }
    console.log(width, rectangles, "three previews and missing image passed");
  }
  ws.close();
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{server.kill();edge.kill();setTimeout(()=>process.exit(process.exitCode || 0),300).unref();});
