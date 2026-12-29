"use strict";

const ganttDayMs = 86400000;
const ganttDay = value => Date.parse(value) / ganttDayMs;
const ganttDate = day => new Date(day * ganttDayMs);
const ganttIso = day => ganttDate(day).toISOString().slice(0, 10);
const ganttMonth = day => ganttDate(day).getUTCFullYear() * 12 + ganttDate(day).getUTCMonth();
const ganttWeekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const ganttScales = {
  year: {label: "年", width: 86, padding: 370},
  month: {label: "月", width: 34, padding: 62},
  day: {label: "日", width: 128, padding: 25},
};
const projectGantt = {
  scale: readStored("wb-projects-gantt-scale", "month"), tasks: [], center: null, wheelTime: -Infinity,
};

function ganttMonthStart(month) {
  const date = new Date(0);
  date.setUTCFullYear(Math.floor(month / 12), month % 12, 1);
  return date.getTime() / ganttDayMs;
}

function ganttDateLabel(day, spaced = false) {
  const date = ganttDate(day);
  const gap = spaced ? " " : "";
  return (date.getUTCMonth() + 1) + gap + "月" + gap + date.getUTCDate() + gap + "日 " +
    ganttWeekdays[date.getUTCDay()];
}

function ganttAxis(scale, today, center, dates) {
  const {width, padding} = ganttScales[scale];
  const yearly = scale === "year";
  const low = Math.min(today - padding, center - padding, ...dates.map(day => day - 14));
  const high = Math.max(today + padding, center + padding, ...dates.map(day => day + 14));
  const weekStart = day => day - (ganttDate(day).getUTCDay() + 6) % 7;
  const first = yearly ? ganttMonthStart(ganttMonth(low)) : weekStart(low);
  const last = yearly ? ganttMonthStart(ganttMonth(high) + 1) - 1 : Math.ceil(high);
  const firstMonth = ganttMonth(first);
  function x(day) {
    if (!yearly) return (day - first) * width;
    const month = ganttMonth(Math.floor(day));
    const start = ganttMonthStart(month);
    return (month - firstMonth + (day - start) / (ganttMonthStart(month + 1) - start)) * width;
  }
  function at(pixel) {
    if (!yearly) return first + pixel / width;
    const column = Math.floor(pixel / width);
    const month = firstMonth + column;
    const start = ganttMonthStart(month);
    return start + (pixel / width - column) * (ganttMonthStart(month + 1) - start);
  }
  const column = day => yearly ? ganttMonthStart(ganttMonth(day)) : day;
  const shift = (day, delta) => {
    if (!yearly) return day + delta;
    const source = ganttMonth(day);
    const target = source + delta;
    return Math.min(ganttMonthStart(target) + day - ganttMonthStart(source), ganttMonthStart(target + 1) - 1);
  };
  const style = "--gantt-width:" + x(last + 1) + "px;--gantt-cell:" + width +
    "px;--gantt-today:" + x(today + .5) + "px";
  return {first, last, x, at, column, shift, style, width, yearly};
}

async function refreshProjectGanttTasks(redraw = true) {
  try {
    projectGantt.tasks = (await api("/tasks?include_archived_projects=true")).tasks;
    const host = $("project-gantt");
    if (redraw && view === "projects" && host && !host.classList.contains("gantt-dragging")) renderProjects();
  } catch (error) {
    showError(error);
  }
}

