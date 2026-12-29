"use strict";

// Agent workbench views: today (merged agenda), project board and project registry.
const workbenchViews = new Set(["home", "board", "projects", "workload", "agent-config"]);
// key -> label, in display order; refilled from the server's configurable state list by applyStates.
const projectStates = {active: "活动", dormant: "休眠", archived: "存档"};
function applyStates(states) {
  wb.states = states;
  for (const key of Object.keys(projectStates)) delete projectStates[key];
  for (const state of states) projectStates[state.key] = state.label;
  let style = document.getElementById("state-colors");
  if (!style) document.head.append(style = el("style", {id: "state-colors"}));
  style.textContent = states.map(state => `.state-${state.key}, .projects-view .state-${state.key} { --state: ${state.color}; }`).join("\n") +
    "\n:root { " + states.filter(state => state.builtin).map(state => `--state-${state.key}: ${state.color};`).join(" ") + " }";

}
const taskStates = {"in-progress": "进行中", "handed-off": "已交接", blocked: "阻塞", done: "已完成"};
const boardTaskOrder = ["scheduled-planning", "scheduled-execution", "review", "blocked", "in-progress", "queued", "approved", "todo", "planning", "draft", "done", "closed"];
const boardTaskSortKey = "wb-board-task-sort";
let boardTaskSort = ["manual", "scheduled"].includes(readStored(boardTaskSortKey, "status"))
  ? readStored(boardTaskSortKey, "status") : "status";
function setBoardTaskSort(value) {
  boardTaskSort = value;
  writeStored(boardTaskSortKey, value);
}
const boardGroupsPreference = {
  grouping: readStored("wb-board-grouping", null),
  collapsed: readStored("wb-board-project-groups-collapsed", {}),
  statusOrder: readStored("wb-board-status-group-order", []),
};
const wb = {active: null, board: null, boardLoad: 0, projectsLoad: 0, boardProjectCounts: {},
  boardProjectFilter: readStored("wb-board-project-filter", ["active"]),
  boardTaskFilter: readBoardTaskFilter(),
  hideEmptyBoardProjects: readStored("wb-board-hide-empty", false), projects: null, sources: [], todos: null,
  chosen: new Set(), query: "", sourceFilter: [], statusFilter: [], loading: false, drafts: new Map(),
  // The one inline editor open on the board: {kind, key, values, dirty}. While set, auto-refresh waits.
  editing: null};

function readBoardTaskFilter() {
  const scheduledKeys = ["scheduled-planning", "scheduled-execution"];
  const defaults = [...boardTaskOrder.filter(key => !["done", "closed"].includes(key)), "project-todo"];
  const filters = readStored("wb-board-task-filter", defaults);
  const legacyDefaults = [
    defaults.filter(key => !scheduledKeys.includes(key)),
    defaults.filter(key => !scheduledKeys.includes(key) && key !== "planning"),
  ];
  if (Array.isArray(filters) && legacyDefaults.some(old =>
    filters.length === old.length && old.every(key => filters.includes(key)))) return defaults;
  if (!Array.isArray(filters)) return filters;
  const current = filters.filter(key => !["archived", "progress"].includes(key));
  return filters.length && !current.length ? "none" : current;
}
function readStored(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private windows may refuse storage; the board still works without remembering.
  }
}

function projectGroupKey(mode, key) {
  return JSON.stringify([mode, mode === "source" ? key.toLowerCase() : key]);
}

function isProjectGroupCollapsed(preferences, mode, key) {
  return preferences[projectGroupKey(mode, key)] === true;
}

function withProjectGroupsCollapsed(preferences, mode, keys, collapsed) {
  const next = {...preferences};
  for (const key of keys) {
    const storageKey = projectGroupKey(mode, key);
    if (collapsed) next[storageKey] = true;
    else delete next[storageKey];
  }
  return next;
}

async function setProjectGroupsCollapsed(mode, keys, collapsed) {
  if (!await leaveEditor()) return;
  boardGroupsPreference.collapsed = withProjectGroupsCollapsed(boardGroupsPreference.collapsed, mode, keys, collapsed);
  writeStored("wb-board-project-groups-collapsed", boardGroupsPreference.collapsed);
  renderBoard();
}

function projectGroupIsCollapsed(mode, key) {
  return isProjectGroupCollapsed(boardGroupsPreference.collapsed, mode, key);
}

function groupCollapseMenu(mode, keys) {
  return [true, false].map(collapsed => ({
    label: collapsed ? "折叠全部分组" : "展开全部分组",
    run: () => setProjectGroupsCollapsed(mode, keys, collapsed),
  }));
}

function projectGroupHandle() {
  return el("span", {class: "drag-handle group-handle", draggable: "true", title: "拖动调整分组顺序",
    "aria-hidden": "true"}, "⋮⋮");
}

function taskStatusKey(status) {
  return (status || "").trim().split(/[\s/]/)[0].toLowerCase();
}
function taskBadge(status) {
  const key = taskStatusKey(status);
  const style = {"in-progress": "modified", blocked: "error", "handed-off": "new", done: "synced"}[key] || "";
  return badge(style, taskStates[key] || status || "无状态");
}
function shortStamp(iso) {
  if (!iso) return "";
  const day = iso.slice(0, 10);
  return (day.slice(0, 4) === state.today.slice(0, 4) ? Number(day.slice(5, 7)) + "月" + Number(day.slice(8)) + "日" :
    day) + (iso.length > 10 ? " " + iso.slice(11, 16) : "");
}
function activity(card) {
  return [card.git?.last_commit_at, card.modified_at].filter(Boolean).sort().pop() || "";
}

async function loadWorkbench({background = false, refresh = false} = {}) {
  if (view === "agent-config") return loadAgentCLI();
  if (view === "workload") return loadWorkload();
  if (!workbenchViews.has(view)) return;
  const current = view;
  if (current === "home" || current === "board") loadAgentStats();
  const tasks = [];
  if (current === "home" || current === "board") {
    tasks.push(api("/task-display-order").then(({order}) => {
      taskDisplayOrder = new Map(order.map((key, index) => [JSON.stringify(key), index]));
    }));
  }
  const generation = current === "board" ? ++wb.boardLoad : current === "projects" ? ++wb.projectsLoad : null;
  const statesReady = !wb.states && current !== "projects" ?
    api("/project-states").then(result => applyStates(result.states)) : Promise.resolve();
  const colorsReady = loadStatusColors().catch(error => { statusColorsRequest = null; throw error; });
  let forceRefreshPromise = null;
  if (current === "home") {
    tasks.push(api("/board?status=active").then(result => { wb.active = result.projects; }));
    tasks.push(api("/project-todos?status=open").then(result => { wb.todos = result.todos; }));
    if (background) tasks.push(api("/state").then(result => {
      if (view === current && !wb.editing) {
        state = result;
        refreshOptions();
      }
    }));
  } else if (current === "board") {
    api("/projects/discoveries").then(result => {
      if (generation === wb.boardLoad && !discoveriesPending) {
        wb.discoveries = result.projects;
        if (view === "board" && !wb.loading) renderBoard();
      }
    }).catch(() => {});
    const records = loadTasks();
    const fetchBoard = (extraQuery = "") => statesReady.then(async () => {
      const keys = Object.keys(projectStates);
      if (Array.isArray(wb.boardProjectFilter)) wb.boardProjectFilter = wb.boardProjectFilter.filter(key => keys.includes(key));
      const chosen = keys.filter(key => filterIncludes(wb.boardProjectFilter, key));
      const results = await Promise.all(chosen.filter(key => wb.boardProjectCounts?.[key] !== 0)
        .map(key => api("/board?status=" + encodeURIComponent(key) + extraQuery)));
      if (generation === wb.boardLoad) wb.board = results.flatMap(result => result.projects);
    });
    tasks.push(records, fetchBoard());
    if (refresh) forceRefreshPromise = fetchBoard("&refresh=true");
    if (!wb.layout) tasks.push(api("/board/layout").then(layout => { wb.layout = layout; }));
  } else {
    if (projectList.mode === "gantt") tasks.push(refreshProjectGanttTasks(false));
    const applyProjectMeta = (result, mergeCached = false) => {
      const previous = mergeCached && Array.isArray(wb.projects) ?
        new Map(wb.projects.map(item => [item.id, item])) : null;
      wb.projects = previous ? result.projects.map(item => {
        const old = previous.get(item.id);
        return old ? {...item, git: item.git ?? old.git, last_activity: item.last_activity || old.last_activity} : item;
      }) : result.projects;
      wb.sources = result.sources;
      wb.missingSources = result.missing_sources || [];
      wb.extraPaths = result.extra_paths || [];
      applyStates(result.states);
    };
    tasks.push(api("/projects?activity=false&git=false&scan=false").then(result => {
      if (generation === wb.projectsLoad) applyProjectMeta(result, true);
    }));
    api("/projects").then(result => {
      if (generation !== wb.projectsLoad) return;
      applyProjectMeta(result, false);
      if (view === "projects" && !wb.renaming && !projectList.openFilter) renderProjects();
    }).catch(() => {});
  }
  tasks.push(statesReady, colorsReady);
  wb.loading = true;
  if (!background) {
    watchTasks();
    renderWorkbench();
  }
  try {
    await Promise.all(tasks);
  } finally {
    if (generation === null || (current === "board" ? generation === wb.boardLoad : current === "projects" ? generation === wb.projectsLoad : true)) {
      wb.loading = false;
      if (view === current && !(background && wb.editing)) renderWorkbench();
    }
  }
  if (forceRefreshPromise) {
    await forceRefreshPromise;
    if (generation === wb.boardLoad && view === "board" && !wb.editing) renderBoard();
  }
}

function renderWorkbench() {
  if (["home", "board"].includes(view) && inlineFeedbackState?.host.isConnected && wb.editing?.inlineFeedback === inlineFeedbackState) return;
  const anchor = pendingTaskCollapse || captureTaskTitleAnchor();
  pendingTaskCollapse = null;
  const titles = {home: "今天", board: "项目看板", projects: "项目管理", workload: "工作量", "agent-config": "配置"};
  document.title = titles[view] + " · AI Agent 工作台";
  if (view === "home") renderHome();
  else if (view === "board") renderBoard();
  else if (view === "agent-config") {
    $("view-summary").textContent = "";
    renderAgentCLI();
  }
  else if (view === "workload") {
    $("view-summary").textContent = "";
    renderWorkload();
  }
  else renderProjects();
  restoreTaskTitleAnchor(anchor);
}

function panel(title, extra, ...body) {
  return el("section", {class: "wb-panel"}, el("header", {class: "wb-panel-head"}, el("h2", {}, title), extra), ...body);
}
function emptyLine(text) {
  return el("p", {class: "todo-empty"}, wb.loading ? "正在读取…" : text);
}
// Shown on 项目看板 and 项目管理 until a source folder is configured (a fresh clone has none).
function noSourcesGuide() {
  if (!Array.isArray(wb.sources) || wb.sources.length) return null;
  return el("div", {class: "no-sources-guide"},
    el("p", {}, "还没有项目来源目录，点「来源目录」添加"),
    button("来源目录", openSourcesPanel, "primary", {"data-action": "open-sources"}));
}
async function openSourcesPanel() {
  if (view !== "projects" && !await switchView("projects")) return;
  projectList.mode = "sources";
  renderProjects();
  $("projects-view").querySelector(".sources-panel input[type=text]")?.focus();
}

function isAgendaInProgress(item, now) {
  return !item.all_day && Date.parse(item.start_at) <= now && now < Date.parse(item.end_at);
}

function isAgendaPast(item, now, includeAllDay = false) {
  if (!item.all_day) return Date.parse(item.end_at) <= now;
  if (!includeAllDay) return false;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return Date.parse(item.end_at) <= midnight.getTime();
}

function updateTodayAgendaRow(row, item, now) {
  row.classList.toggle("agenda-in-progress", isAgendaInProgress(item, now));
  row.classList.toggle("agenda-past", isAgendaPast(item, now));
}

const todayAgenda = new Map();

function refreshTodayAgenda() {
  if (document.hidden || $("home-view").hidden) return;
  const now = Date.now();
  for (const [row, item] of todayAgenda) {
    updateTodayAgendaRow(row, item, now);
  }
}

setInterval(refreshTodayAgenda, 60000);
document.addEventListener("visibilitychange", refreshTodayAgenda);

function agendaRow(item, showProgress = false, expiry = null) {
  const time = item.all_day ? "全天" : item.start_at.slice(11, 16) + "–" + item.end_at.slice(11, 16);
  if (expiry) {
    const row = expiryRow(expiry, time);
    row.classList.add("agenda-row", "agenda-expiry");
    row.style.setProperty("--event-color", eventCalendarColor(item));
    return row;
  }
  const calendar = calendarEntries.get(eventCalendarId(item));
  const name = item.container_name || calendar?.name || "默认日历";
  const row = el("li", {class: "agenda-row"},
    el("span", {class: "agenda-time"}, time),
    el("div", {class: "agenda-detail"},
      button(item.title, () => openItem(item), "todo-title agenda-title", {
        title: [item.title, time, item.location, name].filter(Boolean).join("\n"),
      }),
      showProgress ? el("span", {class: "agenda-progress-label"}, "进行中") : null,
      item.location ? el("span", {class: "agenda-location"}, " · " + item.location) : null));
  row.style.setProperty("--event-color", eventCalendarColor(item));
  if (showProgress) {
    updateTodayAgendaRow(row, item, Date.now());
    todayAgenda.set(row, item);
    row.addEventListener("dblclick", event => {
      if (!event.target.closest("button") && !$("item-dialog").open) openItem(item);
    });
  }
  row.addEventListener("contextmenu", event => showContextMenu(event, eventMenuActions(item)));
  return row;
}

function eventsOn(day, {filterCalendars = false} = {}) {
  const next = step(day, 1);
  return state.items.filter(item => item.kind === "event" && item.sync_state !== "deleted" && item.start_at &&
      item.end_at && item.start_at < next + "T00:00:00" && item.end_at > day + "T00:00:00" &&
      (!filterCalendars || filterIncludes(homeCalendarFilter.calendar, eventCalendarId(item))))
    .sort((a, b) => Number(b.all_day) - Number(a.all_day) || a.start_at.localeCompare(b.start_at));
}

const wbUndoStack = [];
let wbUndoBusy = false;
const WB_UNDO_LIMIT = 20;

function pushUndo(label, undoFn) {
  const entry = {label, undo: undoFn, used: false};
  wbUndoStack.push(entry);
  if (wbUndoStack.length > WB_UNDO_LIMIT) wbUndoStack.shift();
  return button("撤销", () => runUndoEntry(entry), "toast-action");
}

async function runUndoEntry(entry = null) {
  if (wbUndoBusy) return;
  const target = entry || wbUndoStack.at(-1);
  if (!target || target.used) return;
  target.used = true;
  const idx = wbUndoStack.indexOf(target);
  if (idx >= 0) wbUndoStack.splice(idx, 1);
  wbUndoBusy = true;
  try {
    await target.undo();
    toast("已撤销：" + target.label, "success", null, 3000);
  } catch (error) {
    toast("撤销失败：" + error.message, "error");
  } finally {
    wbUndoBusy = false;
  }
}

function toastWithUndo(message, label, undoFn) {
  const undoBtn = pushUndo(label, undoFn);
  toast(message, "success", undoBtn, 8000);
}

async function restoreProjectStatuses(pairs) {
  const byStatus = new Map();
  for (const [id, prevStatus] of pairs) {
    if (!prevStatus) continue;
    if (!byStatus.has(prevStatus)) byStatus.set(prevStatus, []);
    byStatus.get(prevStatus).push(id);
  }
  for (const [prevStatus, ids] of byStatus) {
    await api("/projects", "POST", {ids, status: prevStatus});
  }
  await loadWorkbench();
}

document.addEventListener("keydown", event => {
  if (event.isComposing || event.defaultPrevented) return;
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
  if (event.key.toLowerCase() !== "z") return;
  if (!["board", "projects", "home"].includes(view)) return;
  if (document.querySelector("dialog[open]")) return;
  if (event.target?.closest?.("input, textarea, select, [contenteditable='true'], [contenteditable='']")) return;
  if (!wbUndoStack.length) return;
  event.preventDefault();
  runUndoEntry();
});

function projectTodoRow(todo, {showProject = false} = {}) {
  const done = todo.status === "done";
  const box = el("input", {type: "checkbox", "aria-label": (done ? "取消完成 " : "完成 ") + todo.title});
  box.checked = done;
  box.addEventListener("change", () => action(box, async () => {
    const prevStatus = done ? "done" : "open";
    const nextStatus = box.checked ? "done" : "open";
    await api("/project-todos/" + todo.id, "PATCH", {status: nextStatus});
    await loadWorkbench();
    const label = (nextStatus === "done" ? "完成" : "取消完成") + "「" + todo.title + "」";
    toastWithUndo("已" + label, label, async () => {
      await api("/project-todos/" + todo.id, "PATCH", {status: prevStatus});
      await loadWorkbench();
    });
  }));
  const remove = button("×", async event => {
    const control = event.currentTarget;
    if (!await askConfirm({title: "删除项目待办", message: "删除项目待办「" + todo.title + "」？", confirmLabel: "删除", danger: true})) return;
    action(control, async () => {
      await api("/project-todos/" + todo.id, "DELETE");
      await loadWorkbench();
    });
  }, "icon-btn wb-remove", {title: "删除", "aria-label": "删除 " + todo.title});
  const edit = async event => {
    if (showProject && (event?.ctrlKey || event?.metaKey || event?.shiftKey || event?.altKey)) return;
    const title = await askText({title: "修改待办", label: "标题", value: todo.title});
    if (title === null || title.trim() === todo.title) return;
    action(null, async () => {
      await api("/project-todos/" + todo.id, "PATCH", {title});
      await loadWorkbench();
    });
  };
  const promote = done ? null : button("转为任务", event => {
    event.stopPropagation();
    action(event.currentTarget, async () => {
      const task = await api("/projects/" + todo.project_id + "/tasks", "POST",
        {title: todo.title, notes: todo.notes || "", from_todo: todo.id});
      await loadWorkbench();
      toast("已转为待规划任务 " + task.id + "，选中它后点「复制选中的规划提示词」交给 AI");
    });
  }, "link mini-link", {title: "转为待规划的 Agent 任务"});
  const row = el("li", {class: "todo-row wb-todo" + (showProject ? " home-project-todo" : "") + (done ? " done" : "")}, box,
    el("div", {class: "todo-detail"}, button(todo.title, edit, "todo-title", {title: showProject ? todo.title : "点击修改"}),
      showProject ? el("span", {class: "todo-meta", title: todo.project_name}, todo.project_name) : null),
    el("div", {class: "todo-tools"}, promote, remove));
  if (showProject) {
    selectableBoardRow(row, "todo", todo, null);
    row.addEventListener("contextmenu", event => {
      pickContextRow(row);
      const selected = boardSelectedItems();
      if (selected.length > 1) return showBoardBatchMenu(event, selected);
      const run = todoActions(todo);
      showContextMenu(event, buildSingleTodoMenu(todo, {view: edit, edit, run}));
    });
  }
  return row;
}

// Inline editors on the board. Only one is open at a time; switching away from unsaved edits asks first.
function editorOpen(kind, key) {
  return wb.editing?.kind === kind && wb.editing.key === key;
}
async function leaveEditor() {
  if (wb.editing?.dirty && !await confirmDiscard()) return false;
  wb.editing = null;
  return true;
}
// Opens an item's panel in place: mode "view" (single click) or "edit" (double click). A single
// click on an item already shown closes it again when toggle is set. Returns whether it is open.
async function openInline(kind, key, values, mode, toggle = false) {
  const outlook = currentOutlookEditor();
  if (outlook && !await outlook.close()) return false;
  if (editorOpen(kind, key)) {
    if (toggle) {
      await closeEditor();
      return false;
    }
    if (wb.editing.mode === mode) return true;
    if (mode === "view") return true; // a stray click must not throw away an edit in progress
    wb.editing.mode = mode;
  } else {
    if (!await leaveEditor()) return false;
    wb.editing = {kind, key, mode, values: {...values}, original: {...values}, dirty: false, feedback: null};
  }
  renderWorkbench();
  if (mode === "edit") {
    const control = $(view + "-view").querySelector(".inline-title-input, [data-editor] [data-focus]");
    control?.focus({preventScroll: true});
    if (kind === "todo") control?.select();
  }
  return true;
}
// Leaves edit mode for the read-only view of the same item, dropping unsaved text.
async function leaveEditMode() {
  if (wb.editing?.dirty && !await confirmDiscard()) return;
  wb.editing = {...wb.editing, mode: "view", dirty: false, feedback: null, values: {...wb.editing.original}};
  renderWorkbench();
}
// Double click inside an expanded, read-only panel switches it to editing.
function editOnDouble(panel, edit) {
  panel.addEventListener("dblclick", event => {
    event.stopPropagation();
    if (event.target.closest("button, a, input, textarea, select")) return;
    getSelection()?.removeAllRanges();
    edit();
  });
  panel.title = "双击内容进入编辑";
  return panel;
}

