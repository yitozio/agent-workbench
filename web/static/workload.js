"use strict";

const workloadTypes = [
  ["task", "任务", {color: "#317b51"}],
  ["event", "日程", {color: "#487eb5"}],
  ["todo", "待办", {color: "#ab682a"}],
];
const workloadStorage = "workbench-workload-filters";
const workload = {mode: "day", months: 1, years: [], year: "", selected: null, entries: null, request: 0, filters: {}};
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
      dialog(task.title, ...Object.entries(task.sections).filter(([, value]) => value)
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
          const control = button(row.title, open, "link workload-entry", {title: row.project_name || row.container_name});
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
  });
  return el("div", {}, scroll, tooltip);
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
  const changed = () => {
    workload.months = 1;
    try { localStorage.setItem(workloadStorage, JSON.stringify(filters)); } catch {}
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

  const years = el("div", {class:"workload-years", role:"group", "aria-label":"年份"},
    [["", "最近一年"], ...workload.years.map(year => [String(year), year + " 年"])].map(([value, label]) =>
      button(label, () => {
        if (value === workload.year) return;
        workload.year = value;
        workloadRefresh();
      }, value === workload.year ? "primary" : "outline", {"aria-pressed":String(value === workload.year)})));
  const controls = el("div", {class:"workload-controls"},
    el("div", {class:"segmented", role:"group", "aria-label":"汇总周期"}, [["day","天"],["week","周"],["month","月"]]
      .map(([id, label]) => button(label, () => { workload.mode = id; workload.selected = null; renderWorkload(); },
        "", {"aria-pressed":String(id === workload.mode)}))),
    multiFilter(filters, "kind", "类型", workloadTypes, changed),
    multiFilter(filters, "project", "项目", entries(row => row.project_id, row => row.project_id, row => row.project_name), changed),
    multiFilter(filters, "container", "日历 / 待办列表", entries(row => !row.project_id, workloadContainer, row => row.container_name), changed));
  const chart = el("div", {class:"workload-chart"},
    el("h2", {}, (workload.year ? workload.year + " 年" : "过去一年") + "共 " + rows.length + " 项"),
    el("p", {class:"workload-stats"}, stats.join(" · ")),
    workloadGraph(groups, first, last, rangeStart, rangeEnd),
    el("footer", {class:"workload-chart-footer"},
      el("span", {}, "按任务完成日、日程开始日及待办完成日统计"),
      workload.mode === "day"
        ? el("div", {class:"workload-legend"}, "少",
          [0,1,2,3,4].map(level => el("span", {class:"workload-day level-" + level})), "多")
        : el("div", {class:"workload-legend"}, workloadTypes.map(([,label], index) =>
          el("span", {}, el("i", {class:"workload-day level-" + (index + 2)}), label)))));
  root.replaceChildren(controls, el("div", {class:"workload-layout"}, years, chart, workloadDetails(rows, groups)));
}

if (typeof module !== "undefined") {
  module.exports = {workloadLevels, workloadFilter, workloadGroups, workloadMonthLabels, workloadActivityMonths,
    workloadBucket, workloadDayBounds, workloadDayCell, workloadCountLabel};
}
