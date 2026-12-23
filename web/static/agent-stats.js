"use strict";

let agentStatsRequest;
let agentStatsBusy = false;
let agentStatsSignature = "";
let agentStatsData;
let agentStatsError = "";
let agentStatsSeq = 0;

const AGENT_STATS_MODES = {
  "agent-stats-home": {key: "wb-agent-stats-mode-home", fallback: "detailed"},
  "agent-stats-board": {key: "wb-agent-stats-mode-board", fallback: "compact"},
};

function getAgentStatsMode(hostId) {
  const cfg = AGENT_STATS_MODES[hostId];
  if (!cfg) return "detailed";
  try {
    const saved = localStorage.getItem(cfg.key);
    if (saved === "detailed" || saved === "compact") return saved;
  } catch {}
  return cfg.fallback;
}

function setAgentStatsMode(hostId, mode) {
  const cfg = AGENT_STATS_MODES[hostId];
  if (!cfg) return;
  try { localStorage.setItem(cfg.key, mode); } catch {}
  agentStatsSignature = "";
  drawAgentStats();
}

function agentStatsIcon(agent) {
  const svgNS = "http://www.w3.org/2000/svg";
  const wrap = el("span", {class: "agent-stats-icon", role: "img", "aria-label": agent.name, title: agent.name});
  if (agent.id === "codex" || agent.id === "claude" || agent.id === "antigravity") {
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("aria-hidden", "true");
    if (agent.id === "codex") {
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "1.7");
      for (const d of [
        "M12 3.5a4.2 4.2 0 0 1 3.6 2.1l3 5.2a4.2 4.2 0 0 1-1.5 5.7l-3 1.7",
        "M12 20.5a4.2 4.2 0 0 1-3.6-2.1l-3-5.2a4.2 4.2 0 0 1 1.5-5.7l3-1.7",
        "M5.2 9.5A4.2 4.2 0 0 1 9 6.5h6a4.2 4.2 0 0 1 3.6 2.1",
        "M18.8 14.5A4.2 4.2 0 0 1 15 17.5H9a4.2 4.2 0 0 1-3.6-2.1",
      ]) {
        const path = document.createElementNS(svgNS, "path");
        path.setAttribute("d", d);
        svg.append(path);
      }
    } else if (agent.id === "claude") {
      svg.setAttribute("stroke", "#c76846");
      svg.setAttribute("stroke-width", "2");
      svg.setAttribute("stroke-linecap", "round");
      for (let i = 0; i < 8; i++) {
        const angle = (i * Math.PI) / 4;
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", (12 + Math.cos(angle) * 2.5).toFixed(1));
        line.setAttribute("y1", (12 + Math.sin(angle) * 2.5).toFixed(1));
        line.setAttribute("x2", (12 + Math.cos(angle) * 8.5).toFixed(1));
        line.setAttribute("y2", (12 + Math.sin(angle) * 8.5).toFixed(1));
        svg.append(line);
      }
    } else {
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "#3b6fd8");
      svg.setAttribute("stroke-width", "2.2");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      const path = document.createElementNS(svgNS, "path");
      path.setAttribute("d", "M5 19 L12 5 L19 19 M8 14.5 Q12 11 16 14.5");
      svg.append(path);
    }
    wrap.append(svg);
    return wrap;
  }
  const abbr = (agent.name || agent.id || "?").trim().slice(0, 2).toUpperCase();
  wrap.classList.add("is-monogram");
  wrap.textContent = abbr;
  return wrap;
}

function resolveWindowLabels(windows) {
  const counts = new Map();
  for (const w of windows || []) {
    if (typeof w.window_minutes === "number" && w.window_minutes > 0) {
      counts.set(w.window_minutes, (counts.get(w.window_minutes) || 0) + 1);
    }
  }
  return (windows || []).map(w => {
    if (typeof w.window_minutes === "number" && counts.get(w.window_minutes) === 1) {
      if (w.window_minutes === 300) return "5 小时";
      if (w.window_minutes === 10080) return "每周";
    }
    return w.label;
  });
}