// Clicking the row toggles details; its inline controls handle their own actions.
let boardRowClickTimer = null;
function onRowClick(node, expand, edit, activeView = "board") {
  const rowGesture = event => !event.altKey && !getSelection()?.toString() && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
    !event.target.closest("input, .task-number, .todo-tools, .board-editor-row, .board-project-tag, .outlook-todo-detail");
  node.addEventListener("click", event => {
    if (!rowGesture(event)) return;
    if (activeView === "home" && !event.target.closest(".todo-title, .todo-detail")) return;
    clearTimeout(boardRowClickTimer);
    if (event.detail > 1) return;
    const open = () => {
      if (!node.isConnected || view !== activeView) return;
      getSelection()?.removeAllRanges();
      expand();
    };
    if (event.detail === 0) open();
    else boardRowClickTimer = setTimeout(open, 240);
  });
  node.addEventListener("dblclick", event => {
    if (!rowGesture(event)) return;
    clearTimeout(boardRowClickTimer);
    getSelection()?.removeAllRanges();
    edit();
  });
  return node;
}
async function showSavedBoardItem(values) {
  Object.assign(wb.editing, {mode: "view", dirty: false, feedback: null, values: {...values}, original: {...values}});
  await loadWorkbench();
  $(view + "-view").querySelector(".board-editor-row > .board-editor")?.focus({preventScroll: true});
  toast("已保存", "success");
}
async function closeEditor() {
  const anchor = captureTaskTitleAnchor();
  if (!await leaveEditor()) return;
  pendingTaskCollapse = anchor;
  renderWorkbench();
}
let unsavedHintTimer = null;
function dismissInlineDetailOutside(event) {
  if (event.button !== 0 || busy || tk.dragging || wb.dragging) return;
  if (event.target === document.documentElement && event.clientX >= event.target.clientWidth) return; // page scrollbar
  if (event.ctrlKey || event.metaKey || event.shiftKey ||
      event.target.closest(".context-menu, dialog, #toast, #board-selection, .state-picker-menu, .todo-tools, .task-dependency-marker, .task-number, .wb-add, [draggable=true]")) return;
  const activeOutlook = currentOutlookEditor();
  const outlook = activeOutlook?.view === view ? activeOutlook : null;
  const boardDetail = wb.editing ? currentBoardDetail() : null;
  const panel = outlook?.panel || boardDetail?.panel;
  const row = outlook?.row || boardDetail?.row;
  if (!panel || panel.contains(event.target)) return;
  if (outlook && (event.altKey || event.target.closest(".outlook-category-picker, .board-choice"))) return;
  if (row?.contains(event.target)) return;
  const selection = getSelection();
  if (selection?.rangeCount && !selection.isCollapsed && [...selection.getRangeAt(0).getClientRects()].some(
    rect => event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom)) return;

  const otherRow = event.target.closest(".task-card, .task-row, .board-todo, .outlook-list-row");
  const opensAnother = otherRow && !event.target.closest(".board-choice, .todo-tools");
  if (opensAnother) return; // The row click goes through openInline and confirms dirty edits.
  if (outlook ? outlook.dirty : wb.editing.dirty) {
    const body = panel.querySelector(".board-editor");
    let hint = body?.querySelector(".inline-unsaved-hint");
    if (body && !hint) {
      hint = el("p", {class: "inline-unsaved-hint", role: "status"}, "有未保存的修改，保存（Ctrl+S）或取消（Esc）");
      body.prepend(hint);
    }
    clearTimeout(unsavedHintTimer);
    unsavedHintTimer = setTimeout(() => hint?.remove(), 3200);
    return;
  }

  if (outlook) outlook.close();
  else dismissBoardDetail(boardDetail);
  if (!event.target.closest("button, a[href], input, select, textarea, [tabindex]")) event.preventDefault();
  (row?.matches("[tabindex]") ? row : row?.querySelector(".todo-title"))?.focus({preventScroll: true});
}

// Esc folds whatever is expanded on the today page or the board, wherever the focus is.
function closeInlineDetailOnEscape(event) {
  if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || !["home", "board"].includes(view) || !wb.editing ||
      document.querySelector("dialog[open], .context-menu")) return;
  if (tk.picked.size && !event.target.closest("input:not([type=checkbox]),textarea,select,[contenteditable=true]")) return;
  event.preventDefault();
  event.stopPropagation();
  closeEditor();
}

let pendingTaskCollapse = null;
let lastCollapsedTaskRow = null;
function captureTaskTitleAnchor() {
  if (!["home", "board"].includes(view)) return null;
  const detail = wb.editing?.kind === "task" ? currentBoardDetail() : null;
  const board = $(view + "-view");
  const row = detail?.row || (!wb.editing && lastCollapsedTaskRow?.view === view
    ? board.querySelector('[data-key="' + CSS.escape(lastCollapsedTaskRow.key) + '"]') : null);
  const title = detail?.panel.querySelector(".task-sticky-title") || row?.querySelector(".task-row-title");
  if (!row?.dataset.key || !title) return null;
  const rowTitle = row.querySelector(".task-row-title");
  const visibleTitle = rowTitle?.getClientRects().length && rowTitle.getBoundingClientRect().top >= 56
    ? rowTitle : title;
  const top = visibleTitle.getBoundingClientRect().top;
  const neighbors = [...board.querySelectorAll(".task-row[data-key]")].filter(node => node !== row)
    .map(node => ({key: node.dataset.key, top: node.querySelector(".task-row-title")?.getBoundingClientRect().top}))
    .filter(item => item.top >= 0 && item.top < innerHeight)
    .sort((a, b) => Math.abs(a.top - top) - Math.abs(b.top - top));
  return {view, key: row.dataset.key, top, neighbors, panelTop: detail?.panel.getBoundingClientRect().top};
}
function restoreTaskTitleAnchor(anchor) {
  if (!anchor || anchor.view !== view) return;
  const board = $(view + "-view");
  for (const target of [anchor, ...anchor.neighbors]) {
    const row = board.querySelector('[data-key="' + CSS.escape(target.key) + '"]');
    const title = row?.querySelector(".task-row-title");
    if (!title || (!title.getClientRects().length && !row.nextElementSibling?.querySelector(".task-sticky-title"))) continue;
    const sticky = wb.editing?.kind === "task" && row.classList.contains("editing")
      ? row.nextElementSibling?.querySelector(".task-sticky-title") : null;
    const panel = sticky ? row.nextElementSibling : null;
    const node = panel && anchor.panelTop != null ? panel : title;
    const desiredTop = panel && anchor.panelTop != null ? anchor.panelTop : target.top;
    // Use the normal row position when collapsed, including after status regrouping.
    let scroller = node.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    scroller = scroller || document.scrollingElement;
    scroller.scrollTop += node.getBoundingClientRect().top - desiredTop;
    if (!wb.editing) lastCollapsedTaskRow = {view, key: target.key};
    break;
  }
}
function collapseDispatchedTask(task) {
  if (!editorOpen("task", taskKey(task)) || wb.editing.mode !== "view") return;
  pendingTaskCollapse = captureTaskTitleAnchor();
  wb.editing = null;
}

function currentBoardDetail() {
  if (!["home", "board"].includes(view)) return null;
  const board = $(view + "-view");
  const panel = board.querySelector(".board-editor-row:not(.outlook-todo-detail), .task-drawer");
  if (!panel) return null;
  const row = panel.classList.contains("task-drawer") ? board.querySelector(".task-card.selected") : panel.previousElementSibling;
  return {panel, row};
}

function dismissBoardDetail(detail) {
  const anchor = captureTaskTitleAnchor();
  wb.editing = null;
  if (!detail) return;
  const {panel, row} = detail;
  panel.closest(".status-layout")?.classList.remove("with-panel");
  panel.remove();
  row?.classList.remove("editing", "selected");
  row?.setAttribute("aria-expanded", "false");
  const todoTitle = row?.querySelector(".todo-title");
  if (todoTitle) {
    row.querySelector(".inline-title-input")?.remove();
    todoTitle.hidden = false;
    todoTitle.setAttribute("aria-expanded", "false");
  }
  restoreTaskTitleAnchor(anchor);
}

function fitTextarea(control) {
  if (!control.isConnected || !control.getClientRects().length) return;
  const scroll = control.scrollTop;
  control.style.height = "auto";
  control.style.overflowY = "hidden";
  const border = control.offsetHeight - control.clientHeight;
  control.style.height = Math.max(control.offsetHeight, control.scrollHeight + border) + "px";
  if (control.scrollHeight > control.clientHeight) control.style.overflowY = "auto";
  control.scrollTop = scroll;
}
function autoGrow(control) {
  control.rows = 4;
  control.classList.add("auto-grow");
  control.addEventListener("input", () => fitTextarea(control));
  requestAnimationFrame(() => fitTextarea(control));
  return control;
}
addEventListener("resize", () => document.querySelectorAll("textarea.auto-grow").forEach(fitTextarea));

// A text control bound to the open editor's values, so redraws keep what was typed.
function editorInput(name, attrs = {}, multiline = false, editing = wb.editing) {
  const control = multiline ? autoGrow(el("textarea", attrs)) : input("text", "", attrs);
  control.value = editing.values[name] ?? "";
  control.addEventListener("input", () => {
    editing.values[name] = control.value;
    editing.dirty = true;
  });
  return control;
}
function inlineTitleInput(label, editing = wb.editing) {
  const control = editorInput("title", {class: "inline-title-input", "aria-label": label, "data-focus": ""}, false, editing);
  control.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    pressSave(control);
  });
  return control;
}

function editorForm(fields, onSave, onCancel = leaveEditMode, onEscape = closeEditor) {
  const save = button("保存", event => action(event.currentTarget, onSave), "primary", {"data-save": "", title: saveHint()});
  const form = el("div", {class: "board-editor", "data-editor": ""}, fields,
    el("div", {class: "form-actions editor-actions"}, button("取消", onCancel, "outline", {"data-cancel": ""}), save));
  moveEditorActions(form);
  form.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    }
  });
  return form;
}
function stampShort(iso) {
  return iso ? iso.slice(5, 10) + " " + iso.slice(11, 16) : "";
}

function boardChoice(item) {
  return el("input", {type: "checkbox", class: "board-choice", "aria-label": "选择 " + item.title});
}
function boardItemKey(kind, item) {
  return JSON.stringify([kind, item.project_id, item.id]);
}
function boardSelectedItems() {
  return [...$(view === "home" ? "home-view" : "board-view").querySelectorAll(".board-selectable")]
    .filter(row => tk.picked.has(row.dataset.key)).map(row => row.boardItem);
}
function homeBoardScope(row) {
  const scope = row.closest("[data-home-select]");
  if (!scope) return null;
  clearTodoSelection();
  if (tk.anchor && ![...scope.querySelectorAll(".board-selectable")].some(node => node.dataset.key === tk.anchor)) {
    clearPicked();
  }
  return scope;
}
function pickContextRow(row) {
  if (view === "home" && row) homeBoardScope(row);
  if (row && !tk.picked.has(row.dataset.key)) {
    tk.picked = new Set([row.dataset.key]);
    tk.anchor = row.dataset.key;
    paintPicked();
  }
}
function selectableBoardRow(row, kind, item, box) {
  row.classList.add("board-selectable");
  row.dataset.key = boardItemKey(kind, item);
  row.boardItem = {kind, item};
  const pick = event => pickBoardItem(row, event, view === "home" ? homeBoardScope(row) : $("board-view"),
    ".board-selectable", Boolean(box));
  box?.addEventListener("click", event => {
    event.stopPropagation();
    pick(event);
  });
  row.addEventListener("click", event => {
    if (!box) {
      if (event.altKey || getSelection()?.toString() ||
          event.target.closest("input, textarea, select, a, .todo-tools, button:not(.todo-title)")) return;
      return pick(event);
    }
    if (!(event.ctrlKey || event.metaKey || event.shiftKey) || event.target.closest(".todo-tools, .board-project-tag")) return;
    event.preventDefault();
    pick(event);
  });
  return row;
}
function createTaskFromTodo(todo) {
  return api("/projects/" + todo.project_id + "/tasks", "POST",
    {title: todo.title, notes: todo.notes || "", from_todo: todo.id});
}

function updateBoardTodo(todo, status) {
  return status ? api("/project-todos/" + todo.id, "PATCH", {status}) :
    api("/project-todos/" + todo.id, "DELETE");
}

async function openProjectTodoMove(selection) {
  const todos = selection.filter(({kind}) => kind === "todo").map(({item}) => item);
  if (!todos.length || !await leaveEditor()) return;
  const target = projectPicker({list: true, exclude: todos.map(todo => todo.project_id)});
  let pending = todos;
  const feedback = el("div", {role: "status"});
  const submit = button("移动 " + pending.length + " 条", event => action(event.currentTarget, async () => {
    if (!target.value) throw new Error("请选择目标项目");
    const result = await api("/project-todos/move", "POST", {
      target_id: target.value, items: pending.map(todo => ({id: todo.id, source_id: todo.project_id})),
    });
    if (result.moved.length) await loadWorkbench();
    if (!result.failures.length) {
      $("dialog").close();
      toast("已移动 " + result.moved.length + " 条待办", "success");
      return;
    }
    const titles = new Map(pending.map(todo => [todo.id, todo.title]));
    const failed = new Set(result.failures.map(item => item.id));
    pending = pending.filter(todo => failed.has(todo.id));
    const existing = result.moved.length ? "已移动 " + result.moved.length + " 条。" : "";
    feedback.replaceChildren(el("p", {}, existing + "以下待办移动失败，可以重试："),
      el("ul", {}, result.failures.map(item => el("li", {}, titles.get(item.id) + " · " + item.error))));
    submit.textContent = "重试 " + pending.length + " 条";
  }, dialogError), "primary");
  dialog("移动项目待办", el("p", {}, todos.map(todo => todo.title).join("、")), target, feedback,
    el("div", {class: "form-actions"}, button("取消", () => $("dialog").close()), submit));
}

function todoActions(todo) {
  const done = todo.status === "done";
  return {
    toggle: control => action(control, async () => {
      await updateBoardTodo(todo, done ? "open" : "done");
      await loadWorkbench();
      toast(done ? "已重新打开「" + todo.title + "」" : "已完成，可在「已完成」中找回");
    }),
    remove: async control => {
      if (!await askConfirm({title: "删除项目待办", message: "删除项目待办「" + todo.title + "」？", confirmLabel: "删除", danger: true})) return;
      action(control, async () => {
        await updateBoardTodo(todo);
        if (editorOpen("todo", String(todo.id))) wb.editing = null;
        await loadWorkbench();
      });
    },
    promote: control => convertBoardItems([{kind: "todo", item: todo}], "task", control),
  };
}

let activeOutlookEditor;
function currentOutlookEditor() {
  if (!activeOutlookEditor?.panel.isConnected) activeOutlookEditor = null;
  return activeOutlookEditor;
}
function outlookInline(item, row, title, refresh = reload) {
  const readOnly = !writable(item);
  const details = el("li", {class: "board-editor-row outlook-todo-detail"});
  const titleArea = title.parentElement;
  let mode = "";
  let editing;
  let titleInput;
  async function close(toView = false) {
    if (editing?.dirty && !await confirmDiscard()) return false;
    editing = null;
    titleInput?.remove();
    titleInput = null;
    title.hidden = false;
    mode = "";
    title.setAttribute("aria-expanded", "false");
    details.remove();
    if (activeOutlookEditor === editor) activeOutlookEditor = null;
    if (toView) await open("view");
    return true;
  }
  async function open(next, toggle = false) {
    if (next === "edit" && readOnly) return;
    if (mode === next) {
      if (toggle) await close();
      return;
    }
    if (mode === "edit" && next === "view") {
      if (toggle) await close();
      return;
    }
    const active = currentOutlookEditor();
    if (active && active !== editor && !await active.close()) return;
    if (wb.editing) {
      if (wb.editing.dirty && !await confirmDiscard()) return;
      dismissBoardDetail(currentBoardDetail());
    }
    if (mode && !await close()) return;
    editor.view = view;
    activeOutlookEditor = editor;
    mode = next;
    title.setAttribute("aria-expanded", "true");
    row.after(details);
    if (next === "view") {
      const importance = {low: "低", normal: "普通", high: "重要"}[item.importance] || "普通";
      const card = el("div", {class: "board-editor", tabindex: "-1"},
        item.notes?.trim() ? markdown(item.notes) : el("p", {class: "muted"}, "没有说明"),
        el("p", {class: "todo-meta"}, [item.due_date || "无截止日期", item.container_name,
          importance, ...(item.categories || [])].filter(Boolean).join(" · ")));
      details.replaceChildren(card);
      card.focus({preventScroll: true});
      return;
    }
    editing = {values: {title: item.title, notes: item.notes || ""}, dirty: false};
    titleInput = inlineTitleInput("待办标题", editing);
    title.hidden = true;
    titleArea.append(titleInput);
    const notes = editorInput("notes", {"aria-label": "待办说明", placeholder: "补充说明（可选，支持 Markdown）"}, true, editing);
    rejectOutlookImagePaste(notes);
    const due = dateControl(item.due_date, "截止日期");
    const lists = containers("todo", false);
    if (!lists.some(([id]) => id === item.container_id)) lists.push([item.container_id || "", item.container_name || "默认待办列表"]);
    const list = select(lists, item.container_id || "", {"aria-label": "列表"});
    const importance = select([["low", "低"], ["normal", "普通"], ["high", "重要"]],
      item.importance || "normal", {"aria-label": "重要性"});
    const names = [...new Set([...(item.categories || []), ...categoryOptions()])];
    const categorySummary = el("summary", {}, "分类");
    const choices = names.map(name => {
      const box = el("input", {type: "checkbox", value: name, checked: (item.categories || []).includes(name)});
      return el("label", {}, box, name);
    });
    const categories = el("details", {class: "outlook-category-picker"}, categorySummary,
      el("div", {class: "outlook-category-options"}, choices.length ? choices : el("span", {}, "没有可用分类")));
    const selectedCategories = () => [...categories.querySelectorAll("input:checked")].map(box => box.value);
    const updateCategories = () => {
      const picked = selectedCategories();
      categorySummary.textContent = picked.length ? "分类（" + picked.length + "）" : "＋分类";
      categorySummary.title = picked.join(" · ");
    };
    updateCategories();
    categories.addEventListener("change", updateCategories);
    const properties = el("div", {class: "outlook-todo-fields"}, itemDateField("截止日期", due), list, importance, categories);
    properties.addEventListener("change", () => { editing.dirty = true; });
    const form = editorForm([notes, properties], async () => {
      const {title, notes} = editing.values;
      if (!title.trim()) {
        toast("请填写待办标题", "warning");
        titleInput.focus();
        return;
      }
      await api("/items/" + item.local_id, "PATCH", {title, notes, due_date: due.value || null,
        container_id: list.value, importance: importance.value, categories: selectedCategories()});
      editing.dirty = false;
      await close();
      localSaveToast();
      await refresh().catch(error => toast("已保存到本地，但刷新失败：" + error.message, "warning"));
    }, () => close(true), () => close());
    details.replaceChildren(form);
    titleInput.focus({preventScroll: true});
    titleInput.select();
  }
  const editor = {panel: details, row, close, get dirty() { return editing?.dirty; }};
  function dismissOnEscape(event) {
    if (event.key !== "Escape" || !mode) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }
  row.addEventListener("keydown", dismissOnEscape);
  details.addEventListener("keydown", dismissOnEscape);
  const expand = () => open("view", true);
  const show = () => open("view");
  const edit = () => open("edit");
  editOnDouble(details, edit);
  return {expand, show, edit, readOnly};
}

function boardTodoRow(todo, {home = false} = {}) {
  const done = todo.status === "done";
  const key = String(todo.id);
  const values = {title: todo.title, notes: todo.notes || ""};
  const show = () => openInline("todo", key, values, "view", true);
  const view = () => openInline("todo", key, values, "view");
  const edit = () => openInline("todo", key, values, "edit");
  const run = todoActions(todo);
  const box = home ? null : boardChoice(todo);
  const remove = button("×", event => run.remove(event.currentTarget), "icon-btn wb-remove",
    {title: "删除", "aria-label": "删除 " + todo.title});
  const promote = done ? null : button("转为任务", event => {
    event.stopPropagation();
    run.promote(event.currentTarget);
  }, "link mini-link", {title: "转为待规划的 Agent 任务"});
  const notes = (todo.notes || "").trim();
  const open = editorOpen("todo", key);
  const editing = open && wb.editing.mode === "edit";
  const title = button([todo.title, notes ? el("span", {class: "notes-mark", "aria-label": "有说明"}, "≡") : null],
    null, "todo-title", {title: (notes ? notes.slice(0, 200) + "\n\n" : "") + "单击展开 / 折叠 · 右键更多",
      "aria-expanded": String(open)});
  title.hidden = editing;
  const row = el("li", {class: "todo-row wb-todo board-todo" + (home ? " home-task-todo" : "") + (done ? " done" : "") + (open ? " editing" : "")}, box,
    el("span", {class: "task-row-status"},
      done ? taskPill("done") : el("span", {class: "pill task-filter-neutral"}, el("i", {"aria-hidden": "true"}), "待办")),
    el("div", {class: "todo-detail"}, title, editing ? inlineTitleInput("待办标题") : null),
    el("div", {class: "todo-tools"},
      done ? el("span", {class: "todo-meta", title: "完成时间"}, stampShort(todo.done_at)) : null,
      promote, remove),
    home ? el("span", {class: "todo-meta home-task-project", title: todo.project_name}, todo.project_name) : null);
  selectableBoardRow(row, "todo", todo, box);
  onRowClick(row, show, edit, home ? "home" : "board");
  row.addEventListener("contextmenu", event => {
    pickContextRow(row);
    const selected = boardSelectedItems();
    if (selected.length > 1) return showBoardBatchMenu(event, selected);
    showContextMenu(event, buildSingleTodoMenu(todo, {view, edit, run}));
  });
  if (!open) return row;
  if (wb.editing.mode === "view") {
    const view = el("div", {class: "board-editor todo-view", tabindex: "-1"},
      notes ? imageMarkdown(notes, "todo", todo) :
        el("p", {class: "task-empty"}, "没有说明，双击这里或点「编辑」补充"),
      done ? el("p", {class: "todo-meta"}, "完成于 " + stampShort(todo.done_at)) : null,
      el("div", {class: "form-actions"}, button("编辑", edit, "outline", {title: "也可以右键选「编辑」"}),
        button("收起", () => closeEditor(), "outline", {"data-cancel": "", title: "也可以再次单击或按 Esc"})));
    editOnDouble(view, edit);
    view.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeEditor();
      }
    });
    return [row, el("li", {class: "board-editor-row"}, view)];
  }
  const editingState = wb.editing;
  const uploads = editingState.imageUploads ??= new Set();
  const text = editorInput("notes", {"aria-label": "待办说明", "data-todo-notes": "",
    placeholder: "补充说明（可选，支持 Markdown）"}, true);
  attachImageInput(text, {kind: "todo", projectId: todo.project_id, id: todo.id, uploads,
    currentControl: () => wb.editing === editingState && editingState.mode === "edit" ?
      $(home ? "home-view" : "board-view").querySelector("[data-todo-notes]") : null});
  return [row, el("li", {class: "board-editor-row"}, editorForm(text, async () => {
    if (uploads.size) return toast("请等图片上传完成后再保存", "warning");
    const {title, notes} = wb.editing.values;
    if (!title.trim()) {
      toast("请填写待办标题", "warning");
      row.querySelector(".inline-title-input").focus();
      return;
    }
    const saved = await api("/project-todos/" + todo.id, "PATCH", {title, notes});
    await showSavedBoardItem({title: saved.title, notes: saved.notes || ""});
  }))];
}

let taskDrag;
let taskDisplayOrder = new Map();

function sortDisplayedTasks(entries, getTask = entry => entry) {
  const key = task => JSON.stringify([task.project_id, task.id]);
  const rank = entry => taskDisplayOrder.get(key(getTask(entry))) ?? Infinity;
  const projects = new Map();
  for (const entry of entries) {
    const project = getTask(entry).project_id;
    if (!projects.has(project)) projects.set(project, []);
    projects.get(project).push(entry);
  }
  return [...entries].sort((a, b) => rank(a) - rank(b))
    .map(entry => projects.get(getTask(entry).project_id).shift());
}

