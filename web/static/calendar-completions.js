"use strict";

let showCalendarCompletions = readStored("wb-calendar-completions", false);
let calendarCompletionData = {sources: {}, records: {}};
let completionRequest = 0;
const pickedCompletions = new Set();
let draggedCompletions = [];
let completionDropTarget;
let completionDropLabel;
let completionAnchor;
let calendarCompletionRange = readStored("wb-completion-range", "visible");

async function refreshCalendarCompletions() {
  const request = ++completionRequest;
  const result = await api("/calendar-records");
  if (request !== completionRequest) return;
  calendarCompletionData = result;
  if (state) state.calendar_records = result.records;
  if (view === "calendar") render();
}

function completionsIn(range) {
  const {sources, records} = calendarCompletionData;
  const currentRecords = state.calendar_records || records;
  return Object.values(sources).filter(entry => {
    const day = entry.completed?.slice(0, 10);
    return day && day >= range.start && day < range.end && !currentRecords[entry.source];
  });
}

function paintCompletionSelection() {
  for (const row of $("calendar-completions-panel").querySelectorAll(".calendar-completion")) {
    row.setAttribute("aria-pressed", String(pickedCompletions.has(row.dataset.source)));
  }
}

function openCompletionSource(entry) {
  return action(null, async () => {
    if (entry.kind === "todo") {
      const item = state.items.find(item => calendarSourceKey(item, "todo") === entry.source);
      if (!item) throw new Error("找不到原待办");
      openItem(item);
      return;
    }
    const {tasks} = await api("/tasks?project=" + encodeURIComponent(entry.group));
    const task = tasks.find(task => task.id === entry.task_id);
    if (!task) throw new Error("找不到原任务");
    await api("/tasks/open-path", "POST", {project_id: task.project_id, task_id: task.id, path: task.file, base: ""});
  });
}

function completionShelf(items, ordered) {
  return el("div", {class: "calendar-completion-shelf"}, items.map(entry => {
      const row = button(entry.task_title || entry.title, event => {
        if (event.shiftKey && ordered.includes(completionAnchor)) {
          const bounds = [ordered.indexOf(completionAnchor), ordered.indexOf(entry.source)].sort((a, b) => a - b);
          ordered.slice(bounds[0], bounds[1] + 1).forEach(key => pickedCompletions.add(key));
        } else if (event.ctrlKey || event.metaKey) {
          if (!pickedCompletions.delete(entry.source)) pickedCompletions.add(entry.source);
        } else {
          pickedCompletions.clear();
          pickedCompletions.add(entry.source);
        }
        if (!event.shiftKey) completionAnchor = entry.source;
        paintCompletionSelection();
      }, "calendar-completion completion-" + entry.kind, {
        draggable: "true", "data-source": entry.source, "aria-pressed": String(pickedCompletions.has(entry.source)),
        title: entry.label + " · " + entry.title,
      });
      row.append(el("small", {}, [entry.project_name || entry.label, entry.completed.slice(11, 16)].filter(Boolean).join(" · ")));
      row.addEventListener("contextmenu", event => showContextMenu(event, [
        {label: "加入日历…", run: () => openCalendarRecords([entry.source])},
        {label: "忽略", run: () => action(null, async () => {
          await api("/calendar-records/ignore", "POST", {source: entry.source});
          await refreshCalendarCompletions();
        })},
        {label: entry.kind === "todo" ? "打开原待办" : "打开原任务", run: () => openCompletionSource(entry)},
      ]));
      row.addEventListener("dragstart", event => {
        draggedCompletions = pickedCompletions.has(entry.source) ? [...pickedCompletions] : [entry.source];
        event.dataTransfer.setData("text/plain", entry.title);
        event.dataTransfer.effectAllowed = "copy";
      });
      return row;
    }));
}

