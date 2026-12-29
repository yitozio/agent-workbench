"use strict";

// Agent tasks: an AI plans → you approve → an AI executes → you review. Whoever gets the prompt plays the role.
const taskColumns = [
  ["todo", "待规划", "复制规划提示词交给 AI 补全"],
  ["planning", "规划中", "已复制给规划者，可撤回规划"],
  ["draft", "待确认", "核对后拖到待执行，退回拖到待规划"],
  ["approved", "待执行", "上下拖动调整执行顺序"],
  ["queued", "已派发", "已复制给执行者，可撤回派发"],
  ["in-progress", "执行中", "AI 正在处理"],
  ["blocked", "阻塞", "需要你处理，退回拖到待规划"],
  ["review", "待审核", "核对执行结果后验收"],
  ["done", "已完成", "拖到存档可收起"],
  ["closed", "已放弃", "拖到存档可收起"],
  ["archived", "存档", ""],
];
const taskLabels = Object.fromEntries(taskColumns.map(([key, label]) => [key, label]));
const taskColorOptions = taskColumns.map(([key, label]) => [key, label, "task-" + key])
  .concat([["project-todo", "项目待办", "task-filter-neutral"]]);
const scheduledTaskStatusLabels = {"scheduled-planning": "定时规划", "scheduled-execution": "定时执行"};
Object.assign(taskLabels, scheduledTaskStatusLabels);
const scheduledTaskColorOptions = [
  ["scheduled-planning", "定时规划", "task-scheduled-planning"],
  ["scheduled-execution", "定时执行", "task-scheduled-execution"],
];

function taskActiveSchedule(task) {
  const schedule = task?.schedule;
  return schedule && ["pending", "starting", "missed"].includes(schedule.status) ? schedule : null;
}
function scheduledTaskStatus(task) {
  const schedule = taskActiveSchedule(task);
  if (!schedule) return null;
  return schedule.stage === "planning" ? "scheduled-planning" : "scheduled-execution";
}
function displayedTaskStatus(task) {
  if (typeof boardDisplayStatus === "function") return boardDisplayStatus(task);
  if (task?.archived) return "archived";
  return scheduledTaskStatus(task) || task.status;
}
function scheduleStageText(schedule) {
  return schedule?.stage === "planning" ? "定时规划" : "定时执行";
}
function scheduleShortText(iso) {
  if (typeof formatScheduleShort === "function") return formatScheduleShort(iso);
  return iso ? new Date(iso).toLocaleString() : "—";
}
function scheduleFullText(iso) {
  if (typeof formatScheduleFull === "function") return formatScheduleFull(iso);
  return iso ? new Date(iso).toLocaleString() : "—";
}
const taskColorKey = "wb-task-status-colors";
const statusProjectKeys = ["active", "dormant", "archived"];
const statusProjectLabels = {active: "活动", dormant: "休眠", archived: "存档"};
const statusStageGroups = [
  ["规划", ["todo", "planning", "project-todo"]],
  ["执行", ["approved", "queued", "in-progress"]],
  ["人工处理", ["draft", "blocked", "review"]],
  ["终态", ["done", "closed", "archived"]],
];
const statusTaskLabel = key => taskLabels[key] || (key === "project-todo" ? "项目待办" : key);
const isStatusColor = value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
const legacyRedStatusColors = {
  review: new Set(["#e8608f", "#d946ef", "#ec4899", "#e11d48", "#f43f5e"]),
  blocked: new Set(["#ff3b30", "#ef4444", "#dc2626", "#bf6360"]),
};
const isLegacyRedStatusColor = (key, value) => legacyRedStatusColors[key]?.has(String(value || "").toLowerCase()) || false;
const storedTaskColors = readStored(taskColorKey, {});
let taskStatusColors = storedTaskColors && typeof storedTaskColors === "object" && !Array.isArray(storedTaskColors) ?
  {...storedTaskColors} : {};
for (const key of Object.keys(legacyRedStatusColors)) {
  if (isLegacyRedStatusColor(key, taskStatusColors[key])) delete taskStatusColors[key];
}
let statusColorsRequest = null;
const taskColorStyle = document.createElement("style");
document.head.append(taskColorStyle);

function applyTaskStatusColors() {
  taskColorStyle.textContent = taskColorOptions.flatMap(([key, , className]) => {
    const color = taskStatusColors?.[key];
    return isStatusColor(color) ? ["." + className + " { --task: " + color + "; }"] : [];
  }).join("\n");
}
applyTaskStatusColors();

// Server config is the source of truth once saved; legacy localStorage overrides stay until then.
function loadStatusColors() {
  if (statusColorsRequest) return statusColorsRequest;
  statusColorsRequest = api("/settings/status-colors").then(result => {
    if (result.configured) {
      taskStatusColors = {...result.effective_task_statuses};
      writeStored(taskColorKey, taskStatusColors);
    } else if (!Object.values(taskStatusColors).some(isStatusColor)) {
      taskStatusColors = {...result.effective_task_statuses};
    }
    for (const key of Object.keys(legacyRedStatusColors)) {
      if (isLegacyRedStatusColor(key, taskStatusColors[key]) && result.effective_task_statuses?.[key]) {
        taskStatusColors[key] = result.effective_task_statuses[key];
      }
    }
    applyTaskStatusColors();
    return result;
  }).catch(error => {
    statusColorsRequest = null;
    throw error;
  });
  return statusColorsRequest;
}

let configStatusColors = null;
const configColorFirstRow = 5;

function configColorsEffective(draft) {
  return {
    presetId: draft.presetId,
    task: Object.fromEntries(taskColorOptions.map(([key]) => [key, String(draft.task[key] || "").toLowerCase()])),
    project: Object.fromEntries(statusProjectKeys.map(key => [key, String(draft.project[key] || "").toLowerCase()])),
  };
}

function configColorsDirty() {
  return Boolean(configStatusColors) &&
    JSON.stringify(configColorsEffective(configStatusColors.draft)) !== JSON.stringify(configStatusColors.saved);
}

function configColorsPayload() {
  const {draft, presetById} = configStatusColors;
  const preset = presetById[draft.presetId];
  const taskColors = {};
  for (const [key] of taskColorOptions) {
    const value = String(draft.task[key] || "").toLowerCase();
    if (value !== String(preset.task_statuses[key]).toLowerCase()) taskColors[key] = value;
  }
  const projectColors = Object.fromEntries(statusProjectKeys.map(key =>
    [key, String(draft.project[key] || "").toLowerCase()]));
  return {preset_id: draft.presetId, task_colors: taskColors, project_colors: projectColors};
}

async function openTaskStatusColors(container = null, options = {}) {
  // Shortcut buttons pass a click event; only an element requests inline rendering.
  if (!(container instanceof HTMLElement)) container = null;
  const unified = Boolean(container && options.unified);
  if (unified && !options.reset && configStatusColors && configStatusColors.container === container &&
      container.childElementCount) {
    container.replaceChildren(configStatusColors.body);
    configStatusColors.refreshAll();
    return;
  }
  let data, stateResult;
  try {
    [data, stateResult] = await Promise.all([api("/settings/status-colors"), api("/project-states")]);
  } catch (error) {
    toast(error.message, "error");
    return;
  }
  applyStates(stateResult.states);
  const states = stateResult.states || [];
  const presets = data.presets || [];
  const presetById = Object.fromEntries(presets.map(preset => [preset.id, preset]));
  if (!presets.length) return;
  const draft = {
    presetId: presetById[data.preset_id] ? data.preset_id : (data.default_preset_id || presets[0].id),
    task: {...(data.effective_task_statuses || {})},
    project: {...(data.project_colors || {})},
  };
  for (const key of statusProjectKeys) {
    const state = states.find(entry => entry.key === key);
    if (!isStatusColor(draft.project[key])) draft.project[key] = state?.color || "#8e8e93";
  }
  const loadPreset = id => {
    const preset = presetById[id];
    draft.presetId = id;
    draft.task = {...preset.task_statuses};
    draft.project = {...preset.project_states};
  };
  const modifiedCount = () => {
    const preset = presetById[draft.presetId];
    let count = 0;
    for (const key of statusProjectKeys) {
      if (String(draft.project[key] || "").toLowerCase() !== String(preset.project_states[key] || "").toLowerCase()) count++;
    }
    for (const [key] of taskColorOptions) {
      if (String(draft.task[key] || "").toLowerCase() !== String(preset.task_statuses[key] || "").toLowerCase()) count++;
    }
    return count;
  };

  const previewStyle = el("style");
  const preview = el("div", {class: "status-color-preview"}, previewStyle);
  const summary = el("p", {class: "status-color-summary", role: "status", "aria-live": "polite"});
  const presetCards = new Map();
  const controls = {project: {}, task: {}};

  const renderPreview = () => {
    previewStyle.textContent = [
      ...states.map(state => ".status-color-preview .state-" + state.key + " { --state: " +
        (statusProjectKeys.includes(state.key) ? draft.project[state.key] : state.color) + "; }"),
      ...taskColorOptions.map(([key]) => ".status-color-preview .task-" + key + " { --task: " + draft.task[key] + "; }"),
    ].join("\n");
    preview.replaceChildren(previewStyle,
      el("div", {class: "status-preview-section"},
        el("h4", {}, "项目状态徽章与圆点"),
        el("div", {class: "status-preview-row"}, states.map(state =>
          el("span", {class: "status-preview-state state-" + state.key},
            el("span", {class: "wb-state state-" + state.key}, state.label),
            el("span", {class: "status-preview-dot state-" + state.key, "aria-hidden": "true"}))))),
      el("div", {class: "status-preview-section"},
        el("h4", {}, "任务状态徽章（12 项）"),
        el("div", {class: "status-preview-row"}, taskColorOptions.map(([key]) =>
          el("span", {class: "pill task-" + key}, el("i", {"aria-hidden": "true"}), statusTaskLabel(key))))),
      el("div", {class: "status-preview-section"},
        el("h4", {}, "看板筛选色点"),
        el("div", {class: "status-preview-row status-preview-filters"}, taskColorOptions.map(([key]) =>
          el("span", {class: "status-preview-filter"},
            el("span", {class: "status-preview-dot task-" + key, "aria-hidden": "true"}), statusTaskLabel(key))))),
      el("div", {class: "status-preview-section"},
        el("h4", {}, "任务卡片与左边框示例"),
        el("div", {class: "status-preview-groups"}, statusStageGroups.map(([group, keys]) =>
          el("div", {class: "status-preview-group"}, el("h5", {}, group),
            keys.map(key => el("div", {class: "status-preview-card task-" + key},
              el("span", {class: "pill task-" + key}, el("i", {"aria-hidden": "true"}), statusTaskLabel(key)),
              el("span", {class: "status-preview-card-title"}, "示例任务 · " + statusTaskLabel(key)))))))));
  };

  const refreshSummary = () => {
    const preset = presetById[draft.presetId];
    const changed = modifiedCount();
    summary.textContent = changed ? "基于《" + preset.name + "》自定义（已改 " + changed + " 项）" : "当前预置：《" + preset.name + "》";
    summary.dataset.changed = String(changed);
    for (const [id, card] of presetCards) card.classList.toggle("selected", id === draft.presetId);
  };

  const refreshControls = () => {
    const preset = presetById[draft.presetId];
    for (const kind of ["project", "task"]) {
      const base = kind === "project" ? preset.project_states : preset.task_statuses;
      for (const [key, control] of Object.entries(controls[kind])) {
        const value = draft[kind][key] || base[key];
        control.input.value = value;
        control.code.textContent = value;
        control.reset.disabled = value.toLowerCase() === String(base[key]).toLowerCase();
      }
    }
  };

  const expanded = {open: false};
  const refreshAll = () => {
    renderPreview();
    refreshControls();
    refreshSummary();
    if (typeof refreshConfigDirty === "function") refreshConfigDirty();
  };

  const addControl = (kind, key, label) => {
    const control = el("input", {type: "color", value: draft[kind][key] || "#808080",
      class: "state-color", "aria-label": label + "的颜色"});
    const code = el("code", {class: "status-color-code"});
    const reset = button("恢复", () => {
      const preset = presetById[draft.presetId];
      draft[kind][key] = (kind === "project" ? preset.project_states : preset.task_statuses)[key];
      refreshAll();
    }, "bar-btn plain status-color-reset", {"aria-label": "恢复「" + label + "」预置颜色", title: "恢复为当前预置颜色"});
    control.addEventListener("input", () => {
      draft[kind][key] = control.value.toLowerCase();
      refreshAll();
    });
    controls[kind][key] = {input: control, code, reset};
    return el("div", {class: "status-color-row"}, control,
      el("span", {class: "status-color-name"}, label), code, reset);
  };

  const presetStrip = preset => el("span", {class: "status-preset-swatches", "aria-hidden": "true"},
    Object.values(preset.project_states).map(color => el("i", {class: "status-swatch project", style: "background:" + color})),
    taskColorOptions.map(([key]) => el("i", {class: "status-swatch", style: "background:" + preset.task_statuses[key]})));

  const presetGrid = el("div", {class: "status-presets"}, presets.map(preset => {
    const card = el("button", {type: "button", class: "status-preset-card" + (preset.id === draft.presetId ? " selected" : ""),
      "data-preset": preset.id, "aria-pressed": String(preset.id === draft.presetId)},
      el("span", {class: "status-preset-name"}, preset.name,
        preset.id === (data.default_preset_id || "apple-soft") ? el("span", {class: "status-preset-default"}, "默认") : null),
      presetStrip(preset),
      unified ? null : el("span", {class: "status-preset-desc"}, preset.description));
    card.addEventListener("click", () => {
      loadPreset(preset.id);
      refreshAll();
      for (const [id, node] of presetCards) node.setAttribute("aria-pressed", String(id === draft.presetId));
    });
    presetCards.set(preset.id, card);
    return card;
  }));

  const builtinOrder = [...statusProjectKeys].sort((a, b) =>
    states.findIndex(state => state.key === a) - states.findIndex(state => state.key === b));
  const projectEditor = el("div", {class: "status-color-grid"}, builtinOrder.map(key =>
    addControl("project", key, states.find(state => state.key === key)?.label || statusProjectLabels[key])));
  const taskGrid = unified ? null : el("div", {class: "status-color-grid"}, taskColorOptions.map(([key]) =>
    addControl("task", key, statusTaskLabel(key))));
  const taskEditor = unified ? (() => {
    const head = el("div", {class: "status-color-grid status-color-first-row"},
      taskColorOptions.slice(0, configColorFirstRow).map(([key]) => addControl("task", key, statusTaskLabel(key))));
    const rest = taskColorOptions.slice(configColorFirstRow);
    if (!rest.length) return head;
    const more = el("div", {class: "status-color-grid status-color-more", hidden: true},
      rest.map(([key]) => addControl("task", key, statusTaskLabel(key))));
    const toggle = button("展开其他颜色（" + rest.length + "）", () => {
      expanded.open = !expanded.open;
      more.hidden = !expanded.open;
      toggle.textContent = expanded.open ? "收起其他颜色" : "展开其他颜色（" + rest.length + "）";
      toggle.setAttribute("aria-expanded", String(expanded.open));
    }, "outline status-color-more-toggle", {"aria-expanded": "false"});
    return el("div", {class: "status-color-task-editor"}, head, toggle, more);
  })() : taskGrid;

  const resetPresetButton = button("重置为当前预置", () => {
    loadPreset(draft.presetId);
    refreshAll();
  }, "outline");
  const presetsSection = el("section", {class: "status-color-section"},
    el("h3", {}, "预置配色方案"),
    presetGrid);
  const previewSection = el("section", {class: "status-color-section status-color-preview-section"},
    el("h3", {}, "实时预览"),
    preview);
  const projectSection = el("section", {class: "status-color-section"},
    el("div", {class: "status-color-section-head"},
      el("h3", {}, "项目状态颜色"),
      unified ? null : el("span", {class: "status-color-hint"}, "仅内置状态随方案切换，自定义项目状态保持原色，可在「项目管理 → 项目状态」管理")),
    projectEditor);
  const taskSection = el("section", {class: "status-color-section"},
    el("h3", {}, "任务状态颜色"),
    taskEditor);
  const body = unified
    ? el("div", {class: "status-color-dialog is-embedded"},
      el("div", {class: "status-color-top"}, summary, resetPresetButton),
      el("div", {class: "status-color-layout"},
        el("div", {class: "status-color-editor-col"}, presetsSection, projectSection, taskSection),
        el("div", {class: "status-color-preview-col"}, previewSection)))
    : el("div", {class: "status-color-dialog"},
      summary, presetsSection, previewSection, projectSection, taskSection,
      el("div", {class: "form-actions editor-actions"},
        resetPresetButton,
        button("取消", () => container ? openTaskStatusColors(container) : requestDialogClose($("dialog")), "outline"),
        button("应用并保存", async event => {
          const preset = presetById[draft.presetId];
          const taskColors = {};
          for (const [key] of taskColorOptions) {
            const value = String(draft.task[key] || "").toLowerCase();
            if (value !== String(preset.task_statuses[key]).toLowerCase()) taskColors[key] = value;
          }
          const projectColors = Object.fromEntries(statusProjectKeys.map(key => [key, String(draft.project[key]).toLowerCase()]));
          const control = event.currentTarget;
          control.disabled = true;
          try {
            const result = await api("/settings/status-colors", "PUT",
              {preset_id: draft.presetId, task_colors: taskColors, project_colors: projectColors});
            taskStatusColors = {...result.effective_task_statuses};
            writeStored(taskColorKey, taskStatusColors);
            applyTaskStatusColors();
            if (result.states) applyStates(result.states);
            if (container) {
              if (container.isConnected) await openTaskStatusColors(container);
            } else {
              dialogChanges.delete($("dialog"));
              $("dialog").close();
            }
            toast("状态配色已保存", "success");
          } catch (error) {
            control.disabled = false;
            if (container) toast(error.message, "error");
            else dialogError(error);
          }
        }, "primary")));

  if (unified) {
    configStatusColors = {container, body, draft, presetById, saved: configColorsEffective(draft),
      refreshAll, loadPreset, expanded};
    container.replaceChildren(body);
    refreshAll();
    return;
  }
  moveEditorActions(body);
  if (container) container.replaceChildren(body);
  else dialog("状态配色方案", body);
  refreshAll();
}

const tk = {tasks: null, projects: [], project: "", timer: null, version: 0, refreshTimer: null, showArchived: false, dragging: null,
  picked: new Set(), anchor: null};

function taskPill(status) {
  return el("span", {class: "pill task-" + status}, el("i", {"aria-hidden": "true"}), taskLabels[status] || status);
}
function taskKey(task) {
  return task.project_id + "/" + task.id;
}