function projectTaskNodes(row) {
  const scope = row.closest("#board-view");
  const projectId = row.boardItem?.item?.project_id;
  if (!scope || !projectId) return [];
  const bucket = row.dataset.taskBucket;
  return [...scope.querySelectorAll(".task-row[data-task-bucket]")].filter(node =>
    node.dataset.taskBucket === bucket && node.boardItem?.kind === "task" &&
    node.boardItem.item.project_id === projectId);
}

function activeDependencyChain(task, nodes) {
  const byId = new Map(nodes.map(node => [node.boardItem.item.id, node]));
  if (!byId.has(task.id)) return null;
  const neighbors = new Map();
  const link = (a, b) => {
    if (!neighbors.has(a)) neighbors.set(a, new Set());
    neighbors.get(a).add(b);
  };
  for (const node of nodes) {
    const item = node.boardItem.item;
    for (const depId of new Set(item.waiting_on || [])) {
      if (depId === item.id || !byId.has(depId)) continue;
      link(item.id, depId);
      link(depId, item.id);
    }
  }
  const seen = new Set([task.id]);
  const pending = [task.id];
  while (pending.length) {
    for (const next of neighbors.get(pending.pop()) || []) {
      if (!seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  if (seen.size < 2) return null;
  const domOrder = nodes.map(node => node.boardItem.item.id).filter(id => seen.has(id));
  const domRank = new Map(domOrder.map((id, index) => [id, index]));
  const indegree = new Map(domOrder.map(id => [id, 0]));
  const dependents = new Map(domOrder.map(id => [id, []]));
  for (const id of domOrder) {
    const item = byId.get(id).boardItem.item;
    for (const depId of new Set(item.waiting_on || [])) {
      if (depId === id || !seen.has(depId)) continue;
      indegree.set(id, indegree.get(id) + 1);
      dependents.get(depId).push(id);
    }
  }
  const ordered = [];
  const ready = domOrder.filter(id => indegree.get(id) === 0);
  while (ready.length) {
    ready.sort((a, b) => domRank.get(a) - domRank.get(b));
    const id = ready.shift();
    ordered.push(id);
    for (const next of dependents.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) ready.push(next);
    }
  }
  if (ordered.length < seen.size) {
    const placed = new Set(ordered);
    ordered.push(...domOrder.filter(id => !placed.has(id)));
  }
  return ordered;
}

function clearTaskDrag() {
  for (const node of document.querySelectorAll(".task-row.is-dep-linked-drag, .task-row.is-dep-linked-hover")) {
    node.classList.remove("is-dep-linked-drag", "is-dep-linked-hover");
  }
  if (!taskDrag) return;
  taskDrag.cleanup?.();
  clearTransferMarker();
  for (const node of taskDrag.rows) node.classList.remove("dragging", "drop-before", "drop-after");
  for (const zone of taskDrag.zones) zone.classList.remove("task-drop-zone");
  taskDrag = null;
  tk.dragging = null;
}

function attachTaskDragBadge(drag, text, event, rect) {
  const badge = el("div", {class: "dep-drag-badge", role: "status"}, text);
  document.body.append(badge);
  const place = event => {
    if (!event.clientX && !event.clientY) return;
    badge.style.left = Math.max(8, Math.min(window.innerWidth - 16, event.clientX + 16)) + "px";
    badge.style.top = Math.max(8, Math.min(window.innerHeight - 16, event.clientY + 18)) + "px";
  };
  place(event);
  if (!badge.style.left) {
    badge.style.left = (rect.left + 16) + "px";
    badge.style.top = (rect.top + 18) + "px";
  }
  window.addEventListener("dragover", place, true);
  window.addEventListener("drag", place, true);
  drag.cleanup = () => {
    window.removeEventListener("dragover", place, true);
    window.removeEventListener("drag", place, true);
    badge.remove();
  };
}

function applyTaskOrderResult(projectId, tasks) {
  ++tk.version;
  for (const card of [...(wb.board || []), ...(wb.active || [])]) {
    if (card.id === projectId) card.tasks = tasks;
  }
  if (tk.tasks) {
    const fresh = tasks[Symbol.iterator]();
    tk.tasks = tk.tasks.map(entry => entry.project_id === projectId ? fresh.next().value : entry)
      .filter(Boolean);
    tk.tasks.push(...fresh);
  }
  if (view === "board" || view === "home") renderWorkbench();
}

function clearTransferMarker() {
  document.querySelectorAll(".task-transfer-target, .task-transfer-before, .task-transfer-after").forEach(node =>
    node.classList.remove("task-transfer-target", "task-transfer-before", "task-transfer-after"));
}

function markTaskTransfer(card, row, after) {
  clearTransferMarker();
  document.querySelectorAll(".task-row.drop-before, .task-row.drop-after").forEach(node =>
    node.classList.remove("drop-before", "drop-after"));
  card.classList.add("task-transfer-target");
  if (row) row.classList.add(after ? "task-transfer-after" : "task-transfer-before");
}

async function transferDraggedTasks(targetId, target = null, after = false) {
  const {sourceId, picked} = taskDrag;
  clearTaskDrag();
  try {
    const result = await api("/projects/" + sourceId + "/task-transfer", "POST",
      {ids: picked.map(key => JSON.parse(key)[2]), target_id: targetId, target, after});
    setBoardTaskSort("manual");
    clearPicked();
    await loadWorkbench({background: true});
    if (wb.editing?.mode === "view") renderWorkbench();
    const renamed = Object.entries(result.id_mapping || {}).filter(([old, next]) => old !== next);
    toast("已移动 " + picked.length + " 项任务" + (renamed.length ? "，新编号：" + renamed.map(([old, next]) => old + " → " + next).join("、") : ""));
  } catch (error) {
    toast(error.message, "warning");
  }
}

function bindTaskDrag(row, task, shared) {
  const bucket = JSON.stringify(shared ? ["", task.status, task.archived] : [task.project_id, task.archived]);
  row.dataset.taskBucket = bucket;
  let hoverLinked = [];
  const clearHoverLinked = () => {
    for (const node of hoverLinked) node.classList.remove("is-dep-linked-hover");
    hoverLinked = [];
  };
  row.addEventListener("pointerenter", () => {
    if (shared || taskDrag) return;
    clearHoverLinked();
    const nodes = projectTaskNodes(row);
    const highlightIds = new Set();
    for (const member of row.packUnit?.tasks || []) highlightIds.add(member.id);
    const chain = activeDependencyChain(task, nodes);
    if (chain) for (const id of chain) highlightIds.add(id);
    if (highlightIds.size < 2) return;
    const byId = new Map(nodes.map(node => [node.boardItem.item.id, node]));
    hoverLinked = [...highlightIds].map(id => byId.get(id)).filter(Boolean);
    for (const node of hoverLinked) node.classList.add("is-dep-linked-hover");
  });
  row.addEventListener("pointerleave", clearHoverLinked);
  for (const handle of row.querySelectorAll(".task-row-title, .task-row-status")) {
    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      handle.draggable = false;
      const restore = () => { handle.draggable = true; };
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        const release = () => {
          restore();
          window.removeEventListener("pointerup", release, true);
          window.removeEventListener("pointercancel", release, true);
          window.removeEventListener("blur", release, true);
        };
        window.addEventListener("pointerup", release, true);
        window.addEventListener("pointercancel", release, true);
        window.addEventListener("blur", release, true);
        return;
      }
      const origin = {x: event.clientX, y: event.clientY};
      const dataTransfer = new DataTransfer();
      let point = origin, active = false;
      const dispatch = (node, type) => node?.dispatchEvent(new DragEvent(type, {
        bubbles: true, cancelable: true, dataTransfer, clientX: point.x, clientY: point.y
      }));
      const hit = () => document.elementFromPoint(point.x, point.y);
      const update = () => {
        if (!active || !taskDrag) return;
        clearTransferMarker();
        document.querySelectorAll(".task-row.drop-before, .task-row.drop-after").forEach(node =>
          node.classList.remove("drop-before", "drop-after"));
        dispatch(hit(), "dragover");
      };
      const move = e => {
        point = {x: e.clientX, y: e.clientY};
        if (!active && Math.hypot(point.x - origin.x, point.y - origin.y) >= 6) {
          active = true;
          dispatch(handle, "dragstart");
          window.getSelection()?.removeAllRanges();
        }
        if (active) {
          e.preventDefault();
          update();
        }
      };
      const finish = e => {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        window.removeEventListener("keydown", cancel, true);
        window.removeEventListener("blur", cancel, true);
        window.removeEventListener("scroll", update, true);
        restore();
        if (!active) return;
        if (e.type === "pointerup") {
          point = {x: e.clientX, y: e.clientY};
          dispatch(hit(), "drop");
        }
        dispatch(handle, "dragend");
        clearTaskDrag();
        const suppress = click => { click.preventDefault(); click.stopImmediatePropagation(); };
        window.addEventListener("click", suppress, {capture: true, once: true});
        const releaseClick = () => setTimeout(() => window.removeEventListener("click", suppress, true), 0);
        if (e.type === "keydown") window.addEventListener("pointerup", releaseClick, {once: true});
        else releaseClick();
      };
      const cancel = e => {
        if (e.type === "keydown") {
          if (e.key !== "Escape") return;
          if (active) {
            e.preventDefault();
            e.stopPropagation();
          }
        }
        finish(e);
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
      window.addEventListener("keydown", cancel, true);
      window.addEventListener("blur", cancel, true);
      window.addEventListener("scroll", update, true);
    });
    handle.addEventListener("dragstart", event => {
      if (event.target !== handle) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || row.classList.contains("board-select-text")) {
        event.preventDefault();
        return;
      }
      clearHoverLinked();
      const scope = shared ? row.parentElement : row.closest("#board-view");
      const rows = [...scope.querySelectorAll(".task-row[data-task-bucket]")]
        .filter(node => node.dataset.taskBucket === bucket);
      const baseMoving = tk.picked.has(row.dataset.key) ? rows.filter(node => tk.picked.has(node.dataset.key)) : [row];
      let moving = baseMoving;
      let linked = [];
      let chainLinked = false;
      if (!shared) {
        const nodes = projectTaskNodes(row);
        const movingIds = new Set(baseMoving.map(node => node.boardItem?.item?.id).filter(Boolean));
        const highlightIds = new Set();
        for (const node of baseMoving) {
          for (const member of node.packUnit?.tasks || []) {
            movingIds.add(member.id);
            highlightIds.add(member.id);
          }
        }
        for (const node of baseMoving) {
          const chain = activeDependencyChain(node.boardItem.item, nodes);
          if (!chain) continue;
          chainLinked = true;
          for (const id of chain) {
            movingIds.add(id);
            highlightIds.add(id);
          }
        }
        for (const id of [...movingIds]) {
          const node = nodes.find(candidate => candidate.boardItem.item.id === id);
          if (!node) continue;
          const chain = activeDependencyChain(node.boardItem.item, nodes);
          if (!chain) continue;
          chainLinked = true;
          for (const depId of chain) {
            movingIds.add(depId);
            highlightIds.add(depId);
          }
        }
        if (movingIds.size > baseMoving.length || (movingIds.size === baseMoving.length &&
            baseMoving.some(node => !movingIds.has(node.boardItem?.item?.id)))) {
          moving = nodes.filter(node => movingIds.has(node.boardItem.item.id));
        }
        if (highlightIds.size >= 2) {
          const byId = new Map(nodes.map(node => [node.boardItem.item.id, node]));
          linked = [...highlightIds].map(id => byId.get(id)).filter(Boolean);
        }
      }
      const picked = moving.map(node => node.dataset.key);
      const zones = new Set(rows.map(node => node.parentElement));
      const drag = {bucket, picked, scope, rows, zones, sourceId: shared ? null : task.project_id};
      taskDrag = drag;
      if (!shared || linked.length) {
        const text = chainLinked ? "联动移动 " + moving.length + " 项（含依赖链）"
          : linked.length ? "联动移动 " + moving.length + " 项（任务包）" : "移动 " + moving.length + " 项";
        attachTaskDragBadge(drag, text, event, row.getBoundingClientRect());
      }
      const details = [...document.querySelectorAll("#board-view .board-editor-row, #board-view .task-drawer")];
      const displays = details.map(node => node.style.display);
      details.forEach(node => node.style.setProperty("display", "none", "important"));
      const cleanup = drag.cleanup;
      drag.cleanup = () => {
        cleanup?.();
        details.forEach((node, index) => { node.style.display = displays[index]; });
      };
      requestAnimationFrame(() => {
        if (taskDrag !== drag) return;
        for (const node of linked) node.classList.add("is-dep-linked-drag");
        for (const node of moving) node.classList.add("dragging");
        for (const zone of zones) zone.classList.add("task-drop-zone");
      });
      tk.dragging = "task-order";
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", task.id);
      const rect = row.getBoundingClientRect();
      const offsetX = event.clientX ? Math.max(0, event.clientX - rect.left) : 24;
      const offsetY = event.clientY ? Math.max(0, event.clientY - rect.top) : Math.round(rect.height / 2);
      event.dataTransfer.setDragImage?.(row, offsetX, offsetY);
      startDragScroll(row, ".task-row:is(.drop-before, .drop-after)");
    });
    handle.addEventListener("dragend", () => {
      clearTaskDrag();
    });
  }
  function clearDrop(node = row) {
    node.classList.remove("drop-before", "drop-after");
  }
  const crossProject = () => !shared && taskDrag?.sourceId && taskDrag.sourceId !== task.project_id;
  const accepts = () => (crossProject() || taskDrag?.bucket === bucket) && !taskDrag.picked.includes(row.dataset.key) &&
    taskDrag.scope.contains(row);
  const dropsAfter = event => {
    const {top, height} = row.getBoundingClientRect();
    return event.clientY > top + height / 2;
  };
  row.addEventListener("dragover", event => {
    if (!accepts()) {
      if (taskDrag && event.dataTransfer) event.dataTransfer.dropEffect = "none";
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const after = dropsAfter(event);
    if (crossProject()) {
      markTaskTransfer(row.closest(".project-card"), row, after);
      return;
    }
    clearTransferMarker();
    row.classList.toggle("drop-before", !after);
    row.classList.toggle("drop-after", after);
  });
  row.addEventListener("dragleave", event => {
    if (!row.contains(event.relatedTarget)) { clearDrop(); row.classList.remove("task-transfer-before", "task-transfer-after"); }
  });
  row.addEventListener("drop", async event => {
    if (!accepts()) return;
    event.preventDefault();
    event.stopPropagation();
    if (crossProject()) {
      const after = dropsAfter(event);
      const members = row.packUnit?.tasks || [];
      const anchor = (after ? members.at(-1) : members[0])?.id || task.id;
      await transferDraggedTasks(task.project_id, anchor, after);
      return;
    }
    const {scope, rows} = taskDrag;
    const picked = new Set(taskDrag.picked);
    const after = dropsAfter(event);
    clearTaskDrag();
    try {
      if (shared) {
        const rows = [...scope.querySelectorAll(".task-row[data-task-bucket]")]
          .filter(node => node.dataset.taskBucket === bucket);
        const remaining = rows.filter(node => !picked.has(node.dataset.key));
        remaining.splice(remaining.indexOf(row) + Number(after), 0, ...rows.filter(node => picked.has(node.dataset.key)));
        const {order} = await api("/task-display-order", "PUT", remaining.map(node => taskRef(node.boardItem.item)));
        taskDisplayOrder = new Map(order.map((key, index) => [JSON.stringify(key), index]));
        await loadWorkbench({background: true});
        toast("已保存任务顺序");
        return;
      }
      const targets = row.packUnit?.tasks.filter(member => Boolean(member.archived) === Boolean(task.archived));
      const target = after ? targets?.at(-1) : targets?.[0];
      const payload = {ids: [...picked].map(key => JSON.parse(key)[2]), target: target?.id || task.id, after};
      const {tasks} = await api("/projects/" + task.project_id + "/task-order", "PUT", payload);
      if (boardTaskSort === "status" && rows.some(node =>
        picked.has(node.dataset.key) && node.boardItem.item.status !== task.status)) {
        setBoardTaskSort("manual");
      }
      applyTaskOrderResult(task.project_id, tasks);
      toast("已保存任务顺序");
    } catch (error) {
      toast(error.message, "warning");
    }
  });
}

function taskStallMarker(task, now = Date.now()) {
  if (!["planning", "queued", "in-progress"].includes(task.status) || task.archived) return null;
  if (typeof taskActiveSchedule === "function" && taskActiveSchedule(task)) return null;
  if (typeof activeCLIRunForTask === "function" && activeCLIRunForTask(task)) return null;
  if (typeof agentStatsData === "undefined" || !agentStatsData) return null;
  const active = agentStatsData.agents.some(agent => (agent.active_runs || []).some(run =>
    run.project === task.project_id && run.tasks.includes(task.id)));
  if (active) return null;
  const times = [task.updated, task.dispatched].map(value => Date.parse(value)).filter(Number.isFinite);
  if (!times.length) return null;
  const minutes = Math.floor((now - Math.max(...times)) / 60000);
  if (minutes < 30) return null;
  const duration = minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m";
  return el("span", {class: "task-stall-marker", title:
    `已超过 ${minutes} 分钟未更新，如外部 GUI 已因额度不足或异常停止，可右键撤回或中止。`}, "已停留 " + duration);
}

function boardTaskRow(task, position = 0, {home = false, shared = home} = {}) {
  const open = editorOpen("task", taskKey(task));
  const box = home ? null : boardChoice(task);
  const title = open && wb.editing.mode === "edit" && task.editable && !task.archived ? inlineTitleInput("任务标题") : el("span", {class: "task-row-title", draggable: "true"}, task.title);
  const displayedStatus = typeof boardDisplayStatus === "function" ? boardDisplayStatus(task) : task.status;
  const row = el("li", {class: "todo-row wb-todo task-row" + (open ? " editing" : ""), tabindex: "0",
    title: [task.title, home ? task.project_name : null, taskBlockInfo(task)?.reason, "单击展开 / 折叠 · 右键更多"].filter(Boolean).join("\n"), "aria-expanded": String(open),
    onkeydown: event => event.target === event.currentTarget && event.key === "Enter" && openTask(task),
    oncontextmenu: event => taskMenu(event, task)}, box,
  el("span", {class: "task-row-status", draggable: "true", title: displayedStatus !== task.status ? "任务卡状态仍为「" + (taskLabels[task.status] || task.status) + "」" : null},
    taskPill(displayedStatus),
    task.archived ? el("span", {class: "task-archived-mark"}, "已存档") : null),
  el("div", {class: "todo-detail"}, title),
  el("span", {class: "todo-meta task-row-id"}, taskDependencyMarkers(task), taskDispatchMarker(task), taskStallMarker(task),
    task.status === "done" ? calendarRecordMark(calendarSourceKey(task, "task")) : null,
    position ? position + " · " : null, taskNumber(task)),
  home ? el("span", {class: "todo-meta home-task-project", title: task.project_name}, task.project_name) : null);
  selectableBoardRow(row, "task", task, box);
  bindTaskDrag(row, task, shared);
  onRowClick(row, () => openTaskInline(task, "view", true), () => editTask(task), home ? "home" : "board");
  return open ? [row, el("li", {class: "board-editor-row"}, taskPanel(task, home ? renderHome : renderBoard))] : row;
}

function addTodoForm(project) {
  // Keep what was typed across re-renders (the board refreshes itself while agents work).
  const text = input("text", wb.drafts.get(project.id) || "",
    {placeholder: "给这个项目加一条待办", "aria-label": "新增 " + project.name + " 的待办", "data-draft": project.id});
  text.addEventListener("input", () => text.value ? wb.drafts.set(project.id, text.value) : wb.drafts.delete(project.id));
  const add = el("button", {type: "submit", class: "outline", "data-save": "", title: saveHint("添加")}, "添加");
  const form = el("form", {class: "wb-add"}, text, add);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!text.value.trim()) return;
    action(form.querySelector("button"), async () => {
      const todo = await api("/projects/" + project.id + "/todos",
        "POST", {title: text.value});
      wb.drafts.delete(project.id);
      await loadWorkbench();
      const board = $("board-view");
      const key = boardItemKey("todo", todo);
      const row = board.querySelector('.board-todo[data-key="' + CSS.escape(key) + '"]');
      if (view === "board" && row?.getClientRects().length) {
        if (await openInline("todo", String(todo.id), {title: todo.title, notes: todo.notes || ""}, "edit")) {
          board.querySelector('.board-todo[data-key="' + CSS.escape(key) + '"]')?.scrollIntoView({block: "nearest", inline: "nearest"});
        }
        return;
      }
      document.querySelector(`[data-draft="${CSS.escape(project.id)}"]`)?.focus();
    });
  });
  return form;
}

function lunarNote(day) {
  const {full, festival} = lunarDate(day);
  return el("span", {class: "home-lunar" + (festival ? " festival" : "")}, full + (festival ? " " + festival : ""));
}

const homeTodoListStorage = "wb-home-todo-lists";
const homeTodoListFilter = {list: []};
const homeTodoUndatedStorage = "wb-home-todo-include-undated";
const homeCalendarStorage = "wb-home-calendars";
const homeCalendarFilter = {calendar: []};
const HOME_TODAY_EVENT_LIMIT = 5;
const HOME_UPCOMING_EVENT_LIMIT = 3;
let homeTodayExpanded = false;
const homeUpcomingExpandedDays = new Set();

function homeCalendarChoices() {
  const allEvents = state.items.filter(item => item.kind === "event" && item.sync_state !== "deleted");
  const known = new Map();
  for (const [id, entry] of calendarEntries) known.set(id, entry);
  for (const entry of state.catalog.calendars || []) {
    if (!known.has(entry.id)) known.set(entry.id, entry);
  }
  for (const item of allEvents) {
    const id = eventCalendarId(item);
    if (!known.has(id)) known.set(id, {id, name: item.container_name || "默认日历"});
  }
  return [...known.values()];
}

function homeLinkedExpiries(events, reminders, day) {
  const linked = new Map();
  for (const entry of reminders) {
    if (!entry.event_id || entry.due_date !== day) continue;
    const event = events.find(item => item.all_day && item.local_id === entry.event_id);
    if (event && !linked.has(event.local_id)) linked.set(event.local_id, entry);
  }
  return linked;
}

function prioritizeHomeLinkedEvents(events, linked) {
  return [...events].sort((a, b) => Number(linked.has(b.local_id)) - Number(linked.has(a.local_id)));
}

function pickHomeTodayEvents(events, now, linked = new Map()) {
  if (homeTodayExpanded || events.length <= HOME_TODAY_EVENT_LIMIT) return {visible: events, remaining: 0};
  const rank = item => isAgendaInProgress(item, now) ? 0 : !isAgendaPast(item, now) ? 1 : 2;
  const ordered = [...events].sort((a, b) => rank(a) - rank(b) ||
    Number(b.all_day) - Number(a.all_day) || a.start_at.localeCompare(b.start_at));
  const limit = Math.max(HOME_TODAY_EVENT_LIMIT, linked.size);
  return {visible: prioritizeHomeLinkedEvents(ordered, linked).slice(0, limit), remaining: events.length - limit};
}

