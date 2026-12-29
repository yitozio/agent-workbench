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
let savedResumeAgents = new Set();
let agentCLIBaseline = "";
let configBadgeDraft = null;
let configInteractionDraft = null;
let configExpiryTitleDraft = null;
let configSaving = false;
let configErrorText = "";
let configSavedText = "";
let agentCLIExpanded = new Set();
let agentCLISharedTouched = new Set();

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

function syncAgentCLISwitchState(agentId, enabled, probe = null) {
  const nextProbe = probe || {
    id: agentId,
    enabled: Boolean(enabled),
    state: enabled ? "unknown" : "off",
    reason: enabled ? "尚未检测" : "未手动开启",
  };
  agentCLIProbes.set(agentId, nextProbe);
  if (!enabled) {
    agentCLIProbing.delete(agentId);
    agentCLIModels.delete(agentId);
    agentCLIModelsLoading.delete(agentId);
  }
  const agent = agentCLISettings?.agents?.find(item => item.id === agentId);
  if (agent) {
    agent.enabled = Boolean(enabled);
    agent.probe = nextProbe;
    if (!enabled) delete agent.models;
  }
  if (view === "agent-config") renderAgentCLI();
}

async function loadAgentCLI() {
  const fresh = await api("/settings/agent-cli");
  if (!agentCLISettings) {
    agentCLISettings = fresh;
    savedResumeAgents = new Set(fresh.agents.filter(agent => agent.quota_auto_resume).map(agent => agent.id));
    agentCLISharedTouched.clear();
    syncAgentCLIProbes(agentCLISettings);
    agentCLIBaseline = JSON.stringify(agentCLISavePayload());
  } else {
    const byId = new Map((fresh?.agents || []).map(item => [item.id, item]));
    for (const agent of agentCLISettings.agents || []) {
      const server = byId.get(agent.id);
      if (!server) continue;
      agent.enabled = Boolean(server.enabled);
      // Keep the editable quota refresh draft while refreshing runtime state.
      if (typeof server.supports_quota === "boolean") agent.supports_quota = server.supports_quota;
      agent.probe = server.probe || {
        id: agent.id,
        enabled: Boolean(server.enabled),
        state: server.enabled ? "unknown" : "off",
        reason: server.enabled ? "尚未检测" : "未手动开启",
      };
      agentCLIProbes.set(agent.id, agent.probe);
      if (server.enabled && server.models) {
        agent.models = server.models;
        agentCLIModels.set(agent.id, server.models);
      } else if (!server.enabled) {
        delete agent.models;
        agentCLIModels.delete(agent.id);
      }
    }
    agentCLISettings.commands = fresh?.commands || agentCLISettings.commands;
    agentCLISettings.efforts = fresh?.efforts || agentCLISettings.efforts;
    agentCLISettings.quota_sources = fresh?.quota_sources || agentCLISettings.quota_sources || {};
  }
  if (view === "agent-config" && !$("config-cli-panel").querySelector("form")) renderAgentCLI();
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
    if ((agent.id === "claude" || result.agent?.state === "available") && agentCLISettings?.efforts?.[agent.id]) {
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
    if (typeof loadAgentStats === "function") loadAgentStats(false);
  }
}