async function loadTasks() {
  const [tasks, projects] = await Promise.all([api("/tasks"), api("/projects?activity=false&git=false&scan=false")]);
  tk.tasks = tasks.tasks;
  wb.sources = projects.sources;
  if (view === "board") refreshSuggestionCount();
  wb.boardProjectCounts = Object.fromEntries(projects.states.map(({key}) => [key, projects.projects.filter(project => project.status === key).length]));
  tk.projects = projects.projects.filter(project => project.status === "active" && !project.missing)
    .map(({id, name, path}) => ({id, name, path}));

}

function watchTasks() {
  clearInterval(tk.timer);
  if (!["home", "board"].includes(view)) return;
  // Agents edit task files from their own apps; poll so the page follows along.
  tk.timer = setInterval(() => {
    if (document.visibilityState !== "visible" || busy || tk.dragging || wb.dragging || openStatePicker || projectList.openFilter || $("dialog").open || $("item-dialog").open) return;
    // Do not redraw under someone who is typing; the next tick catches up.
    if (document.activeElement?.matches("input:not(.board-choice), textarea, select")) return;
    if (view === "board" && (wb.editing?.mode === "edit" || wb.editing?.feedback || wb.editing?.dirty || wb.renaming)) return;
    if (view === "home" && (wb.editing || wb.loading)) return;
    if (["home", "board"].includes(view)) loadWorkbench({background: true}).catch(() => {});
    else clearInterval(tk.timer);
  }, 10000);
}

// Mirrors TRANSITIONS in workbench/tasks.py: action → [allowed statuses, target status].
const taskTransitions = {
  approve: [["todo", "draft", "blocked"], "approved"], withdraw: [["approved"], "draft"], plan: [["todo"], "planning"],
  unplan: [["planning"], "todo"], dispatch: [["approved", "blocked"], "queued"], redispatch: [["in-progress"], "queued"],
  halt: [["in-progress"], "approved"], undispatch: [["queued"], "approved"],
  accept: [["review"], "done"], mark_review: [["blocked"], "review"],
  mark_done: [["blocked"], "done"], reject: [["review", "blocked", "draft"], "todo"],
  unreject: [["todo"], null],
  close: [["todo", "planning", "draft", "approved", "queued", "in-progress", "blocked"], "closed"],
  reopen: [["done", "closed"], "draft"],
};
// The fields a status action changes, so the board can redraw before the server answers.
// Returns null when the result cannot be predicted; the page then waits for the reply.
function predictTaskChange(task, name) {
  if (name === "archive" || name === "unarchive") {
    const archive = name === "archive";
    if (archive ? !["done", "closed"].includes(task.status) || task.archived : !task.archived) return null;
    return {archived: archive, editable: false, feedback_editable: false};
  }
  const rule = taskTransitions[name];
  if (!rule || !rule[0].includes(task.status)) return null;
  const status = name === "unreject" ? task.returned_from : rule[1];
  if (!status || (name === "unreject" && (task.archived || !["draft", "review"].includes(status)))) return null;
  const patch = {status, editable: ["draft", "blocked"].includes(status),
    returned_from: name === "reject" && ["draft", "review"].includes(task.status) ?
      (task.status === "draft" ? "draft" : "review") : ""};
  patch.feedback_editable = !["done", "closed"].includes(status);
  if (!["done", "closed"].includes(status)) patch.archived = false;
  return patch;
}
function taskCopies(task) {
  const key = taskKey(task), found = new Set([task]);
  const lists = [tk.tasks, ...(wb.board || []).map(card => card.tasks), ...(wb.active || []).map(card => card.tasks)];
  for (const list of lists) for (const item of list || []) if (taskKey(item) === key) found.add(item);
  return [...found];
}
// Patches every in-memory copy of the task (list, board cards, today view); returns a function that undoes it.
function patchTask(task, patch) {
  const before = taskCopies(task).map(copy => [copy, Object.fromEntries(Object.keys(patch).map(name => [name, copy[name]]))]);
  for (const [copy] of before) Object.assign(copy, patch);
  tk.version++;
  return () => {
    for (const [copy, old] of before) Object.assign(copy, old);
    tk.version++;
  };
}
function upsertLocalTasks(updatedTasks, {removeTodoId = null} = {}) {
  const list = Array.isArray(updatedTasks) ? updatedTasks : [updatedTasks];
  for (const saved of list) {
    if (!saved) continue;
    if (tk.tasks) {
      const idx = tk.tasks.findIndex(entry => entry.project_id === saved.project_id && entry.id === saved.id);
      if (idx >= 0) Object.assign(tk.tasks[idx], saved);
      else tk.tasks.push(saved);
    }
    for (const card of [...(wb.board || []), ...(wb.active || [])]) {
      if (card.id !== saved.project_id) continue;
      if (card.tasks) {
        const idx = card.tasks.findIndex(entry => entry.id === saved.id);
        if (idx >= 0) Object.assign(card.tasks[idx], saved);
        else card.tasks.push(saved);
      }
      if (removeTodoId != null && card.todos) {
        card.todos = card.todos.filter(item => item.id !== removeTodoId);
      }
    }
  }
  if (removeTodoId != null && wb.todos) {
    wb.todos = wb.todos.filter(item => item.id !== removeTodoId);
  }
  tk.version++;
  redrawTasks();
  scheduleTaskRefresh();
}
function redrawTasks() {
  if (inlineFeedbackState?.host.isConnected) return;
  if (["home", "board"].includes(view)) renderWorkbench();
}
// Sends a status change after redrawing it locally. A rejected change is rolled back.
async function changeTask(task, name, send) {
  const patch = predictTaskChange(task, name);
  const undo = patch ? patchTask(task, patch) : null;
  if (undo) redrawTasks();
  try {
    const saved = await send();
    patchTask(task, saved);
    redrawTasks();
    scheduleTaskRefresh();
    return saved;
  } catch (error) {
    if (undo) {
      undo();
      redrawTasks();
    }
    throw error;
  }
}
// Reconciles with the files without blocking: dependents' waiting state and outside edits show up here.
function scheduleTaskRefresh() {
  clearTimeout(tk.refreshTimer);
  tk.refreshTimer = setTimeout(() => refreshTasksQuiet().catch(() => {}), 500);
}
async function refreshTasksQuiet() {
  const version = tk.version;
  const result = await api("/tasks");
  // A newer local change owns the next refresh; this answer may predate it.
  if (version !== tk.version || !tk.tasks) return;
  const byProject = new Map();
  for (const task of result.tasks) byProject.set(task.project_id, [...(byProject.get(task.project_id) || []), task]);
  let changed = JSON.stringify(tk.tasks) !== JSON.stringify(result.tasks);
  tk.tasks = result.tasks;
  for (const card of [...(wb.board || []), ...(wb.active || [])]) {
    const fresh = byProject.get(card.id);
    if (!fresh || !card.tasks || JSON.stringify(card.tasks) === JSON.stringify(fresh)) continue;
    card.tasks = fresh;
    changed = true;
  }
  if (!changed || document.activeElement?.matches("input:not(.board-choice), textarea, select")) return;
  if (wb.editing?.mode === "edit" || wb.editing?.feedback || wb.editing?.dirty || wb.renaming) return;
  redrawTasks();
}

async function taskAction(task, actionName, control, feedback = "") {
  await action(control, async () => {
    const saved = await changeTask(task, actionName,
      () => api("/tasks/action", "POST", {project_id: task.project_id, task_id: task.id, action: actionName, feedback}));
    if (saved.review_message) toast(saved.review_message + (saved.review_warning ? "；" + saved.review_warning : ""), saved.review_warning ? "warning" : "success");
    else if (saved.review_warning) toast(saved.review_warning, "warning");
    else if (actionName === "accept") toast(task.id + " 已审核通过", "success");
    else if (actionName === "dispatch") toast(task.id + " 已标为已派发", "success");
    else if (actionName === "mark_review") toast(task.id + " 已标为待审核", "success");
    else if (actionName === "mark_done") toast(task.id + " 已标为已完成", "success");
    if (actionName === "unreject") toast(task.id + " 已撤销退回");
    if (actionName === "redispatch") redispatchToast(task);
  }, error => toast(error.message, "error"));
}
function redispatchToast(task) {
  toast("已重新派发，可复制执行提示词", false,
    button("复制执行提示词", event => copySingleTaskPrompt(task, "executor", event.currentTarget), "toast-action"));
}
async function refreshTasks() {
  await loadWorkbench();
}

function canUnreject(task) {
  return task.status === "todo" && !task.archived && ["draft", "review"].includes(task.returned_from);
}
function returnToast(message, tasks, level = "info") {
  const eligible = tasks.filter(canUnreject);
  const undo = eligible.length ? button("撤销", event => {
    if (eligible.length === 1) return taskAction(eligible[0], "unreject", event.currentTarget);
    return changeSelectedTasks(eligible.map(item => ({kind: "task", item})), "unreject", "撤销退回", event.currentTarget);
  }, "toast-action") : null;
  toast(message, level, undo, undo ? 8000 : 3000);
}
function askFeedback(task, actionName, title) {
  const reopening = actionName === "reopen";
  const label = reopening ? "重新打开" : "退回重新规划";
  const text = autoGrow(el("textarea", {placeholder: reopening ? "请填写重新打开的原因" : "写给规划者的修改意见（可选）",
    "aria-label": reopening ? "重新打开意见" : "退回意见"}));
  const uploads = new Set();
  attachFeedbackImages(text, [{task, name: actionName}], uploads);
  const submit = button(label, event => {
    if (uploads.size) return dialogError(new Error("请等图片上传完成后再提交"));
    if (reopening && !text.value.trim()) return dialogError(new Error("请写明重新打开的原因"));
    action(event.currentTarget, async () => {
      const saved = await changeTask(task, actionName,
        () => api("/tasks/action", "POST", {project_id: task.project_id, task_id: task.id, action: actionName, feedback: text.value}));
      $("dialog").close();
      returnToast(task.id + (reopening ? " 已回到待确认" : " 已回到待规划"), [{...task, ...saved}]);
    }, dialogError);
  }, "primary", {"data-save": "", title: saveHint(label)});
  dialog(title, notice(task.id + " · " + task.title), field(reopening ? "重新打开意见" : "退回意见（可选）", text),
    el("div", {class: "form-actions editor-actions"}, button("取消", () => $("dialog").close()), submit));
}

const taskActionLabels = {
  plan: "复制规划提示词", repeatPlan: "再次复制规划提示词", unplan: "撤回规划", approve: "批准", approveCopy: "批准并复制执行提示词", execute: "复制执行提示词",
  repeat: "再次复制执行提示词", edit: "编辑", reject: "退回重新规划", unreject: "撤销退回", withdraw: "撤回批准",
  dispatch: "标为已派发", undispatch: "撤回派发", redispatch: "中止并重新派发", halt: "中止", accept: "审核通过", mark_review: "标为待审核", mark_done: "标为已完成", archive: "存档", unarchive: "取消存档",
  reopen: "重新打开", close: "放弃", toTodo: "转回待办",
};
const taskActionIcons = {plan: "⧉", repeatPlan: "⧉", approve: "✓", approveCopy: "⧉", execute: "⧉", repeat: "⧉", accept: "✓✓", archive: "↓", unarchive: "↑"};
function taskNextActions(task) {
  const names = task.archived ? ["unarchive"] : ({
    todo: [...(canUnreject(task) ? ["unreject"] : []), "plan", "edit", "approve", ...(canRestoreTodo(task) ? ["toTodo"] : []), "close"],
    planning: ["repeatPlan", "unplan", "close"],
    draft: ["approve", "approveCopy", "plan", "edit", "reject", "close"],
    approved: ["execute", "withdraw", "close"],
    queued: ["repeat", "undispatch", "close"],
    "in-progress": ["redispatch", "halt", "close"],
    // 标为待审核 / 标为已完成: the person finished the blocked step themselves (e.g. pushed a release).
    blocked: ["approve", "approveCopy", "plan", "edit", "reject", "dispatch", "mark_review", "mark_done", "close"],
    // 审核通过 only set the status: the delivery is already on the integration branch.
    review: ["accept", "reject"],
    done: ["archive", "reopen"],
    closed: ["archive", "reopen"],
  }[task.status] || []);
  return names.filter(name => name !== "edit" || (task.editable && !taskActiveSchedule(task))).map((name, index) => ({
    name, label: name === "toTodo" ? taskActionLabels.toTodo + "（1）" : name === "approve" && task.status === "blocked" ? "重新批准" :
      taskActionLabels[name],
    kind: name === "close" ? "danger" : index === 0 && task.status !== "in-progress" ? "primary" : "normal",
    icon: taskActionIcons[name], title: task.status === "in-progress" ? "请先确认执行者已经停止" : null,
  }));
}
function runNextTaskAction(task, {name, label}, control = null) {
  if (["plan", "repeatPlan"].includes(name)) {
    return action(control, async () => {
      const key = taskKey(task);
      const changed = planningFeedbackChanged.delete(key);
      try { await showTaskPrompt("planner", [task]); }
      catch (error) {
        if (changed) planningFeedbackChanged.add(key);
        throw error;
      }
    });
  }
  if (name === "execute" || name === "repeat") return copySingleTaskPrompt(task, "executor", control);
  if (name === "approveCopy") return executeBoardItems([{kind: "task", item: task}], control, name);
  if (name === "toTodo") return convertBoardItems([{kind: "task", item: task}], "todo", control);
  return runTaskAction(task, name, label, control);
}
async function runTaskAction(task, name, label, control = null) {
  if (name === "reject" || name === "reopen") {
    // On the board the comment is typed in the task's own panel.
    if (["home", "board"].includes(view) && await openTaskInline(task, "view")) {
      wb.editing.feedback = {name, label};
      renderWorkbench();
      const input = $(view + "-view").querySelector(".task-panel .task-feedback-input");
      input?.focus({preventScroll: true});
      input?.closest(".task-feedback-draft").scrollIntoView({block: "center"});
    } else askFeedback(task, name, label + "任务");
  } else if (name === "edit") editTask(task);
  else if (name === "close") {
    if (await askConfirm({title: "放弃任务", message: "放弃任务「" + task.title + "」？" + (task.status === "in-progress" ? "请先确认执行者已经停止。" : "") + "之后可在「已放弃」列中重新打开。", confirmLabel: "放弃任务", danger: true})) {
      taskAction(task, name, control);
    }
  } else taskAction(task, name, control);
}

// Single click shows a task in place, double click edits it there (see taskPanel).
function openTask(task) {
  openTaskInline(task, "view");
}
function editTask(task) {
  if (task.status === "todo" || taskActiveSchedule(task)) return openTask(task);
  if (!task.editable || task.archived) {
    toast("「" + (task.archived ? "存档" : taskLabels[task.status]) + "」的任务不能编辑，先拖回待确认", "warning");
    return;
  }
  openTaskInline(task, "edit");
}
function openTaskInline(task, mode, toggle = false) {
  return openInline("task", taskKey(task), taskEditorValues(task), mode, toggle);
}

const dependencyEditable = new Set(["todo", "draft", "approved", "queued", "blocked"]);
function canRemoveDependencies(task) {
  return !task.archived && dependencyEditable.has(task.status) && Boolean(task.dependencies?.length);
}
function focusDependency(task, dep) {
  const target = {project_id: task.project_id, id: dep.id};
  const key = boardItemKey("task", target);
  const row = $(view + "-view").querySelector(`.task-row[data-key="${CSS.escape(key)}"], .task-card[data-key="${CSS.escape(key)}"]`);
  if (!row || !row.getClientRects().length) return toast(dep.status ? "当前看板中未显示 " + dep.id : dep.id + " 依赖不存在");
  row.scrollIntoView({block: "nearest", inline: "nearest"});
  row.focus({preventScroll: true});
  row.classList.add("task-created-highlight");
  setTimeout(() => row.classList.remove("task-created-highlight"), 1600);
}
function taskDependencyMarkers(task) {
  const pending = (task.dependencies || []).filter(dep => !dep.satisfied);
  if (!pending.length) return null;
  const description = dep => [dep.id + (dep.returned ? "（已退回）" : ""), dep.title, dep.label]
    .filter(Boolean).join(" · ");
  const mark = (control, dep) => {
    control.classList.add("task-dependency-active");
    setTimeout(() => control.classList.remove("task-dependency-active"), 1600);
    focusDependency(task, dep);
  };
  const visible = pending.length > 4 ? pending.slice(0, 3) : pending;
  const markers = visible.map(dep => {
    const number = dep.id.slice(0, -3) === task.id.slice(0, -3) ? dep.id.slice(-3) : dep.id;
    const title = description(dep);
    return button("等 " + number + (dep.returned ? " · 已退回" : ""), event => {
      event.stopPropagation();
      mark(event.currentTarget, dep);
    }, "task-dependency-marker", {title, "aria-label": title});
  });
  if (visible.length < pending.length) {
    const extra = pending.slice(visible.length);
    markers.push(button("+" + extra.length, event => {
      event.stopPropagation();
      const control = event.currentTarget;
      const rect = control.getBoundingClientRect();
      showContextMenu({clientX: rect.left, clientY: rect.bottom, preventDefault() {}},
        extra.map(dep => ({label: description(dep), run: () => mark(control, dep)})));
    }, "task-dependency-marker", {
      title: extra.map(description).join("\n"), "aria-label": "其他 " + extra.length + " 项前置任务",
      "aria-haspopup": "menu",
    }));
  }
  return el("span", {class: "task-dependency-markers"}, markers);
}