function renderHomeAgendaPanels(today) {
  const todayBody = el("div", {});
  const upcomingBody = el("div", {class: "home-agenda-upcoming"});
  const due = expiriesDue(today);
  const reminders = (entries, showDate = false) => entries.length ? el("ul", {class: "todo-items expiry-list"},
    entries.map(entry => expiryRow(entry, showDate ? dateLabel(entry.due_date,
      entry.due_date.slice(0, 4) !== today.slice(0, 4)) : ""))) : null;
  const todayReminders = due.filter(entry => entry.due_date <= today);
  const laterReminders = due.filter(entry => entry.due_date > step(today, 7));
  const calendars = homeCalendarChoices();
  const hidden = new Set(readStored(homeCalendarStorage, []));
  const selected = calendars.filter(({id}) => !hidden.has(id)).map(({id}) => id);
  homeCalendarFilter.calendar = selected.length || !calendars.length ? selected : "none";
  const allTodayAndWeek = [];
  for (let offset = 0; offset <= 7; offset++) {
    allTodayAndWeek.push(...eventsOn(step(today, offset)));
  }
  const entries = calendars.map(({id, name}) => [
    id, name, {color: calendarColors.get(id) ?? "var(--sys-gray)"},
    allTodayAndWeek.filter(item => eventCalendarId(item) === id).length,
  ]);
  const draw = () => {
    todayAgenda.clear();
    const now = Date.now();
    const todayEvents = eventsOn(today, {filterCalendars: true});
    const todayLinked = homeLinkedExpiries(todayEvents, todayReminders, today);
    const standaloneToday = todayReminders.filter(entry => todayLinked.get(entry.event_id) !== entry);
    const {visible: visibleToday, remaining: todayRemaining} = pickHomeTodayEvents(todayEvents, now, todayLinked);
    const scope = homeCalendarFilter.calendar.length ? "所选日历" : "";
    if (todayEvents.length) {
      const list = el("ul", {class: "todo-items"}, visibleToday.map(item => agendaRow(item, true, todayLinked.get(item.local_id))));
      const more = todayRemaining > 0 ?
        button("+" + todayRemaining, () => { homeTodayExpanded = true; draw(); }, "agenda-more",
          {title: "展开其余 " + todayRemaining + " 项日程", "aria-label": "展开其余 " + todayRemaining + " 项日程"}) :
        (homeTodayExpanded && todayEvents.length > Math.max(HOME_TODAY_EVENT_LIMIT, todayLinked.size) ?
          button("收起", () => { homeTodayExpanded = false; draw(); }, "agenda-more", {"aria-label": "收起今日日程"}) : null);
      todayBody.replaceChildren(...[reminders(standaloneToday, true), list, more].filter(Boolean));
    } else {
      todayBody.replaceChildren(reminders(standaloneToday, true) || emptyLine((scope ? scope + "今天" : "今天") + "没有日程"));
    }
    const upcoming = [];
    for (let day = step(today, 1), count = 0; count < 7; day = step(day, 1), count++) {
      const events = eventsOn(day, {filterCalendars: true});
      const dayReminders = due.filter(entry => entry.due_date === day);
      if (!events.length && !dayReminders.length) continue;
      const linked = homeLinkedExpiries(events, dayReminders, day);
      const standalone = dayReminders.filter(entry => linked.get(entry.event_id) !== entry);
      const limit = Math.max(HOME_UPCOMING_EVENT_LIMIT, linked.size);
      const expanded = homeUpcomingExpandedDays.has(day);
      const visible = expanded || events.length <= limit ?
        events : prioritizeHomeLinkedEvents(events, linked).slice(0, limit);
      const remaining = events.length - visible.length;
      const more = remaining > 0 ?
        button("+" + remaining, () => { homeUpcomingExpandedDays.add(day); draw(); }, "agenda-more",
          {title: "展开其余 " + remaining + " 项日程", "aria-label": dateLabel(day) + " 展开其余 " + remaining + " 项日程"}) :
        (expanded && events.length > limit ?
          button("收起", () => { homeUpcomingExpandedDays.delete(day); draw(); }, "agenda-more",
            {"aria-label": "收起" + dateLabel(day) + "日程"}) : null);
      upcoming.push(el("li", {class: "agenda-day"},
        el("h3", {}, dateLabel(day) + " " +
          weekdays[(new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7], lunarNote(day)),
        reminders(standalone),
        visible.length ? el("ul", {class: "todo-items"}, visible.map(item => agendaRow(item, false, linked.get(item.local_id)))) : null,
        more));
    }
    upcomingBody.replaceChildren(
      el("h3", {class: "home-agenda-subheading"}, "未来 7 天"),
      upcoming.length ? el("ul", {class: "agenda-days"}, upcoming) :
        laterReminders.length ? "" : emptyLine((scope ? scope + "未来 7 天" : "未来 7 天") + "没有日程"));
    if (laterReminders.length) {
      upcomingBody.append(el("div", {class: "home-agenda-later"},
        el("h3", {class: "home-agenda-subheading"}, "更晚到期"), reminders(laterReminders, true)));
    }
    refreshTodayAgenda();
  };
  const filter = calendars.length ? multiFilter(homeCalendarFilter, "calendar", "日历", entries, () => {
    writeStored(homeCalendarStorage, calendars.filter(({id}) => !filterIncludes(homeCalendarFilter.calendar, id)).map(({id}) => id));
    draw();
  }) : null;
  if (filter) filter.dataset.align = "end";
  draw();
  const section = panel(["今天的日程", lunarNote(today)],
    el("div", {class: "home-agenda-actions"}, filter,
      button("打开日历", () => switchView("calendar"), "link"),
      button("全部到期事项", openExpiryPage, "link")),
    el("div", {class: "home-agenda-body"}, todayBody, upcomingBody));
  section.classList.add("home-agenda");
  return section;
}
const homeTodoImportance = {high: 0, normal: 1, low: 2};

function compareHomeOutlookTodos(a, b) {
  if (a.due_date && b.due_date) {
    return a.due_date.localeCompare(b.due_date) || a.title.localeCompare(b.title, "zh-CN");
  }
  if (a.due_date || b.due_date) return a.due_date ? -1 : 1;
  return (homeTodoImportance[a.importance] ?? 1) - (homeTodoImportance[b.importance] ?? 1) ||
    a.title.localeCompare(b.title, "zh-CN");
}

function homeOutlookTodoPanel(items, listColors, categoryColors, includeUndated) {
  const lists = state.catalog.todo_lists;
  const hidden = new Set(readStored(homeTodoListStorage, []));
  const entries = lists.map(({id, name}) => [
    id, name, {color: listColors.get(id) ?? "var(--sys-gray)"},
    items.filter(item => item.container_id === id).length,
  ]);
  const selected = lists.filter(({id}) => !hidden.has(id)).map(({id}) => id);
  homeTodoListFilter.list = selected.length || !lists.length ? selected : "none";
  const body = el("div", {});
  const draw = () => {
    const visible = items.filter(item => filterIncludes(homeTodoListFilter.list, item.container_id));
    todoFilteredRows = visible;
    todoVisibleRows = new Map(visible.map(item => [item.local_id, taskRow(item, listColors, categoryColors, true)]));
    if (!todoVisibleRows.has(todoAnchor)) todoAnchor = undefined;
    const list = el("ul", {class: "todo-items"}, [...todoVisibleRows.values()]);
    bindTodoSelection(list, {home: true});
    const scope = homeTodoListFilter.list.length ? "所选列表没有" : "没有";
    body.replaceChildren(visible.length ? list : emptyLine(scope +
      (includeUndated ? "近期到期或无截止日期的未完成待办" : "近期到期的待办")));
    setTodoSelection(pruneSelection(todoPicked, todoVisibleRows.keys()));
  };
  const filter = multiFilter(homeTodoListFilter, "list", "列表", entries, () => {
    writeStored(homeTodoListStorage, lists.filter(({id}) => !filterIncludes(homeTodoListFilter.list, id)).map(({id}) => id));
    draw();
  });
  filter.dataset.align = "end";
  const [undatedLabel, undated] = checks("含无日期", includeUndated, {id: "home-todo-include-undated"});
  undated.addEventListener("change", () => {
    writeStored(homeTodoUndatedStorage, undated.checked);
    renderHome();
    $("home-todo-include-undated").focus({preventScroll: true});
  });
  draw();
  const section = panel("Outlook 待办", el("div", {class: "home-todo-filter"},
    el("span", {class: "todo-meta"}, includeUndated ?
      "已过期、7 天内到期和无截止日期" : "已过期和 7 天内到期"),
    undatedLabel, filter), body);
  section.classList.add("home-outlook-todos");
  return section;
}

function homeSelectionPanel(kind, title, extra, body) {
  const section = panel(title, extra, body);
  section.dataset.homeSelect = kind;
  section.addEventListener("pointerdown", event => {
    if (!event.target.closest(".wb-panel-head")) boardMarquee(event, ".board-selectable", false, section);
  });
  return section;
}

function renderHome() {
  const today = state.today;
  $("view-summary").textContent = dateLabel(today, true) + " · " + weekdays[(new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7] +
    " · " + lunarDate(today).full;
  const agendaPanel = renderHomeAgendaPanels(today);
  const horizon = step(today, 7);
  const includeUndated = readStored(homeTodoUndatedStorage, true);
  const outlookTodos = state.items.filter(item => item.kind === "todo" && item.sync_state !== "deleted" &&
      item.status !== "completed" && (item.due_date ? item.due_date <= horizon : includeUndated))
    .sort(compareHomeOutlookTodos);
  const listColors = todoListColors(state.catalog.todo_lists);
  const categoryColors = todoCategoryColors();
  const quota = $("agent-stats-home");
  $("home-view").replaceChildren(
    el("div", {class: "home-grid"},
      el("div", {class: "home-left"}, el("div", {class: "home-column"},
        agendaPanel,
        homeOutlookTodoPanel(outlookTodos, listColors, categoryColors, includeUndated)), quota),
      homeSelectionPanel("task", "Agent 任务", button("状态筛选", openHomeTaskFilter, "outline"), homeAgentTasks())));
  prunePicked(new Set([...$("home-view").querySelectorAll(".board-selectable")].map(row => row.dataset.key)));
  paintProjectSelection();
  refreshTodayAgenda();
}

const homeTaskFilterKey = "home-task-filter";
const homeDefaultStatuses = ["blocked", "review", "in-progress", "queued", "approved", "todo", "planning", "draft", "project-todo"];
const homeTaskStatuses = [...homeDefaultStatuses, "done", "closed"];
const homeStatusLabel = status => status === "project-todo" ? "项目待办" : taskLabels[status];

function openHomeTaskFilter() {
  const selected = readStored(homeTaskFilterKey, homeDefaultStatuses);
  const controls = homeTaskStatuses.map(status => {
    const box = input("checkbox", status);
    box.checked = selected.includes(status);
    return box;
  });
  const set = statuses => controls.forEach(box => { box.checked = statuses.includes(box.value); });
  dialog("今天的任务状态", el("div", {class: "check-grid"},
    controls.map(box => el("label", {class: "view-sidebar-choice"}, box, homeStatusLabel(box.value)))),
    el("div", {class: "form-actions"}, button("清空", () => set([])),
      button("恢复默认", () => set(homeDefaultStatuses)),
      button("应用", async () => {
        if (!await leaveEditor()) return;
        writeStored(homeTaskFilterKey, controls.filter(box => box.checked).map(box => box.value));
        $("dialog").close();
        renderHome();
      }, "primary")));
}

function homeAgentTasks() {
  const tasks = (wb.active || []).flatMap(project => project.tasks || []).filter(task => !task.archived);
  const todos = (wb.todos || []).filter(todo => todo.project_status === "active" && todo.status === "open");
  const visible = readStored(homeTaskFilterKey, homeDefaultStatuses);
  const groups = homeTaskStatuses.filter(status => visible.includes(status))
    .map(status => [status, status === "project-todo" ? todos : tasks.filter(task => task.status === status)])
    .filter(([, items]) => items.length);
  if (!groups.length) return emptyLine(visible.length ? "活动项目没有匹配的任务或待办" : "没有选择状态");
  return el("div", {class: "home-task-groups"}, groups.map(([status, items]) =>
    el("ul", {class: "todo-items board-rows", "data-status": status, "aria-label": homeStatusLabel(status)},
      el("li", {class: "board-item-group"},
        el("span", {class: "board-item-group-toggle"},
          el("i", {class: "dot task-filter-dot task-" + status, "aria-hidden": "true"}),
          homeStatusLabel(status), el("span", {class: "todo-meta"}, "· " + items.length))),
      status === "project-todo" ? items.map(todo => boardTodoRow(todo, {home: true})) :
        sortDisplayedTasks(items).map(task => boardTaskRow(task, 0, {home: true})))));
}

function openProjectDialog(card) {
  const opener = (app, label) => button(label, event => action(event.currentTarget, async () => {
    await api("/projects/" + card.id + "/open", "POST", {app});
    $("dialog").close();
    toast("已用" + (app === "code" ? " VS Code " : "资源管理器") + "打开 " + card.name);
  }, dialogError), "open-choice", {"data-app": app});
  dialog(card.name,
    el("p", {class: "open-path"}, card.path),
    el("div", {class: "open-choices"},
      opener("code", [el("span", {class: "open-icon code", "aria-hidden": "true"}, "</>"), el("span", {}, "VS Code")]),
      opener("explorer", [el("span", {class: "open-icon folder", "aria-hidden": "true"}, "▭"), el("span", {}, "资源管理器")])));
}

// Renames the project folder in place: the name turns into a text box. Enter checks the new name and
// says what will change; Enter again renames the folder on disk. Esc or clicking elsewhere cancels.
function startRename(project) {
  if (wb.renaming?.busy || project.missing || project.available === false) return;
  wb.renaming = {id: project.id, value: project.name, plan: null, error: "", busy: false, focus: true};
  redrawRename();
}
function stopRename() {
  if (!wb.renaming || wb.renaming.busy) return;
  wb.renaming = null;
  redrawRename();
}
function redrawRename() {
  if (view === "board") renderBoard();
  else if (view === "projects") renderProjects();
}
function renameHint(state) {
  if (state.busy) return "正在重命名…";
  if (state.error) return state.error + "（Esc 取消）";
  if (!state.plan) return "回车检查新名称 · Esc 取消";
  const repo = state.plan.git;
  return "回车确认把目录改为「" + state.plan.name + "」" +
    (repo ? "；git 仓库" + (repo.branch ? " " + repo.branch : "") + (repo.changes ? "，" + repo.changes + " 处未提交改动不受影响" : "") : "") +
    "；请先关闭打开该目录的编辑器和终端 · Esc 取消";
}
function renameField(project) {
  const state = wb.renaming;
  const box = input("text", state.value, {class: "rename-input", "aria-label": "新名称", autocomplete: "off", spellcheck: "false"});
  const hint = el("span", {class: "rename-hint", "aria-live": "polite"});
  const paint = () => {
    hint.textContent = renameHint(state);
    hint.title = state.plan ? state.plan.old_path + "\n→ " + state.plan.new_path : "";
    hint.classList.toggle("error", Boolean(state.error));
    hint.classList.toggle("ready", Boolean(state.plan) && !state.error);
    box.disabled = state.busy;
  };
  paint();
  box.addEventListener("input", () => {
    Object.assign(state, {value: box.value, plan: null, error: ""});
    paint();
  });
  box.addEventListener("keydown", event => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      stopRename();
    } else if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      submitRename(project, state, paint);
    }
  });
  box.addEventListener("blur", () => setTimeout(() => {
    if (wb.renaming === state && !state.busy && document.activeElement !== box && document.hasFocus()) stopRename();
  }, 150));
  for (const type of ["click", "dblclick", "pointerdown", "contextmenu"]) box.addEventListener(type, event => event.stopPropagation());
  if (state.focus) requestAnimationFrame(() => {
    state.focus = false;
    box.focus();
    box.select();
  });
  return el("span", {class: "rename-field"}, box, hint);
}
async function submitRename(project, state, paint) {
  const name = state.value.trim();
  if (state.busy) return;
  if (name === project.name) {
    stopRename();
    return;
  }
  const confirmed = state.plan?.name === name;
  state.busy = true;
  paint();
  try {
    if (!confirmed) {
      state.plan = await api("/projects/" + project.id + "/rename", "POST", {name, dry_run: true});
      state.error = "";
      return;
    }
    const result = await api("/projects/" + project.id + "/rename", "POST", {name});
    const fresh = result.project.id;
    if (wb.chosen.delete(result.old_id)) wb.chosen.add(fresh);
    if (wb.drafts.has(result.old_id)) {
      wb.drafts.set(fresh, wb.drafts.get(result.old_id));
      wb.drafts.delete(result.old_id);
    }
    if (wb.projects) wb.projects = wb.projects.map(entry => entry.id === result.old_id ?
      {...entry, ...result.project, last_activity: entry.last_activity} : entry);
    if (wb.board) wb.board = wb.board.map(entry => entry.id === result.old_id ? {...entry, ...result.project} : entry);
    if (wb.layout) wb.layout = {...wb.layout, order: wb.layout.order.map(path =>
      path.toLowerCase() === state.plan.old_path.toLowerCase() ? state.plan.new_path : path)};
    wb.renaming = null;
    redrawRename();
    toast("已重命名为「" + result.project.name + "」" + (result.warnings.length ? "；" + result.warnings.join("；") : ""),
      result.warnings.length ? "warning" : "success");
    wb.active = null;
    loadWorkbench().catch(error => toast(error.message, "error"));
  } catch (error) {
    state.plan = null;
    state.error = error.message;
  } finally {
    state.busy = false;
    if (wb.renaming === state) {
      paint();
      document.querySelector(".rename-input")?.focus();
    }
  }
}

// Project actions shared by the board header and the 项目管理 rows (right-click menu).
function projectMenuItems(project) {
  const openWith = app => action(null, async () => {
    await api("/projects/" + project.id + "/open", "POST", {app});
    toast("已用" + (app === "code" ? " VS Code " : "资源管理器") + "打开 " + project.name);
  });
  if (project.missing) return relinkMenuItems(project);
  const usable = project.available !== false;
  return [
    {label: "项目详情与日期…", run: () => editProjectDates([project]), disabled: !usable},
    {label: "重命名", run: () => startRename(project), disabled: !usable},
    ...(usable && projectGitAction(project) ? [{label: projectGitAction(project), run: () => openGitSetup(project)}] : []),
    ...(project.agent_lock?.stale ? [{label: "解除锁定…", run: () => unlockProjectAgent(project)}] : []),
    {label: "审核设置…", run: () => openReviewSettings(project), disabled: !usable},
    {label: "清理已合并分支…", run: () => openBranchCleanup(project), disabled: !usable},
    "-",
    {label: "用 VS Code 打开", run: () => openWith("code"), disabled: !usable},
    {label: "在资源管理器中打开", run: () => openWith("explorer"), disabled: !usable},
  ];
}

// Single click runs `single` after a short wait unless a double click follows.
function clickOrDouble(node, single, double) {
  let timer = null;
  node.addEventListener("click", event => {
    clearTimeout(timer);
    if (event.detail > 1) return;
    timer = setTimeout(() => single(event), 260);
  });
  node.addEventListener("dblclick", event => {
    clearTimeout(timer);
    event.stopPropagation();
    getSelection()?.removeAllRanges();
    double(event);
  });
  return node;
}

function visibleBoardItems(card) {
  const enabled = key => filterIncludes(wb.boardTaskFilter, key);
  const open = enabled("project-todo") ? card.todos.filter(todo => todo.status === "open") : [];
  const finished = enabled("done") ? card.todos.filter(todo => todo.status === "done")
    .sort((a, b) => (b.done_at || "").localeCompare(a.done_at || "")) : [];
  const statusRank = status => {
    const index = boardTaskOrder.indexOf(status);
    return index < 0 ? boardTaskOrder.length : index;
  };
  const agentTasks = (card.tasks || []).filter(task => enabled(boardDisplayStatus(task))).sort((a, b) => {
    const archivedOrder = Number(Boolean(a.archived)) - Number(Boolean(b.archived));
    if (archivedOrder || a.archived || boardTaskSort === "manual") return archivedOrder;
    if (boardTaskSort === "scheduled") {
      const left = boardScheduleTime(a);
      const right = boardScheduleTime(b);
      if (left !== null || right !== null) {
        return (left ?? Infinity) - (right ?? Infinity) ||
          statusRank(boardDisplayStatus(a)) - statusRank(boardDisplayStatus(b));
      }
    }
    return statusRank(boardDisplayStatus(a)) - statusRank(boardDisplayStatus(b));
  });
  const pending = open.length + agentTasks.filter(task => !task.archived && !["done", "closed"].includes(task.status)).length;
  return {open, finished, agentTasks, pending, matched: Boolean(open.length || finished.length || agentTasks.length)};
}

function boardDisplayStatus(task) {
  if (task?.archived) return "archived";
  const schedule = task?.schedule;
  if (schedule && ["pending", "starting", "missed"].includes(schedule.status)) {
    return schedule.stage === "planning" ? "scheduled-planning" : "scheduled-execution";
  }
  return task.status;
}

function boardScheduleTime(task) {
  const due = task?.schedule?.due || task?.scheduled_at;
  const time = due ? Date.parse(due) : NaN;
  return Number.isFinite(time) ? time : null;
}

function scheduledBoardItems(card) {
  const agentTasks = (card.tasks || []).filter(task => {
    const schedule = task?.schedule;
    return !task.archived && schedule && ["pending", "starting", "missed"].includes(schedule.status);
  }).sort((a, b) => (boardScheduleTime(a) ?? Infinity) - (boardScheduleTime(b) ?? Infinity));
  return {open: [], finished: [], agentTasks, pending: agentTasks.length, matched: Boolean(agentTasks.length)};
}

