"use strict";

let agentCLISettings;
let agentCLIProbes = new Map();
let agentCLIProbing = new Set();
let agentCLISwitchGen = new Map();
let agentCLIModels = new Map();
let agentCLIModelsLoading = new Set();
let agentCLIModelsGen = new Map();
let agentCLIFilter = "active";
let agentCLIBusy = false;
let agentCLIMessage = "";

function syncAgentCLIProbes(settings) {
  agentCLIProbes = new Map(
    (settings?.agents || []).map(agent => [
      agent.id,
      agent.probe || {id: agent.id, enabled: Boolean(agent.enabled), state: agent.enabled ? "unknown" : "off", reason: agent.enabled ? "尚未检测" : "未手动开启"},
    ])
  );
  agentCLIModels = new Map(
    (settings?.agents || []).filter(agent => agent.enabled && agent.models).map(agent => [agent.id, agent.models])
  );
}

async function loadAgentCLI() {
  if (!agentCLISettings) {
    agentCLISettings = await api("/settings/agent-cli");
    syncAgentCLIProbes(agentCLISettings);
  }
  if (view === "agent-config") renderAgentCLI();
}

function agentCLIInput(label, value, change, attrs = {}) {
  const input = el("input", {value, ...attrs});
  input.addEventListener("input", () => {
    change(input.value);
    if (attrs.title !== undefined) input.title = input.value || attrs.placeholder || "";
  });
  return label ? el("label", {}, label, input) : input;
}

function agentCLIStateInfo(agent) {
  if (!agent.enabled) return {state: "off", reason: "未手动开启"};
  if (agentCLIProbing.has(agent.id)) return {state: "probing", reason: "检测中…"};
  const result = agentCLIProbes.get(agent.id) || agent.probe;
  return {
    state: result?.state && result.state !== "off" ? result.state : "unknown",
    reason: result?.reason || "尚未检测",
  };
}

async function enableAgentCLISwitch(agent) {
  const gen = (agentCLISwitchGen.get(agent.id) || 0) + 1;
  agentCLISwitchGen.set(agent.id, gen);
  agent.enabled = true;
  agentCLIProbing.add(agent.id);
  renderAgentCLI();
  try {
    const result = await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/enable", "POST");
    if (agentCLISwitchGen.get(agent.id) !== gen || !agent.enabled) return;
    agentCLIProbing.delete(agent.id);
    agent.probe = result.agent;
    agentCLIProbes.set(agent.id, result.agent);
    if (result.agent?.state === "available" && agentCLISettings?.efforts?.[agent.id]) {
      fetchAgentCLIModels(agent.id);
    }
  } catch (error) {
    if (agentCLISwitchGen.get(agent.id) !== gen || !agent.enabled) return;
    agentCLIProbing.delete(agent.id);
    if (error.message.includes("先保存")) {
      agent.enabled = false;
      const off = {id: agent.id, enabled: false, state: "off", reason: error.message};
      agent.probe = off;
      agentCLIProbes.set(agent.id, off);
    } else {
      const failed = {id: agent.id, enabled: true, state: "error", reason: error.message || "检测失败"};
      agent.probe = failed;
      agentCLIProbes.set(agent.id, failed);
    }
  } finally {
    if (view === "agent-config") renderAgentCLI();
  }
}

async function disableAgentCLISwitch(agent) {
  const gen = (agentCLISwitchGen.get(agent.id) || 0) + 1;
  agentCLISwitchGen.set(agent.id, gen);
  agent.enabled = false;
  agentCLIProbing.delete(agent.id);
  agentCLIModels.delete(agent.id);
  agentCLIModelsLoading.delete(agent.id);
  agentCLIModelsGen.set(agent.id, (agentCLIModelsGen.get(agent.id) || 0) + 1);
  const off = {id: agent.id, enabled: false, state: "off", reason: "未手动开启"};
  agent.probe = off;
  agentCLIProbes.set(agent.id, off);
  renderAgentCLI();
  try {
    await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/disable", "POST");
  } catch {
    // Unsaved custom agents are already off locally.
  }
}