function removeDependencies(task, control = null, after = null, cancel = null) {
  const submit = (ids, trigger, fromDialog) => action(trigger, async () => {
    await api("/tasks/dependencies/remove", "POST", {...taskRef(task), dependencies: ids});
    if (fromDialog) $("dialog").close();
    await refreshTasks();
    toast("已解除 " + ids.length + " 项依赖");
    if (after) await after();
  }, fromDialog ? dialogError : undefined);
  if (task.dependencies.length === 1) return submit([task.dependencies[0].id], control, false);
  const selected = new Set();
  const confirm = button("解除选中依赖", event => submit([...selected], event.currentTarget, true),
    "primary", {disabled: true, "data-save": ""});
  const list = el("ul", {class: "folder-summary"}, task.dependencies.map(dep => {
    const [label, box] = checks([dep.id, dep.title, dep.label].filter(Boolean).join(" · "), false);
    box.addEventListener("change", () => {
      if (box.checked) selected.add(dep.id);
      else selected.delete(dep.id);
      confirm.disabled = !selected.size;
    });
    return el("li", {}, label);
  }));
  dialog("解除 " + task.id + " 的依赖", list, el("div", {class: "form-actions"},
    button("取消", () => { if (cancel) cancel(); else $("dialog").close(); }, "outline"), confirm));
}
function dependencyRemoveButton(task, after = null, cancel = null) {
  return button("解除依赖", event => {
    event.stopPropagation();
    removeDependencies(task, event.currentTarget, after, cancel);
  }, "outline");
}
function reviewRepositoryAction(task) {
  const delivery = task.review_delivery;
  if (task.archived || task.status !== "review" || !delivery) return null;
  return {
    label: "打开交付仓库",
    title: delivery.repository,
    run: control => action(control, () => api("/tasks/open-review", "POST", {
      project_id: task.project_id, task_id: task.id,
    })),
  };
}
function taskActions(task) {
  const actions = taskNextActions(task);
  const controls = actions.map(item => button(item.label, event => {
    event.stopPropagation();
    runNextTaskAction(task, item, event.currentTarget);
  }, item.name === "repeatPlan" && planningFeedbackChanged.has(taskKey(task)) ? "primary task-feedback-recopy" :
    item.kind === "primary" ? "primary" : item.kind === "danger" ? "outline task-danger-action" : "outline", {title: item.title}));
  if (task.status === "in-progress") controls.unshift(el("span", {class: "todo-meta"}, "AI 正在处理"));
  const repository = reviewRepositoryAction(task);
  if (repository) {
    const delivery = task.review_delivery;
    controls.unshift(el("span", {class: "todo-meta"}, "交付：" + delivery.branch + "@" + delivery.commit));
    controls.unshift(button(repository.label, event => {
      event.stopPropagation();
      repository.run(event.currentTarget);
    }, "outline", {title: repository.title}));
  }
  if (canRemoveDependencies(task)) controls.push(dependencyRemoveButton(task));
  return controls;
}
// The task detail shown in place (board rows and the 按状态 side panel). It reads and writes the
// open editor in wb.editing: mode "view" shows the text, mode "edit" shows fields (editable states
// only), and feedback shows the comment box for 退回修改 / 重新打开. Redraws keep unsaved text.
// The status pill appears once, in the title line: the board row above the panel, or the panel's
// own heading when it stands alone (withTitle, the 按状态 side panel).
async function uploadImage(file, {kind, projectId, id, feedbackAction}) {
  const form = new FormData();
  form.set("project_id", projectId);
  form.set(kind === "task" ? "task_id" : "todo_id", id);
  if (feedbackAction) form.set("feedback_action", feedbackAction);
  form.set("image", file);
  const {path} = await api(imageEndpoint(kind), "POST", form);
  return path;
}

function withoutLegacyImageMarkers(text) {
  return text.replace(/[⁢-⁤]/g, "");
}

function openImageLightbox(src, alt = "图片") {
  const preview = el("dialog", {class: "task-image-preview", "aria-label": "大图查看"},
    button("关闭", () => preview.close(), "outline"),
    el("img", {src, alt}));
  preview.addEventListener("click", event => { if (event.target === preview) preview.close(); });
  preview.addEventListener("close", () => preview.remove(), {once: true});
  document.body.append(preview);
  preview.showModal();
}

function attachEditorImagePreview(control, options) {
  const {kind, projectId} = options || {};
  if (!kind || !projectId || !imageFolders[kind]) return null;
  const strip = el("div", {class: "editor-image-preview-strip", hidden: "", "aria-label": "已粘贴图片预览"});
  control._imagePreviewStrip = strip;

  const ensureMounted = () => {
    if (control.isConnected && strip.previousElementSibling !== control) {
      control.insertAdjacentElement("afterend", strip);
    }
  };

  const removeImageRef = (start, end) => {
    const val = control.value;
    let from = start, to = end;
    if (val[to] === "\n" && (from === 0 || val[from - 1] === "\n")) to += 1;
    else if (from > 0 && val[from - 1] === "\n" && (to === val.length || val[to] === "\n")) from -= 1;
    control.setRangeText("", from, to, "preserve");
    control.dispatchEvent(new Event("input", {bubbles: true}));
  };

  const renderPreview = () => {
    ensureMounted();
    const text = withoutLegacyImageMarkers(control.value || "");
    const cards = [];
    const uploadingRe = /（图片上传中 \d+…）/g;
    let m;
    while ((m = uploadingRe.exec(text)) !== null) {
      cards.push(el("div", {class: "editor-image-thumb is-uploading", title: m[0]},
        el("span", {class: "editor-image-spinner", "aria-hidden": "true"}),
        el("span", {class: "editor-image-label"}, "上传中…")));
    }
    const imgRe = /!\[([^\]]*)\]\(([^\s)]+)\)/g;
    while ((m = imgRe.exec(text)) !== null) {
      const alt = m[1] || "图片";
      const path = m[2];
      const start = m.index;
      const end = m.index + m[0].length;
      const url = imageMarkdownUrl(kind, {project_id: projectId}, path);
      if (!url) continue;
      const img = el("img", {src: url, alt, loading: "lazy"});
      const thumb = el("div", {class: "editor-image-thumb", title: alt + " · 点击放大"}, img);
      img.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        openImageLightbox(url, alt);
      });
      img.addEventListener("error", () => {
        img.replaceWith(el("span", {class: "editor-image-missing"}, "图片不存在"));
      });
      const removeBtn = button("×", event => {
        event.preventDefault();
        event.stopPropagation();
        removeImageRef(start, end);
      }, "editor-image-remove", {"aria-label": "移除图片 " + alt, title: "移除图片引用"});
      thumb.append(removeBtn);
      cards.push(thumb);
    }
    strip.replaceChildren(...cards);
    strip.hidden = cards.length === 0;
  };

  control.addEventListener("input", renderPreview);
  control.addEventListener("focus", renderPreview);
  queueMicrotask(renderPreview);
  return {strip, render: renderPreview};
}

function attachImageInput(control, options) {
  control.value = withoutLegacyImageMarkers(control.value);
  const {currentControl, uploads, uploadFile = file => uploadImage(file, options)} = options;
  const preview = attachEditorImagePreview(control, options);
  control.addEventListener("contextmenu", event => event.stopPropagation());
  const upload = async event => {
    const transfer = event.clipboardData || event.dataTransfer;
    const files = [...(transfer?.files || [])];
    if (!files.length) return;
    event.preventDefault();
    for (const file of files) {
      const target = currentControl();
      if (!target) return;
      let marker;
      do {
        marker = "（图片上传中 " + ++taskImageUploadSequence + "…）";
      } while (target.value.includes(marker));
      target.setRangeText(marker, target.selectionStart, target.selectionEnd, "end");
      target.dispatchEvent(new Event("input", {bubbles: true}));
      uploads.add(marker);
      let reference = "";
      try {
        if (file.size > 10 * 1024 * 1024) throw new Error("图片不能超过 10 MB");
        reference = "![图片](" + await uploadFile(file) + ")";
      } catch (error) {
        toast(error.message, "error");
      } finally {
        uploads.delete(marker);
        const field = currentControl();
        const offset = field?.value.indexOf(marker) ?? -1;
        if (offset >= 0) {
          const markerEnd = offset + marker.length;
          const prevStart = field.selectionStart;
          const prevEnd = field.selectionEnd;
          const caretInOrAtMarker = prevStart >= offset && prevEnd <= markerEnd;
          if (caretInOrAtMarker) {
            field.setRangeText(reference, offset, markerEnd, "end");
            const endPos = offset + reference.length;
            field.setSelectionRange(endPos, endPos);
          } else {
            const delta = reference.length - marker.length;
            field.setRangeText(reference, offset, markerEnd, "preserve");
            if (prevStart >= markerEnd) {
              field.setSelectionRange(prevStart + delta, prevEnd + delta);
            } else {
              field.setSelectionRange(prevStart, prevEnd);
            }
          }
          field.dispatchEvent(new Event("input", {bubbles: true}));
        }
        preview?.render();
      }
    }
  };
  control.addEventListener("paste", upload);
  control.addEventListener("dragover", event => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  });
  control.addEventListener("drop", upload);
}

let taskImageUploadSequence = 0;

function imageEndpoint(kind) {
  return kind === "task" ? "/tasks/image" : "/project-todos/image";
}

function attachFeedbackImages(control, moves, uploads,
  currentControl = () => control.isConnected ? control : null) {
  const batchPaths = new Map();
  const first = moves[0]?.task;
  attachImageInput(control, {kind: "task", projectId: first?.project_id, id: first?.id, uploads, currentControl, uploadFile: async file => {
    const paths = new Map();
    for (const {task, name} of moves) {
      const path = await uploadImage(file, {kind: "task", projectId: task.project_id, id: task.id, feedbackAction: name});
      paths.set(taskKey(task), path);
    }
    const firstPath = paths.values().next().value;
    batchPaths.set(firstPath, paths);
    return firstPath;
  }});
  return (task, text) => text.replace(/(!\[[^\]]*\]\()([^\s)]+)\)/g,
    (reference, prefix, path) => {
      const target = batchPaths.get(path)?.get(taskKey(task));
      return target ? prefix + target + ")" : reference;
    });
}

function askBatchFeedback(title, moves, reopening, apply) {
  const label = reopening ? "重新打开意见" : "退回意见";
  const input = autoGrow(el("textarea", {"aria-label": label}));
  const uploads = new Set();
  const feedbackFor = attachFeedbackImages(input, moves, uploads);
  dialog(title, field(label + (reopening ? "" : "（可选）"), input),
    el("div", {class: "form-actions editor-actions"}, button("取消", () => $("dialog").close()),
      button("确认", () => {
        if (uploads.size) return dialogError(new Error("请等图片上传完成后再提交"));
        const text = input.value;
        if (reopening && !text.trim()) return dialogError(new Error("请写明重新打开的原因"));
        $("dialog").close();
        apply(task => feedbackFor(task, text));
      }, "primary", {"data-save": ""})));
}

function taskMarkdown(text, task) {
  return withPathLinks(imageMarkdown(text, "task", task, {paths: true}), task);
}
// `planner` is the canonical frontmatter field; older cards returned the same value as `author`.
function taskPlanner(task) {
  return task?.planner || task?.author || "";
}
function pathBaseName(path) {
  const raw = String(path || "");
  const trailing = (/[\\/]+$/.exec(raw) || [""])[0];
  const trimmed = raw.replace(/[\\/]+$/, "");
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  return (name || trimmed) + trailing;
}
// Use the same server resolver for copying, hovering and opening.
function resolveDisplayedPath(link, task) {
  if (!task?.project_id) return Promise.reject(new Error("无法定位文件：缺少项目信息"));
  return api("/tasks/resolve-path", "POST", {project_id: task.project_id, task_id: task.id,
    path: link.dataset.path || "", base: link.dataset.base || ""})
    .then(result => {
      link.title = pathHint(result.path);
      return result.path;
    });
}
function copyTaskPath(link, task) {
  return resolveDisplayedPath(link, task).then(copyPathToClipboard)
    .catch(error => toast(error.message, "error"));
}
function copyPathToClipboard(path) {
  if (!path) return;
  const fallback = () => {
    const area = el("textarea", {readonly: true, "aria-label": "路径"});
    area.value = path;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    let copied = false;
    try { copied = document.execCommand("copy"); } catch {}
    area.remove();
    if (copied) toast("已复制路径：" + path, "success");
    else toast("无法写入剪贴板，请手动复制：" + path, "warning");
  };
  if (!navigator.clipboard?.writeText) return fallback();
  navigator.clipboard.writeText(path).then(() => toast("已复制路径：" + path, "success"), fallback);
}
function openTaskPath(task, link) {
  if (!task?.project_id) {
    toast("无法打开文件：缺少项目信息", "warning");
    return Promise.resolve();
  }
  return api("/tasks/open-path", "POST", {project_id: task.project_id, task_id: task.id,
    path: link.dataset.path || "", base: link.dataset.base || ""})
    .then(result => toast((result.opened === "selected" ? "已在资源管理器中选中 " : "已打开 ") + result.path))
    .catch(error => toast(error.message, "error"));
}
function taskFilePath(task, className = "open-path") {
  const path = task.file || "";
  return withPathLinks(el("a", {href: "#", class: className, draggable: "false", "data-path": path, title: pathHint(path)},
    pathBaseName(path)), task);
}
const pathLinkSelector = "a.md-path, a.open-path";
const pathSelectRoots = new Set();
let pathSelectBound = false;
// While Shift is held, drop href from path links so Chromium lets a drag start inside the link text
// and select it natively; the href is restored when Shift is released or the window loses focus.
function setPathLinksSelectable(root, selectable) {
  for (const link of root.querySelectorAll(pathLinkSelector)) {
    link.draggable = false;
    if (selectable) {
      if (link.hasAttribute("href")) {
        link.dataset.pathHref = link.getAttribute("href");
        link.removeAttribute("href");
      }
      link.classList.add("path-select");
    } else if (link.dataset.pathHref !== undefined) {
      link.setAttribute("href", link.dataset.pathHref);
      delete link.dataset.pathHref;
      link.classList.remove("path-select");
    }
  }
}
function setAllPathLinksSelectable(selectable) {
  for (const root of pathSelectRoots) {
    if (!root.isConnected) { pathSelectRoots.delete(root); continue; }
    setPathLinksSelectable(root, selectable);
  }
}
function bindPathLinkSelection() {
  if (pathSelectBound) return;
  pathSelectBound = true;
  document.addEventListener("keydown", event => {
    if (event.key === "Shift") setAllPathLinksSelectable(true);
  });
  document.addEventListener("keyup", event => {
    if (event.key === "Shift") setAllPathLinksSelectable(false);
  });
  window.addEventListener("blur", () => setAllPathLinksSelectable(false));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) setAllPathLinksSelectable(false);
  });
}
// The configured click mode determines opening or copying; Ctrl/Cmd reverses it.
// Shift+drag selects text, right click keeps both actions.
function withPathLinks(content, task) {
  const findLink = target => target.closest?.(pathLinkSelector) || null;
  const hasSelection = () => (window.getSelection?.()?.toString() || "").length > 0;
  bindPathLinkSelection();
  pathSelectRoots.add(content);
  for (const link of content.querySelectorAll(pathLinkSelector)) link.draggable = false;
  content.addEventListener("mouseover", event => {
    const link = findLink(event.target);
    if (link && !link.contains(event.relatedTarget)) {
      resolveDisplayedPath(link, task).catch(error => { link.title = error.message; });
    }
  });
  content.addEventListener("mousedown", event => {
    if (event.shiftKey) setAllPathLinksSelectable(true);
  });
  content.addEventListener("dragstart", event => {
    if (findLink(event.target)) event.preventDefault();
  });
  content.addEventListener("click", event => {
    const link = findLink(event.target);
    if (!link) return;
    if (event.shiftKey || hasSelection()) {
      if (link.matches('a[href="#"]')) event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const modified = event.ctrlKey || event.metaKey;
    if (modified === (taskPathClickMode() === "copy")) {
      openTaskPath(task, link);
      return;
    }
    copyTaskPath(link, task);
  });
  content.addEventListener("contextmenu", event => {
    const link = findLink(event.target);
    if (!link) return;
    event.preventDefault();
    event.stopPropagation();
    const items = [{label: "复制路径", run: () => copyTaskPath(link, task)}];
    if (task?.project_id) items.push({label: "打开文件 / 在资源管理器中显示", run: () => openTaskPath(task, link)});
    showContextMenu(event, items);
  });
  return content;
}

// 与 web/app.py 的 IMAGE_NAME、IMAGE_IDS 保持一致：允许其他任务的图片和执行者自己命名的文件
const imageFolders = {task: ["assets", /^T\d{6}-\d{2,3}$/], todo: ["todo-assets", /^[1-9]\d*$/]};
const imageFileName = /^(?!\.)[\p{L}\p{N}_.-]+\.(?:png|jpe?g|gif|webp)$/iu;

function imageMarkdownUrl(kind, item, path) {
  const [directory, idPattern] = imageFolders[kind];
  const [folder, id, name, extra] = path.split("/");
  if (folder !== directory || !idPattern.test(id || "") || extra !== undefined ||
      !name || name.length > 100 || !imageFileName.test(name)) return null;
  return "/api" + imageEndpoint(kind) + "?" + new URLSearchParams({project_id: item.project_id, path});
}

function imageMarkdown(text, kind, item, options = {}) {
  const content = markdown(withoutLegacyImageMarkers(text), path => imageMarkdownUrl(kind, item, path), options);
  content.addEventListener("error", event => {
    const thumbnail = event.target.closest?.(".md-image");
    if (thumbnail) thumbnail.replaceWith(el("span", {class: "muted"}, "图片不存在"));
  }, true);
  content.addEventListener("click", event => {
    const image = event.target.closest(".md-image")?.querySelector("img");
    if (!image) return;
    event.stopPropagation();
    const preview = el("dialog", {class: "task-image-preview", "aria-label": "大图查看"},
      button("关闭", () => preview.close(), "outline"),
      el("img", {src: image.src, alt: image.alt}));
    preview.addEventListener("click", event => { if (event.target === preview) preview.close(); });
    preview.addEventListener("close", () => preview.remove(), {once: true});
    document.body.append(preview);
    preview.showModal();
  });
  return content;
}

const planningFeedbackChanged = new Set();

async function saveTaskFeedback(task, entry, text, close = null) {
  const saved = await api("/tasks/feedback", "PUT", {...taskRef(task), entry_id: entry?.id ?? null, version: task.content_version, text});
  const planning = saved.status === "planning";
  if (planning) planningFeedbackChanged.add(taskKey(task));
  close?.();
  const message = "已保存";
  toast(message, "success", null, planning ? 9000 : 3000);
  await refreshTasks().catch(error => toast("已保存，刷新失败：" + error.message, "warning"));
}

async function deleteTaskFeedback(task, entry, control) {
  if (!await askConfirm({title: "删除用户内容", message: "确定删除这条用户内容？",
    confirmLabel: "删除", danger: true})) return;
  return action(control, () => saveTaskFeedback(task, entry, ""));
}

let inlineFeedbackState = null;

function clearInlineFeedbackState() {
  if (inlineFeedbackState?.cleanup) inlineFeedbackState.cleanup();
  inlineFeedbackState = null;
  if (wb.editing?.inlineFeedback) {
    wb.editing.inlineFeedback = null;
    wb.editing.dirty = Boolean(wb.editing.mode === "edit" && wb.editing.dirty);
  }
}

async function openInlineFeedbackEditor(task, entry, host, {onDone = null, placeholder = "输入审核意见，支持粘贴/拖入图片…"} = {}) {
  if (!host) return;
  if (inlineFeedbackState && inlineFeedbackState.entryId === (entry?.id ?? "__new__") && inlineFeedbackState.host === host) {
    inlineFeedbackState.editor?.focus();
    return;
  }
  if (inlineFeedbackState?.dirty && !await confirmDiscard()) return;
  clearInlineFeedbackState();

  const originalNodes = [...host.childNodes];
  const initialText = entry?.text ?? "";
  const originalTask = {...task};
  const editor = el("textarea", {
    rows: 3,
    "aria-label": entry?.id === "request" ? "需求说明" : "审核意见",
    placeholder: entry?.id === "request" ? "输入需求说明，支持粘贴/拖入图片…" : placeholder,
  }, initialText);
  const uploads = new Set();
  const state = {
    entryId: entry?.id ?? "__new__",
    host,
    editor,
    dirty: false,
    cleanup() {
      if (host.isConnected) host.replaceChildren(...originalNodes);
    },
  };
  inlineFeedbackState = state;
  if (wb.editing) {
    wb.editing.inlineFeedback = state;
  }

  const syncDirty = () => {
    state.dirty = editor.value !== initialText;
    if (wb.editing) wb.editing.dirty = state.dirty;
  };
  const grow = () => {
    if (typeof autoGrow === "function") autoGrow(editor);
    else {
      editor.style.height = "auto";
      editor.style.height = Math.max(68, editor.scrollHeight) + "px";
    }
  };
  editor.addEventListener("input", () => { syncDirty(); grow(); });
  attachImageInput(editor, {
    kind: "task", projectId: task.project_id, id: task.id, feedbackAction: "edit", uploads,
    currentControl: () => editor.isConnected ? editor : null,
  });

  const cancel = async () => {
    if (state.dirty && !await confirmDiscard()) return;
    clearInlineFeedbackState();
    onDone?.();
    redrawTasks();
  };
  const submit = async control => {
    if (uploads.size) return toast("请等图片上传完成后再保存", "warning");
    const text = editor.value;
    if (!text.trim()) {
      if (!entry) return toast("请填写审核意见", "warning");
      if (!await askConfirm({title: "删除用户内容", message: "正文为空，确定删除这条用户内容？",
        confirmLabel: "删除", danger: true})) return;
    }
    return action(control, async () => {
      await saveTaskFeedback(originalTask, entry, text, clearInlineFeedbackState);
      onDone?.();
    });
  };
  const saveBtn = button("保存", event => { event.stopPropagation(); submit(event.currentTarget); }, "task-btn-xs primary",
    {"data-save": "", title: "Ctrl/⌘+S 或 Ctrl/⌘+Enter 保存"});
  const cancelBtn = button("取消", event => { event.stopPropagation(); cancel(); }, "task-btn-xs outline",
    {"data-cancel": "", title: "Esc 取消"});
  const wrap = el("div", {class: "task-inline-feedback-editor task-feedback-field"},
    editor,
    el("div", {class: "form-actions editor-actions"}, cancelBtn, saveBtn));
  moveEditorActions(wrap);
  wrap.addEventListener("click", event => event.stopPropagation());
  wrap.addEventListener("dblclick", event => event.stopPropagation());
  wrap.addEventListener("keydown", async event => {
    if (!event.isComposing && (event.ctrlKey || event.metaKey) &&
        (event.key === "Enter" || event.key.toLowerCase() === "s")) {
      event.preventDefault();
      event.stopPropagation();
      await submit(saveBtn);
    } else if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      await cancel();
    }
  });
  host.replaceChildren(entry ? wrap : el("div", {class: "task-user-bubble user-surface"},
    el("div", {class: "task-role-head"}, el("span", {class: "task-user-badge"}, "我 · 审核意见")), wrap));
  grow();
  wrap.scrollIntoView({block: "center"});
  editor.focus({preventScroll: true});
  editor.setSelectionRange(editor.value.length, editor.value.length);
}

