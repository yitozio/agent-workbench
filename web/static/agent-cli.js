"use strict";

let agentCLISettings;
let agentCLIProbes = new Map();
let agentCLIBusy = false;
let agentCLIMessage = "";

async function loadAgentCLI() {
  if (!agentCLISettings) agentCLISettings = await api("/settings/agent-cli");
  if (view === "agent-config") renderAgentCLI();
}

function agentCLIInput(label, value, change, attrs = {}) {
  const input = el("input", {value, ...attrs});
  input.addEventListener("input", () => change(input.value));
  return el("label", {}, label, input);
}

function agentCLIStage(stage, label) {
  const config = agentCLISettings;
  const choice = config[stage];
  const selected = config.agents.find(agent => agent.id === choice.agent);
  const select = el("select", {}, el("option", {value: ""}, "未设置"),
    ...config.agents.map(agent => el("option", {value: agent.id}, agent.name)));
  if (choice.agent && !selected) select.append(el("option", {value: choice.agent}, "已删除 · " + choice.agent));
  select.value = choice.agent;
  select.addEventListener("change", () => {
    Object.assign(choice, {agent: select.value, model: "", effort: ""});
    renderAgentCLI();
  });
  const capability = agentCLIProbes.get(choice.agent);
  const builtIn = selected && config.efforts[selected.id];
  const effort = el("select", {}, el("option", {value: ""}, "CLI 默认"),
    ...(builtIn || []).map(value => el("option", {value}, value)));
  effort.value = choice.effort;
  effort.disabled = !builtIn;
  effort.addEventListener("change", () => { choice.effort = effort.value; });
  const notices = [];
  if (choice.agent && !selected) notices.push("默认 Agent 已删除，请重新选择。");
  if (capability ? !capability.found : config.missing.includes(choice.agent)) notices.push("找不到默认 Agent 的程序。");
  if (capability?.found && !capability.noninteractive) notices.push("当前入口未确认支持派发。");
  if (capability && (!capability.model || !capability.efforts.includes(choice.effort))) {
    if ((choice.model && !capability.model) || (choice.effort && !capability.efforts.includes(choice.effort))) {
      notices.push("当前 CLI 未确认支持已填模型或思考深度参数。");
    }
  }
  if (choice.model) notices.push("模型名称及其可用深度由 CLI 和账号决定。");
  return el("fieldset", {class: "agent-cli-stage"}, el("legend", {}, label),
    el("label", {}, "默认 Agent", select),
    agentCLIInput("模型", choice.model, value => { choice.model = value; },
      {placeholder: "CLI 默认", ...(!builtIn ? {disabled: ""} : {})}),
    el("label", {}, "思考深度", effort),
    ...notices.map(note => el("small", {}, note)));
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
  const message = el("p", {role: "status"}, agentCLIMessage);
  const actions = el("div", {class: "agent-cli-actions"},
    button("添加 Agent", () => {
      config.agents.push({id: "custom-" + crypto.randomUUID(), name: "自定义 Agent", executable: ""});
      renderAgentCLI();
      host.querySelector(".agent-cli-row:last-child input")?.select();
    }),
    button("检测已保存配置", () => updateAgentCLI(false)),
    button("运行记录", () => action(null, openCLIRuns)),
    el("button", {type: "submit", class: "primary"}, "保存"));
  const agents = config.agents.map(agent => {
    const custom = agent.id.startsWith("custom-");
    const result = agentCLIProbes.get(agent.id);
    return el("div", {class: "agent-cli-row"},
      custom ? agentCLIInput("名称", agent.name, value => { agent.name = value; }, {required: "", maxlength: 80})
        : el("strong", {}, agent.name),
      agentCLIInput("命令名或绝对路径", agent.executable, value => { agent.executable = value; },
        {placeholder: config.commands[agent.id] || "输入程序路径", maxlength: 500}),
      el("span", {class: "agent-cli-state", "data-state": result?.state || "unknown"},
        result ? result.reason : "尚未检测"),
      custom ? button("删除", () => {
        config.agents = config.agents.filter(item => item.id !== agent.id);
        renderAgentCLI();
      }) : null);
  });
  settings.append(panel("本机 Agent CLI", actions, el("div", {class: "agent-cli-list"}, ...agents)),
    panel("阶段默认值", null, el("div", {class: "agent-cli-stages"},
      agentCLIStage("planning", "规划"), agentCLIStage("execution", "执行"))));
  form.append(settings, message);
  form.addEventListener("submit", event => {
    event.preventDefault();
    updateAgentCLI(true);
  });
  host.replaceChildren(form);
}

async function updateAgentCLI(save) {
  if (agentCLIBusy) return;
  agentCLIBusy = true;
  agentCLIMessage = save ? "正在保存…" : "正在检测已保存配置…";
  renderAgentCLI();
  try {
    if (save) {
      const {agents, planning, execution} = agentCLISettings;
      agentCLISettings = await api("/settings/agent-cli", "PUT", {agents, planning, execution});
      agentCLIProbes = new Map();
      agentCLIMessage = "已保存";
    } else {
      const result = await api("/settings/agent-cli/probe", "POST");
      agentCLIProbes = new Map(result.agents.map(agent => [agent.id, agent]));
      agentCLIMessage = "检测完成";
    }
  } catch (error) {
    agentCLIMessage = error.message;
  } finally {
    agentCLIBusy = false;
    if (view === "agent-config") renderAgentCLI();
  }
}
