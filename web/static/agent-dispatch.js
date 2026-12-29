"use strict";

const cliDispatchInFlight = new Set();
let cachedAgentCLIConfig = null;
let cachedAgentCLIConfigPromise = null;

function cliDispatchMenu(selected) {
  return [
    {label: "立即派发", run: dispatchNow},
    {label: "定时派发…", run: () => action(null, () => scheduleDispatch(stage, agent, entries, {approveFirst}))},
    ...compatibleSchedulePackages(rows, stage, agent, entries).map(row => ({
      label: "加入到 " + schedulePackageLabel(row),
      run: () => action(null, () => scheduleDispatch(stage, agent, entries, {destination: row.id, approveFirst})),
    })),
  ];
}

function refreshCachedAgentCLIConfig() {
  if (cachedAgentCLIConfigPromise) return cachedAgentCLIConfigPromise;
  cachedAgentCLIConfigPromise = api("/settings/agent-cli").then(cfg => {
    cachedAgentCLIConfig = cfg;
    return cfg;
  }).catch(() => cachedAgentCLIConfig).finally(() => {
    cachedAgentCLIConfigPromise = null;
  });
  return cachedAgentCLIConfigPromise;
}

function stageDispatchOptions(stage, config) {
  return [config?.[stage], ...(config?.[stage + "_alternatives"] || [])];
}

// Only the agents explicitly configured for the stage (default + alternatives) may be offered or dispatched.
function configuredDispatchAgents(stage, config) {
  const agents = new Map((config?.agents || []).map(agent => [agent.id, agent]));
  return stageDispatchOptions(stage, config).flatMap((option, position) => {
    const agent = option?.agent ? agents.get(option.agent) : null;
    return agent ? [{option, agent, position}] : [];
  });
}

function getEffectiveDispatchMode(stage, config = cachedAgentCLIConfig) {
  const remembered = getLastDispatchMode(stage);
  const configured = configuredDispatchAgents(stage, config);
  const isAvailable = agent => Boolean(agent && agent.enabled && agent.probe?.state === "available");
  if (remembered === "copy" || remembered.startsWith("schedule:")) return remembered;
  if (remembered && configured.some(entry => entry.agent.id === remembered && isAvailable(entry.agent))) {
    return remembered;
  }
  for (const {agent} of configured) {
    if (isAvailable(agent)) return agent.id;
  }
  return "copy";
}

function resolveAgentModels(agent) {
  if (agent?.models?.models?.length) return agent.models.models;
  if (typeof agentCLIModels !== "undefined" && agent?.id) {
    const cached = agentCLIModels.get(agent.id)?.models;
    if (cached?.length) return cached;
  }
  return [];
}

function formatReadableModelSlug(modelId, effort = "") {
  const raw = String(modelId || "").trim();
  if (!raw) return "CLI 自动";
  const effortMap = {xhigh: "XHigh", high: "High", medium: "Medium", low: "Low"};
  const effortKey = String(effort || "").trim().toLowerCase();
  const suffixMatch = raw.match(/^(.*?)[-_](xhigh|high|medium|low)$/i);
  let base = raw;
  let detectedEffort = effortMap[effortKey] || effort;
  if (suffixMatch && suffixMatch[1]) {
    base = suffixMatch[1];
    if (!detectedEffort) detectedEffort = effortMap[suffixMatch[2].toLowerCase()] || suffixMatch[2];
  }
  let display = base;
  if (/^gemini[-_]/i.test(base) || /^claude[-_]/i.test(base)) {
    display = base.split(/[-_]+/).filter(Boolean).map(token => {
      if (/^\d+(\.\d+)*$/.test(token)) return token;
      const lower = token.toLowerCase();
      if (lower === "pro") return "Pro";
      if (lower === "flash") return "Flash";
      if (lower === "lite") return "Lite";
      if (lower === "opus") return "Opus";
      if (lower === "sonnet") return "Sonnet";
      if (lower === "haiku") return "Haiku";
      return token.charAt(0).toUpperCase() + token.slice(1);
    }).join(" ");
  }
  if (detectedEffort && !new RegExp(`\\b${detectedEffort}\\b`, "i").test(display)) {
    display = `${display} (${detectedEffort})`;
  }
  return display;
}

function formatCLIEffortLabel(effort) {
  const raw = String(effort || "").trim();
  if (!raw) return "";
  const effortMap = {xhigh: "XHigh", max: "Max", none: "None", high: "High", medium: "Medium", low: "Low"};
  return effortMap[raw.toLowerCase()] || raw;
}

function isLegacyCLIModelRecord(model, effort) {
  return model == null && effort == null;
}