function openTaskFeedbackEditor(task, entry = null, host = null) {
  if (host) return openInlineFeedbackEditor(task, entry, host);
  const fallbackHost = document.querySelector(".task-panel .task-round-feedback-slot") ||
    document.querySelector(".task-panel .task-feedback");
  if (fallbackHost) return openInlineFeedbackEditor(task, entry, fallbackHost);
}

function formatTaskStamp(raw) {
  if (!raw) return "";
  const text = String(raw).trim();
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(text);
  return match ? match[1] + " " + match[2] : text.replace("T", " ");
}
function formatFeedbackPrefix(prefix) {
  return String(prefix || "").replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?/, formatTaskStamp);
}
function formatShortStamp(raw) {
  const full = formatTaskStamp(raw);
  if (!full) return "";
  const match = /^\d{4}-(\d{2}-\d{2}) (\d{2}:\d{2})/.exec(full);
  return match ? match[2] : full;
}
function taskDomPrefix(task) {
  return "tp-" + (task.project_id + "-" + task.id).replace(/[^a-zA-Z0-9_-]/g, "_");
}
function parseBlockMeta(text) {
  if (!text) return {time: "", actor: ""};
  const timeMatch = /(?:^|\n)[-*+ ]*(?:时间[：:]\s*)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)/.exec(text);
  const actorMatch = /(?:[（(]|\s|^)(?:操作者|执行者|规划者)[：:]\s*([^）)\n]+)/.exec(text);
  return {time: timeMatch ? timeMatch[1] : "", actor: actorMatch ? actorMatch[1].trim() : ""};
}

function taskFeedbackSection(task, idPrefix = taskDomPrefix(task)) {
  const entries = task.rounds?.length ? [] : (task.feedback_entries || []);
  const legacy = task.feedback_unparsed ?? (entries.length ? "" : task.sections["审核意见"]);
  const hasContent = entries.length > 0 || Boolean(legacy);
  if (!hasContent && !task.feedback_editable) return null;

  const sectionId = idPrefix + "-feedback";
  if (!hasContent && task.feedback_editable) {
    return el("section", {id: sectionId, class: "task-section task-feedback task-feedback-empty scroll-target user-surface"},
      el("div", {class: "task-feedback-bar"},
        el("span", {class: "task-role-label user-text"},
          el("i", {class: "task-role-dot user-dot", "aria-hidden": "true"}),
          "审核意见"),
        el("span", {class: "task-feedback-none muted"}, "暂无")),
      button("编辑", () => openTaskFeedbackEditor(task, null), "plain task-feedback-edit-btn"));
  }

  const rows = entries.map(entry => {
    const contentWrap = el("div", {class: "task-feedback-content"}, taskMarkdown(entry.text, task));
    const edit = () => openInlineFeedbackEditor(task, entry, contentWrap);
    const controls = entry.editable ? el("div", {class: "task-feedback-controls"},
      button("编辑", event => { event.stopPropagation(); edit(); }, "plain"),
      button("删除", event => { event.stopPropagation(); deleteTaskFeedback(task, entry, event.currentTarget); }, "plain task-feedback-delete")) : el("span", {class: "todo-meta task-feedback-controls"}, entry?.readonly_reason || "历史交付情况无法确认");
    const header = el("div", {class: "task-feedback-header"},
      el("span", {class: "todo-meta task-mono"}, formatFeedbackPrefix(entry.prefix)), controls);
    const row = el("li", {class: "task-feedback-entry"}, header, contentWrap);
    if (entry.editable) {
      contentWrap.addEventListener("dblclick", event => {
        if (event.target.closest("a, button, .md-image, textarea")) return;
        event.stopPropagation();
        edit();
      });
      row.addEventListener("contextmenu", event => {
        event.stopPropagation();
        showContextMenu(event, [{label: "编辑审核意见", run: edit},
          {label: "删除审核意见", run: () => deleteTaskFeedback(task, entry)}]);
      });
    }
    return row;
  });
  const addSlot = el("div", {class: "task-round-feedback-slot task-user-bubble-wrap"});
  return el("section", {id: sectionId, class: "task-section task-feedback scroll-target user-surface"},
    el("div", {class: "task-feedback-head"},
      el("span", {class: "task-role-label user-text"},
        el("i", {class: "task-role-dot user-dot", "aria-hidden": "true"}),
        "审核意见"),
      !entries.length && task.feedback_editable
        ? button("编辑", event => {
            event.stopPropagation();
            openInlineFeedbackEditor(task, null, addSlot);
          }, "plain task-feedback-edit-btn") : null),
    legacy ? el("div", {}, el("span", {class: "todo-meta"}, "历史交付情况无法确认"), taskMarkdown(legacy, task)) : null,
    rows.length ? el("ul", {}, rows) : null,
    addSlot);
}

function taskBlockCard(text, {title, time = "", actor = "", id = "", task}) {
  if (!text) return null;
  const parsed = parseBlockMeta(text);
  const stamp = time || parsed.time;
  const who = actor || parsed.actor;
  const metaText = [formatTaskStamp(stamp), who].filter(Boolean).join(" · ");
  return el("section", {id: id || null, class: "task-section task-block-card scroll-target error-surface"},
    el("div", {class: "task-role-head"},
      el("span", {class: "task-role-label error-text"},
        el("i", {class: "task-role-dot error-dot", "aria-hidden": "true"}),
        title),
      metaText ? el("time", {class: "task-role-time task-mono", datetime: stamp || null, title: stamp || null}, metaText) : null),
    el("div", {class: "task-block-body"}, taskMarkdown(text, task)));
}

function taskPinnedBlockSection(task, idPrefix = taskDomPrefix(task)) {
  if (task.status !== "blocked") return null;
  const text = task.sections["阻塞"];
  if (!text) return null;
  return taskBlockCard(text, {
    title: "当前阻塞 · 需人工介入",
    id: idPrefix + "-block",
    task,
  });
}

function copyTaskNumber(task) {
  return navigator.clipboard.writeText(task.id).then(() => toast("已复制 " + task.id), () => toast(task.id));
}

function taskNumber(task, copy = false) {
  const number = el("span", {class: "task-number", onclick: event => event.stopPropagation(),
    ondblclick: event => {
      event.preventDefault();
      event.stopPropagation();
      const range = document.createRange();
      range.selectNodeContents(event.currentTarget);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    },
    oncontextmenu: event => {
      event.stopPropagation();
      showContextMenu(event, [{label: "复制编号", run: () => copyTaskNumber(task)}]);
    }}, task.id);
  return copy ? [number, button("复制", () => copyTaskNumber(task), "link", {"aria-label": "复制任务编号 " + task.id})] : number;
}

function taskPlanningFields(fields, open = false) {
  return el("details", {class: "task-section task-planning-fields", open},
    el("summary", {}, "目标、完成标准和依赖"), fields);
}

function taskRoundDelivery(text) {
  const sections = {execution: [], outcome: [], acceptance: [], userAction: []};
  const labels = {
    "做了什么": "execution", "执行": "execution", "效果": "outcome", "执行结果": "outcome",
    "验证": "outcome", "未完成 / 风险": "outcome", "如何验收": "acceptance",
    "需要你做": "userAction", "需要我做什么": "userAction",
  };
  let current = "outcome", fence = "", fieldIndent = false;
  for (const line of (text || "").split("\n")) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    const field = !fence && /^(?:[-*] |#{3,6} )?(做了什么|执行|效果|执行结果|验证|未完成 \/ 风险|如何验收|需要你做|需要我做什么)[ \t]*(?:[：:][ \t]*(.*)|$)/.exec(line);
    if (field) {
      current = labels[field[1]];
      fieldIndent = !field[2] && current !== "outcome";
      if (current === "outcome") sections[current].push("- " + field[1] + "：" + (field[2] || ""));
      else if (field[2]) sections[current].push(field[2]);
    } else {
      // A field's nested list becomes the top-level list in its own subsection.
      sections[current].push(fieldIndent ? line.replace(/^(?:  |\t)/, "") : line);
    }
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
  }
  const delivery = Object.fromEntries(Object.entries(sections).map(([key, lines]) => [key, lines.join("\n").trim()]));
  delivery.userAction ||= "无";
  return delivery;
}

function todoRequestParts(notes) {
  const original = /^### 用户原话[ \t]*\n+/.exec(notes);
  const start = original ? original.index + original[0].length : 0;
  const plan = /^### 规划回应[ \t]*$/gm;
  const lastSource = [...notes.matchAll(/^### (T\d+-\d+) .*\n+来源：[ \t]*\1[ \t]*$/gm)].at(-1);
  plan.lastIndex = lastSource ? lastSource.index + lastSource[0].length : start;
  const end = plan.exec(notes)?.index ?? notes.length;
  const body = notes.slice(start, end);
  const sources = [...body.matchAll(/^### (T\d+-\d+) (.*)\n+来源：[ \t]*\1[ \t]*\n*/gm)];
  const parts = [];
  if (!sources.length) parts.push({prefix: "", text: body.trim(), suffix: body.slice(body.trimEnd().length)});
  else {
    if (sources[0].index) parts.push({prefix: "", text: body.slice(0, sources[0].index).trim(), suffix: "\n\n"});
    sources.forEach((source, index) => {
      const rest = body.slice(source.index + source[0].length, sources[index + 1]?.index ?? body.length);
      const description = /^#### 说明[ \t]*\n+/m.exec(rest);
      const prefix = source[0] + (description ? rest.slice(0, description.index + description[0].length) : rest);
      const content = description ? rest.slice(description.index + description[0].length) : "";
      const nested = /^### 用户原话[ \t]*\n+/m.exec(content);
      const nestedStart = nested ? nested.index + nested[0].length : 0;
      const response = /^### 规划回应[ \t]*$/m.exec(content);
      const request = content.slice(nestedStart, response?.index ?? content.length);
      parts.push({label: source[2], missingDescription: !description, prefix: prefix + content.slice(0, nestedStart), text: request.trim(),
        suffix: request.slice(request.trimEnd().length) + (response ? content.slice(response.index) : "")});
    });
  }
  return {parts, prefix: notes.slice(0, start), suffix: notes.slice(end), notes};
}

function todoRequestBubble(task, editing = null, id = null) {
  const model = todoRequestParts(editing?.values.notes ?? task.sections["说明"] ?? "");
  const uploads = editing ? (editing.imageUploads ??= new Set()) : null;
  if (editing) editing.requestInvalid = false;
  const area = el("div", {class: "todo-request-content md", contenteditable: editing ? "true" : null,
    role: editing ? "textbox" : null, "aria-label": "需求说明", "aria-multiline": editing ? "true" : null});
  const renderText = (text, host) => {
    let offset = 0;
    for (const match of text.matchAll(/!\[([^\]]*)\]\(([^\s)]+)\)/g)) {
      host.append(document.createTextNode(text.slice(offset, match.index)));
      const img = el("img", {src: imageMarkdownUrl("task", task, match[2]), alt: match[1] || "图片",
        class: "todo-request-image", contenteditable: "false"});
      img.dataset.reference = match[0];
      if (!editing) img.addEventListener("click", event => { event.stopPropagation(); openImageLightbox(img.src, img.alt); });
      host.append(img);
      offset = match.index + match[0].length;
    }
    if (text.length > offset) host.append(document.createTextNode(text.slice(offset)));
  };
  const parts = model.parts.map((part, index) => {
    const host = el("div", {class: "todo-request-part", "data-request-part": String(index)});
    if (part.label) {
      const label = el("span", {class: "todo-request-source", contenteditable: "false", "data-source-label": ""});
      renderText(part.label, label);
      host.append(label);
    }
    if (editing) renderText(part.text, host);
    else if (part.text) host.append(taskMarkdown(part.text, task));
    area.append(host);
    return host;
  });
  function read(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeType !== Node.ELEMENT_NODE || node.hasAttribute("data-source-label")) return "";
    if (node.dataset.reference) return node.dataset.reference;
    if (node.tagName === "BR") return "\n";
    return [...node.childNodes].map((child, index) =>
      (index && child.nodeType === Node.ELEMENT_NODE && ["DIV", "P"].includes(child.tagName) ? "\n" : "") + read(child)).join("");
  }
  function sync() {
    if (!editing) return;
    editing.dirty = true;
    if (parts.length === 1 && !model.parts[0].label && !area.contains(parts[0])) {
      const content = [...area.childNodes];
      parts[0].replaceChildren(...content);
      area.replaceChildren(parts[0]);
    }
    if (parts.some(host => !area.contains(host)) || [...area.childNodes].some((node, index) => node !== parts[index])) {
      editing.requestInvalid = true;
      return;
    }
    editing.requestInvalid = false;
    if (model.parts.every((part, i) => read(parts[i]) === part.text)) { editing.values.notes = model.notes; return; }
    editing.values.notes = model.prefix + model.parts.map((part, i) => {
      const text = read(parts[i]);
      return part.prefix + (part.missingDescription && text ? "\n\n#### 说明\n\n" : "") + text + part.suffix;
    }).join("") + model.suffix;
  }
  if (editing) {
    area.addEventListener("input", sync);
    // Insert plain clipboard text and image nodes at the selection, without browser HTML.
    const insert = (node, replaceSelection = true) => {
      const selection = getSelection();
      if (!selection.rangeCount || !area.contains(selection.anchorNode)) return false;
      const range = selection.getRangeAt(0);
      if (replaceSelection) range.deleteContents();
      else range.collapse(false);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      sync();
      return true;
    };
    area.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.isComposing) {
        event.preventDefault(); insert(document.createTextNode("\n"));
      }
    });
    area.addEventListener("paste", async event => {
      event.preventDefault();
      const files = [...event.clipboardData.files];
      if (!files.length) return insert(document.createTextNode(event.clipboardData.getData("text/plain")));
      for (const file of files) {
        const pending = el("span", {contenteditable: "false", "data-source-label": ""}, "图片上传中…");
        if (!insert(pending, false)) return;
        uploads.add(pending);
        try {
          if (file.size > 10 * 1024 * 1024) throw new Error("图片不能超过 10 MB");
          const path = await uploadImage(file, {kind: "task", projectId: task.project_id, id: task.id});
          const image = el("img", {src: imageMarkdownUrl("task", task, path), alt: "图片",
            class: "todo-request-image", contenteditable: "false"});
          image.dataset.reference = "![图片](" + path + ")";
          pending.replaceWith(image);
        } catch (error) {
          pending.remove();
          toast(error.message, "error");
        } finally {
          uploads.delete(pending);
          sync();
        }
      }
    });
  } else if (!model.parts.some(part => part.text || part.label)) {
    area.replaceChildren(button("点击输入需求说明", () => editTask(task), "plain"));
  }
  return el("section", {id, class: "task-section task-user-bubble-wrap scroll-target"},
    el("div", {class: "task-user-bubble user-surface"},
      el("div", {class: "task-role-head"}, el("span", {class: "task-user-badge"}, "我 · 需求说明")), area));
}

function todoRequestRound(task) {
  return task.rounds?.find(round => round.requirement_changed)?.index
    ?? task.rounds?.find(round => round.index === 1)?.index;
}