function renderBoardItemGroup(status, label, entries, makeRow, groupKeys, mode = "status") {
  const collapsed = projectGroupIsCollapsed(mode, status);
  const updateCollapsed = value => setProjectGroupsCollapsed(mode, [status], value);
  const keys = entries.map(({kind, item}) => boardItemKey(kind, item));
  const box = el("input", {type: "checkbox", "aria-label": "选择" + label + "组"});
  const selectGroup = (force = false) => {
    prunePicked(new Set([...tk.picked].filter(key => !isBoardProjectKey(key))));
    const select = force || !keys.every(key => tk.picked.has(key));
    for (const key of keys) {
      if (select) tk.picked.add(key);
      else tk.picked.delete(key);
    }
    if (select) tk.anchor = keys.at(-1);
    if (collapsed && select) updateCollapsed(false);
    else paintPicked();
  };
  box.addEventListener("click", () => selectGroup());
  const title = button([collapsed ? "▸" : "▾", el("i", {class: "dot task-filter-dot task-" + status, "aria-hidden": "true"}),
    label, el("span", {class: "todo-meta"}, entries.length + " 项")], event => {
      if (event.ctrlKey || event.metaKey) selectGroup();
      else updateCollapsed(!collapsed);
    }, "board-item-group-toggle", {"aria-expanded": String(!collapsed)});
  const heading = el("li", {class: "board-item-group board-group-title", onclick: event => {
    if (!event.target.closest("button, input, .group-handle")) updateCollapsed(!collapsed);
  }, oncontextmenu: event => {
    showContextMenu(event, [
      ...groupCollapseMenu(mode, groupKeys),
      {label: "选中本组（" + entries.length + "）", run: () => selectGroup(true)},
      ...boardActionMenu(boardBatchActions(entries, {includeStatus: true})),
    ]);
  }}, projectGroupHandle(), box, title, el("span", {class: "board-item-group-hint"}, boardGroupHints[status] || ""));
  heading.groupKeys = keys;
  return [heading, collapsed ? null : entries.map((entry, index) => makeRow(entry, index))];
}
const boardGroupHints = {review: "核对执行结果后验收", approved: "Ctrl 点击标题全选后复制执行提示词",
  queued: "已交给执行者，可再次复制", planning: "已交给规划者，可再次复制或撤回", draft: "核对后批准",
  todo: "Ctrl 点击标题全选后复制规划提示词",
  "scheduled-planning": "已预约规划时间，到点自动派发；右键可改期或取消",
  "scheduled-execution": "已预约执行时间，到点逐项复核后派发；右键可改期或取消"};
function dependentNeighbors(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const neighbors = new Map(tasks.map(task => [task.id, new Set()]));
  for (const task of tasks) {
    for (const depId of new Set(task.waiting_on || [])) {
      if (depId === task.id || !byId.has(depId)) continue;
      neighbors.get(task.id).add(depId);
      neighbors.get(depId).add(task.id);
    }
  }
  return neighbors;
}

function dependencyComponent(id, neighbors) {
  const seen = new Set([id]);
  const pending = [id];
  while (pending.length) {
    for (const next of neighbors.get(pending.pop()) || []) {
      if (!seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return seen;
}

function topologicalTaskOrder(ids, byId, rank) {
  const wanted = new Set(ids);
  const indegree = new Map(ids.map(id => [id, 0]));
  const dependents = new Map(ids.map(id => [id, []]));
  for (const id of ids) {
    const task = byId.get(id);
    for (const depId of new Set(task?.waiting_on || [])) {
      if (depId === id || !wanted.has(depId)) continue;
      indegree.set(id, indegree.get(id) + 1);
      dependents.get(depId).push(id);
    }
  }
  const rankOf = id => rank.get(id) ?? Infinity;
  const ready = ids.filter(id => indegree.get(id) === 0);
  const ordered = [];
  while (ready.length) {
    ready.sort((a, b) => rankOf(a) - rankOf(b));
    const id = ready.shift();
    ordered.push(id);
    for (const next of dependents.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) ready.push(next);
    }
  }
  if (ordered.length < ids.length) {
    const placed = new Set(ordered);
    ordered.push(...ids.filter(id => !placed.has(id)));
  }
  return ordered;
}

function taskPackUnits(card, tasks) {
  const visible = new Map(tasks.map(task => [task.id, task]));
  const displayIndex = new Map(tasks.map((task, index) => [task.id, index]));
  const neighbors = dependentNeighbors(tasks);
  const manualPacks = (Array.isArray(card.task_packs) ? card.task_packs : [])
    .filter(pack => pack && Array.isArray(pack.tasks));
  const manualOwner = new Map();
  for (const pack of manualPacks) {
    for (const id of pack.tasks) {
      if (visible.has(id) && !manualOwner.has(id)) manualOwner.set(id, pack.id);
    }
  }
  const claimed = new Set();
  const units = [];
  for (const pack of manualPacks) {
    const initial = [];
    const memberIds = new Set();
    for (const id of pack.tasks) {
      const task = visible.get(id);
      if (!task || manualOwner.get(id) !== pack.id || memberIds.has(id)) continue;
      initial.push(task);
      memberIds.add(id);
    }
    if (!initial.length) continue;
    for (const task of initial.slice()) {
      if (!neighbors.has(task.id)) continue;
      for (const otherId of dependencyComponent(task.id, neighbors)) {
        if (memberIds.has(otherId) || claimed.has(otherId)) continue;
        const owner = manualOwner.get(otherId);
        if (owner && owner !== pack.id) continue;
        const other = visible.get(otherId);
        if (!other) continue;
        initial.push(other);
        memberIds.add(otherId);
      }
    }
    const byId = new Map(initial.map(task => [task.id, task]));
    const order = topologicalTaskOrder(initial.map(task => task.id), byId,
      new Map(initial.map((task, index) => [task.id, index])));
    const members = order.map(id => byId.get(id));
    for (const task of members) claimed.add(task.id);
    units.push({kind: "pack", automatic: false, pack, id: pack.id, name: pack.name || "任务包",
      color: pack.color || "#4f83f1", tasks: members,
      index: Math.min(...members.map(task => displayIndex.get(task.id)))});
  }
  const remaining = tasks.filter(task => !claimed.has(task.id));
  const remainingById = new Map(remaining.map(task => [task.id, task]));
  const remainingNeighbors = dependentNeighbors(remaining);
  const visited = new Set();
  for (const task of remaining) {
    if (visited.has(task.id)) continue;
    const component = dependencyComponent(task.id, remainingNeighbors);
    const members = remaining.filter(item => component.has(item.id));
    for (const item of members) visited.add(item.id);
    if (members.length >= 2) {
      const order = topologicalTaskOrder(members.map(item => item.id), remainingById,
        new Map(members.map(item => [item.id, displayIndex.get(item.id)])));
      const ordered = order.map(id => remainingById.get(id));
      const id = "auto:" + ordered.map(item => item.id).sort().join("+");
      units.push({kind: "pack", automatic: true, id, name: ordered[0].title, color: "#6b8afd", tasks: ordered,
        index: Math.min(...ordered.map(item => displayIndex.get(item.id)))});
    } else {
      units.push({kind: "task", task, index: displayIndex.get(task.id)});
    }
  }
  return units.sort((a, b) => a.index - b.index);
}

const taskPackColorPalette = ["#4f83f1", "#34a875", "#e08b2e", "#9368d8", "#6c8c6e", "#2d9eb0"];
function taskPackCard(projectId) {
  return [...(wb.board || []), ...(wb.active || [])].find(card => card.id === projectId) || null;
}
async function putTaskPacks(card, packs) {
  const {task_packs: saved} = await api("/projects/" + card.id + "/task-packs", "PUT", {task_packs: packs});
  for (const entry of [...(wb.board || []), ...(wb.active || [])]) {
    if (entry.id === card.id) entry.task_packs = saved;
  }
  return saved;
}
function updateTaskPacks(card, change, message) {
  return action(null, async () => {
    const current = (card.task_packs || []).map(pack => ({...pack, tasks: [...pack.tasks]}));
    const next = change(current).filter(pack => pack.tasks.length);
    const saved = await putTaskPacks(card, next);
    if (view === "home") renderWorkbench();
    else renderBoard();
    if (message) toast(typeof message === "function" ? message(saved) : message, "success");
  });
}
function openTaskPackDialog({card, tasks, pack = null}) {
  if (!card || !tasks?.length) return;
  const existing = (card.task_packs || []).map(item => ({...item, tasks: [...item.tasks]}));
  const editing = Boolean(pack);
  const defaultName = (pack?.name || ("任务包 · " + (tasks[0]?.title || "任务"))).slice(0, 60);
  const name = input("text", defaultName, {maxlength: "60", placeholder: "例如：发布前检查", "aria-label": "任务包名称"});
  const initialColor = pack?.color || taskPackColorPalette[existing.length % taskPackColorPalette.length];
  const color = input("color", initialColor, {class: "source-color-input", "aria-label": "任务包颜色"});
  const colorText = el("span", {class: "task-pack-color-value"}, initialColor.toUpperCase());
  color.addEventListener("input", () => { colorText.textContent = color.value.toUpperCase(); });
  const save = button("保存", event => action(event.currentTarget, async () => {
    const packName = name.value.trim();
    if (!packName) throw new Error("请填写任务包名称");
    let next;
    if (editing) {
      next = existing.map(item => item.id === pack.id
        ? {...item, name: packName, color: color.value.toLowerCase()} : item);
    } else {
      const ids = new Set(tasks.map(task => task.id));
      next = existing.map(item => ({...item, tasks: item.tasks.filter(id => !ids.has(id))}))
        .filter(item => item.tasks.length);
      const id = "pack-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
      next.push({id, name: packName, color: color.value.toLowerCase(), tasks: tasks.map(task => task.id)});
    }
    await putTaskPacks(card, next);
    $("dialog").close();
    if (view === "home") renderWorkbench();
    else renderBoard();
    toast(editing ? "已更新任务包" : "已创建任务包「" + packName + "」", "success");
  }, dialogError), "primary", {"data-save": ""});
  name.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      save.click();
    }
  });
  dialog(editing ? "重命名 / 改色任务包" : "打包为任务包",
    el("div", {class: "task-pack-dialog"},
      field("任务包名称", name),
      field("颜色", el("div", {class: "task-pack-color-field"}, color, colorText)),
      el("p", {class: "todo-meta"}, editing
        ? "包含 " + pack.tasks.length + " 个任务；可在任务右键菜单中移出或加入任务包"
        : "将包含 " + tasks.length + " 个任务：" + tasks.map(task => task.id).join("、"))),
    el("div", {class: "form-actions editor-actions"}, button("取消", () => $("dialog").close(), "outline"), save));
  name.focus();
  name.select();
}
function selectTaskPack(unit) {
  const keys = unit.tasks.map(task => boardItemKey("task", task));
  tk.picked = new Set(keys);
  tk.anchor = keys.at(-1) ?? null;
  paintPicked();
}
function taskPackDispatchMenu(tasks) {
  const items = [];
  if (typeof buildSchemeADispatchItem !== "function") return items;
  const entries = tasks.map(task => ({kind: "task", item: task}));
  const execEntries = typeof resolveBatchExecutionEntries === "function" ? resolveBatchExecutionEntries(entries) : [];
  const planEntries = resolveBatchPlanningEntries(entries);
  if (execEntries.length) {
    const approveFirst = typeof isBatchApproval === "function" && execEntries.some(isBatchApproval);
    items.push(buildSchemeADispatchItem("execution", approveFirst ? "整包批准并执行" : "整包执行",
      execEntries, entries.length - execEntries.length, {approveFirst, primary: true}));
  }
  if (planEntries.length) {
    items.push(buildSchemeADispatchItem("planning", "整包规划", planEntries, entries.length - planEntries.length,
      {primary: !items.length}));
  }
  return items;
}
function taskPackMenuItems(card, unit) {
  const dispatchItems = taskPackDispatchMenu(unit.tasks);
  const actions = [];
  if (!unit.automatic && unit.pack) {
    actions.push({label: "重命名 / 改色…", run: () => openTaskPackDialog({card, tasks: unit.tasks, pack: unit.pack})});
    actions.push({label: "解散任务包（保留所有任务）", run: () => updateTaskPacks(card,
      packs => packs.filter(pack => pack.id !== unit.pack.id), "已解散任务包，任务已保留")});
  } else {
    actions.push({label: "转为命名任务包…", run: () => openTaskPackDialog({card, tasks: unit.tasks})});
  }
  actions.push({label: "全选包内任务", run: () => selectTaskPack(unit)});
  return [...dispatchItems, ...(dispatchItems.length ? ["-"] : []), ...actions];
}

function boardCardItems(card, {open, finished, agentTasks}) {
  const visibleIds = new Set(agentTasks.map(task => task.id));
  const rank = new Map(agentTasks.map((task, index) => [task.id, index]));
  const hidden = (card.tasks || []).filter(task => !visibleIds.has(task.id));
  const units = taskPackUnits(card, [...agentTasks, ...hidden]).flatMap(unit => {
    if (unit.kind === "task") return visibleIds.has(unit.task.id) ? [unit] : [];
    const tasks = unit.tasks.filter(task => visibleIds.has(task.id));
    return tasks.length ? [{...unit, tasks, index: Math.min(...tasks.map(task => rank.get(task.id)))}] : [];
  }).sort((a, b) => a.index - b.index);
  const rows = units.map(unit => {
    if (unit.kind === "task") return boardTaskRow(unit.task);
    return unit.tasks.map(task => {
      const result = boardTaskRow(task);
      const row = Array.isArray(result) ? result[0] : result;
      row.packUnit = unit;
      return result;
    });
  });
  const lastDone = units.findLastIndex(unit => unit.kind === "task"
    ? unit.task.status === "done" : unit.tasks.some(task => task.status === "done"));
  if (lastDone >= 0) rows.splice(lastDone + 1, 0, ...finished.map(boardTodoRow));
  else rows.push(...finished.map(boardTodoRow));
  return [rows, open.map(boardTodoRow)];
}
function taggedBoardRow({card, kind, item}, position = 0) {
  const result = kind === "task" ? boardTaskRow(item, position, {shared: true}) : boardTodoRow(item);
  const row = Array.isArray(result) ? result[0] : result;
  const detail = row.querySelector(".todo-detail");
  detail.classList.add("with-project-tag");
  detail.append(clickOrDouble(button(card.name, null, "board-project-tag",
    {title: card.path, "aria-label": "打开项目 " + card.name}),
    () => openProjectDialog(card), () => openProjectDialog(card)));
  return result;
}
function crossProjectGroups(cards, items) {
  const keys = [...new Set([...boardTaskOrder, "scheduled-planning", "scheduled-execution", "project-todo"])];
  const groups = Object.fromEntries(keys.map(key => [key, []]));
  const displayStatus = task => typeof boardDisplayStatus === "function" ? boardDisplayStatus(task) :
    (task.archived ? "archived" : task.schedule && ["pending", "starting", "missed"].includes(task.schedule.status)
      ? (task.schedule.stage === "planning" ? "scheduled-planning" : "scheduled-execution") : task.status);
  const label = key => key === "scheduled-planning" ? "定时规划" : key === "scheduled-execution" ? "定时执行" :
    (taskLabels[key] || "项目待办");
  for (const card of cards) {
    const {agentTasks, open, finished} = items.get(card.id);
    for (const item of agentTasks) groups[displayStatus(item)]?.push({card, kind: "task", item});
    for (const item of open) groups["project-todo"].push({card, kind: "todo", item});
    for (const item of finished) groups.done.push({card, kind: "todo", item});
  }
  const order = boardGroupsPreference.statusOrder;
  return [...new Set([...order, ...Object.keys(groups)])].filter(key => groups[key]?.length)
    .map(key => ({
      key, label: label(key),
      entries: [
        ...sortDisplayedTasks(groups[key].filter(entry => entry.kind === "task"), entry => entry.item),
        ...groups[key].filter(entry => entry.kind === "todo"),
      ],
    }));
}

function crossProjectScheduledGroups(cards, items) {
  const keys = ["scheduled-planning", "scheduled-execution"];
  const groups = Object.fromEntries(keys.map(key => [key, []]));
  for (const card of cards) {
    const {agentTasks} = items.get(card.id);
    for (const item of agentTasks) {
      const schedule = item.schedule;
      const key = schedule?.stage === "planning" ? "scheduled-planning" : "scheduled-execution";
      groups[key].push({card, kind: "task", item});
    }
  }
  return keys.map(key => ({
    key,
    label: key === "scheduled-planning" ? "定时规划" : "定时执行",
    entries: groups[key],
  }));
}
const boardCollapsedProjectsKey = "wb-board-collapsed-projects";
const boardCollapsedProjects = new Set(readStored(boardCollapsedProjectsKey, []));

function saveCollapsedProjects() {
  writeStored(boardCollapsedProjectsKey, [...boardCollapsedProjects]);
}
function setProjectCollapsed(projectId, collapsed) {
  if (collapsed) boardCollapsedProjects.add(projectId);
  else boardCollapsedProjects.delete(projectId);
  saveCollapsedProjects();
}
function setAllProjectsCollapsed(projectIds, collapsed) {
  for (const id of projectIds) {
    if (collapsed) boardCollapsedProjects.add(id);
    else boardCollapsedProjects.delete(id);
  }
  saveCollapsedProjects();
}

function projectCard(card, items) {
  const changeStatus = async (value, control) => {
    let saved = false;
    await action(control, async () => {
      await api("/projects", "POST", {ids: [card.id], status: value});
      saved = true;
      await loadWorkbench();
      toast(card.name + " 已设为" + projectStates[value]);
    });
    return saved;
  };
  const status = card.missing ? missingStatus(card) :
    statePicker(card.status, changeStatus, {"aria-label": card.name + " 的状态", class: "wb-state"});
  const {pending, matched} = items;
  // One full-width row per project: a one-line header, then one compact row per open item,
  // and the add-todo form as the last row.
  const count = el("span", {class: "project-count" + (pending ? "" : " none")}, pending ? "未完成 " + pending : "无未完成");
  const hasOpenEditor = Boolean(wb.editing && (
    (wb.editing.kind === "task" && (card.tasks || []).some(task => taskKey(task) === wb.editing.key)) ||
    (wb.editing.kind === "todo" && (card.todos || []).some(todo => String(todo.id) === wb.editing.key))
  ));
  if (hasOpenEditor && boardCollapsedProjects.has(card.id)) {
    setProjectCollapsed(card.id, false);
  }
  const collapsed = !hasOpenEditor && boardCollapsedProjects.has(card.id);
  const foldBtn = el("button", {
    type: "button",
    class: "project-fold-btn",
    "aria-expanded": String(!collapsed),
    "aria-label": (collapsed ? "展开 " : "折叠 ") + card.name,
    title: collapsed ? "展开项目" : "折叠项目",
    onclick: event => {
      event.stopPropagation();
      setProjectCollapsed(card.id, !collapsed);
      renderBoard();
    },
  }, collapsed ? "▸" : "▾");
  return el("article", {class: "project-card project-row" + (card.available ? "" : " missing") + (collapsed ? " is-collapsed" : "")},
    el("header", {class: "project-head", "data-key": boardProjectKey(card), onclick: event => {
      if (!(event.ctrlKey || event.metaKey || event.shiftKey) ||
          event.target.closest("button, input, select, textarea, a, [draggable=true]")) return;
      event.preventDefault();
      pickBoardItem(event.currentTarget, event, $("board-view"), ".project-head[data-key]", true);
    }, oncontextmenu: event => boardProjectMenu(event, card)},
      el("span", {class: "drag-handle", draggable: "true", title: "拖动调整顺序", "aria-hidden": "true"}, "⋮⋮"),
      foldBtn,
      projectGitBadge(card) || el("span", {class: "project-git-badge-placeholder", "aria-hidden": "true"}),
      wb.renaming?.id === card.id ? el("span", {class: "project-name renaming"}, renameField(card)) :
        clickOrDouble(button(card.name, null, "project-name", {title: "单击打开项目目录 · 双击重命名 · 右键更多"}),
          () => openProjectDialog(card), () => startRename(card)),
      projectAgentLockBadge(card),
      el("span", {class: "project-path", title: card.path}, card.path),
      card.description ? el("span", {class: "wb-goal", title: card.description_full}, card.description) : null,
      count,
      status),
    collapsed ? null : (card.available || card.missing ? null : notice("目录不存在或无法访问", "alert")),
    collapsed ? null : el("ul", {class: "todo-items board-rows", "aria-label": card.name + " 的未完成事项"},
      boardCardItems(card, items),
      matched ? null : el("li", {class: "board-empty"}, "无匹配事项"),
      el("li", {class: "board-add"}, addTodoForm(card))));
}