function formatCLIModelEffort(model, effort) {
  if (isLegacyCLIModelRecord(model, effort)) return "未记录";
  const modelText = String(model || "").trim();
  const effortText = String(effort || "").trim();
  if (!modelText && !effortText) return "CLI 默认";
  if (!modelText) return `CLI 默认（${formatCLIEffortLabel(effortText)}）`;
  return formatReadableModelSlug(modelText, effortText);
}

function formatStageModelInfo(agent, option = {}, position = -1) {
  const models = resolveAgentModels(agent);
  const formatted = typeof formatAgentStageOption === "function"
    ? formatAgentStageOption(option, position, models)
    : {
      role: position === 0 ? "默认" : position > 0 ? "备选 " + position : "其他",
      modelLabel: option.model || "CLI 自动",
    };
  const modelMeta = models.find(item => item.id === option.model);
  let modelLabel = formatted.modelLabel;
  if (option.model && !modelMeta?.label) {
    modelLabel = formatReadableModelSlug(option.model, option.effort || "");
  }
  return {...formatted, modelLabel};
}

function formatDispatchBadge(stage, mode, config = cachedAgentCLIConfig) {
  if (!mode || mode === "copy") return "复制提示词";
  const scheduled = mode.startsWith("schedule:");
  if (scheduled) mode = mode.slice(9);
  const agent = (config?.agents || []).find(item => item.id === mode);
  if (!agent) return scheduled ? mode + " · 定时（不可用）" : "复制提示词";
  const options = stageDispatchOptions(stage, config);
  const position = options.findIndex(opt => opt?.agent === mode);
  if (position < 0) return scheduled ? mode + " · 定时（不可用）" : "复制提示词";
  const option = options[position] || {};
  const formatted = formatStageModelInfo(agent, option, position);
  return `${agent.name} · ${formatted.modelLabel}${scheduled ? " · 定时" : ""}`;
}

function canCLIApproveTask({kind, item}) {
  return kind === "task" && !item.archived && ["draft", "blocked"].includes(item.status) && !item.waiting_on?.length;
}

function canCLIExecuteTask({kind, item}) {
  return kind === "task" && ["approved", "queued"].includes(columnOf(item)) && !item.waiting_on?.length;
}

function isBatchApproval(entry) {
  return entry.kind === "task" && !entry.item.archived && ["draft", "blocked"].includes(entry.item.status);
}