async function fetchAgentCLIModels(agentId, redraw = renderAgentCLI) {
  const agent = agentCLISettings?.agents?.find(item => item.id === agentId);
  if (!agent?.enabled) return;
  const gen = (agentCLIModelsGen.get(agentId) || 0) + 1;
  agentCLIModelsGen.set(agentId, gen);
  agentCLIModelsLoading.add(agentId);
  if (view === "agent-config") redraw();
  try {
    const res = await api("/settings/agent-cli/" + encodeURIComponent(agentId) + "/models", "POST");
    const current = agentCLISettings?.agents?.find(item => item.id === agentId);
    if (agentCLIModelsGen.get(agentId) !== gen || !current?.enabled || res.status === "cancelled") return;
    agentCLIModels.set(agentId, res);
    current.models = res;
  } catch (error) {
    const current = agentCLISettings?.agents?.find(item => item.id === agentId);
    if (agentCLIModelsGen.get(agentId) !== gen || !current?.enabled) return;
    agentCLIModels.set(agentId, {id: agentId, models: [], source: null, status: "error", reason: error.message || "模型查询失败"});
  } finally {
    agentCLIModelsLoading.delete(agentId);
    if (view === "agent-config") redraw();
  }
}

function agentCLIPhase(stage, label) {
  const config = agentCLISettings;
  const options = config[stage + "_alternatives"] ??= [];
  const choices = [config[stage], ...options].filter(choice => choice.agent);
  const available = config.agents.filter(agent => !choices.some(choice => choice.agent === agent.id));
  const add = el("select", {"aria-label": label + "新增 Agent"},
    el("option", {value: ""}, config[stage].agent ? "新增备选…" : "选择默认 Agent…"),
    ...available.map(agent => el("option", {value: agent.id}, agent.name)));
  add.disabled = !available.length;
  add.addEventListener("change", () => {
    if (!add.value) return;
    const choice = {agent: add.value, model: "", effort: ""};
    if (config[stage].agent) options.push(choice);
    else config[stage] = choice;
    renderAgentCLI();
  });
  const visible = choices.filter(choice => config.agents.find(agent => agent.id === choice.agent)?.active !== false ||
    agentCLIFilter !== "active");
  return el("fieldset", {class: "agent-cli-stage"}, el("legend", {}, label),
    el("div", {class: "agent-cli-stage-buttons"}, ...visible.map(choice => agentCLIStageButton(stage, label, choice))),
    choices.length !== visible.length
      ? button("显示不活动 Agent", () => { agentCLIFilter = "all"; renderAgentCLI(); })
      : null,
    add);
}

function agentCLIStageButton(stage, label, choice) {
  const config = agentCLISettings;
  const options = config[stage + "_alternatives"];
  const index = options.indexOf(choice);
  const agent = config.agents.find(item => item.id === choice.agent);
  const name = agent?.name || "已删除 · " + choice.agent;
  const caption = name + (index < 0 ? " · 默认" : "");
  const id = "agent-cli-" + stage + "-" + choice.agent;
  const popup = el("div", {id, popover: "auto", role: "dialog", "aria-label": label + " " + name,
    class: "agent-cli-stage-popup"});
  const trigger = el("button", {class: "outline agent-cli-stage-trigger", type: "button", popovertarget: id,
    "aria-haspopup": "dialog", "aria-expanded": "false"}, caption);
  const focusTrigger = () => (document.getElementById(id)?.previousElementSibling ||
    document.querySelector('[aria-label="' + label + '新增 Agent"]'))?.focus({preventScroll: true});
  const close = () => { popup.hidePopover(); trigger.focus({preventScroll: true}); };
  popup.addEventListener("beforetoggle", event => {
    const opening = event.newState === "open";
    trigger.setAttribute("aria-expanded", String(opening));
    if (!opening) return;
    const draft = {...choice};
    const editor = {customModel: false};
    const makeDefault = el("input", {type: "checkbox"});
    const position = el("select", {"aria-label": "备选顺序"},
      ...options.map((_, order) => el("option", {value: order}, String(order + 1))));
    position.value = String(index);
    const renderFields = () => {
      fields.replaceChildren(agentCLIStageFields(label, draft, editor, renderFields));
      if (popup.matches(":popover-open")) place();
      return fields;
    };
    const fields = el("div");
    renderFields();
    const apply = () => {
      if (index < 0) {
        config[stage] = draft;
      } else if (makeDefault.checked) {
        const previous = config[stage];
        config[stage] = draft;
        options.splice(index, 1, ...(previous.agent ? [previous] : []));
      } else {
        options.splice(index, 1);
        options.splice(Number(position.value), 0, draft);
      }
      popup.hidePopover();
      renderAgentCLI();
      focusTrigger();
    };
    const remove = () => {
      if (index < 0) config[stage] = {agent: "", model: "", effort: ""};
      else options.splice(index, 1);
      popup.hidePopover();
      renderAgentCLI();
      focusTrigger();
    };
    popup.replaceChildren(el("strong", {}, caption), fields,
      index < 0 ? null : el("label", {class: "agent-cli-stage-check"}, makeDefault, "设为默认"),
      index < 0 || options.length < 2 ? null : el("label", {}, "备选顺序", position),
      el("div", {class: "agent-cli-stage-actions"},
        button("移除", remove), button("取消", close), button("应用", apply, "primary")));
  });
  const place = () => {
    const anchor = trigger.getBoundingClientRect();
    const {width, height} = popup.getBoundingClientRect();
    const below = anchor.bottom + 6;
    const above = anchor.top - height - 6;
    popup.style.left = Math.max(8, Math.min(anchor.left, innerWidth - width - 8)) + "px";
    popup.style.top = Math.max(8, Math.min(below + height <= innerHeight - 8 ? below : above,
      innerHeight - height - 8)) + "px";
  };
  popup.addEventListener("toggle", event => {
    if (event.newState === "open") {
      place();
      popup.querySelector("select:not(:disabled), button")?.focus({preventScroll: true});
    }
  });
  popup.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  return el("div", {class: "agent-cli-stage-option"}, trigger, popup);
}