const manualTaskActions = [
  ["approve", "批准"], ["unplan", "撤回规划"], ["undispatch", "撤回派发"], ["withdraw", "撤回批准"], ["accept", "审核通过"], ["dispatch", "标为已派发"], ["mark_review", "标为待审核"], ["mark_done", "标为已完成"],
  ["reject", "退回重新规划"], ["unreject", "撤销退回"], ["close", "放弃"], ["reopen", "重新打开"],
  ["halt", "中止"], ["redispatch", "中止并重新派发"],
  ["archive", "存档"], ["unarchive", "取消存档"],
];
function taskRef(task) {
  return {project_id: task.project_id, task_id: task.id};
}
function canChangeTask(task, name) {
  return taskNextActions(task).some(action => action.name === name);
}
function canPlanBoardItem({kind, item}) {
  return kind === "todo" ? item.status === "open" : canPlanTask(item);
}
function canPromoteTodo({kind, item}) {
  return kind === "todo" && item.status === "open";
}
function canRestoreTodo(task) {
  return task.status === "todo" && !task.archived && Boolean(task.title.trim()) &&
    !["执行总结", "执行记录", "审核意见"].some(name => task.sections?.[name]?.trim());
}
function selectConvertedBoardItems(kind, items) {
  // Make the destinations visible even if the source filter or its group was selected alone.
  const filter = kind === "task" ? "todo" : "project-todo";
  if (Array.isArray(wb.boardTaskFilter) && wb.boardTaskFilter.length && !wb.boardTaskFilter.includes(filter)) {
    wb.boardTaskFilter = [...wb.boardTaskFilter, filter];
  }
  boardGroupsPreference.collapsed[filter] = false;
  tk.picked = new Set(items.map(item => boardItemKey(kind, item)));
  tk.anchor = [...tk.picked].at(-1) ?? null;
}
function convertBoardItems(selected, target, control) {
  const promote = target === "task";
  const eligible = selected.filter(promote ? canPromoteTodo : ({kind, item}) => kind === "task" && canRestoreTodo(item));
  return applyBoardBatch(selected, eligible, control,
    promote ? createTaskFromTodo : task => api("/tasks/to-todo", "POST", taskRef(task)), {
      result: count => promote ? "已转为 " + count + " 个待规划任务" : "已转回 " + count + " 个项目待办",
      reason: promote ? "只处理未完成的项目待办" : "只处理没有执行总结、执行记录或审核意见的待规划任务",
      select: target,
      reveal: promote,
    });
}
async function planBoardItems(selected, control, alreadyRunning = false) {
  const plan = async () => {
    const tasks = [], converted = [], errors = [];
    const eligible = resolveBatchPlanningEntries(selected);
    for (const entry of eligible) {
      try {
        const task = entry.kind === "task" ? entry.item : await createTaskFromTodo(entry.item);
        tasks.push(task);
        if (entry.kind === "todo") converted.push(task);
      } catch (error) {
        errors.push(entry.item.title + "：" + error.message);
      }
    }
    if (converted.length) selectConvertedBoardItems("task", tasks);
    await refreshTasks();
    if (converted.length) await revealCreatedTasks(converted);
    const summary = selectionSkipSummary(selected.length - eligible.length, ["只处理可规划的任务和未完成待办"]) +
      (errors.length ? "，转换失败 " + errors.length + " 项（" + errors.join("；") + "）" : "");
    if (!tasks.length) return toast("没有生成规划提示词" + summary, "warning");
    await showTaskPrompt("planner", tasks, [], summary);
  };
  return alreadyRunning ? plan() : action(control, plan);
}
function boardExecutionChoices(selected) {
  const tasks = selected.filter(({kind}) => kind === "task").map(({item}) => item);
  const batch = resolveBatchExecutionEntries(selected);
  return [
    {name: "execute", label: taskActionLabels.execute, tasks: batch.filter(({item}) => item.status === "approved").map(({item}) => item), reason: "只处理待执行任务"},
    {name: "approveCopy", label: taskActionLabels.approveCopy, tasks: batch.some(isBatchApproval) ? batch.map(({item}) => item) : [], reason: "只处理可执行或可批准任务", approving: true},
    {name: "repeat", label: taskActionLabels.repeat, tasks: batch.filter(({item}) => columnOf(item) === "queued").map(({item}) => item),
      reason: "只处理已派发任务"},
  ];
}
function boardExecutionChoice(selected) {
  const choices = boardExecutionChoices(selected);
  return choices.find(choice => choice.approving && choice.tasks.some(task => ["draft", "blocked"].includes(task.status))) || choices.find(choice => choice.tasks.length) || choices[0];
}
async function executeBoardItems(selected, control, name = boardExecutionChoice(selected).name, alreadyRunning = false) {
  const execute = async () => {
    const choice = boardExecutionChoices(selected).find(item => item.name === name);
    let finished = choice.tasks, errors = [];
    if (choice.approving) {
      const result = await approveBatchExecution(selected);
      finished = result.ready.map(({item}) => item);
      errors = result.errors;
      redrawTasks();
    }
    const summary = selectionSkipSummary(selected.length - finished.length, [choice.reason]) +
      (errors.length ? "，批准失败 " + errors.join("；") : "");
    if (!finished.length) return toast("没有可处理的任务" + summary, "warning");
    await showTaskPrompt("executor", finished, [], summary);
  };
  return alreadyRunning ? execute() : action(control, execute);
}
async function applyBoardBatch(selected, eligible, control, operation, {result, reason, select, reveal, undoReturns = false, quiet = false, promptMode} = {}) {
  await action(control, async () => {
    const results = [], errors = [];
    for (const {item} of eligible) {
      try {
        results.push(await operation(item));
      } catch (error) {
        errors.push(item.id + " " + item.title + "：" + error.message);
      }
    }
    if (select && results.length) selectConvertedBoardItems(select, results);
    // Status changes were already drawn locally by changeTask; only conversions need the full reload.
    if (!quiet) await refreshTasks();
    let hidden = "";
    if (reveal && results.length && !await revealCreatedTasks(results)) {
      hidden = results.length === 1 ? "，已写入 " + results[0].id + "，当前筛选下不显示" : "，当前筛选下不显示";
    }
    const skipped = selectionSkipSummary(selected.length - eligible.length, [reason]);
    const message = result(results.length) + hidden + skipped +
      (errors.length ? "，失败 " + errors.length + " 项（" + errors.join("；") + "）" : "");
    const level = errors.length ? (results.length ? "warning" : "error") : "info";
    if (promptMode && results.length) {
      toast(message, level, button("复制执行提示词",
        event => action(event.currentTarget, () => showTaskPrompt(promptMode, results)), "toast-action"), 8000);
    } else {
      returnToast(message, undoReturns ? results : [], level);
    }
  });
}
async function changeSelectedTasks(selected, name, label, control = null) {
  const eligible = selected.filter(({kind, item}) => kind === "task" && canChangeTask(item, name));
  if (name === "close" && !await askConfirm({title: "放弃任务", message: "放弃 " + eligible.length + " 个任务？", confirmLabel: "放弃任务", danger: true})) return;
  if (["halt", "redispatch"].includes(name) && !await askConfirm({
    title: label, message: label + " " + eligible.length + " 个任务？请先确认执行者已经停止。",
    confirmLabel: label, danger: true,
  })) return;
  const reasons = [...new Set(selected.filter(entry => !eligible.includes(entry)).map(({kind, item}) =>
    kind === "task" ? (taskLabels[columnOf(item)] || item.status) + "不能直接" + label : "项目待办不适用"))];
  const apply = (feedbackFor = () => "") => {
    return applyBoardBatch(selected, eligible, control, async task => {
      const saved = await changeTask(task, name,
        () => api("/tasks/action", "POST", {...taskRef(task), action: name, feedback: feedbackFor(task)}));
      if (name === "accept" && saved.status !== "done") {
        throw new Error(saved.review_warning || "审核通过失败");
      }
      return {...task, ...saved};
    }, {result: count => "已" + label + " " + count + " 项", reason: reasons.join("、"), undoReturns: name === "reject",
      quiet: true, promptMode: name === "redispatch" ? "executor" : undefined});
  };
  if (!["reject", "reopen"].includes(name)) return apply();
  const moves = eligible.map(({item: task}) => ({task, name}));
  askBatchFeedback(label + " " + moves.length + " 个任务", moves, name === "reopen", apply);
}
function boardProjectKey(card) {
  return "project:" + card.id;
}
function selectedBoardProjects() {
  const cards = new Map((wb.board || []).map(card => [boardProjectKey(card), card]));
  return [...$("board-view").querySelectorAll(".project-head[data-key]")]
    .map(head => tk.picked.has(head.dataset.key) ? cards.get(head.dataset.key) : null).filter(Boolean);
}
const DEFAULT_SOURCE_COLORS = [
  "#4f83f1", "#34a875", "#e08b2e", "#9368d8",
  "#2d9eb0", "#6c8c6e", "#78859b", "#c59824",
];

function getSourceGroupColor(group) {
  if (group?.color) return group.color;
  const sources = wb.sources || [];
  const idx = sources.findIndex(s => s.path === group.path || s.label === group.label);
  if (idx >= 0) return sources[idx].color || DEFAULT_SOURCE_COLORS[idx % DEFAULT_SOURCE_COLORS.length];
  return DEFAULT_SOURCE_COLORS[0];
}

function boardCustomGroups(cards, layout) {
  const defs = layout.custom_groups || [];
  const mapping = layout.project_groups || {};
  const validIds = new Set(defs.map(g => g.id));
  const groups = defs.map(g => ({
    key: "custom:" + g.id,
    id: g.id,
    label: g.name,
    color: g.color || DEFAULT_SOURCE_COLORS[0],
    cards: [],
    isCustom: true,
  }));
  const byId = new Map(groups.map(g => [g.id, g]));
  const ungrouped = [];
  for (const card of cards) {
    const gid = mapping[card.id];
    if (gid && validIds.has(gid)) byId.get(gid).cards.push(card);
    else ungrouped.push(card);
  }
  if (ungrouped.length || !groups.length) {
    groups.push({key: "custom:__ungrouped__", id: "", label: "未分组", color: "#8e8e93", cards: ungrouped, isCustom: true, isUngrouped: true});
  }
  return groups;
}

function openGroupProjectsDialog(group, boardCards = []) {
  const layout = wb.layout || {};
  const projectGroups = {...(layout.project_groups || {})};
  const allDefs = layout.custom_groups || [];
  const defMap = new Map(allDefs.map(g => [g.id, g]));
  const rawPool = boardCards.length ? boardCards : (wb.cards?.length ? wb.cards : (wb.projects || []));
  const allProjects = rawPool.filter(p => !p.status || p.status === "active");
  const pool = allProjects.length ? allProjects : rawPool;
  const checked = new Set(pool.filter(p => projectGroups[p.id] === group.id).map(p => p.id));

  const search = input("search", "", {placeholder: "搜索项目名称或路径…", "aria-label": "搜索项目"});
  const listEl = el("div", {class: "group-projects-list"});

  const visibleProjects = () => {
    const q = search.value.trim().toLowerCase();
    if (!q) return pool;
    return pool.filter(p => (p.name || "").toLowerCase().includes(q) || (p.path || "").toLowerCase().includes(q));
  };

  const drawList = () => {
    const items = visibleProjects();
    if (!items.length) {
      listEl.replaceChildren(el("p", {class: "muted group-projects-empty"}, "无匹配项目"));
      return;
    }
    listEl.replaceChildren(...items.map(p => {
      const box = el("input", {type: "checkbox", checked: checked.has(p.id)});
      box.addEventListener("change", () => {
        if (box.checked) checked.add(p.id);
        else checked.delete(p.id);
      });
      const currentGid = projectGroups[p.id];
      const otherGroup = currentGid && currentGid !== group.id ? defMap.get(currentGid) : null;
      return el("label", {class: "group-project-option"},
        box,
        el("span", {class: "group-project-name"}, p.name),
        otherGroup ? el("small", {class: "group-project-origin", title: "保存后将从此分组移入「" + group.label + "」"}, otherGroup.name) : null);
    }));
  };

  search.addEventListener("input", drawList);
  drawList();

  const save = button("保存", event => action(event.currentTarget, async () => {
    const next = {...projectGroups};
    for (const p of pool) {
      if (checked.has(p.id)) next[p.id] = group.id;
      else if (next[p.id] === group.id) delete next[p.id];
    }
    await saveLayout({project_groups: next});
    $("dialog").close();
    toast(`已更新「${group.label}」分组（共 ${checked.size} 个项目）`, "success");
  }, dialogError), "primary");

  dialog(`「${group.label}」· 勾选项目`,
    el("div", {class: "group-projects-dialog"},
      el("div", {class: "group-projects-tools"},
        search,
        button("全选当前", () => { visibleProjects().forEach(p => checked.add(p.id)); drawList(); }, "outline"),
        button("清空当前", () => { visibleProjects().forEach(p => checked.delete(p.id)); drawList(); }, "outline")),
      listEl),
    el("div", {class: "dialog-actions editor-actions"}, save, button("取消", () => $("dialog").close(), "outline")));
}

function assignProjectCustomGroup(projectIds, groupId) {
  const ids = [...new Set(projectIds.filter(Boolean))];
  if (!ids.length) return;
  const layout = wb.layout || {};
  const next = {...(layout.project_groups || {})};
  for (const pid of ids) {
    if (groupId) next[pid] = groupId;
    else delete next[pid];
  }
  const target = (layout.custom_groups || []).find(g => g.id === groupId);
  return saveLayout({project_groups: next}).then(() => {
    toast(target ? `已将 ${ids.length} 个项目移到「${target.name}」` : `已将 ${ids.length} 个项目移回「未分组」`, "success");
  });
}

function openCustomGroupsDialog() {
  let working = (wb.layout?.custom_groups || []).map(g => ({...g}));
  const listWrap = el("div", {class: "custom-groups-list"});
  const redrawList = () => {
    const rows = working.map((g, idx) => {
      const color = input("color", g.color || DEFAULT_SOURCE_COLORS[idx % DEFAULT_SOURCE_COLORS.length], {class: "source-color-input", "aria-label": g.name + " 颜色"});
      color.addEventListener("change", () => { g.color = color.value; });
      const name = input("text", g.name, {"aria-label": "分组名称"});
      name.addEventListener("input", () => { g.name = name.value; });
      return el("div", {class: "custom-group-edit-row"},
        color,
        name,
        button("↑", () => {
          if (idx === 0) return;
          [working[idx - 1], working[idx]] = [working[idx], working[idx - 1]];
          redrawList();
        }, "outline", {title: "上移", disabled: idx === 0}),
        button("↓", () => {
          if (idx >= working.length - 1) return;
          [working[idx + 1], working[idx]] = [working[idx], working[idx + 1]];
          redrawList();
        }, "outline", {title: "下移", disabled: idx >= working.length - 1}),
        button("删除", () => {
          working.splice(idx, 1);
          redrawList();
        }, "outline danger"));
    });
    listWrap.replaceChildren(...(rows.length ? rows : [emptyLine("还没有自定义分组，在下方新建一个")]));
  };
  const newName = input("text", "", {placeholder: "新分组名称，例如 核心研发", "aria-label": "新分组名称"});
  const newColor = input("color", DEFAULT_SOURCE_COLORS[working.length % DEFAULT_SOURCE_COLORS.length], {class: "source-color-input", "aria-label": "新分组颜色"});
  const addGroup = () => {
    const label = newName.value.trim();
    if (!label) return newName.focus();
    const id = "cg-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    working.push({id, name: label, color: newColor.value});
    newName.value = "";
    newColor.value = DEFAULT_SOURCE_COLORS[working.length % DEFAULT_SOURCE_COLORS.length];
    redrawList();
  };
  newName.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); addGroup(); }
  });
  redrawList();
  dialog("管理自定义分组",
    listWrap,
    el("div", {class: "custom-group-add-row"}, newColor, newName, button("新增分组", addGroup, "outline")),
    el("div", {class: "form-actions editor-actions"},
      button("取消", () => $("dialog").close(), "outline"),
      button("保存", event => action(event.currentTarget, async () => {
        const clean = working.map(g => ({id: g.id, name: g.name.trim(), color: g.color})).filter(g => g.name);
        const valid = new Set(clean.map(g => g.id));
        const pg = Object.fromEntries(Object.entries(wb.layout?.project_groups || {}).filter(([, gid]) => valid.has(gid)));
        await saveLayout({custom_groups: clean, project_groups: pg});
        if ($("dialog").open) $("dialog").close();
        toast("已保存自定义分组", "success");
      }, dialogError), "primary")));
}

function boardProjectActions(cards) {
  const states = Object.entries(projectStates).map(([state, label]) => {
    const eligible = cards.filter(card => card.status !== state);
    return {label: "设为" + label, dot: state, count: eligible.length, run: control => action(control, async () => {
      const previous = eligible.map(card => [card.id, card.status]);
      await api("/projects", "POST", {ids: eligible.map(card => card.id), status: state});
      await loadWorkbench();
      const msg = eligible.length + " 个项目已设为" + label +
        selectionSkipSummary(cards.length - eligible.length, ["已经是" + label], "个");
      toastWithUndo(msg, eligible.length + " 个项目设为" + label, () => restoreProjectStatuses(previous));
    })};
  });
  const available = cards.filter(card => card.available);
  return [...states, {label: "复制规划提示词", count: available.length,
    run: control => planBoardProjects(available, control, cards.length - available.length)}].filter(item => item.count);
}
function boardProjectGroupMenu(cards) {
  const ids = cards.map(c => c.id);
  const customDefs = wb.layout?.custom_groups || [];
  const projectGroups = wb.layout?.project_groups || {};
  if (!customDefs.length) {
    return [{label: "新建自定义分组…", run: openCustomGroupsDialog}];
  }
  const allUngrouped = ids.every(id => !projectGroups[id]);
  const children = [
    ...customDefs.map(g => {
      const allIn = ids.length > 0 && ids.every(id => projectGroups[id] === g.id);
      return {
        label: allIn ? `${g.name}（当前）` : g.name,
        disabled: allIn,
        run: () => assignProjectCustomGroup(ids, g.id),
      };
    }),
    "-",
    {label: "移出自定义分组（未分组）", disabled: allUngrouped, run: () => assignProjectCustomGroup(ids, "")},
    "-",
    {label: "管理自定义分组…", run: openCustomGroupsDialog},
  ];
  return [{label: "移动到分组", children}];
}
function boardProjectMenu(event, card) {
  const key = boardProjectKey(card);
  if (!tk.picked.has(key)) {
    tk.picked = new Set([key]);
    tk.anchor = key;
    paintPicked();
  }
  const selected = selectedBoardProjects();
  const folder = selected.length !== 1 ? [] : card.available ?
    [{label: "打开项目目录…", run: () => openProjectDialog(card)}, ...projectMenuItems(card), "-"] :
    card.missing ? [...relinkMenuItems(card), "-"] : [];
  showContextMenu(event, [
    ...folder,
    ...boardActionMenu(boardProjectActions(selected)),
    "-",
    ...boardProjectGroupMenu(selected),
    "-",
    {label: "取消选择", run: clearPicked},
  ]);
}
function planBoardProjects(cards, control, skipped = 0) {
  return action(control, async () => {
    const tasks = cards.flatMap(card => card.tasks || []).filter(task => columnOf(task) === "todo");
    await showTaskPrompt("planner", tasks, cards.map(card => card.id),
      selectionSkipSummary(skipped, ["项目目录不可用"], "个"));
  });
}
function boardActionLabel({label, count}) {
  return count === undefined ? label : label + "（" + count + "）";
}
function boardActionMenu(actions) {
  return actions.map(item => item === "-" ? "-" : ({
    label: boardActionLabel(item), dot: item.dot, primary: item.primary, icon: item.icon,
    danger: ["close", "deleteTodo"].includes(item.name), run: () => item.run(null),
  }));
}
function buildSingleTodoMenu(todo, {view, edit, run}) {
  const done = todo.status === "done";
  const todoEntry = {kind: "todo", item: todo};
  const primaryPlan = !done && typeof buildSchemeADispatchItem === "function"
    ? buildSchemeADispatchItem("planning", "转为任务并规划", [todoEntry], 0, {primary: true})
    : null;
  const tools = [
    ...(view && view !== edit ? [{label: "展开", run: view}] : []),
    ...(edit ? [{label: "编辑", run: edit}] : []),
    {label: "移到其他项目…", run: () => openProjectTodoMove([todoEntry])},
    {label: "复制信息", children: [
      {label: "复制标题", run: () => copyBoardTitles([todoEntry], false)},
      {label: "复制编号和标题", run: () => copyBoardTitles([todoEntry], true)},
    ]},
  ];
  return [
    ...(primaryPlan ? [primaryPlan, "-"] : []),
    ...(!done ? [{label: "仅转为 Agent 任务", run: () => convertBoardItems([todoEntry], "task", null)}] : []),
    {label: done ? "重新打开" : "标记完成", run: () => run.toggle(null)},
    "-",
    ...tools,
    "-",
    {label: "删除待办", danger: true, run: () => run.remove(null)},
  ];
}
function showBoardBatchMenu(event, selected) {
  const finished = selected.filter(({kind, item}) => kind === "task" && item.status === "done");
  const planEntries = resolveBatchPlanningEntries(selected);
  const execEntries = resolveBatchExecutionEntries(selected);
  const hasPromote = planEntries.some(canPromoteTodo);
  const hasApprove = execEntries.some(isBatchApproval);
  const hasApproved = execEntries.some(({item}) => columnOf(item) === "approved");

  const primaryItems = [];
  if (typeof buildSchemeADispatchItem === "function") {
    if (planEntries.length) {
      primaryItems.push(buildSchemeADispatchItem(
        "planning",
        `${hasPromote ? "转为任务并规划" : "规划任务"}（${planEntries.length}）`,
        planEntries,
        selected.length - planEntries.length,
        {primary: true}
      ));
    }
    if (execEntries.length) {
      const execLabel = hasApprove ? "批准并执行" : hasApproved ? "执行任务" : "再次派发执行";
      primaryItems.push(buildSchemeADispatchItem(
        "execution",
        `${execLabel}（${execEntries.length}）`,
        execEntries,
        selected.length - execEntries.length,
        {approveFirst: hasApprove, primary: true}
      ));
    }
  }

  const actions = boardBatchActions(selected, {includeStatus: true});
  const mergedNames = new Set(["plan", "approveCopy", "execute", "repeat"]);
  const dangerNames = new Set(["close", "deleteTodo"]);
  const secondaryActions = actions
    .filter(item => !mergedNames.has(item.name) && !dangerNames.has(item.name))
    .map(item => item.name === "approve" && hasApprove ? {...item, label: "仅批准"} : item);
  const dangerActions = actions.filter(item => dangerNames.has(item.name));

  let calendarItem = finished.length ? {label: "加入日历…", run: () =>
    openCalendarRecords(finished.map(({item}) => calendarSourceKey(item, "task")), selected.length - finished.length)} : null;

  for (const name of ["accept", "reject"]) {
    const reviewAction = secondaryActions.find(item => item.name === name);
    if (reviewAction) {
      primaryItems.push(...boardActionMenu([{...reviewAction, primary: true}]));
      secondaryActions.splice(secondaryActions.indexOf(reviewAction), 1);
    }
  }

  if (!primaryItems.length) {
    const promoted = secondaryActions.find(item => item.primary);
    if (promoted) {
      primaryItems.push(...boardActionMenu([{...promoted, primary: true}]));
      const idx = secondaryActions.indexOf(promoted);
      if (idx >= 0) secondaryActions.splice(idx, 1);
    } else if (calendarItem) {
      primaryItems.push({...calendarItem, primary: true});
      calendarItem = null;
    }
  }

  const secondaryItems = [
    ...(calendarItem ? [calendarItem] : []),
    ...boardActionMenu(secondaryActions.map(item => ({...item, primary: false}))),
  ];
  const packTasks = selected.length >= 2 && selected.every(({kind, item}) =>
    kind === "task" && !item.archived && item.project_id === selected[0].item.project_id)
    ? selected.map(({item}) => item) : [];
  const scheduledEntries = typeof taskActiveSchedule === "function"
    ? selected.filter(({kind, item}) => kind === "task" && taskActiveSchedule(item)) : [];
  const scheduledEditable = scheduledEntries.filter(({item}) =>
    ["pending", "missed"].includes(taskActiveSchedule(item).status));
  const scheduledPackageIds = [...new Set(scheduledEditable.map(({item}) => taskActiveSchedule(item).id))];
  const tools = [
    ...(packTasks.length >= 2 ? [{label: "打包为任务包…", run: () => {
      const card = typeof taskPackCard === "function" ? taskPackCard(packTasks[0].project_id) : null;
      if (card) openTaskPackDialog({card, tasks: packTasks});
    }}] : []),
    ...(scheduledEntries.length ? [
      {label: "批量改期定时（" + scheduledPackageIds.length + " 个定时包）…", disabled: !scheduledPackageIds.length,
        run: () => openScheduleReschedule({ids: scheduledPackageIds, title: "批量改期定时"})},
      {label: "批量取消所选任务的定时（" + scheduledEditable.length + "）", disabled: !scheduledEditable.length,
        run: () => cancelScheduledTasks(scheduledEntries)},
      {label: "管理定时任务…", run: () => showDispatchSchedules()},
    ] : []),
    ...boardTitleMenu(selected),
    {label: "取消选择", run: clearPicked},
  ];
  const dangers = boardActionMenu(dangerActions);

  const groups = [primaryItems, secondaryItems, tools, dangers]
    .map(items => items.filter(item => !item.disabled))
    .filter(items => items.length);
  showContextMenu(event, groups.flatMap((items, index) => index ? ["-", ...items] : items));
}
function paintBoardProjectBatch(toolbar, cards) {
  toolbar.replaceChildren(el("span", {"aria-live": "polite"}, "已选 " + cards.length + " 个项目"),
    ...boardProjectActions(cards).map(item => button([
      item.dot ? el("i", {class: "dot state-" + item.dot, "aria-hidden": "true"}) : null, boardActionLabel(item),
    ], event => item.run(event.currentTarget), item.dot ? "bar-btn" : "outline")),
    button("取消选择", clearPicked, "outline"));
}
function boardStatusActions(selected) {
  return manualTaskActions.map(([name, label]) => ({
    name, label, count: selected.filter(({kind, item}) => kind === "task" && canChangeTask(item, name)).length,
    run: control => changeSelectedTasks(selected, name, label, control),
  })).filter(item => item.count);
}
function openTaskMerge(tasks) {
  const project = tasks[0].project_id;
  const ids = new Set(tasks.map(task => task.id));
  return action(null, async () => {
    const {tasks: projectTasks} = await api("/tasks?project=" + encodeURIComponent(project));
    const dependents = projectTasks.filter(task => task.dependencies.some(dep => ids.has(dep.id)));
    const taskList = items => el("ul", {}, items.map(task => el("li", {}, task.id + " · " + task.title)));
    const title = input("text", "合并：" + tasks[0].title);
    const keep = el("input", {type: "radio", name: "merge-sources", checked: true});
    const close = el("input", {type: "radio", name: "merge-sources"});
    const save = button("合并为待规划任务", event => action(event.currentTarget, async () => {
      const merged = await api("/tasks/merge", "POST", {project_id: project, task_ids: [...ids],
        title: title.value, close_sources: close.checked});
      $("dialog").close();
      selectConvertedBoardItems("task", [merged]);
      await refreshTasks();
      const visible = await revealCreatedTasks([merged]);
      toast("已新建待规划任务 " + merged.id + (visible ? "" : "，当前筛选下不显示"));
    }, dialogError), "primary", {"data-save": ""});
    dialog("合并为新任务", field("新任务标题", title), taskList(tasks),
      el("fieldset", {}, el("legend", {}, "原任务"), el("label", {}, keep, "保留"), el("label", {}, close, "放弃")),
      dependents.length ? notice("以下任务依赖被合并的任务，请检查", "alert") : null,
      dependents.length ? taskList(dependents) : null,
      el("div", {class: "form-actions editor-actions"}, button("取消", () => $("dialog").close()), save));
  });
}
function boardBatchActions(selected, {includeStatus = false} = {}) {
  const status = boardStatusActions(selected);
  const todo = (name, label, status) => {
    const eligible = selected.filter(({kind, item}) => kind === "todo" && (!status || item.status !== status));
    const reason = status === "done" ? "只处理未完成的项目待办" :
      status === "open" ? "只处理已完成的项目待办" : "只处理项目待办";
    return {name, label, count: eligible.length, run: async control => {
      if (!status && !await askConfirm({title: "删除项目待办", message: "删除 " + eligible.length + " 个项目待办？", confirmLabel: "删除", danger: true})) return;
      return applyBoardBatch(selected, eligible, control, item => updateBoardTodo(item, status),
        {result: count => "已" + label + " " + count + " 项", reason});
    }};
  };
  const promoteCount = selected.filter(canPromoteTodo).length;
  const plan = {name: "plan", label: promoteCount ? "转为任务并复制规划提示词" : taskActionLabels.plan,
    count: selected.filter(canPlanBoardItem).length, run: control => planBoardItems(selected, control)};
  const promote = {name: "promote", label: "仅转为 Agent 任务", count: promoteCount,
    run: control => convertBoardItems(selected, "task", control)};
  const actions = [
    ...status.filter(item => includeStatus || ["accept", "dispatch", "halt", "redispatch", "mark_review", "mark_done", "approve", "reject", "unreject", "archive", "reopen"].includes(item.name)),
    ...boardExecutionChoices(selected).map(choice => ({...choice, count: choice.tasks.length,
      run: control => executeBoardItems(selected, control, choice.name)})),
    ...(promoteCount ? [promote, plan] : [plan]),
    ...(view === "board" && selected.length >= 2 && selected.every(({kind, item}) =>
      kind === "task" && item.project_id === selected[0].item.project_id &&
      !item.archived && ["todo", "draft"].includes(item.status)) ? [{
      name: "merge", label: "合并为新任务…", count: selected.length,
      run: () => openTaskMerge(selected.map(({item}) => item)),
    }] : []),
    {name: "toTodo", label: taskActionLabels.toTodo,
      count: selected.filter(({kind, item}) => kind === "task" && canRestoreTodo(item)).length,
      run: control => convertBoardItems(selected, "todo", control)},
    todo("completeTodo", "完成待办", "done"),
    todo("reopenTodo", "重新打开待办", "open"),
    todo("deleteTodo", "删除待办"),
  ].filter(item => item.count);
  const primaries = new Map();
  for (const {kind, item} of selected) {
    if (kind !== "task") continue;
    const next = taskNextActions(item)[0];
    if (next?.kind === "primary") primaries.set(next.name, (primaries.get(next.name) || 0) + 1);
  }
  const preferred = actions.reduce((winner, item) =>
    (primaries.get(item.name) || 0) > (primaries.get(winner?.name) || 0) ? item : winner, null);
  if (!preferred) return actions;
  preferred.primary = true;
  preferred.icon = taskActionIcons[preferred.name];
  const first = preferred === plan && promoteCount ? [promote, plan] : [preferred];
  return [...first, ...actions.filter(item => !first.includes(item))];
}
function boardSelectionStatusActions(selected, batch) {
  return [...boardStatusActions(selected), ...batch.filter(item => ["completeTodo", "reopenTodo"].includes(item.name))];
}