function resolveBatchExecutionEntries(selected, eligible = entry => isBatchApproval(entry) ||
  (entry.kind === "task" && ["approved", "queued"].includes(columnOf(entry.item)))) {
  let pending = selected.filter(eligible);
  const seen = new Set();
  pending = pending.filter(({kind, item}) => {
    const key = JSON.stringify([kind, item.project_id, item.id]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const ordered = [];
  const resolved = new Set();
  while (pending.length) {
    const layer = pending.filter(({item}) => (item.waiting_on || []).every(id =>
      resolved.has(JSON.stringify([item.project_id, id]))));
    if (!layer.length) break;
    for (const entry of layer) {
      ordered.push(entry);
      if (entry.kind === "task") resolved.add(JSON.stringify([entry.item.project_id, entry.item.id]));
    }
    pending = pending.filter(entry => !layer.includes(entry));
  }
  return ordered;
}

async function approveBatchExecution(entries) {
  const ready = [], errors = [];
  for (const entry of resolveBatchExecutionEntries(entries)) {
    if (!isBatchApproval(entry)) {
      ready.push(entry);
      continue;
    }
    try {
      const saved = await changeTask(entry.item, "approve", () => api("/tasks/action", "POST", {...taskRef(entry.item), action: "approve"}));
      ready.push({...entry, item: {...entry.item, ...saved}});
    } catch (error) {
      errors.push(entry.item.id + "：" + error.message);
    }
  }
  return {ready: resolveBatchExecutionEntries(ready), errors};
}

async function runRememberedDispatch(stage, entries, skipped, {approveFirst = false} = {}) {
  const cfg = cachedAgentCLIConfig || await refreshCachedAgentCLIConfig();
  const mode = getEffectiveDispatchMode(stage, cfg);
  if (mode.startsWith("schedule:")) {
    const id = mode.slice(9);
    if (!configuredDispatchAgents(stage, cfg).some(({agent}) => agent.id === id && agent.enabled && agent.probe?.state === "available")) {
      toast("上次定时使用的 Agent 当前不可用，请重新选择派发方式", "warning");
      return;
    }
    return scheduleDispatch(stage, id, entries, {approveFirst});
  }
  if (mode === "copy") {
    setLastDispatchMode(stage, "copy");
    if (stage === "planning") return planBoardItems(entries, null, true);
    if (approveFirst) return executeBoardItems(entries, null, "approveCopy", true);
    return showTaskPrompt("executor", entries.map(({item}) => item));
  }
  const agent = (cfg?.agents || []).find(a => a.id === mode);
  if (!agent || !agent.enabled || agent.probe?.state !== "available") {
    toast(`上次使用的 ${agent?.name || mode} 当前不可用，已改为复制提示词`, "warning");
    if (stage === "planning") return planBoardItems(entries, null, true);
    if (approveFirst) return executeBoardItems(entries, null, "approveCopy", true);
    return showTaskPrompt("executor", entries.map(({item}) => item));
  }
  setLastDispatchMode(stage, mode);
  if (approveFirst) return approveAndDispatchCLI(mode, entries, skipped);
  const groups = new Map();
  for (const {kind, item} of entries) {
    if (!groups.has(item.project_id)) groups.set(item.project_id, {project_id: item.project_id, stage, tasks: [], todos: []});
    groups.get(item.project_id)[kind === "task" ? "tasks" : "todos"].push(item.id);
  }
  const bodies = [...groups.values()].map(group => ({...group, agent: mode}));
  const preview = await Promise.allSettled(bodies.map(body => api("/agent-dispatch/preview", "POST", body)));
  const requests = [];
  const failures = [];
  let count = 0;
  preview.forEach((result, index) => {
    if (result.status === "rejected") {
      failures.push(result.reason.message);
      return;
    }
    const info = result.value;
    failures.push(...(info.skipped || []).map(item => item.id + "：" + item.reason));
    const opensDirectory = ["directory", "unverified"].includes(info.decision.mode);
    count += info.tasks.length;
    requests.push({
      body: {...bodies[index], tasks: info.accepted_tasks ?? bodies[index].tasks, accept_directory: opensDirectory, preview_token: info.preview_token},
      name: info.project,
    });
  });
  if (!requests.length) {
    toast("派发失败：" + failures.join("；"), "error");
    return;
  }
  if (failures.length && !await askConfirm({title: "部分任务将跳过", message: failures.join("\n"), confirmLabel: "派发合格任务"})) return;
  return dispatchCLIProjects(requests, skipped + entries.length - count);
}

function canSchemeAPlanItem({kind, item}) {
  return kind === "todo" ? item.status === "open" : (!item.archived && ["todo", "planning"].includes(item.status));
}

function batchDispatchReasons(selected, accepted) {
  const included = new Set(accepted);
  return selected.filter(entry => !included.has(entry)).map(({item}) =>
    item.id + "：" + (item.waiting_on?.length ? "等待依赖 " + item.waiting_on.join("、") + "（未选、状态不符或循环）" : "状态不适合该阶段"));
}

function resolveBatchPlanningEntries(selected) {
  return resolveBatchExecutionEntries(selected, canSchemeAPlanItem);
}

function buildSchemeADispatchItem(stage, label, entries, skipped, {approveFirst = false, primary = true} = {}) {
  const mode = getEffectiveDispatchMode(stage);
  const badge = formatDispatchBadge(stage, mode);
  // Warm config cache silently for the next menu open.
  refreshCachedAgentCLIConfig();
  return {
    label,
    badge,
    primary,
    run: () => action(null, () => runRememberedDispatch(stage, entries, skipped, {approveFirst})),
    children: () => loadCLIDispatchChoices(stage, entries, skipped, {approveFirst}),
  };
}

function cliDispatchMenu(selected) {
  const planEntries = resolveBatchPlanningEntries(selected);
  const hasPromote = planEntries.some(entry => typeof canPromoteTodo === "function" && canPromoteTodo(entry));
  const execEntries = resolveBatchExecutionEntries(selected);
  const hasApprove = execEntries.some(isBatchApproval);
  const hasApproved = execEntries.some(({item}) => columnOf(item) === "approved");
  const items = [];
  if (planEntries.length) {
    items.push(buildSchemeADispatchItem(
      "planning",
      hasPromote ? "转为任务并规划" : "规划任务",
      planEntries,
      selected.length - planEntries.length,
      {primary: false}
    ));
  }
  if (execEntries.length) {
    items.push(buildSchemeADispatchItem(
      "execution",
      hasApprove ? "批准并执行" : hasApproved ? "执行任务" : "再次派发执行",
      execEntries,
      selected.length - execEntries.length,
      {approveFirst: hasApprove, primary: false}
    ));
  }
  return items;
}

async function approveAndDispatchCLI(agentId, entries, skipped) {
  const {ready, errors} = await approveBatchExecution(entries);
  if (typeof redrawTasks === "function") redrawTasks();
  if (!ready.length) {
    toast("批准失败，已中止派发" + (errors.length ? "：" + errors.join("；") : ""), "error");
    return;
  }
  const groups = new Map();
  for (const {item} of ready) {
    if (!groups.has(item.project_id)) groups.set(item.project_id, {project_id: item.project_id, stage: "execution", tasks: [], todos: []});
    groups.get(item.project_id).tasks.push(item.id);
  }
  const bodies = [...groups.values()].map(group => ({...group, agent: agentId}));
  const preview = await Promise.allSettled(bodies.map(body => api("/agent-dispatch/preview", "POST", body)));
  const requests = [];
  const failures = [...errors];
  let count = 0;
  preview.forEach((result, index) => {
    if (result.status === "rejected") {
      failures.push(result.reason.message);
      return;
    }
    const info = result.value;
    failures.push(...(info.skipped || []).map(item => item.id + "：" + item.reason));
    const opensDirectory = ["directory", "unverified"].includes(info.decision.mode);
    count += info.tasks.length;
    requests.push({
      body: {...bodies[index], tasks: info.accepted_tasks ?? bodies[index].tasks, accept_directory: opensDirectory, preview_token: info.preview_token},
      name: info.project,
    });
  });
  if (!requests.length) {
    toast("派发预览失败：" + failures.join("；"), "error");
    return;
  }
  if (failures.length) {
    toast("部分任务跳过：" + failures.join("；"), "warning");
  }
  await dispatchCLIProjects(requests, skipped + entries.length - count);
}

async function loadCLIDispatchChoices(stage, entries, skipped, {approveFirst = false} = {}) {
  const groups = new Map();
  for (const {kind, item} of entries) {
    if (!groups.has(item.project_id)) groups.set(item.project_id, {project_id: item.project_id, stage, tasks: [], todos: []});
    groups.get(item.project_id)[kind === "task" ? "tasks" : "todos"].push(item.id);
  }
  const currentMode = getEffectiveDispatchMode(stage, cachedAgentCLIConfig);
  const copy = {
    label: stage === "planning"
      ? (entries.some(e => typeof canPromoteTodo === "function" && canPromoteTodo(e)) ? "转为任务并复制提示词（GUI）" : "复制提示词（GUI）")
      : (approveFirst ? "批准并复制提示词（GUI）" : "复制提示词（GUI）"),
    checked: currentMode === "copy",
    run: () => {
      setLastDispatchMode(stage, "copy");
      return stage === "planning"
        ? planBoardItems(entries, null)
        : (approveFirst ? executeBoardItems(entries, null, "approveCopy") : action(null, () => showTaskPrompt("executor", entries.map(({item}) => item))));
    },
  };
  try {
    const config = await api("/settings/agent-cli");
    cachedAgentCLIConfig = config;
    const effective = getEffectiveDispatchMode(stage, config);
    copy.checked = effective === "copy";
    const configured = configuredDispatchAgents(stage, config);
    const children = await Promise.all(configured.map(async ({option, agent, position}) => {
      const id = agent.id;
      const formatted = formatStageModelInfo(agent, option, position);
      const compactLabel = [
        agent.name,
        formatted.role,
        formatted.modelLabel,
      ].filter(Boolean).join(" · ");
      const reason = !agent.enabled ? "未开启" : agent.probe?.state !== "available"
        ? agent.probe?.reason || "不可用" : "";
      if (reason) {
        const disabledLabel = [agent.name, formatted.modelLabel, reason].filter(Boolean).join(" · ");
        return {label: disabledLabel, title: `${agent.name} · ${formatted.role} · ${reason}`, disabled: true};
      }
      if (approveFirst) {
        const dispatchNow = () => {
          setLastDispatchMode(stage, id);
          return action(null, () => approveAndDispatchCLI(id, entries, skipped));
        };
        return {
          label: compactLabel,
          checked: effective === id || effective === "schedule:" + id,
          title: `${entries.length} 项（批准后派发给 ${agent.name} 执行）`,
          disabled: !entries.length,
          run: dispatchNow,
          children: () => scheduleChoiceChildren(stage, id, entries, dispatchNow, approveFirst),
        };
      }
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
        label: failureReason ? `${compactLabel} · ${failureReason}` : compactLabel,
        checked: effective === id || effective === "schedule:" + id,
        title: tipParts.join(" · "),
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
    if (requests.length === 1 && results[0].status === "fulfilled" && requests[0].body.tasks.length === 1) {
      collapseDispatchedTask({project_id: requests[0].body.project_id, id: requests[0].body.tasks[0]});
    }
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