function agentCLIStageFields(label, choice, editor, redraw) {
  const config = agentCLISettings;
  const selected = config.agents.find(agent => agent.id === choice.agent);
  const capability = selected?.enabled ? agentCLIProbes.get(choice.agent) : null;
  const builtIn = selected && config.efforts[selected.id];
  const modelInfo = selected?.enabled ? agentCLIModels.get(selected.id) : null;
  const modelLoading = Boolean(selected?.enabled && agentCLIModelsLoading.has(selected.id));
  const detectedModels = modelInfo?.models || [];
  const inDetected = detectedModels.some(item => item.id === choice.model);
  const customMode = editor.customModel;

  const modelSelect = el("select", {"aria-label": label + " 模型"},
    el("option", {value: ""}, "CLI 默认"),
    ...detectedModels.map(item => el("option", {value: item.id}, item.label + (item.default ? "（当前默认）" : ""))),
    choice.model && !inDetected ? el("option", {value: choice.model}, choice.model + "（当前已填）") : null,
    builtIn ? el("option", {value: "__custom__"}, "自定义输入…") : null);
  modelSelect.disabled = !builtIn;
  modelSelect.value = customMode ? "__custom__" : (choice.model || "");
  modelSelect.addEventListener("change", () => {
    if (modelSelect.value === "__custom__") {
      editor.customModel = true;
      redraw().querySelector(".agent-cli-model-custom")?.focus();
      return;
    }
    editor.customModel = false;
    choice.model = modelSelect.value;
    redraw().querySelector(".agent-cli-model-field select")?.focus();
  });

  const modelCustomInput = customMode && builtIn
    ? agentCLIInput(null, choice.model, value => { choice.model = value; },
      {placeholder: "输入模型 ID", "aria-label": label + " 自定义模型 ID", class: "agent-cli-model-custom"})
    : null;
  const refreshModelsBtn = selected?.enabled && builtIn
    ? button(modelLoading ? "查询中…" : "刷新模型", () => fetchAgentCLIModels(selected.id, redraw), "agent-cli-model-refresh")
    : null;
  if (refreshModelsBtn) refreshModelsBtn.disabled = modelLoading;

  const selectedModelMeta = detectedModels.find(item => item.id === choice.model);
  const effortOptions = (selectedModelMeta?.efforts?.length ? selectedModelMeta.efforts : builtIn) || [];
  const effort = el("select", {}, el("option", {value: ""}, "CLI 默认"),
    ...effortOptions.map(value => el("option", {value}, value)));
  effort.value = choice.effort;
  effort.disabled = !builtIn;
  effort.addEventListener("change", () => { choice.effort = effort.value; });

  const notices = [];
  if (choice.agent && !selected) notices.push("此 Agent 已删除，请移除此配置。");
  else if (selected && !builtIn) notices.push("当前 Agent 不支持模型与思考深度参数。");
  else if (selected && !selected.enabled) notices.push("此 Agent 未手动开启，无法查询可用模型且派发前需打开开关。");
  if (selected?.enabled && (capability ? !capability.found : config.missing.includes(choice.agent))) {
    notices.push("找不到此 Agent 的程序。");
  }
  if (capability?.found && !capability.noninteractive) notices.push("当前入口未确认支持派发。");
  if (modelInfo?.source && detectedModels.length) {
    notices.push(`模型来源：${modelInfo.source}（${detectedModels.length} 个）。`);
  } else if (modelInfo?.reason) {
    notices.push(modelInfo.reason + "。");
  }
  if (capability && ((choice.model && !capability.model) || (choice.effort && !capability.efforts.includes(choice.effort)))) {
    notices.push("当前 CLI 未确认支持已填模型或思考深度参数。");
  }
  if (choice.model) notices.push("模型名称及其可用深度由 CLI 和账号决定。");
  return el("div", {},
    el("div", {class: "agent-cli-stage-grid"},
      el("div", {class: "agent-cli-model-field"},
        el("div", {class: "agent-cli-model-head"},
          el("span", {}, "模型"),
          refreshModelsBtn),
        modelSelect,
        modelCustomInput),
      el("label", {}, "思考深度", effort)),
    notices.length ? el("small", {class: "agent-cli-stage-note"}, notices.join(" ")) : null);
}

