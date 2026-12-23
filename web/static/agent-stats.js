"use strict";

let agentStatsRequest;
let agentStatsBusy = false;
let agentStatsSignature = "";
let agentStatsData;
let agentStatsError = "";

function drawAgentStats() {
  const signature = JSON.stringify([agentStatsData, agentStatsError, agentStatsBusy]);
  if (signature === agentStatsSignature) return;
  agentStatsSignature = signature;
  for (const host of [$("agent-stats-home"), $("agent-stats-board")]) {
    const refresh = button(agentStatsBusy ? "查询中…" : "刷新额度", () => loadAgentStats(true), "link",
      {disabled: agentStatsBusy});
    const header = el("header", {class: "agent-stats-head"},
      el("h2", {}, "Agent 运行与额度"), refresh);
    const rows = (agentStatsData?.agents || []).map(agent => {
      const quota = agent.quota;
      const counts = ["规划 " + agent.planning, "执行 " + agent.execution];
      if (agent.unknown) counts.push("状态未知 " + agent.unknown);
      const updated = quota.updated ? " · " + new Date(quota.updated).toLocaleString() : "";
      const provenance = (quota.source || "") + updated;
      return el("li", {class: "agent-stats-row", "data-agent": agent.id},
        el("div", {class: "agent-stats-agent"}, el("strong", {}, agent.name),
          el("span", {class: "agent-stats-count"}, counts.join(" · "))),
        quota.status === "ready" ? el("details", {class: "agent-stats-quota"},
          el("summary", {}, quota.windows.map(window => window.remaining + window.unit).join(" · ") + " 剩余"),
          el("ul", {}, quota.windows.map(window => el("li", {}, window.label + " · 剩余 " +
            window.remaining + window.unit + (window.reset ? " · " + new Date(window.reset).toLocaleString() + " 重置" : "")))),
          el("small", {}, provenance)) :
          el("small", {class: "agent-stats-quota", title: provenance}, quota.reason, provenance ? " · " + provenance : ""));
    });
    const open = new Set([...host.querySelectorAll("details[open]")].map(node => node.closest("[data-agent]").dataset.agent));
    const refreshFocused = host.contains(document.activeElement) && document.activeElement.matches("button");
    const parts = [header, el("p", {class: "agent-stats-scope"}, "本机工作台 · 所有项目"),
      agentStatsError ? el("p", {role: "status", class: "agent-stats-error"}, agentStatsError) : null,
      agentStatsData ? el("ul", {class: "agent-stats-list"}, rows) :
        agentStatsError ? null : el("p", {class: "agent-stats-scope"}, "正在读取运行统计…")];
    host.replaceChildren(...parts.filter(Boolean));
    for (const row of host.querySelectorAll("[data-agent]")) {
      if (open.has(row.dataset.agent)) row.querySelector("details")?.setAttribute("open", "");
    }
    if (refreshFocused && !refresh.disabled) refresh.focus();
  }
}

async function loadAgentStats(refresh = false) {
  if (agentStatsRequest) {
    if (!refresh || agentStatsBusy) return agentStatsRequest;
    await agentStatsRequest;
    if (agentStatsBusy) return;
  }
  agentStatsBusy = refresh;
  drawAgentStats();
  agentStatsRequest = (async () => {
    try {
      agentStatsData = await api(refresh ? "/agent-stats/refresh-quota" : "/agent-stats", refresh ? "POST" : "GET");
      agentStatsError = "";
    } catch (error) {
      agentStatsError = "统计更新失败 · " + error.message;
    } finally {
      agentStatsBusy = false;
      agentStatsRequest = null;
      drawAgentStats();
    }
  })();
  return agentStatsRequest;
}

setInterval(() => {
  if (state && !document.hidden && ["home", "board"].includes(view)) loadAgentStats();
}, 5000);