async function disableAgentCLISwitch(agent) {
  if (!await confirmCloseAgent(agent)) return;
  try {
    const response = await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/disable", "POST");
    reportAgentClosed(agent, response);
  } catch (error) {
    toast("关闭失败：" + error.message, "error");
    return;
  }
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
  if (typeof loadAgentStats === "function") loadAgentStats(false);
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

function setAgentCLIStageChoices(stage, choices) {
  agentCLISettings[stage] = choices[0] || {agent: "", model: "", effort: ""};
  agentCLISettings[stage + "_alternatives"] = choices.slice(1);
}

function agentCLIPhase(stage, label) {
  const config = agentCLISettings;
  const options = config[stage + "_alternatives"] ??= [];
  const choices = [config[stage], ...options].filter(choice => choice.agent);
  const available = config.agents.filter(agent => !choices.some(choice => choice.agent === agent.id));
  const add = el("select", {"aria-label": label + "新增 Agent"},
    el("option", {value: ""}, config[stage].agent ? "新增备选…" : "选择 Agent…"),
    ...available.map(agent => el("option", {value: agent.id}, agent.name)));
  add.hidden = !available.length;
  add.addEventListener("change", () => {
    if (!add.value) return;
    setAgentCLIStageChoices(stage, [...choices, {agent: add.value, model: "", effort: ""}]);
    renderAgentCLI();
  });
  const visible = choices.filter(choice => config.agents.find(agent => agent.id === choice.agent)?.active !== false ||
    agentCLIFilter !== "active");
  return el("fieldset", {class: "agent-cli-stage"}, el("legend", {}, label),
    el("div", {class: "agent-cli-stage-buttons"}, ...choices.map(choice => agentCLIStageButton(stage, label, choices, choice))),
    add);
}

function formatAgentStageOption(option = {}, position = -1, detectedModels = []) {
  const role = position === 0 ? "默认" : position > 0 ? "备选 " + position : "其他";
  const modelMeta = detectedModels.find(item => item.id === option.model);
  let modelLabel = option.model ? (modelMeta?.label || option.model) : "CLI 自动";
  const effort = option.effort || "";
  if (effort && option.model && !new RegExp(`\\b${effort}\\b`, "i").test(modelLabel)) {
    modelLabel += ` (${effort})`;
  }
  return {role, modelLabel};
}

function agentCLIStageButton(stage, label, choices, choice) {
  const config = agentCLISettings;
  const index = choices.indexOf(choice);
  const agent = config.agents.find(item => item.id === choice.agent);
  const name = agent?.name || "已删除 · " + choice.agent;
  const modelInfo = agent?.enabled ? agentCLIModels.get(agent.id) : null;
  const {modelLabel} = formatAgentStageOption(choice, index, modelInfo?.models || []);
  const id = "agent-cli-" + stage + "-" + choice.agent;
  const popup = el("div", {id, popover: "auto", role: "dialog", "aria-label": label + " " + name,
    class: "agent-cli-stage-popup"});
  const trigger = el("button", {class: "outline agent-cli-stage-trigger", type: "button", popovertarget: id,
    "aria-haspopup": "dialog", "aria-expanded": "false"},
    el("span", {class: "agent-cli-drag-handle", "aria-hidden": "true", title: "拖动调整顺序，首位为默认"}, "⋮⋮"),
    el("span", {class: "agent-cli-stage-name", title: name}, name),
    index === 0 ? el("span", {class: "agent-cli-default-badge"}, "默认") : null,
    el("span", {class: "agent-cli-stage-model", title: "模型：" + modelLabel}, "模型 " + modelLabel));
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
    const applyDraft = () => {
      const ordered = choices.map(item => item === choice ? draft : item);
      setAgentCLIStageChoices(stage, ordered);
      popup.hidePopover();
      renderAgentCLI();
      focusTrigger();
    };
    const remove = () => {
      setAgentCLIStageChoices(stage, choices.filter(item => item !== choice));
      popup.hidePopover();
      renderAgentCLI();
      focusTrigger();
    };
    popup.replaceChildren(el("strong", {}, name),
      el("div", {class: "agent-cli-stage-actions"},
        button("移除", remove), button("取消", close), button("应用", applyDraft, "primary")), fields);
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
  trigger.draggable = true;
  trigger.addEventListener("dragstart", event => {
    event.dataTransfer.setData("application/x-workbench-" + stage, choice.agent);
    trigger.classList.add("is-dragging");
  });
  trigger.addEventListener("dragend", () => {
    trigger.classList.remove("is-dragging");
    document.querySelectorAll(".agent-cli-stage-trigger.is-drag-over").forEach(n => n.classList.remove("is-drag-over"));
  });
  trigger.addEventListener("dragover", event => {
    if (event.dataTransfer.types.includes("application/x-workbench-" + stage)) {
      event.preventDefault();
      trigger.classList.add("is-drag-over");
    }
  });
  trigger.addEventListener("dragleave", () => trigger.classList.remove("is-drag-over"));
  trigger.addEventListener("drop", event => {
    trigger.classList.remove("is-drag-over");
    const source = choices.find(item => item.agent === event.dataTransfer.getData("application/x-workbench-" + stage));
    if (!source || source === choice) return;
    event.preventDefault();
    const ordered = choices.filter(item => item !== source);
    ordered.splice(index, 0, source);
    setAgentCLIStageChoices(stage, ordered);
    renderAgentCLI();
    focusTrigger();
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

  // Merge model + supported reasoning efforts into a single dropdown
  const combinedOptions = [];
  for (const item of detectedModels) {
    if (item.efforts?.length) {
      for (const eff of item.efforts) {
        combinedOptions.push({
          value: item.id + "::" + eff,
          model: item.id,
          effort: eff,
          label: `${item.label} (${eff})${item.default ? "（自动选用）" : ""}`,
        });
      }
    } else {
      combinedOptions.push({
        value: item.id,
        model: item.id,
        effort: "",
        label: item.label + (item.default ? "（自动选用）" : ""),
      });
    }
  }
  const currentValue = choice.model
    ? (choice.effort && combinedOptions.some(o => o.value === choice.model + "::" + choice.effort)
      ? choice.model + "::" + choice.effort
      : choice.model)
    : "";
  const inDetected = combinedOptions.some(o => o.value === currentValue);

  const modelSelect = el("select", {"aria-label": label + " 模型"},
    el("option", {value: ""}, "CLI 自动"),
    ...combinedOptions.map(opt => el("option", {value: opt.value}, opt.label)),
    choice.model && !inDetected ? el("option", {value: currentValue}, choice.model + (choice.effort ? ` (${choice.effort})` : "") + "（当前已填）") : null,
    builtIn ? el("option", {value: "__custom__"}, "自定义输入…") : null);
  modelSelect.disabled = !builtIn;
  modelSelect.value = customMode ? "__custom__" : currentValue;
  modelSelect.addEventListener("change", () => {
    if (modelSelect.value === "__custom__") {
      editor.customModel = true;
      redraw().querySelector(".agent-cli-model-custom")?.focus();
      return;
    }
    editor.customModel = false;
    const picked = combinedOptions.find(o => o.value === modelSelect.value);
    if (picked) {
      choice.model = picked.model;
      choice.effort = picked.effort;
    } else {
      choice.model = modelSelect.value;
      choice.effort = "";
    }
    redraw().querySelector(".agent-cli-model-field select")?.focus();
  });

  const modelCustomInput = customMode && builtIn
    ? agentCLIInput(null, choice.model, value => { choice.model = value; choice.effort = ""; },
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
  else if (selected && !builtIn) notices.push("当前 Agent 不支持模型参数。");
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
  if (modelInfo?.reason) {
    notices.push(modelInfo.reason + "。");
  }
  if (choice.model) notices.push("模型名称及其可用深度由 CLI 和账号决定。");
  return el("div", {},
    el("div", {class: "agent-cli-stage-grid"},
      el("div", {class: "agent-cli-model-field"},
        el("div", {class: "agent-cli-model-head"},
          el("span", {}, "模型"),
          refreshModelsBtn),
        modelSelect,
        modelCustomInput)),
    notices.length ? el("small", {class: "agent-cli-stage-note"}, notices.join(" ")) : null);
}

function agentCLIBadgePanel() {
  if (configBadgeDraft == null) configBadgeDraft = cliBadgeMode();
  const options = el("div", {class: "agent-cli-badge-options config-seg-group", role: "radiogroup", "aria-label": "项目看板 CLI 气泡"});
  for (const [value, label] of Object.entries(cliBadgeModes)) {
    const radio = el("input", {type: "radio", name: "cli-badge-mode", value, checked: configBadgeDraft === value});
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      configBadgeDraft = value;
      refreshConfigDirty();
    });
    options.append(el("label", {class: "config-seg-option"}, radio, el("span", {}, label)));
  }
  const section = panel("项目看板 CLI 气泡 · 保存后生效", null, options);
  section.classList.add("agent-cli-badge-panel");
  return section;
}

function renderInteractionConfig(host) {
  if (configInteractionDraft == null) configInteractionDraft = taskPathClickMode();
  const control = el("div", {id: "task-path-click-mode", class: "segmented config-choice", role: "group",
    "aria-label": "文件链接点击行为"});
  for (const [value, label] of [["open", "单击打开文件"], ["copy", "单击复制路径"]]) {
    control.append(button(label, () => {
      configInteractionDraft = value;
      for (const item of control.children) item.setAttribute("aria-pressed", String(item.dataset.value === value));
      refreshConfigDirty();
    }, "", {"data-value": value, "aria-pressed": String(configInteractionDraft === value)}));
  }
  if (configExpiryTitleDraft == null) configExpiryTitleDraft = expiryTitlePreference();
  const expiryField = (key, label) => el("label", {class: "settings-inline-field"},
    el("span", {}, label),
    el("input", {type: "text", value: configExpiryTitleDraft[key], "aria-label": label,
      oninput: event => {
        configExpiryTitleDraft[key] = event.target.value;
        refreshConfigDirty();
      }}));
  host.replaceChildren(el("div", {class: "agent-cli-settings config-interaction-wrap"},
    el("section", {class: "settings-group config-interaction-card"},
      el("h2", {}, "任务详情"),
      el("div", {class: "settings-inline-field"},
        el("div", {}, el("strong", {}, "文件链接点击行为"),
          el("small", {class: "settings-note"}, "另一种操作使用 Ctrl+单击；保存后生效。")),
        control)),
    el("section", {class: "settings-group config-interaction-card"},
      el("h2", {}, "今天页到期提醒"),
      expiryField("prefix", "标题前缀"),
      expiryField("suffix", "标题后缀"),
      el("small", {class: "settings-note"}, "留空表示不添加标识，保存后生效。"))));
  refreshConfigDirty();
}

function selectConfigTab(tab) {
  const cli = $("config-cli-panel");
  const colors = $("config-colors-panel");
  const interaction = $("config-interaction-panel");
  interaction.hidden = tab !== "interaction";
  cli.hidden = tab !== "cli";
  colors.hidden = tab !== "colors";
  $("config-outlook-panel").hidden = tab !== "outlook";
  for (const button of $("config-subtabs").querySelectorAll("[data-config-tab]")) {
    const active = button.dataset.configTab === tab;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (tab === "outlook") {
    renderOutlookSettings();
  } else if (tab === "colors") {
    if (!configStatusColors) colors.replaceChildren(el("div", {class: "config-loading"}, "正在读取配色…"));
    openTaskStatusColors(colors, {unified: true});
  } else if (tab === "cli") {
    renderAgentCLI();
  } else if (tab === "interaction") {
    renderInteractionConfig(interaction);
  }
  refreshConfigDirty();
}

const configHeader = document.querySelector(".masthead");
const syncConfigMasthead = () =>
  document.documentElement.style.setProperty("--masthead-height", configHeader.getBoundingClientRect().height + "px");
new ResizeObserver(syncConfigMasthead).observe(configHeader);
syncConfigMasthead();

document.getElementById("config-subtabs").addEventListener("click", event => {
  const button = event.target.closest("[data-config-tab]");
  if (button && !button.classList.contains("active")) selectConfigTab(button.dataset.configTab);
});
document.getElementById("config-save").addEventListener("click", () => saveConfig());
document.getElementById("config-discard").addEventListener("click", () => discardConfigChanges());
const configView = document.getElementById("agent-config-view");
configView.addEventListener("input", () => refreshConfigDirty());
configView.addEventListener("change", () => refreshConfigDirty());

function agentCLILocalDeadline(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function agentCLIQuotaSources() {
  return agentCLISettings?.quota_sources || {};
}

function agentCLIHasQuotaSource(agent) {
  return Object.hasOwn(agentCLIQuotaSources(), agent.id);
}

function agentCLISharedPolicyAgents() {
  return (agentCLISettings?.agents || []).filter(agentCLIHasQuotaSource);
}

function agentCLISharedMixed(key) {
  return new Set(agentCLISharedPolicyAgents().map(agent => agent[key])).size > 1;
}

function agentCLIApplyShared(key, value) {
  for (const agent of agentCLISharedPolicyAgents()) agent[key] = value;
}

function agentCLISharedPolicyPanel(config) {
  const policyAgents = agentCLISharedPolicyAgents();
  const first = policyAgents[0] || {};
  const touched = agentCLISharedTouched;
  const unavailable = config.agents.filter(agent => !agentCLIHasQuotaSource(agent));
  const scopeNames = policyAgents.map(agent => agent.name).join("、");
  const scopeNote = el("small", {class: "agent-cli-quota-note agent-cli-policy-scope"},
    "适用范围：" + (scopeNames || "暂无支持额度查询的 Agent") + "（支持额度来源）。" +
    (unavailable.length ? unavailable.map(agent => agent.name).join("、") + " 无额度来源，不参与自动刷新、续跑与定时倒推。" : ""));

  const quotaMode = config.quota_refresh_mode || "after_run";
  const quotaInterval = Number.isInteger(config.quota_refresh_interval_minutes) ? config.quota_refresh_interval_minutes : 10;
  const quotaModeSelect = el("select", {class: "agent-cli-quota-mode", "aria-label": "额度刷新频率"},
    el("option", {value: "after_run"}, "每次执行完操作后（规划、执行）"),
    el("option", {value: "interval"}, "每 X 分钟"),
    el("option", {value: "manual"}, "手动"));
  quotaModeSelect.value = quotaMode;
  quotaModeSelect.addEventListener("change", () => {
    config.quota_refresh_mode = quotaModeSelect.value;
    renderAgentCLI();
    requestAnimationFrame(() => $("config-cli-panel")?.querySelector('select[aria-label="额度刷新频率"]')?.focus());
  });
  const quotaNoteText = (mode, minutes) => ({
    after_run: "工作台发起的规划或执行结束后自动刷新对应 Agent 的额度。",
    interval: "每隔 " + (minutes || "X") + " 分钟自动刷新参与刷新的可用 Agent 额度。",
    manual: "关闭自动查询（含启动、开启开关、运行结束与定时），仅手动刷新。",
  }[mode] || "工作台发起的规划或执行结束后自动刷新对应 Agent 的额度。");
  const quotaIntervalInput = el("input", {type: "number", class: "agent-cli-quota-interval", min: "1", max: "1440",
    step: "1", value: String(quotaInterval), "aria-label": "额度刷新间隔（分钟）"});
  const quotaNoteEl = el("small", {class: "agent-cli-quota-note"}, quotaNoteText(quotaMode, quotaInterval));
  quotaIntervalInput.addEventListener("input", () => {
    const raw = quotaIntervalInput.value.trim();
    config.quota_refresh_interval_minutes = raw === "" ? "" : Number(raw);
    quotaNoteEl.textContent = quotaNoteText(config.quota_refresh_mode || "after_run", raw);
  });
  const refreshControls = el("div", {class: "agent-cli-quota-row"}, quotaModeSelect,
    quotaMode === "interval"
      ? el("span", {class: "agent-cli-quota-interval-wrap"}, quotaIntervalInput, el("span", {class: "agent-cli-quota-unit"}, "分钟"))
      : null);

  const resumeMixed = agentCLISharedMixed("quota_auto_resume");
  const resumeAllOn = policyAgents.length > 0 && policyAgents.every(agent => agent.quota_auto_resume === true);
  const resumeState = el("span", {class: "agent-cli-shared-state"},
    resumeMixed ? "混合（未统一）" : resumeAllOn ? "已开启" : "未开启");
  const resumeSwitch = el("button", {type: "button", role: "switch",
    class: "agent-cli-switch agent-cli-resume-switch",
    "aria-checked": String(!resumeMixed && resumeAllOn),
    "data-mixed": String(resumeMixed),
    "data-shared": "auto_resume",
    "aria-label": "运行中额度耗尽自动续跑" + (resumeMixed ? "（适用 Agent 当前值不一致）" : ""),
    title: resumeMixed ? "适用 Agent 当前值不一致；点击统一开启" : resumeAllOn ? "点击统一关闭（保存后生效）" : "点击统一开启（保存后生效）",
    disabled: !policyAgents.length},
    el("span", {class: "agent-cli-switch-thumb"}));
  resumeSwitch.addEventListener("click", () => {
    if (!policyAgents.length) return;
    const mixed = agentCLISharedMixed("quota_auto_resume");
    const allOn = policyAgents.every(agent => agent.quota_auto_resume === true);
    agentCLIApplyShared("quota_auto_resume", mixed ? true : !allOn);
    touched.add("quota_auto_resume");
    renderAgentCLI();
    requestAnimationFrame(() => $("config-cli-panel")?.querySelector('[data-shared="auto_resume"]')?.focus());
  });

  const delayInitialMixed = agentCLISharedMixed("quota_resume_delay");
  const delay = el("input", {type: "number", class: "agent-cli-shared-delay", min: "1", max: "10080", step: "1",
    value: delayInitialMixed ? "" : String(first.quota_resume_delay ?? 5),
    placeholder: delayInitialMixed ? "混合（未统一）" : "", "aria-label": "额度重置后延迟（分钟）"});
  const intervalInitialMixed = agentCLISharedMixed("quota_retry_interval");
  const interval = el("input", {type: "number", min: "1", max: "10080", step: "1",
    value: intervalInitialMixed ? "" : String(first.quota_retry_interval ?? 10),
    placeholder: intervalInitialMixed ? "混合（未统一）" : "", "aria-label": "重试间隔（分钟）"});
  const modeInitialMixed = agentCLISharedMixed("quota_retry_mode");
  const mode = el("select", {"aria-label": "停止策略"},
    modeInitialMixed ? el("option", {value: "", selected: true, disabled: true}, "混合（未统一）") : null,
    el("option", {value: "count"}, "限次"),
    el("option", {value: "deadline"}, "截止时间"),
    el("option", {value: "unlimited"}, "不限"));
  mode.value = modeInitialMixed ? "" : (first.quota_retry_mode || "count");
  const countInitialMixed = agentCLISharedMixed("quota_retry_count");
  const count = el("input", {type: "number", min: "1", step: "1",
    value: countInitialMixed ? "" : String(first.quota_retry_count ?? 1),
    placeholder: countInitialMixed ? "混合（未统一）" : "", "aria-label": "尝试次数"});
  const deadlineInitialMixed = agentCLISharedMixed("quota_retry_deadline");
  const deadline = el("input", {type: "datetime-local", "aria-label": "截止时间",
    value: deadlineInitialMixed ? "" : agentCLILocalDeadline(first.quota_retry_deadline)});

  const sharedRetryMode = () => agentCLISharedMixed("quota_retry_mode")
    ? "" : (agentCLISharedPolicyAgents()[0]?.quota_retry_mode || "count");

  function updateSharedValidity() {
    const resumeMixedNow = agentCLISharedMixed("quota_auto_resume");
    const resumeOff = policyAgents.length > 0 && !resumeMixedNow && policyAgents.every(agent => agent.quota_auto_resume !== true);
    const disabledAll = !policyAgents.length || resumeOff;
    const modeValue = sharedRetryMode();
    const delayOptional = agentCLISharedMixed("quota_resume_delay") && !touched.has("quota_resume_delay") && delay.value === "";
    const intervalOptional = agentCLISharedMixed("quota_retry_interval") && !touched.has("quota_retry_interval") && interval.value === "";
    const countOptional = agentCLISharedMixed("quota_retry_count") && !touched.has("quota_retry_count") && count.value === "";
    const deadlineOptional = agentCLISharedMixed("quota_retry_deadline") && !touched.has("quota_retry_deadline") &&
      deadline.value === "" && !touched.has("quota_retry_mode");
    delay.disabled = disabledAll;
    interval.disabled = disabledAll;
    mode.disabled = disabledAll;
    count.disabled = disabledAll || !(modeValue === "count" || modeValue === "");
    deadline.disabled = disabledAll || !(modeValue === "deadline" || modeValue === "");
    delay.required = !delay.disabled && !delayOptional;
    interval.required = !interval.disabled && !intervalOptional;
    count.required = !count.disabled && !countOptional;
    deadline.required = !deadline.disabled && modeValue === "deadline" && !deadlineOptional;
    const numberValid = input => {
      const raw = input.value.trim();
      const value = Number(raw);
      return raw !== "" && Number.isInteger(value) && value >= 1 && value <= 10080;
    };
    delay.setCustomValidity(!delay.disabled && delay.required && !numberValid(delay) ? "请输入 1–10080 的整数分钟" : "");
    interval.setCustomValidity(!interval.disabled && interval.required && !numberValid(interval) ? "请输入 1–10080 的整数分钟" : "");
    const countRaw = count.value.trim();
    const countValue = Number(countRaw);
    count.setCustomValidity(!count.disabled && count.required && !(countRaw !== "" && Number.isInteger(countValue) && countValue >= 1)
      ? "请输入大于 0 的整数" : "");
    const deadlineOk = deadline.value !== "" && new Date(deadline.value) > new Date();
    deadline.setCustomValidity(!deadline.disabled && deadline.required && !deadlineOk ? "截止时间必须晚于当前时间" : "");
  }

  const summary = el("small", {class: "agent-cli-quota-note agent-cli-policy-summary", role: "status"});
  const mixedNote = el("small", {class: "agent-cli-quota-note agent-cli-policy-mixed", role: "note"});
  function updateSharedSummary() {
    const modeValue = sharedRetryMode();
    const mixedKeys = ["quota_auto_resume", "quota_resume_delay", "quota_retry_interval", "quota_retry_mode",
      ...(modeValue === "count" || modeValue === "" ? ["quota_retry_count"] : []),
      ...(modeValue === "deadline" || modeValue === "" ? ["quota_retry_deadline"] : []),
      "quota_cycle_mode"].filter(key => agentCLISharedMixed(key));
    mixedNote.hidden = !mixedKeys.length;
    mixedNote.textContent = mixedKeys.length
      ? "适用 Agent 当前值不一致：未修改的字段保存时保留各自差异，修改后将统一应用到 " +
        policyAgents.map(agent => agent.name).join("、") + "。"
      : "";
    const resumeMixedNow = agentCLISharedMixed("quota_auto_resume");
    const allOff = policyAgents.length > 0 && !resumeMixedNow && policyAgents.every(agent => agent.quota_auto_resume !== true);
    const delayRaw = delay.value.trim();
    const minutes = Number(delayRaw);
    const delayValid = delayRaw !== "" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 10080;
    if (!policyAgents.length) {
      summary.textContent = "暂无支持额度来源的 Agent。";
    } else if (allOff) {
      summary.textContent = "运行中额度耗尽后停止；保存后取消适用 Agent 待启动的自动续跑预约，手动预约保留。";
    } else if (resumeMixedNow) {
      summary.textContent = "部分适用 Agent 已开启自动续跑；未修改时保存保留差异，点击开关或修改字段后保存统一应用。";
    } else if (!delayValid) {
      summary.textContent = "请输入 1–10080 的整数分钟。";
    } else {
      const total = 840 + minutes;
      const clock = String(Math.floor(total % 1440 / 60)).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0");
      const days = Math.floor(total / 1440);
      summary.textContent = "示例：若 14:00 重置，延迟 " + minutes + " 分钟，预计 " +
        (days ? days + " 天后 " : "") + clock + " 续跑。实际时间以额度及预约为准。";
    }
  }
  function updateShared() {
    updateSharedValidity();
    updateSharedSummary();
    refreshConfigDirty();
  }
  delay.addEventListener("input", () => {
    touched.add("quota_resume_delay");
    const raw = delay.value.trim();
    const value = Number(raw);
    if (raw !== "" && Number.isInteger(value) && value >= 1 && value <= 10080) agentCLIApplyShared("quota_resume_delay", value);
    updateShared();
  });
  interval.addEventListener("input", () => {
    touched.add("quota_retry_interval");
    const raw = interval.value.trim();
    const value = Number(raw);
    if (raw !== "" && Number.isInteger(value) && value >= 1 && value <= 10080) agentCLIApplyShared("quota_retry_interval", value);
    updateShared();
  });
  mode.addEventListener("change", () => {
    if (!mode.value) return;
    touched.add("quota_retry_mode");
    agentCLIApplyShared("quota_retry_mode", mode.value);
    updateShared();
  });
  count.addEventListener("input", () => {
    touched.add("quota_retry_count");
    const raw = count.value.trim();
    const value = Number(raw);
    if (raw !== "" && Number.isInteger(value) && value >= 1) agentCLIApplyShared("quota_retry_count", value);
    updateShared();
  });
  deadline.addEventListener("input", () => {
    touched.add("quota_retry_deadline");
    if (deadline.value) {
      const parsed = new Date(deadline.value);
      if (!Number.isNaN(parsed.getTime())) agentCLIApplyShared("quota_retry_deadline", parsed.toISOString());
    }
    updateShared();
  });

  const cycleInitialMixed = agentCLISharedMixed("quota_cycle_mode");
  const cycleLabels = {unknown: "周期机制未知", fixed: "固定窗口（不可倒推）", first_use: "已确认首次调用启动（可倒推）"};
  const cycle = el("select", {"aria-label": "定时倒推周期机制"},
    cycleInitialMixed ? el("option", {value: "", selected: true, disabled: true}, "混合（未统一）") : null,
    ...Object.entries(cycleLabels).map(([value, label]) => el("option", {value}, label)));
  cycle.value = cycleInitialMixed ? "" : (first.quota_cycle_mode || "unknown");
  cycle.addEventListener("change", () => {
    if (!cycle.value) return;
    touched.add("quota_cycle_mode");
    agentCLIApplyShared("quota_cycle_mode", cycle.value);
    renderAgentCLI();
    requestAnimationFrame(() => $("config-cli-panel")?.querySelector('select[aria-label="定时倒推周期机制"]')?.focus());
  });

  const policyFields = el("div", {class: "agent-cli-policy-fields"},
    el("label", {class: "agent-cli-resume-delay"}, el("span", {}, "额度重置后延迟（分钟）"), delay),
    field("重试间隔（分钟）", interval),
    field("停止策略", mode),
    field("尝试次数", count),
    field("截止时间", deadline));
  const syncPolicyFieldsVisibility = () => {
    const resumeMixedNow = agentCLISharedMixed("quota_auto_resume");
    const allOff = policyAgents.length > 0 && !resumeMixedNow && policyAgents.every(agent => agent.quota_auto_resume !== true);
    policyFields.hidden = !policyAgents.length || allOff;
  };
  const body = el("div", {class: "agent-cli-policy"},
    el("div", {class: "agent-cli-policy-grid"},
      el("section", {class: "agent-cli-policy-block"},
        el("h3", {}, "额度刷新"),
        refreshControls,
        quotaNoteEl),
      el("section", {class: "agent-cli-policy-block"},
        el("h3", {}, "运行中额度耗尽"),
        el("label", {class: "agent-cli-resume-label"},
          resumeSwitch, el("span", {class: "agent-cli-resume-title"}, "额度耗尽后自动续跑"), resumeState),
        policyFields,
        summary,
        mixedNote),
      el("section", {class: "agent-cli-policy-block"},
        el("h3", {}, "定时倒推"),
        field("周期机制", cycle),
        el("small", {class: "agent-cli-quota-note"}, "仅确认首次调用启动周期时可倒推；查询额度不会启动周期。"))),
    scopeNote);
  syncPolicyFieldsVisibility();
  updateSharedValidity();
  updateSharedSummary();
  return body;
}

function agentCLIRowGroup(config, agent, quotaSources) {
  const custom = agent.id.startsWith("custom-");
  const isActive = agent.active !== false;
  const {state, reason} = agentCLIStateInfo(agent);
  const placeholder = config.commands[agent.id] || "输入程序路径";
  const lightTitle = state === "off" ? "未开启"
    : state === "probing" ? "检测中…"
      : state === "available" ? "已开启且可用"
        : reason;
  const stateLabels = {off: "未开启", probing: "检测中", available: "可用", error: "异常", unknown: "待检测"};
  const light = el("span", {class: "agent-cli-light", role: "img", "data-state": state,
    "data-reason": lightTitle, "aria-label": agent.name + " 状态：" + lightTitle, title: lightTitle});

  const nameNode = el("strong", {}, agent.name);
  const expanded = agentCLIExpanded.has(agent.id);
  const detailId = "agent-cli-detail-" + agent.id;

  const enableSwitch = el("button", {type: "button", role: "switch",
    class: "agent-cli-switch agent-cli-enable-switch",
    "aria-checked": String(Boolean(agent.enabled)),
    "aria-label": (agent.enabled ? "关闭 " : "开启 ") + agent.name + "（" + reason + "）",
    title: agent.enabled ? "关闭 " + agent.name + "：" + reason : "开启并检测 " + agent.name,
    disabled: state === "probing"},
    el("span", {class: "agent-cli-switch-thumb"}));
  enableSwitch.addEventListener("click", () => {
    if (agent.enabled) disableAgentCLISwitch(agent);
    else enableAgentCLISwitch(agent);
  });
  const enableCell = el("div", {class: "agent-cli-cell agent-cli-enable-cell"},
    el("span", {class: "agent-cli-cell-label"}, "启用"), enableSwitch);

  const supported = agentCLIHasQuotaSource(agent);
  const eligible = supported && isActive;
  let refreshCell;
  if (supported) {
    const refreshSwitch = el("button", {type: "button", role: "switch",
      class: "agent-cli-switch agent-cli-refresh-switch",
      "aria-checked": String(eligible && agent.quota_auto_refresh !== false),
      "aria-label": agent.name + " 参与自动刷新额度" + (eligible ? "" : "（当前不活动）"),
      title: eligible ? "参与自动刷新额度（保存后生效）" : "Agent 不活动，暂不参与自动刷新",
      disabled: !eligible},
      el("span", {class: "agent-cli-switch-thumb"}));
    if (eligible) refreshSwitch.addEventListener("click", () => {
      agent.quota_auto_refresh = !(agent.quota_auto_refresh !== false);
      refreshSwitch.setAttribute("aria-checked", String(agent.quota_auto_refresh !== false));
      refreshConfigDirty();
    });
    refreshCell = el("div", {class: "agent-cli-cell agent-cli-refresh-cell"},
      el("span", {class: "agent-cli-cell-label"}, "自动刷新"), refreshSwitch,
      eligible ? null : el("span", {class: "agent-cli-refresh-reason"}, "不活动"));
  } else {
    const unavailableSwitch = el("button", {type: "button", role: "switch",
      class: "agent-cli-switch agent-cli-refresh-switch", "aria-checked": "false",
      "aria-label": agent.name + " 参与自动刷新额度（无额度来源）",
      title: "此 CLI 暂无额度来源，不参与自动刷新、续跑与定时倒推", disabled: true},
      el("span", {class: "agent-cli-switch-thumb"}));
    refreshCell = el("div", {class: "agent-cli-cell agent-cli-refresh-cell"},
      el("span", {class: "agent-cli-cell-label"}, "自动刷新"), unavailableSwitch,
      el("span", {class: "agent-cli-refresh-reason"}, "无额度来源"));
  }

  const configToggle = button(expanded ? "收起" : "配置", () => {
    if (expanded) agentCLIExpanded.delete(agent.id);
    else agentCLIExpanded.add(agent.id);
    renderAgentCLI();
    requestAnimationFrame(() => $("config-cli-panel")?.querySelector(
      '.agent-cli-row[data-agent-id="' + agent.id + '"] .agent-cli-config-toggle')?.focus());
  }, "outline agent-cli-config-toggle", {
    "aria-expanded": String(expanded), "aria-controls": detailId,
    "aria-label": (expanded ? "收起 " : "展开 ") + agent.name + " 配置",
  });

  const cmdText = agent.executable || config.commands[agent.id] || "";
  const sourceChipText = quotaSources[agent.id] || "";
  const rowNode = el("div", {class: "agent-cli-row" + (isActive ? "" : " is-inactive"), "data-agent-id": agent.id},
    el("span", {class: "agent-cli-drag-handle", "aria-hidden": "true", title: "拖动调整顺序"}, "⋮⋮"),
    enableCell,
    el("div", {class: "agent-cli-status-cell"}, light,
      el("span", {class: "agent-cli-state-text"}, stateLabels[state] || reason)),
    el("div", {class: "agent-cli-name"}, nameNode,
      isActive ? null : el("span", {class: "agent-cli-inactive-tag"}, "不活动"),
      cmdText ? el("code", {class: "agent-cli-cmd-summary", title: cmdText}, cmdText) : null,
      sourceChipText ? el("span", {class: "agent-cli-source-chip", title: "额度来源：" + sourceChipText}, sourceChipText) : null),
    refreshCell,
    configToggle);

  let resetCommand = null;
  const pathInput = agentCLIInput(null, agent.executable, value => {
      agent.executable = value;
      if (resetCommand) resetCommand.disabled = !value;
    }, {placeholder, maxlength: 500, title: agent.executable || placeholder,
      "aria-label": agent.name + " 命令名或绝对路径", class: "agent-cli-path-input"});
  const defaultCommand = config.commands[agent.id];
  resetCommand = defaultCommand
    ? button("恢复默认命令", () => {
        agent.executable = "";
        renderAgentCLI();
        requestAnimationFrame(() => $("config-cli-panel")?.querySelector(
          '.agent-cli-row[data-agent-id="' + agent.id + '"] .agent-cli-config-toggle')?.focus());
      }, "outline agent-cli-reset-command", {title: "恢复内置命令：" + defaultCommand})
    : null;
  if (resetCommand) resetCommand.disabled = !agent.executable;
  const pathField = el("label", {class: "agent-cli-detail-path"},
    el("span", {class: "agent-cli-detail-label"}, "完整命令或绝对路径"),
    el("div", {class: "agent-cli-path-row"}, pathInput, resetCommand));

  const nameInput = custom ? agentCLIInput(null, agent.name, value => {
      agent.name = value;
      nameNode.textContent = value;
    }, {required: "", maxlength: 80, "aria-label": "Agent 名称", class: "agent-cli-name-input"}) : null;
  const activeToggle = el("input", {type: "checkbox", checked: isActive, "aria-label": agent.name + " 活动状态"});
  activeToggle.addEventListener("change", () => {
    agent.active = activeToggle.checked;
    renderAgentCLI();
  });
  const sourceLabel = quotaSources[agent.id];
  let deleteButton = null;
  if (custom) {
    deleteButton = button("删除 Agent", () => {
      if (["planning", "execution"].some(phase =>
        config[phase].agent === agent.id ||
        (config[phase + "_alternatives"] || []).some(option => option.agent === agent.id))) {
        agentCLIMessage = "请先从规划和执行阶段移除对此 Agent 的引用。";
        renderAgentCLI();
        return;
      }
      config.agents = config.agents.filter(item => item.id !== agent.id);
      agentCLIExpanded.delete(agent.id);
      renderAgentCLI();
    }, "outline agent-cli-delete");
  }
  const detailNode = el("div", {class: "agent-cli-row-detail", id: detailId, hidden: !expanded},
    el("div", {class: "agent-cli-detail-grid"},
      nameInput ? el("label", {class: "agent-cli-detail-field"}, el("span", {}, "Agent 名称"), nameInput) : null,
      pathField,
      el("div", {class: "agent-cli-detail-field"},
        el("label", {class: "check-label agent-cli-active-toggle"}, activeToggle, " 活动（显示在项目看板与 Agent 面板）"),
        el("small", {class: "agent-cli-quota-note" + (sourceLabel ? "" : " agent-cli-unavailable")},
          sourceLabel
            ? "额度来源：" + sourceLabel + (isActive ? "" : "；当前不活动，不参与自动刷新、续跑与定时倒推。")
            : "无额度来源：此 CLI 暂不支持额度查询，不参与自动刷新、续跑与定时倒推。")),
      deleteButton ? el("div", {class: "agent-cli-detail-actions"}, deleteButton) : null));

  rowNode.draggable = true;
  rowNode.addEventListener("dragstart", event => {
    if (event.target.closest("input, select, button")) { event.preventDefault(); return; }
    event.dataTransfer.setData("application/x-workbench-agent", agent.id);
    rowNode.classList.add("is-dragging");
  });
  rowNode.addEventListener("dragend", () => {
    rowNode.classList.remove("is-dragging");
    document.querySelectorAll(".agent-cli-row.is-drag-over").forEach(node => node.classList.remove("is-drag-over"));
  });
  rowNode.addEventListener("dragover", event => {
    if (event.dataTransfer.types.includes("application/x-workbench-agent")) {
      event.preventDefault();
      rowNode.classList.add("is-drag-over");
    }
  });
  rowNode.addEventListener("dragleave", () => rowNode.classList.remove("is-drag-over"));
  rowNode.addEventListener("drop", event => {
    rowNode.classList.remove("is-drag-over");
    const srcId = event.dataTransfer.getData("application/x-workbench-agent");
    if (!srcId || srcId === agent.id) return;
    event.preventDefault();
    const srcIdx = config.agents.findIndex(item => item.id === srcId);
    const dstIdx = config.agents.findIndex(item => item.id === agent.id);
    if (srcIdx < 0 || dstIdx < 0) return;
    const [moved] = config.agents.splice(srcIdx, 1);
    config.agents.splice(dstIdx, 0, moved);
    renderAgentCLI();
  });
  return el("div", {class: "agent-cli-row-group"}, rowNode, detailNode);
}

function renderAgentCLI() {
  const host = $("config-cli-panel");
  if (host.hidden) return;
  if (!agentCLISettings) {
    host.replaceChildren(emptyLine("正在读取 Agent CLI 配置…"));
    return;
  }
  const config = agentCLISettings;
  const quotaSources = agentCLIQuotaSources();
  const form = el("form", {class: "agent-cli-settings"});
  const settings = el("fieldset", {class: "agent-cli-fields"});
  settings.disabled = agentCLIBusy;
  const showMessage = agentCLIMessage && !["已保存", "正在保存…"].includes(agentCLIMessage);
  const message = showMessage ? el("p", {role: "status", class: "agent-cli-status-msg"}, agentCLIMessage) : null;

  const actions = el("div", {class: "agent-cli-actions"},
    filterTabs,
    button("添加 Agent", () => {
      const id = "custom-" + crypto.randomUUID();
      config.agents.push({id, name: "自定义 Agent", executable: "", active: true, enabled: false});
      agentCLIExpanded.add(id);
      renderAgentCLI();
      requestAnimationFrame(() => $("config-cli-panel")?.querySelector(
        '.agent-cli-row[data-agent-id="' + id + '"] .agent-cli-name-input')?.select());
    }),
    button("检测", () => updateAgentCLI(false), "outline",
      {title: "检测已保存配置", "aria-label": "检测已保存配置"}),
    button("运行记录", () => action(null, openCLIRuns)));

  const header = el("div", {class: "agent-cli-head", "aria-hidden": "true"},
    el("span", {}, ""),
    el("span", {}, "启用"),
    el("span", {}, "状态"),
    el("span", {}, "Agent"),
    el("span", {}, "自动刷新"),
    el("span", {}, "配置"));
  const rows = config.agents.map(agent => agentCLIRowGroup(config, agent, quotaSources));

  const scheduleMode = el("select", {}, [["fixed", "固定日期时间"], ["window", "下次重置后"], ["last", "沿用上次"]]
    .map(([value, label]) => el("option", {value, selected: value === (localStorage.getItem("schedule-default-mode") || "fixed")}, label)));
  scheduleMode.onchange = () => localStorage.setItem("schedule-default-mode", scheduleMode.value);
  const delayMode = el("select", {}, ["1", "5", "10", "60", "custom", "last"].map(value =>
    el("option", {value, selected: value === (localStorage.getItem("schedule-default-delay") || "5")},
      value === "last" ? "沿用上次" : value === "custom" ? "自定义" : value + " 分钟")));
  const customDelay = el("input", {type: "number", min: 1, step: 1, value: localStorage.getItem("schedule-default-delay") || "5"});
  if (!["1", "5", "10", "60", "last"].includes(localStorage.getItem("schedule-default-delay") || "5")) delayMode.value = "custom";
  customDelay.hidden = delayMode.value !== "custom";
  delayMode.onchange = () => {
    customDelay.hidden = delayMode.value !== "custom";
    customDelay.closest("label").hidden = customDelay.hidden;
    if (delayMode.value !== "custom") localStorage.setItem("schedule-default-delay", delayMode.value);
  };
  customDelay.onchange = () => {
    if (Number.isInteger(Number(customDelay.value)) && Number(customDelay.value) > 0)
      localStorage.setItem("schedule-default-delay", customDelay.value);
  };
  const fallbackPanel = panel("派发时额度不足 · 保存后生效", null,
    el("div", {class: "agent-cli-quota"}, el("label", {class: "agent-cli-fallback"},
      el("input", {type: "checkbox", checked: config.auto_fallback_on_quota !== false,
        onchange: event => { config.auto_fallback_on_quota = event.target.checked; }}),
      "额度不足时自动切换备选 Agent"),
      el("small", {class: "agent-cli-quota-note"}, "开启时按顺序切换备选 Agent；关闭时提示额度不足并停止。")));
  const sharedPolicyPanel = panel("共用策略 · 保存后生效", null, agentCLISharedPolicyPanel(config));
  sharedPolicyPanel.classList.add("agent-cli-shared-policy");
  const badgePanel = agentCLIBadgePanel();
  const compactPrefs = el("div", {class: "agent-cli-compact-prefs"},
    badgePanel,
    fallbackPanel,
    panel("新建定时任务默认值 · 本机即时生效", null, el("div", {class: "agent-cli-schedule"},
      field("默认触发方式", scheduleMode), field("默认延迟", delayMode), field("自定义分钟", customDelay))));
  const cliTopGrid = el("div", {class: "agent-cli-top-grid"},
    panel("本机 Agent CLI · 启用即时，其他保存后生效", actions,
      el("div", {class: "agent-cli-list"}, header, ...rows)),
    panel("规划与执行顺序 · 保存后生效", null, el("div", {class: "agent-cli-stages"},
      agentCLIPhase("planning", "规划"), agentCLIPhase("execution", "执行"))));
  settings.append(
    cliTopGrid,
    sharedPolicyPanel,
    compactPrefs);
  customDelay.closest("label").hidden = customDelay.hidden;
  form.append(settings);
  if (message) form.append(message);
  form.addEventListener("submit", event => {
    event.preventDefault();
    saveConfig();
  });
  host.replaceChildren(form);
  refreshConfigDirty();
}

function agentCLISavePayload() {
  const {agents, planning, execution} = agentCLISettings;
  const defaultPermission = choice => ({...choice, permission: ["codex", "claude", "antigravity"].includes(choice.agent) ? "turbo" : ""});
  return {
    agents: agents.map(({id, name, executable, active, quota_auto_refresh, quota_cycle_mode, quota_auto_resume, quota_resume_delay, quota_retry_interval, quota_retry_mode, quota_retry_count, quota_retry_deadline}) => ({
      id, name, executable, active: active !== false, quota_auto_refresh: quota_auto_refresh !== false,
      quota_cycle_mode: ["unknown", "fixed", "first_use"].includes(quota_cycle_mode) ? quota_cycle_mode : "unknown",
      quota_auto_resume: quota_auto_resume === true, quota_resume_delay: quota_resume_delay || 5, quota_retry_interval: quota_retry_interval || 10, quota_retry_mode: quota_retry_mode || "count", quota_retry_count: quota_retry_count || 1, quota_retry_deadline: quota_retry_deadline || ""})),
    planning: defaultPermission(planning),
    execution: defaultPermission(execution),
    planning_alternatives: (agentCLISettings.planning_alternatives || []).map(defaultPermission),
    execution_alternatives: (agentCLISettings.execution_alternatives || []).map(defaultPermission),
    auto_fallback_on_quota: agentCLISettings.auto_fallback_on_quota !== false,
    quota_refresh_mode: agentCLISettings.quota_refresh_mode || "after_run",
    quota_refresh_interval_minutes:
      agentCLISettings.quota_refresh_interval_minutes === "" || agentCLISettings.quota_refresh_interval_minutes == null
        ? 10
        : Number(agentCLISettings.quota_refresh_interval_minutes),
  };
}

function configDirtyState() {
  const cli = Boolean(agentCLISettings) && JSON.stringify(agentCLISavePayload()) !== agentCLIBaseline;
  const badge = configBadgeDraft != null && configBadgeDraft !== cliBadgeMode();
  const colors = typeof configColorsDirty === "function" && configColorsDirty();
  const outlook = typeof outlookTargetsDirty === "function" && outlookTargetsDirty();
  const interaction = configInteractionDraft != null && configInteractionDraft !== taskPathClickMode();
  const expiryTitle = configExpiryTitleDraft != null &&
    JSON.stringify(configExpiryTitleDraft) !== JSON.stringify(expiryTitlePreference());
  return {cli, badge, colors, outlook, interaction, expiryTitle};
}

function setConfigStatusText(text, kind = "") {
  const status = document.getElementById("config-save-status");
  if (!status) return;
  status.textContent = text || "";
  status.dataset.kind = kind;
}

function refreshConfigDirty() {
  const dirty = configDirtyState();
  const any = Object.values(dirty).some(Boolean);
  if (any) configSavedText = "";
  const save = document.getElementById("config-save");
  const discard = document.getElementById("config-discard");
  if (save) save.disabled = configSaving || !any;
  if (discard) discard.disabled = configSaving || !any;
  if (configSaving) setConfigStatusText("正在保存…", "info");
  else if (configErrorText) setConfigStatusText(configErrorText, "error");
  else if (any) setConfigStatusText("有未保存的更改", "dirty");
  else setConfigStatusText(configSavedText, configSavedText ? "saved" : "");
  return dirty;
}

async function saveConfig() {
  if (configSaving || !agentCLISettings) return;
  const dirty = configDirtyState();
  if (!Object.values(dirty).some(Boolean)) {
    refreshConfigDirty();
    return;
  }
  if (dirty.cli) {
    const form = $("config-cli-panel").querySelector("form");
    if (form && !form.checkValidity()) {
      selectConfigTab("cli");
      form.reportValidity();
      setConfigStatusText("请先修正 CLI 配置中的无效输入", "error");
      return;
    }
  }
  if (dirty.cli) {
    const closing = agentCLISettings.agents.filter(agent => savedResumeAgents.has(agent.id) && !agent.quota_auto_resume);
    if (closing.length && !await askConfirm({
      title: "关闭自动续跑",
      message: closing.map(agent => agent.name).join("、") + " 待启动的自动续跑预约将被取消，手动预约保留。",
      confirmLabel: "保存",
    })) {
      setConfigStatusText("已取消保存，未写入更改", "");
      return;
    }
  }
  configSaving = true;
  agentCLIBusy = true;
  configErrorText = "";
  configSavedText = "";
  const cliFieldset = $("config-cli-panel").querySelector(".agent-cli-fields");
  if (cliFieldset) cliFieldset.disabled = true;
  refreshConfigDirty();
  const failures = [];
  try {
    if (dirty.cli) {
      try {
        const fresh = await api("/settings/agent-cli", "PUT", agentCLISavePayload());
        agentCLISettings = fresh;
        savedResumeAgents = new Set(fresh.agents.filter(agent => agent.quota_auto_resume).map(agent => agent.id));
        syncAgentCLIProbes(agentCLISettings);
        agentCLIBaseline = JSON.stringify(agentCLISavePayload());
        try { await agentStatsPollRequest; await loadAgentStats(); } catch {}
      } catch (error) {
        failures.push({label: "CLI 配置", message: error.message});
      }
    }
    if (dirty.badge) {
      try {
        const target = configBadgeDraft ?? cliBadgeMode();
        writeStored(cliBadgePreferenceKey, target);
        if (cliBadgeMode() !== target) throw new Error("浏览器未保存本地偏好");
        configBadgeDraft = cliBadgeMode();
      } catch (error) {
        failures.push({label: "看板气泡", message: error.message || "无法保存"});
      }
    }
    if (dirty.colors && configStatusColors) {
      try {
        const result = await api("/settings/status-colors", "PUT", configColorsPayload());
        taskStatusColors = {...result.effective_task_statuses};
        writeStored(taskColorKey, taskStatusColors);
        applyTaskStatusColors();
        if (result.states) applyStates(result.states);
        const ctx = configStatusColors;
        if (result.effective_task_statuses) {
          for (const [key] of taskColorOptions) {
            if (result.effective_task_statuses[key]) ctx.draft.task[key] = result.effective_task_statuses[key];
          }
        }
        const savedProject = result.project_colors || ctx.draft.project;
        for (const key of statusProjectKeys) {
          if (savedProject[key]) ctx.draft.project[key] = savedProject[key];
        }
        ctx.saved = configColorsEffective(ctx.draft);
        ctx.refreshAll();
      } catch (error) {
        failures.push({label: "配色", message: error.message});
      }
    }
    if (dirty.outlook) {
      try {
        const result = await api("/settings/outlook-targets", "PUT", outlookTargetsPayload());
        if (state) state.allow = result;
        outlookTargetDraft = undefined;
        if (view === "agent-config") renderOutlookSettings();
      } catch (error) {
        failures.push({label: "Outlook 写入权限", message: error.message});
      }
    }
    if (dirty.expiryTitle) {
      try {
        localStorage.setItem("wb-expiry-title", JSON.stringify(configExpiryTitleDraft));
        configExpiryTitleDraft = expiryTitlePreference();
      } catch (error) {
        failures.push({label: "到期提醒标题", message: error.message || "无法保存"});
      }
    }
    if (dirty.interaction) {
      try {
        localStorage.setItem("task-path-click-mode", configInteractionDraft ?? taskPathClickMode());
        configInteractionDraft = taskPathClickMode();
      } catch (error) {
        failures.push({label: "交互设置", message: error.message || "无法保存"});
      }
    }
  } finally {
    configSaving = false;
    agentCLIBusy = false;
    if (cliFieldset) cliFieldset.disabled = false;
    if (failures.length) {
      configErrorText = "部分设置保存失败：" + failures.map(item => item.label + "（" + item.message + "）").join("；") +
        "。草稿已保留，点击「保存」重试。";
      agentCLIMessage = configErrorText;
      toast(failures.map(item => item.label + "：" + item.message).join("\n") +
        "\n已保留草稿，可点击「保存」重试。", "error");
    } else {
      configSavedText = "已保存";
      agentCLIMessage = "已保存";
      agentCLISharedTouched.clear();
      toast("设置已保存", "success");
    }
    if (view === "agent-config") {
      renderAgentCLI();
      refreshConfigDirty();
    }
  }
}

async function discardConfigChanges() {
  if (configSaving) return;
  const dirty = configDirtyState();
  if (!Object.values(dirty).some(Boolean)) return;
  configErrorText = "";
  configSavedText = "";
  if (dirty.cli || dirty.badge) {
    try {
      const fresh = await api("/settings/agent-cli");
      agentCLISettings = fresh;
      savedResumeAgents = new Set(fresh.agents.filter(agent => agent.quota_auto_resume).map(agent => agent.id));
      syncAgentCLIProbes(fresh);
      agentCLIBaseline = JSON.stringify(agentCLISavePayload());
      agentCLIMessage = "";
      configBadgeDraft = cliBadgeMode();
    } catch (error) {
      toast(error.message, "error");
      return;
    }
  }
  if (dirty.colors) {
    configStatusColors = null;
    await openTaskStatusColors($("config-colors-panel"), {unified: true, reset: true});
  }
  if (dirty.outlook) {
    outlookTargetDraft = undefined;
    if (view === "agent-config") renderOutlookSettings();
  }
  if (dirty.expiryTitle) configExpiryTitleDraft = expiryTitlePreference();
  if (dirty.interaction || dirty.expiryTitle) {
    configInteractionDraft = taskPathClickMode();
    if (view === "agent-config" && !$("config-interaction-panel").hidden) {
      renderInteractionConfig($("config-interaction-panel"));
    }
  }
  agentCLISharedTouched.clear();
  if (view === "agent-config") renderAgentCLI();
  refreshConfigDirty();
  setConfigStatusText("已放弃未保存的更改", "");
  toast("已放弃未保存的更改", "info");
}

async function updateAgentCLI(save) {
  if (save) return saveConfig();
  if (agentCLIBusy) return;
  agentCLIBusy = true;
  agentCLIMessage = "正在检测已开启配置…";
  renderAgentCLI();
  try {
    const result = await api("/settings/agent-cli/probe", "POST");
    const byId = new Map(result.agents.map(agent => [agent.id, agent]));
    for (const agent of agentCLISettings.agents) {
      const latest = byId.get(agent.id);
      if (!latest || !agent.enabled) continue;
      agent.probe = latest;
      agentCLIProbes.set(agent.id, latest);
    }
    agentCLIMessage = "检测完成";
  } catch (error) {
    agentCLIMessage = error.message;
  } finally {
    agentCLIBusy = false;
    if (view === "agent-config") renderAgentCLI();
  }
}
