"use strict";

const cliDispatchInFlight = new Set();
let cachedAgentCLIConfig = null;
let cachedAgentCLIConfigPromise = null;

function lastDispatchKey(stage) {
  return stage === "planning" ? "wb-last-dispatch-planning" : "wb-last-dispatch-execution";
}

function getLastDispatchMode(stage) {
  try {
    return localStorage.getItem(lastDispatchKey(stage)) || "";
  } catch {
    return "";
  }
}

function setLastDispatchMode(stage, mode) {
  try {
    if (mode) localStorage.setItem(lastDispatchKey(stage), mode);
  } catch {}
}

function scheduleMemoryKey(stage, agent) {
  return `wb-last-schedule-${stage}-${agent}`;
}

function rememberedSchedule(stage, agent) {
  try { return JSON.parse(localStorage.getItem(scheduleMemoryKey(stage, agent)) || "null"); }
  catch { return null; }
}

function rememberSchedule(stage, agent, state) {
  try {
    localStorage.setItem(scheduleMemoryKey(stage, agent), JSON.stringify({
      mode: state.mode, fixed: state.fixed, windowMinutes: state.windowMinutes,
      delay: state.delay, cycleTarget: state.cycleTarget, cycleMinutes: state.cycleMinutes,
    }));
    setLastDispatchMode(stage, "schedule:" + agent);
  } catch {}
}

function compatibleSchedulePackages(rows, stage, agent, entries) {
  if (!entries.length || entries.some(entry => entry.kind !== "task")) return [];
  const project = entries[0].item.project_id;
  if (entries.some(entry => entry.item.project_id !== project)) return [];
  const ids = new Set(entries.map(entry => entry.item.id));
  if (rows.some(row => ["pending", "starting"].includes(row.status) && row.dispatch.project_id === project &&
      row.dispatch.tasks.some(id => ids.has(id)))) return [];
  return rows.filter(row => ["manual", "cycle"].includes(row.source) && row.status === "pending" &&
    Date.parse(row.due) > Date.now() && row.dispatch.project_id === project && row.dispatch.stage === stage && row.dispatch.agent === agent);
}

function schedulePackageLabel(row) {
  return formatScheduleFull(row.due) + " · " + row.dispatch.tasks.join("、") + (row.cycle ? " · 倒推" : "");
}

async function scheduleChoiceChildren(stage, agent, entries, dispatchNow, approveFirst = false) {
  const rows = await api("/agent-schedules").then(result => result.schedules || []).catch(() => []);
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
        failures.push(...(info.skipped || []).map(item => item.id + "：" + item.reason));
        const opensDirectory = ["directory", "unverified"].includes(info.decision.mode);
        if (opensDirectory) directories.push(info.cwd);
        count += info.tasks.length;
        requests.push({body: {...bodies[index], tasks: info.accepted_tasks ?? bodies[index].tasks, accept_directory: opensDirectory, preview_token: info.preview_token},
          name: info.project});
      });
      const tipParts = [
        `${count} 项`,
        directories.length ? `在项目目录新开 CLI：${directories.join("、")}` : "",
        failures.length ? failures.join("；") : "",
      ].filter(Boolean);
      const failureReason = failures.join("；");
      const dispatchNow = () => {
        setLastDispatchMode(stage, id);
        return action(null, async () => {
          if (failures.length && !await askConfirm({title: "部分任务将跳过", message: failures.join("\n"), confirmLabel: "派发合格任务"})) return;
          return dispatchCLIProjects(requests, skipped + entries.length - count);
        });
      };
      return {
        label: failureReason ? `${compactLabel} · ${failureReason}` : compactLabel,
        checked: effective === id || effective === "schedule:" + id,
        title: tipParts.join(" · "),
        disabled: !requests.length,
        run: dispatchNow,
        children: () => scheduleChoiceChildren(stage, id, entries, dispatchNow, approveFirst),
      };
    }));
    if (!children.length) {
      return [{label: "当前阶段未配置 Agent", disabled: true}, "-",
        {label: "管理定时任务…", run: () => action(null, showDispatchSchedules)}, "-", copy];
    }
    return [...children, "-", {label: "管理定时任务…", run: () => action(null, showDispatchSchedules)}, "-", copy];
  } catch (error) {
    return [{label: error.message, disabled: true}, "-",
      {label: "管理定时任务…", run: () => action(null, showDispatchSchedules)}, "-", copy];
  }
}

async function dispatchCLIProjects(requests, skipped) {
  const reservations = (await api("/agent-schedules")).schedules;
  const affected = [];
  for (const {body} of requests) {
    const conflicts = reservations.filter(row => row.dispatch.project_id === body.project_id &&
      ["pending", "starting"].includes(row.status) && row.dispatch.tasks.some(id => body.tasks.includes(id)));
    if (conflicts.some(row => row.status !== "pending" || row.source !== "manual")) {
      toast("存在正在启动或自动续跑的预约，请先处理", "warning");
      return;
    }
    body.replace_schedules = conflicts.map(row => row.id);
    affected.push(...conflicts.map(row => row.dispatch.tasks.filter(id => body.tasks.includes(id)).join("?") +
      " ? " + formatScheduleFull(row.due)));
  }
  if (affected.length && !await askConfirm({title: "替换预约并立即派发", message: affected.join("\n"),
      confirmLabel: "确认派发"})) return;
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
    const converted = results.flatMap(result => result.status === "fulfilled" ? result.value.converted || [] : []);
    const errors = results.flatMap(result => result.status === "fulfilled" ? result.value.conversion_errors || [] : []);
    if (converted.length) await revealCreatedTasks(converted);
    if (errors.length) toast(errors.join("；"), "warning");
  } finally {
    keys.forEach(key => cliDispatchInFlight.delete(key));
  }
}

let cliRunsPollTimer = null;
let cliRunsWheelCleanup = null;

function stopCLIRunsPolling() {
  if (cliRunsPollTimer) {
    clearInterval(cliRunsPollTimer);
    cliRunsPollTimer = null;
  }
}

function stopCLIRunsWheelGuard() {
  const cleanup = cliRunsWheelCleanup;
  cliRunsWheelCleanup = null;
  cleanup?.();
}