function formatUtcTimestamp(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

function formatResetCountdown(resetIso, nowMs = Date.now()) {
  if (!resetIso) return {text: "重置时间未知", expired: false, short: "—"};
  const target = Date.parse(resetIso);
  if (Number.isNaN(target)) return {text: "重置时间未知", expired: false, short: "—"};
  const diffSec = Math.floor((target - nowMs) / 1000);
  if (diffSec <= 0) return {text: "窗口已重置，请刷新", expired: true, short: "已重置，请刷新"};
  const days = Math.floor(diffSec / 86400);
  const rem = diffSec % 86400;
  const h = Math.floor(rem / 3600);
  const m = Math.floor((rem % 3600) / 60);
  const s = rem % 60;
  const hms = [h, m, s].map(n => String(n).padStart(2, "0")).join(":");
  const short = (days > 0 ? `${days}天 ` : "") + `${hms} 后重置`;
  return {text: short, expired: false, short};
}

function buildWindowTip(win, label, quota, nowMs) {
  const remText = typeof win?.remaining === "number" ? `剩余 ${win.remaining}${win.unit || "%"}` : "剩余 —";
  const cd = formatResetCountdown(win?.reset, nowMs);
  const parts = [
    `${label}：${remText}`,
    cd.text,
    win?.reset ? `UTC ${formatUtcTimestamp(win.reset)}` : "UTC 未知",
  ];
  if (quota?.source) parts.push(`来源 ${quota.source}`);
  if (quota?.updated) parts.push(`更新 ${formatUtcTimestamp(quota.updated)}`);
  return parts.join(" · ");
}

function barToneClass(remaining, index) {
  if (typeof remaining !== "number") return "is-muted";
  if (remaining <= 20) return "is-warn";
  return index === 0 ? "is-primary" : "is-secondary";
}

function pickPrimaryWindow(windows) {
  if (!windows?.length) return {win: null, index: 0};
  const idx5h = windows.findIndex(w => w.window_minutes === 300);
  const idx = idx5h >= 0 ? idx5h : 0;
  return {win: windows[idx], index: idx};
}

function renderDetailedCard(agent, nowMs) {
  const quota = agent.quota || {};
  const windows = quota.windows || [];
  const labels = resolveWindowLabels(windows);
  const {win: primaryWin} = pickPrimaryWindow(windows);
  const primaryCd = primaryWin ? formatResetCountdown(primaryWin.reset, nowMs) : null;
  const hasWarn = quota.status === "ready" && windows.some(w => typeof w.remaining === "number" && w.remaining <= 20);

  const counts = [];
  if (agent.planning) counts.push(`规划 ${agent.planning}`);
  if (agent.execution) counts.push(`执行 ${agent.execution}`);
  if (agent.unknown) counts.push(`未知 ${agent.unknown}`);
  const countText = counts.length ? counts.join(" · ") : "空闲";

  const resetBadge = primaryWin && quota.status === "ready"
    ? el("span", {
        class: "agent-stats-reset" + (primaryCd.expired ? " is-expired" : ""),
        tabindex: "0",
        "data-reset-at": primaryWin.reset || "",
        "data-tip": buildWindowTip(primaryWin, labels[windows.indexOf(primaryWin)] || primaryWin.label, quota, nowMs),
        title: buildWindowTip(primaryWin, labels[windows.indexOf(primaryWin)] || primaryWin.label, quota, nowMs),
      }, primaryCd.short)
    : null;

  const top = el("div", {class: "agent-stats-card-top"},
    el("div", {class: "agent-stats-card-id"},
      agentStatsIcon(agent),
      el("strong", {}, agent.name),
      quota.source ? el("span", {class: "agent-stats-source-tag"}, quota.source) : null,
      el("span", {class: "agent-stats-run-badge"}, countText)),
    resetBadge);

  let body;
  if (quota.status === "ready" && windows.length) {
    const allExpired = windows.every(w => w.reset && formatResetCountdown(w.reset, nowMs).expired);
    if (allExpired) {
      body = el("p", {class: "agent-stats-card-note"}, "额度窗口已重置，请点击「刷新额度」获取最新余额");
    } else {
      body = el("div", {class: "agent-stats-bars"}, windows.map((win, idx) => {
        const label = labels[idx];
        const hasVal = typeof win.remaining === "number";
        const pct = hasVal ? Math.max(0, Math.min(100, win.remaining)) : 0;
        const pctText = hasVal ? `${win.remaining}${win.unit || "%"}` : "—";
        const tip = buildWindowTip(win, label, quota, nowMs);
        const tone = barToneClass(win.remaining, idx);
        return el("div", {
            class: `agent-stats-bar-row ${tone}`,
            tabindex: "0",
            "data-tip": tip,
            title: tip,
          },
          el("span", {class: "agent-stats-bar-label", title: label}, label),
          el("div", {class: "agent-stats-track", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100",
              "aria-valuenow": hasVal ? String(pct) : "", "aria-label": `${agent.name} ${label} 剩余 ${pctText}`},
            el("div", {class: `agent-stats-fill ${tone}`, style: `width: ${pct}%`})),
          el("span", {class: `agent-stats-pct ${tone}`}, pctText));
      }));
    }
  } else {
    body = el("p", {class: "agent-stats-card-note"}, quota.reason || "尚未查询额度");
  }

  return el("li", {class: "agent-stats-card" + (hasWarn ? " is-warn" : ""), "data-agent": agent.id}, top, body);
}

function renderCompactPill(agent, nowMs) {
  const quota = agent.quota || {};
  const windows = quota.windows || [];
  const labels = resolveWindowLabels(windows);
  const {win, index} = pickPrimaryWindow(windows);
  const ready = quota.status === "ready" && win;
  const cd = ready ? formatResetCountdown(win.reset, nowMs) : null;
  const valid = ready && !(win.reset && cd.expired);
  const hasVal = valid && typeof win.remaining === "number";
  const pct = hasVal ? Math.max(0, Math.min(100, win.remaining)) : 0;
  const pctText = hasVal ? `${win.remaining}${win.unit || "%"}` : "—";
  const tone = hasVal ? barToneClass(win.remaining, index) : "is-muted";
  const tip = ready
    ? buildWindowTip(win, labels[index] || win.label, quota, nowMs)
    : `${agent.name}：${quota.reason || "尚未查询额度"} · 规划 ${agent.planning} · 执行 ${agent.execution}`;

  return el("li", {
      class: `agent-stats-pill ${tone}` + (hasVal && win.remaining <= 20 ? " is-warn-bg" : ""),
      "data-agent": agent.id,
      tabindex: "0",
      "data-tip": tip,
      title: tip,
    },
    agentStatsIcon(agent),
    el("div", {class: "agent-stats-track is-short", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100",
        "aria-valuenow": hasVal ? String(pct) : "", "aria-label": `${agent.name} 剩余 ${pctText}`},
      el("div", {class: `agent-stats-fill ${tone}`, style: `width: ${pct}%`})),
    el("span", {class: `agent-stats-pct ${tone}`}, pctText));
}

function updateAgentStatsCountdowns() {
  const nowMs = Date.now();
  for (const node of document.querySelectorAll("[data-reset-at]")) {
    const iso = node.dataset.resetAt;
    if (!iso) continue;
    const cd = formatResetCountdown(iso, nowMs);
    if (node.textContent !== cd.short) node.textContent = cd.short;
    node.classList.toggle("is-expired", cd.expired);
  }
}

function drawAgentStats() {
  const hosts = [$("agent-stats-home"), $("agent-stats-board")].filter(Boolean);
  const modes = hosts.map(h => getAgentStatsMode(h.id));
  const signature = JSON.stringify([agentStatsData, agentStatsError, agentStatsBusy, modes]);
  if (signature === agentStatsSignature) return;
  agentStatsSignature = signature;

  const nowMs = Date.now();
  const allAgents = agentStatsData?.agents || [];
  const eligible = allAgents.filter(agent => agent.eligible);
  const hiddenRuns = allAgents.filter(agent => !agent.eligible && (agent.planning || agent.execution || agent.unknown));

  for (const host of hosts) {
    const mode = getAgentStatsMode(host.id);
    const modeToggle = el("div", {class: "agent-stats-mode", role: "group", "aria-label": "额度展示模式"},
      ...[["detailed", "详细"], ["compact", "缩略"]].map(([key, label]) => {
        const btn = button(label, () => setAgentStatsMode(host.id, key),
          mode === key ? "agent-stats-mode-btn is-active" : "agent-stats-mode-btn");
        btn.setAttribute("aria-pressed", String(mode === key));
        return btn;
      }));
    const refresh = button(agentStatsBusy ? "查询中…" : "刷新额度", () => loadAgentStats(true), "link",
      {disabled: agentStatsBusy});
    const header = el("header", {class: "agent-stats-head"},
      el("h2", {}, "Agent 运行与额度"),
      el("div", {class: "agent-stats-head-actions"}, modeToggle, refresh));

    const parts = [header];
    if (agentStatsError) parts.push(el("p", {role: "status", class: "agent-stats-error"}, agentStatsError));
    if (!agentStatsData) {
      if (!agentStatsError) parts.push(el("p", {class: "agent-stats-scope"}, "正在读取运行统计…"));
    } else if (eligible.length) {
      parts.push(el("ul", {
        class: mode === "compact" ? "agent-stats-compact-list" : "agent-stats-card-list",
      }, eligible.map(agent => mode === "compact" ? renderCompactPill(agent, nowMs) : renderDetailedCard(agent, nowMs))));
    } else {
      parts.push(el("p", {class: "agent-stats-scope"}, "暂无活动且亮绿灯的 Agent"));
    }

    if (hiddenRuns.length) {
      parts.push(el("p", {class: "agent-stats-runs-note"},
        "在途运行：",
        hiddenRuns.map(a => {
          const segs = [];
          if (a.planning) segs.push(`规划 ${a.planning}`);
          if (a.execution) segs.push(`执行 ${a.execution}`);
          if (a.unknown) segs.push(`未知 ${a.unknown}`);
          return `${a.name}（${segs.join(" · ")}）`;
        }).join("、")));
    }

    const refreshFocused = host.contains(document.activeElement) && document.activeElement.matches("button");
    host.replaceChildren(...parts);
    if (refreshFocused && !refresh.disabled) refresh.focus();
  }
}

async function loadAgentStats(refresh = false) {
  if (agentStatsRequest) {
    if (!refresh || agentStatsBusy) return agentStatsRequest;
    await agentStatsRequest;
    if (agentStatsBusy) return;
  }
  const seq = ++agentStatsSeq;
  agentStatsBusy = refresh;
  drawAgentStats();
  agentStatsRequest = (async () => {
    try {
      const data = await api(refresh ? "/agent-stats/refresh-quota" : "/agent-stats", refresh ? "POST" : "GET");
      if (seq === agentStatsSeq) {
        agentStatsData = data;
        agentStatsError = "";
      }
    } catch (error) {
      if (seq === agentStatsSeq) agentStatsError = "统计更新失败 · " + error.message;
    } finally {
      if (seq === agentStatsSeq) {
        agentStatsBusy = false;
        agentStatsRequest = null;
        drawAgentStats();
      }
    }
  })();
  return agentStatsRequest;
}

setInterval(() => {
  if (state && !document.hidden && ["home", "board"].includes(view)) loadAgentStats();
}, 5000);

setInterval(() => {
  if (!document.hidden && ["home", "board"].includes(view)) updateAgentStatsCountdowns();
}, 1000);