function taskRounds(task, idPrefix = taskDomPrefix(task), editing = null, feedbackDraft = null, draftAction = null) {
  if (!task.rounds?.length) return {node: null, groups: []};
  const groups = [];
  const subSection = (label, content) => el("div", {class: "task-ai-sub"},
    el("h4", {class: "task-ai-sub-title"}, label),
    typeof content === "string" ? taskMarkdown(content, task) : content);

  const roundNodes = task.rounds.map((round, idx) => {
    const isLatest = idx === 0;
    const rid = idPrefix + "-r" + round.index;
    const navItems = [];
    const delivery = taskRoundDelivery(round.result);
    const execText = delivery.execution || (!round.result ? round.execution : "");
    const outcomeText = delivery.outcome;
    const acceptanceText = delivery.acceptance;
    const todo = task.status === "todo";
    const hasPlanContent = Boolean(((!todo || !isLatest) && (round.goal || round.criteria)) || round.plan);
    const hasExecContent = Boolean(round.result || execText || outcomeText || acceptanceText);

    const divider = el("div", {id: rid, class: "task-round-divider scroll-target"},
      el("span", {class: "task-round-divider-line", "aria-hidden": "true"}),
      el("span", {class: "task-round-divider-pill"},
        "第 " + round.index + " 轮" + (round.time ? " · " + formatTaskStamp(round.time) : "")),
      el("span", {class: "task-round-divider-line", "aria-hidden": "true"}));

    const parts = [];
    const draftFirst = isLatest && feedbackDraft && draftAction === "reject";
    if (draftFirst) parts.push(el("div", {class: "task-user-bubble-wrap"}, feedbackDraft));

    const roundFeedback = round.feedback_entries || [];
    const renderFeedbackItem = (entry, fallbackText = "", fallbackTime = "") => {
      const text = entry ? entry.text : fallbackText;
      const timeLabel = entry?.prefix ? formatFeedbackPrefix(entry.prefix) : formatTaskStamp(fallbackTime);
      const contentWrap = el("div", {class: "task-feedback-content"}, taskMarkdown(text, task));
      const edit = entry && entry.editable ? () => openInlineFeedbackEditor(task, entry, contentWrap) : null;
      const controls = edit ? el("div", {class: "task-feedback-controls"},
        button("编辑", event => { event.stopPropagation(); edit(); }, "plain"),
        button("删除", event => { event.stopPropagation(); deleteTaskFeedback(task, entry, event.currentTarget); }, "plain task-feedback-delete")) : el("span", {class: "todo-meta task-feedback-controls"}, entry?.readonly_reason || "历史交付情况无法确认");
      const item = el("div", {class: "task-feedback-merged-item"},
        (timeLabel || controls) ? el("div", {class: "task-feedback-header"},
          timeLabel ? el("span", {class: "todo-meta task-mono"}, timeLabel) : el("span", {}),
          controls) : null,
        contentWrap);
      if (edit) {
        contentWrap.addEventListener("dblclick", event => {
          if (event.target.closest("a, button, .md-image, textarea")) return;
          event.stopPropagation();
          edit();
        });
        item.addEventListener("contextmenu", event => {
          event.stopPropagation();
          showContextMenu(event, [{label: "编辑审核意见", run: edit},
            {label: "删除审核意见", run: () => deleteTaskFeedback(task, entry)}]);
        });
      }
      return item;
    };

    if (round.index === 1) {
      // Round 1 keeps the initial requirement bubble independent
      if (round.request || round.background || round.request_editable || (todo && todoRequestRound(task) === 1)) {
        const userId = rid + "-user";
        navItems.push({id: userId, label: "需求说明", dot: "user-dot"});
        const requestEntry = {id: "request", text: round.request || "", editable: round.request_editable, readonly_reason: round.request_readonly_reason};
        const requestContent = renderFeedbackItem(requestEntry);
        const bubble = el("div", {class: "task-user-bubble user-surface"},
          el("div", {class: "task-role-head"},
            el("span", {class: "task-user-badge"}, "我 · 需求说明"),
            round.time ? el("time", {class: "task-role-time user-time task-mono", datetime: round.time, title: round.time},
              formatTaskStamp(round.time)) : null),
          requestContent,
          round.background && !todo ? el("div", {class: "task-user-extra"},
            el("span", {class: "task-user-extra-label"}, "补充说明 · 历史交付情况无法确认"),
            taskMarkdown(round.background, task)) : null);
        parts.push(el("section", {id: userId, class: "task-section task-user-bubble-wrap scroll-target"}, bubble));
      }
      if (roundFeedback.length) {
        const fbId = rid + "-feedback";
        navItems.push({id: fbId, label: "审核意见", dot: "user-dot"});
        parts.push(el("section", {id: fbId, class: "task-section task-round-feedback user-surface scroll-target"},
          el("div", {class: "task-feedback-head"},
            el("span", {class: "task-role-label user-text"},
              el("i", {class: "task-role-dot user-dot", "aria-hidden": "true"}),
              "审核意见")),
          el("div", {class: "task-feedback-merged-list"}, roundFeedback.map(e => renderFeedbackItem(e)))));
      }
    } else {
      // Round >= 2: merge initiating return opinion and all feedback entries into ONE unified box & nav item
      const mergedItems = [];
      if (round.request_entry) mergedItems.push(renderFeedbackItem(round.request_entry));
      else if (round.request) mergedItems.push(renderFeedbackItem(null, round.request, round.time));
      for (const entry of roundFeedback) mergedItems.push(renderFeedbackItem(entry));
      if (mergedItems.length || (!todo && round.background)) {
        const userId = rid + "-user";
        navItems.push({id: userId, label: "审核意见", dot: "user-dot"});
        const showSingleHeader = mergedItems.length === 1;
        const singleEntry = showSingleHeader ? (round.request_entry || roundFeedback[0] || null) : null;
        const bubble = el("div", {class: "task-user-bubble user-surface"},
          el("div", {class: "task-role-head"},
            el("span", {class: "task-user-badge"}, "我 · 审核意见"),
            round.time && !showSingleHeader ? el("time", {class: "task-role-time user-time task-mono", datetime: round.time, title: round.time},
              formatTaskStamp(round.time)) : null,
            round.time && showSingleHeader && !singleEntry ? el("time", {class: "task-role-time user-time task-mono", datetime: round.time, title: round.time},
              formatTaskStamp(round.time)) : null),
          mergedItems.length ? el("div", {class: "task-feedback-merged-list"}, mergedItems) : null,
          round.background && !todo ? el("div", {class: "task-user-extra"},
            el("span", {class: "task-user-extra-label"}, "补充说明 · 历史交付情况无法确认"),
            taskMarkdown(round.background, task)) : null);
        parts.push(el("section", {id: userId, class: "task-section task-user-bubble-wrap scroll-target"}, bubble));
      }
    }

    if (round.index > 1 && round.requirement_changed) {
      const requirementId = rid + "-requirement";
      const currentEditor = todo && editing && todoRequestRound(task) === round.index;
      if (currentEditor || (round.requirement && round.requirement !== round.request)) {
        navItems.push({id: requirementId, label: "修改后的需求说明", dot: "user-dot"});
        parts.push(currentEditor ? todoRequestBubble(task, editing, requirementId) :
          el("section", {id: requirementId, class: "task-section task-user-bubble-wrap scroll-target"},
            el("div", {class: "task-user-bubble user-surface"},
              el("div", {class: "task-role-head"}, el("span", {class: "task-user-badge"}, "我 · 修改后的需求说明"),
                el("span", {class: "todo-meta"}, "历史交付情况无法确认")),
              taskMarkdown(round.requirement, task))));
      }
    }

    if (isLatest && feedbackDraft && !draftFirst) {
      parts.push(el("div", {class: "task-user-bubble-wrap"}, feedbackDraft));
    }

    // Compact inline "添加审核意见" entry inside the latest round
    if (isLatest && task.feedback_editable && !feedbackDraft) {
      const addSlot = el("div", {class: "task-round-feedback-slot task-user-bubble-wrap"});
      const addBtn = button("+ 添加审核意见", event => {
        event.stopPropagation();
        openInlineFeedbackEditor(task, null, addSlot, {placeholder: "补充审核意见，支持粘贴/拖入图片…"});
      }, "plain task-feedback-edit-btn");
      parts.push(el("div", {class: "task-round-add-feedback"}, addBtn), addSlot);
    }

    // Planner card (Neutral gray/white)
    if (hasPlanContent) {
      const planId = rid + "-plan";
      navItems.push({id: planId, label: "规划方案", dot: "ai-dot"});
      const subs = [];
      if (round.plan) subs.push(subSection("规划回应", round.plan));
      if ((!todo || !isLatest) && round.goal) subs.push(subSection("目标", round.goal));
      if ((!todo || !isLatest) && round.criteria) subs.push(subSection("计划验收标准", round.criteria));
      parts.push(el("section", {id: planId, class: "task-section task-ai-card scroll-target"},
        el("div", {class: "task-ai-head"},
          el("span", {class: "task-role-label"},
            el("i", {class: "task-role-dot ai-dot", "aria-hidden": "true"}),
            "规划方案",
            taskPlanner(task) ? el("span", {class: "muted"}, " · " + taskPlanner(task)) : null),
          round.plan_time ? el("time", {class: "task-role-time task-mono", datetime: round.plan_time, title: round.plan_time},
            formatTaskStamp(round.plan_time)) : null),
        el("div", {class: "task-ai-body"}, subs)));
    } else if (isLatest && ["todo", "planning"].includes(task.status)) {
      const waitId = rid + "-plan";
      navItems.push({id: waitId, label: "规划回应", dot: "ai-dot"});
      parts.push(el("section", {id: waitId, class: "task-section task-ai-wait scroll-target"},
        el("span", {class: "task-role-label muted"},
          el("i", {class: "task-role-dot ai-dot", "aria-hidden": "true"}),
          task.status === "planning" ? "规划者正在处理本轮修改…" : "等待规划者回应…"),
        el("span", {class: "task-mono muted"}, taskLabels[task.status] || "")));
    }

    // Executor card (Neutral gray/white)
    if (hasExecContent) {
      const execId = rid + "-exec";
      navItems.push({id: execId, label: "执行与结果", dot: "ai-dot-exec"});
      const subs = [];
      if (round.result) {
        const action = subSection("需要我做什么", delivery.userAction);
        action.classList.add(delivery.userAction === "无" ? "task-user-action-none" : "task-user-action");
        subs.push(action);
      }
      if (execText) subs.push(subSection("做了什么", execText));
      if (outcomeText) subs.push(subSection("执行结果", outcomeText));
      if (acceptanceText) subs.push(subSection("如何验收", acceptanceText));
      parts.push(el("section", {id: execId, class: "task-section task-ai-card scroll-target"},
        el("div", {class: "task-ai-head"},
          el("span", {class: "task-role-label"},
            el("i", {class: "task-role-dot ai-dot-exec", "aria-hidden": "true"}),
            "执行与结果",
            task.executor ? el("span", {class: "muted"}, " · " + task.executor) : null),
          round.exec_time ? el("time", {class: "task-role-time task-mono", datetime: round.exec_time, title: round.exec_time},
            formatTaskStamp(round.exec_time)) : null),
        el("div", {class: "task-ai-body"}, subs)));
    }

    // Historical block card inside this round (only if not duplicated as pinned current block)
    const isCurrentPinnedBlock = isLatest && task.status === "blocked" && Boolean(task.sections["阻塞"]) && round.block === task.sections["阻塞"];
    if (round.block && !isCurrentPinnedBlock) {
      const blockId = rid + "-block";
      navItems.push({id: blockId, label: "阻塞原因", dot: "error-dot"});
      parts.push(taskBlockCard(round.block, {
        title: "阻塞原因",
        time: round.block_time || "",
        actor: round.block_actor || "",
        id: blockId,
        task,
      }));
    }

    const shortTime = formatShortStamp(round.time);
    groups.push({
      title: "第 " + round.index + " 轮" + (shortTime ? " · " + shortTime : ""),
      titleId: rid,
      items: navItems,
    });
    return el("div", {class: "task-round"}, divider, ...parts);
  });

  return {
    node: el("div", {class: "task-rounds", "aria-label": "任务轮次"}, roundNodes),
    groups,
  };
}

function taskTimeline(task, idPrefix = taskDomPrefix(task)) {
  const items = task.timeline?.dated.filter(entry => entry.source === "工作台");
  return items?.length ? el("section", {id: idPrefix + "-timeline", class: "task-section task-timeline task-appendix-card scroll-target"},
    el("h3", {class: "task-appendix-title"}, "状态操作"),
    el("ol", {}, items.map(entry => el("li", {},
      el("time", {class: "task-mono muted", datetime: entry.time, title: entry.time}, formatTaskStamp(entry.time)),
      " · ", entry.title)))) : null;
}

function singleTaskDispatchItem(task) {
  const status = columnOf(task);
  const entry = {kind: "task", item: task};
  let primaryItem = null;
  if (typeof buildSchemeADispatchItem === "function") {
    if (status === "todo") {
      primaryItem = buildSchemeADispatchItem("planning", "规划任务", [entry], 0, {primary: true});
    } else if (status === "planning") {
      primaryItem = buildSchemeADispatchItem("planning", "再次规划", [entry], 0, {primary: true});
    } else if (status === "draft" && !task.waiting_on?.length) {
      primaryItem = buildSchemeADispatchItem("execution", "批准并执行", [entry], 0, {approveFirst: true, primary: true});
    } else if (status === "approved" && !task.waiting_on?.length) {
      primaryItem = buildSchemeADispatchItem("execution", "执行任务", [entry], 0, {primary: true});
    } else if (status === "queued" && !task.waiting_on?.length) {
      primaryItem = buildSchemeADispatchItem("execution", "再次派发执行", [entry], 0, {primary: true});
    } else if (status === "blocked" && !task.waiting_on?.length) {
      primaryItem = buildSchemeADispatchItem("execution", "恢复并继续执行", [entry], 0, {approveFirst: true, primary: true});
    }
  }
  return primaryItem;
}

function splitTaskActions(task) {
  const all = taskNextActions(task).filter(item => !["plan", "repeatPlan", "execute", "repeat", "approveCopy"].includes(item.name));
  const danger = all.filter(item => item.kind === "danger");
  const nonDanger = all.filter(item => item.kind !== "danger");
  const preferredByStatus = {
    blocked: ["approve", "reject", "edit"],
    draft: ["approve", "reject", "edit"],
    todo: ["unreject", "edit", "approve"],
  };
  const preferred = preferredByStatus[task.status];
  let primary, secondary;
  if (preferred) {
    primary = preferred.map(name => nonDanger.find(item => item.name === name)).filter(Boolean);
    const primaryNames = new Set(primary.map(item => item.name));
    secondary = nonDanger.filter(item => !primaryNames.has(item.name));
  } else {
    primary = nonDanger.slice(0, 4);
    secondary = nonDanger.slice(4);
  }
  return {primary, secondary, danger};
}

function makeTaskActionButton(task, item, extraClass = "") {
  const styleClass = item.name === "repeatPlan" && planningFeedbackChanged.has(taskKey(task))
    ? "primary task-feedback-recopy"
    : item.kind === "primary" ? "primary" : item.kind === "danger" ? "outline task-danger-action" : "outline";
  return button(item.label, event => {
    event.stopPropagation();
    runNextTaskAction(task, item, event.currentTarget);
  }, ("task-btn-xs " + styleClass + " " + extraClass).trim(), {title: item.title});
}

function jumpToTaskSection(panel, id) {
  const target = panel.querySelector("#" + CSS.escape(id));
  if (!target) return;
  target.scrollIntoView({behavior: "instant", block: "start"});
  target.classList.remove("flash-highlight");
  void target.offsetWidth;
  target.classList.add("flash-highlight");
  setActiveTaskNav(panel, id);
}

function setActiveTaskNav(panel, id) {
  panel.querySelectorAll("[data-nav-target]").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.navTarget === id);
  });
}

function renderTaskNav(groups, panel) {
  const flat = groups.flatMap(g => g.items.map(it => ({
    ...it,
    short: g.title && g.title.startsWith("第 ") ? g.title.split(" · ")[0] + "·" + it.label : it.label,
  })));
  const desktopGroups = groups.map(g => el("div", {class: "task-toc-group"},
    g.title ? (g.titleId
      ? el("button", {type: "button", class: "task-toc-group-label task-toc-group-btn", "data-nav-target": g.titleId,
        onclick: event => { event.stopPropagation(); jumpToTaskSection(panel, g.titleId); }}, g.title)
      : el("div", {class: "task-toc-group-label"}, g.title)) : null,
    el("div", {class: "task-toc-items"}, g.items.map((it, i) =>
      el("button", {type: "button", class: "task-toc-item" + (flat[0]?.id === it.id ? " active" : ""),
        "data-nav-target": it.id,
        onclick: event => { event.stopPropagation(); jumpToTaskSection(panel, it.id); }},
      el("i", {class: "task-role-dot " + it.dot, "aria-hidden": "true"}),
      el("span", {}, it.label))))));

  const rail = el("aside", {class: "task-nav-rail", "aria-label": "内容导航"},
    el("div", {class: "task-nav-inner"},
      el("div", {class: "task-toc-title"}, "内容导航"),
      el("nav", {class: "task-toc-nav"}, desktopGroups)));

  const mobileBar = el("div", {class: "task-mobile-toc", "aria-label": "快速跳转"},
    flat.map(it => el("button", {type: "button",
      class: "task-mobile-toc-btn" + (flat[0]?.id === it.id ? " active" : ""),
      "data-nav-target": it.id,
      onclick: event => { event.stopPropagation(); jumpToTaskSection(panel, it.id); }},
    el("i", {class: "task-role-dot " + it.dot, "aria-hidden": "true"}),
    el("span", {}, it.short))));

  return {rail, mobileBar};
}

function attachTaskScrollSpy(panel) {
  queueMicrotask(() => {
    if (!panel.isConnected) return;
    const head = panel.querySelector(".task-sticky-head");
    const mobileBar = panel.querySelector(".task-mobile-toc");
    const masthead = document.querySelector(".masthead");
    const heading = document.querySelector(".page-heading");
    const targets = [...panel.querySelectorAll(".task-main-content .scroll-target[id]")]
      .filter(target => panel.querySelector('[data-nav-target="' + CSS.escape(target.id) + '"]'));
    const scrollRoot = () => {
      for (let node = panel.parentElement; node && node !== document.body; node = node.parentElement) {
        if (/auto|scroll|hidden/.test(getComputedStyle(node).overflowY)) return node;
      }
      return document.scrollingElement;
    };
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!panel.isConnected) return;
      const root = scrollRoot();
      const page = root === document.scrollingElement;
      const rootTop = page ? 0 : root.getBoundingClientRect().top + root.clientTop;
      const mastHeight = masthead?.getBoundingClientRect().height || 0;
      document.documentElement.style.setProperty("--masthead-height", mastHeight + "px");
      let offset = 0;
      if (page) {
        offset = mastHeight;
        if (heading && getComputedStyle(heading).position === "sticky") {
          offset += heading.getBoundingClientRect().height;
        }
      }
      const headHeight = head.getBoundingClientRect().height;
      const mobileHeight = mobileBar?.getBoundingClientRect().height || 0;
      panel.style.setProperty("--td-sticky-top", offset + "px");
      panel.style.setProperty("--td-head-h", headHeight + "px");
      panel.style.setProperty("--td-mobile-nav-h", mobileHeight + "px");
      panel.style.setProperty("--td-scroll-height", (page ? innerHeight : root.clientHeight) + "px");
      const line = rootTop + offset + headHeight + mobileHeight + 14;
      let current = targets[0];
      for (const target of targets) {
        if (target.getBoundingClientRect().top <= line) current = target;
        else break;
      }
      if (targets.length && root.scrollTop + root.clientHeight >= root.scrollHeight - 2) {
        current = targets[targets.length - 1];
      }
      if (current) {
        setActiveTaskNav(panel, current.id);
        for (const btn of panel.querySelectorAll('[data-nav-target="' + CSS.escape(current.id) + '"]')) {
          const nav = btn.closest(".task-nav-inner, .task-mobile-toc");
          if (!nav || !nav.clientHeight) continue;
          const bounds = nav.getBoundingClientRect();
          const rect = btn.getBoundingClientRect();
          if (rect.top < bounds.top) nav.scrollTop += rect.top - bounds.top;
          else if (rect.bottom > bounds.bottom) nav.scrollTop += rect.bottom - bounds.bottom;
          if (rect.left < bounds.left) nav.scrollLeft += rect.left - bounds.left;
          else if (rect.right > bounds.right) nav.scrollLeft += rect.right - bounds.right;
        }
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    [head, mobileBar, masthead, heading, scrollRoot(), panel].filter(Boolean)
      .forEach(node => resize.observe(node));
    const removal = new MutationObserver(() => {
      if (panel.isConnected) return;
      resize.disconnect();
      removal.disconnect();
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    });
    removal.observe(document.body, {childList: true, subtree: true});
    document.addEventListener("scroll", schedule, {capture: true, passive: true});
    window.addEventListener("resize", schedule);
    update();
  });
}