function renderAgentCLI() {
  const host = $("agent-config-view");
  if (!agentCLISettings) {
    host.replaceChildren(emptyLine("正在读取 Agent CLI 配置…"));
    return;
  }
  const config = agentCLISettings;
  const form = el("form", {class: "agent-cli-settings"});
  const settings = el("fieldset", {class: "agent-cli-fields"});
  settings.disabled = agentCLIBusy;
  const message = agentCLIMessage ? el("p", {role: "status", class: "agent-cli-status-msg"}, agentCLIMessage) : null;

  const activeCount = config.agents.filter(a => a.active !== false).length;
  const inactiveCount = config.agents.length - activeCount;
  const filterTabs = el("div", {class: "agent-cli-filters", role: "group", "aria-label": "Agent 活动筛选"},
    ...[
      ["active", `活动 (${activeCount})`],
      ["inactive", `不活动 (${inactiveCount})`],
      ["all", `显示全部 (${config.agents.length})`],
    ].map(([key, text]) => {
      const btn = button(text, () => {
        agentCLIFilter = key;
        renderAgentCLI();
      }, agentCLIFilter === key ? "active" : "");
      btn.setAttribute("aria-pressed", String(agentCLIFilter === key));
      return btn;
    }));

  const actions = el("div", {class: "agent-cli-actions"},
    filterTabs,
    button("添加 Agent", () => {
      config.agents.push({id: "custom-" + crypto.randomUUID(), name: "自定义 Agent", executable: "", active: true, enabled: false});
      if (agentCLIFilter === "inactive") agentCLIFilter = "active";
      renderAgentCLI();
      host.querySelector(".agent-cli-row:last-child .agent-cli-name input")?.select();
    }),
    button("检测已保存配置", () => updateAgentCLI(false)),
    button("运行记录", () => action(null, openCLIRuns)),
    el("button", {type: "submit", class: "primary"}, "保存"));

  const visibleAgents = config.agents.filter(agent => {
    const isActive = agent.active !== false;
    if (agentCLIFilter === "active") return isActive;
    if (agentCLIFilter === "inactive") return !isActive;
    return true;
  });

  const header = el("div", {class: "agent-cli-head", "aria-hidden": "true"},
    el("span", {}, "状态"),
    el("span", {}, "Agent"),
    el("span", {}, "命令名或绝对路径"),
    el("span", {}, "操作"));

  const rows = visibleAgents.map(agent => {
    const custom = agent.id.startsWith("custom-");
    const isActive = agent.active !== false;
    const {state, reason} = agentCLIStateInfo(agent);
    const placeholder = config.commands[agent.id] || "输入程序路径";

    const light = el("span", {
      class: "agent-cli-light",
      tabindex: "0",
      role: "status",
      "data-state": state,
      "data-reason": reason,
      title: reason,
      "aria-label": `${agent.name} 状态：${reason}`,
    });

    const toggle = el("button", {
      type: "button",
      role: "switch",
      class: "agent-cli-switch",
      "aria-checked": String(Boolean(agent.enabled)),
      "aria-label": (agent.enabled ? "关闭 " : "开启 ") + agent.name,
      title: agent.enabled ? "点击关闭" : "点击开启并检测",
    });
    toggle.addEventListener("click", () => {
      if (agent.enabled) disableAgentCLISwitch(agent);
      else enableAgentCLISwitch(agent);
    });

    const activeSelect = el("select", {
      class: "agent-cli-active-select " + (isActive ? "is-active" : "is-inactive"),
      "aria-label": agent.name + " 活动状态",
      title: "切换活动或不活动状态",
    },
      el("option", {value: "active"}, "活动"),
      el("option", {value: "inactive"}, "不活动"));
    activeSelect.value = isActive ? "active" : "inactive";
    activeSelect.addEventListener("change", () => {
      agent.active = activeSelect.value === "active";
      renderAgentCLI();
    });

    const rowActions = el("div", {class: "agent-cli-row-actions"},
      toggle,
      activeSelect,
      agent.enabled && !agentCLIProbing.has(agent.id) && state !== "available"
        ? button("重试", () => enableAgentCLISwitch(agent))
        : null,
      custom ? button("删除", () => {
        if (["planning", "execution"].some(phase =>
          config[phase].agent === agent.id ||
          (config[phase + "_alternatives"] || []).some(option => option.agent === agent.id))) {
          agentCLIMessage = "请先从规划和执行阶段移除对此 Agent 的引用。";
          renderAgentCLI();
          return;
        }
        config.agents = config.agents.filter(item => item.id !== agent.id);
        renderAgentCLI();
      }) : null);

    return el("div", {class: "agent-cli-row" + (isActive ? "" : " is-inactive"), "data-agent-id": agent.id},
      el("div", {class: "agent-cli-light-cell"}, light),
      el("div", {class: "agent-cli-name"},
        custom ? agentCLIInput(null, agent.name, value => { agent.name = value; },
          {required: "", maxlength: 80, "aria-label": "Agent 名称"})
          : el("strong", {}, agent.name)),
      el("div", {class: "agent-cli-path"},
        agentCLIInput(null, agent.executable, value => { agent.executable = value; },
          {placeholder, maxlength: 500, title: agent.executable || placeholder, "aria-label": agent.name + " 命令名或绝对路径"})),
      rowActions);
  });

  const listChildren = [header, ...rows];
  if (!rows.length) {
    listChildren.push(el("div", {class: "agent-cli-empty"},
      el("span", {}, agentCLIFilter === "active" ? "当前没有活动 Agent，已全部隐藏。" : "当前没有不活动 Agent。"),
      agentCLIFilter === "active"
        ? button("显示全部", () => { agentCLIFilter = "all"; renderAgentCLI(); })
        : null));
  }

  settings.append(
    panel("本机 Agent CLI", actions, el("div", {class: "agent-cli-list"}, ...listChildren)),
    panel("阶段 Agent", null, el("div", {class: "agent-cli-stages"},
      agentCLIPhase("planning", "规划"), agentCLIPhase("execution", "执行"))));
  form.append(settings);
  if (message) form.append(message);
  form.addEventListener("submit", event => {
    event.preventDefault();
    updateAgentCLI(true);
  });
  host.replaceChildren(form);
}