function renderCompletionPanel(items, visible) {
  const panel = $("calendar-completions-panel");
  panel.hidden = !visible;
  if (!visible) return;
  const groups = Map.groupBy([...items].sort((a, b) => b.completed.localeCompare(a.completed)),
    entry => entry.completed.slice(0, 10));
  const ordered = [...groups.values()].flat().map(entry => entry.source);
  const scope = select([["visible", "只看当前范围"], ["recent", "最近 7 天"]], calendarCompletionRange,
    {"aria-label": "完成事项范围"});
  scope.addEventListener("change", () => {
    calendarCompletionRange = scope.value;
    writeStored("wb-completion-range", calendarCompletionRange);
    render();
  });
  $("calendar-completions-count").textContent = "已完成（" + items.length + "）";
  $("calendar-completions-sidebar-body").replaceChildren(scope, el("div", {class: "calendar-completion-groups"},
    ...[...groups].map(([day, entries]) => el("section", {},
      el("h4", {}, dateLabel(day), " ", weekdays[(new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7]),
      completionShelf(entries, ordered))),
    ...(items.length ? [] : [notice("没有待记入的完成事项")])));

}

function showIgnoredCompletions() {
  const draw = () => {
    const {sources, records} = calendarCompletionData;
    const rows = Object.values(records).filter(record => record.method === "ignored");
    dialog("已忽略", ...rows.map(record => el("div", {class: "calendar-ignored-row"},
      el("span", {}, sources[record.source]?.title || record.source),
      button("恢复", event => {
        const control = event.currentTarget;
        return action(control, async () => {
          await api("/calendar-records/restore-ignored", "POST", {source: record.source});
          await refreshCalendarCompletions();
          if (control.isConnected && $("dialog").open) draw();
        }, dialogError);
      }, "outline", {"aria-label": "恢复 " + (sources[record.source]?.title || record.source)}))),
    ...(rows.length ? [] : [notice("没有已忽略的事项")]));
  };
  draw();
}

function dropCompletionSources(keys, target, y) {
  return action(null, async () => {
    const day = target.closest(".day").dataset.day;
    const allDay = target.classList.contains("calendar-all-day");
    const minute = allDay ? 0 : calendarTimeAt(target, y);
    let start = Date.parse(day + "T00:00Z") + minute * 60000;
    const operations = keys.map(source => ({mode: "create", sources: [source]}));
    const {defaults} = await api("/calendar-records/defaults", "POST", {operations});
    operations.forEach((op, index) => {
      const draft = defaults[index];
      const duration = Date.parse(draft.end_at + "Z") - Date.parse(draft.start_at + "Z");
      const end = start + (allDay ? 86400000 : (draft.all_day || duration <= 0 ? 3600000 : duration));
      op.values = {...draft, all_day: allDay, start_at: new Date(start).toISOString().slice(0, 19),
        end_at: new Date(end).toISOString().slice(0, 19)};
      start = end;
    });
    await api("/calendar-records/apply", "POST", {operations, replace_existing: false});
    pickedCompletions.clear();
    await reload();
    toast("已写入本地日历 " + operations.length + " 条", "success");
  });
}

function bindCalendarCompletions() {
  bindViewSidebar("calendar-completions", "已完成", {
    sidebarId: "calendar-completions-panel", side: "right",
    storageKey: "wb-calendar-completions", defaultExpanded: false,
    onChange(open) {
      showCalendarCompletions = open;
      $("calendar-completions-toggle").setAttribute("aria-pressed", String(open));
      if (!open) {
        pickedCompletions.clear();
        paintCompletionSelection();
      }
    },
  });
  $("calendar-completions-toggle").addEventListener("click", () => $("calendar-completions-sidebar-toggle").click());
  $("calendar-completions-ignored").addEventListener("click", event =>
    showContextMenu(event, [{label: "已忽略…", run: showIgnoredCompletions}]));
  const grid = $("calendar-grid");
  const clearTarget = () => {
    completionDropTarget?.classList.remove("calendar-drop-target");
    completionDropTarget = null;
    completionDropLabel?.remove();
    completionDropLabel = null;
  };
  grid.addEventListener("dragover", event => {
    if (!draggedCompletions.length) return;
    clearTarget();
    const target = event.target.closest(".calendar-time-column, .calendar-all-day");
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    completionDropTarget = target;
    target.classList.add("calendar-drop-target");
    const allDay = target.classList.contains("calendar-all-day");
    completionDropLabel = el("div", {class: "calendar-drop-label"},
      dateLabel(target.closest(".day").dataset.day) + " " +
      (allDay ? "全天" : calendarTimeLabel(calendarTimeAt(target, event.clientY))));
    Object.assign(completionDropLabel.style, {left: event.clientX + 12 + "px", top: event.clientY + 12 + "px"});
    document.body.append(completionDropLabel);
  });
  grid.addEventListener("dragleave", event => {
    if (!grid.contains(event.relatedTarget)) clearTarget();
  });
  grid.addEventListener("drop", event => {
    const target = event.target.closest(".calendar-time-column, .calendar-all-day");
    if (!target || !draggedCompletions.length) return;
    event.preventDefault();
    const keys = draggedCompletions;
    draggedCompletions = [];
    clearTarget();
    dropCompletionSources(keys, target, event.clientY);
  });
  document.addEventListener("dragend", () => { draggedCompletions = []; clearTarget(); });
}
