"use strict";

let agentStatsRequest;
let agentStatsBusy = false;
let agentStatsSignature = "";
let agentStatsData;
let agentStatsError = "";
let agentStatsSeq = 0;
let agentStatsPopover;
let agentStatsPopoverTimer;
let agentStatsPopoverHost;
const agentQuotaAutoRefreshAt = new Map();
const agentQuotaAttempts = new Map();
const agentStatsRefreshingIds = new Set();
const agentStatsRefreshInfo = new Map();
const agentStatsRefreshGen = new Map();
const agentStatsRequestById = new Map();
let agentStatsAllRefreshing = false;
let agentStatsAllRequest = null;
let agentStatsPollRequest = null;
let agentStatsMutationSeq = 0;

function createRefreshIconButton() {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.1");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of [
    "M21 12a9 9 0 1 1-2.64-6.36",
    "M21 3v6h-6",
  ]) {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  const btn = el("button", {
    type: "button",
    class: "agent-stats-refresh-btn" + (agentStatsAllRefreshing ? " is-busy" : ""),
    "aria-label": "刷新额度",
    title: agentStatsAllRefreshing ? "正在查询额度…" : "刷新额度",
  }, svg);
  btn.disabled = agentStatsAllRefreshing;
  btn.addEventListener("click", () => loadAgentStats(true));
  return btn;
}

function createSpinner(label = "加载中") {
  return el("span", {
    class: "agent-stats-spinner",
    role: "status",
    "aria-label": label,
  });
}

function closeAgentStatsPopover() {
  clearTimeout(agentStatsPopoverTimer);
  if (agentStatsPopover) {
    agentStatsPopover.remove();
    agentStatsPopover = null;
  }
}

function formatLocalMonthDayTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${month}/${day} ${hh}:${mm}`;
}

function formatCompactCountdown(resetIso, nowMs = Date.now()) {
  if (!resetIso) return {text: "重置时间未知", expired: false};
  const target = Date.parse(resetIso);
  if (Number.isNaN(target)) return {text: "重置时间未知", expired: false};
  const diffSec = Math.floor((target - nowMs) / 1000);
  if (diffSec <= 0) return {text: "已重置，请刷新", expired: true};
  const days = Math.floor(diffSec / 86400);
  const rem = diffSec % 86400;
  const h = Math.floor(rem / 3600);
  const m = Math.floor((rem % 3600) / 60);
  const parts = [];
  if (days > 0) parts.push(`${days}d `);
  if (days > 0 || h > 0) parts.push(`${h}h`);
  parts.push(`${m}min`);
  const localTime = formatLocalMonthDayTime(resetIso);
  return {
    text: localTime ? `${parts.join("")} ${localTime}` : parts.join(""),
    expired: false,
  };
}

function formatWindowHoverLine(win, label, nowMs) {
  const isUnused = win?.remaining === 100 && !win?.reset;
  const cd = isUnused ? {text: "未使用", expired: false} : formatCompactCountdown(win?.reset, nowMs);
  const remText = typeof win?.remaining === "number" ? `${win.remaining}${win.unit || "%"}` : "—";
  const duration = quotaDurationOrder(win);
  const diffSec = Math.floor((Date.parse(win?.reset) - nowMs) / 1000);
  let resetParts = null;
  if (duration < 2 && diffSec > 0) {
    const reset = new Date(win.reset);
    const pad = value => String(value).padStart(2, "0");
    resetParts = {
      first: duration === 0 ? [Math.floor(diffSec / 3600), "h"] : [Math.floor(diffSec / 86400), "d"],
      second: duration === 0 ? [Math.floor(diffSec % 3600 / 60), "min"] : [Math.floor(diffSec % 86400 / 3600), "h"],
      date: `${pad(reset.getMonth() + 1)}/${pad(reset.getDate())}`,
      time: `${pad(reset.getHours())}:${pad(reset.getMinutes())}`,
    };
  }
  return {label, remText, resetText: cd.text, resetParts, expired: cd.expired, unused: isUnused};
}

function classifyQuotaGroup(win) {
  const raw = String(win?.key || win?.label || "");
  if (/gemini/i.test(raw)) return {id: "gemini", title: "Gemini", order: 0};
  if (/(^|[-_/\s])3p([-_/\s]|$)|third|三方/i.test(raw)) return {id: "3p", title: "三方", order: 1};
  return {id: "default", title: "", order: 2};
}

function quotaDurationOrder(win) {
  const raw = String(win?.key || win?.label || "");
  if (win?.window_minutes === 300 || /5h|300\s*分钟/i.test(raw)) return 0;
  if (win?.window_minutes === 10080 || /7d|weekly|week|10080\s*分钟|周/i.test(raw)) return 1;
  return 2;
}

function formatQuotaWindowLabel(win, group, multiGroup) {
  const raw = String(win?.key || win?.label || "");
  const is5h = win?.window_minutes === 300 || /5h|300\s*分钟/i.test(raw);
  const isWeekly = win?.window_minutes === 10080 || /7d|weekly|week|10080\s*分钟|周/i.test(raw);
  if (multiGroup && group.title) {
    if (is5h) return `${group.title} 5h 额度`;
    if (isWeekly) return `${group.title} 7d 额度`;
    return `${group.title} ${win?.label || win?.key || "窗口"}`;
  }
  if (is5h) return "5h 额度";
  if (isWeekly) return "7d 额度";
  return win?.label || win?.key || "窗口";
}

const AGENT_ACTIVE_RUN_GROUPS = [
  {id: "execution", label: "执行中", className: "is-execution"},
  {id: "planning", label: "规划中", className: "is-planning"},
  {id: "unknown", label: "未知", className: "is-unknown"},
];

function classifyAgentActiveRun(run) {
  if (run?.result === "unknown") return "unknown";
  return run?.stage === "planning" ? "planning" : "execution";
}

function activeRunTaskTitle(taskId, projectId) {
  if (typeof tk === "undefined" || !projectId) return "";
  const task = tk.tasks?.find(item => item.id === taskId && item.project_id === projectId);
  return task?.title || "";
}

const AGENT_TASK_STATUS_LABELS = {
  "in-progress": "执行中", queued: "已派发", planning: "规划中", review: "待审核", done: "已完成",
  blocked: "阻塞", draft: "待确认", approved: "待执行", todo: "待规划", closed: "已放弃",
  archived: "存档", missing: "任务卡缺失",
};
function agentTaskStatusLabel(status) {
  if (typeof taskLabels !== "undefined" && taskLabels[status]) return taskLabels[status];
  return AGENT_TASK_STATUS_LABELS[status] || status || "未知";
}

// Each task in a run keeps its own live card status; older payloads only carry ids + task_statuses.
function agentRunTaskItems(run, projectId) {
  const items = Array.isArray(run.task_items) ? run.task_items : null;
  if (items && items.length) {
    return items.map(item => {
      const id = String(item.id || "");
      return {id, title: item.title || activeRunTaskTitle(id, projectId), status: String(item.status || "")};
    });
  }
  const taskIds = Array.isArray(run.tasks) ? run.tasks.map(String) : [];
  const statusById = new Map((Array.isArray(run.task_statuses) ? run.task_statuses : [])
    .map(item => [String(item.id), String(item.status || "")]));
  return taskIds.map(id => ({id, title: activeRunTaskTitle(id, projectId), status: statusById.get(id) || ""}));
}

function agentRunDefaultStatus(run) {
  return run?.stage === "planning" ? "planning" : "in-progress";
}

function agentRunTaskEntries(run, projectId) {
  const items = agentRunTaskItems(run, projectId);
  if (items.length) return items.map(item => ({...item, status: item.status || agentRunDefaultStatus(run)}));
  return [{id: String(run.id || ""), title: "", status: agentRunDefaultStatus(run), fallback: true}];
}

function agentRunCounts(runs) {
  const counts = {planning: 0, execution: 0, unknown: 0};
  for (const run of runs) counts[classifyAgentActiveRun(run)]++;
  return counts;
}

function agentRunProject(run) {
  const registered = typeof tk !== "undefined" ? tk.projects?.find(p => p.id === run.project || p.path === run.cwd) : null;
  return {name: registered?.name || (run.cwd || run.project || "").split(/[\\/]/).filter(Boolean).pop() || "未知项目",
    id: registered?.id || run.project};
}

function makeAgentJobStatusBadge(status) {
  const key = status || "missing";
  const shortLabels = {
    todo: "拟", planning: "规", draft: "确", approved: "候", queued: "派", "in-progress": "执",
    blocked: "阻", review: "审", done: "完", closed: "弃", archived: "档", missing: "缺",
  };
  const known = Object.hasOwn(shortLabels, key);
  return el("span", {
    class: "agent-stats-job-status task-" + (known ? key : "unknown") + (key === "missing" ? " is-missing" : ""),
    title: "任务状态：" + (known ? agentTaskStatusLabel(key) : `未知（${key}）`),
  }, known ? shortLabels[key] : "未");
}

function renderAgentActiveRunPack(run, project, projectId, open, agentId) {
  const entries = agentRunTaskEntries(run, projectId);
  const jobs = entries.map(entry => ({...entry, status: entry.status || agentRunDefaultStatus(run)}));
  const multi = jobs.length > 1;
  const fullText = jobs.map(job => [job.status ? "[" + agentTaskStatusLabel(job.status) + "]" : "", job.id, job.title]
    .filter(Boolean).join(" ")).join("\n") || String(run.id || "");
  const started = formatLocalMonthDayTime(run.started);
  const jobNodes = jobs.map((job, index) => el("span", {
    class: "agent-stats-run-job" + (index > 0 ? " is-extra" : "") + (job.fallback ? " is-fallback" : ""),
    "data-task": job.id,
    "data-status": job.status,
    title: [agentTaskStatusLabel(job.status), job.id, job.title, project, started].filter(Boolean).join(" · "),
  },
    makeAgentJobStatusBadge(job.status),
    el("span", {class: "agent-stats-run-job-id"}, job.id),
    el("span", {class: "agent-stats-run-job-title"}, job.title),
    el("span", {class: "agent-stats-run-meta"}, project),
    el("span", {class: "agent-stats-run-time"}, started),
    multi && index === 0 ? el("span", {class: "agent-stats-run-more"}, `+${jobs.length - 1}`) : null));
  const pack = el("button", {
    type: "button",
    class: "agent-stats-run-item agent-stats-run-pack",
    "data-run": run.id,
    title: fullText,
  }, el("span", {class: "agent-stats-run-jobs"}, jobNodes));
  pack.addEventListener("click", () => open(run.id));
  pack.addEventListener("contextmenu", event => {
    clearTimeout(agentStatsPopoverTimer);
    showCLIRunStopMenu(event, {...run, agent: run.agent || agentId});
    document.querySelector(".context-menu")?.classList.add("agent-run-stop-menu");
  });
  return pack;
}

function renderAgentActiveRuns(agent, collapsed = false) {
  const runs = agent.active_runs || [];
  const {planning, execution, unknown} = agentRunCounts(runs);
  const open = runId => {
    closeAgentStatsPopover();
    openCLIRuns(agent.id, runId);
  };
  const history = el("button", {type: "button", class: "agent-stats-run-history"}, "查看运行记录…");
  history.addEventListener("click", () => open(null));
  const toggle = el("button", {type: "button", class: "agent-stats-run-history agent-stats-run-toggle",
    "aria-expanded": String(!collapsed)}, collapsed ? "全部展开" : "全部折叠");
  toggle.addEventListener("click", () => {
    const panel = toggle.closest(".agent-stats-run-panel");
    const folded = panel.classList.toggle("is-collapsed");
    toggle.textContent = folded ? "全部展开" : "全部折叠";
    toggle.setAttribute("aria-expanded", String(!folded));
  });
  const buckets = new Map(AGENT_ACTIVE_RUN_GROUPS.map(group => [group.id, []]));
  for (const run of runs) buckets.get(classifyAgentActiveRun(run)).push(run);
  const groupNodes = AGENT_ACTIVE_RUN_GROUPS
    .map(group => ({...group, runs: buckets.get(group.id)}))
    .filter(group => group.runs.length)
    .map(group => el("section", {
      class: `agent-stats-run-group ${group.className}`,
      "data-group": group.id,
      "aria-label": `${group.label} ${group.runs.length}`,
    },
    el("div", {class: "agent-stats-run-group-head"},
      el("span", {class: "agent-stats-run-group-dot", "aria-hidden": "true"}),
      el("span", {class: "agent-stats-run-group-name"}, group.label),
      el("span", {class: "agent-stats-run-group-count"}, String(group.runs.length))),
    el("div", {class: "agent-stats-run-list"}, group.runs.map(run => {
      const project = agentRunProject(run);
      return renderAgentActiveRunPack(run, project.name, project.id, open, agent.id);
    }))));
  return el("section", {class: "agent-stats-run-panel" + (collapsed ? " is-collapsed" : "")},
    el("div", {class: "agent-stats-run-head"},
      el("div", {class: "agent-stats-run-title"},
        el("strong", {}, `CLI 运行中 (${planning + execution})` + (unknown ? ` · 未知 ${unknown}` : ""))),
      runs.length ? toggle : null, history),
    groupNodes.length
      ? el("div", {class: "agent-stats-run-groups"}, groupNodes)
      : el("p", {class: "agent-stats-pop-note"}, "暂无进行中任务"));
}

function openAgentStatsPopover(anchor, agent, focusWin = null, update = false) {
  const existing = update ? agentStatsPopover : null;
  if (existing && document.querySelector(".agent-run-stop-menu")) return;
  if (!existing) closeAgentStatsPopover();
  agentStatsPopoverHost = anchor.closest(".agent-stats");
  const nowMs = Date.now();
  const quota = agent.quota || {};
  const circular = Boolean(anchor.querySelector(".agent-stats-circle"));
  const windows = [...(quota.windows || [])];
  if (circular) {
    const {fiveHour, weekly} = pickDualWindows(windows);
    const weeklyOnly = Boolean(weekly && !fiveHour);
    if (!weeklyOnly) {
      if (!fiveHour) windows.push({window_minutes: 300});
      if (!weekly) windows.push({window_minutes: 10080});
    }
  }
  const lines = [];

  const groupMap = new Map();
  for (const w of windows) {
    const group = classifyQuotaGroup(w);
    if (!groupMap.has(group.id)) groupMap.set(group.id, {group, items: []});
    groupMap.get(group.id).items.push(w);
  }
  const groups = [...groupMap.values()].sort((a, b) => a.group.order - b.group.order);
  const multiGroup = groups.length > 1;

  groups.forEach((bucket, groupIndex) => {
    if (groupIndex > 0) {
      lines.push(el("hr", {class: "agent-stats-pop-divider", "aria-hidden": "true"}));
    }
    const sorted = [...bucket.items].sort((a, b) => {
      const da = quotaDurationOrder(a);
      const db = quotaDurationOrder(b);
      if (da !== db) return da - db;
      return (a.window_minutes || Infinity) - (b.window_minutes || Infinity);
    });
    for (const w of sorted) {
      const label = formatQuotaWindowLabel(w, bucket.group, multiGroup);
      const info = formatWindowHoverLine(w, label, nowMs);
      if (circular && !Number.isFinite(w.remaining)) info.remText = "暂无数据";
      const isFocused = Boolean(focusWin && w === focusWin.win);
      lines.push(el("div", {class: isFocused ? "agent-stats-pop-primary" : "agent-stats-pop-row"},
        el("span", {class: "agent-stats-pop-label"}, info.label),
        isFocused
          ? el("strong", {class: "agent-stats-pop-val"}, info.remText)
          : el("span", {class: "agent-stats-pop-val"}, info.remText),
        el("span", {
          class: "agent-stats-pop-reset" + (info.resetParts ? " has-parts" : "") + (info.expired ? " is-expired" : "") + (info.unused ? " is-unused" : ""),
        }, info.resetParts ? [
          ...[info.resetParts.first, info.resetParts.second].map(([value, unit]) =>
            el("span", {class: "agent-stats-pop-countdown"},
              el("span", {class: "agent-stats-pop-number"}, value === 0 && unit === "h" ? "\u00a0" : String(value)),
              el("span", {class: "agent-stats-pop-unit"}, value === 0 && unit === "h" ? "\u00a0" : unit))),
          el("span", {class: "agent-stats-pop-date"}, info.resetParts.date),
          el("span", {class: "agent-stats-pop-time"}, info.resetParts.time),
        ] : info.resetText)));
    }
  });

  const unsupported = quota.status === "unsupported";
  const refreshing = agentStatsRefreshingIds.has(agent.id) || agentStatsAllRefreshing || quota.status === "loading";
  const refreshInfo = agentStatsRefreshInfo.get(agent.id);
  const reasonText = quota.reason && !["未开启", "未手动开启"].includes(quota.reason) ? quota.reason : "";
  let statusText;
  if (refreshing && !quota.paused) statusText = refreshInfo?.popNote || "正在查询额度…";
  else if (quota.stale) statusText = (quota.reason || "快照已过期") + " · 显示旧结果";
  else if (!agent.enabled) statusText = (reasonText ? reasonText + " · " : "未开启 · ") + "点击圆点开启 · 右键更多操作";
  else if (unsupported) statusText = "当前 CLI 为按量计费或暂不提供订阅额度查询";
  else if (agent.state !== "available") statusText = (agent.state_reason || "连接异常") + " · 双击刷新 · 右键更多操作";
  else statusText = quota.status !== "ready" ? (quota.reason || "尚未查询额度") + " · 双击刷新 · 右键更多操作" : "双击刷新 · 右键更多操作";
  const stopAvailable = canStopQuota(agent);
  const statusRow = statusText || stopAvailable ? el("div", {class: "agent-stats-pop-status"},
    statusText ? el("div", {class: "agent-stats-pop-note"}, statusText) : null,
    stopAvailable ? el("button", {
      type: "button",
      class: "agent-stats-pop-stop",
      onclick: event => {
        event.stopPropagation();
        stopQuota(agent);
      },
    }, "停止查询") : null) : null;

  const pop = el("div", {
    class: "agent-stats-popover",
    role: "region",
    "aria-label": agent.name + " Agent 详情",
    "data-agent": agent.id,
  },
  el("section", {class: "agent-stats-quota-panel"},
  el("div", {class: "agent-stats-pop-head"},
    agentStatsIcon(agent),
    el("strong", {}, agent.name),
    quota.updated ? el("span", {class: "agent-stats-pop-updated"}, "更新 " + formatLocalMonthDayTime(quota.updated)) : null),
  statusRow,
  lines.length ? el("div", {class: "agent-stats-pop-list"}, lines) : null), renderAgentActiveRuns(agent, existing?.querySelector(".agent-stats-run-panel")?.classList.contains("is-collapsed")));

  pop.addEventListener("mouseenter", () => clearTimeout(agentStatsPopoverTimer));
  pop.addEventListener("focusin", () => clearTimeout(agentStatsPopoverTimer));
  pop.addEventListener("mouseleave", () => {
    agentStatsPopoverTimer = setTimeout(closeAgentStatsPopover, 120);
  });
  if (existing) {
    const focusedRun = existing.querySelector(".agent-stats-run-pack:focus")?.dataset.run;
    const scrollTop = existing.querySelector(".agent-stats-run-groups")?.scrollTop || 0;
    existing.replaceChildren(...pop.children);
    const packs = () => [...existing.querySelectorAll(".agent-stats-run-pack")];
    const groups = existing.querySelector(".agent-stats-run-groups");
    if (groups) groups.scrollTop = scrollTop;
    if (focusedRun != null) {
      packs().find(pack => pack.dataset.run === focusedRun)?.focus({preventScroll: true});
    }
  } else {
    document.body.append(pop);
    agentStatsPopover = pop;
  }

  const rect = anchor.getBoundingClientRect();
  const popRect = agentStatsPopover.getBoundingClientRect();
  let left = rect.right + 8;
  if (left + popRect.width > window.innerWidth - 10) {
    left = Math.max(10, rect.left - popRect.width - 8);
  }
  if (left < 10) left = Math.max(10, (window.innerWidth - popRect.width) / 2);
  let top = rect.top - 4;
  if (top + popRect.height > window.innerHeight - 10) {
    top = Math.max(10, window.innerHeight - popRect.height - 10);
  }
  agentStatsPopover.style.left = `${Math.round(left)}px`;
  agentStatsPopover.style.top = `${Math.round(top)}px`;
}

function agentStatsIcon(agent) {
  const svgNS = "http://www.w3.org/2000/svg";
  const wrap = el("span", {class: "agent-stats-icon", role: "img", "aria-label": agent.name, title: agent.name});
  if (["codex", "claude", "antigravity"].includes(agent.id)) {
    wrap.append(el("img", {src: `/static/agent-icons/${agent.id}.${agent.id === "antigravity" ? "svg" : "png"}`, alt: ""}));
    return wrap;
  }
  const abbr = (agent.name || agent.id || "?").trim().slice(0, 2).toUpperCase();
  wrap.classList.add("is-monogram");
  wrap.textContent = abbr;
  return wrap;
}

function pickDualWindows(windows) {
  const list = windows || [];
  const is5h = w => w.window_minutes === 300 || /5h|300\s*分钟/i.test(w.key || w.label || "");
  const isWeekly = w => w.window_minutes === 10080 || /weekly|week|10080\s*分钟|周/i.test(w.key || w.label || "");
  const isGemini = w => /gemini/i.test(w.key || w.label || "");
  const fiveHour = list.find(w => is5h(w) && isGemini(w)) || list.find(is5h) || null;
  const weekly = list.find(w => isWeekly(w) && isGemini(w)) || list.find(isWeekly) || null;
  return {fiveHour, weekly};
}

function barToneClass(remaining, isWeekly = false) {
  if (typeof remaining !== "number") return "is-muted";
  if (remaining <= 15) return "is-danger";
  if (remaining <= 30) return "is-warn";
  return remaining >= 100 ? "is-full" : "is-good";
}

function createStatusDot(agent) {
  const isBusy = agentStatsRefreshingIds.has(agent.id) || agentStatsAllRefreshing;
  if (!agent.enabled) {
    const dot = el("button", {
      type: "button",
      role: "switch",
      "aria-checked": "false",
      class: "agent-stats-dot is-off",
      title: "未开启 · 点击开启",
      "aria-label": `开启 ${agent.name}`,
    });
    dot.disabled = isBusy;
    dot.addEventListener("click", event => {
      event.stopPropagation();
      enableAgentFromStats(agent);
    });
    return dot;
  }
  if (agent.state !== "available") {
    const reason = agent.state_reason || "连接失败";
    const dot = el("button", {
      type: "button",
      class: "agent-stats-dot is-error",
      title: `${reason} · 点击重试`,
      "aria-label": `重试连接 ${agent.name}`,
    });
    dot.disabled = isBusy;
    dot.addEventListener("click", event => {
      event.stopPropagation();
      enableAgentFromStats(agent);
    });
    return dot;
  }
  const dot = el("button", {
    type: "button",
    role: "switch",
    "aria-checked": "true",
    class: "agent-stats-dot is-on",
    title: "已开启 · 点击关闭",
    "aria-label": `关闭 ${agent.name}`,
  });
  dot.disabled = isBusy;
  dot.addEventListener("click", event => {
    event.stopPropagation();
    disableAgentFromStats(agent);
  });
  return dot;
}

function renderDualBarLine(agent, win, label, isWeekly, nowMs) {
  const hasWin = Boolean(win);
  const cd = hasWin ? formatCompactCountdown(win.reset, nowMs) : null;
  const hasVal = hasWin && typeof win.remaining === "number";
  const pct = hasVal ? Math.max(0, Math.min(100, win.remaining)) : 0;
  const pctText = hasVal ? `${Math.round(win.remaining)}%` : "—";
  const tone = barToneClass(hasVal ? win.remaining : null, isWeekly);
  const row = el("div", {
    class: "agent-stats-dual-line" + (hasWin ? "" : " is-empty"),
    tabindex: hasWin ? "0" : null,
    "aria-label": hasWin ? `${agent.name} ${label} ${pctText} ${cd.text}` : `${agent.name} ${label} 暂无数据`,
  },
  el("div", {
    class: "agent-stats-track",
    role: "progressbar",
    "aria-valuemin": "0",
    "aria-valuemax": "100",
    "aria-valuenow": hasVal ? String(pct) : "",
    "aria-label": `${agent.name} ${label} 剩余 ${pctText}`,
  },
  el("div", {class: `agent-stats-fill ${tone}`, style: `width: ${pct}%`})),
  el("span", {class: `agent-stats-pct ${tone}`}, pctText));

  return row;
}

function renderQuotaCircle(agent, fiveHour, weekly, showValues) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 64 64");
  svg.setAttribute("aria-hidden", "true");
  const weeklyOnly = Boolean(weekly && !fiveHour);
  const weeklyArc = "M3.351 36.5 A29 29 0 0 0 60.649 36.5";
  const weeklyFullArc = "M3.351 36.5 A29 29 0 0 0 60.649 27.5 A29 29 0 0 0 3.351 36.5";
  const labels = (weeklyOnly
    ? [[weekly, "7 天", weeklyFullArc]]
    : [
      [fiveHour, "5 小时", "M3.351 27.5 A29 29 0 0 1 60.649 27.5"],
      [weekly, "7 天", weeklyArc],
    ]).map(([win, label, d]) => {
    const known = Number.isFinite(win?.remaining);
    const pct = known ? Math.max(0, Math.min(100, win.remaining)) : 0;
    const tone = barToneClass(known ? win.remaining : null);
    const track = document.createElementNS(svgNS, "path");
    track.setAttribute("d", d);
    track.setAttribute("class", "agent-stats-arc-track");
    svg.append(track);
    if (pct > 0) {
      const fill = document.createElementNS(svgNS, "path");
      fill.setAttribute("d", d);
      fill.setAttribute("class", `agent-stats-arc-fill ${tone}`);
      fill.setAttribute("pathLength", "100");
      fill.setAttribute("stroke-dasharray", `${pct} 100`);
      svg.append(fill);
    }
    return label + " " + (known ? win.remaining + "%" : "暂无数据");
  });
  const renderValue = win => el("span", {
    class: "agent-stats-circle-value " + barToneClass(win?.remaining),
    "aria-hidden": "true",
  }, showValues && Number.isFinite(win?.remaining) ? Math.round(win.remaining) + "%" : "");
  return el("div", {class: "agent-stats-circle" + (weeklyOnly ? " is-weekly-only" : ""), tabindex: "0", role: "img", "aria-label": `${agent.name}, ${labels.join(", ")}`},
    renderValue(weeklyOnly ? null : fiveHour),
    el("div", {class: "agent-stats-ring"}, svg, agentStatsIcon(agent)),
    renderValue(weekly));
}

function shortQuotaReason(raw, fallback = "查询失败") {
  const text = String(raw || "").trim();
  if (!text) return fallback;
  if (/重置/.test(text)) return "已重置";
  if (/过期/.test(text)) return "已过期";
  if (/超时|timeout|timed out/i.test(text)) return "查询超时";
  if (/登录|sign.?in|login|auth/i.test(text)) return "需登录";
  if (/连接|network|eof|refused|unavailable/i.test(text)) return "连接异常";
  if (/未手动开启|未开启/.test(text)) return "未开启";
  if (/失败|error|fail/i.test(text)) return "查询失败";
  return text.length <= 5 ? text : fallback;
}

async function openAgentTerminalFromStats(agent, cwd = null) {
  try {
    const body = cwd ? {cwd} : {};
    await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/open-terminal", "POST", body);
    toast("已启动 " + agent.name + " 终端", "success");
  } catch (error) {
    toast("启动终端失败：" + error.message, "error");
  }
}

function agentPaneActiveEntries() {
  const entries = [];
  for (const agent of agentStatsData?.agents || []) {
    for (const run of agent.active_runs || []) {
      if (run.result !== "running") continue;
      const stageText = run.stage === "planning" ? "规划" : "执行";
      const agentName = agent.name || run.agent;
      const items = Array.isArray(run.task_items) && run.task_items.length
        ? run.task_items.map(item => ({id: String(item.id || ""), title: item.title || "", status: item.status || ""}))
        : (Array.isArray(run.tasks) ? run.tasks : []).map(id => ({id: String(id), title: "", status: ""}));
      if (!items.length) items.push({id: String(run.id || "").slice(0, 8), title: "", status: ""});
      for (const item of items) entries.push({agent, run, agentName, stageText, ...item});
    }
  } else {
    body = el("p", {class: "agent-stats-card-note"}, quota.reason || "尚未查询额度");
  }
  return entries;
}

function agentSupportsQuota(agent) {
  if (!agent) return false;
  if (typeof agent.supports_quota === "boolean") return agent.supports_quota;
  return Boolean(agent.quota && !["unsupported", "inactive", "missing"].includes(agent.quota.status));
}

async function setAgentQuotaAutoRefresh(agent) {
  const next = agent.quota_auto_refresh === false;
  const result = await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/quota-auto-refresh",
    "PUT", {enabled: next});
  const applied = typeof result?.quota_auto_refresh === "boolean" ? result.quota_auto_refresh
    : typeof result?.enabled === "boolean" ? result.enabled : next;
  const patch = item => item.id === agent.id ? {...item, quota_auto_refresh: applied} : item;
  if (agentStatsData?.agents) {
    agentStatsData = {...agentStatsData, agents: agentStatsData.agents.map(patch)};
  }
  if (typeof agentCLISettings !== "undefined" && agentCLISettings?.agents) {
    agentCLISettings.agents = agentCLISettings.agents.map(patch);
  }
  drawAgentStats();
  if (typeof view !== "undefined" && view === "agent-config" && typeof renderAgentCLI === "function") renderAgentCLI();
  toast(`已${applied ? "开启" : "关闭"} ${agent.name || agent.id} 自动刷新额度`, "success");
  return applied;
}

function agentPaneContextMenu(event) {
  closeAgentStatsPopover();
  const entries = agentPaneActiveEntries();
  const quotaAgents = (agentStatsData?.agents || []).filter(agentSupportsQuota);
  const items = [
    entries.length
      ? {label: `查看全部运行中任务（${entries.length}）…`, run: () => openCLIRuns(null)}
      : {label: "查看全部 CLI 运行记录…", run: () => openCLIRuns(null)},
  ];
  if (entries.length) {
    items.push({
      label: `当前进行中 (${entries.length})`,
      children: () => agentPaneActiveEntries().map(entry => ({
        label: `${entry.agentName} · ${entry.stageText} · ${entry.id}${entry.title ? " " + entry.title : ""}`,
        title: [entry.agentName, entry.stageText, entry.id, entry.title,
          entry.status ? agentTaskStatusLabel(entry.status) : ""].filter(Boolean).join(" · "),
        run: () => openCLIRuns(entry.run.agent, entry.run.id),
      })),
    });
  }
  if (quotaAgents.length) {
    items.push({
      label: "自动刷新额度",
      children: () => (agentStatsData?.agents || []).filter(agentSupportsQuota).map(agent => {
        const checked = agent.quota_auto_refresh !== false;
        return {
          label: agent.name || agent.id,
          checked,
          badge: checked ? "✓" : "",
          run: () => action(null, () => setAgentQuotaAutoRefresh(agent)),
        };
      }),
    });
  }
  items.push(
    "-",
    {label: agentStatsAllRefreshing ? "正在刷新全部额度…" : "刷新全部额度", disabled: agentStatsAllRefreshing,
      run: () => loadAgentStats(true)},
    {label: "打开配置 → CLI", run: () => { if (typeof switchView === "function") switchView("agent-config"); }},
  );
  showContextMenu(event, items);
  document.querySelector(".context-menu")?.classList.add("agent-stats-menu");
}

function bindAgentPaneContextMenu(host) {
  if (!host || host.dataset.paneMenuBound) return;
  host.dataset.paneMenuBound = "1";
  host.addEventListener("contextmenu", event => {
    if (event.target.closest(".agent-stats-row")) return;
    agentPaneContextMenu(event);
  });
}

function agentRowContextMenu(event, agent) {
  event.stopPropagation();
  closeAgentStatsPopover();
  const {planning, execution} = agentRunCounts(agent.active_runs || []);
  const runningCount = planning + execution;
  const runLabel = runningCount > 0
    ? `查看运行中 CLI 进程 (${runningCount})…`
    : "查看运行中 CLI 进程…";
  const unsupported = agent.quota?.status === "unsupported";
  const items = [];
  if (canStopQuota(agent)) {
    items.push({label: "停止查询额度", run: () => stopQuota(agent)});
  }
  if (!unsupported) {
    items.push({label: `刷新 ${agent.name} 额度`, run: () => loadAgentStats(true, agent)});
  }
  items.push(
    ...(!agent.enabled ? [{label: `开启 ${agent.name}`, run: () => enableAgentFromStats(agent)}] : []),
    "-",
    {label: runLabel, run: () => openCLIRuns(agent.id)},
    {label: `启动 ${agent.name} 终端`, run: () => openAgentTerminalFromStats(agent)},
    ...(agent.enabled ? ["-", {label: `关闭 ${agent.name}`, danger: true, run: () => disableAgentFromStats(agent)}] : []),
  );
  showContextMenu(event, items);
  document.querySelector(".context-menu")?.classList.add("agent-stats-menu");
}

function renderAgentRow(agent, nowMs, circular = false) {
  const quota = agent.quota || {};
  const status = quota.status;
  const refreshInfo = agentStatsRefreshInfo.get(agent.id);
  const rowRefreshing = !quota.paused && (agentStatsRefreshingIds.has(agent.id) || agentStatsAllRefreshing || status === "loading");
  const isPending = !quota.paused && (rowRefreshing || status === "probing");
  const {fiveHour, weekly} = pickDualWindows(quota.windows);
  const ready = Boolean(fiveHour || weekly);
  const weeklyOnly = Boolean(weekly && !fiveHour);

  const idCell = el("div", {class: "agent-stats-row-id"},
    circular ? null : agentStatsIcon(agent),
    createStatusDot(agent));

  let barsCell;
  if (!ready && isPending && !quota.paused) {
    const label = rowRefreshing ? (refreshInfo?.rowLabel || "查询中…") : "检测中…";
    barsCell = el("div", {class: "agent-stats-row-status is-loading"},
      createSpinner("正在查询额度"),
      el("span", {class: "agent-stats-row-msg"}, label));
  } else if (ready) {
    // Always show already-fetched 5h/weekly quota bars even if CLI dispatch switch is off (gray dot lets user enable).
    barsCell = el("div", {class: "agent-stats-dual-bars" + (rowRefreshing || quota.stale || ["expired", "failed", "loading"].includes(status) ? " is-stale" : ""), title: quota.reason || ""},
      weeklyOnly
        ? renderDualBarLine(agent, weekly, "1 周额度", true, nowMs)
        : [
          renderDualBarLine(agent, fiveHour, "5h 额度", false, nowMs),
          renderDualBarLine(agent, weekly, "1 周额度", true, nowMs),
        ]);
  } else if (quota.paused) {
    barsCell = el("div", {class: "agent-stats-row-status is-off"},
      el("span", {class: "agent-stats-row-msg"}, "已停止"));
  } else if (status === "unsupported") {
    barsCell = el("div", {class: "agent-stats-row-status is-unsupported"},
      el("span", {class: "agent-stats-row-msg"}, "无额度"));
  } else if (status === "disabled") {
    barsCell = el("div", {class: "agent-stats-row-status is-off"},
      el("span", {class: "agent-stats-row-msg"}, "未开启"));
  } else if (status === "pending" || status === "inactive") {
    barsCell = el("div", {class: "agent-stats-row-status is-off"},
      el("span", {class: "agent-stats-row-msg"}, "未查询"));
  } else if (status === "expired") {
    const fullReason = quota.reason || "额度快照已过期，请刷新";
    const shortLabel = shortQuotaReason(fullReason, "已过期");
    barsCell = el("div", {class: "agent-stats-row-status is-expired"},
      el("span", {class: "agent-stats-row-msg"}, shortLabel));
  } else {
    const fullReason = quota.reason || agent.state_reason || "查询失败";
    const shortLabel = shortQuotaReason(fullReason, "查询失败");
    barsCell = el("div", {class: "agent-stats-row-status is-failed"},
      el("span", {class: "agent-stats-row-msg"}, shortLabel));
  }

  const rowAttrs = {
    class: "agent-stats-row"
      + (!agent.enabled ? " is-off" : "")
      + (agent.state !== "available" && agent.enabled ? " is-error" : ""),
    "data-agent": agent.id,
    tabindex: "0",
    "aria-label": `${agent.name} 剩余 ${pctText}`,
  };
  const {planning, execution} = agentRunCounts(agent.active_runs || []);
  const counts = el("button", {
    type: "button",
    class: "agent-stats-counts",
    title: `${agent.name} · 规划中 ${planning} · 执行中 ${execution} · 查看 CLI 进程与日志`,
    "aria-label": `${agent.name} 规划中 ${planning}，执行中 ${execution}，查看 CLI 进程与日志`,
    onclick: event => {
      event.stopPropagation();
      closeAgentStatsPopover();
      openCLIRuns(agent.id);
    },
  },
  el("span", {class: "agent-stats-count is-planning" + (planning > 0 ? " is-active" : "")}, circular ? "规划" : "规", el("strong", {}, String(planning))),
  el("span", {class: "agent-stats-count is-execution" + (execution > 0 ? " is-active" : "")}, circular ? "执行" : "执", el("strong", {}, String(execution))));
  let quotaSpinner = null;
  if (ready && isPending) {
    quotaSpinner = createSpinner("正在查询额度");
    quotaSpinner.classList.add("agent-stats-quota-spinner");
  }
  if (circular) {
    const stale = ready && (quota.stale || ["expired", "failed", "loading"].includes(status));
    const note = quota.paused ? "已停止" : isPending ? "查询中…" :
      status === "failed" ? "失败·旧快照" : stale ? "旧快照" : "";
    const circle = renderQuotaCircle(agent, fiveHour, weekly, status !== "failed" && status !== "disabled");
    if (stale) circle.classList.add("is-stale");
    barsCell = el("div", {class: "agent-stats-circle-content", title: quota.reason || ""},
      circle, ready ? el("div", {class: "agent-stats-row-status"},
        el("span", {class: "agent-stats-row-msg"}, note)) : barsCell);
  }
  const quotaCell = el("div", {class: "agent-stats-quota"}, barsCell, quotaSpinner);
  const row = el("li", rowAttrs, idCell, quotaCell, counts);

  row.addEventListener("dblclick", event => {
    if (event.target.closest(".agent-stats-dot, .agent-stats-dot-wrap, button")) return;
    event.preventDefault();
    closeAgentStatsPopover();
    loadAgentStats(true, agent);
  });
  row.addEventListener("contextmenu", event => {
    event.stopPropagation();
    agentRowContextMenu(event, agent);
  });
  {
    row.addEventListener("mouseenter", () => openAgentStatsPopover(row, agent, null));
    row.addEventListener("focusin", () => openAgentStatsPopover(row, agent, null));
    row.addEventListener("focusout", () => {
      agentStatsPopoverTimer = setTimeout(closeAgentStatsPopover, 180);
    });
    row.addEventListener("mouseleave", () => {
      agentStatsPopoverTimer = setTimeout(closeAgentStatsPopover, 180);
    });
  }
  return row;
}

function drawAgentStats() {
  const hosts = [$("agent-stats-home"), $("agent-stats-board")].filter(Boolean);
  const allAgents = agentStatsData?.agents || [];
  const activeAgents = allAgents.filter(agent => agent.active === true || (agent.active === undefined && agent.visible));
  const empty = Array.isArray(agentStatsData?.agents) && !agentStatsError && !activeAgents.length;
  for (const host of hosts) {
    host.hidden = empty || (host.id === "agent-stats-home" && view !== "home");
  }
  const signature = JSON.stringify([
    agentStatsData,
    agentStatsError,
    agentStatsAllRefreshing,
    [...agentStatsRefreshingIds].sort(),
    [...agentStatsRefreshInfo.entries()].sort((a, b) => a[0].localeCompare(b[0])),
  ]);
  if (signature === agentStatsSignature) return;
  agentStatsSignature = signature;

  if (empty) {
    closeAgentStatsPopover();
    if (document.querySelector(".agent-stats-menu, .agent-run-stop-menu")) closeContextMenu();
    for (const host of hosts) host.replaceChildren();
    return;
  }

  const nowMs = Date.now();
  const hoveredAgent = agentStatsPopover?.dataset.agent;
  const hoveredHost = agentStatsPopoverHost;
  for (const host of hosts) {
    bindAgentPaneContextMenu(host);
    const refresh = createRefreshIconButton();
    const header = el("header", {class: "agent-stats-head"},
      el("h2", {}, "Agents"),
      el("div", {class: "agent-stats-head-actions"}, refresh));

    const parts = [header];
    if (agentStatsError) parts.push(el("p", {role: "status", class: "agent-stats-error"}, agentStatsError));
    if (!agentStatsData) {
      if (!agentStatsError) {
        parts.push(el("div", {class: "agent-stats-loading"},
          createSpinner("正在加载额度"),
          el("span", {}, "加载中…")));
      }
    } else if (activeAgents.length) {
      parts.push(el("ul", {class: "agent-stats-list"}, activeAgents.map(agent => renderAgentRow(agent, nowMs, host.id === "agent-stats-home"))));
    } else {
      parts.push(el("p", {class: "agent-stats-scope"}, "暂无活动 Agent"));
    }

    const refreshFocused = host.contains(document.activeElement) && document.activeElement.matches(".agent-stats-refresh-btn");
    host.replaceChildren(...parts);
    if (refreshFocused && !refresh.disabled) refresh.focus();
  }
  if (hoveredAgent && hoveredHost) {
    const agent = activeAgents.find(item => item.id === hoveredAgent);
    const anchor = [...hoveredHost.querySelectorAll(".agent-stats-row")].find(row => row.dataset.agent === hoveredAgent);
    if (agent && anchor && anchor.getBoundingClientRect().width) openAgentStatsPopover(anchor, agent, null, true);
    else closeAgentStatsPopover();
  }
}

function applyAgentStatsResponse(data, agentId = null) {
  if (!data) return;
  agentStatsMutationSeq++;
  agentStatsError = "";
  if (!agentId || !agentStatsData?.agents) {
    agentStatsData = data;
    drawAgentStats();
    return;
  }
  const incoming = (data.agents || []).find(item => item.id === agentId);
  if (!incoming) {
    agentStatsData = data;
  } else {
    const existing = agentStatsData.agents || [];
    const agents = existing.some(item => item.id === agentId)
      ? existing.map(item => item.id === agentId ? incoming : item)
      : [...existing, incoming];
    for (const item of data.agents || []) {
      if (!agents.some(row => row.id === item.id)) agents.push(item);
    }
    agentStatsData = {...data, agents};
  }
  drawAgentStats();
}

function clearAgentRefresh(agentId, gen) {
  if (agentStatsRefreshGen.get(agentId) !== gen || !agentStatsRefreshingIds.has(agentId)) return;
  agentStatsRefreshingIds.delete(agentId);
  agentStatsRefreshInfo.delete(agentId);
  agentStatsRequestById.delete(agentId);
  agentStatsMutationSeq++;
  drawAgentStats();
}

async function refreshAgentQuota(agent, options = {}) {
  const {automatic = false, retry = null, rowLabel = "刷新中…", popNote = "正在查询额度…"} = options;
  if (agentStatsRefreshingIds.has(agent.id)) return agentStatsRequestById.get(agent.id) || null;
  const gen = (agentStatsRefreshGen.get(agent.id) || 0) + 1;
  agentStatsRefreshGen.set(agent.id, gen);
  agentStatsRefreshingIds.add(agent.id);
  agentStatsRefreshInfo.set(agent.id, {rowLabel, popNote});
  agentStatsMutationSeq++;
  drawAgentStats();
  const request = (async () => {
    try {
      if (retry === "connection") {
        await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/enable", "POST");
        const data = await api("/agent-stats", "GET");
        if (agentStatsRefreshGen.get(agent.id) === gen) applyAgentStatsResponse(data, agent.id);
      } else {
        const endpoint = "/agent-stats/refresh-quota?agent_id=" + encodeURIComponent(agent.id) + (automatic ? "&automatic=true" : "");
        const data = await api(endpoint, "POST");
        if (agentStatsRefreshGen.get(agent.id) === gen) applyAgentStatsResponse(data, agent.id);
      }
    } catch (error) {
      if (agentStatsRefreshGen.get(agent.id) === gen) {
        const msg = String(error?.message || "");
        if (!automatic && !msg.includes("正在查询额度") && !msg.includes("409")) {
          agentStatsError = "统计更新失败 · " + msg;
          drawAgentStats();
        }
      }
    } finally {
      clearAgentRefresh(agent.id, gen);
    }
  })();
  agentStatsRequestById.set(agent.id, request);
  return request;
}

async function enableAgentFromStats(agent) {
  agentQuotaAttempts.delete(agent.id);
  if (agentStatsRefreshingIds.has(agent.id)) return agentStatsRequestById.get(agent.id) || null;
  const gen = (agentStatsRefreshGen.get(agent.id) || 0) + 1;
  agentStatsRefreshGen.set(agent.id, gen);
  agentStatsRefreshingIds.add(agent.id);
  agentStatsRefreshInfo.set(agent.id, {rowLabel: "开启中…", popNote: "正在开启…"});
  agentStatsMutationSeq++;
  drawAgentStats();
  const request = (async () => {
    try {
      const enableRes = await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/enable", "POST");
      if (agentStatsRefreshGen.get(agent.id) !== gen) return;
      if (typeof syncAgentCLISwitchState === "function") {
        syncAgentCLISwitchState(agent.id, true, enableRes?.agent || null);
      }
      const data = await api("/agent-stats", "GET");
      if (agentStatsRefreshGen.get(agent.id) !== gen) return;
      applyAgentStatsResponse(data, agent.id);
      // Only trigger a manual quota refresh if the backend isn't already loading/ready/unsupported for this agent.
      const updated = (data?.agents || []).find(item => item.id === agent.id);
      const qStatus = updated?.quota?.status;
      if (qStatus !== "loading" && qStatus !== "probing" && qStatus !== "ready" && qStatus !== "unsupported") {
        agentStatsRefreshInfo.set(agent.id, {rowLabel: "刷新中…", popNote: "正在查询额度…"});
        agentStatsMutationSeq++;
        drawAgentStats();
        const refreshed = await api("/agent-stats/refresh-quota?agent_id=" + encodeURIComponent(agent.id), "POST").catch(() => null);
        if (refreshed && agentStatsRefreshGen.get(agent.id) === gen) applyAgentStatsResponse(refreshed, agent.id);
      }
    } catch (error) {
      if (agentStatsRefreshGen.get(agent.id) === gen) {
        agentStatsError = "开启失败 · " + error.message;
        drawAgentStats();
      }
    } finally {
      clearAgentRefresh(agent.id, gen);
    }
  })();
  agentStatsRequestById.set(agent.id, request);
  return request;
}

async function confirmCloseAgent(agent) {
  try {
    const data = await api("/agent-stats", "GET");
    const current = data.agents.find(row => row.id === agent.id);
    const runs = (current?.active_runs || []).filter(run => run.result === "running");
    const tasks = runs.flatMap(run => agentRunTaskItems(run, agentRunProject(run).id));
    const message = runs.length
      ? [`正在运行 ${runs.length} 个 CLI，涉及 ${tasks.length} 项任务。`,
          "关闭将立即终止该 Agent 所有正在运行的 CLI 进程。", "",
          ...runs.map(run => {
            const project = agentRunProject(run);
            const ids = agentRunTaskItems(run, project.id).map(task => task.id);
            return [run.id, run.stage === "planning" ? "规划" : "执行", project.name, ids.join("、") || "无关联任务"].join(" · ");
          })].join("\n")
      : `确认关闭 ${agent.name}？`;
    return await askConfirm({title: `关闭 ${agent.name}`, message, confirmLabel: "关闭 Agent", danger: true});
  } catch (error) {
    toast("获取运行状态失败：" + error.message, "error");
    return false;
  }
}

function reportAgentClosed(agent, response) {
  toast(`已关闭 ${agent.name}，终止 ${response.stopped_runs || 0} 个 CLI 进程`, "success");
  if (typeof loadWorkbench === "function") loadWorkbench({background: true, refresh: true});
}

async function disableAgentFromStats(agent) {
  if (agentStatsRefreshingIds.has(agent.id) || !await confirmCloseAgent(agent)) return;
  const gen = (agentStatsRefreshGen.get(agent.id) || 0) + 1;
  agentStatsRefreshGen.set(agent.id, gen);
  agentStatsRefreshingIds.add(agent.id);
  agentStatsRefreshInfo.set(agent.id, {rowLabel: "关闭中…", popNote: "正在关闭…"});
  agentStatsMutationSeq++;
  drawAgentStats();
  const request = (async () => {
    try {
      const response = await api("/settings/agent-cli/" + encodeURIComponent(agent.id) + "/disable", "POST");
      if (agentStatsRefreshGen.get(agent.id) !== gen) return;
      reportAgentClosed(agent, response);
      if (typeof syncAgentCLISwitchState === "function") {
        syncAgentCLISwitchState(agent.id, false, {
          id: agent.id, enabled: false, state: "off", reason: "未手动开启",
        });
      }
      const data = await api("/agent-stats", "GET");
      if (agentStatsRefreshGen.get(agent.id) === gen) applyAgentStatsResponse(data, agent.id);
    } catch (error) {
      if (agentStatsRefreshGen.get(agent.id) === gen) {
        agentStatsError = "关闭失败 · " + error.message;
        drawAgentStats();
      }
    } finally {
      clearAgentRefresh(agent.id, gen);
    }
  })();
  agentStatsRequestById.set(agent.id, request);
  return request;
}

function canStopQuota(agent) {
  if (!agent || agent.quota?.paused) return false;
  return agentStatsRefreshingIds.has(agent.id) || agentStatsAllRefreshing || agent.quota?.status === "loading";
}

async function stopQuota(agent) {
  const gen = (agentStatsRefreshGen.get(agent.id) || 0) + 1;
  agentStatsRefreshGen.set(agent.id, gen);
  agentStatsRefreshingIds.delete(agent.id);
  agentStatsRefreshInfo.delete(agent.id);
  agentStatsRequestById.delete(agent.id);
  agentStatsMutationSeq++;
  drawAgentStats();
  try {
    const data = await api("/agent-stats/cancel-quota?agent_id=" + encodeURIComponent(agent.id), "POST");
    applyAgentStatsResponse(data, agent.id);
  } catch (error) {
    toast(error.message, "error");
    drawAgentStats();
  }
}

function maybeAutoRefreshExpiredQuota(data) {
  if (agentStatsAllRefreshing) return;
  if (data?.quota_refresh_mode === "manual") return;
  if (document.hidden || typeof view === "undefined" || !["home", "board"].includes(view)) return;
  const now = Date.now();
  for (const agent of data?.agents || []) {
    const visible = agent.active === true || (agent.active === undefined && agent.visible);
    if (agent.quota_auto_refresh === false) continue;
    if (agent.quota?.status === "ready") {
      agentQuotaAttempts.delete(agent.id);
      continue;
    }
    // Only failed/expired snapshots are retried; unsupported (pay-as-you-go CLI) stays neutral.
    if (!visible || agent.quota?.paused || !["failed", "expired"].includes(agent.quota?.status)) continue;
    if (agentStatsRefreshingIds.has(agent.id)) continue;
    if ((agentQuotaAttempts.get(agent.id) || 0) >= 5) continue;
    const lastAt = agentQuotaAutoRefreshAt.get(agent.id) || 0;
    if (now - lastAt < Math.min(120000, 30000 * 2 ** (agentQuotaAttempts.get(agent.id) || 0))) continue;
    agentQuotaAutoRefreshAt.set(agent.id, now);
    agentQuotaAttempts.set(agent.id, (agentQuotaAttempts.get(agent.id) || 0) + 1);
    refreshAgentQuota(agent, {automatic: true, rowLabel: "重试中…", popNote: "正在重试查询额度…"});
  }
}

function fetchAgentStats() {
  if (agentStatsPollRequest) return agentStatsPollRequest;
  const startSeq = agentStatsMutationSeq;
  if (!agentStatsData) drawAgentStats();
  const request = (async () => {
    try {
      const data = await api("/agent-stats", "GET");
      if (startSeq === agentStatsMutationSeq || !agentStatsData) {
        applyAgentStatsResponse(data, null);
        maybeAutoRefreshExpiredQuota(data);
      }
    } catch (error) {
      const msg = String(error?.message || "");
      if (!msg.includes("正在查询额度") && !msg.includes("409")) {
        agentStatsError = "统计更新失败 · " + msg;
        drawAgentStats();
      }
    } finally {
      if (agentStatsPollRequest === request) agentStatsPollRequest = null;
    }
  })();
  agentStatsPollRequest = request;
  return request;
}

function refreshAllAgentQuota() {
  if (agentStatsAllRefreshing) return agentStatsAllRequest;
  agentStatsAllRefreshing = true;
  agentStatsMutationSeq++;
  drawAgentStats();
  const request = (async () => {
    try {
      const data = await api("/agent-stats/refresh-quota", "POST");
      applyAgentStatsResponse(data, null);
    } catch (error) {
      const msg = String(error?.message || "");
      if (!msg.includes("正在查询额度") && !msg.includes("409")) {
        agentStatsError = "统计更新失败 · " + msg;
        drawAgentStats();
      }
    } finally {
      agentStatsAllRefreshing = false;
      agentStatsAllRequest = null;
      agentStatsMutationSeq++;
      drawAgentStats();
    }
  })();
  agentStatsAllRequest = request;
  return request;
}

async function loadAgentStats(refresh = false, agent = null) {
  if (refresh) {
    if (agent) {
      agentQuotaAttempts.delete(agent.id);
      const retry = agent.retry === "connection";
      return refreshAgentQuota(agent, {
        retry: retry ? "connection" : null,
        rowLabel: retry ? "重连中…" : "刷新中…",
        popNote: retry ? "正在重连并查询额度…" : "正在查询额度…",
      });
    }
    agentQuotaAttempts.clear();
    return refreshAllAgentQuota();
  }
  return fetchAgentStats();
}

setInterval(() => {
  if (state && !document.hidden && ["home", "board"].includes(view)) loadAgentStats();
}, 5000);

setInterval(() => {
  if (!document.hidden && ["home", "board"].includes(view)) updateAgentStatsCountdowns();
}, 1000);

document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeAgentStatsPopover();
});