function paintProjectSelection() {
  if (view === "home") {
    for (const row of $("home-view").querySelectorAll(".board-selectable")) {
      row.classList.toggle("picked", tk.picked.has(row.dataset.key));
    }
    return;
  }
  const toolbar = $("board-selection");
  const projects = view === "board" ? selectedBoardProjects() : [];
  for (const head of $("board-view").querySelectorAll(".project-head[data-key]")) {
    head.classList.toggle("project-picked", tk.picked.has(head.dataset.key));
  }
  const rows = view === "board" ?
    [...$("board-view").querySelectorAll(".board-selectable")] : [];
  const selected = [];
  for (const row of rows) {
    const picked = tk.picked.has(row.dataset.key);
    row.classList.toggle("picked", picked);
    row.querySelector(".board-choice").checked = picked;
    if (picked) selected.push(row.boardItem);
  }
  for (const heading of $("board-view").querySelectorAll(".board-item-group")) {
    const count = heading.groupKeys.filter(key => tk.picked.has(key)).length;
    const box = heading.querySelector("input");
    box.checked = count === heading.groupKeys.length;
    box.indeterminate = count > 0 && !box.checked;
  }
  // Keep the hit rectangles stable until the marquee has finished.
  if (tk.dragging === true) return;
  if (view === "board") renderBoardControls();
  toolbar.hidden = !selected.length && !projects.length;
  if (projects.length) {
    paintBoardProjectBatch(toolbar, projects);
    return;
  }
  if (!selected.length) {
    toolbar.replaceChildren();
    return;
  }
  const counts = {task: 0, todo: 0};
  for (const {kind} of selected) counts[kind]++;
  const batch = boardBatchActions(selected);
  const manual = boardSelectionStatusActions(selected, batch);
  const state = manual.length ? el("select", {"aria-label": "改状态", title: "修改选中任务或待办的状态"},
    el("option", {value: ""}, "改状态"),
    manual.map(item => el("option", {value: item.name}, boardActionLabel(item)))) : null;
  state?.addEventListener("change", () => {
    const operation = manual.find(item => item.name === state.value);
    state.value = "";
    operation?.run(null);
  });
  toolbar.replaceChildren(el("span", {"aria-live": "polite"},
    "已选 " + selected.length + " 项（任务 " + counts.task + " · 待办 " + counts.todo + "）"),
    ...batch.map(item =>
      button(boardActionLabel(item), event => item.run(event.currentTarget), item.primary ? "primary" : "outline")),
    ...(state ? [state] : []),
    button("取消选择", clearPicked, "outline"));
}
function finishProjectSelectionRender(focusedKey) {
  const rows = [...$("board-view").querySelectorAll(".board-selectable, .project-head[data-key]")];
  if (!wb.loading) prunePicked(new Set(rows.map(row => row.dataset.key)));
  paintProjectSelection();
  rows.find(row => row.dataset.key === focusedKey)?.querySelector(".board-choice")?.focus({preventScroll: true});
}

function boardFilterGroup(key, label, entries, storageKey, redraw) {
  const keys = entries.map(([value]) => value);
  wb[key] = normalizeMultiFilter(wb[key], keys);
  const project = key === "boardProjectFilter";
  const manage = project ?
    button("管理", () => action(null, openBoardProjectStates), "link", {"aria-label": "管理项目状态"}) :
    button("配色", openTaskStatusColors, "link", {"aria-label": "任务状态配色"});
  const group = el("fieldset", {class: "board-filter-group", "data-filter": key}, el("legend", {}, label, manage));
  for (const [value, name, dot] of [["", "全选"], ...entries]) {
    const classes = value ? "state-choice " + (project ? "state-" + dot + " project-color" : dot + " task-color") : "";
    const checkbox = input("checkbox", value, {class: classes});
    checkbox.addEventListener("change", () => {
      wb[key] = changeFilterSelection(wb[key], keys, value, checkbox.checked);
      writeStored(storageKey, wb[key]);
      renderBoardFilters();
      redraw();
    });
    group.append(el("label", {class: "view-sidebar-choice"},
      checkbox, el("span", {class: "view-sidebar-name"}, name),
      key === "boardProjectFilter" && value ? el("span", {class: "view-sidebar-count", "data-count": value}) : null));
  }
  return group;
}

function renderBoardFilters() {
  if (!wb.states) return;
  const host = $("board-filters");
  const states = Object.entries(projectStates).map(([key, label]) => [key, label, key]);
  const signature = JSON.stringify(states);
  if (host.dataset.states !== signature) {
    host.dataset.states = signature;
    const taskOptions = [
      ...(typeof scheduledTaskColorOptions !== "undefined" ? scheduledTaskColorOptions : []),
      ...taskColorOptions.filter(([key]) => key !== "archived"),
    ];
    const [hide, box] = checks("隐藏无匹配项目", wb.hideEmptyBoardProjects, {id: "board-hide-empty"});
    box.addEventListener("change", () => {
      wb.hideEmptyBoardProjects = box.checked;
      writeStored("wb-board-hide-empty", box.checked);
      renderBoard();
    });
    host.replaceChildren(
      boardFilterGroup("boardProjectFilter", "项目状态", states, "wb-board-project-filter",
        () => loadWorkbench().catch(error => toast(error.message, "error"))),
      boardFilterGroup("boardTaskFilter", "任务状态", taskOptions, "wb-board-task-filter", renderBoard),
      hide);
  }
  for (const group of host.querySelectorAll("[data-filter]")) {
    const selection = wb[group.dataset.filter];
    for (const box of group.querySelectorAll("input")) {
      box.checked = filterIncludes(selection, box.value);
      box.indeterminate = !box.value && Array.isArray(selection) && selection.length > 0;
    }
  }
  for (const count of host.querySelectorAll("[data-count]")) {
    count.textContent = wb.boardProjectCounts[count.dataset.count] || 0;
  }
}
function renderBoardControls() {
  renderBoardFilters();
  // Prompt buttons only act on the selection; with nothing selected they are hidden (use group titles or the project menu).
  const items = boardSelectedItems();
  const selected = currentTaskSelection();
  const todo = items.filter(canPlanBoardItem).length;
  const execution = boardExecutionChoice(selected.map(item => ({kind: "task", item})));
  const approved = execution.tasks.length;
  $("board-plan").textContent = "复制选中的规划提示词（" + todo + "）";
  $("board-plan").hidden = !todo;
  $("board-plan").disabled = !todo;
  $("board-execute").textContent = (execution.label !== "复制执行提示词" ? execution.label : "复制选中的执行提示词") + "（" + approved + "）";
  $("board-execute").hidden = !approved;
  $("board-execute").disabled = !approved;
  $("board-plan").title = $("board-plan").disabled ? "选中项中没有待规划任务或未完成待办" : "";
  $("board-execute").title = $("board-execute").disabled ? "没有相应的待执行任务" : "";
  $("board-execute").classList.toggle("primary", Boolean(approved));
  $("board-execute").classList.toggle("outline", !approved);
}

let discoveriesExpanded = false;
const selectedDiscoveries = new Set();
let discoveriesPending = false;

async function updateDiscoveries(operation, rows) {
  if (discoveriesPending || !rows.length) return;
  const ids = new Set(rows.map(project => project.id));
  const previous = wb.discoveries;
  discoveriesPending = true;
  wb.discoveries = previous.filter(project => !ids.has(project.id));
  if (view === "board") renderBoard();
  try {
    await api("/projects/discoveries/" + operation, "POST", [...ids]);
    ids.forEach(id => selectedDiscoveries.delete(id));
  } catch (error) {
    wb.discoveries = previous;
    discoveriesPending = false;
    if (view === "board") renderBoard();
    toast(error.message, "error");
    return;
  }
  discoveriesPending = false;
  if (!wb.discoveries.length) discoveriesExpanded = false;
  if (view === "board" || view === "projects") {
    await loadWorkbench({background: true}).catch(error => toast(error.message, "error"));
  }
}

function discoveryBanner() {
  const rows = wb.discoveries || [];
  if (!rows.length) return null;

  const all = el("input", {type: "checkbox", "aria-label": "全选新发现项目"});
  const bulkActivate = button("", () => updateDiscoveries("activate", targets()), "outline");
  const bulkDismiss = button("", () => updateDiscoveries("dismiss", targets()), "outline");
  const selected = () => rows.filter(project => selectedDiscoveries.has(project.id));
  const targets = () => selected().length ? selected() : rows;
  const checks = rows.map(project => {
    const box = el("input", {type: "checkbox", "aria-label": "选择 " + project.name});
    box.addEventListener("change", () => {
      if (box.checked) selectedDiscoveries.add(project.id);
      else selectedDiscoveries.delete(project.id);
      syncSelection();
    });
    return box;
  });
  function syncSelection() {
    const count = selected().length;
    all.checked = count === rows.length;
    all.indeterminate = count > 0 && count < rows.length;
    all.disabled = discoveriesPending;
    checks.forEach((box, index) => {
      box.checked = selectedDiscoveries.has(rows[index].id);
      box.disabled = discoveriesPending;
    });
    bulkActivate.textContent = count ? "所选设为活动（" + count + "）" : "全部设为活动";
    bulkDismiss.textContent = count ? "所选不再提示（" + count + "）" : "全部不再提示";
    bulkActivate.disabled = bulkDismiss.disabled = discoveriesPending;
  }
  all.addEventListener("change", () => {
    for (const {id} of rows) {
      if (all.checked) selectedDiscoveries.add(id);
      else selectedDiscoveries.delete(id);
    }
    syncSelection();
  });
  syncSelection();
  function action(label, operation, projects, style) {
    const control = button(label, () => updateDiscoveries(operation, projects), style);
    control.disabled = discoveriesPending;
    return control;
  }
  return el("aside", {class: "project-discoveries"},
    el("div", {class: "discovery-actions"},
      button("有 " + rows.length + " 个新发现的项目处于休眠", () => {
        discoveriesExpanded = !discoveriesExpanded;
        renderBoard();
        document.querySelector(".project-discoveries [aria-expanded]")?.focus();
      }, "plain", {"aria-expanded": String(discoveriesExpanded)}),
      action("全部不再提示", "dismiss", rows, "plain")),
    discoveriesExpanded ? el("div", {},
      el("div", {class: "discovery-actions"},
        el("label", {}, all, "全选"), bulkActivate, bulkDismiss),
      el("ul", {}, rows.map((project, index) => el("li", {},
        el("label", {}, checks[index], project.name),
        el("div", {class: "discovery-actions"},
          action("设为活动", "activate", [project], "outline"),
          action("不再提示", "dismiss", [project], "outline")))))) : null);
}

async function rescanProjects() {
  const {discovered} = await api("/projects/rescan", "POST");
  await loadWorkbench();
  if (!discovered.length) {
    toast("没有发现新项目");
    return;
  }
  const dormant = discovered.filter(project => project.status === "dormant");
  toast("发现 " + discovered.length + " 个新项目：" + discovered.map(project => project.name).join("、") +
    (dormant.length ? "（默认休眠）" : ""), false, el("span", {},
    dormant.length ? button("设为活动", () => updateDiscoveries("activate", dormant), "toast-action") : null,
    button("去项目管理", () => document.querySelector('.nav[data-view="projects"]').click(), "toast-action")), 10000);
}

let openApplePopup = null;
function closeApplePopup(returnFocus = false) {
  if (!openApplePopup) return;
  const {trigger, menu} = openApplePopup;
  openApplePopup = null;
  trigger.setAttribute("aria-expanded", "false");
  trigger.removeAttribute("aria-controls");
  trigger.closest(".apple-popup-field")?.classList.remove("is-open");
  menu.remove();
  if (returnFocus) trigger.focus({preventScroll: true});
}
function positionApplePopup() {
  if (!openApplePopup) return;
  const {trigger, menu} = openApplePopup;
  if (!trigger.isConnected) return closeApplePopup();
  const anchor = trigger.getBoundingClientRect();
  const margin = 8;
  menu.style.minWidth = Math.max(128, Math.round(anchor.width)) + "px";
  const below = innerHeight - anchor.bottom - margin;
  const above = anchor.top - margin;
  const flip = below < menu.scrollHeight + 6 && above > below;
  menu.style.maxHeight = Math.max(48, Math.min(320, flip ? above : below)) + "px";
  const left = Math.max(margin, Math.min(anchor.left, innerWidth - menu.offsetWidth - margin));
  const top = Math.max(margin, Math.min(
    flip ? anchor.top - menu.offsetHeight - 4 : anchor.bottom + 4,
    innerHeight - menu.offsetHeight - margin,
  ));
  menu.style.left = Math.round(left) + "px";
  menu.style.top = Math.round(top) + "px";
}
document.addEventListener("pointerdown", event => {
  if (openApplePopup && !openApplePopup.menu.contains(event.target) && !openApplePopup.trigger.contains(event.target)) {
    closeApplePopup();
  }
}, true);
document.addEventListener("focusin", event => {
  if (openApplePopup && !openApplePopup.menu.contains(event.target) && event.target !== openApplePopup.trigger) {
    closeApplePopup();
  }
});
addEventListener("resize", positionApplePopup);
addEventListener("scroll", event => {
  if (openApplePopup && !openApplePopup.menu.contains(event.target)) positionApplePopup();
}, true);

function applePopupSelect(label, choices, value, onChange, {ariaLabel = label, disabled = false} = {}) {
  let current = value;
  const textOf = val => choices.find(([k]) => k === val)?.[1] ?? val;
  const svgNS = "http://www.w3.org/2000/svg";
  const chevron = document.createElementNS(svgNS, "svg");
  chevron.setAttribute("viewBox", "0 0 12 16");
  chevron.setAttribute("width", "10");
  chevron.setAttribute("height", "12");
  chevron.setAttribute("fill", "none");
  chevron.setAttribute("stroke", "currentColor");
  chevron.setAttribute("stroke-width", "1.6");
  chevron.setAttribute("stroke-linecap", "round");
  chevron.setAttribute("stroke-linejoin", "round");
  chevron.setAttribute("class", "apple-popup-chevron");
  chevron.setAttribute("aria-hidden", "true");
  for (const d of ["M3 6l3-3 3 3", "M3 10l3 3 3-3"]) {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", d);
    chevron.append(p);
  }
  const valueEl = el("span", {class: "apple-popup-value"}, textOf(current));
  const trigger = el("button", {
    type: "button",
    class: "apple-popup-field" + (disabled ? " is-disabled" : ""),
    "aria-haspopup": "listbox",
    "aria-expanded": "false",
    "aria-label": ariaLabel + "：" + textOf(current),
    disabled: Boolean(disabled),
  },
  el("span", {class: "apple-popup-label"}, label),
  valueEl,
  chevron);

  const showMenu = () => {
    if (disabled) return;
    if (openApplePopup?.trigger === trigger) return closeApplePopup(true);
    closeApplePopup();
    const menuId = "apple-popup-menu-" + Math.random().toString(36).slice(2, 8);
    const menu = el("div", {
      id: menuId,
      class: "apple-popup-menu",
      role: "listbox",
      "aria-label": ariaLabel,
    });
    const options = choices.map(([optValue, optLabel]) => {
      const selected = optValue === current;
      const opt = el("button", {
        type: "button",
        role: "option",
        tabindex: "-1",
        class: "apple-popup-option" + (selected ? " is-selected" : ""),
        "aria-selected": String(selected),
        onclick: async () => {
          closeApplePopup(true);
          if (optValue === current) return;
          const prev = current;
          current = optValue;
          valueEl.textContent = optLabel;
          trigger.setAttribute("aria-label", ariaLabel + "：" + optLabel);
          const kept = await onChange(optValue);
          if (kept === false) {
            current = prev;
            valueEl.textContent = textOf(prev);
            trigger.setAttribute("aria-label", ariaLabel + "：" + textOf(prev));
          }
        },
      },
      el("span", {class: "apple-popup-check", "aria-hidden": "true"}, selected ? "✓" : ""),
      el("span", {class: "apple-popup-opt-label"}, optLabel));
      return opt;
    });
    menu.append(...options);
    menu.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeApplePopup(true);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const from = options.indexOf(document.activeElement);
        const to = event.key === "ArrowDown"
          ? (from < 0 ? 0 : (from + 1) % options.length)
          : (from < 0 ? options.length - 1 : (from - 1 + options.length) % options.length);
        options[to]?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        options[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        options[options.length - 1]?.focus();
      }
    });
    openApplePopup = {trigger, menu};
    trigger.setAttribute("aria-controls", menuId);
    trigger.setAttribute("aria-expanded", "true");
    trigger.classList.add("is-open");
    document.body.append(menu);
    positionApplePopup();
    (options.find(opt => opt.getAttribute("aria-selected") === "true") || options[0])?.focus();
  };
  trigger.addEventListener("click", showMenu);
  trigger.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === " " || event.key === "Enter") {
      event.preventDefault();
      showMenu();
    }
  });
  return trigger;
}

