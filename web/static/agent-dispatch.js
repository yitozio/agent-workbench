"use strict";

function cliDispatchMenu(selected) {
  return [
    {stage: "planning", label: "用 CLI 规划…", eligible: canPlanBoardItem},
    {stage: "execution", label: "用 CLI 执行…",
      eligible: ({kind, item}) => kind === "task" && ["approved", "queued"].includes(columnOf(item))},
  ].map(({stage, label, eligible}) => {
    const entries = selected.filter(eligible);
    return {label, disabled: !entries.length,
      title: entries.length ? "" : "选中的项目待办或任务状态不适用于该阶段",
      run: () => action(null, () => openCLIDispatch(stage, entries, selected.length - entries.length))};
  });
}

async function openCLIDispatch(stage, entries, skipped) {
  const config = await api("/settings/agent-cli");
  const agents = config.agents.map(agent => [agent.id, agent.enabled ? agent.name : agent.name + "（未开启）"]);
  const defaultAgent = config[stage].agent;
  const chooser = select([["", "请选择 Agent"], ...agents], defaultAgent, {"aria-label": "Agent"});
  for (const option of chooser.options) {
    const info = config.agents.find(agent => agent.id === option.value);
    if (info && !info.enabled) option.disabled = true;
  }
  const preview = el("div", {"aria-live": "polite"});
  const groups = new Map();
  for (const {kind, item} of entries) {
    if (!groups.has(item.project_id)) groups.set(item.project_id, {project_id: item.project_id, stage, tasks: [], todos: []});
    groups.get(item.project_id)[kind === "task" ? "tasks" : "todos"].push(item.id);
  }
  const copy = button("复制提示词…", () => stage === "planning" ? planBoardItems(entries, null)
    : showTaskPrompt("executor", entries.map(({item}) => item)), "outline");
  let sequence = 0;
  let requests = [];
  const start = button("确认派发", event => action(event.currentTarget, async () => {
    chooser.disabled = copy.disabled = true;
    const results = await Promise.allSettled(requests.map(body =>
      api("/agent-dispatch", "POST", {...body, accept_directory: true})));
    if ($("dialog").open && preview.isConnected) {
      preview.replaceChildren(...results.map((result, index) =>
        el("p", {}, result.status === "fulfilled"
          ? "已请求启动，运行编号 " + result.value.run_id
          : (entries.find(({item}) => item.project_id === requests[index].project_id)?.item.project_name || "项目") + " · " + result.reason.message)));
      start.remove();
      preview.append(button("查看运行结果", () => action(null, openCLIRuns)));
    }
    await refreshTasks();
  }), "primary");
  const validate = async () => {
    const generation = ++sequence;
    start.disabled = true;
    const bodies = [...groups.values()].map(body => ({...body, agent: chooser.value}));
    if (!chooser.value) {
      preview.replaceChildren(el("p", {}, "选择 Agent 后检查项目目录和阶段参数。"));
      return;
    }
    const chosen = config.agents.find(agent => agent.id === chooser.value);
    if (chosen && !chosen.enabled) {
      preview.replaceChildren(el("p", {class: "alert"}, chosen.name + " 未手动开启，请先在 Agent 配置页打开开关。"));
      return;
    }
    preview.replaceChildren(el("p", {}, "正在检查 CLI 和项目目录…"));
    const results = await Promise.allSettled(bodies.map(body => api("/agent-dispatch/preview", "POST", body)));
    if (generation !== sequence || !preview.isConnected) return;
    requests = [];
    let directory = false;
    preview.replaceChildren(...results.map((result, index) => {
      if (result.status === "rejected") return el("p", {class: "alert"}, result.reason.message);
      const info = result.value;
      requests.push(bodies[index]);
      directory ||= ["directory", "unverified"].includes(info.decision.mode);
      return el("section", {class: "agent-dispatch-preview"},
        el("h3", {}, info.project), el("code", {}, info.cwd),
        el("p", {}, info.agent + " · 模型 " + (info.model || "CLI 默认") + " · 深度 " + (info.effort || "CLI 默认")),
        el("p", {}, info.decision.reason),
        el("ul", {}, info.tasks.map(task => el("li", {}, (task.todo ? "先转为任务 · " : task.id + " · ") + task.title))));
    }));
    start.textContent = directory ? "确认在项目目录新开 CLI" : "确认派发";
    start.disabled = requests.length !== groups.size;
  };
  chooser.addEventListener("change", validate);
  dialog(stage === "planning" ? "CLI 规划" : "CLI 执行",
    field("Agent", chooser), skipped ? el("p", {}, "已跳过 " + skipped + " 项不适用条目") : null,
    preview, el("div", {class: "form-actions"}, button("取消", () => $("dialog").close()), copy, start));
  await validate();
}

async function openCLIRuns() {
  const {runs} = await api("/agent-dispatch/runs");
  const labels = {running: "运行中", completed: "进程完成", failed: "失败",
    unknown: "发送结果未知", acknowledged: "已核实", stopped: "已停止"};
  dialog("CLI 运行",
    runs.length ? el("ul", {}, runs.map(run => el("li", {},
      el("strong", {}, run.agent + " · " + (run.stage === "planning" ? "规划" : "执行") + " · " + labels[run.result]),
      el("p", {}, run.cwd + " · " + run.tasks.join("、")),
      el("small", {}, run.started + (run.ended ? " → " + run.ended : "")),
      run.result === "running" ? button("停止…", () => action(null, async () => {
        if (!await askConfirm({title: "停止 CLI", message: "终止当前 Agent 进程。已写入的项目内容会保留。", confirmLabel: "停止"})) return;
        await api("/agent-dispatch/runs/" + run.id + "/stop", "POST");
        await openCLIRuns();
      })) : null,
      run.result === "unknown" ? button("核实后解除锁定…", () => action(null, async () => {
        if (!await askConfirm({title: "解除派发锁定", message: "仅在已核实 Agent 没有继续执行这次任务时解除锁定。", confirmLabel: "已核实"})) return;
        await api("/agent-dispatch/runs/" + run.id + "/acknowledge", "POST");
        await openCLIRuns();
      })) : null))) : el("p", {}, "暂无运行记录"),
    el("div", {class: "form-actions"}, button("刷新", () => action(null, openCLIRuns)), button("关闭", () => $("dialog").close())));
}
