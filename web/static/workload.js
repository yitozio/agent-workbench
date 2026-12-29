"use strict";

const workloadTypes = [
  ["task", "任务", {color: "#317b51"}],
  ["event", "日程", {color: "#487eb5"}],
  ["todo", "待办", {color: "#ab682a"}],
];
const workloadStorage = "workbench-workload-filters";
const workload = {mode: "day", months: 1, years: [], yearsByKind: {}, year: "", selected: null, entries: null, request: 0, filters: {}};
try { workload.filters = JSON.parse(localStorage.getItem(workloadStorage)) || {}; } catch {}

function workloadBucket(day, mode) {
  if (mode === "month") return day.slice(0, 7) + "-01";
  if (mode === "week") {
    const weekday = new Date(day + "T00:00Z").getUTCDay();
    return step(day, -((weekday + 6) % 7));
  }
  return day;
}
function workloadLevels(counts) {
  const nonzero = counts.filter(Boolean).sort((a, b) => a - b);
  return [1, 2, 3].map(part => nonzero[Math.ceil(nonzero.length * part / 4) - 1]);
}
function workloadContainer(row) {
  return row.kind + ":" + row.container_id;
}
function workloadFilter(rows, filters) {
  const includes = (key, value) => {
    const choices = filters[key];
    return choices !== "none" && (!choices?.length || choices.includes(value));
  };
  return rows.filter(row => includes("kind", row.kind) && (row.project_id
    ? includes("project", row.project_id) : includes("container", workloadContainer(row))));
}
function workloadGroups(rows, mode) {
  const groups = new Map();
  for (const row of rows) {
    const key = workloadBucket(row.date, mode);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}
function workloadMonth(day, count) {
  const value = new Date(day.slice(0, 7) + "-01T00:00Z");
  value.setUTCMonth(value.getUTCMonth() + count);
  return value.toISOString().slice(0, 10);
}
function workloadDays(first, end, stride = 1) {
  const days = [];
  for (let day = first; day <= end; day = step(day, stride)) days.push(day);
  return days;
}
function workloadBounds() {
  const today = state.today;
  const first = workload.year ? workload.year + "-01-01" : step(today, -364);
  const end = workload.year ? workload.year + "-12-31" : today;
  return [first, end];
}
// Day grid: one column per week starting on Monday; row 2 is Monday and row 8 is Sunday (row 1 holds month labels).
function workloadDayBounds(rangeStart, rangeEnd) {
  return [workloadBucket(rangeStart, "week"), step(workloadBucket(rangeEnd, "week"), 6)];
}
function workloadDayCell(day, first) {
  const offset = Math.round((Date.parse(day + "T00:00Z") - Date.parse(first + "T00:00Z")) / 86400000);
  return {row: (new Date(day + "T00:00Z").getUTCDay() + 6) % 7 + 2, column: Math.floor(offset / 7) + 2};
}
function workloadCountLabel(count) {
  return count >= 100 ? "99+" : count ? String(count) : "";
}
async function loadWorkload() {
  const request = ++workload.request;
  const [first, last] = workloadBounds();
  const currentFirst = step(workloadBucket(state.today, "week"), -52 * 7);
  const ranges = [[first, last]];
  if (workload.year) ranges.push([currentFirst, state.today]);
  const data = await Promise.all(ranges.map(([start, end]) => api("/workload?start=" + start + "&end=" + end)));
  if (request !== workload.request || view !== "workload") return;
  workload.years = data[0].years || [];
  workload.yearsByKind = data[0].years_by_kind || {};
  workload.entries = data[0].entries;
  workload.current = data.at(-1).entries;
  renderWorkload();
}
function workloadRefresh() {
  workload.entries = null;
  workload.selected = null;
  workload.months = 1;
  renderWorkload();
  loadWorkload().catch(error => {
    if (view === "workload") $("workload-view").append(emptyLine(error.message));
  });
}
const workloadDateFormatter = new Intl.DateTimeFormat("zh-CN", {timeZone:"UTC", month:"long", day:"numeric"});
function workloadDateLabel(day) {
  return workloadDateFormatter.format(new Date(day + "T00:00Z"));
}
async function openWorkloadEntry(row) {
  try {
    if (row.kind === "task") {
      const {tasks} = await api("/tasks?project=" + encodeURIComponent(row.project_id));
      const task = tasks.find(item => item.id === row.id);
      if (!task) throw new Error("找不到任务");
      dialog(task.title, workloadTaskUsage(row), ...Object.entries(task.sections).filter(([, value]) => value)
        .map(([label, value]) => el("section", {}, el("h3", {}, label), taskMarkdown(value, task))));
    } else if (row.project_id) {
      const {todos} = await api("/project-todos?status=done");
      const todo = todos.find(item => item.id === row.id);
      if (!todo) throw new Error("找不到待办");
      dialog(todo.title, el("p", {}, todo.notes || todo.project_name));
    } else {
      const item = chosenItem(row.id);
      if (!item) throw new Error("找不到条目，请刷新页面后重试");
      openItem(item);
    }
  } catch (error) { toast(error.message, "error"); }
}

function workloadMonthLabels(days) {
  const labels = [];
  for (let index = 0; index < days.length; index++) {
    if (index && !days[index].endsWith("-01")) continue;
    if (!index && days[13]?.slice(0, 7) !== days[0].slice(0, 7)) continue;
    const column = Math.floor(index / 7) + 2;
    if (labels.length && column - labels.at(-1).column < 2) continue;
    labels.push({column, label: Number(days[index].slice(5, 7)) + "月"});
  }
  return labels;
}
function workloadActivityMonths(rows) {
  return [...workloadGroups(rows, "month")].sort(([a], [b]) => b.localeCompare(a));
}
function workloadRangeLabel(day, mode) {
  if (mode === "month") return day.slice(0, 4) + "年" + Number(day.slice(5, 7)) + "月";
  if (mode === "week") return workloadDateLabel(day) + " – " + workloadDateLabel(step(day, 6));
  return workloadDateLabel(day);
}
function workloadDetails(rows, groups) {
  const selected = workload.selected;
  const months = workloadActivityMonths(selected ? groups.get(selected) || [] : rows);
  const makeMonth = ([day, entries]) => el("section", {class:"workload-month"},
    el("h3", {}, workloadRangeLabel(day, "month")),
    workloadTypes.flatMap(([id, label]) => {
      const matching = entries.filter(row => row.kind === id).reverse();
      if (!matching.length) return [];
      const action = id === "event" ? "参加了" : "完成了";
      return el("details", {open: Boolean(selected)},
        el("summary", {}, action + " " + matching.length + " 个" + label),
        matching.map(row => {
          const open = () => openWorkloadEntry(row);
          const control = button(row.title, open, "link workload-entry", {title: [row.title, row.project_name || row.container_name].filter(Boolean).join(" / ")});
          control.addEventListener("contextmenu", event => showContextMenu(event, [
            {label:"打开", run:open},
            {label:"复制标题", run:() => navigator.clipboard.writeText(row.title).catch(error => toast(error.message, "error"))},
          ]));
          return control;
        }));
    }));
  const visible = selected ? months.length : workload.months;
  const list = el("div", {}, months.slice(0, visible).map(makeMonth));
  const more = button("显示更多", () => {
    list.append(makeMonth(months[workload.months++]));
    if (workload.months >= months.length) more.hidden = true;
  }, "outline workload-more");
  return el("section", {class:"workload-details"}, el("h2", {}, "活动记录"),
    selected ? el("div", {class:"workload-selection"},
      workloadRangeLabel(selected, workload.mode) + " · " + (groups.get(selected)?.length || 0) + " 项",
      button("×", () => { workload.selected = null; renderWorkload(); }, "outline", {"aria-label":"清除日期选择"})) : null,
    months.length ? list : emptyLine("这段时间没有记录"),
    !selected && visible < months.length ? more : null);
}
function workloadGraph(groups, first, last, rangeStart, rangeEnd) {
  const mode = workload.mode;
  const today = state.today;
  let keys;
  if (mode === "day") keys = workloadDays(first, last);
  else if (mode === "week") keys = workloadDays(workloadBucket(rangeStart, mode), workloadBucket(rangeEnd, mode), 7);
  else {
    keys = [];
    for (let day = workloadMonth(rangeStart, 0); day <= rangeEnd; day = workloadMonth(day, 1)) keys.push(day);
  }
  const counts = keys.map(key => groups.get(key)?.length || 0);
  const levels = workloadLevels(counts);
  const highest = Math.max(1, ...counts);
  const tooltip = el("div", {class:"workload-tooltip", role:"tooltip", hidden:true});
  const scroll = el("div", {class:"workload-scroll", onscroll:() => { tooltip.hidden = true; }});
  const grid = el("div", {class:mode === "day" ? "workload-grid" : "workload-bars",
    style:"--columns:" + (mode === "day" ? Math.ceil(keys.length / 7) : keys.length)});
  if (mode === "day") {
    for (const {column, label} of workloadMonthLabels(keys)) {
      grid.append(el("span", {class:"workload-month-label", style:"grid-area:1/" + column}, label));
    }
    for (const [index, label] of [[0,"一"],[2,"三"],[4,"五"],[6,"日"]]) {
      grid.append(el("span", {class:"workload-weekday", style:"grid-area:" + (index + 2) + "/1"}, label));
    }
  }
  const selectPeriod = key => {
    workload.selected = key;
    renderWorkload();
    $("workload-view").querySelector('[data-day="' + key + '"]')?.focus({preventScroll:true});
  };
  for (const [index, key] of keys.entries()) {
    const count = counts[index];
    const level = count ? 1 + levels.filter(limit => count > limit).length : 0;
    const label = workloadRangeLabel(key, mode) + " · " + (count ? count + " 项" : "无");
    const attrs = {"aria-label":label, "aria-pressed":String(key === workload.selected), "data-day":key};
    let control;
    if (mode === "day") {
      const cell = workloadDayCell(key, first);
      const gridArea = cell.row + "/" + cell.column;
      if (key < rangeStart || key > rangeEnd) {
        grid.append(el("span", {style:"grid-area:" + gridArea}));
        continue;
      }
      control = button(workloadCountLabel(count), () => selectPeriod(key),
        "workload-day level-" + level + (key === today ? " workload-today" : ""),
        {...attrs, style:"grid-area:" + gridArea});
    } else {
      const rows = groups.get(key) || [];
      const segments = workloadTypes.map(([id], part) => {
        const ratio = rows.filter(row => row.kind === id).length / highest;
        return ratio ? el("span", {class:"level-" + (part + 2), style:"height:" + ratio * 100 + "%"}) : null;
      });
      const stepSize = mode === "week" ? 8 : 2;
      const tick = index % stepSize === 0 ? Number(key.slice(5, 7)) + "月" +
        (mode === "week" ? Number(key.slice(8)) + "日" : "") : "";
      const total = count ? el("b", {class:"workload-bar-count"}, String(count)) : null;
      control = button([el("span", {class:"workload-bar"}, segments, total), el("small", {}, tick)],
        () => selectPeriod(key), "workload-column", {...attrs, disabled:key > today});
    }
    const show = () => {
      const rect = control.getBoundingClientRect();
      tooltip.textContent = label;
      tooltip.hidden = false;
      const half = tooltip.offsetWidth / 2;
      tooltip.style.left = Math.max(half + 4, Math.min(innerWidth - half - 4, rect.left + rect.width / 2)) + "px";
      tooltip.style.top = rect.top + "px";
    };
    control.addEventListener("mouseenter", show);
    control.addEventListener("focus", show);
    control.addEventListener("mouseleave", () => { tooltip.hidden = true; });
    control.addEventListener("blur", () => { tooltip.hidden = true; });
    grid.append(control);
  }
  scroll.append(grid);
  const previous = $("workload-view").querySelector(".workload-scroll:has(." + grid.className + ")");
  requestAnimationFrame(() => {
    scroll.scrollLeft = previous?.scrollLeft ?? scroll.scrollWidth;
    const focused = grid.querySelector("[aria-pressed=true]");
    if (focused) {
      const bounds = scroll.getBoundingClientRect();
      const rect = focused.getBoundingClientRect();
      if (rect.left < bounds.left) scroll.scrollLeft += rect.left - bounds.left - 4;
      if (rect.right > bounds.right) scroll.scrollLeft += rect.right - bounds.right + 4;
    }
  });
  return el("div", {}, scroll, tooltip);
}
function workloadAvailableYears() {
  const kindFilter = workload.filters.kind;
  if (kindFilter === "none") return [];
  const byKind = workload.yearsByKind || {};
  if (Array.isArray(kindFilter) && kindFilter.length) {
    const union = new Set();
    for (const kind of kindFilter) {
      for (const year of byKind[kind] || []) union.add(year);
    }
    return [...union].sort((a, b) => b - a);
  }
  if (Object.keys(byKind).length) {
    const union = new Set();
    for (const values of Object.values(byKind)) {
      for (const year of values || []) union.add(year);
    }
    return [...union].sort((a, b) => b - a);
  }
  return workload.years || [];
}

function renderWorkload() {
  const root = $("workload-view");
  if (!workload.entries) {
    root.replaceChildren(emptyLine("正在读取工作量…"));
    return;
  }
  const filters = workload.filters;
  const filterSource = [...workload.entries, ...workload.current];
  const entries = (condition, key, label) => [...new Map(filterSource.filter(condition)
    .map(row => [key(row), label(row)])).entries()].sort((a, b) => a[1].localeCompare(b[1], "zh-CN"));
  const availableYears = workloadAvailableYears();
  const changed = () => {
    workload.months = 1;
    try { localStorage.setItem(workloadStorage, JSON.stringify(filters)); } catch {}
    const nextYears = workloadAvailableYears();
    if (workload.year && !nextYears.includes(Number(workload.year))) {
      workload.year = "";
      workloadRefresh();
      return;
    }
    renderWorkload();
  };
  const rows = workloadFilter(workload.entries, filters);
  const current = workloadFilter(workload.current, filters);
  const groups = workloadGroups(rows, workload.mode);
  const [rangeStart, rangeEnd] = workloadBounds();
  const [first, last] = workloadDayBounds(rangeStart, rangeEnd);
  const today = state.today;
  const stats = [
    ["本周", workloadBucket(today, "week")], ["本月", workloadMonth(today, 0)], ["今年", today.slice(0, 4) + "-01-01"],
  ].map(([label, start]) => label + " " + current.filter(row => start <= row.date && row.date <= today).length);
  const dates = new Set(current.map(row => row.date));
  let streak = 0;
  for (let day = dates.has(today) ? today : step(today, -1); dates.has(day); day = step(day, -1)) streak++;
  stats.push("连续 " + streak + " 天");

  const yearChoices = [["", "最近一年"], ...availableYears.map(year => [String(year), year + " 年"])];
  const yearSelect = typeof applePopupSelect === "function"
    ? applePopupSelect("年份", yearChoices, workload.year, value => {
        if (value === workload.year) return true;
        workload.year = value;
        workloadRefresh();
        return true;
      }, {ariaLabel: "选择年份"})
    : el("select", {"aria-label": "选择年份", onchange: event => {
        workload.year = event.target.value;
        workloadRefresh();
      }}, yearChoices.map(([val, label]) => el("option", {value: val, selected: val === workload.year}, label)));
  const controls = el("div", {class:"workload-controls"},
    el("div", {class:"segmented workload-period", role:"group", "aria-label":"汇总周期"}, [["day","天"],["week","周"],["month","月"]]
      .map(([id, label]) => button(label, () => { workload.mode = id; workload.selected = null; renderWorkload(); },
        "", {"aria-pressed":String(id === workload.mode)}))),
    yearSelect,
    multiFilter(filters, "kind", "类型", workloadTypes, changed),
    multiFilter(filters, "project", "项目", entries(row => row.project_id, row => row.project_id, row => row.project_name), changed),
    multiFilter(filters, "container", "日历 / 待办列表", entries(row => !row.project_id, workloadContainer, row => row.container_name), changed));
  for (const toggle of controls.querySelectorAll(".project-filter > button")) {
    toggle.title = toggle.textContent;
  }
  const chart = el("div", {class:"workload-chart"},
    el("div", {class:"workload-chart-heading"},
      el("h2", {}, (workload.year ? workload.year + " 年" : "过去一年") + "共 " + rows.length + " 项"),
      el("p", {class:"workload-stats"}, stats.join(" · "))),
    workloadGraph(groups, first, last, rangeStart, rangeEnd),
    el("footer", {class:"workload-chart-footer"},
      el("span", {}, "按任务完成日、日程开始日及待办完成日统计"),
      workload.mode === "day"
        ? el("div", {class:"workload-legend"}, "少",
          [0,1,2,3,4].map(level => el("span", {class:"workload-day level-" + level})), "多")
        : el("div", {class:"workload-legend"}, workloadTypes.map(([,label], index) =>
          el("span", {}, el("i", {class:"workload-day level-" + (index + 2)}), label)))));
  root.replaceChildren(controls, workloadMetrics(), el("div", {class:"workload-layout"}, chart, workloadDetails(rows, groups)));
}

if (typeof module !== "undefined") {
  module.exports = {workloadLevels, workloadFilter, workloadGroups, workloadMonthLabels, workloadActivityMonths,
    workloadBucket, workloadDayBounds, workloadDayCell, workloadCountLabel, workloadMetricRange, workloadQuotaSeries};
}
function workloadMetricRange(period, day) {
  const now = new Date();
  if (period === "24h" || period === "7d") {
    return [new Date(now - (period === "24h" ? 1 : 7) * 86400000).toISOString(), now.toISOString()];
  }
  return [day + "T00:00:00+08:00", step(day, 1) + "T00:00:00+08:00"];
}

function workloadQuotaSeries(samples) {
  const series = new Map();
  for (const sample of samples) {
    for (const window of sample.windows || []) {
      const key = sample.agent + " · " + window.label;
      if (!series.has(key)) series.set(key, []);
      series.get(key).push({...window, sampled: sample.sampled, agent: sample.agent});
    }
  }
  return [...series];
}

function workloadMetricQuery(kind, period, day) {
  const [start, end] = workloadMetricRange(period, day);
  return api("/workload/" + kind + "?" + new URLSearchParams({start, end}));
}

const workloadQuotaStatusLabels = {
  failed: "额度读取失败",
  unauthorized: "额度需要登录",
  unsupported: "不支持额度读取",
  missing: "未发现可查询额度的 CLI",
  expired: "额度样本已过期",
  pending: "尚未查询额度",
  loading: "正在查询额度",
};

function workloadMetricNotice(title, detail, action, level = "warn") {
  return el("div", {class: "workload-notice" + (level === "error" ? " is-error" : ""), role: "status"},
    el("strong", {}, title),
    detail ? el("p", {}, detail) : null,
    action || null);
}

// Keep one notice per distinct failure reason. Only each agent's latest sample counts, so a
// later successful reading clears the earlier warning.
function workloadQuotaFailures(samples) {
  const latest = new Map();
  for (const sample of samples) latest.set(sample.agent, sample);
  const groups = new Map();
  for (const sample of latest.values()) {
    if (sample.status === "ready" || sample.status === "loading" || sample.status === "pending") continue;
    const reason = sample.reason || workloadQuotaStatusLabels[sample.status] || "额度不可用";
    const group = groups.get(reason) || {status: sample.status, reason, agents: []};
    group.agents.push(sample.agent);
    groups.set(reason, group);
  }
  return [...groups.values()].map(group => {
    const label = workloadQuotaStatusLabels[group.status] || "额度不可用";
    const handling = group.status === "unsupported"
      ? "此 CLI 没有可用的额度适配器，属预期情况，无需重试。"
      : "在「配置」检测对应 CLI 的登录与版本后，点击刷新重试。";
    return {
      ...group,
      title: label + "：" + group.agents.join("、") +
        (group.status === "failed" ? "" : "（" + group.reason + "）"),
      detail: (group.status === "failed" ? group.reason + "。" : "") +
        "影响：该时段缺少这些 Agent 的额度采样，趋势图不按 0% 或消耗量推算；处理：" + handling,
    };
  });
}

function workloadQuotaGaps(samples, agent, label) {
  return samples.filter(sample => sample.agent === agent && sample.status === "ready" &&
    !(sample.windows || []).some(item => item.label === label)).length;
}

function workloadTokenDetail(run) {
  return el("div", {class:"workload-metric-run"},
    el("strong", {}, run.tasks.join("、") || run.id),
    el("div", {}, run.agent + " · " + run.stage + " · " + run.result),
    el("div", {}, run.total == null ? "用量未知" : run.total.toLocaleString() + " Token"),
    el("div", {}, run.shared ? "共享运行（关联任务：" + run.tasks.join("、") + "）" : "独立运行"),
    el("small", {}, run.started + " · " + run.cwd),
    (run.events || []).map(event => el("div", {}, event.time + " · 输入 " +
      event.input_tokens.toLocaleString() + " · 输出 " + event.output_tokens.toLocaleString())));
}

function workloadQuotaGraph(points, start, end) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 600 160");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "剩余额度百分比趋势");
  const add = (tag, attrs, title) => {
    const node = document.createElementNS(svg.namespaceURI, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (title) {
      const label = document.createElementNS(svg.namespaceURI, "title");
      label.textContent = title;
      node.append(label);
    }
    svg.append(node);
    return node;
  };
  for (const percent of [0, 50, 100]) {
    const y = 140 - percent * 1.2;
    add("line", {x1:36, x2:590, y1:y, y2:y, stroke:"currentColor", opacity:.2});
    add("text", {x:2, y:y+4, fill:"currentColor", "font-size":11}).textContent = percent + "%";
  }
  const span = Math.max(1, Date.parse(end) - Date.parse(start));
  const coords = points.map(point => [36 + 554 * (Date.parse(point.sampled)-Date.parse(start)) / span,
    140-point.remaining*1.2]);
  // Break the line across long gaps so missing samples are not drawn as straight segments.
  const gapLimit = Math.max(span / 2, 3600000);
  let segment = [];
  const flush = () => {
    if (segment.length > 1) add("polyline", {points: segment.join(" "), fill:"none", stroke:"#317b51", "stroke-width":2});
    segment = [];
  };
  points.forEach((point, index) => {
    if (index && Date.parse(point.sampled) - Date.parse(points[index - 1].sampled) > gapLimit) flush();
    segment.push(coords[index].join(","));
  });
  flush();
  points.forEach((point, index) => {
    const [x,y] = coords[index];
    add("circle", {cx:x, cy:y, r:4, fill:"#317b51", tabindex:0},
      new Date(point.sampled).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai"}) +
      " · " + point.remaining + "%" + (point.remaining === 0 ? "（已用尽）" : "") +
      " · 重置 " + (point.reset || "未知"));
    if (point.reset && index && point.reset !== points[index-1].reset) {
      add("line", {x1:x, x2:x, y1:20, y2:140, stroke:"currentColor", "stroke-dasharray":"4 4"}, "重置时间变化");
    }
  });
  return svg;
}

function workloadPeriodControl(state, label, choices, onChange) {
  const control = el("div", {class:"segmented workload-period", role:"group", "aria-label":label},
    choices.map(([value, text]) => button(text, () => {
      if (state.value === value) return;
      state.value = value;
      for (const item of control.children) item.setAttribute("aria-pressed", String(item.dataset.value === value));
      onChange();
    }, "", {"data-value": value, "aria-pressed": String(state.value === value)})));
  return control;
}

function workloadMetrics() {
  const day = el("input", {type:"date", value:workload.selected || state.today, "aria-label":"统计日期"});
  const quotaPeriod = {value: workload.selected ? "today" : "24h"};
  const tokenPeriod = {value: "today"};
  const quota = el("div", {class:"workload-metric-content"});
  const tokens = el("div", {class:"workload-metric-content"});
  let quotaRequest = 0, tokenRequest = 0;
  async function loadQuota() {
    const request = ++quotaRequest;
    quota.replaceChildren(emptyLine("读取额度历史…"));
    try {
      const data = await workloadMetricQuery("quota", quotaPeriod.value, day.value);
      if (request !== quotaRequest) return;
      const series = workloadQuotaSeries(data.samples);
      const [start,end] = workloadMetricRange(quotaPeriod.value, day.value);
      const failures = workloadQuotaFailures(data.samples);
      if (!series.length) {
        quota.replaceChildren(
          el("div", {class:"workload-metric-empty"}, emptyLine("该时段没有有效额度样本"),
            el("p", {class:"workload-metric-sub"}, "该时段没有可用的额度采样；缺少样本不代表消耗为 0。")),
          ...failures.map(failure => workloadMetricNotice(failure.title, failure.detail)));
        return;
      }
      const choice = el("select", {"aria-label":"Agent 与额度窗口"},
        series.map(([key], index) => el("option", {value:index}, key)));
      const summary = el("div", {class:"workload-metric-summary"});
      const graph = el("div", {class:"workload-quota-graph"});
      const draw = () => {
        const [key, points] = series[Number(choice.value)];
        graph.replaceChildren(workloadQuotaGraph(points, start, end));
        const latest = points.at(-1), first = points[0];
        const delta = Math.round((latest.remaining - first.remaining) * 10) / 10;
        const trend = points.length > 1
          ? (delta === 0 ? "较起点持平" : "较起点 " + (delta > 0 ? "↑" : "↓") + Math.abs(delta) + "%") +
            " · 样本 " + points.length + " 次"
          : "仅 1 个样本";
        const gap = workloadQuotaGaps(data.samples, latest.agent, latest.label);
        summary.replaceChildren(
          el("div", {class:"workload-metric-value"},
            el("strong", {}, latest.remaining + "%"),
            el("span", {class:"workload-metric-badge" + (latest.remaining === 0 ? " is-zero" : "")},
              latest.remaining === 0 ? "已用尽" : "剩余")),
          el("p", {class:"workload-metric-sub"}, key + " · " + trend + (gap ? " · 缺样 " + gap + " 次" : "")));
      };
      choice.addEventListener("change", draw);
      quota.replaceChildren(el("div", {class:"workload-metric-toolbar"}, choice), summary, graph,
        ...failures.map(failure => workloadMetricNotice(failure.title, failure.detail)));
      draw();
    } catch (error) {
      if (request === quotaRequest) quota.replaceChildren(workloadMetricNotice(
        "额度历史读取失败",
        error.message + "。影响：无法显示该时段额度趋势，缺失点不按 0% 推算；处理：确认本机服务后点击重试。",
        button("重试", () => loadQuota(), "outline workload-retry"), "error"));
    }
  }
  async function loadTokens() {
    const request = ++tokenRequest;
    tokens.replaceChildren(emptyLine("读取用量…"));
    try {
      const data = await workloadMetricQuery("tokens", tokenPeriod.value, day.value);
      if (request !== tokenRequest) return;
      const known = data.runs.filter(run => run.total != null);
      const groups = new Map();
      for (const run of data.runs) {
        const current = groups.get(run.agent) || {total: 0, known: 0, unknown: 0};
        if (run.total == null) current.unknown++;
        else { current.total += run.total; current.known++; }
        groups.set(run.agent, current);
      }
      const highest = Math.max(1, ...[...groups.values()].map(value => value.total));
      tokens.replaceChildren(
        el("div", {class:"workload-metric-value"},
          el("strong", {}, known.length ? data.total.toLocaleString() + " Token" : "暂无已知用量"),
          data.shared ? el("span", {class:"workload-metric-badge"}, "共享 " + data.shared.toLocaleString()) : null),
        el("p", {class:"workload-metric-sub"}, "已知 " + known.length + " 次 · 未知 " + data.unknown + " 次" +
          (known.length ? "" : " · 未记录用量不代表消耗为 0")),
        groups.size ? el("div", {class:"workload-token-bars"}, [...groups].map(([agent, value]) =>
          el("div", {class:"workload-token-row"},
            el("span", {class:"workload-token-agent"}, agent),
            el("span", {class:"workload-token-track"}, el("i", {style:"width:" + (value.total / highest * 100) + "%"})),
            el("span", {class:"workload-token-value"}, value.total ? value.total.toLocaleString() + " Token" : "未知")))) : null,
        el("details", {class:"workload-token-details"},
          el("summary", {}, "任务与运行明细（" + data.runs.length + "）"),
          data.runs.length ? data.runs.map(workloadTokenDetail) : emptyLine("该时段没有运行记录")));
    } catch (error) {
      if (request === tokenRequest) tokens.replaceChildren(workloadMetricNotice(
        "Token 用量读取失败",
        error.message + "。影响：无法确认该时段用量，当前不显示为 0；处理：确认本机服务后点击重试。",
        button("重试", () => loadTokens(), "outline workload-retry"), "error"));
    }
  }
  day.addEventListener("change", () => { loadQuota(); loadTokens(); });
  const refresh = button("刷新", () => { loadQuota(); loadTokens(); }, "outline workload-refresh",
    {"aria-label":"刷新额度与用量"});
  loadQuota(); loadTokens();
  return el("section", {class:"workload-metrics"},
    el("div", {class:"workload-metric-heading"},
      el("h2", {}, "Agent 额度与 Token"),
      el("div", {class:"workload-metric-controls"},
        el("label", {class:"workload-day-field"}, el("span", {}, "日期"), day), refresh)),
    el("div", {class:"workload-metric-grid"},
      el("section", {class:"workload-metric-card"},
        el("div", {class:"workload-metric-head"},
          el("h3", {}, "额度变化"),
          workloadPeriodControl(quotaPeriod, "额度时段",
            [["24h","近24小时"],["today","指定日期"],["7d","近7天"]], loadQuota)),
        quota),
      el("section", {class:"workload-metric-card"},
        el("div", {class:"workload-metric-head"},
          el("h3", {}, "Token 用量"),
          workloadPeriodControl(tokenPeriod, "Token 时段",
            [["today","指定日期"],["24h","近24小时"],["7d","近7天"]], loadTokens)),
        tokens)));
}

function workloadTaskUsage(row) {
  const content = el("div", {});
  const details = el("details", {}, el("summary", {}, "查看 Token 用量"), content);
  details.addEventListener("toggle", async () => {
    if (!details.open) return;
    content.replaceChildren(emptyLine("读取用量…"));
    try {
      const [, end] = workloadMetricRange("today", state.today);
      const data = await api("/workload/tokens?" + new URLSearchParams({
        start: step(state.today, -399) + "T00:00:00+08:00", end, task: row.id}));
      const runs = data.runs.filter(run => run.project === row.project_id);
      content.replaceChildren(...(runs.length ? runs.map(workloadTokenDetail) :
        [emptyLine("近 400 天暂无用量记录")]));
    } catch (error) { content.replaceChildren(emptyLine(error.message)); }
  });
  return details;
}