async function updateAgentCLI(save) {
  if (agentCLIBusy) return;
  agentCLIBusy = true;
  agentCLIMessage = save ? "正在保存…" : "正在检测已开启配置…";
  renderAgentCLI();
  try {
    if (save) {
      const {agents, planning, execution} = agentCLISettings;
      agentCLISettings = await api("/settings/agent-cli", "PUT", {
        agents: agents.map(({id, name, executable, active}) => ({id, name, executable, active: active !== false})),
        planning,
        execution,
        planning_alternatives: agentCLISettings.planning_alternatives || [],
        execution_alternatives: agentCLISettings.execution_alternatives || [],
      });
      syncAgentCLIProbes(agentCLISettings);
      agentCLIMessage = "已保存";
    } else {
      const result = await api("/settings/agent-cli/probe", "POST");
      const byId = new Map(result.agents.map(agent => [agent.id, agent]));
      for (const agent of agentCLISettings.agents) {
        const latest = byId.get(agent.id);
        if (!latest) continue;
        if (agent.enabled) {
          agent.probe = latest;
          agentCLIProbes.set(agent.id, latest);
        }
      }
      agentCLIMessage = "检测完成";
    }
  } catch (error) {
    agentCLIMessage = error.message;
  } finally {
    agentCLIBusy = false;
    if (view === "agent-config") renderAgentCLI();
  }
}
