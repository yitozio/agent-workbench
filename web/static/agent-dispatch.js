"use strict";

const cliDispatchInFlight = new Set();

function cliDispatchMenu(selected) {
  return [
    {stage: "planning", label: "用 CLI 规划", eligible: canPlanBoardItem},
    {stage: "execution", label: "用 CLI 执行",
      eligible: ({kind, item}) => kind === "task" && ["approved", "queued"].includes(columnOf(item)) && !item.waiting_on?.length},
  ].map(({stage, label, eligible}) => {
    const entries = selected.filter(eligible);
    return {label, disabled: !entries.length,
      title: entries.length ? "" : "没有状态和依赖均符合该阶段的条目",
      children: () => loadCLIDispatchChoices(stage, entries, selected.length - entries.length)};
  });
}

async function loadCLIDispatchChoices(stage, entries, skipped) {
  const groups = new Map();
  for (const {kind, item} of entries) {
    if (!groups.has(item.project_id)) groups.set(item.project_id, {project_id: item.project_id, stage, tasks: [], todos: []});
    groups.get(item.project_id)[kind === "task" ? "tasks" : "todos"].push(item.id);
  }
  const copy = {label: "复制提示词…", run: () => stage === "planning" ? planBoardItems(entries, null)
    : showTaskPrompt("executor", entries.map(({item}) => item))};
  try {
    const config = await api("/settings/agent-cli");
    const options = [config[stage], ...config[stage + "_alternatives"]];
    const order = new Set([...options.map(option => option.agent), ...config.agents.map(agent => agent.id)]);
    const agents = new Map(config.agents.map(agent => [agent.id, agent]));
    const children = await Promise.all([...order].filter(id => agents.has(id)).map(async id => {
      const agent = agents.get(id);
      const position = options.findIndex(option => option.agent === id);
      const option = options[position] || {};
      const role = position === 0 ? "默认" : position > 0 ? "备选 " + position : "其他";
      const label = [agent.name, role, option.model || "CLI 默认模型", option.effort || "CLI 默认深度"].join(" · ");
      const reason = !agent.enabled ? "未手动开启" : agent.probe?.state !== "available"
        ? agent.probe?.reason || "CLI 不可用" : "";
      if (reason) return {label: label + " · " + reason, title: reason, disabled: true};
      const bodies = [...groups.values()].map(group => ({...group, agent: id}));
      const preview = await Promise.allSettled(bodies.map(body => api("/agent-dispatch/preview", "POST", body)));
      const requests = [];
      const failures = [];
      let count = 0;
      const directories = [];
      preview.forEach((result, index) => {
        if (result.status === "rejected") {
          failures.push(result.reason.message);
          return;
        }
        const info = result.value;
        const opensDirectory = ["directory", "unverified"].includes(info.decision.mode);
        if (opensDirectory) directories.push(info.cwd);
        count += info.tasks.length;
        requests.push({body: {...bodies[index], accept_directory: opensDirectory, preview_token: info.preview_token},
          name: info.project});
      });
      const details = failures.join("；");
      const directoryLabel = directories.length ? " · 在项目目录新开 CLI：" + directories.join("、") : "";
      return {
        label: label + " · " + count + " 项" + directoryLabel + (details ? " · " + details : ""),
        title: details,
        disabled: !requests.length,
        run: () => action(null, () => dispatchCLIProjects(requests, skipped + entries.length - count)),
      };
    }));
    return [...children, "-", copy];
  } catch (error) {
    return [{label: error.message, disabled: true}, "-", copy];
  }
}

async function dispatchCLIProjects(requests, skipped) {
  const keys = requests.map(({body}) => body.project_id + ":" + body.stage);
  if (keys.some(key => cliDispatchInFlight.has(key))) {
    toast("所选项目已有派发请求处理中", "warning");
    return;
  }
  keys.forEach(key => cliDispatchInFlight.add(key));
  try {
    const results = await Promise.allSettled(requests.map(({body}) => api("/agent-dispatch", "POST", body)));
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [requests[index].name + "：" + result.reason.message] : []);
    toast("已启动 " + (results.length - failures.length) + " 个项目 · 跳过 " + skipped + " 项" +
      (failures.length ? " · " + failures.join("；") : ""), failures.length ? "warning" : "info");
    await refreshTasks();
  } finally {
    keys.forEach(key => cliDispatchInFlight.delete(key));
  }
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