function renderProjectGantt(host, projects, selection) {
  if (host.classList.contains("gantt-dragging")) return;
  const scale = Object.hasOwn(ganttScales, projectGantt.scale) ? projectGantt.scale : "month";
  const today = ganttDay(new Intl.DateTimeFormat("sv-SE", {timeZone: "Asia/Shanghai"}).format(new Date()));
  const dates = projects.flatMap(project => [project.start, project.end].filter(Boolean).map(ganttDay));
  const axis = ganttAxis(scale, today, Math.floor(projectGantt.center ?? today), dates);
  const headers = new Map();
  const axes = el("div", {class: "gantt-track gantt-axis", role: "columnheader", style: axis.style});
  const groups = el("div", {class: "gantt-axis-groups"});
  const cells = el("div", {class: "gantt-axis-cells"});
  for (let day = axis.first; day <= axis.last;) {
    const date = ganttDate(day);
    const month = ganttMonth(day);
    const monthNumber = date.getUTCMonth() + 1;
    const next = axis.yearly ? ganttMonthStart(month + 1) : day + 1;
    if (day === axis.first || (axis.yearly ? monthNumber === 1 : date.getUTCDate() === 1)) {
      const last = Math.min(axis.last + 1, ganttMonthStart(axis.yearly ? month + 13 - monthNumber : month + 1));
      const group = el("div", {class: "gantt-axis-group"}, el("span", {},
        date.getUTCFullYear() + " 年" + (axis.yearly ? "" : " " + monthNumber + " 月")));
      group.style.width = axis.x(last) - axis.x(day) + "px";
      groups.append(group);
    }
    const weekend = [0, 6].includes(date.getUTCDay()) && !axis.yearly;
    const cell = el("div", {
      class: "gantt-cell" + (weekend ? " weekend" : "") + (day <= today && today < next ? " today" : ""),
      "data-day": ganttIso(day),
    }, axis.yearly ? monthNumber + " 月" : scale === "day" ? ganttDateLabel(day, true) : String(date.getUTCDate()));
    cells.append(cell);
    headers.set(day, cell);
    day = next;
  }
  axes.append(groups, cells, el("span", {class: "gantt-today-label", title: "今天"},
    axis.yearly ? ganttIso(today).slice(5).replace("-", "/") : String(ganttDate(today).getUTCDate())));
  const sidebar = el("div", {class: "gantt-label", role: "columnheader"}, "项目与状态");
  const scroller = el("div", {class: "gantt-scroll", "data-scale": scale, tabindex: "0", role: "grid", "aria-multiselectable": "true", "aria-label": "项目时间轴"},
    el("div", {class: "gantt-row gantt-head", role: "row"}, sidebar, axes));
  const tooltip = el("div", {class: "gantt-tooltip", role: "status", hidden: true});
  let dragged = false;
  const measure = document.createElement("canvas").getContext("2d");
  measure.font = "600 12px system-ui";
  const tasksByProject = Map.groupBy(projectGantt.tasks, task => task.project_id);

  function place(node, from, to) {
    node.style.left = axis.x(from) + "px";
    node.style.width = axis.x(to + 1) - axis.x(from) + "px";
  }

  function makeRow(project) {
    const track = el("div", {class: "gantt-track", style: axis.style, role: "gridcell", "data-id": project.id});
    const details = () => editProjectDates([project]);
    const start = project.start ? ganttDay(project.start) : null;
    const end = project.end ? ganttDay(project.end) : null;
    const from = start ?? end;
    const to = end ?? Math.max(start, today);
    if (from !== null) {
      const tasks = tasksByProject.get(project.id) || [];
      const open = tasks.filter(task => !task.archived && !["done", "closed"].includes(task.status)).length;
      const title = [project.name, (project.start || "未设开始") + " ～ " + (project.end || "未设结束"),
        (to - from + 1) + " 天", "开放 Agent 任务 " + open, "未完成待办 " + (project.open_todos || 0)].join("\n");
      const bar = el("div", {class: "gantt-bar state-" + project.status +
        (end === null ? " open-end" : "") + (start === null ? " open-start" : ""),
        title, "data-start": project.start || "", "data-end": project.end || "", ondblclick: details});
      const barWidth = axis.x(to + 1) - axis.x(from);
      const outside = measure.measureText(project.name).width + 26 > barWidth;
      bar.append(el("span", {class: "gantt-bar-name" + (outside ? " outside" : "")}, project.name));
      if (end !== null && end < today && project.status !== "archived") {
        const overdue = el("span", {class: "gantt-overdue", title: "已超期 " + (today - end) + " 天"});
        place(overdue, end + 1, today);
        track.append(overdue);
      }
      place(bar, from, to);
      track.append(bar);
      if (!project.missing) {
        for (const key of ["start", "end"]) {
          const label = (project[key] ? "调整" : "拖动设置") + projectDateLabels[key] + "日期";
          bar.append(el("span", {class: "gantt-handle " + key, title: label, "aria-label": label,
            onpointerdown: event => drag(event, track, project, key, start, end, bar)}));
        }
        bar.addEventListener("pointerdown", event => {
          if (!event.target.closest(".gantt-handle, .gantt-marker")) drag(event, track, project, "move", start, end, bar);
        });
      }
      for (const task of tasks) {
        if (!["done", "closed"].includes(task.status) || !task.completed) continue;
        const day = ganttDay(task.completed.slice(0, 10));
        if (!(day >= from && day <= to)) continue;
        bar.append(el("span", {class: "gantt-marker", style: "left:" + (axis.x(day + .5) - axis.x(from)) + "px",
          title: task.title, "aria-label": task.title}));
      }
    } else if (!project.missing) {
      track.classList.add("gantt-unset");
    }
    if (!project.missing) {
      track.addEventListener("dblclick", event => {
        if (event.target.closest(".gantt-bar, .gantt-handle, .gantt-marker")) return;
        event.stopPropagation();
        editProjectDates([project], ["start", "end"]);
      });
    }
    const label = wb.renaming?.id === project.id ? renameField(project) :
      button(project.name, event => {
        if (event.detail === 0 && !project.missing) details();
      }, "gantt-project", {title: project.path, ondblclick: project.missing ? null : details});
    const picked = wb.chosen.has(project.id);
    return el("div", {class: "gantt-row" + (picked ? " selected" : ""), "data-id": project.id,
      role: "row", "aria-selected": String(picked),
      onclick: event => {
        if (!dragged && !event.target.closest("input")) selection.select(project.id, event);
      },
      oncontextmenu: event => {
        if (event.target.closest("input")) return;
        event.preventDefault();
        if (!host.classList.contains("gantt-dragging") && !dragged) selection.menu(event, project);
      },
    }, el("div", {class: "gantt-label", role: "rowheader"},
      project.missing ? missingStatus(project, {fix: false}) : statusPill(project.status), label), track);
  }

  function drag(event, track, project, mode, start, end, bar = null) {
    if (event.button !== 0 || !event.isPrimary || event.ctrlKey || event.metaKey || event.shiftKey ||
        host.classList.contains("gantt-dragging")) return;
    const pointer = event.pointerId;
    const target = event.target;
    const pixel = x => x - track.getBoundingClientRect().left;
    const initialPixel = pixel(event.clientX);
    const pointerDay = x => Math.max(axis.first, Math.min(axis.last, Math.floor(axis.at(pixel(x)))));
    const initialDay = pointerDay(event.clientX);
    const preview = el("div", {class: "gantt-preview state-" + project.status});
    let moved = false;
    let highlighted = [];
    function dates(x) {
      const day = pointerDay(x);
      const delta = Math.round((pixel(x) - initialPixel) / axis.width);
      if (mode === "create") {
        const [a, b] = [Math.min(initialDay, day), Math.max(initialDay, day)];
        return axis.yearly ? [axis.column(a), ganttMonthStart(ganttMonth(b) + 1) - 1] : [a, b];
      }
      if (mode === "start") return [Math.min(axis.shift(start ?? end, delta), end ?? axis.last), end];
      if (mode === "end") return [start, Math.max(axis.shift(end ?? Math.max(start, today), delta), start ?? axis.first)];
      return [start === null ? null : axis.shift(start, delta), end === null ? null : axis.shift(end, delta)];
    }
    function clearHighlight() {
      for (const cell of highlighted) cell.classList.remove("landing");
      highlighted = [];
    }
    function move(next) {
      if (next.pointerId !== pointer || (!moved && Math.abs(next.clientX - event.clientX) < 3)) return;
      moved = dragged = true;
      const [a, b] = dates(next.clientX);
      const from = a ?? b;
      const to = b ?? Math.max(a, today);
      place(preview, from, to);
      if (!preview.isConnected) {
        track.append(preview);
        bar?.classList.add("gantt-original");
      }
      clearHighlight();
      const targets = mode === "start" ? [a] : mode === "end" ? [b] : [a, b];
      highlighted = targets.filter(day => day !== null).map(day => headers.get(axis.column(day))).filter(Boolean);
      for (const cell of highlighted) cell.classList.add("landing");
      const dateText = (label, day, key) => el(mode === key || mode === "move" || mode === "create" ? "strong" : "span",
        {"data-date": day === null ? "" : ganttIso(day)}, label + (day === null ? "未设置" : ganttDateLabel(day)));
      const offset = start !== null ? a - start : b - end;
      tooltip.replaceChildren(dateText("开始 ", a, "start"), " → ", dateText("结束 ", b, "end"),
        a !== null && b !== null ? " · " + (b - a + 1) + " 天" : "",
        ...(mode === "move" ? [el("span", {class: "gantt-offset"}, (offset > 0 ? "+" : "") + offset + " 天")] : []));
      tooltip.hidden = false;
      const margin = 8;
      const right = next.clientX + margin;
      const left = right + tooltip.offsetWidth <= innerWidth - margin
        ? right : next.clientX - margin - tooltip.offsetWidth;
      const row = track.getBoundingClientRect();
      const above = row.top - tooltip.offsetHeight - margin;
      const top = above >= margin ? above : row.bottom + margin;
      tooltip.style.left = Math.max(margin, left) + "px";
      tooltip.style.top = Math.max(margin, Math.min(top, innerHeight - tooltip.offsetHeight - margin)) + "px";
    }
    function cleanup() {
      track.removeEventListener("pointermove", move);
      track.removeEventListener("pointerup", finish);
      track.removeEventListener("pointercancel", cleanup);
      target.removeEventListener("lostpointercapture", cleanup);
      document.removeEventListener("keydown", cancel, true);
      if (target.hasPointerCapture(pointer)) target.releasePointerCapture(pointer);
      preview.remove();
      bar?.classList.remove("gantt-original");
      clearHighlight();
      tooltip.hidden = true;
      host.classList.remove("gantt-dragging");
      setTimeout(() => { dragged = false; }, 0);
    }
    function cancel(key) {
      if (key.key !== "Escape") return;
      key.preventDefault();
      key.stopPropagation();
      cleanup();
    }
    function finish(next) {
      if (next.pointerId !== pointer) return;
      const [a, b] = dates(next.clientX);
      cleanup();
      if ((!moved && mode !== "create") || (a === start && b === end)) return;
      place(preview, a ?? b, b ?? Math.max(a, today));
      track.append(preview);
      host.classList.add("gantt-dragging");
      action(null, async () => {
        await saveProjectSchedule(project, {start: a === null ? null : ganttIso(a), end: b === null ? null : ganttIso(b)});
        toast("已保存项目日期", "success");
        host.classList.remove("gantt-dragging");
        if (host.isConnected) {
          renderProjectGantt(host, visibleProjects(), selection);
          const saved = [...host.querySelectorAll(".gantt-track[data-id]")].find(row => row.dataset.id === project.id);
          saved?.querySelector(".gantt-bar")?.classList.add("gantt-settled");
        }
      }).finally(() => {
        host.classList.remove("gantt-dragging");
        preview.remove();
      });
    }
    host.classList.add("gantt-dragging");
    target.setPointerCapture(pointer);
    target.addEventListener("lostpointercapture", cleanup);
    track.addEventListener("pointermove", move);
    track.addEventListener("pointerup", finish);
    track.addEventListener("pointercancel", cleanup);
    document.addEventListener("keydown", cancel, true);
  }

  const dated = projects.filter(project => project.start || project.end);
  const unset = projects.filter(project => !project.start && !project.end);
  scroller.append(...dated.map(makeRow));
  if (unset.length) scroller.append(el("div", {class: "gantt-row gantt-group"},
    el("div", {class: "gantt-label"}, "未设日期"), el("div", {class: "gantt-track", style: axis.style})),
    ...unset.map(makeRow));
  if (!projects.length) scroller.append(el("p", {class: "todo-empty"}, "没有符合条件的项目"));

  const half = () => (scroller.clientWidth - sidebar.offsetWidth) / 2;
  let trackedLeft;
  function captureCenter() {
    if (!scroller.isConnected || scroller.scrollLeft === trackedLeft) return;
    trackedLeft = scroller.scrollLeft;
    projectGantt.center = axis.at(trackedLeft + half());
  }
  function centerOn(day) {
    scroller.scrollLeft = axis.x(day) - half();
    trackedLeft = scroller.scrollLeft;
    // Keep the exact date across zooms even when the browser rounds the scroll position.
    projectGantt.center = Math.abs(scroller.scrollLeft + half() - axis.x(day)) < 1
      ? day : axis.at(scroller.scrollLeft + half());
  }
  function zoom(value) {
    if (value === scale || host.classList.contains("gantt-dragging")) return;
    captureCenter();
    const focusScale = toolbar.contains(document.activeElement);
    projectGantt.scale = value;
    writeStored("wb-projects-gantt-scale", value);
    renderProjectGantt(host, projects, selection);
    host.querySelector(".gantt-scroll").classList.add("gantt-zoomed");
    if (focusScale) host.querySelector('.gantt-tools [aria-checked="true"]').focus({preventScroll: true});
  }
  const toolbar = el("div", {class: "gantt-tools"},
    segmentedFilter(Object.entries(ganttScales).map(([key, item]) => [key, item.label]), scale, "时间轴缩放", zoom),
    button("今天", () => centerOn(today + .5), "gantt-today-button", {title: "滚动到今天"}));
  const panel = el("div", {class: "gantt-panel"}, toolbar, scroller);
  const oldTop = host.querySelector(".gantt-scroll")?.scrollTop || 0;
  host.replaceChildren(panel, tooltip);
  centerOn(projectGantt.center ?? today + .5);
  scroller.scrollTop = oldTop;
  scroller.addEventListener("scroll", captureCenter);
  scroller.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || host.classList.contains("gantt-dragging")) return;
    if (!event.target.closest(".gantt-track, .gantt-axis")) return;
    if (event.target.closest(".gantt-bar, .gantt-handle, .gantt-marker, button, input, select, textarea, a")) return;
    const pointer = event.pointerId;
    const startX = event.clientX;
    const startLeft = scroller.scrollLeft;
    let moved = false;
    const move = next => {
      if (next.pointerId !== pointer) return;
      const dx = next.clientX - startX;
      if (!moved && Math.abs(dx) < 3) return;
      if (!moved) {
        moved = dragged = true;
        host.classList.add("gantt-panning");
        try { scroller.setPointerCapture(pointer); } catch {}
      }
      scroller.scrollLeft = startLeft - dx;
    };
    const cleanup = () => {
      scroller.removeEventListener("pointermove", move);
      scroller.removeEventListener("pointerup", cleanup);
      scroller.removeEventListener("pointercancel", cleanup);
      if (scroller.hasPointerCapture?.(pointer)) scroller.releasePointerCapture(pointer);
      if (moved) {
        host.classList.remove("gantt-panning");
        captureCenter();
        setTimeout(() => { dragged = false; }, 0);
      }
    };
    scroller.addEventListener("pointermove", move);
    scroller.addEventListener("pointerup", cleanup);
    scroller.addEventListener("pointercancel", cleanup);
  });
  scroller.addEventListener("wheel", event => {
    if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
    event.preventDefault();
    const now = performance.now();
    if (now - projectGantt.wheelTime < 180) return;
    projectGantt.wheelTime = now;
    const scales = Object.keys(ganttScales);
    zoom(scales[Math.max(0, Math.min(scales.length - 1, scales.indexOf(scale) - Math.sign(event.deltaY)))]);
  }, {passive: false});
}