function formatCLITime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = n => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatCLIShortTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = n => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCLIDuration(startIso, endIso) {
  if (!startIso) return "";
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return "";
  const end = endIso ? Date.parse(endIso) : Date.now();
  if (Number.isNaN(end) || end < start) return "";
  const sec = Math.floor((end - start) / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m${s}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function parseCLILogLine(raw) {
  const match = /^(.*) ×(\d+)$/.exec(raw);
  if (match && match[1] && Number(match[2]) >= 2) return {line: match[1], count: Number(match[2])};
  return {line: raw, count: 1};
}

function collapseCLILogLines(text) {
  const groups = [];
  for (const raw of String(text ?? "").split("\n")) {
    const parsed = parseCLILogLine(raw);
    const last = groups[groups.length - 1];
    if (last && raw !== "" && last.line === parsed.line) {
      last.count += parsed.count;
    } else {
      groups.push({line: parsed.line, count: parsed.count});
    }
  }
  return groups;
}

function renderCLILogOutput(box, text) {
  const groups = collapseCLILogLines(text);
  const nodes = [];
  groups.forEach((group, index) => {
    const segment = group.line + (index < groups.length - 1 ? "\n" : "");
    const display = group.count >= 2 ? `${group.line} ×${group.count}` : group.line;
    if (!display && !segment) return;
    const value = display + (index < groups.length - 1 ? "\n" : "");
    const classes = [];
    if (group.count >= 2) classes.push("cli-log-repeat");
    if (group.line.startsWith("[debug]")) classes.push("cli-log-debug");
    if (group.line.startsWith("[truncated]")) classes.push("cli-log-truncated");
    if (classes.length) nodes.push(el("span", {class: classes.join(" ")}, value));
    else if (value) nodes.push(document.createTextNode(value));
  });
  box.replaceChildren(...nodes);
}

function cliStatusBucket(result) {
  if (result === "running") return "running";
  if (result === "completed") return "completed";
  if (result === "failed" || result === "stopped") return result;
  return "other";
}

function cliProjectLabel(cwd) {
  if (!cwd) return "";
  const parts = String(cwd).replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || cwd;
}

const cliTaskStatusPriority = [
  "blocked", "review", "in-progress", "draft", "planning", "queued", "approved", "todo", "done", "closed", "missing",
];

function makeCLITaskBadge(status, label, title = "") {
  const key = status || "missing";
  return el("span", {
    class: `cli-task-badge task-${key}` + (key === "missing" ? " is-missing" : ""),
    title: title || label || key,
  }, el("i", {"aria-hidden": "true"}), label || key);
}

function summarizeCLITaskStatuses(statuses) {
  const list = (Array.isArray(statuses) ? statuses : []).filter(item => item && item.id);
  if (!list.length) return null;
  const rank = status => {
    const index = cliTaskStatusPriority.indexOf(status);
    return index === -1 ? cliTaskStatusPriority.length : index;
  };
  const primary = [...list].sort((a, b) => rank(a.status) - rank(b.status))[0];
  const label = list.length > 1 ? `${primary.label} (${list.length})` : primary.label;
  const title = list.map(item => `${item.id}：${item.label}`).join("\n");
  return {status: primary.status, label, title, all: list};
}

const cliStoppingIds = new Set();

function showCLIRunStopMenu(event, run, host = document.body, refresh = null) {
  event.preventDefault();
  event.stopPropagation();
  closeContextMenu();
  if (!run.id || run.result !== "running" || cliStoppingIds.has(run.id)) return;
  showContextMenu(event, [{
    label: "中止此进程",
    danger: true,
    run: () => stopCLIRun(run, refresh),
  }], host);
}

async function stopCLIRun(run, refresh = null) {
  if (!run.id || run.result !== "running" || cliStoppingIds.has(run.id)) return;
  cliStoppingIds.add(run.id);
  let confirmed = false;
  try {
    const stage = run.stage === "planning" ? "规划" : "执行";
    const tasks = run.tasks || (run.task_items || []).map(item => item.id);
    if (!await askConfirm({
      title: "中止此进程",
      message: `Agent：${run.agent} · ${stage}\n任务：${tasks.join("、") || "无"}\n已写入的项目内容会保留，进程退出后核对并恢复相关任务状态。`,
      confirmLabel: "中止",
      danger: true,
    })) return;
    confirmed = true;
    try {
      await api("/agent-dispatch/runs/" + encodeURIComponent(run.id) + "/stop", "POST");
      toast("已请求中止，正在核对任务状态", "info");
    } catch (error) {
      showError(error);
      return;
    }
    // This waiter belongs to the stop request, independent of any open dialog.
    for (;;) {
      let latest;
      try {
        latest = (await api("/agent-dispatch/runs")).runs || [];
      } catch {
        await new Promise(resolve => setTimeout(resolve, 1500));
        continue;
      }
      const current = latest.find(item => item.id === run.id);
      if (current?.result !== "running") {
        if (current?.result === "stopped") toast("进程已中止，任务状态已核对", "success");
        else toast("运行已结束，请查看实际运行结果：" + (current?.result || "记录不可用"), "warning");
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
  } finally {
    cliStoppingIds.delete(run.id);
    if (confirmed) await Promise.allSettled([loadAgentStats(), refreshTasks(), refresh?.()]);
  }
}

async function openCLIRuns(initialAgentId = null, initialRunId = null) {
  stopCLIRunsPolling();
  stopCLIRunsWheelGuard();
  const labels = {
    running: "进行中",
    completed: "已完成",
    failed: "失败",
    unknown: "未知",
    acknowledged: "已核实",
    stopped: "已中止",
  };
  let allRuns = (await api("/agent-dispatch/runs")).runs || [];
  let agentFilter = initialAgentId || "";
  let statusFilter = "running";
  if (initialRunId) {
    const initialRun = allRuns.find(r => r.id === initialRunId && (!agentFilter || r.agent === agentFilter));
    if (initialRun && initialRun.result !== "running") statusFilter = "all";
  }
  const selectedIds = new Set();
  const prevRunning = new Set(allRuns.filter(r => r.result === "running").map(r => r.id));
  const prevTaskStatuses = new Map(allRuns.map(run => [run.id, JSON.stringify(run.task_statuses || [])]));

  const visibleRuns = () => allRuns.filter(run => {
    if (agentFilter && run.agent !== agentFilter) return false;
    if (statusFilter !== "all" && cliStatusBucket(run.result) !== statusFilter) return false;
    return true;
  });

  const initialVisible = visibleRuns();
  let activeRunId = initialRunId && initialVisible.some(r => r.id === initialRunId)
    ? initialRunId
    : (initialVisible.find(r => r.result === "running")?.id || initialVisible[0]?.id || null);

  const toolbarEl = el("div", {class: "cli-runs-toolbar"});
  const listEl = el("ul", {class: "cli-runs-list"});
  const outputHeadEl = el("div", {class: "cli-run-output-head"});
  const outputMetaEl = el("div", {class: "cli-run-output-meta"});
  const outputBox = el("pre", {class: "cli-run-output"}, activeRunId ? "正在加载输出…" : "暂无可查看的运行日志");

  let displayedRunId = null;
  let displayedOutput = null;
  let outputRequest = 0;
  async function refreshOutput(runId) {
    const request = ++outputRequest;
    if (!runId) {
      displayedRunId = null;
      displayedOutput = null;
      outputHeadEl.replaceChildren(el("strong", {}, "终端输出日志"));
      outputMetaEl.replaceChildren();
      renderCLILogOutput(outputBox, "请选择左侧一条运行记录查看日志");
      return;
    }
    try {
      const data = await api("/agent-dispatch/runs/" + encodeURIComponent(runId) + "/output");
      const text = data.output || (data.result === "running" ? "正在启动并等待进程输出…" : "（无输出日志）");
      if (request !== outputRequest || runId !== activeRunId) return;
      const scrollTop = outputBox.scrollTop;
      const follow = displayedRunId !== runId || outputBox.scrollHeight - scrollTop - outputBox.clientHeight <= 2;
      if (displayedOutput !== text) {
        renderCLILogOutput(outputBox, text);
        displayedOutput = text;
      }
      displayedRunId = runId;

      const stageText = data.stage === "planning" ? "规划" : "执行";
      const badge = el("span", {class: `cli-status-badge is-${data.result}`}, labels[data.result] || data.result);
      const taskStatuses = Array.isArray(data.task_statuses) ? data.task_statuses : [];
      const titles = new Map((data.task_items || []).map(item => [item.id, item.title]));
      const taskBadges = taskStatuses.map(item => {
        const label = [item.id, titles.get(item.id), item.label].filter(Boolean).join(" · ");
        return makeCLITaskBadge(item.status, label, label);
      });
      const anyRunning = allRuns.some(r => r.result === "running");
      const liveDot = anyRunning
        ? el("span", {class: "cli-live-indicator"}, el("span", {class: "cli-live-dot", "aria-hidden": "true"}), "自动刷新中")
        : null;

      const actions = [
        button("复制日志", () => action(null, async () => {
          await navigator.clipboard.writeText(data.output || text);
          toast("已复制输出日志", "success");
        }), "outline"),
        button("在终端打开目录", () => action(null, async () => {
          await api("/settings/agent-cli/" + encodeURIComponent(data.agent) + "/open-terminal", "POST", {cwd: data.cwd});
          toast("已启动 " + data.agent + " 终端", "success");
        }), "outline"),
      ];
      if (data.session) {
        actions.unshift(button("复制会话 ID", () => action(null, async () => {
          await navigator.clipboard.writeText(data.session);
          toast("已复制会话 ID：" + data.session, "success");
        }), "outline"));
      }
      if (data.result === "running") {
        const stopButton = button("停止…", () => stopCLIRun(data, refreshOpenDialog), "outline");
        stopButton.disabled = cliStoppingIds.has(data.id);
        if (stopButton.disabled) stopButton.textContent = "中止中…";
        actions.push(stopButton);
      }
      if (data.result === "unknown") {
        actions.push(button("解除锁定…", () => action(null, async () => {
          if (!await askConfirm({title: "解除派发锁定", message: "仅在已核实 Agent 没有继续执行这次任务时解除锁定。", confirmLabel: "已核实"})) return;
          await api("/agent-dispatch/runs/" + data.id + "/acknowledge", "POST");
          await refreshRunsAndOutput();
        }), "outline"));
      }

      outputHeadEl.replaceChildren(
        el("div", {class: "cli-output-title-group"},
          badge,
          el("strong", {}, `${data.agent} · ${stageText}`),
          ...taskBadges,
          liveDot),
        el("div", {class: "cli-output-actions"}, ...actions));

      const modelChip = el("span", {
        class: "cli-meta-chip cli-model-chip" + (isLegacyCLIModelRecord(data.model, data.effort) ? " is-legacy" : ""),
      }, `模型：${formatCLIModelEffort(data.model, data.effort)}`);
      const metaParts = [
        `目录：${data.cwd}`,
        data.tasks?.length ? `任务：${data.tasks.join("、")}` : "",
        `开始：${formatCLITime(data.started)}（耗时 ${formatCLIDuration(data.started, data.ended)}）`,
        data.session ? `会话：${data.session}` : "",
        data.reason && data.result === "failed" ? `原因：${data.reason}` : "",
      ].filter(Boolean);
      outputMetaEl.replaceChildren(
        modelChip,
        ...metaParts.map(text => el("span", {class: "cli-meta-chip"}, text)));
      outputBox.scrollTop = follow ? outputBox.scrollHeight : scrollTop;
    } catch (error) {
      if (request !== outputRequest || runId !== activeRunId) return;
      displayedRunId = null;
      displayedOutput = null;
      renderCLILogOutput(outputBox, "日志加载失败：" + error.message);
    }
  }

  function renderToolbarAndList() {
    const byAgent = agentFilter ? allRuns.filter(r => r.agent === agentFilter) : allRuns;
    const counts = {
      all: byAgent.length,
      running: byAgent.filter(r => r.result === "running").length,
      completed: byAgent.filter(r => r.result === "completed").length,
      failed: byAgent.filter(r => r.result === "failed").length,
      stopped: byAgent.filter(r => r.result === "stopped").length,
      other: byAgent.filter(r => cliStatusBucket(r.result) === "other").length,
    };
    const statusPills = [
      ["running", "进行中"],
      ["all", "全部"],
      ["completed", "已完成"],
      ["failed", "失败"],
      ["stopped", labels.stopped],
      ["other", "其他"],
    ].map(([key, label]) => button(
      `${label} (${counts[key]})`,
      () => {
        statusFilter = key;
        const vis = visibleRuns();
        if (!vis.some(r => r.id === activeRunId)) activeRunId = vis[0]?.id || null;
        renderToolbarAndList();
        refreshOutput(activeRunId);
      },
      "cli-filter-pill" + (statusFilter === key ? " is-active" : "")));

    const agents = [...new Set([...allRuns.map(r => r.agent), ...(initialAgentId ? [initialAgentId] : [])])].filter(Boolean);
    const agentSelect = el("select", {class: "cli-agent-filter", "aria-label": "筛选 Agent"},
      el("option", {value: ""}, "全部 Agent"),
      ...agents.map(id => el("option", {value: id}, id)));
    agentSelect.value = agentFilter;
    agentSelect.addEventListener("change", () => {
      agentFilter = agentSelect.value;
      const vis = visibleRuns();
      if (!vis.some(r => r.id === activeRunId)) activeRunId = vis[0]?.id || null;
      renderToolbarAndList();
      refreshOutput(activeRunId);
    });

    const shown = visibleRuns();
    const selectableShown = shown.filter(r => r.result !== "running");
    const allShownChecked = selectableShown.length > 0 && selectableShown.every(r => selectedIds.has(r.id));
    const toggleSelectAll = button(allShownChecked ? "取消全选" : "全选当前", () => {
      if (allShownChecked) selectableShown.forEach(r => selectedIds.delete(r.id));
      else selectableShown.forEach(r => selectedIds.add(r.id));
      renderToolbarAndList();
    }, "outline");
    toggleSelectAll.hidden = !selectableShown.length;

    const cleanBtn = button(`清理所选 (${selectedIds.size})`, () => action(null, async () => {
      const ids = [...selectedIds];
      if (!ids.length) return;
      const ok = await askConfirm({
        title: "清理运行记录与日志",
        message: `确定删除选中的 ${ids.length} 条已结束运行记录及对应日志文件吗？（运行中进程不受影响）`,
        confirmLabel: "删除",
        danger: true,
      });
      if (!ok) return;
      const res = await api("/agent-dispatch/runs/delete", "POST", {run_ids: ids});
      ids.forEach(id => selectedIds.delete(id));
      toast(`已清理 ${res.deleted.length} 条记录` + (res.skipped_running?.length ? `（跳过 ${res.skipped_running.length} 条运行中）` : ""), "success");
      await refreshRunsAndOutput();
    }), "outline cli-clean-btn");
    cleanBtn.hidden = selectedIds.size === 0;

    toolbarEl.replaceChildren(
      el("div", {class: "cli-status-pills"}, ...statusPills),
      el("div", {class: "cli-toolbar-right"}, agentSelect, toggleSelectAll, cleanBtn));

    if (!shown.length) {
      listEl.replaceChildren(el("li", {class: "cli-runs-empty"}, "当前筛选下暂无运行记录"));
      return;
    }

    listEl.replaceChildren(...shown.map(run => {
      const isRunning = run.result === "running";
      const checkbox = el("input", {
        type: "checkbox",
        checked: selectedIds.has(run.id),
        disabled: isRunning,
        title: isRunning ? "运行中不可删除，请先停止" : "勾选用于批量清理",
        "aria-label": `选择 ${run.agent} ${run.tasks.join("、")}`,
      });
      checkbox.addEventListener("click", event => event.stopPropagation());
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selectedIds.add(run.id);
        else selectedIds.delete(run.id);
        renderToolbarAndList();
      });

      const stageText = run.stage === "planning" ? "规划" : "执行";
      const statusText = labels[run.result] || run.result;
      const tasksText = run.tasks.join("、");
      const taskSummary = summarizeCLITaskStatuses(run.task_statuses);
      const taskStatusText = Array.isArray(run.task_statuses) && run.task_statuses.length
        ? run.task_statuses.map(item => `${item.id}：${item.label}`).join("、")
        : "";
      const fullTime = `${formatCLITime(run.started)}（耗时 ${formatCLIDuration(run.started, run.ended)}）`;
      const rowTitle = [
        `${run.agent} · ${stageText} · ${statusText}`,
        `项目：${cliProjectLabel(run.cwd)}（${run.cwd}）`,
        tasksText ? `任务：${tasksText}` : "",
        taskStatusText ? `看板状态：${taskStatusText}` : "",
        `模型：${formatCLIModelEffort(run.model, run.effort)}`,
        `时间：${fullTime}`,
        run.session ? `会话：${run.session}` : "",
      ].filter(Boolean).join("\n");

      const li = el("li", {
        class: "cli-run-item" + (run.id === activeRunId ? " is-selected" : ""),
        title: rowTitle,
        oncontextmenu: isRunning ? event => showCLIRunStopMenu(event, run, $("dialog"), refreshOpenDialog) : null,
        onclick: () => {
          activeRunId = run.id;
          renderToolbarAndList();
          refreshOutput(run.id);
        },
      },
      checkbox,
      el("span", {class: `cli-status-badge is-${run.result}`}, labels[run.result] || run.result),
      taskSummary ? makeCLITaskBadge(taskSummary.status, taskSummary.label, taskSummary.title) : null,
      el("strong", {class: "cli-run-agent"}, `${run.agent} · ${stageText}`),
      el("span", {class: "cli-run-tasks", title: tasksText}, tasksText),
      el("span", {class: "cli-run-time"}, `${formatCLIShortTime(run.started)} · ${formatCLIDuration(run.started, run.ended)}`));
      return li;
    }));
  }

  function refreshOpenDialog() {
    if (container.isConnected && $("dialog")?.open) return refreshRunsAndOutput();
  }

  async function refreshRunsAndOutput() {
    try {
      const latest = (await api("/agent-dispatch/runs")).runs || [];
      const stillExists = new Set(latest.map(r => r.id));
      for (const sid of [...selectedIds]) {
        if (!stillExists.has(sid)) selectedIds.delete(sid);
      }
      let transitioned = false;
      let taskStatusChanged = false;
      for (const r of latest) {
        if (prevRunning.has(r.id) && r.result !== "running") {
          transitioned = true;
          prevRunning.delete(r.id);
        } else if (r.result === "running") {
          prevRunning.add(r.id);
        }
        const signature = JSON.stringify(r.task_statuses || []);
        const previous = prevTaskStatuses.get(r.id);
        if (previous !== undefined && previous !== signature) taskStatusChanged = true;
        prevTaskStatuses.set(r.id, signature);
      }
      allRuns = latest;
      const vis = visibleRuns();
      if (!vis.some(r => r.id === activeRunId)) activeRunId = vis[0]?.id || null;
      renderToolbarAndList();
      await refreshOutput(activeRunId);
      if ((transitioned || taskStatusChanged) && typeof refreshTasks === "function") {
        refreshTasks();
      }
      if (!allRuns.some(r => r.result === "running")) {
        stopCLIRunsPolling();
      }
    } catch {
      // Ignore transient poll errors while dialog stays open.
    }
  }

  const body = el("div", {class: "cli-runs-split"},
    el("div", {class: "cli-runs-left"}, listEl),
    el("div", {class: "cli-runs-right"}, outputHeadEl, outputMetaEl, outputBox));

  const container = el("div", {class: "cli-runs-dialog", "data-no-dirty-check": "true"}, toolbarEl, body);
  dialog("CLI 进程与日志",
    container,
    el("div", {class: "form-actions"},
      button("刷新", () => action(null, refreshRunsAndOutput)),
      button("关闭", () => { stopCLIRunsPolling(); $("dialog").close(); })));

  renderToolbarAndList();
  await refreshOutput(activeRunId);

  const dlg = $("dialog");
  if (dlg) {
    // While this dialog is open, only the process list and the terminal output may scroll.
    let cleanupWheel = null;
    const onWheel = event => {
      if (!container.isConnected || !dlg.open || !dlg.contains(container)) {
        if (cliRunsWheelCleanup === cleanupWheel) cliRunsWheelCleanup = null;
        cleanupWheel?.();
        return;
      }
      const region = event.target instanceof Element
        ? event.target.closest(".cli-runs-left, .cli-run-output")
        : null;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (region?.clientHeight || innerHeight) : 1;
      const deltaY = event.deltaY * unit;
      const canScroll = region && deltaY !== 0 && (deltaY < 0
        ? region.scrollTop > 0.5
        : region.scrollTop + region.clientHeight < region.scrollHeight - 0.5);
      if (!canScroll) event.preventDefault();
    };
    cleanupWheel = () => document.removeEventListener("wheel", onWheel, {capture: true});
    cliRunsWheelCleanup = cleanupWheel;
    document.addEventListener("wheel", onWheel, {capture: true, passive: false});
    dlg.addEventListener("close", () => {
      stopCLIRunsWheelGuard();
      stopCLIRunsPolling();
    }, {once: true});
  }

  if (allRuns.some(r => r.result === "running")) {
    cliRunsPollTimer = setInterval(() => {
      if (!dlg?.open) {
        stopCLIRunsPolling();
        return;
      }
      refreshRunsAndOutput();
    }, 1500);
  }
}

function scheduleDateValue(date) {
  const pad = value => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultScheduleDate(minutes = 10) {
  const date = new Date(Date.now() + minutes * 60000);
  date.setSeconds(0, 0);
  if (date.getMinutes() % 5) date.setMinutes(date.getMinutes() + (5 - date.getMinutes() % 5));
  return date;
}

function scheduleTimezoneLabel() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "本地时区";
  } catch {
    return "本地时区";
  }
}

function formatScheduleFull(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = value => String(value).padStart(2, "0");
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatScheduleShort(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = value => String(value).padStart(2, "0");
  const now = new Date();
  const year = date.getFullYear() === now.getFullYear() ? "" : date.getFullYear() + "/";
  return `${year}${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatScheduleSpan(minutes) {
  if (minutes == null) return "额度窗口";
  if (minutes >= 1440) {
    const days = Math.floor(minutes / 1440);
    const rest = minutes % 1440;
    return rest ? `${days} 天 ${formatScheduleSpan(rest)}` : `${days} 天`;
  }
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
  }
  return `${minutes} 分钟`;
}

function cycleModeLabel(mode) {
  return {unknown: "周期机制未知", fixed: "固定窗口", first_use: "已确认首次调用启动"}[mode] || "周期机制未知";
}

function scheduleSkipReason(taskId, reason) {
  const text = String(reason || "");
  if (taskId && text.startsWith(taskId + "：")) return text.slice(taskId.length + 1);
  if (taskId && text.startsWith(taskId + " ")) return text.slice(taskId.length + 1);
  return text;
}

function shortWindow(minutes) { return minutes % 1440 === 0 ? minutes / 1440 + "d" : minutes % 60 === 0 ? minutes / 60 + "h" : minutes + "m"; }

function formatScheduleWindow(window) {
  if (!window) return "暂无额度窗口信息";
  const parts = [shortWindow(window.window_minutes)];
  if (window.remaining != null) parts.push("剩余 " + window.remaining + (window.unit || "%"));
  if (window.reset) parts.push("重置 " + formatScheduleFull(window.reset));
  else parts.push("重置时间未知");
  return parts.join(" · ");
}

function scheduleStatusLabel(status) {
  return {pending: "待触发", starting: "触发中", missed: "已错过", finished: "已触发", failed: "失败", cancelled: "已取消"}[status] || status;
}

function scheduleStageLabel(stage) {
  return stage === "planning" ? "定时规划" : "定时执行";
}

function scheduleQuotaStatusLabel(status) {
  return {ready: "可用", loading: "查询中", expired: "已过期", unavailable: "不可用", failed: "查询失败",
    pending: "尚未查询", missing: "未找到 CLI", unsupported: "不支持额度查询", unauthorized: "未登录"}[status] || status || "未知";
}

function scheduleWindowKey(window) {
  return window && window.reset && Number.isFinite(Date.parse(window.reset)) && Number.isInteger(window.window_minutes) && window.window_minutes > 0 ? window.window_minutes + "|" + window.reset : "";
}

function defaultCycleTarget() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date;
}

function cycleWindowOptions(quota) {
  const seen = new Map();
  for (const window of quota?.windows || []) {
    if (!Number.isInteger(window.window_minutes) || window.window_minutes <= 0 || seen.has(window.window_minutes)) continue;
    seen.set(window.window_minutes, window);
  }
  return [...seen.values()].sort((a, b) => Number(b.window_minutes === 300) - Number(a.window_minutes === 300));
}

function cycleWindowSignature(window) {
  return [window.window_minutes, window.label || "", window.remaining, window.reset || ""].join("|");
}

function formatCycleDeviation(seconds) {
  const minutes = seconds / 60;
  if (seconds === 0) return "0 秒";
  if (Math.abs(seconds) <= 120) return (seconds > 0 ? "+" : "") + seconds + " 秒";
  const sign = minutes > 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  return sign + (Math.abs(abs - Math.round(abs)) < 0.05 ? String(Math.round(abs)) : abs.toFixed(1)) + " 分钟";
}

function cycleResultLabel(result) {
  return {matched: "实际吻合", deviated: "实际偏离", unverified: "无法核实"}[result?.status] || "";
}

function formatCycleResult(result) {
  if (!result) return "";
  const label = cycleResultLabel(result);
  if (result.status === "matched") return label + (result.actual_reset ? " · 实际重置 " + formatScheduleFull(result.actual_reset) : "");
  if (result.status === "deviated") return label + (result.actual_reset ? " · 实际重置 " + formatScheduleFull(result.actual_reset) : "") +
    (result.deviation_seconds != null ? " · 偏差 " + formatCycleDeviation(result.deviation_seconds) : "");
  return label + (result.reason ? " · " + result.reason : "");
}

function renderCycleTimeline(window, target, due, minutes, quotaStatus, prediction) {
  const now = Date.now();
  const reset = quotaStatus === "ready" ? Date.parse(window?.reset || "") : NaN;
  const span = minutes * 60000;
  const actual = Number.isFinite(reset) && reset > now && span > 0;
  const start = actual ? reset - span : (due?.getTime() ?? now);
  const end = actual ? reset : (target?.getTime() ?? now + span);
  const predicted = (prediction?.windows || []).filter(w => w.source === "reservation");
  const endpoints = [start, end, due?.getTime(), target?.getTime(),
    ...predicted.flatMap(w => [Date.parse(w.start), Date.parse(w.end)])].filter(Number.isFinite);
  const earliest = Math.min(...endpoints);
  const latest = Math.max(...endpoints);
  const padding = Math.max((latest - earliest) * .04, 60000);
  const left = earliest - padding;
  const right = latest + padding;
  const percent = time => Math.max(0, Math.min(100, (time - left) / (right - left) * 100));
  const full = time => {
    const date = new Date(time);
    const seconds = date.getSeconds();
    const milliseconds = date.getMilliseconds();
    return formatScheduleFull(date.toISOString()) +
      (seconds || milliseconds ? ":" + String(seconds).padStart(2, "0") : "") +
      (milliseconds ? "." + String(milliseconds).padStart(3, "0") : "");
  };
  const difference = actual && target
    ? Math.floor(target.getTime() / 60000) - Math.floor(reset / 60000) : null;
  const comparison = difference === null ? "" : difference === 0 ? "目标与当前重置重合"
    : "目标较当前重置" + (difference < 0 ? "提前 " : "延后 ") + formatScheduleSpan(Math.abs(difference));
  const defaultDetail = actual ? "查看色带或标记获取时间" : "无可靠当前重置点，仅展示计划周期";
  const detail = el("div", {class: "schedule-timeline-detail", "aria-live": "polite"}, defaultDetail);
  const legend = el("div", {class: "schedule-timeline-legend"});
  function interactive(description, className, style, content) {
    const show = () => { detail.textContent = description; };
    return el("button", {type: "button", class: className, style,
      "aria-label": description, onmouseenter: show, onfocus: show, onclick: show}, content);
  }
  function marker(label, time, kind, extra = "") {
    if (!Number.isFinite(time)) return null;
    const direction = time < left ? "←" : time > right ? "→" : "";
    const description = label + " " + full(time) + (extra ? " · " + extra : "");
    legend.append(interactive(description, "schedule-timeline-key " + kind, null, direction + label));
    return interactive(description, "schedule-timeline-marker " + kind + (direction ? " is-remote" : ""),
      "left:" + percent(time) + "%", direction);
  }
  function row(label, from, to, kind, markers, extra = "") {
    const description = Number.isFinite(from) && Number.isFinite(to)
      ? label + " · " + full(from) + " 至 " + full(to) + (extra ? " · " + extra : "") : "";
    const band = description
      ? interactive(description,
        "schedule-timeline-band " + kind, "left:" + percent(from) + "%;width:" + (percent(to) - percent(from)) + "%", "")
      : null;
    return el("div", {class: "schedule-timeline-row"}, description ? interactive(description, "schedule-timeline-label", null, label) : el("span", {}, label),
      el("div", {class: "schedule-timeline-track"}, band, markers),
      description ? el("div", {class: "schedule-timeline-date"}, el("span", {}, full(from)), el("span", {}, full(to))) : null);
  }
  const current = actual ? row("当前窗口", start, reset, "current", [
    marker("推算起点", start, "current"), marker("当前重置", reset, "current", comparison),
    marker("现在", now, "now"),
  ], "起点为推算值") : null;
  const planned = row("计划窗口", due?.getTime(), target?.getTime(), "planned", [
    !actual ? marker("现在", now, "now") : null,
    marker("预计调用", due?.getTime(), "planned"),
    marker("目标重置", target?.getTime(), "target", comparison),
  ], comparison);
  const forecast = predicted.map(w => row("预约推算", Date.parse(w.start), Date.parse(w.end), "reservation",
    [marker("预约调用", Date.parse(w.start), "reservation"), marker("预计重置", Date.parse(w.end), "reservation")],
    "关联预约 " + w.reservations.join("、")));
  return el("div", {class: "schedule-timeline"}, current, ...forecast, planned, legend, detail);
}

async function scheduleDispatch(stage, agent, entries, {destination = "", approveFirst = false} = {}) {
  const taskEntries = entries.filter(entry => entry.kind === "task" || (stage === "planning" && entry.item.status === "open"));
  const projectId = taskEntries[0]?.item.project_id || entries[0]?.item.project_id;
  if (!projectId) throw new Error("请选择任务卡");
  const sameProject = taskEntries.filter(entry => entry.item.project_id === projectId);
  const excluded = entries.filter(entry => !sameProject.includes(entry));
  if (!sameProject.length) throw new Error("请选择同一项目的任务卡");
  let pendingApprovals = approveFirst && stage === "execution" ? sameProject.filter(isBatchApproval) : [];
  const taskTitles = new Map(sameProject.filter(entry => entry.kind === "task").map(entry => [entry.item.id, entry.item.title]));
  const todoEntries = sameProject.filter(entry => entry.kind === "todo");
  const projectName = sameProject[0]?.item.project_name || projectId;
  const [cfg, stats] = await Promise.all([
    api("/settings/agent-cli").catch(() => cachedAgentCLIConfig || {agents: []}),
    api("/agent-stats").catch(() => ({agents: []})),
  ]);
  if (cfg?.agents) cachedAgentCLIConfig = cfg;
  const agentInfo = (cfg.agents || []).find(item => item.id === agent) || {id: agent, name: agent, quota_cycle_mode: "unknown"};
  const quotaInitial = (stats.agents || []).find(item => item.id === agent)?.quota || null;
  const cycleMode = ["unknown", "fixed", "first_use"].includes(agentInfo.quota_cycle_mode) ? agentInfo.quota_cycle_mode : "unknown";
  const initialCycles = cycleWindowOptions(quotaInitial);
  const excludedReasons = excluded.map(entry => ({
    id: entry.kind === "todo" ? "待办 #" + entry.item.id : entry.item.id,
    title: entry.item.title || "",
    reason: entry.kind === "todo" ? "项目待办暂不支持定时派发" : "与所选任务不在同一项目",
  }));
  const reservations = (await api("/agent-schedules")).schedules;
  const replacing = reservations.filter(row => row.source === "manual" && row.status === "pending" &&
    row.dispatch.project_id === projectId && row.dispatch.tasks.some(id => taskTitles.has(id)));
  let existing = compatibleSchedulePackages(reservations, stage, agent, entries);
  if (destination && !existing.some(row => row.id === destination)) {
    toast("目标预约已失效，请重新打开菜单选择", "warning");
    return;
  }
  const memory = rememberedSchedule(stage, agent);
  const state = {
    mode: (localStorage.getItem("schedule-default-mode") === "last" ? localStorage.getItem("schedule-mode") : localStorage.getItem("schedule-default-mode")) === "window" ? "window" : "fixed",
    fixed: scheduleDateValue(defaultScheduleDate(10)),
    cycleTarget: scheduleDateValue(defaultCycleTarget()),
    cycleMinutes: initialCycles.some(window => window.window_minutes === 300)
      ? 300 : (initialCycles[0]?.window_minutes || 0),
    window: "",
    windowMinutes: null,
    delay: Number(localStorage.getItem("schedule-default-delay") === "last" ? localStorage.getItem("schedule-delay") : localStorage.getItem("schedule-default-delay")) || 5,
    quota: quotaInitial,
    cycleEstimateNode: null,
    cycleNoticeNode: null,
    timezone: "",
    preview: null,
    error: "",
    busy: false,
    loadingPreview: false,
    delayInvalid: false,
    previewSeq: 0,
    previewTimer: null,
  };

  if (memory && ["fixed", "window", "cycle"].includes(memory.mode)) {
    Object.assign(state, memory);
    state.rememberedWindow = memory.mode === "window" ? memory.windowMinutes : null;
    state.rememberedCycle = memory.mode === "cycle" ? memory.cycleMinutes : null;
  }

  function windowsWithKeys() {
    return (state.quota?.windows || []).map(window => {
      const key = scheduleWindowKey(window);
      return {window, key, selectable: Boolean(key)};
    });
  }

  function selectableWindows() {
    return windowsWithKeys().filter(entry => entry.selectable);
  }

  function ensureWindowSelection() {
    const candidates = selectableWindows();
    if (state.rememberedWindow && !candidates.some(entry => entry.window.window_minutes === state.rememberedWindow)) {
      state.window = "";
      return candidates;
    }
    if (!candidates.some(entry => entry.key === state.window)) {
      state.window = (candidates.find(entry => entry.window.window_minutes === state.windowMinutes) ||
        candidates.find(entry => entry.window.window_minutes === 300) || candidates[0])?.key || "";
    }
    state.windowMinutes = candidates.find(entry => entry.key === state.window)?.window.window_minutes ?? state.windowMinutes;
    return candidates;
  }

  function selectedWindow() {
    return selectableWindows().find(entry => entry.key === state.window) || null;
  }

  function cycleTargetDate() {
    if (!state.cycleTarget) return null;
    const date = new Date(state.cycleTarget);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function selectedCycleWindow() {
    return cycleWindowOptions(state.quota).find(window => window.window_minutes === state.cycleMinutes) || null;
  }

  function cycleBlockReason() {
    if (cycleMode === "fixed") {
      return "该 Agent 额度窗口为固定周期，不能倒推首次调用；请使用固定日期时间或下次重置后。";
    }
    if (cycleMode !== "first_use") {
      return "该 Agent 额度周期机制尚未明确（当前为未知），请先在 配置 → CLI确认由首次调用启动周期，或使用普通定时。";
    }
    if (state.quota?.status !== "ready") {
      return "无法核实当前额度窗口（" + scheduleQuotaStatusLabel(state.quota?.status) +
        (state.quota?.reason ? "：" + state.quota.reason : "") + "）；请使用普通定时。";
    }
    const window = selectedCycleWindow();
    if (!window) return "该周期额度窗口不存在或无法唯一识别；请选择已知周期或使用普通定时。";
    if (window.reset) {
      const reset = Date.parse(window.reset);
      if (!Number.isFinite(reset)) return "无法核实当前重置时间。请选择「固定日期时间」。";
      return "";
    }
    if (window.remaining != null && window.remaining !== 100) {
      return "周期已启动或额度已有消耗（剩余 " + window.remaining + (window.unit || "%") +
        "），无法核实首次调用条件；请使用普通定时。";
    }
    return "";
  }

  function updateCycleEstimate() {
    if (!state.cycleEstimateNode?.isConnected) return;
    const target = cycleTargetDate();
    const due = target && state.cycleMinutes ? new Date(target.getTime() - state.cycleMinutes * 60000) : null;
    const past = Boolean(due && due.getTime() <= Date.now());
    state.cycleEstimateNode.textContent = due
      ? (past ? "倒推调用时间已过，请重选：已过 " : "预计调用：") + formatScheduleFull(due.toISOString()) +
        " · 窗口 " + shortWindow(state.cycleMinutes)
      : "预计调用：请选择有效的目标重置时间与周期";
    state.cycleEstimateNode.classList.toggle("is-past", past);
    state.cycleTimelineNode.replaceChildren(renderCycleTimeline(selectedCycleWindow(), target, due, state.cycleMinutes, state.quota?.status, state.preview?.prediction));
    const conflict = state.preview?.prediction?.conflicts?.[0];
    const blocked = past ? "倒推启动时间已过，请重选目标日期时间或周期" : (conflict ? conflict.reason + (conflict.next_target ? "；建议目标 " + formatScheduleFull(conflict.next_target) : "；" + (conflict.suggestion_reason || "请调整预约")) : cycleBlockReason());
    if (state.cycleNoticeNode) {
      state.cycleNoticeNode.hidden = !blocked;
      state.cycleNoticeNode.textContent = blocked || "";
    }
  }

  function buildRequest() {
    const dispatch = {project_id: projectId, stage, agent, tasks: sameProject.filter(entry => entry.kind === "task").map(entry => entry.item.id),
      todos: todoEntries.map(entry => entry.item.id),
      replace_schedules: replacing.map(row => row.id)};
    const packageRow = existing.find(row => row.id === appendTarget.value);
    if (appendTarget.value) {
      if (!packageRow || Date.parse(packageRow.due) <= Date.now()) throw new Error("目标预约已过期或失效，请重新选择");
      return {dispatch, due: packageRow.due};
    }
    if (state.mode === "cycle") {
      const target = cycleTargetDate();
      if (!target) throw new Error("请选择目标重置日期与时间");
      if (target.getTime() <= Date.now()) throw new Error("目标重置时间必须晚于当前时间");
      if (state.rememberedCycle && !selectedCycleWindow()) throw new Error("上次使用的窗口已失效，请重新选择额度窗口");
      if (!state.cycleMinutes) throw new Error("请选择额度周期");
      const due = new Date(target.getTime() - state.cycleMinutes * 60000);
      if (due.getTime() <= Date.now()) throw new Error("倒推启动时间已过，请重选目标日期时间或周期");
      const blocked = cycleBlockReason();
      if (blocked) throw new Error(blocked);
      return {dispatch, target_reset: target.toISOString(), cycle_minutes: state.cycleMinutes};
    }
    if (state.mode === "fixed") {
      if (!state.fixed) throw new Error("请选择日期与时间");
      const date = new Date(state.fixed);
      if (Number.isNaN(date.getTime())) throw new Error("日期时间格式不正确");
      if (date.getTime() <= Date.now()) throw new Error("预约时间必须晚于当前时间");
      return {dispatch, due: date.toISOString()};
    }
    const selected = selectedWindow();
    if (!selected) throw new Error(state.rememberedWindow ? "上次使用的窗口已失效，请重新选择额度窗口" : "无可靠重置时间，请改用固定日期时间");
    if (state.delayInvalid) throw new Error("延迟须为正整数分钟");
    if (!Number.isInteger(state.delay) || state.delay <= 0) throw new Error("延迟须为正整数分钟");
    return {dispatch, window: selected.window.window_minutes, delay: state.delay, reset: selected.window.reset};
  }

  const body = el("div", {class: "ios-sheet-body schedule-body"});
  const footer = el("footer", {class: "sheet-footer"});
  const sheet = el("div", {class: "ios-sheet schedule-sheet", "data-no-dirty-check": "true"}, body, footer);

  const modeOptions = [
    ["fixed", "固定日期时间"],
    ["window", "下次重置后"],
  ];
  modeOptions.push(["cycle", stage === "planning" ? "倒推首次规划" : "倒推首次执行"]);
  const modeButtons = modeOptions.map(([value, label]) => ({
    value,
    node: button(label, () => {
      if (state.mode === value) return;
      state.mode = value;
      state.preview = null;
      state.error = "";
      renderModeButtons();
      renderMode();
      renderPreview();
      schedulePreview(0);
    }, "", {"aria-pressed": String(state.mode === value)}),
  }));
  const modeControl = el("div", {class: "segmented schedule-mode", role: "group", "aria-label": "触发方式"},
    ...modeButtons.map(item => item.node));
  const modePanel = el("div", {class: "schedule-section schedule-mode-panel"});
  const previewHost = el("div", {class: "schedule-preview-host"});
  const appendTarget = el("select", {}, el("option", {value: ""}, "新建任务包"),
    ...existing.map(row => el("option", {value: row.id}, schedulePackageLabel(row))));
  appendTarget.value = destination;
  function choosePackage() {
    const row = existing.find(row => row.id === appendTarget.value);
    if (row) {
      state.mode = "fixed";
      state.fixed = scheduleDateValue(new Date(row.due));
      renderModeButtons();
      renderMode();
      schedulePreview(0);
    } else {
      renderMode();
      schedulePreview(0);
    }
  }
  appendTarget.addEventListener("change", choosePackage);
  if (destination) {
    state.mode = "fixed";
    state.fixed = scheduleDateValue(new Date(existing.find(row => row.id === destination).due));
  }
  body.append(
    field("任务包", appendTarget),
    el("div", {class: "schedule-hero"},
      el("h3", {}, "定时派发 · " + scheduleStageLabel(stage)),
      el("div", {class: "schedule-meta-line"},
        el("span", {}, agentInfo.name),
        el("span", {}, "模型：" + ([cfg[stage], ...(cfg[stage + "_alternatives"] || [])].find(choice => choice?.agent === agent)?.model || "CLI 默认")),
        el("span", {}, "项目：" + projectName),
        el("span", {}, "共 " + sameProject.length + " 张任务卡"))),
    el("section", {class: "schedule-section"},
      el("h4", {}, "触发方式"),
      modeControl),
    modePanel,
    previewHost);

  function renderModeButtons() {
    for (const item of modeButtons) item.node.setAttribute("aria-pressed", String(state.mode === item.value));
  }

  function updateDelayButtons() {
    for (const node of modePanel.querySelectorAll("[data-schedule-preset]")) {
      node.setAttribute("aria-pressed", String(Number(node.dataset.schedulePreset) === state.delay));
    }
  }

  function switchToFixed() {
    state.mode = "fixed";
    state.preview = null;
    state.error = "";
    renderModeButtons();
    renderMode();
    renderPreview();
    schedulePreview(0);
  }

  function dateAdjuster(input) {
    const unit = el("select", {"aria-label": "调节单位"}, ...[["day","日"],["hour","时"],["minute","分"]].map(([value,label]) => el("option",{value},label)));
    unit.value = "minute";
    function adjust(delta) {
      const date = new Date(input.value);
      if (!Number.isFinite(date.getTime())) return;
      if (unit.value === "day") date.setDate(date.getDate() + delta);
      else if (unit.value === "hour") date.setHours(date.getHours() + delta);
      else date.setMinutes(date.getMinutes() + delta);
      input.value = scheduleDateValue(date);
      input.dispatchEvent(new Event("input", {bubbles:true}));
    }
    input.addEventListener("keydown", event => {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        adjust(event.key === "ArrowUp" ? 1 : -1);
      }
    });
    return el("div",{class:"schedule-date-adjust"}, input, unit,
      button("−",()=>adjust(-1),"outline",{type:"button","aria-label":"减少时间"}),
      button("+",()=>adjust(1),"outline",{type:"button","aria-label":"增加时间"}));
  }

  function renderMode() {
    const target = existing.find(row => row.id === appendTarget.value);
    modeControl.hidden = Boolean(target);
    if (target) {
      modePanel.replaceChildren(el("p", {}, "加入到 " + schedulePackageLabel(target)),
        target.cycle ? el("p", {}, "目标重置 " + formatScheduleFull(target.cycle.target)) : null);
      return;
    }
    if (state.mode === "fixed") {
      const input = el("input", {type: "datetime-local", value: state.fixed, "aria-label": "预约日期时间"});
      input.addEventListener("input", () => {
        state.fixed = input.value;
        state.error = "";
        schedulePreview(200);
      });
      modePanel.replaceChildren(
        field("日期与时间", dateAdjuster(input)));
      return;
    }
    if (state.mode === "cycle") {
      const cycles = cycleWindowOptions(state.quota);
      if (!cycles.length) {
        modePanel.replaceChildren(
          el("p", {class: "schedule-empty"}, "未查到该 Agent 的可识别额度周期；无可靠周期时请改用固定日期时间。"),
          button("改用固定日期时间", switchToFixed, "outline"));
        return;
      }
      if (!state.rememberedCycle && !cycles.some(window => window.window_minutes === state.cycleMinutes)) state.cycleMinutes = cycles[0].window_minutes;
      const targetInput = el("input", {type: "datetime-local", value: state.cycleTarget, "aria-label": "目标重置日期时间"});
      targetInput.addEventListener("input", () => {
        state.cycleTarget = targetInput.value;
        state.error = "";
        updateCycleEstimate();
        schedulePreview(200);
      });
      const periodSelect = el("select", {"aria-label": "额度周期"},
        ...cycles.map(window => el("option", {value: String(window.window_minutes)},
          shortWindow(window.window_minutes))));
      periodSelect.value = String(state.cycleMinutes);
      periodSelect.addEventListener("change", () => {
        state.rememberedCycle = null;
        state.cycleMinutes = Number(periodSelect.value);
        state.error = "";
        updateCycleEstimate();
        schedulePreview(0);
      });
      const estimate = el("p", {class: "schedule-meta-line schedule-cycle-estimate", "data-cycle-estimate": "true"});
      const noticeNode = el("p", {class: "schedule-error", role: "status", hidden: true});
      state.cycleEstimateNode = estimate;
      state.cycleNoticeNode = noticeNode;
      state.cycleTimelineNode = el("div", {class: "schedule-cycle-timeline"});
      modePanel.replaceChildren(
        field("目标重置日期与时间", dateAdjuster(targetInput)),
        field("额度窗口", periodSelect),
        estimate, state.cycleTimelineNode, noticeNode,
        el("p", {class: "schedule-meta-line"}, "到点调用会消耗相应额度。"));
      updateCycleEstimate();
      return;
    }
    const candidates = ensureWindowSelection();
    const windows = windowsWithKeys();
    if (!windows.length) {
      modePanel.replaceChildren(
        el("p", {class: "schedule-empty"}, "未查到该 Agent 的额度窗口；无可靠时间时请改用固定日期时间。"),
        button("改用固定日期时间", switchToFixed, "outline"));
      return;
    }
    const windowList = el("div", {class: "schedule-window-list"}, windows.map(({window, key, selectable}) => {
      const radio = el("input", {type: "radio", name: "schedule-window", value: key, checked: key === state.window,
        disabled: !selectable, "aria-label": formatScheduleWindow(window)});
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        state.rememberedWindow = null;
        state.window = key;
        state.windowMinutes = window.window_minutes;
        state.error = "";
        schedulePreview(0);
      });
      const resetText = selectable ? "重置时间：" + formatScheduleFull(window.reset) + " · 剩余 " +
        (window.remaining != null ? window.remaining + (window.unit || "%") : "未知") :
        "重置时间未知 · 剩余 " + (window.remaining != null ? window.remaining + (window.unit || "%") : "未知");
      return el("label", {class: "schedule-window-option" + (selectable ? "" : " is-unavailable")},
        radio,
        el("span", {class: "schedule-window-copy"},
          el("strong", {}, shortWindow(window.window_minutes) + " 窗口"),
          el("small", {}, resetText)));
    }));
    const customInput = el("input", {type: "number", min: "1", step: "1", value: String(state.delay),
      inputmode: "numeric", "aria-label": "自定义延迟分钟数", class: "schedule-delay-input"});
    const presets = [1, 5, 10, 60].map(minutes => {
      const node = button(minutes + " 分钟", () => {
        state.delay = minutes;
        state.delayInvalid = false;
        customInput.value = String(minutes);
        state.error = "";
        updateDelayButtons();
        schedulePreview(0);
      }, "outline schedule-preset-pill", {type: "button", "data-schedule-preset": String(minutes),
        "aria-pressed": String(state.delay === minutes)});
      return node;
    });
    customInput.addEventListener("input", () => {
      const value = Number(customInput.value);
      if (!customInput.value.trim() || !Number.isInteger(value) || value <= 0) {
        state.delayInvalid = true;
        state.loadingPreview = false;
        state.previewSeq++;
        state.preview = null;
        state.error = "自定义延迟须为正整数分钟";
        updateDelayButtons();
        renderPreview();
        renderFooter();
        return;
      }
      state.delayInvalid = false;
      state.delay = value;
      state.error = "";
      updateDelayButtons();
      schedulePreview(250);
    });
    const delayRow = el("div", {class: "schedule-delay-row"},
      el("span", {class: "schedule-meta-line"}, "重置后延迟"),
      ...presets,
      el("label", {class: "schedule-delay-custom"}, "自定义", customInput, "分钟"));
    if (!candidates.length) {
      modePanel.replaceChildren(...[
        el("p", {class: "schedule-empty"}, "没有带可靠重置时间的额度窗口，请改用固定日期时间。"),
        windows.length ? windowList : null,
        delayRow,
        button("改用固定日期时间", switchToFixed, "outline"),
      ].filter(Boolean));
      return;
    }
    modePanel.replaceChildren(
      el("h4", {}, "额度窗口（选择重置节点）"),
      windowList,
      delayRow);
  }

  function renderPreview() {
    const cycleTarget = state.mode === "cycle" ? cycleTargetDate() : null;
    const localCycleDue = cycleTarget && state.cycleMinutes
      ? new Date(cycleTarget.getTime() - state.cycleMinutes * 60000) : null;
    const triggerTime = state.mode === "cycle" && localCycleDue
      ? formatScheduleFull(localCycleDue.toISOString()) + (localCycleDue.getTime() <= Date.now() ? "（已过，请重选）" : "")
      : state.preview
        ? formatScheduleFull(state.preview.due)
        : (state.loadingPreview ? "正在计算…" : "—");
    const summaryRows = [
      [state.mode === "cycle" ? "预计调用时间" : "触发时间", triggerTime],
    ];
    if (state.mode === "cycle") {
      if (state.cycleMinutes) summaryRows.push(["所选窗口", shortWindow(state.cycleMinutes) + " · 目标 " +
        (cycleTarget ? formatScheduleFull(cycleTarget.toISOString()) : "—")]);

    }
    if (state.mode === "window" && selectedWindow()) {
      summaryRows.push(["所选窗口", formatScheduleWindow(selectedWindow().window) + " · 延迟 " + state.delay + " 分钟"]);
    }
    if (state.quota?.status !== "ready") {
      summaryRows.push(["额度快照", scheduleQuotaStatusLabel(state.quota?.status) + (state.quota?.reason ? "（" + state.quota.reason + "）" : "")]);
    }
    const summary = el("dl", {class: "schedule-summary-grid"},
      summaryRows.flatMap(([label, value]) => [el("dt", {}, label), el("dd", {}, value)]));
    const parts = [];
    if (replacing.length) parts.push(el("section", {class: "schedule-section"},
      el("h4", {}, "将替换的定时预约"),
      el("ul", {}, replacing.map(row => el("li", {}, row.dispatch.tasks.filter(id => taskTitles.has(id)).join("、") +
        " · " + formatScheduleFull(row.due))))));
    if (state.loadingPreview) parts.push(el("p", {class: "schedule-empty", role: "status"}, "正在核对任务与额度…"));
    if (state.error) parts.push(el("p", {class: "schedule-error", role: "alert"}, state.error));
    parts.push(el("section", {class: "schedule-section"}, el("h4", {}, "触发与额度"), summary));
    const preview = state.preview;
    const skippedItems = [
      ...(preview?.skipped || []).map(item => ({id: item.id, reason: scheduleSkipReason(item.id, item.reason)})),
      ...excludedReasons.map(item => ({id: item.id, reason: item.reason})),
    ];
    if (preview) {
      if (pendingApprovals.length) parts.push(el("section", {class: "schedule-section"},
        el("h4", {}, "确认时先批准的任务"),
        el("ul", {class: "schedule-task-list"}, pendingApprovals.map(({item}) => el("li", {}, item.id + " · " + item.title)))));
      const accepted = preview.dispatch?.tasks || [];
      if (preview.todos?.length) parts.push(el("section", {class: "schedule-section"},
        el("h4", {}, "确认时转换的待办（" + preview.todos.length + "）"),
        el("ul", {class: "schedule-task-list"}, preview.todos.map(todo => el("li", {}, "待办 #" + todo.id + " · " + todo.title)))));
      parts.push(el("section", {class: "schedule-section"},
        el("h4", {}, "合格清单（" + accepted.length + "）"),
        accepted.length ? el("ul", {class: "schedule-task-list"}, accepted.map(taskId =>
          el("li", {}, el("span", {class: "task-number task-mono"}, taskId),
            el("span", {}, taskTitles.get(taskId) || "任务卡"))))
          : el("p", {class: "schedule-empty"}, "没有合格任务")));
      parts.push(el("section", {class: "schedule-section"},
        el("h4", {}, "跳过清单（" + skippedItems.length + "）"),
        skippedItems.length ? el("ul", {class: "schedule-task-list"}, skippedItems.map(item =>
          el("li", {class: "is-skipped"}, el("span", {class: "task-number task-mono"}, item.id),
            el("span", {}, (taskTitles.get(item.id) ? taskTitles.get(item.id) + " · " : "") + item.reason))))
          : el("p", {class: "schedule-empty"}, "无跳过项")));
    } else if (skippedItems.length) {
      parts.push(el("section", {class: "schedule-section"},
        el("h4", {}, "跳过清单（" + skippedItems.length + "）"),
        el("ul", {class: "schedule-task-list"}, skippedItems.map(item =>
          el("li", {class: "is-skipped"}, el("span", {class: "task-number task-mono"}, item.id),
            el("span", {}, item.reason))))));
    }
    previewHost.replaceChildren(...parts);
  }

  function renderFooter() {
    footer.replaceChildren(
      button("取消", () => $("dialog").close(), "outline"),
      button(state.busy ? "正在确认…" : "确认定时", confirmSchedule, "primary", {disabled: state.busy || state.loadingPreview || Boolean(!appendTarget.value && state.preview?.prediction?.conflicts?.length) || !state.preview || !(state.preview.dispatch.tasks.length || state.preview.dispatch.todos?.length || pendingApprovals.length)}));
  }

  function schedulePreview(delay = 0) {
    clearTimeout(state.previewTimer);
    const seq = ++state.previewSeq;
    state.loadingPreview = true;
    state.preview = null;
    if (state.mode === "cycle") updateCycleEstimate();
    renderPreview();
    renderFooter();
    const run = async () => {
      if (seq !== state.previewSeq || !sheet.isConnected) return;
      let request;
      try {
        request = buildRequest();
      } catch (error) {
        state.loadingPreview = false;
        state.preview = null;
        state.error = error.message || String(error);
        renderPreview();
        renderFooter();
        return;
      }
      try {
        const preview = await api("/agent-schedules/preview", "POST", request);
        if (seq !== state.previewSeq || !sheet.isConnected) return;
        state.preview = preview;
        state.error = "";
        state.timezone = preview.timezone || state.timezone;
        state.loadingPreview = false;
        if (preview.quota) {
          const before = (state.quota?.windows || []).map(cycleWindowSignature).join(",");
          const previousWindow = state.window;
          const beforeCycle = cycleWindowOptions(state.quota).map(window => window.window_minutes).join(",");
          state.quota = preview.quota;
          ensureWindowSelection();
          const after = (state.quota?.windows || []).map(cycleWindowSignature).join(",");
          const afterCycle = cycleWindowOptions(state.quota).map(window => window.window_minutes).join(",");
          if (state.mode === "window" && before !== after) renderMode();
          if (state.mode === "window" && previousWindow !== state.window) {
            schedulePreview(0);
            return;
          }
          if (state.mode === "cycle") {
            if (beforeCycle !== afterCycle) renderMode();
          }
        }
        if (state.mode === "cycle") updateCycleEstimate();
        renderPreview();
        renderFooter();
      } catch (error) {
        if (seq !== state.previewSeq || !sheet.isConnected) return;
        state.loadingPreview = false;
        state.preview = null;
        state.error = error.message || String(error);
        renderPreview();
        renderFooter();
      }
    };
    if (delay > 0) state.previewTimer = setTimeout(run, delay);
    else void run();
  }

  async function refreshAppendTarget() {
    const id = appendTarget.value;
    const previous = existing.find(row => row.id === id);
    const latest = (await api("/agent-schedules")).schedules || [];
    existing = compatibleSchedulePackages(latest, stage, agent, entries);
    const target = existing.find(row => row.id === id);
    appendTarget.replaceChildren(el("option", {value: ""}, "新建任务包"),
      ...existing.map(row => el("option", {value: row.id}, schedulePackageLabel(row))));
    if (!target) {
      appendTarget.append(el("option", {value: id, disabled: true}, "原任务包（已失效）"));
      appendTarget.value = id;
      state.preview = null;
      throw new Error("目标预约已过期、取消或失效，请重新选择任务包");
    }
    appendTarget.value = id;
    if (previous && previous.due !== target.due) {
      choosePackage();
      throw new Error("目标预约时间已改变，请核对后重新确认");
    }
    return target;
  }

  async function confirmSchedule() {
    if (state.busy || state.loadingPreview || Boolean(!appendTarget.value && state.preview?.prediction?.conflicts?.length) || !state.preview || !(state.preview.dispatch.tasks.length || state.preview.dispatch.todos?.length || pendingApprovals.length)) return;
    state.busy = true;
    state.error = "";
    renderPreview();
    renderFooter();
    try {
      if (appendTarget.value) await refreshAppendTarget();
      const request = buildRequest();
      if (pendingApprovals.length) {
        const {ready, errors} = await approveBatchExecution(pendingApprovals);
        const approvedIds = new Set(ready.map(({item}) => item.id));
        pendingApprovals = pendingApprovals.filter(({item}) => !approvedIds.has(item.id));
        if (errors.length || pendingApprovals.length) throw new Error("批准未全部成功，请核对任务状态后重试：" + errors.join("；"));
      }
      const preview = await api("/agent-schedules/preview", "POST", request);
      if (!sheet.isConnected) return;
      state.preview = preview;
      state.quota = preview.quota || state.quota;
      state.timezone = preview.timezone || state.timezone;
      if (preview.prediction?.conflicts?.length && !appendTarget.value) throw new Error(preview.prediction.conflicts[0].reason);
      const duplicates = (preview.skipped || []).filter(item => String(item.reason || "").includes("已有预约"));
      if (duplicates.length) {
        throw new Error("任务已有预约：" + duplicates.map(item => item.id + "：" + item.reason).join("；"));
      }
      if (!preview.dispatch.tasks.length && !preview.dispatch.todos?.length) {
        const reasons = (preview.skipped || []).map(item => item.id + "：" + scheduleSkipReason(item.id, item.reason)).join("；");
        throw new Error("没有合格任务可直接定时" + (reasons ? "：" + reasons : ""));
      }
      if (appendTarget.value && replacing.length) throw new Error("请先完成原预约重组再追加任务");
      let saved;
      if (appendTarget.value) {
        if (preview.cycle) throw new Error("改变倒推目标请在管理页操作");
        const target = await refreshAppendTarget();
        saved = await api("/agent-schedules/regroup", "POST", {destination: target.id, tasks: preview.dispatch.tasks});
      } else {
        saved = await api("/agent-schedules", "POST", {...request, dispatch: preview.dispatch});
      }
      const savedRow = appendTarget.value ? saved : null;
      const remembered = savedRow?.cycle ? {...state, mode: "cycle", cycleTarget: scheduleDateValue(new Date(savedRow.cycle.target)), cycleMinutes: savedRow.cycle.minutes}
        : savedRow ? {...state, mode: "fixed", fixed: scheduleDateValue(new Date(savedRow.due))} : state;
      rememberSchedule(stage, agent, remembered);
      if (state.mode !== "cycle") localStorage.setItem("schedule-mode", state.mode);
      if (state.mode === "window") localStorage.setItem("schedule-delay", String(state.delay));
      state.busy = false;
      $("dialog").close();
      toast(preview.cycle
        ? "已加入定时" + (stage === "planning" ? "规划" : "执行") + "任务包 · 目标 " + formatScheduleFull(preview.cycle.target) + " · 预计 " + formatScheduleFull(preview.due) + " 倒推启动"
        : "已加入" + scheduleStageLabel(stage) + "定时任务包 · " + formatScheduleFull(preview.due) + " 触发", "success");
      if (typeof refreshTasks === "function") await refreshTasks();
      if (saved?.converted?.length) await revealCreatedTasks(saved.converted);
      if (saved?.conversion_errors?.length) toast(saved.conversion_errors.join("；"), "warning");
    } catch (error) {
      if (typeof refreshTasks === "function") await refreshTasks();
      state.busy = false;
      state.error = error.message || String(error);
      if (sheet.isConnected) {
        renderPreview();
        renderFooter();
      }
    }
  }

  dialog("定时派发任务包", sheet);
  renderModeButtons();
  renderMode();
  renderPreview();
  renderFooter();
  schedulePreview(0);
}

async function refreshScheduleViews(returnTo) {
  if (typeof returnTo === "function") return returnTo();
  if (returnTo === "manager") await showDispatchSchedules();
  else if (typeof refreshTasks === "function") await refreshTasks();
}

async function openScheduleReschedule({ids, title: dialogTitle = "改期定时", returnTo} = {}) {
  let rows;
  try {
    rows = (await api("/agent-schedules")).schedules || [];
  } catch (error) {
    toast(error.message, "error");
    return;
  }
  const targets = rows.filter(row => ids.includes(row.id));
  if (!targets.length) {
    toast("找不到可改期的定时任务", "warning");
    return;
  }
  const allCycle = targets.every(row => row.cycle);
  const current = targets.length === 1
    ? new Date(allCycle ? targets[0].cycle.target : targets[0].due) : null;
  const initial = current && current.getTime() > Date.now() ? current : defaultScheduleDate(10);
  const dateLabel = allCycle ? "新的目标重置时间" : "新的日期与时间";
  const dateInput = el("input", {type: "datetime-local", value: scheduleDateValue(initial), "aria-label": dateLabel});
  const errorBox = el("p", {class: "schedule-error", role: "alert", hidden: true});
  const mode = el("select", {}, ...(allCycle ? [el("option", {value: "cycle"}, "按目标重置时间倒推")] : []), el("option", {value: "fixed"}, "固定日期时间"), el("option", {value: "window"}, "下次重置后"));
  const stats = await api("/agent-stats").catch(() => ({agents: []}));
  const windows = [...new Set((stats.agents || []).flatMap(agent => (agent.quota?.windows || []).map(window => window.window_minutes)))];
  const windowInput = el("select", {}, windows.map(minutes => el("option", {value: minutes}, formatScheduleSpan(minutes))));
  const delayInput = el("input", {type: "number", min: 1, step: 1, value: Number(localStorage.getItem("schedule-delay")) || 5});
  const proposed = el("div", {class: "schedule-meta-line"});
  const updateProposed = async () => {
    dateInput.disabled = mode.value === "window";
    dateInput.setAttribute("aria-label", mode.value === "cycle" ? "新的目标重置时间" : "新的日期与时间");
    windowInput.disabled = delayInput.disabled = mode.value !== "window";
    try {
      const values = await Promise.all(targets.map(async row => {
        const due = mode.value === "cycle" ? new Date(new Date(dateInput.value).getTime() - row.cycle.minutes * 60000).toISOString() : mode.value === "fixed" ? new Date(dateInput.value).toISOString() :
          (await api("/agent-schedules/preview", "POST", {dispatch: row.dispatch, window: Number(windowInput.value), delay: Number(delayInput.value)})).due;
        return row.dispatch.agent + " · " + row.dispatch.tasks.join("、") + "：" + formatScheduleFull(row.due) + " → " + formatScheduleFull(due);
      }));
      proposed.textContent = values.join("；");
    } catch (error) { proposed.textContent = error.message; }
  };
  for (const control of [mode, dateInput, windowInput, delayInput]) control.addEventListener("change", updateProposed);
  void updateProposed();
  const save = button("确认改期", async () => {
    if (save.disabled) return;
    errorBox.hidden = true;
    if (!dateInput.value) {
      errorBox.textContent = "请选择日期与时间";
      errorBox.hidden = false;
      return;
    }
    const date = new Date(dateInput.value);
    if (Number.isNaN(date.getTime())) {
      errorBox.textContent = "日期时间格式不正确";
      errorBox.hidden = false;
      return;
    }
    if (mode.value === "fixed" && date.getTime() <= Date.now()) {
      errorBox.textContent = "预约时间必须晚于当前时间";
      errorBox.hidden = false;
      return;
    }
    save.disabled = true;
    save.textContent = "正在保存…";
    try {
      await api("/agent-schedules/batch", "POST", {items: targets.map(row => ({id: row.id})), mode: mode.value, ...(mode.value !== "window" ? {due: date.toISOString()} : {window: Number(windowInput.value), delay: Number(delayInput.value)})});
      $("dialog").close();
      toast(mode.value === "cycle"
        ? "已修改 " + targets.length + " 个定时任务包的目标重置时间 · " + formatScheduleFull(date.toISOString())
        : "已改期 " + targets.length + " 个定时任务包 · " + formatScheduleFull(date.toISOString()), "success");
      await refreshScheduleViews(returnTo);
    } catch (error) {
      errorBox.textContent = error.message || String(error);
      errorBox.hidden = false;
      save.disabled = false;
      save.textContent = "确认改期";
    }
  }, "primary");
  const agentName = targets.length === 1
    ? ((cachedAgentCLIConfig?.agents || []).find(item => item.id === targets[0].dispatch.agent)?.name || targets[0].dispatch.agent)
    : "";
  const closeReschedule = () => {
    if (returnTo === "manager") void showDispatchSchedules();
    else $("dialog").close();
  };
  dialog(allCycle && targets.length === 1 ? "修改目标重置时间" : dialogTitle, el("div", {class: "ios-sheet schedule-sheet", "data-no-dirty-check": "true"},
    el("div", {class: "ios-sheet-body schedule-body"},
      el("div", {class: "schedule-hero"},
        el("h3", {}, targets.length === 1
          ? scheduleStageLabel(targets[0].dispatch.stage) + " · " + agentName +
            (allCycle ? " · 周期 " + formatScheduleSpan(targets[0].cycle.minutes) : "")
          : (allCycle ? "批量修改目标重置时间 " : "批量改期 ") + targets.length + " 个定时任务包"),
        el("div", {class: "schedule-meta-line"}, "时区：" + scheduleTimezoneLabel())),
      field("触发方式", mode), field(dateLabel, dateInput), field("额度窗口", windowInput), field("延迟分钟", delayInput), proposed,
      notice(allCycle
        ? "将调整目标重置时间，并按包内周期倒推新的预计调用时间；到点前仍会核对周期状态、任务卡与额度。"
        : "将调整所选定时任务的触发时间；包内任务和任务卡状态不变，原已错过的任务改期后恢复待触发。"),
      errorBox),
    el("footer", {class: "sheet-footer editor-actions"},
      button("取消", closeReschedule, "outline"), save)));
}

async function resumeMissedSchedule(id, {returnTo} = {}) {
  const due = new Date(Date.now() + 3000).toISOString();
  try {
    await api("/agent-schedules/" + encodeURIComponent(id), "PATCH", {due});
    toast("已安排在约 3 秒后立即补跑", "success");
    await refreshScheduleViews(returnTo);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function cancelSchedulePackage(id, {returnTo} = {}) {
  if (!await askConfirm({title: "取消整个定时包", message: "取消这个定时任务包的预约？包内任务本身不会改变。",
    confirmLabel: "取消整包", danger: true})) return;
  try {
    await api("/agent-schedules/" + encodeURIComponent(id), "PATCH", {cancel: true});
    toast("已取消整个定时包", "success");
    await refreshScheduleViews(returnTo);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function resumeSchedulePackage(id, {returnTo} = {}) {
  return resumeMissedSchedule(id, {returnTo});
}

async function removeTaskFromSchedule(taskOrId, taskId, {returnTo} = {}) {
  let scheduleId, id;
  if (typeof taskOrId === "string") {
    scheduleId = taskOrId;
    id = taskId;
  } else {
    scheduleId = taskOrId?.schedule?.id;
    id = taskOrId?.id;
  }
  if (!scheduleId || !id) return;
  if (!await askConfirm({title: "从定时包移除任务",
    message: "将任务 " + id + " 从定时任务包中移除？若包内没有其他任务，整个定时包会取消。",
    confirmLabel: "移除", danger: true})) return;
  try {
    await api("/agent-schedules/" + encodeURIComponent(scheduleId), "PATCH", {remove: id});
    toast("已移除 " + id + " 的定时预约", "success");
    await refreshScheduleViews(returnTo);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function cancelScheduledTasks(entries, {returnTo} = {}) {
  const scheduled = entries.filter(entry => entry.kind === "task" && entry.item.schedule &&
    ["pending", "starting", "missed"].includes(entry.item.schedule.status));
  const editable = scheduled.filter(entry => ["pending", "missed"].includes(entry.item.schedule.status));
  const skipped = scheduled.length - editable.length;
  if (!editable.length) {
    toast(scheduled.length ? "所选定时预约正在启动或已结束，无法取消" : "所选任务没有可取消的定时预约", "warning");
    return;
  }
  if (!await askConfirm({title: "取消所选任务的定时",
    message: "从定时包移除所选 " + editable.length + " 个任务" + (skipped ? "（跳过 " + skipped + " 个正在启动的预约）" : "") +
      "；包内没有其他任务时会取消整个定时包。",
    confirmLabel: "取消定时", danger: true})) return;
  const items = editable.map(entry => ({id: entry.item.schedule.id, task_id: entry.item.id}));
  try {
    await api("/agent-schedules/batch", "POST", {items, cancel: true});
    toast("已取消 " + editable.length + " 个任务的定时", "success");
    await refreshScheduleViews(returnTo);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function batchCancelSchedulePackages(ids, {returnTo} = {}) {
  if (!ids.length) return;
  if (!await askConfirm({title: "批量取消定时", message: "取消选中的 " + ids.length + " 个定时任务包？包内任务本身不会改变。",
    confirmLabel: "取消所选", danger: true})) return;
  try {
    await api("/agent-schedules/batch", "POST", {items: ids.map(id => ({id})), cancel: true});
    toast("已取消 " + ids.length + " 个定时任务包", "success");
    await refreshScheduleViews(returnTo);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function batchDeleteSchedulePackages(ids, {returnTo} = {}) {
  if (!ids.length) return;
  if (!await askConfirm({title: "批量删除定时记录", message: "从列表删除选中的 " + ids.length + " 条已结束定时记录？",
    confirmLabel: "删除", danger: true})) return;
  try {
    await api("/agent-schedules/batch", "POST", {items: ids.map(id => ({id})), delete: true});
    toast("已删除 " + ids.length + " 条定时记录", "success");
    await refreshScheduleViews(returnTo);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function deleteScheduleRecord(id, {returnTo} = {}) {
  if (!await askConfirm({title: "删除定时记录", message: "从列表删除这条已结束的定时记录？",
    confirmLabel: "删除", danger: true})) return;
  try {
    await api("/agent-schedules/" + encodeURIComponent(id), "PATCH", {delete: true});
    toast("已删除定时记录", "success");
    await refreshScheduleViews(returnTo);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function showDispatchSchedules(focusId = null, host = null) {
  const state = {filter: "all", selected: new Set(), selectedTasks: new Map(), rows: [], tasks: new Map(), agents: new Map(),
    busy: false, loaded: false, error: ""};
  const filters = [["all", "全部"], ["active", "待触发 / 已错过"], ["ended", "已结束"]];
  const body = el("div", {class: "ios-sheet-body schedule-manager-body"});
  const footer = el("footer", {class: "sheet-footer"});
  const sheet = el("div", {class: "ios-sheet schedule-manager-sheet", "data-no-dirty-check": "true"}, body, footer);
  const filterButtons = filters.map(([key, label]) => ({
    key,
    node: button(label, () => {
      state.filter = key;
      state.selected.clear();
      syncToolbar();
      renderList();
      renderFooter();
    }, "", {"aria-pressed": String(state.filter === key)}),
  }));
  const selectAll = button("全选当前", () => {
    const keys = visibleRows().map(row => row.id);
    const allSelected = keys.length > 0 && keys.every(id => state.selected.has(id));
    for (const id of keys) {
      if (allSelected) state.selected.delete(id);
      else state.selected.add(id);
    }
    renderList();
    renderFooter();
  }, "outline");
  const refreshButton = button("刷新", () => { void reload(); }, "outline");
  const toolbar = el("div", {class: "schedule-manager-toolbar"},
    el("div", {class: "segmented schedule-mode", role: "group", "aria-label": "定时任务筛选"},
      ...filterButtons.map(item => item.node)),
    el("div", {class: "schedule-manager-actions"}, selectAll, refreshButton));
  const listHost = el("div", {class: "schedule-manager-list"});
  const summaryLine = el("p", {class: "schedule-meta-line schedule-manager-hint"},
    "定时预约独立于任务卡状态：任务卡 Markdown 不会提前改为规划中或已派发；到点逐项复核后再派发。");
  body.append(summaryLine, toolbar, listHost);
  if (host) host.replaceChildren(sheet); else dialog("定时任务管理", sheet);
  renderFooter();

  function visibleRows() {
    return state.rows.filter(row => {
      if (state.filter === "active") return ["pending", "starting", "missed"].includes(row.status);
      if (state.filter === "ended") return ["finished", "failed", "cancelled"].includes(row.status);
      return true;
    }).sort((a, b) => {
      const rank = {pending: 0, starting: 1, missed: 2, finished: 3, failed: 3, cancelled: 4};
      const left = rank[a.status] ?? 9;
      const right = rank[b.status] ?? 9;
      if (left !== right) return left - right;
      const leftDue = Date.parse(a.due) || 0;
      const rightDue = Date.parse(b.due) || 0;
      return ["finished", "failed", "cancelled"].includes(a.status) ? rightDue - leftDue : leftDue - rightDue;
    });
  }

  function syncToolbar() {
    for (const item of filterButtons) item.node.setAttribute("aria-pressed", String(state.filter === item.key));
    const keys = visibleRows().map(row => row.id);
    const allSelected = keys.length > 0 && keys.every(id => state.selected.has(id));
    selectAll.textContent = allSelected ? "取消全选当前" : "全选当前";
    selectAll.disabled = !keys.length;
  }

  async function reload() {
    state.busy = true;
    state.error = "";
    if (listHost.isConnected && !state.loaded) listHost.replaceChildren(el("p", {class: "schedule-empty", role: "status"}, "正在读取定时任务…"));
    renderFooter();
    try {
      const [schedulesRes, tasksRes, cfg] = await Promise.all([
        api("/agent-schedules"),
        api("/tasks?include_archived_projects=true").catch(() => api("/tasks")),
        api("/settings/agent-cli").catch(() => cachedAgentCLIConfig || {agents: []}),
      ]);
      if (!sheet.isConnected) return;
      if (cfg?.agents) cachedAgentCLIConfig = cfg;
      state.rows = schedulesRes.schedules || [];
      state.tasks = new Map((tasksRes.tasks || []).map(task => [task.project_id + "/" + task.id, task]));
      state.agents = new Map((cfg.agents || []).map(agent => [agent.id, agent.name]));
      const present = new Set(state.rows.map(row => row.id));
      for (const id of [...state.selected]) if (!present.has(id)) state.selected.delete(id);
      state.loaded = true;
    } catch (error) {
      if (!sheet.isConnected) return;
      state.error = error.message || String(error);
    } finally {
      state.busy = false;
      if (sheet.isConnected) {
        syncToolbar();
        renderList();
        renderFooter();
      }
    }
  }

  function resultText(result) {
    if (result?.run_id) return "已启动 · 运行 ID " + result.run_id;
    if (result?.reason) return "跳过：" + result.reason;
    return "";
  }

  function renderList() {
    if (state.error) {
      listHost.replaceChildren(el("p", {class: "schedule-error", role: "alert"}, state.error));
      return;
    }
    const rows = visibleRows();
    if (!rows.length) {
      listHost.replaceChildren(el("p", {class: "schedule-empty"},
        state.loaded ? "当前筛选下没有定时任务" : "正在读取定时任务…"));
      return;
    }
    listHost.replaceChildren(...rows.map(row => {
      const projectId = row.dispatch.project_id;
      const projectName = row.dispatch.tasks.map(id => state.tasks.get(projectId + "/" + id)?.project_name).find(Boolean) || projectId;
      const agentName = state.agents.get(row.dispatch.agent) || row.dispatch.agent;
      const canEdit = ["pending", "missed"].includes(row.status);
      const missed = row.status === "missed";
      const checkbox = el("input", {type: "checkbox", checked: state.selected.has(row.id),
        "aria-label": "选择定时包 " + scheduleStageLabel(row.dispatch.stage) + " " + formatScheduleFull(row.due)});
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) state.selected.add(row.id);
        else state.selected.delete(row.id);
        syncToolbar();
        renderFooter();
      });
      const actions = el("div", {class: "schedule-card-actions"},
        canEdit && row.source === "manual" ? button("移动…", () => regroup([{id: row.id}], row), "outline") : null,
        canEdit ? button("改期…", () => openScheduleReschedule({ids: [row.id], title: "改期定时", returnTo: "manager"}), "outline") : null,
        missed && !row.cycle ? button("立即补跑", () => resumeMissedSchedule(row.id, {returnTo: reload}), "outline") : null,
        canEdit ? button("取消整包", () => cancelSchedulePackage(row.id, {returnTo: reload}), "outline") : null,
        !canEdit && row.status !== "starting" ? button("删除记录", () => deleteScheduleRecord(row.id, {returnTo: reload}), "outline") : null);
      const card = el("article", {class: "schedule-card" + (missed ? " is-missed" : ""), "data-schedule-id": row.id},
        el("div", {class: "schedule-card-head"},
          checkbox,
          el("strong", {}, scheduleStageLabel(row.dispatch.stage) + " · " + agentName),
          el("span", {class: "schedule-status-pill is-" + row.status}, scheduleStatusLabel(row.status)),
          row.source === "quota" ? el("span", {class: "schedule-status-pill is-pending"},
            "额度续跑" + (row.retry ? " · 第 " + row.retry.attempt + " 次" : "") + (row.previous_run ? " · " + row.previous_run.slice(0, 8) : "")) : null,
          row.cycle ? el("span", {class: "schedule-status-pill is-cycle"},
            (row.dispatch.stage === "planning" ? "倒推首次规划" : "倒推首次执行") + " · " + formatScheduleSpan(row.cycle.minutes)) : null,
          actions),
        el("div", {class: "schedule-card-meta"},
          row.cycle
            ? el("span", {}, "目标重置：" + formatScheduleFull(row.cycle.target))
            : el("span", {}, "触发：" + formatScheduleFull(row.due)),
          row.cycle ? el("span", {}, "预计调用：" + formatScheduleFull(row.due)) : null,
          row.actual ? el("span", {}, "实际：" + formatScheduleFull(row.actual)) : null,
          el("span", {}, "项目：" + projectName),
          el("span", {}, "模型：" + (row.model || "CLI 默认")),
          el("span", {}, "时区：" + scheduleTimezoneLabel()),
          row.cycle ? el("span", {}, "周期来源：" + (row.cycle.source || "配置 → CLI「已确认首次调用启动额度周期」")) : null,
          row.cycle ? el("span", {}, "周期机制：" + (row.cycle.mechanism === "first_use" ? "已确认首次调用启动" : row.cycle.mechanism || "未核实")) : null,
          row.quota_after?.updated ? el("span", {}, "核对额度更新：" + formatScheduleFull(row.quota_after.updated)) : null,
          row.previous_run ? el("span", {}, "原运行：" + row.previous_run) : null),
        row.cycle_result ? el("p", {class: "schedule-cycle-result is-" + row.cycle_result.status},
          "重置点核对：" + formatCycleResult(row.cycle_result)) : null,
        row.cycle && row.status === "finished" && (row.results || []).some(result => result.run_id) && !row.cycle_result
          ? el("p", {class: "schedule-meta-line"}, "规划已启动，正在更新额度并核对实际重置点…") : null,
        missed ? el("p", {class: "schedule-error"}, "已错过触发时间：服务离线或启动中断，请先检查运行记录，再点击「立即补跑」「改期」或取消。") : null,
        el("div", {class: "schedule-card-tasks"}, row.dispatch.tasks.map(taskId => {
          const task = state.tasks.get(projectId + "/" + taskId);
          const result = (row.results || []).find(entry => entry.id === taskId);
          const outcome = resultText(result);
          const displayStatus = task ? (typeof boardDisplayStatus === "function" ? boardDisplayStatus(task) : task.status) : null;
          const taskCheck = el("input", {type: "checkbox", checked: state.selectedTasks.has(row.id + "/" + taskId),
            "aria-label": "选择任务 " + taskId, disabled: !canEdit});
          taskCheck.onchange = () => {
            const key = row.id + "/" + taskId;
            if (taskCheck.checked) state.selectedTasks.set(key, {id: row.id, task_id: taskId});
            else state.selectedTasks.delete(key);
            renderFooter();
          };
          return el("div", {class: "schedule-task-row"}, taskCheck,
            el("span", {class: "task-number task-mono"}, taskId),
            el("span", {class: "schedule-task-title", title: task?.title || taskId}, task?.title || "（未找到任务卡）"),
            task ? taskPill(displayStatus) : null,
            outcome ? el("span", {class: "schedule-result", title: outcome}, outcome) : null,
            canEdit ? button("移除", () => removeTaskFromSchedule(row.id, taskId, {returnTo: reload}), "outline") : null,
            canEdit && row.source === "manual" ? button("拆分 / 移动…", () => regroup([{id: row.id, task_id: taskId}], row), "outline") : null);
        })),
        (row.results || []).filter(result => !result.id).map(result =>
          el("p", {class: "schedule-error"}, result.reason || "预约已结束")));
      return card;
    }));
  }

  function regroup(items, source) {
    const target = el("select", {}, el("option", {value: ""}, "拆分为新包"),
      ...state.rows.filter(row => row.id !== source.id && row.source === "manual" && row.status === "pending" &&
        ["project_id", "agent", "stage"].every(key => row.dispatch[key] === source.dispatch[key]))
        .map(row => el("option", {value: row.id}, formatScheduleFull(row.due) + " · " + row.dispatch.tasks.join("、"))));
    const date = el("input", {type: "datetime-local", value: scheduleDateValue(new Date(source.due))});
    const error = el("p", {class: "schedule-error", role: "alert"});
    dialog("调整定时任务包", el("div", {class: "ios-sheet"},
      el("p", {}, "来源：" + items.map(item => item.task_id || source.dispatch.tasks.join("、")).join("、")),
      field("目标", target), field("新包时间", date), error,
      el("footer", {class: "sheet-footer"}, button("取消", () => showDispatchSchedules(), "outline"),
        button("确认调整", async () => {
          try {
            await api("/agent-schedules/regroup", "POST", {items, destination: target.value || null,
              due: target.value ? null : new Date(date.value).toISOString()});
            await refreshTasks();
            await showDispatchSchedules();
          } catch (failure) {
            error.textContent = failure.message || String(failure);
          }
        }, "primary"))));
  }

  function renderFooter() {
    const selectedRows = state.rows.filter(row => state.selected.has(row.id));
    const editable = selectedRows.filter(row => ["pending", "missed"].includes(row.status));
    const deletable = selectedRows.filter(row => !["pending", "starting"].includes(row.status));
    const moveItems = [...editable.map(row => ({id: row.id})), ...state.selectedTasks.values()];
    footer.replaceChildren(
      el("div", {class: "schedule-manager-actions"},
        button("移动所选…", () => regroup(moveItems, state.rows.find(row => row.id === moveItems[0].id)), "outline",
          {disabled: !moveItems.length}),
        button("改期所选（" + editable.length + "）…", () => openScheduleReschedule({
          ids: editable.map(row => row.id), title: "批量改期定时", returnTo: "manager"}),
          "outline", {hidden: !editable.length, disabled: state.busy}),
        button("取消所选（" + editable.length + "）", () => batchCancelSchedulePackages(
          editable.map(row => row.id), {returnTo: reload}), "outline", {hidden: !editable.length, disabled: state.busy}),
        button("删除所选（" + deletable.length + "）", () => batchDeleteSchedulePackages(
          deletable.map(row => row.id), {returnTo: reload}), "outline", {hidden: !deletable.length, disabled: state.busy})),
      host ? null : button("关闭", () => $("dialog").close(), "outline"));
  }

  await reload();
  if (focusId) listHost.querySelector("[data-schedule-id='" + CSS.escape(focusId) + "']")?.scrollIntoView({block: "nearest"});
}