function taskPanel(task, redraw, {withTitle = false} = {}) {
  const editing = wb.editing;
  const editMode = editing.mode === "edit" && task.editable && !task.archived;
  const active = editMode || Boolean(editing.feedback);
  const idPrefix = taskDomPrefix(task);
  const uploads = editMode ? (editing.imageUploads ??= new Set()) : null;

  let activeActions = null;
  let activeSections = [];
  let dismissFeedback;
  if (active) {
    const simpleEdit = editMode && task.status === "todo";
    const core = new Map([["目标", "goal"], ["完成标准", "criteria"], ["说明", "notes"]]);
    const shown = [...[...core.keys()].map(name => [name, task.sections[name] || ""]),
      ...Object.entries(task.sections).filter(([name, text]) => text && !["执行总结", "阻塞", "执行记录", "审核意见"].includes(name) && !core.has(name))];
    const sections = editMode && !simpleEdit ? shown.map(([name, text]) => {
      const content = editMode && core.has(name)
        ? editorInput(core.get(name), {class: "task-section-input", "aria-label": name}, true)
        : text ? taskMarkdown(text, task) : el("p", {class: "task-empty"}, task.editable ? "未填写，双击这里或点「编辑」补充" : "未填写");
      if (content.matches("textarea")) {
        content.rows = 1;
        attachImageInput(content, {kind: "task", projectId: task.project_id, id: task.id, uploads, currentControl: () => {
          if (wb.editing !== editing || editing.mode !== "edit") return null;
          return content.isConnected ? content : document.querySelector('.task-section-input[aria-label="' + name + '"]');
        }});
      }
      return el("section", {class: "task-section"}, el("h3", {}, name === "说明" ? "描述" : name),
        content, editMode && name === "说明" ? el("small", {}, "可用三级标题「用户原话」「规划回应」区分内容。") : null);
    }) : [];
    activeSections = sections;
    dismissFeedback = () => {
      Object.assign(editing, {feedback: null, dirty: false});
      editing.values.feedback = "";
      redraw();
    };
    let actions;
    if (editing.feedback) {
      const feedback = editing.feedback;
      const {name, label} = feedback;
      const feedbackUploads = feedback.imageUploads ??= new Set();
      const text = editorInput("feedback", {class: "task-feedback-input", "data-focus": "",
        placeholder: name === "reject" ? "写给规划者的修改意见（可选）" : "请填写重新打开的原因",
        "aria-label": name === "reject" ? "退回意见" : "重新打开意见"}, true);
      attachFeedbackImages(text, [{task, name}], feedbackUploads, () => {
        if (wb.editing !== editing || editing.feedback !== feedback) return null;
        return text.isConnected ? text : document.querySelector(".task-feedback-input");
      });
      const confirm = button("确认" + label, event => {
        if (feedbackUploads.size) return toast("请等图片上传完成后再提交", "warning");
        if (name === "reopen" && !editing.values.feedback?.trim()) return toast("请写明重新打开的原因", "warning");
        action(event.currentTarget, async () => {
          const saved = await changeTask(task, name, () => api("/tasks/action", "POST", {project_id: task.project_id,
            task_id: task.id, action: name, feedback: editing.values.feedback}));
          if (wb.editing === editing && editing.feedback === feedback) {
            Object.assign(editing, {feedback: null, dirty: false, mode: "view"});
            editing.values.feedback = "";
            renderWorkbench();
          }
          returnToast(task.id + (name === "reject" ? " 已回到待规划" : " 已回到待确认"), [{...task, ...saved}]);
        });
      }, "primary", {"data-save": "", title: saveHint("确认" + label)});
      actions = el("div", {class: "task-user-bubble user-surface task-feedback-draft"},
        el("div", {class: "task-role-head"}, el("span", {class: "task-user-badge"}, "我 · " + (name === "reject" ? "退回意见" : "重新打开意见"))),
        el("div", {class: "task-feedback-field"},
          el("div", {class: "form-actions editor-actions"},
          button("取消" + label, dismissFeedback, "outline", {"data-cancel": ""}),
          confirm), text));
    } else {
      const save = button("保存", event => action(event.currentTarget, async () => {
        if (uploads.size) return toast("请等图片上传完成后再保存", "warning");
        if (editing.requestInvalid) return toast("请保留合并需求的来源分隔，或取消后重新编辑", "warning");
        const {title, goal, criteria, notes, depends} = wb.editing.values;
        const saved = await api("/tasks/edit", "POST", {project_id: task.project_id, task_id: task.id, title, goal, criteria, notes, depends});
        await showSavedBoardItem(taskEditorValues(saved));
      }), "primary", {"data-save": "", title: saveHint()});
      actions = el("div", {class: "form-actions task-panel-actions"},
        button("取消", () => leaveEditMode(), "outline", {"data-cancel": ""}), save);
    }
    activeActions = actions;
  }

  // View mode: Scheme C (Compact sticky header, full-height sticky left nav, 3-tone role cards, zero collapse)
  const {primary, secondary, danger} = splitTaskActions(task);
  const dispatch = singleTaskDispatchItem(task);
  const repository = reviewRepositoryAction(task);
  const calendarActions = task.status === "done" ? calendarRecordMenu(calendarSourceKey(task, "task")) : [];
  const moreMenuItems = [
    ...secondary.map(item => ({
      label: item.label,
      icon: item.icon || null,
      title: item.title || null,
      run: () => runNextTaskAction(task, item),
    })),
    ...(repository ? [{label: repository.label, title: repository.title, run: () => repository.run(null)}] : []),
    ...calendarActions.map(entry => ({label: entry.label, run: () => entry.run()})),
    ...(canRemoveDependencies(task) ? [{label: "解除依赖", run: () => removeDependencies(task)}] : []),
  ];
  const moreBtn = moreMenuItems.length ? button("更多 ▾", event => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    showContextMenu({clientX: rect.left, clientY: rect.bottom + 4, preventDefault() {}}, moreMenuItems);
  }, "task-btn-xs outline task-more-btn", {"aria-haspopup": "menu"}) : null;

  const stickyTop = el("div", {class: "task-sticky-top", title: "点击收起，右键打开任务菜单"},
    el("div", {class: "task-sticky-title-group"},
      taskPill(displayedTaskStatus(task)),
      task.archived ? taskPill("archived") : null,
      editMode ? inlineTitleInput("任务标题") : el("h3", {class: "task-sticky-title"}, task.title),
      el("span", {class: "task-number-group task-sticky-id"}, taskNumber(task, true))),
    el("div", {class: "task-sticky-right"},
      el("span", {class: "task-sticky-hint muted"}, "点击收起 · 右键菜单"),
      button("收起", event => { event.stopPropagation(); closeEditor(); }, "task-btn-xs outline task-close-btn",
        {"data-cancel": "", title: "也可以再次单击或按 Esc"}),
      ...(!active ? danger.map(item => makeTaskActionButton(task, item)) : [])));
  stickyTop.addEventListener("click", event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (event.target.closest("button, a, input, select, textarea, .task-number, .task-number-group")) return;
    const selection = getSelection();
    if (selection && !selection.isCollapsed && selection.toString().trim()) return;
    event.stopPropagation();
    closeEditor();
  });
  const stickyHead = el("header", {class: "task-sticky-head", title: "右键打开任务菜单"},
    stickyTop,
    active ? (editMode ? activeActions : null) : el("div", {class: "form-actions task-panel-actions task-sticky-actions"},
      task.status === "in-progress" ? el("span", {class: "task-status-note muted"}, "AI 正在处理") : null,
      task.review_delivery && task.status === "review" && !task.archived
        ? el("span", {class: "task-status-note task-mono muted"}, "交付：" + task.review_delivery.branch + "@" + task.review_delivery.commit) : null,
      repository ? button(repository.label, event => { event.stopPropagation(); repository.run(event.currentTarget); },
        "task-btn-xs outline", {title: repository.title}) : null,
      dispatch ? button(dispatch.label + " · " + dispatch.badge, event => {
        event.stopPropagation(); dispatch.run();
      }, "task-btn-xs primary") : null,
      dispatch ? button("▾", async event => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const choices = await dispatch.children();
        showContextMenu({clientX: rect.left, clientY: rect.bottom, preventDefault() {}}, choices);
      }, "task-btn-xs outline", {"aria-label": "切换派发方式", "aria-haspopup": "menu"}) : null,
      ...primary.map(item => makeTaskActionButton(task, dispatch ? {...item, kind: "normal"} : item)),
      moreBtn));
  stickyHead.addEventListener("contextmenu", event => {
    if (event.target.closest(".task-number")) return;
    event.stopPropagation();
    taskMenu(event, task);
  });

  // Top-pinned feedback only when unparsed legacy text exists or there are no rounds
  const hasRounds = Boolean(task.rounds?.length);
  const feedbackNode = (!hasRounds || task.feedback_unparsed) ? taskFeedbackSection(task, idPrefix) : null;
  const blockNode = taskPinnedBlockSection(task, idPrefix);
  const roundsResult = taskRounds(task, idPrefix, editMode ? editing : null, editing.feedback ? activeActions : null, editing.feedback?.name);
  const timelineNode = taskTimeline(task, idPrefix);
  const recordText = task.sections["执行记录"];
  const recordNode = recordText ? el("section", {id: idPrefix + "-records", class: "task-section task-execution-record task-appendix-card scroll-target"},
    el("h3", {class: "task-appendix-title"}, "执行记录"),
    taskMarkdown(recordText, task),
    taskFilePath(task, "open-path task-mono"))
    : taskFilePath(task, "open-path task-mono");

  const appendixItems = [];
  if (timelineNode) appendixItems.push({id: idPrefix + "-timeline", label: "状态操作", dot: "ai-dot"});
  if (recordText) appendixItems.push({id: idPrefix + "-records", label: "执行记录", dot: "ai-dot"});

  const topItems = [];
  if (feedbackNode) topItems.push({id: idPrefix + "-feedback", label: "审核意见", dot: "user-dot"});
  if (blockNode) topItems.push({id: idPrefix + "-block", label: "当前阻塞", dot: "error-dot"});

  const navGroups = [
    ...(topItems.length ? [{title: null, items: topItems}] : []),
    ...roundsResult.groups,
    ...(appendixItems.length ? [{title: "记录与附录", items: appendixItems}] : []),
  ];

  const activeSchedule = typeof taskActiveSchedule === "function" ? taskActiveSchedule(task) : null;
  const scheduleMeta = activeSchedule ? el("span", {}, "定时：",
    el("strong", {}, scheduleStageText(activeSchedule) + " · " +
      (activeSchedule.agent_name || activeSchedule.agent || "") + " · " +
      scheduleFullText(activeSchedule.due) + (activeSchedule.status === "missed" ? "（已错过）" : ""))) : null;
  const metaStrip = el("div", {class: "task-meta task-meta-strip"},
    withTitle ? el("span", {}, task.project_name) : null,
    taskPlanner(task) ? el("span", {}, "规划：", el("strong", {}, taskPlanner(task))) : null,
    task.executor ? el("span", {}, "执行：", el("strong", {}, task.executor)) : null,
    editMode && task.status !== "todo" ? el("label", {class: "task-depends-input"}, "依赖", editorInput("depends", {"aria-label": "依赖"})) :
    task.status !== "todo" && task.depends ? el("span", {}, "依赖：", el("strong", {}, task.depends)) : null,
    scheduleMeta,
    taskDispatchMarker(task) ? el("span", {class: "muted"}, taskDispatchMarker(task)) : null,
    task.created ? el("span", {class: "task-meta-created task-mono muted"}, "创建于 " + formatTaskStamp(task.created)) : null);

  const appendixWrap = el("div", {class: "task-appendix"},
    appendixItems.length ? el("div", {class: "task-round-divider"},
      el("span", {class: "task-round-divider-line", "aria-hidden": "true"}),
      el("span", {class: "task-round-divider-pill"}, "记录与附录"),
      el("span", {class: "task-round-divider-line", "aria-hidden": "true"})) : null,
    timelineNode,
    recordNode);

  const panel = el("div", {class: "board-editor task-panel task-panel-v2" + (active ? " editing" : "") + (withTitle ? " task-panel-standalone" : ""), "data-editor": active ? "" : null, tabindex: "-1"});
  const {rail, mobileBar} = renderTaskNav(navGroups, panel);

  const mainContent = el("div", {class: "task-main-content"},
    editing.feedback && !hasRounds ? el("div", {class: "task-user-bubble-wrap"}, activeActions) : null,
    editMode && activeSections.length ? el("section", {class: "task-ai-card"}, el("div", {class: "task-ai-head"}, "编辑规划方案"), el("div", {class: "task-ai-body"}, activeSections)) : null,
    feedbackNode,
    blockNode,
    task.status === "todo" && !task.rounds?.length ? todoRequestBubble(task, editMode ? editing : null) : null,
    roundsResult.node,
    appendixWrap);

  const contentCol = el("div", {class: "task-content-col"}, metaStrip, mainContent);
  const twoCol = el("div", {class: "task-two-col"}, navGroups.length ? rail : null, contentCol);

  panel.append(stickyHead, navGroups.length ? mobileBar : "", twoCol);
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (editing.feedback) {
      if (!editing.dirty) dismissFeedback();
      else confirmDiscard().then(ok => { if (ok) dismissFeedback(); });
    } else closeEditor();
  });
  panel.addEventListener("contextmenu", event => event.stopPropagation());
  if (!active && task.editable && !task.archived && !taskActiveSchedule(task)) editOnDouble(panel, () => editTask(task));
  else panel.addEventListener("dblclick", event => event.stopPropagation());
  attachTaskScrollSpy(panel);
  return panel;
}
function taskEditorValues(task) {
  return {title: task.title, goal: task.sections["目标"] || "", criteria: task.sections["完成标准"] || "",
    notes: task.sections["说明"] || "", depends: task.depends || "", feedback: ""};
}