function renderBoard() {
  const focusedKey = document.activeElement?.closest(".board-choice")?.parentElement.dataset.key;
  renderBoardControls();
  const editingTask = wb.editing?.kind === "task" &&
    (tk.tasks || []).concat((wb.board || []).flatMap(card => card.tasks || [])).some(task => taskKey(task) === wb.editing.key);
  const editingTodo = wb.editing?.kind === "todo" &&
    (wb.board || []).some(card => card.todos.some(todo => String(todo.id) === wb.editing.key));
  if (wb.editing && !editingTask && !editingTodo && !wb.loading) wb.editing = null;
  const layout = wb.layout || {sort: "auto", group: "none", order: []};
  const available = (wb.board || []).filter(card => filterIncludes(wb.boardProjectFilter, card.status));
  const grouping = boardGroupsPreference.grouping || layout.group;
  const byStatus = grouping === "status";
  const byScheduled = grouping === "scheduled";
  const crossGroup = byStatus || byScheduled;
  const items = new Map(available.map(card => [card.id, byScheduled ? scheduledBoardItems(card) : visibleBoardItems(card)]));
  const hideEmpty = $("board-hide-empty");
  if (hideEmpty) hideEmpty.disabled = crossGroup;
  const cards = orderedCards(byScheduled
    ? available.filter(card => items.get(card.id).matched)
    : available.filter(card => byStatus || !wb.hideEmptyBoardProjects || items.get(card.id).matched), layout);
  $("view-summary").textContent = wb.board ? "显示 " + cards.length + " 个项目" : "正在读取项目进度…";
  const groups = byStatus ? crossProjectGroups(cards, items) :
    byScheduled ? crossProjectScheduledGroups(cards, items) :
    grouping === "custom" ? boardCustomGroups(cards, layout) :
    grouping === "source" ? boardGroups(cards, layout) : [{key: "", cards}];
  const collapseKeys = crossGroup ? groups.map(group => group.key) :
    grouping === "custom" ? groups.map(group => group.key) :
    grouping === "source" ? groups.map(sourceCollapseKey) : [];
  const collapseAll = collapseKeys.some(key => !projectGroupIsCollapsed(grouping, key));
  const projectSortControl = applePopupSelect("项目排序", [["auto", "自动"], ["manual", "手动"]],
    layout.sort, value => saveLayout({sort: value}), {ariaLabel: "项目排序"});
  const taskSortControl = applePopupSelect("任务排序",
    [["status", "按状态"], ["scheduled", "按定时时间"], ["manual", "手动"]],
    boardTaskSort, async value => {
      if (value === boardTaskSort) return true;
      if (!await leaveEditor()) return false;
      setBoardTaskSort(value);
      renderBoard();
      return true;
    }, {ariaLabel: "任务排序", disabled: byStatus});
  const groupingControl = applePopupSelect("分组",
    [["none", "不分组"], ["source", "按来源目录"], ["custom", "自定义分组"], ["status", "按任务状态"], ["scheduled", "定时任务"]],
    grouping, async value => {
      if (!await leaveEditor()) return false;
      boardGroupsPreference.grouping = value;
      writeStored("wb-board-grouping", value);
      clearPicked();
      renderBoard();
      return true;
    }, {ariaLabel: "项目分组"});
  const allGroupsCollapsed = collapseKeys.length > 0 && collapseKeys.every(key => projectGroupIsCollapsed(grouping, key));
  const anyGroupsCollapsed = collapseKeys.some(key => projectGroupIsCollapsed(grouping, key));
  const visibleIds = cards.map(card => card.id);
  const allProjectsCollapsed = !crossGroup && visibleIds.length > 0 && visibleIds.every(id => boardCollapsedProjects.has(id));
  const anyProjectsCollapsed = !crossGroup && visibleIds.some(id => boardCollapsedProjects.has(id));
  const foldChoices = crossGroup
    ? [["expand_all", "展开全部分组"], ["collapse_groups", "折叠全部分组"]]
    : grouping === "none"
      ? [["expand_all", "全部展开"], ["collapse_projects", "折叠全部项目"]]
      : [["expand_all", "全部展开"], ["collapse_projects", "折叠全部项目"], ["collapse_groups", "折叠全部分组"]];
  const foldState = allGroupsCollapsed
    ? "collapse_groups"
    : allProjectsCollapsed
      ? "collapse_projects"
      : (!anyGroupsCollapsed && !anyProjectsCollapsed)
        ? "expand_all"
        : "partial";
  const foldChoicesWithLabel = foldState === "partial"
    ? [["partial", "部分折叠"], ...foldChoices]
    : foldChoices;
  const foldControl = applePopupSelect("折叠", foldChoicesWithLabel, foldState, value => {
    if (value === "partial") return false;
    if (value === "expand_all") {
      if (collapseKeys.length) setProjectGroupsCollapsed(grouping, collapseKeys, false);
      if (!crossGroup) setAllProjectsCollapsed(visibleIds, false);
    } else if (value === "collapse_projects") {
      if (!crossGroup) {
        if (collapseKeys.length) setProjectGroupsCollapsed(grouping, collapseKeys, false);
        setAllProjectsCollapsed(visibleIds, true);
      }
    } else if (value === "collapse_groups") {
      if (collapseKeys.length) setProjectGroupsCollapsed(grouping, collapseKeys, true);
    }
    renderBoard();
    return true;
  }, {ariaLabel: "折叠选项"});
  const sortHint = layout.sort === "manual"
    ? "拖动项目名左侧的 ⋮⋮ 调整顺序；拖动 ⋮⋮ 即切换为手动排序"
    : "按阻塞、进行中、最近活动排序；拖动项目名左侧的 ⋮⋮ 即切换为手动排序";
  projectSortControl.title = sortHint;
  taskSortControl.title = "切换任务排序方式";
  const groupHint = grouping !== "none" ? "；拖动分组标题的 ⋮⋮ 调整分组顺序" : "";
  groupingControl.title = "选择分组方式" + groupHint;
  foldControl.title = "批量折叠或展开项目与分组" + groupHint;
  const layoutHost = $("board-layout-controls");
  const layoutNodes = [
    projectSortControl,
    taskSortControl,
    groupingControl,
    ...(grouping === "custom" ? [button("管理分组", openCustomGroupsDialog, "outline")] : []),
    foldControl,
  ];
  if (layoutHost) layoutHost.replaceChildren(...layoutNodes);
  const actionHost = $("board-controls");
  if (actionHost) {
    actionHost.querySelector("#board-calendar-suggest")?.remove();
    actionHost.prepend(calendarSuggestButton("board-calendar-suggest"));
  }
  const banner = discoveryBanner();
  const top = banner ? [banner] : [];
  const emptyTaskFilter = wb.boardTaskFilter === "none" ? emptyLine("未选择任何任务状态，勾选要显示的项") : null;
  const guide = noSourcesGuide();
  if (guide && !cards.length && wb.boardProjectFilter !== "none" && !emptyTaskFilter) {
    $("board-view").replaceChildren(guide);
    finishProjectSelectionRender(focusedKey);
    return;
  }
  if (!cards.length) {
    $("board-view").replaceChildren(...top, wb.boardProjectFilter === "none" ? emptyLine("未选择任何项目状态，勾选要显示的项") :
      byScheduled ? emptyLine("当前筛选下没有定时任务") :
      emptyTaskFilter || emptyLine(wb.loading ? "正在读取项目进度…" : "没有匹配的项目"));
    finishProjectSelectionRender(focusedKey);
    return;
  }
  if (crossGroup) {
    const mode = byScheduled ? "scheduled" : "status";
    const states = groups.filter(group => byStatus || group.entries.length).map(group => {
      const section = el("ul", {class: "todo-items board-rows board-cross-group board-group", "aria-label": group.label},
        renderBoardItemGroup(group.key, group.label, group.entries,
          (entry, index) => taggedBoardRow(entry, group.key === "approved" ? index + 1 : 0), collapseKeys, mode));
      if (byStatus) {
        bindGroupDrag(section, group, groups, entry => entry.key, order => {
          boardGroupsPreference.statusOrder = [...order, ...boardGroupsPreference.statusOrder.filter(key => !order.includes(key))];
          writeStored("wb-board-status-group-order", boardGroupsPreference.statusOrder);
          renderBoard();
        });
      }
      return section;
    });
    const empty = byScheduled ? emptyLine("当前筛选下没有定时任务") : emptyTaskFilter || emptyLine("没有匹配的任务");
    $("board-view").replaceChildren(...top, ...(states.length ? states : [empty]));
    finishProjectSelectionRender(focusedKey);
    return;
  }
  $("board-view").replaceChildren(...top, ...[emptyTaskFilter].filter(Boolean), ...groups.map(group => {
    const isCustom = grouping === "custom";
    const key = isCustom ? group.key : sourceCollapseKey(group);
    const collapsed = (grouping === "source" || isCustom) && projectGroupIsCollapsed(grouping, key);
    const list = collapsed ? null : el("div", {class: "board-list", "data-group": group.key});
    list?.append(...group.cards.map(card => {
      const node = projectCard(card, items.get(card.id));
      bindProjectDrag(node, card, list, cards);
      return node;
    }));
    if (grouping !== "source" && !isCustom) return list;
    const groupColor = isCustom ? group.color : getSourceGroupColor(group);
    const toggle = () => setProjectGroupsCollapsed(grouping, [key], !collapsed);
    const section = el("section", {class: "board-group has-group-color"},
      el("h3", {class: "board-group-title", oncontextmenu: event => showContextMenu(event, isCustom ? [
        ...(group.id ? [{label: "勾选项目…", run: () => openGroupProjectsDialog(group, cards)}] : []),
        {label: "管理自定义分组…", run: openCustomGroupsDialog},
        ...groupCollapseMenu("custom", collapseKeys),
      ] : [
        ...(group.path ? [{label: "新建子项目…", run: () => openCreateSubprojectDialog(group.path, group.label)}] : []),
        ...groupCollapseMenu("source", collapseKeys),
        ...(!group.path || group === groups[0] ? [] : [{label: "上移这一组", run: () => moveGroup(groups, group, -1)}]),
        ...(!group.path || group === groups.at(-1) ? [] : [{label: "下移这一组", run: () => moveGroup(groups, group, 1)}]),
        ...(layout.group_order?.length ? [{label: "恢复默认分组顺序", run: () => saveLayout({group_order: []})}] : []),
      ])},
        !isCustom && group.path ? projectGroupHandle() : null,
        button(collapsed ? "▸" : "▾", toggle, "board-item-group-toggle",
          {"aria-expanded": String(!collapsed), "aria-label": (collapsed ? "展开 " : "折叠 ") + group.label}),
        el("span", {class: "board-group-swatch", "aria-hidden": "true"}),
        el("span", {class: "board-group-label"}, group.label),
        !isCustom ? el("span", {class: "board-group-path"}, group.path) : null,
        el("span", {class: "board-group-count"}, group.cards.length + " 个")), list);
    section.style.setProperty("--group-color", groupColor);
    if (!isCustom && group.path) bindGroupDrag(section, group, groups, entry => entry.path,
      paths => saveLayout({group_order: groupOrderWith(paths)}));
    if (isCustom) {
      section.addEventListener("dragover", event => {
        if (wb.dragging?.ids?.length || event.dataTransfer?.types?.includes("text/plain") || document.querySelector(".project-card.dragging")) {
          event.preventDefault();
          section.classList.add("is-drop-group");
        }
      });
      section.addEventListener("dragleave", event => {
        if (!section.contains(event.relatedTarget)) section.classList.remove("is-drop-group");
      });
      section.addEventListener("drop", event => {
        section.classList.remove("is-drop-group");
        const dragIds = wb.dragging?.ids?.length
          ? wb.dragging.ids
          : [document.querySelector(".project-card.dragging")?.dataset?.projectId ||
            event.dataTransfer?.getData("text/plain")?.replace(/^project:/, "")].filter(Boolean);
        if (!dragIds.length) return;
        event.preventDefault();
        assignProjectCustomGroup(dragIds, group.id);
      });
    }
    return section;
  }));
  finishProjectSelectionRender(focusedKey);
}

// Auto: blocked, in progress, handed off, then most recent activity. Manual: the saved order of
// project paths, with projects not placed yet after them in the auto order.
function orderedCards(cards, layout) {
  const rank = card => ({blocked: 0, "in-progress": 1, "handed-off": 2})[taskStatusKey(card.featured?.status)] ?? 3;
  const auto = cards.slice().sort((a, b) => rank(a) - rank(b) || activity(b).localeCompare(activity(a)));
  if (layout.sort !== "manual") return auto;
  const place = new Map(layout.order.map((path, index) => [path.toLowerCase(), index]));
  const spot = card => place.get(card.path.toLowerCase()) ?? Infinity;
  return auto.map((card, index) => [card, index]).sort(([a, i], [b, j]) => spot(a) - spot(b) || i - j).map(([card]) => card);
}

function sourceCollapseKey(group) {
  return group.path || group.key || "";
}

function boardGroups(cards, layout) {
  const place = new Map((layout.group_order || []).map((path, index) => [path.toLowerCase(), index]));
  const sources = wb.sources.map((source, index) => [source, index])
    .sort(([a, i], [b, j]) => (place.get(a.path.toLowerCase()) ?? Infinity) - (place.get(b.path.toLowerCase()) ?? Infinity) || i - j)
    .map(([source]) => source);
  const groups = sources.map(source => ({key: source.label, label: source.label, path: source.path, cards: []}));
  for (const card of cards) {
    let group = groups.find(entry => entry.key === card.source);
    if (!group) groups.push(group = {key: card.source, label: card.source, path: "", cards: []});
    group.cards.push(card);
  }
  return groups.filter(group => group.cards.length);
}

async function saveLayout(change) {
  const previous = wb.layout;
  wb.layout = {...(wb.layout || {sort: "auto", group: "none", order: [], group_order: []}), ...change};
  renderBoard();
  try {
    wb.layout = await api("/board/layout", "PUT", change);
  } catch (error) {
    wb.layout = previous;
    renderBoard();
    toast(error.message, "error");
  }
}

function moveGroup(groups, group, step) {
  const paths = groups.map(entry => entry.path).filter(Boolean);
  const from = paths.indexOf(group.path);
  paths.splice(from, 1);
  paths.splice(Math.max(0, Math.min(paths.length, from + step)), 0, group.path);
  saveLayout({group_order: groupOrderWith(paths)});
}
// Shown groups first in their new order, then saved paths of groups not shown right now.
function groupOrderWith(paths) {
  const shown = new Set(paths.map(path => path.toLowerCase()));
  return [...paths, ...(wb.layout?.group_order || []).filter(path => !shown.has(path.toLowerCase()))];
}
// Drag a group by the ⋮⋮ in its title onto another group to place it above or below.
function bindGroupDrag(section, group, groups, groupKey, saveOrder) {
  const key = groupKey(group);
  const handle = section.querySelector(".group-handle");
  handle.addEventListener("dragstart", event => {
    wb.dragging = {group: key};
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", group.label);
    event.dataTransfer.setDragImage(section.firstChild, 16, 12);
    startDragScroll(handle, '.board-group:is(.drop-before, .drop-after)');
    requestAnimationFrame(() => section.classList.add("dragging"));
  });
  handle.addEventListener("dragend", () => {
    wb.dragging = null;
    section.classList.remove("dragging");
    document.querySelectorAll(".board-group.drop-before, .board-group.drop-after")
      .forEach(entry => entry.classList.remove("drop-before", "drop-after"));
  });
  section.addEventListener("dragover", event => {
    if (!wb.dragging?.group || wb.dragging.group === key) return;
    event.preventDefault();
    const {top, height} = section.getBoundingClientRect();
    const after = event.clientY > top + height / 2;
    section.classList.toggle("drop-after", after);
    section.classList.toggle("drop-before", !after);
  });
  section.addEventListener("dragleave", event => {
    if (!section.contains(event.relatedTarget)) section.classList.remove("drop-before", "drop-after");
  });
  section.addEventListener("drop", event => {
    if (!wb.dragging?.group || wb.dragging.group === key) return;
    event.preventDefault();
    const {top, height} = section.getBoundingClientRect();
    section.classList.remove("drop-before", "drop-after");
    const after = event.clientY > top + height / 2;
    const moving = wb.dragging.group;
    const order = groups.map(groupKey).filter(entry => entry && entry !== moving);
    order.splice(order.indexOf(key) + (after ? 1 : 0), 0, moving);
    saveOrder(order);
  });
}

// Drag a project by its ⋮⋮ handle; dropping it on another project of the same group places it
// above or below that project and switches the board to manual order.
function bindProjectDrag(node, card, list, ordered) {
  const acceptsTransfer = () => taskDrag?.sourceId && taskDrag.sourceId !== card.id && card.available;
  node.addEventListener("dragover", event => {
    if (!acceptsTransfer()) {
      if (taskDrag?.sourceId === card.id) clearTransferMarker();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    markTaskTransfer(node, null, false);
  });
  node.addEventListener("dragleave", event => {
    if (!node.contains(event.relatedTarget)) clearTransferMarker();
  });
  node.addEventListener("drop", event => {
    if (!acceptsTransfer()) return;
    event.preventDefault();
    event.stopPropagation();
    transferDraggedTasks(card.id);
  });
  const handle = node.querySelector(".drag-handle");
  node.dataset.path = card.path;
  node.dataset.projectId = card.id;
  handle.addEventListener("dragstart", event => {
    const key = boardProjectKey(card);
    const pickedIds = tk.picked.has(key) ? selectedBoardProjects().map(c => c.id) : [card.id];
    wb.dragging = {id: card.id, ids: pickedIds.length ? pickedIds : [card.id], path: card.path, list};
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", "project:" + card.id);
    event.dataTransfer.setDragImage(node, 24, 18);
    startDragScroll(handle, '.project-card:is(.drop-before, .drop-after)');
    requestAnimationFrame(() => node.classList.add("dragging"));
  });
  handle.addEventListener("dragend", () => {
    wb.dragging = null;
    node.classList.remove("dragging");
    document.querySelectorAll(".drop-before, .drop-after, .is-drop-group").forEach(entry => {
      entry.classList.remove("drop-before", "drop-after", "is-drop-group");
    });
  });
  node.addEventListener("dragover", event => {
    if (!wb.dragging?.list || wb.dragging.list !== list || wb.dragging.path === card.path) return;
    event.preventDefault();
    event.stopPropagation();
    const {top, height} = node.getBoundingClientRect();
    const after = event.clientY > top + height / 2;
    node.classList.toggle("drop-after", after);
    node.classList.toggle("drop-before", !after);
  });
  node.addEventListener("dragleave", () => node.classList.remove("drop-before", "drop-after"));
  node.addEventListener("drop", event => {
    if (!wb.dragging?.list || wb.dragging.list !== list || wb.dragging.path === card.path) return;
    event.preventDefault();
    event.stopPropagation();
    const {top, height} = node.getBoundingClientRect();
    node.classList.remove("drop-before", "drop-after");
    const after = event.clientY > top + height / 2;
    const moving = wb.dragging.path;
    const paths = ordered.map(entry => entry.path).filter(path => path !== moving);
    paths.splice(paths.indexOf(card.path) + (after ? 1 : 0), 0, moving);
    const shown = new Set(paths.map(path => path.toLowerCase()));
    const rest = (wb.layout?.order || []).filter(path => !shown.has(path.toLowerCase()));
    saveLayout({sort: "manual", order: [...paths, ...rest]});
  });
}

async function switchView(name) {
  if (!allViews.includes(name)) return false;
  if (["home", "board"].includes(view) && name !== view && !await leaveEditor()) return false;
  if (name !== view) closeMultiFilter();
  if ((view === "board" || view === "home") && name !== view) {
    clearPicked();
  }
  if (view === "board" && name !== view) {
    closeApplePopup();
    $("board-layout-controls")?.replaceChildren();
    $("board-calendar-suggest")?.remove();
  }
  if ((view === "home" || view === "todo") && name !== view) clearTodoSelection();
  if (view === "projects" && name !== "projects") {
    const bar = $("project-selection");
    if (bar) {
      bar.hidden = true;
      bar.classList.remove("shown");
    }
  }
  if (view === "calendar" && name !== view) {
    finishCalendarGesture();
    setCalendarSelection(new Set());
    calendarRangeKey = undefined;
  }
  if (name === "agent-config" && view !== name) selectConfigTab("cli");
  view = name;
  const subtabsBar = $("projects-subtabs");
  if (subtabsBar) subtabsBar.hidden = name !== "projects";
  render();
  if (view === "todo") refreshSuggestionCount();
  if (view === "calendar") refreshCalendarCompletions().catch(() => {});
  if (workbenchViews.has(view)) loadWorkbench().catch(error => toast(error.message, "error"));
  return true;
}

function bindWorkbench() {
  document.addEventListener("click", event => {
    if (view !== "home" || $("dialog").open || event.defaultPrevented ||
        event.target.closest(".board-selectable, .outlook-list-row, .board-editor-row, button, input, select, textarea, a, label, [role=menu]")) return;
    clearPicked();
    clearTodoSelection();
  });
  document.addEventListener("keydown", event => {
    if (view !== "home" || event.key !== "Escape" || event.defaultPrevented ||
        event.target.closest("dialog, input:not([type=checkbox]), textarea, select, [contenteditable]")) return;
    clearPicked();
    clearTodoSelection();
  });
  document.addEventListener("pointerdown", dismissInlineDetailOutside, true);
  document.addEventListener("pointerdown", event => {
    if (view !== "board" || event.target.closest("dialog, #board-selection, #toast, .context-menu, .state-picker-menu, .project-filter-panel, .masthead")) return;
    const bounds = $("board-view").getBoundingClientRect();
    if (event.clientY < bounds.top - 12 || event.clientY > bounds.bottom + 12) return;
    if (event.target.closest(".board-rows") || (event.target.closest(".project-card") && !event.target.closest(".project-head"))) {
      boardMarquee(event, ".board-selectable");
    } else {
      boardMarquee(event, ".project-head[data-key]", true);
    }
  });
  $("board-refresh").addEventListener("click", event => action(event.currentTarget, () => loadWorkbench({refresh: true})));
  document.addEventListener("keydown", closeInlineDetailOnEscape);
  $("board-plan").addEventListener("click", event => {
    const items = boardSelectedItems();
    if (items.some(({kind}) => kind === "todo")) return planBoardItems(items, event.currentTarget);
    openPlannerPrompt().catch(error => toast(error.message, "error"));
  });
  $("board-execute").addEventListener("click", () => openExecutorPrompt());
  bindTasks();
  $("projects-rescan").addEventListener("click", event => action(event.currentTarget, rescanProjects));
}