// Right-click menu, styled like a macOS context menu.
function closeContextMenu() {
  document.querySelectorAll(".context-menu").forEach(menu => menu.remove());
}
function showContextMenu(event, items, host = document.body) {
  event.preventDefault();
  closeMultiFilter();
  closeContextMenu();
  const positionSubmenu = (submenu, triggerRect) => {
    const {width, height} = submenu.getBoundingClientRect();
    const rightLeft = triggerRect.right - 4;
    const leftLeft = triggerRect.left - width + 4;
    const x = rightLeft + width <= innerWidth - 8 ? rightLeft :
      leftLeft >= 8 ? leftLeft : Math.max(8, innerWidth - width - 8);
    let y = triggerRect.top - 4;
    if (y + height > innerHeight - 8) y = Math.max(8, triggerRect.bottom + 4 - height);
    y = Math.max(8, Math.min(y, innerHeight - height - 8));
    submenu.style.left = x + "px";
    submenu.style.top = y + "px";
  };
  const buildMenu = (entries, parentMenu = null, triggerBtn = null) => {
    const menu = el("div", {class: "context-menu" + (parentMenu ? " context-submenu" : ""), role: "menu", tabindex: "-1"});
    let activeSubmenu = null;
    let activeTrigger = null;
    const closeSubmenu = ({restoreFocus = false} = {}) => {
      if (activeSubmenu) {
        activeSubmenu._closeSubmenu?.();
        activeSubmenu.remove();
        activeSubmenu = null;
      }
      if (activeTrigger) {
        activeTrigger.setAttribute("aria-expanded", "false");
        activeTrigger.classList.remove("submenu-open");
        if (restoreFocus) activeTrigger.focus({preventScroll: true});
        activeTrigger = null;
      }
    };
    menu._closeSubmenu = closeSubmenu;
    const renderItems = list => list.map(item => {
      if (item === "-") return el("hr");
      const hasSubmenu = Boolean(item.children);
      const btn = el("button", {
        type: "button",
        role: item.checked === undefined ? "menuitem" : "menuitemradio",
        "aria-checked": item.checked === undefined ? null : String(item.checked),
        "aria-haspopup": hasSubmenu ? "menu" : null,
        "aria-expanded": hasSubmenu ? "false" : null,
        class: item.danger ? "danger-item" : item.primary ? "primary-item" : "",
        disabled: item.disabled || null,
        title: item.title || null,
      },
      item.dot ? el("i", {class: "dot state-" + item.dot, "aria-hidden": "true"}) : null,
      item.icon ? el("span", {class: "task-action-icon", "aria-hidden": "true"}, item.icon) : null,
      el("span", {class: "context-menu-label"}, item.label),
      item.badge ? el("span", {class: "context-menu-badge", title: hasSubmenu ? null : item.badge}, item.badge) : null,
      hasSubmenu ? el("span", {class: "context-submenu-arrow", "aria-hidden": "true"}, "›") : null);
      if (hasSubmenu && !item.disabled) {
        const openSub = ({focusFirst = false} = {}) => {
          if (activeTrigger === btn && activeSubmenu) {
            if (focusFirst) {
              (activeSubmenu.querySelector("button:not([disabled])") || activeSubmenu).focus();
            }
            return;
          }
          closeSubmenu();
          activeTrigger = btn;
          btn.setAttribute("aria-expanded", "true");
          btn.classList.add("submenu-open");
          const resolved = typeof item.children === "function" ? item.children() : item.children;
          if (resolved && typeof resolved.then === "function") {
            const sub = buildMenu([{label: "正在读取…", disabled: true}], menu, btn);
            activeSubmenu = sub;
            host.append(sub);
            positionSubmenu(sub, btn.getBoundingClientRect());
            if (focusFirst) sub.focus({preventScroll: true});
            const renderLoaded = loaded => {
              if (activeSubmenu !== sub || !sub.isConnected) return;
              const ownsFocus = sub.contains(document.activeElement);
              const replacement = buildMenu(loaded, menu, btn);
              sub.replaceWith(replacement);
              activeSubmenu = replacement;
              positionSubmenu(replacement, btn.getBoundingClientRect());
              if (ownsFocus) (replacement.querySelector("button:not([disabled])") || replacement).focus();
            };
            resolved.then(renderLoaded, error => renderLoaded([{label: error.message, disabled: true}]));
            return;
          }
          const sub = buildMenu(resolved, menu, btn);
          activeSubmenu = sub;
          host.append(sub);
          positionSubmenu(sub, btn.getBoundingClientRect());
          if (focusFirst) sub.querySelector("button:not([disabled])")?.focus({preventScroll: true});
        };
        btn.addEventListener("pointerenter", e => {
          if (e.pointerType === "touch") return;
          if (document.activeElement !== menu && menu.contains(document.activeElement)) menu.focus({preventScroll: true});
          openSub();
        });
        btn.addEventListener("click", e => {
          e.stopPropagation();
          if (item.run && e.detail > 0) {
            closeContextMenu();
            item.run();
            return;
          }
          openSub({focusFirst: e.detail === 0});
        });
      } else {
        btn.addEventListener("pointerenter", e => {
          if (e.pointerType === "touch") return;
          if (document.activeElement !== menu && menu.contains(document.activeElement)) menu.focus({preventScroll: true});
          closeSubmenu();
        });
        btn.addEventListener("click", () => { if (!item.disabled && item.run) { closeContextMenu(); item.run(); } });
      }
      return btn;
    });
    const available = entries.filter(item => item === "-" || !item.disabled || (!item.run && !item.children));
    const visible = available.filter((item, index) => item !== "-" ||
      (index > 0 && index < available.length - 1 && available[index - 1] !== "-"));
    menu.append(...renderItems(visible));
    menu.addEventListener("pointermove", e => {
      if (e.pointerType !== "touch" && document.activeElement !== menu && menu.contains(document.activeElement)) {
        menu.focus({preventScroll: true});
      }
    });
    menu.addEventListener("keydown", e => {
      const enabled = [...menu.querySelectorAll("button:not([disabled])")];
      const idx = enabled.indexOf(document.activeElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        enabled[(idx + 1) % enabled.length]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        enabled[idx < 0 ? enabled.length - 1 : (idx - 1 + enabled.length) % enabled.length]?.focus();
      } else if (e.key === "ArrowRight") {
        const focused = document.activeElement;
        if (focused?.getAttribute("aria-haspopup") === "menu") {
          e.preventDefault();
          focused.click();
        }
      } else if (e.key === "ArrowLeft" && parentMenu) {
        e.preventDefault();
        e.stopPropagation();
        parentMenu._closeSubmenu?.({restoreFocus: true});
      } else if (e.key === "Escape") {
        if (activeSubmenu) {
          e.preventDefault();
          e.stopPropagation();
          closeSubmenu({restoreFocus: true});
        } else if (parentMenu) {
          e.preventDefault();
          e.stopPropagation();
          parentMenu._closeSubmenu?.({restoreFocus: true});
        }
      }
    });
    return menu;
  };
  const menu = buildMenu(items);
  host.append(menu);
  const {width, height} = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(event.clientX, innerWidth - width - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(event.clientY, innerHeight - height - 8)) + "px";
  menu.focus({preventScroll: true});
}
addEventListener("pointerdown", event => { if (!event.target.closest(".context-menu")) closeContextMenu(); }, true);
addEventListener("keydown", event => { if (event.key === "Escape") closeContextMenu(); });
addEventListener("scroll", event => {
  if (!event.target.closest?.(".context-menu") && !document.querySelector(".agent-run-stop-menu")) closeContextMenu();
}, true);
addEventListener("resize", closeContextMenu);
addEventListener("blur", closeContextMenu);

function selectedBoardTitles() {
  return boardSelectedItems();
}
async function copyBoardTitles(selected, includeId) {
  const text = selected.map(({kind, item}) =>
    includeId ? (kind === "todo" ? "待办 #" + item.id : item.id) + " " + item.title : item.title
  ).join("\n");
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制 " + selected.length + " 个标题");
  } catch {
    toast(text);
  }
}
function boardTitleMenu(selected) {
  return [
    ...(selected.some(({kind}) => kind === "todo") ? [{label: "移到其他项目…", run: () => openProjectTodoMove(selected)}] : []),
    {label: "复制信息", children: [
      {label: "复制标题", run: () => copyBoardTitles(selected, false)},
      {label: "复制编号和标题", run: () => copyBoardTitles(selected, true)},
    ]},
  ];
}
function taskMenu(event, task) {
  if ((view === "board" || view === "home") && !event.target.closest(".task-sticky-head")) {
    pickContextRow(event.target.closest(".task-card, .task-row"));
    const selected = selectedBoardTitles();
    if (selected.length > 1) return showBoardBatchMenu(event, selected);
  }
  const entry = {kind: "task", item: task};
  const next = taskNextActions(task);
  const toItem = act => ({label: act.label, primary: false, danger: act.kind === "danger",
    title: act.title, run: () => runNextTaskAction(task, act)});
  const openWith = app => action(null, async () => {
    await api("/projects/" + task.project_id + "/open", "POST", {app});
    toast("已打开 " + task.project_name);
  });
  const repository = reviewRepositoryAction(task);
  const status = columnOf(task);
  let primaryItem = singleTaskDispatchItem(task);
  if (!primaryItem && status === "in-progress" && typeof openCLIRuns === "function") {
    primaryItem = {label: "查看 CLI 运行日志…", primary: true, run: () => openCLIRuns(null)};
  } else if (!primaryItem && status === "review") {
    const accept = next.find(a => a.name === "accept");
    if (accept) primaryItem = {...toItem(accept), primary: true};
  } else if (!primaryItem && status === "done") {
    const cal = calendarRecordMenu(calendarSourceKey(task, "task"))[0];
    if (cal) primaryItem = {...cal, primary: true};
  }

  const secondary = next
    .filter(a => a.name !== "edit" && a.kind !== "danger" && a.name !== "plan" && a.name !== "repeatPlan" && a.name !== "execute" && a.name !== "repeat" && a.name !== "approveCopy")
    .filter(a => !(status === "review" && a.name === "accept"))
    .map(toItem);
  if (canRemoveDependencies(task)) secondary.push({label: "解除依赖", run: () => removeDependencies(task)});
  if (repository) secondary.push(repository);

  const openProjectSubmenu = {
    label: "打开项目",
    children: [
      {label: "用 VS Code 打开项目", run: () => openWith("code")},
      {label: "在资源管理器中打开项目", run: () => openWith("explorer")},
    ],
  };
  const copyInfoSubmenu = {
    label: "复制信息",
    children: [
      {label: "复制标题", run: () => copyBoardTitles([entry], false)},
      {label: "复制编号和标题", run: () => copyBoardTitles([entry], true)},
      {label: "复制任务文件路径", run: () => navigator.clipboard.writeText(task.file).then(() => toast("已复制路径"), () => toast(task.file))},
    ],
  };
  const packCard = typeof taskPackCard === "function" ? taskPackCard(task.project_id) : null;
  const packTools = [];
  const packUnit = event.target.closest(".task-row")?.packUnit;
  if (packCard && packUnit) {
    packTools.push({label: "任务包操作", children: taskPackMenuItems(packCard, packUnit)});
  }
  if (packCard) {
    const packs = packCard.task_packs || [];
    const owner = packs.find(pack => pack.tasks.includes(task.id));
    if (owner) {
      packTools.push({label: "移出当前任务包", run: () => updateTaskPacks(packCard,
        list => list.map(pack => pack.id === owner.id
          ? {...pack, tasks: pack.tasks.filter(id => id !== task.id)} : pack),
        "已移出任务包")});
    } else if (packs.length) {
      packTools.push({label: "加入任务包", children: packs.map(pack => ({
        label: pack.name + "（" + pack.tasks.length + " 项）",
        run: () => updateTaskPacks(packCard,
          list => list.map(item => item.id === pack.id
            ? {...item, tasks: [...item.tasks, task.id]} : item),
          "已加入任务包「" + pack.name + "」"),
      }))});
    }
  }
  const activeSchedule = typeof taskActiveSchedule === "function" ? taskActiveSchedule(task) : null;
  const scheduleTools = activeSchedule ? [{
    label: "定时管理 · " + scheduleStageText(activeSchedule) + " " + scheduleShortText(activeSchedule.due),
    children: [
      {label: "改期…", disabled: !["pending", "missed"].includes(activeSchedule.status),
        run: () => openScheduleReschedule({ids: [activeSchedule.id], title: "改期定时"})},
      {label: "从定时包移除", disabled: !["pending", "missed"].includes(activeSchedule.status),
        run: () => removeTaskFromSchedule(task)},
      ...(activeSchedule.status === "missed"
        ? [{label: "立即补跑", run: () => resumeMissedSchedule(activeSchedule.id)}] : []),
      {label: "取消整个定时包", disabled: !["pending", "missed"].includes(activeSchedule.status), danger: true,
        run: () => cancelSchedulePackage(activeSchedule.id)},
      {label: "管理定时任务…", run: () => showDispatchSchedules()},
    ],
  }] : [];
  const tools = [
    ...(status !== "in-progress" && ["planning", "queued"].includes(status) && typeof openCLIRuns === "function"
      ? [{label: "查看 CLI 运行日志…", run: () => openCLIRuns(null)}] : []),
    {label: "展开详情", run: () => openTask(task)},
    ...next.filter(a => a.name === "edit").map(toItem),
    ...packTools,
    ...scheduleTools,
    openProjectSubmenu,
    copyInfoSubmenu,
  ];
  const dangers = next.filter(a => a.kind === "danger").map(toItem);

  showContextMenu(event, [
    ...(primaryItem ? [primaryItem] : []),
    ...(secondary.length ? ["-", ...secondary] : []),
    "-",
    ...tools,
    ...(dangers.length ? ["-", ...dangers] : []),
  ]);
}
function columnOf(task) {
  return task.archived ? "archived" : task.status;
}

function orderedApproved(tasks) {
  const keys = new Set(tasks.map(taskKey));
  return (tk.tasks || tasks).filter(task => keys.has(taskKey(task)) && task.status === "approved" && !task.archived);
}


const taskHint = "单击查看详情，Ctrl/⌘ 点选、Shift 连选，拖动可框选。按住 Alt 拖动可选中文字。";
function prunePicked(keys) {
  for (const key of tk.picked) if (!keys.has(key)) tk.picked.delete(key);
  if (!keys.has(tk.anchor)) tk.anchor = null;
}
function paintPicked() {
  paintProjectSelection();
  const hint = document.querySelector(".tasks-toolbar .wb-hint");
  if (hint) hint.textContent = tk.picked.size ? "已选 " + tk.picked.size + " 个任务 · 拖动任一张可一起移动 · Esc 取消" : taskHint;
}
function clearPicked() {
  tk.picked.clear();
  tk.anchor = null;
  paintPicked();
}
function pickBoardItem(node, event, scope, selector, togglePlain) {
  const key = node.dataset.key;
  if (tk.anchor && isBoardProjectKey(tk.anchor) !== isBoardProjectKey(key)) tk.anchor = null;
  for (const picked of tk.picked) {
    if (isBoardProjectKey(picked) !== isBoardProjectKey(key)) tk.picked.delete(picked);
  }
  const toggle = event.ctrlKey || event.metaKey || togglePlain;
  if (event.shiftKey) {
    const keys = [...scope.querySelectorAll(selector)].map(item => item.dataset.key);
    const start = keys.indexOf(tk.anchor), end = keys.indexOf(key);
    if (start >= 0 && end >= 0) {
      if (!event.ctrlKey && !event.metaKey) tk.picked.clear();
      keys.slice(Math.min(start, end), Math.max(start, end) + 1).forEach(k => tk.picked.add(k));
    } else {
      tk.picked.add(key);
      tk.anchor = key;
    }
  } else {
    if (!toggle) tk.picked.clear();
    if (toggle && tk.picked.has(key)) tk.picked.delete(key);
    else tk.picked.add(key);
    tk.anchor = key;
  }
  paintPicked();
}
function pickCard(card, event) {
  pickBoardItem(card, event, card.parentNode, ".task-card", false);
}
function isBoardProjectKey(key) {
  return key.startsWith("project:");
}
function boardMarquee(down, selector, projects = false, homeScope = null) {
  const target = down.target;
  if (down.altKey && !down.button && !projects) {
    const row = target.closest(selector);
    if (row) {
      row.classList.add("board-select-text");
      addEventListener("pointerdown", () => row.classList.remove("board-select-text"), {capture: true, once: true});
    }
    return;
  }
  // Task handles temporarily disable native dragging on pointerdown. Their
  // gesture ownership must remain stable when this event bubbles to the board.
  const control = target.closest("button,input,select,a,textarea,.task-number,[draggable=true],.task-row[data-task-bucket] .task-row-title,.task-row[data-task-bucket] .task-row-status");
  if (down.button || busy || tk.dragging || wb.dragging || target.closest(".board-editor-row, .task-drawer") ||
      (control && !control.matches(".todo-title"))) return;
  const board = homeScope ?? (down.currentTarget instanceof Element ? down.currentTarget : $("board-view"));
  const initial = new Set(tk.picked);
  const initialAnchor = tk.anchor;
  const homeKeys = homeScope && new Set([...homeScope.querySelectorAll(selector)].map(row => row.dataset.key));
  const base = down.ctrlKey || down.metaKey
    ? [...initial].filter(key => homeKeys ? homeKeys.has(key) : isBoardProjectKey(key) === projects)
    : [];
  const origin = {x: down.pageX, y: down.pageY};
  const box = el("div", {class: "task-marquee"});
  let pointer = {x: down.clientX, y: down.clientY};
  let lastHit = null;
  let frame = 0;
  tk.dragging = true;

  const paint = () => {
    const x = pointer.x + scrollX, y = pointer.y + scrollY;
    const left = Math.min(x, origin.x), top = Math.min(y, origin.y);
    const right = Math.max(x, origin.x), bottom = Math.max(y, origin.y);
    Object.assign(box.style, {left: left - scrollX + "px", top: top - scrollY + "px",
      width: right - left + "px", height: bottom - top + "px"});
    const hits = [...board.querySelectorAll(selector)].filter(row => {
      const r = row.getBoundingClientRect();
      return r.width && r.height && r.right + scrollX >= left && r.left + scrollX <= right &&
        r.bottom + scrollY >= top && r.top + scrollY <= bottom;
    }).map(row => row.dataset.key);
    tk.picked = new Set([...base, ...hits]);
    lastHit = y < origin.y ? hits[0] : hits.at(-1);
    paintPicked();
  };
  const autoScroll = () => {
    const step = pointer.y < 40 ? -14 : pointer.y > innerHeight - 40 ? 14 : 0;
    if (step) {
      const before = scrollY;
      scrollBy(0, step);
      if (before !== scrollY) paint();
    }
    frame = requestAnimationFrame(autoScroll);
  };
  const move = event => {
    if (event.pointerId !== down.pointerId) return;
    pointer = {x: event.clientX, y: event.clientY};
    if (!box.isConnected) {
      if (Math.hypot(pointer.x - down.clientX, pointer.y - down.clientY) < 5) return;
      getSelection()?.removeAllRanges();
      if (homeScope) clearTodoSelection();
      board.classList.add("marquee-active");
      board.setPointerCapture(event.pointerId);
      document.body.append(box);
      frame = requestAnimationFrame(autoScroll);
    }
    event.preventDefault();
    paint();
  };
  const swallowClick = event => {
    if (!event.detail) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const end = event => {
    if (event.pointerId !== down.pointerId) return;
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", end);
    removeEventListener("pointercancel", end);
    cancelAnimationFrame(frame);
    if (event.type === "pointercancel") {
      tk.picked = initial;
      tk.anchor = initialAnchor;
    } else if (box.isConnected) {
      tk.anchor = lastHit || (base.includes(initialAnchor) ? initialAnchor : null);
      document.addEventListener("click", swallowClick, true);
      setTimeout(() => document.removeEventListener("click", swallowClick, true), 0);
    } else if (!homeScope && !target.closest(selector + ", .board-rows, .project-head")) {
      // A click on the page itself clears the selection, without affecting row clicks.
      tk.picked.clear();
      tk.anchor = null;
    }
    box.remove();
    board.classList.remove("marquee-active");
    tk.dragging = null;
    paintPicked();
  };
  addEventListener("pointermove", move, {passive: false});
  addEventListener("pointerup", end);
  addEventListener("pointercancel", end);
}
function selectionSkipSummary(count, reasons = [], unit = "项") {
  return count ? "，跳过 " + count + " " + unit + (reasons.length ? "（" + reasons.join("、") + "）" : "") : "";
}
function taskBlockInfo(task) {
  if (task.status !== "blocked") return null;
  const text = task.sections?.["阻塞"]?.trim();
  if (text) {
    const reason = text.match(/^- 原因[：:]\s*(.+)$/m)?.[1] || "";
    return {heading: "阻塞", text, reason: reason.match(/^.*?[。！？](?=.|$)/)?.[0] || reason};
  }
  const entries = task.sections?.["执行记录"]?.trim().split(/\n(?=- )/) || [];
  const fallback = entries.at(-1)?.includes("已解除阻塞") ? "" : entries.at(-1) || "";
  return {heading: "阻塞原因（来自执行记录）", text: fallback,
    reason: fallback.replace(/^- /, "").split("\n")[0].match(/^.*?[。！？]/)?.[0] ||
      fallback.replace(/^- /, "").split("\n")[0], legacy: true};
}

const taskPromptOptions = {
  executor: {status: "approved", title: "执行提示词", label: "复制执行提示词", target: "要执行任务的 AI（如 Codex、Claude Code）"},
  planner: {status: "todo", title: "规划提示词", label: "复制规划提示词", target: "要做规划的 AI（如 Claude、ChatGPT）"},
};
function canPlanTask(task) {
  return !task.archived && ["todo", "planning", "draft", "blocked"].includes(task.status);
}
function currentTaskSelection() {
  const rows = $("board-view").querySelectorAll(".board-selectable");
  return [...rows].filter(row => tk.picked.has(row.dataset.key))
    .map(row => row.boardItem.kind === "task" ? row.boardItem.item : null)
    .filter(Boolean);
}
const CLI_SILENT_THRESHOLD_MS = 5 * 60 * 1000;
const cliAgentNames = {codex: "Codex", antigravity: "Antigravity", claude: "Claude"};
const cliBadgePreferenceKey = "wb-board-cli-badge";
const cliBadgeModes = {agent: "仅 Agent", both: "Agent 和模型", model: "仅模型"};

function cliBadgeMode() {
  const value = readStored(cliBadgePreferenceKey, "agent");
  return typeof value === "string" && Object.hasOwn(cliBadgeModes, value) ? value : "agent";
}

function cliBadgeIdentity(agentName, model, mode = cliBadgeMode(), fallback = "CLI 默认", effort = "") {
  const strength = String(effort || "").trim();
  const modelName = (String(model || "").trim() || fallback) + (strength ? ` (${strength})` : "");
  if (!agentName) return mode === "agent" ? "" : modelName;
  if (mode === "both") return `${agentName} · ${modelName}`;
  if (mode === "model") return modelName;
  return agentName;
}

// Active (running) workbench-managed CLI run that currently owns this task, if any.
function activeCLIRunForTask(task) {
  if (typeof agentStatsData === "undefined" || !agentStatsData || !task) return null;
  const taskId = String(task.id || "");
  if (!taskId) return null;
  const normalizePath = value => String(value || "").replace(/[\\/]+$/, "").replaceAll("/", "\\").toLowerCase();
  const projectPath = (typeof tk !== "undefined" && tk.projects?.find(item => item.id === task.project_id)?.path)
    || (typeof wb !== "undefined" && wb.projects?.find(item => item.id === task.project_id)?.path) || "";
  const pathKey = normalizePath(projectPath);
  for (const agent of agentStatsData.agents || []) {
    for (const run of agent.active_runs || []) {
      if (run.result !== "running") continue;
      if (run.stage && task.status && !(
        run.stage === "planning" ? task.status === "planning" : ["queued", "in-progress"].includes(task.status)
      )) continue;
      if (!(run.tasks || []).map(String).includes(taskId)) continue;
      if (run.dispatches && task.dispatched) {
        const dispatched = JSON.parse(run.dispatches)[taskId];
        if (dispatched && dispatched !== task.dispatched) continue;
      }
      const runPath = normalizePath(run.cwd);
      if ((task.project_id && run.project === task.project_id) || (pathKey && runPath && runPath === pathKey)) {
        return {agent, run};
      }
    }
  }
  return null;
}

function formatCLIOutputAge(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds + " 秒";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + " 分钟";
  return Math.floor(minutes / 60) + " 小时" + (minutes % 60 ? " " + minutes % 60 + " 分钟" : "");
}

function activeCLIRunBadge(task) {
  const found = activeCLIRunForTask(task);
  if (!found) return null;
  const {agent, run} = found;
  const agentName = agent?.name || (typeof agentStatsData !== "undefined" &&
    agentStatsData.agents?.find(item => item.id === run.agent)?.name) || cliAgentNames[run.agent] || run.agent || "CLI";
  const identity = cliBadgeIdentity(agentName, run.model, cliBadgeMode(), "CLI 默认", run.effort);
  const fullIdentity = cliBadgeIdentity(agentName, run.model, "both", "CLI 默认", run.effort);
  const lastAt = Date.parse(run.last_output_at || run.started || "");
  const ageMs = Number.isFinite(lastAt) ? Math.max(0, Date.now() - lastAt) : 0;
  const quiet = ageMs >= CLI_SILENT_THRESHOLD_MS;
  const minutes = Math.max(1, Math.floor(ageMs / 60000));
  const title = quiet
    ? `${fullIdentity} 进程仍在运行但已 ${minutes} 分钟无新输出，点击查看日志或手动中止`
    : `${fullIdentity} 进程运行中 · 最近输出于 ${formatCLIOutputAge(ageMs)}前 · 点击查看实时日志`;
  const label = quiet
    ? (cliBadgeMode() === "agent" ? "" : identity + " ") + "CLI 静默 " + (minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h" + (minutes % 60 ? " " + minutes % 60 + "m" : ""))
    : identity + " 运行中";
  return el("button", {
    type: "button",
    class: "task-dispatch-mark is-cli" + (quiet ? " is-quiet" : ""),
    title,
    "aria-label": title,
    "data-run": run.id,
    "data-agent": run.agent,
    "data-output-age": String(Math.floor(ageMs / 1000)),
    onclick: event => {
      event.preventDefault();
      event.stopPropagation();
      if (typeof openCLIRuns === "function") openCLIRuns(run.agent, run.id);
    },
  }, label);
}

function taskDispatchMarker(task) {
  const cliBadge = activeCLIRunBadge(task);
  if (cliBadge) return cliBadge;
  const schedule = typeof taskActiveSchedule === "function" ? taskActiveSchedule(task) : null;
  if (schedule) {
    const missed = schedule.status === "missed";
    const starting = schedule.status === "starting";
    const stageText = scheduleStageText(schedule);
    const agentName = schedule.agent_name || schedule.agent || "";
    const identity = cliBadgeIdentity(agentName, schedule.model, cliBadgeMode(), "CLI 默认", schedule.effort);
    const phase = missed ? "已错过" : starting ? "触发中" : stageText;
    const label = [identity, phase, scheduleShortText(schedule.due)].filter(Boolean).join(" ");
    const title = [
      stageText + " · " + cliBadgeIdentity(agentName, schedule.model, "both", "CLI 默认", schedule.effort),
      "预约触发：" + scheduleFullText(schedule.due),
      missed ? "已错过触发时间，请手动补跑或改期" : starting ? "正在启动，暂不可修改" : "到点自动派发，服务需保持运行",
      "点击管理定时任务",
    ].join("\n");
    return el("button", {type: "button",
      class: "task-dispatch-mark is-scheduled" + (schedule.stage === "execution" ? " is-execution" : "") +
        (missed ? " is-missed" : "") + (starting ? " is-starting" : ""),
      title, "aria-label": title,
      onclick: event => {
        event.preventDefault();
        event.stopPropagation();
        if (typeof showDispatchSchedules === "function") action(null, () => showDispatchSchedules(schedule.id));
      }}, label);
  }
  if (task.scheduled_at) {
    return el("button", {type: "button", class: "task-dispatch-mark is-scheduled",
      title: new Date(task.scheduled_at).toLocaleString(),
      onclick: event => {
        event.preventDefault();
        event.stopPropagation();
        if (typeof showDispatchSchedules === "function") action(null, showDispatchSchedules);
      }}, "定时 " + scheduleShortText(task.scheduled_at));
  }

  if (task.status === "in-progress" && task.updated && Date.now() - Date.parse(task.updated) > 7200000) {
    return el("span", {class: "task-dispatch-mark overdue", title: "超过 2 小时未更新，可中止并重新派发。请先确认执行者已经停止"},
      "可能已中断");
  }
  // Only active CLI runs (above) show identity, model, stage and time. Historical dispatch data stays in the task file.
  if ((task.status === "planning" || task.status === "queued") && task.dispatched) {
    const time = Date.parse(task.dispatched);
    if (Number.isFinite(time) && Date.now() - time > 7200000) {
      return el("span", {class: "task-dispatch-mark overdue",
        title: task.status === "planning" ? "规划已超过 2 小时，可撤回规划" : "派发 2 小时未开始，可撤回派发"},
        task.status === "planning" ? "规划超时" : "派发超时");
    }
  }
  return null;
}
function batchWaitingTasks(tasks) {
  const resolved = new Set(resolveBatchExecutionEntries(tasks.map(item => ({kind: "task", item}))).map(({item}) => taskKey(item)));
  return tasks.filter(task => task.waiting_on?.length && !resolved.has(taskKey(task)));
}
function promptDependencyWarnings(tasks, after, cancel) {
  const waiting = batchWaitingTasks(tasks);
  return waiting.length ? el("div", {class: "task-prompt-dependencies"},
    notice("以下 " + waiting.length + " 个任务依赖未满足，执行者会跳过", "alert"),
    el("ul", {class: "folder-summary"}, waiting.map(task => el("li", {},
      task.id + " " + task.title + " · 等 " + task.waiting_on.join("、"),
      canRemoveDependencies(task) ? dependencyRemoveButton(task, after, cancel) : null)))) : null;
}
async function promptResult(title, prompt, target, summary = "", dispatched, taskResults, copyLatest) {
  const area = el("textarea", {class: "prompt-text", readonly: true, "aria-label": "提示词"});
  area.value = prompt;
  const waiting = title === taskPromptOptions.executor.title ? batchWaitingTasks(taskResults) : [];
  const count = taskResults.length ? "（" + taskResults.length + " 个任务）" : "";
  const show = () => dialog(title, notice("将提示词粘贴到" + target + "的对话中开始。" + summary),
    waiting.length ? promptDependencyWarnings(taskResults, () => showTaskPrompt("executor", taskResults, [], summary), show) : null,
    area, el("div", {class: "form-actions"}, button("再次复制", event => action(event.currentTarget, copyLatest)), button("完成", () => $("dialog").close(), "primary")));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      show();
      area.focus();
      area.select();
      toast("请按 Ctrl+C 复制提示词" + summary, "warning");
      return;
    }
    if ($("dialog").open) $("dialog").close();
    const message = (dispatched ? "已派发 " + dispatched + " 个任务，" + title + "已复制" :
      title + "已复制" + count + "，粘贴到 AI 即可") + summary;
    const warning = waiting.length ? "。其中 " + waiting.length + " 个任务依赖未满足，执行者会跳过" : "";
    toast(message + warning, waiting.length ? "warning" : "success", button(waiting.length ? "查看" : "查看提示词", show, "toast-action"), 4000);
    return true;
  };
  return copy();
}
async function showTaskPrompt(mode, tasks, projects = [], summary = "") {
  const config = taskPromptOptions[mode];
  const body = mode === "planner" ? {project_ids: projects} : {};
  if (tasks.length || projects.length) body.tasks = tasks.map(taskRef);
  const result = await api("/prompts/" + mode, "POST", body);
  const copied = await promptResult(config.title, result.prompt, config.target, summary, result.dispatched_count || 0, result.tasks || [],
    () => showTaskPrompt(mode, result.tasks || tasks, projects, summary));
  if (copied && tasks.length === 1 && !tasks[0].waiting_on?.length) collapseDispatchedTask(tasks[0]);
  if (result.tasks?.length) upsertLocalTasks(result.tasks);
  else scheduleTaskRefresh();
}
function copySingleTaskPrompt(task, mode, control = null) {
  return action(control, () => showTaskPrompt(mode, [task]));
}
function promptChecklist(tasks, chosen, update) {
  return el("ul", {class: "folder-summary"}, tasks.map(task => {
    const key = taskKey(task);
    const [label, box] = checks(task.project_name + " · " + task.id + " · " + task.title,
      chosen.has(key), {"aria-label": task.title});
    box.addEventListener("change", () => {
      if (box.checked) chosen.add(key);
      else chosen.delete(key);
      update();
    });
    return el("li", {}, label);
  }));
}
function projectChecklist(projects, chosen, update) {
  return el("div", {class: "check-grid"}, projects.map(project => {
    const [label, box] = checks(project.name, chosen.has(project.id), {value: project.id});
    box.addEventListener("change", () => {
      if (box.checked) chosen.add(project.id);
      else chosen.delete(project.id);
      update();
    });
    return label;
  }));
}
async function openTaskPrompt(mode, starting = null) {
  if (!tk.tasks) await loadTasks();
  const config = taskPromptOptions[mode];
  const selected = starting ?? currentTaskSelection();
  const execution = mode === "executor" ? boardExecutionChoice(selected.map(item => ({kind: "task", item}))) : null;
  if (execution?.approving) return executeBoardItems(selected.map(item => ({kind: "task", item})), null);
  const eligible = task => mode === "planner" && selected.length ? canPlanTask(task) : columnOf(task) === config.status;
  const list = mode === "executor" ? [...orderedApproved(tk.tasks), ...(execution?.tasks || []).filter(task => task.status === "queued")] : tk.tasks.filter(eligible);
  const initial = selected.length ? execution?.tasks || selected.filter(eligible) : list;
  const skipped = selectionSkipSummary(selected.length ? selected.length - initial.length : 0);
  const chosen = new Set(initial.map(taskKey));
  const projects = new Set();
  const planning = mode === "planner";
  const go = button("复制提示词", event => action(event.currentTarget, () => showTaskPrompt(mode,
    list.filter(task => chosen.has(taskKey(task))), [...projects], skipped), dialogError), "primary", {"data-save": ""});
  const warnings = el("div");
  const show = () => dialog(config.title,
    warnings,
    list.length ? promptChecklist(list, chosen, update) : notice("没有" + taskLabels[config.status] + "的任务", "alert"),
    planning ? el("details", {class: "wb-list"}, el("summary", {}, "另外和 AI 讨论这些项目的新任务（可选）"),
      tk.projects.length ? projectChecklist(tk.projects, projects, update) : notice("没有活动项目")) : null,
    el("div", {class: "form-actions"}, button("取消", () => $("dialog").close()), go));
  const update = () => {
    go.disabled = !chosen.size && !(planning && !list.length && projects.size);
    if (planning) return;
    const selected = (tk.tasks || []).filter(task => chosen.has(taskKey(task)));
    const content = promptDependencyWarnings(selected, () => { update(); show(); }, show);
    warnings.replaceChildren(...(content ? [content] : []));
  };
  update();
  show();
}
function openExecutorPrompt() {
  return openTaskPrompt("executor");
}
function openPlannerPrompt() {
  return openTaskPrompt("planner");
}
async function revealCreatedTasks(tasks, {edit = false} = {}) {
  if (view !== "board") return false;
  const board = $("board-view");
  let firstVisible = null;
  for (const task of tasks) {
    const key = boardItemKey("task", task);
    const selector = `.task-row[data-key="${CSS.escape(key)}"], .task-card[data-key="${CSS.escape(key)}"]`;
    let row = board.querySelector(selector);
    if (!row?.getClientRects().length) continue;
    if (edit) {
      if (!await openTaskInline(task, "edit")) return false;
      row = board.querySelector(selector);
      const title = row.querySelector(".inline-title-input");
      title?.setSelectionRange(title.value.length, title.value.length);
    }
    firstVisible ??= row;
    row.classList.add("task-created-highlight");
    setTimeout(() => row.classList.remove("task-created-highlight"), 1600);
  }
  firstVisible?.scrollIntoView({block: "nearest", inline: "nearest"});
  return Boolean(firstVisible);
}
async function openNewTask(projectId = "", todo = null, editing = null) {
  if (!tk.projects.length) await loadTasks();
  const choices = tk.projects.some(entry => entry.id === projectId) || !editing ? tk.projects :
    [...tk.projects, {id: editing.project_id, name: editing.project_name}];
  const project = select(choices.map(entry => [entry.id, entry.name]), projectId || tk.project || tk.projects[0]?.id,
    {"aria-label": "项目", disabled: Boolean(editing)});
  const title = input("text", editing?.title || todo?.title || "", {placeholder: "一句话说明要做什么"});
  const goal = el("textarea", {placeholder: "做完后要达到什么效果"});
  const criteria = el("textarea", {placeholder: "怎样算完成，例如测试通过、页面可用"});
  const notes = el("textarea", {placeholder: "背景、限制、参考资料（可选）"});
  const depends = input("text", editing?.depends || "", {placeholder: "依赖的任务编号（可选）"});
  const uploads = new Set();
  if (todo?.notes) notes.value = todo.notes;
  if (editing) {
    goal.value = editing.sections["目标"] || "";
    criteria.value = editing.sections["完成标准"] || "";
    notes.value = editing.sections["说明"] || "";
    for (const control of [goal, criteria, notes]) {
      attachImageInput(control, {kind: "task", projectId: editing.project_id, id: editing.id, uploads,
        currentControl: () => control.isConnected ? control : null});
    }
  }
  const sectionValue = (control, name) => {
    const original = editing.sections[name] || "";
    return control.value === withoutLegacyImageMarkers(original) ? original : control.value;
  };
  const save = button(editing ? "保存修改" : "保存任务", event => action(event.currentTarget, async () => {
    if (editing) {
      if (uploads.size) return toast("请等图片上传完成后再保存", "warning");
      const saved = await api("/tasks/edit", "POST", {project_id: editing.project_id, task_id: editing.id, title: title.value,
        goal: sectionValue(goal, "目标"), criteria: sectionValue(criteria, "完成标准"),
        notes: sectionValue(notes, "说明"), depends: depends.value});
      $("dialog").close();
      upsertLocalTasks(saved);
      toast("已更新 " + editing.id, "success");
      return;
    }
    const description = notes.value.trim();
    const source = description && !todo && !/^### (用户原话|规划回应)[ \t]*$/m.test(description)
      ? "### 用户原话\n\n" + description : description;
    const task = await api("/projects/" + project.value + "/tasks", "POST", {title: title.value, goal: goal.value,
      criteria: criteria.value, notes: source, depends: depends.value, from_todo: todo?.id ?? null,
      status: goal.value.trim() || criteria.value.trim() ? "draft" : "todo"});
    $("dialog").close();
    if (todo && view === "board") selectConvertedBoardItems("task", [task]);
    upsertLocalTasks(task, {removeTodoId: todo?.id ?? null});
    toast("已写入 " + task.id + (await revealCreatedTasks([task], {edit: !todo}) ? "" : "，当前筛选下不显示"));
  }, dialogError), "primary", {"data-save": "", title: saveHint()});
  dialog(editing ? "编辑 " + editing.id : todo ? "转为 Agent 任务" : "新建任务",
    field("项目", project), field("标题", title), field("描述", notes),
    taskPlanningFields([field("目标", goal), field("完成标准", criteria), field("依赖", depends)],
      Boolean(goal.value || criteria.value || depends.value)),
    editing ? null : notice("保存后在详情中粘贴图片。"),
    notice("任务会写入项目目录下的 .workbench/tasks/，供 AI App 中的 Agent 读取。"),
    el("div", {class: "form-actions editor-actions"}, button("取消", () => $("dialog").close()), save));
}

function bindTasks() {
  document.querySelectorAll("[data-view]").forEach(node => node.addEventListener("click", () => {
    if (view !== "board") clearPicked();
  }));
  document.addEventListener("keydown", event => {
    if ((view === "board" || view === "home") && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey &&
        event.key.toLowerCase() === "c" && !getSelection()?.toString() &&
        !event.target.closest("input:not([type=checkbox]),textarea,select,[contenteditable],dialog")) {
      const selected = selectedBoardTitles();
      if (selected.length) {
        event.preventDefault();
        copyBoardTitles(selected, true);
      }
    }
    if (view === "board" && tk.picked.size && event.key === "Escape" &&
        !event.target.closest("input:not([type=checkbox]),textarea,select,[contenteditable=true],dialog")) clearPicked();
  });
  $("tasks-new").addEventListener("click", () => openNewTask().catch(error => toast(error.message, "error")));
}
