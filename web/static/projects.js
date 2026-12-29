"use strict";

// Project registry view, modelled on a macOS list: click / ⌘-click / ⇧-click,
// drag a marquee to select, sortable columns, and a floating action bar for the selection.
const projectOrder = status => Object.keys(projectStates).indexOf(status);
const projectColumns = [
  {key: "status", label: "状态"},
  {key: "name", label: "项目"},
  {key: "source", label: "来源"},
  {key: "activity", label: "最后活动"},
  {key: "status", label: "状态"},
  {key: "todos", label: "未完成待办"},
  {key: "start", label: "开始"},
  {key: "end", label: "结束"},
];
const projectList = {sort: "activity", dir: -1, anchor: null, marquee: null,
  mode: readStored("wb-projects-view", "list"),
  group: readStored("wb-projects-group", "none"),
  collapsed: new Set(readStored("wb-projects-collapsed-states", []))};

function projectSortValue(project, key) {
  switch (key) {
    case "name": return project.name;
    case "source": {
      const index = wb.sources.findIndex(source => source.label === project.source);
      return index < 0 ? Infinity : index;
    }
    case "activity": return project.last_activity || "";
    case "status": return project.missing ? Object.keys(projectStates).length : projectOrder(project.status);
    case "start":
    case "end": return project[key] || "";
    default: return project.open_todos || 0;
  }
}

function visibleProjects() {
  const query = wb.query.trim().toLowerCase();
  const rows = (wb.projects || []).filter(project => filterIncludes(wb.sourceFilter, project.source) &&
    filterIncludes(wb.statusFilter, projectStateKey(project)) &&
    (!query || (project.name + " " + project.note).toLowerCase().includes(query)));
  const {sort, dir} = projectList;
  return rows.sort((a, b) => {
    const x = projectSortValue(a, sort);
    const y = projectSortValue(b, sort);
    if (sort === "source" && x !== y && (x === Infinity || y === Infinity)) return x - y;
    const order = typeof x === "string" ? x.localeCompare(y, "zh-CN", {numeric: true}) : x - y;
    return order * dir || a.name.localeCompare(b.name, "zh-CN", {numeric: true});
  });
}

function relativeDay(iso) {
  if (!iso) return "—";
  const day = iso.slice(0, 10);
  const days = Math.round((Date.parse(state.today) - Date.parse(day)) / 86400000);
  if (days <= 0) return "今天 " + iso.slice(11, 16);
  if (days === 1) return "昨天 " + iso.slice(11, 16);
  if (days < 7) return days + " 天前";
  return day.slice(0, 4) === state.today.slice(0, 4) ? Number(day.slice(5, 7)) + "月" + Number(day.slice(8)) + "日" :
    day.replaceAll("-", "/");
}

function statusPill(status) {
  return el("span", {class: "pill state-" + status, title: projectStates[status]}, el("i", {"aria-hidden": "true"}), projectStates[status]);
}

async function setProjectStatus(ids, status, control) {
  let saved = false;
  await action(control, async () => {
    const previous = ids.map(id => [id, (wb.projects || []).find(project => project.id === id)?.status])
      .filter(([, prev]) => prev && prev !== status);
    const result = await api("/projects", "POST", {ids, status});
    saved = true;
    const activity = new Map((wb.projects || []).map(project => [project.id, project.last_activity]));
    wb.projects = result.projects.map(project => ({...project, last_activity: activity.get(project.id) || ""}));
    wb.board = wb.active = null;
    renderProjects();
    const label = ids.length + " 个项目设为" + projectStates[status];
    if (previous.length && typeof toastWithUndo === "function") {
      toastWithUndo(ids.length + " 个项目已设为" + projectStates[status], label, () => restoreProjectStatuses(previous));
    } else {
      toast(ids.length + " 个项目已设为" + projectStates[status]);
    }
  });
  return saved;
}

let openStatePicker = null;
function closeStatePicker(returnFocus = false) {
  if (!openStatePicker) return;
  const {trigger, menu} = openStatePicker;
  openStatePicker = null;
  trigger.setAttribute("aria-expanded", "false");
  trigger.removeAttribute("aria-controls");
  menu.remove();
  if (returnFocus) trigger.focus({preventScroll: true});
}
function positionStatePicker() {
  if (!openStatePicker) return;
  const {trigger, menu} = openStatePicker;
  if (!trigger.isConnected) return closeStatePicker();
  const anchor = trigger.getBoundingClientRect();
  const margin = 8;
  const below = innerHeight - anchor.bottom - margin;
  const above = anchor.top - margin;
  const flip = below < menu.scrollHeight && above > below;
  menu.style.maxHeight = Math.max(40, Math.min(320, flip ? above : below)) + "px";
  menu.style.left = Math.max(margin, Math.min(anchor.left, innerWidth - menu.offsetWidth - margin)) + "px";
  menu.style.top = Math.max(margin, Math.min(flip ? anchor.top - menu.offsetHeight : anchor.bottom + 3,
    innerHeight - menu.offsetHeight - margin)) + "px";
}
document.addEventListener("pointerdown", event => {
  if (openStatePicker && !openStatePicker.menu.contains(event.target) && !openStatePicker.trigger.contains(event.target)) {
    closeStatePicker();
  }
}, true);
document.addEventListener("focusin", event => {
  if (openStatePicker && !openStatePicker.menu.contains(event.target) && event.target !== openStatePicker.trigger) {
    closeStatePicker();
  }
});
addEventListener("resize", positionStatePicker);
addEventListener("scroll", event => {
  if (openStatePicker && !openStatePicker.menu.contains(event.target)) positionStatePicker();
}, true);

function statePicker(current, onPick, attrs) {
  const {class: className, ...attributes} = attrs;
  const trigger = el("button", {...attributes, type: "button", class: className + " state-picker",
    "aria-haspopup": "listbox", "aria-expanded": "false"});
  const showState = key => {
    trigger.classList.remove("state-" + current);
    current = key;
    trigger.classList.add("state-" + current);
    trigger.replaceChildren(el("i", {class: "dot", "aria-hidden": "true"}),
      el("span", {class: "state-picker-label"}, projectStates[current]),
      el("span", {class: "state-picker-arrow", "aria-hidden": "true"}, "▾"));
  };
  const showOptions = () => {
    if (openStatePicker?.trigger === trigger) return closeStatePicker(true);
    closeStatePicker();
    const menu = el("div", {id: "project-state-options", class: "state-picker-menu", role: "listbox",
      "aria-label": attributes["aria-label"]});
    const options = Object.entries(projectStates).map(([key, label]) => button([
      el("i", {class: "dot", "aria-hidden": "true"}), el("span", {}, label),
      key === current ? el("span", {class: "state-picker-check", "aria-hidden": "true"}, "✓") : null,
    ], async () => {
      closeStatePicker(true);
      if (key === current) return;
      const previous = current;
      showState(key);
      if (!await onPick(key, trigger)) showState(previous);
    }, "state-picker-option state-" + key, {role: "option", tabindex: "-1", "aria-selected": String(key === current)}));
    menu.append(...options);
    menu.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeStatePicker(true);
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const from = options.indexOf(document.activeElement);
        const to = Math.max(0, Math.min(options.length - 1, from + (event.key === "ArrowUp" ? -1 : 1)));
        options[to]?.focus();
      }
    });
    openStatePicker = {trigger, menu};
    trigger.setAttribute("aria-controls", menu.id);
    trigger.setAttribute("aria-expanded", "true");
    document.body.append(menu);
    positionStatePicker();
    (options.find(option => option.getAttribute("aria-selected") === "true") || options[0])?.focus();
  };
  trigger.addEventListener("click", showOptions);
  trigger.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      showOptions();
    }
  });
  showState(current);
  return trigger;
}

function segmentedFilter(entries, current, label, onPick) {
  return el("div", {class: "mac-segmented", role: "radiogroup", "aria-label": label},
    entries.map(([value, text, dot]) => el("button", {
      type: "button", role: "radio", "aria-checked": String(value === current),
      onclick: () => onPick(value),
    }, dot ? el("i", {class: "dot state-" + dot, "aria-hidden": "true"}) : null, text)));
}

// Project states, edited in place: name, colour, add, and remove (custom states only; their
// projects move to a state picked right in the row).
async function saveStates(states, control, message, moveTo = "dormant") {
  await action(control, async () => {
    const result = await api("/project-states", "PUT", {states, move_to: moveTo});
    applyStates(result.states);
    wb.board = wb.active = null;
    toast(message);
    await loadWorkbench();
    const settings = $("dialog").querySelector(".board-state-settings");
    if ($("dialog").open && settings) await openBoardProjectStates(settings);
  });
}
async function openBoardProjectStates(previous = null) {
  const {projects, states} = await api("/projects?activity=false");
  if (previous && (!previous.isConnected || !$("dialog").open)) return;
  wb.projects = projects;
  applyStates(states);
  if (view === "board") renderBoard();
  dialog("项目状态管理", el("div", {class: "board-state-settings"}, statesPanel()),
    el("div", {class: "form-actions"}, button("完成", () => $("dialog").close(), "primary")));
}

const stateFields = state => ({key: state.key, label: state.label, color: state.color});

function projectSettingsDrag() {
  let draggingIndex = null;
  const clearDropTarget = row => row.classList.remove("drop-before", "drop-after");
  const dropAfter = (row, event) => {
    const {top, height} = row.getBoundingClientRect();
    return event.clientY > top + height / 2;
  };
  return (row, handle, index, label, move) => {
    handle.addEventListener("dragstart", event => {
      if (busy) return event.preventDefault();
      draggingIndex = index;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", label);
      event.dataTransfer.setDragImage(row, 14, 14);
      startDragScroll(handle, ':is(.sources-panel, #projects-sidebar) :is(.drop-before, .drop-after)');
      requestAnimationFrame(() => row.classList.toggle("dragging", draggingIndex === index));
    });
    handle.addEventListener("dragend", () => {
      draggingIndex = null;
      row.classList.remove("dragging");
      row.parentElement?.querySelectorAll(".drop-before, .drop-after").forEach(clearDropTarget);
    });
    row.addEventListener("dragover", event => {
      if (draggingIndex === null || draggingIndex === index) return;
      event.preventDefault();
      const after = dropAfter(row, event);
      row.classList.toggle("drop-before", !after);
      row.classList.toggle("drop-after", after);
    });
    row.addEventListener("dragleave", event => {
      if (!row.contains(event.relatedTarget)) clearDropTarget(row);
    });
    row.addEventListener("drop", event => {
      if (draggingIndex === null || draggingIndex === index) return;
      event.preventDefault();
      clearDropTarget(row);
      move(draggingIndex, index + Number(dropAfter(row, event)) - Number(draggingIndex < index), handle);
    });
  };
}

function statesPanel() {
  const all = wb.projects || [];
  const bindDrag = projectSettingsDrag();
  const move = async (key, dest, control = null, restoreFocus = false) => {
    const next = wb.states.map(stateFields);
    const from = next.findIndex(entry => entry.key === key);
    if (from < 0 || dest < 0 || dest >= next.length || from === dest) return;
    next.splice(dest, 0, ...next.splice(from, 1));
    await saveStates(next, control, "已调整状态顺序");
    if (restoreFocus) $("state-handle-" + key)?.focus();
  };
  const rows = wb.states.map((state, index) => {
    const others = () => wb.states.filter(entry => entry.key !== state.key).map(stateFields);
    const replaced = change => wb.states.map((entry, at) => at === index ? {...stateFields(entry), ...change} : stateFields(entry));
    const color = el("input", {type: "color", value: state.color, "aria-label": state.label + " 的颜色", class: "state-color"});
    color.addEventListener("change", () => saveStates(replaced({color: color.value}), color, "已更新「" + state.label + "」的颜色"));
    const label = input("text", state.label, {"aria-label": state.label + " 的名称", class: "source-label"});
    label.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.isComposing) label.blur();
      if (event.key === "Escape") {
        label.value = state.label;
        label.blur();
      }
    });
    label.addEventListener("change", () => {
      const name = label.value.trim();
      if (!name || name === state.label) {
        label.value = state.label;
        return;
      }
      saveStates(replaced({label: name}), label, "已把「" + state.label + "」改名为「" + name + "」");
    });
    const count = all.filter(project => project.status === state.key).length;
    const tail = el("span", {class: "state-tail"});
    const remove = () => {
      if (!count) {
        saveStates(others(), null, "已删除状态「" + state.label + "」");
        return;
      }
      const target = select(wb.states.filter(entry => entry.key !== state.key).map(entry => [entry.key, entry.label]), "dormant",
        {"aria-label": "改成的状态"});
      tail.replaceChildren(el("span", {class: "mac-muted"}, count + " 个项目改为"), target,
        button("确认删除", event => saveStates(others(), event.currentTarget,
          "已删除「" + state.label + "」，" + count + " 个项目改为" + projectStates[target.value], target.value), "bar-btn danger-text"),
        button("取消", () => tail.replaceChildren(...idle()), "bar-btn plain"));
    };
    const idle = () => [el("span", {class: "mac-muted"}, count + " 个项目"),
      state.builtin ? el("span", {class: "mac-muted state-builtin", title: {
        active: "「今天」和看板默认显示这个状态的项目", dormant: "新发现的项目默认是这个状态", archived: "这个状态的项目不参与 Agent 任务",
      }[state.key]}, "内置") : button("删除", remove, "bar-btn plain")];
    tail.append(...idle());
    const handle = el("button", {type: "button", id: "state-handle-" + state.key, class: "drag-handle state-handle",
      draggable: "true", title: "拖动调整顺序", "aria-label": "调整「" + state.label + "」的顺序",
      "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown"}, "⋮⋮");
    const row = el("div", {class: "source-row state-row"}, handle, color, label, statusPill(state.key), tail);
    handle.addEventListener("keydown", event => {
      if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      move(state.key, index + (event.key === "ArrowUp" ? -1 : 1), handle, true);
    });
    row.addEventListener("contextmenu", event => {
      const last = wb.states.length - 1;
      showContextMenu(event, [["上移", index - 1], ["下移", index + 1], ["移到最前", 0], ["移到最后", last]]
        .map(([label, dest]) => ({label, disabled: dest < 0 || dest > last || dest === index,
          run: () => move(state.key, dest, handle, true)})));
    });
    bindDrag(row, handle, index, state.label, (from, dest, control) => move(wb.states[from].key, dest, control));
    return row;
  });
  const color = el("input", {type: "color", value: "#0a84ff", "aria-label": "新状态的颜色", class: "state-color"});
  const label = input("text", "", {placeholder: "新状态名称，如 等待反馈", "aria-label": "新状态名称", class: "source-label"});
  const add = () => {
    if (!label.value.trim()) return label.focus();
    saveStates([...wb.states.map(stateFields), {label: label.value.trim(), color: color.value}], addButton,
      "已添加状态「" + label.value.trim() + "」");
  };
  const addButton = button("添加", add, "primary");
  label.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) add();
  });
  return el("section", {class: "settings-card states-panel", "aria-label": "项目状态"},
    el("header", {class: "settings-card-head states-panel-head"},
      el("div", {},
        el("h2", {}, "项目状态"),
        el("p", {class: "wb-hint"}, "拖动左侧把手调整顺序，点色块改颜色，修改名称后按回车保存。内置状态可编辑；删除自定义状态时可指定项目的新状态。")),
      button("配色方案…", openTaskStatusColors, "outline", {"aria-label": "配色方案"})),
    el("div", {class: "settings-card-list"}, rows),
    el("div", {class: "settings-card-add state-add-row"}, color, label, addButton));
}

// Source folders, edited in place: rename the alias, remove (stops scanning only) or add a folder.
async function saveSources(sources, control, message) {
  await action(control, async () => {
    const result = await api("/project-sources", "PUT", {sources});
    wb.sources = result.sources;
    wb.board = wb.active = null;
    toast(message);
    await loadWorkbench();
  });
}

function normalizeWinPath(raw) {
  return String(raw || "").trim().replace(/^"+|"+$/g, "").replace(/[\\/]+$/g, "").replace(/\//g, "\\").toLowerCase();
}

function parentWinPath(raw) {
  const norm = normalizeWinPath(raw);
  const idx = norm.lastIndexOf("\\");
  return idx > 0 ? norm.slice(0, idx) : "";
}

function pathBasename(raw) {
  const trimmed = String(raw || "").trim().replace(/^"+|"+$/g, "").replace(/[\\/]+$/g, "");
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function singleProjectsPanel() {
  const save = (paths, control, message) => action(control, async () => {
    const result = await api("/project-extra-paths", "PUT", paths);
    wb.extraPaths = result.extra_paths;
    wb.board = wb.active = null;
    if (message) toast(message, "success");
    await loadWorkbench();
  });
  const paths = wb.extraPaths || [];
  const projectsByPath = new Map((wb.projects || []).map(p => [normalizeWinPath(p.path), p]));
  const path = input("text", "", {placeholder: "输入独立项目目录完整路径，如 D:\\MyProject", "aria-label": "独立项目目录"});
  const hint = el("p", {class: "independent-feedback", role: "alert", hidden: true});
  const showHint = text => {
    hint.textContent = text;
    hint.hidden = !text;
  };
  const submit = el("button", {class: "primary", type: "submit"}, "添加独立项目");
  const form = el("form", {class: "settings-card-add independent-add"}, path, submit);
  path.addEventListener("input", () => showHint(""));
  form.addEventListener("submit", event => {
    event.preventDefault();
    const raw = path.value.trim().replace(/^"+|"+$/g, "");
    if (!raw) {
      showHint("请输入项目目录的完整路径");
      path.focus();
      return;
    }
    const norm = normalizeWinPath(raw);
    if (paths.some(entry => normalizeWinPath(entry) === norm)) {
      showHint("该目录已在独立项目列表中，无需重复添加");
      path.focus();
      return;
    }
    const parent = parentWinPath(raw);
    const coveredBy = (wb.sources || []).find(s => normalizeWinPath(s.path) === parent);
    if (coveredBy) {
      showHint("该目录已位于来源目录「" + coveredBy.label + "」下，工作台会自动扫描，无需重复添加为独立项目");
      path.focus();
      return;
    }
    showHint("");
    save([...paths, raw], submit, "已添加独立项目「" + pathBasename(raw) + "」");
  });
  const rows = paths.map(entry => {
    const matched = projectsByPath.get(normalizeWinPath(entry));
    const displayName = matched?.name || pathBasename(entry) || entry;
    const isMissing = Boolean(matched?.missing);
    const badge = el("span", {class: "independent-badge" + (isMissing ? " missing" : " ok")},
      isMissing ? "目录不存在" : "正常");
    const openBtn = matched && !isMissing ? button("打开目录", event => action(event.currentTarget, async () => {
      await api("/projects/" + encodeURIComponent(matched.id) + "/open", "POST", {app: "explorer"});
      toast("已打开「" + displayName + "」");
    }), "bar-btn plain") : null;
    const removeBtn = button("移除", event => save(paths.filter(value => value !== entry), event.currentTarget,
      "已移出独立项目「" + displayName + "」，磁盘文件未改动"), "bar-btn plain", {
      title: "仅移出工作台，不删除磁盘上的文件",
    });
    return el("div", {class: "source-row independent-row" + (isMissing ? " missing" : "")},
      el("div", {class: "independent-meta"},
        el("strong", {class: "independent-name", title: displayName}, displayName),
        el("code", {class: "source-path", title: entry}, entry)),
      badge,
      el("div", {class: "source-actions"}, openBtn, removeBtn));
  });
  return el("section", {class: "settings-card independent-panel", "aria-label": "独立项目"},
    el("header", {class: "settings-card-head"},
      el("h2", {}, "独立项目"),
      el("p", {class: "wb-hint"}, "来源目录自动扫描其下的一级子文件夹；独立项目用于直接引入单个不在来源目录中的项目文件夹。")),
    rows.length ? el("div", {class: "settings-card-list"}, rows)
      : el("p", {class: "settings-card-empty"}, "还没有独立项目"),
    hint,
    form);
}

function openCreateSubprojectDialog(sourcePath, sourceLabel, control = null) {
  const nameInput = input("text", "", {
    placeholder: "输入新文件夹名称，例如 my-project",
    "aria-label": "子项目名称",
    required: "",
  });
  const stateChoices = (wb.states || [{key: "active", label: "活动"}, {key: "dormant", label: "休眠"}])
    .map(entry => [entry.key, entry.label]);
  const statusSelect = select(stateChoices, stateChoices.some(([k]) => k === "active") ? "active" : stateChoices[0]?.[0]);
  statusSelect.setAttribute("aria-label", "初始状态");
  const submit = event => {
    event?.preventDefault?.();
    const rawName = nameInput.value;
    if (!rawName.trim()) {
      nameInput.focus();
      return;
    }
    action(submitBtn, async () => {
      const created = await api("/sources/projects", "POST", {
        source_path: sourcePath,
        name: rawName,
        status: statusSelect.value,
      });
      if ($("dialog").open) $("dialog").close();
      await loadWorkbench();
      toast("已新建子项目「" + created.name + "」", "success");
      requestAnimationFrame(() => {
        const target = [...document.querySelectorAll(".project-card, .project-row, [data-project-id]")]
          .find(node => node.dataset?.projectId === created.id || node.textContent.includes(created.name));
        if (target) {
          target.scrollIntoView({behavior: "smooth", block: "center"});
          target.classList.add("flash-highlight");
          setTimeout(() => target.classList.remove("flash-highlight"), 1600);
        }
      });
    }, dialogError);
  };
  const submitBtn = el("button", {type: "submit", class: "primary"}, "创建");
  dialog("新建子项目 · " + (sourceLabel || sourcePath),
    el("form", {class: "create-subproject-form", onsubmit: submit},
      el("div", {class: "field"},
        el("span", {}, "目标来源目录"),
        el("code", {class: "source-path"}, sourcePath)),
      field("子项目名称", nameInput),
      field("初始状态", statusSelect),
      el("div", {class: "form-actions"},
        button("取消", () => $("dialog").close(), "outline"),
        submitBtn)));
  nameInput.focus();
}

function sourcesPanel() {
  const bindDrag = projectSettingsDrag();
  const move = (from, dest, control) => {
    if (from === dest || dest < 0 || dest >= wb.sources.length) return;
    const sources = [...wb.sources];
    sources.splice(dest, 0, ...sources.splice(from, 1));
    saveSources(sources, control, "已调整来源顺序");
  };
  const rows = wb.sources.map((source, index) => {
    const label = input("text", source.label, {"aria-label": source.path + " 的别名", class: "source-label"});
    label.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.isComposing) label.blur();
      if (event.key === "Escape") {
        label.value = source.label;
        label.blur();
      }
    });
    label.addEventListener("change", () => {
      const name = label.value.trim();
      if (!name || name === source.label) {
        label.value = source.label;
        return;
      }
      saveSources(wb.sources.map((entry, at) => at === index ? {...entry, label: name} : entry), label,
        "已把别名改为「" + name + "」");
    });
    const remove = button("移除", event => saveSources(wb.sources.filter((_, at) => at !== index), event.currentTarget,
      "已移除来源「" + source.label + "」，目录里的文件没有改动"), "bar-btn plain", {
      title: "只是不再扫描这个目录，不会删除任何文件；重新添加后项目状态、备注和待办都还在",
    });
    const gone = (wb.missingSources || []).includes(source.path);
    const handle = wb.sources.length < 2 ? null : el("button", {type: "button",
      class: "drag-handle state-handle source-handle", draggable: "true", title: "拖动调整顺序",
      "aria-label": "调整「" + source.label + "」的顺序"}, "⋮⋮");
    const defaultColor = (typeof DEFAULT_SOURCE_COLORS !== "undefined" ? DEFAULT_SOURCE_COLORS : ["#4f83f1", "#34a875", "#e08b2e", "#9368d8", "#2d9eb0", "#6c8c6e", "#78859b", "#c59824"])[index % 8];
    const colorInput = input("color", source.color || defaultColor, {
      class: "source-color-input",
      "aria-label": source.label + " 的背景色",
      title: "自定义来源分组背景色",
    });
    colorInput.addEventListener("change", () => {
      saveSources(wb.sources.map((entry, at) => at === index ? {...entry, color: colorInput.value} : entry),
        colorInput, "已更新来源「" + source.label + "」的背景色");
    });
    const resetColor = source.color ? button("默认色", event => {
      event.stopPropagation();
      saveSources(wb.sources.map((entry, at) => {
        if (at !== index) return entry;
        const next = {...entry};
        delete next.color;
        return next;
      }), event.currentTarget, "已恢复来源「" + source.label + "」的默认背景色");
    }, "bar-btn plain") : null;
    const createSub = gone ? null : button("新建子项目…", event => {
      event.stopPropagation();
      openCreateSubprojectDialog(source.path, source.label, event.currentTarget);
    }, "bar-btn plain", {title: "在此来源目录下新建一级子文件夹并立即注册"});
    const row = el("div", {class: "source-row" + (handle ? " source-sortable" : "") + (gone ? " missing" : "")},
      el("div", {class: "source-lead"}, handle, colorInput, resetColor),
      label,
      el("code", {class: "source-path", title: source.path}, source.path),
      el("div", {class: "source-actions"},
        gone ? el("small", {class: "missing-tag"}, MISSING_LABEL) : null,
        gone ? button("重新定位…", event => relocateSource(source, event.currentTarget), "bar-btn plain", {
          title: "来源目录被改名或移走后，改到新位置，里面同名的项目会自动重新关联"}) : null,
        createSub,
        remove));
    if (!gone) {
      row.addEventListener("contextmenu", event => {
        showContextMenu(event, [{label: "新建子项目…", run: () => openCreateSubprojectDialog(source.path, source.label)}]);
      });
    }
    if (handle) bindDrag(row, handle, index, source.label, move);
    return row;
  });
  const path = input("text", "", {placeholder: "要添加的目录完整路径，如 D:\\Projects", "aria-label": "新来源目录路径"});
  const alias = input("text", "", {placeholder: "别名（可选）", "aria-label": "新来源目录别名", class: "source-label"});
  const add = () => {
    if (!path.value.trim()) return path.focus();
    saveSources([...wb.sources, {path: path.value.trim(), label: alias.value.trim()}], addButton,
      "已添加来源目录" + (alias.value.trim() ? "「" + alias.value.trim() + "」" : ""));
  };
  const addButton = button("添加", add, "primary");
  for (const box of [path, alias]) box.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) add();
  });
  return el("div", {class: "projects-settings-page"},
    el("section", {class: "settings-card sources-panel", "aria-label": "来源目录"},
      el("header", {class: "settings-card-head"},
        el("h2", {}, "来源目录"),
        el("p", {class: "wb-hint"}, "工作台扫描这些目录下的一级文件夹作为项目。拖动左侧把手调整来源顺序。改别名直接在框里改，回车保存；移除只是不再扫描，不删除任何文件。",
          " 添加出错时可", button("打开日志文件夹", event => {
            event.currentTarget.disabled = true;
            openLogFolder(event.currentTarget);
          }, "bar-btn plain", {title: "打开数据目录下的 data 文件夹，workbench.log 记录了服务端报错"}))),
      rows.length ? el("div", {class: "settings-card-list"}, rows) : el("p", {class: "settings-card-empty"}, "还没有来源目录"),
      el("div", {class: "settings-card-add source-add-row"}, alias, path, addButton)),
    singleProjectsPanel());
}

function closeProjectsPanel(restoreFocus = false) {
  const panel = $("projects-view").querySelector(".sources-panel");
  if (!panel) return false;
  const trigger = $(panel.classList.contains("states-panel") ? "projects-states" : "projects-sources");
  if (panel.contains(document.activeElement)) document.activeElement.blur();
  wb.statesOpen = wb.sourcesOpen = false;
  trigger.setAttribute("aria-expanded", "false");
  panel.remove();
  if (restoreFocus) trigger.focus({preventScroll: true});
  return true;
}
function toggleProjectsPanel(key) {
  const wasOpen = Boolean(wb[key]);
  closeMultiFilter();
  closeProjectsPanel();
  if (!wasOpen) {
    wb[key] = true;
    renderProjects();
  }
}
document.addEventListener("pointerdown", event => {
  if (typeof view === "undefined" || view !== "projects" || !wb.statesOpen && !wb.sourcesOpen) return;
  if (event.target.closest(".sources-panel, #projects-states, #projects-sources, .context-menu, dialog")) return;
  const panel = $("projects-view").querySelector(".sources-panel");
  if (!panel?.querySelector(".source-row.dragging, .state-tail select")) closeProjectsPanel();
}, true);
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || document.querySelector("dialog[open], .context-menu")) return;
  if (view === "projects" && !openStatePicker) {
    if (closeProjectsPanel(true)) return;
    if (wb.renaming || event.target.closest("input:not([type=checkbox]), textarea, select, [contenteditable=true]")) return;
    if (!wb.chosen.size) return;
    wb.chosen.clear();
    projectList.anchor = null;
    renderProjects();
  }
});
const projectDateLabels = {start: "开始", end: "结束"};

async function saveProjectSchedule(project, values) {
  const schedule = await api("/projects/" + project.id + "/schedule", "PUT", {
    start: project.start || null, end: project.end || null, ...values,
  });
  Object.assign(project, schedule);
  const current = wb.projects?.find(entry => entry.id === project.id);
  if (current) Object.assign(current, schedule);
}

function editProjectDates(projects, keys = ["start", "end"]) {
  const project = projects.length === 1 ? projects[0] : null;
  const controls = keys.map(key => dateControl(project?.[key], projectDateLabels[key] + "日期"));
  const save = button("保存", event => action(event.currentTarget, async () => {
    const values = Object.fromEntries(keys.map((key, i) => [key, controls[i].value || null]));
    const errors = [];
    for (const entry of projects) {
      try {
        await saveProjectSchedule(entry, values);
      } catch (error) {
        errors.push(entry.name + "：" + error.message);
      }
    }
    if (view === "projects") renderProjects();
    if (errors.length) throw new Error(errors.join("；"));
    $("dialog").close();
    toast("已保存项目日期", "success");
  }, dialogError), "primary");
  dialog(project ? project.name + " · 项目详情" : "设置 " + projects.length + " 个项目的日期",
    project ? el("p", {class: "open-path"}, project.path) : null,
    el("div", {class: "project-date-form" + (keys.length === 2 ? " is-pair" : "")}, controls.map((control, i) =>
      el("label", {}, projectDateLabels[keys[i]], control, button("清空", () => { control.value = ""; })))),
    el("div", {class: "dialog-actions"}, save));
  return controls;
}

function projectDateCell(project, key) {
  const label = projectDateLabels[key] + "日期";
  const control = dateControl(project[key], project.name + " " + label);
  control.classList.add("project-date");
  control.disabled = project.missing;
  control.addEventListener("click", () => {
    try { control.showPicker?.(); } catch { /* The native input remains editable. */ }
  });
  control.addEventListener("change", () => action(control, async () => {
    try {
      await saveProjectSchedule(project, {[key]: control.value || null});
      toast("已保存" + label, "success");
      if (projectList.sort === key && view === "projects") renderProjects();
    } finally {
      control.value = project[key] || "";
    }
  }));
  return control;
}

function showProjectMenu(event, project, select) {
  if (!wb.chosen.has(project.id)) select(project.id, {});
  const ids = wb.chosen.size > 1 ? [...wb.chosen] : [project.id];
  const selected = (wb.projects || []).filter(entry => wb.chosen.has(entry.id));
  const missing = selected.filter(entry => entry.missing).map(entry => entry.id);
  const dates = Object.entries(projectDateLabels).map(([key, label]) => ({
    label: (ids.length > 1 ? "批量设置" : "设置") + label + "日期…",
    disabled: selected.some(entry => entry.missing || entry.available === false),
    run: () => editProjectDates(selected, [key]),
  }));
  showContextMenu(event, [
    ...(ids.length > 1 ? dates : [...projectMenuItems(project), ...(project.missing ? [] : dates), "-"]),
    ...(ids.length > 1 && missing.length ? [{label: "自动重新关联 " + missing.length + " 个目录不存在的项目…",
      run: () => openAutoRelink(missing)}, "-"] : []),
    ...Object.entries(projectStates).map(([key, label]) => ({
      label: (ids.length > 1 ? ids.length + " 个项目" : "") + "设为" + label, dot: key,
      run: () => setProjectStatus(ids, key, null),
    })),
  ]);
}

function renderProjectsSidebar(stateNames, shownStates, counts, redraw) {
  const sourceCounts = new Map();
  const all = wb.projects || [];
  for (const project of all) sourceCounts.set(project.source, (sourceCounts.get(project.source) || 0) + 1);

  function filterGroup(key, title, entries, buildOrder) {
    const keys = entries.map(entry => entry.key);
    wb[key] = normalizeMultiFilter(wb[key], keys);
    const bindDrag = projectSettingsDrag();
    const group = el("fieldset", {class: "board-filter-group"}, el("legend", {}, title));
    const move = (from, to, button) => {
      if (from === to || to < 0 || to >= entries.length || !entries[from]?.movable || !entries[to]?.movable) return;
      buildOrder(from, to, button);
    };
    const controls = [["", "全选"], ...entries.map(entry => [entry.key, entry.name])].map(([value, name], index) => {
      const entry = entries[index - 1];
      const box = input("checkbox", value);
      const handle = entry?.movable && entries.filter(item => item.movable).length > 1 ?
        el("button", {type: "button", class: "drag-handle project-filter-handle", draggable: "true",
          "aria-label": "调整「" + name + "」的顺序"}, "⋮⋮") : null;
      const row = el("div", {class: "project-filter-row"}, handle, el("label", {class: "view-sidebar-choice"}, box,
        el("span", {class: "view-sidebar-name"}, name),
        entry ? el("span", {class: "view-sidebar-count"}, entry.count) : null));
      if (handle) bindDrag(row, handle, index - 1, name, move);
      box.addEventListener("change", () => {
        wb[key] = changeFilterSelection(wb[key], keys, value, box.checked);
        sync();
        redraw();
      });
      group.append(row);
      return box;
    });
    function sync() {
      controls.forEach(box => {
        box.checked = filterIncludes(wb[key], box.value);
        box.indeterminate = !box.value && Array.isArray(wb[key]) && wb[key].length > 0;
      });
    }
    sync();
    return group;
  }
  function reordered(entries, from, to) {
    const updated = [...entries];
    updated.splice(to, 0, ...updated.splice(from, 1));
    return updated;
  }
  const sources = wb.sources.map(({label}) => ({key: label, name: label, count: sourceCounts.get(label) || 0, movable: true}));
  const states = shownStates.map(key => ({key, name: stateNames[key], count: counts[key], movable: key !== MISSING_STATE}));
  const changeDefaults = (restore, control) => action(control, async () => {
    await api("/project-order/default?restore=" + Number(restore), "POST");
    if (restore) {
      wb.board = wb.active = null;
      await loadWorkbench();
    }
    toast(restore ? "已恢复默认排序" : "已保存为默认排序");
  });
  $("projects-sidebar-body").replaceChildren(
    filterGroup("sourceFilter", "来源", sources, (from, to, control) => saveSources(
      reordered(wb.sources, from, to), control, "已调整来源顺序")),
    filterGroup("statusFilter", "状态", states, (from, to, control) => saveStates(
      reordered(wb.states, from, to).map(stateFields), control, "已调整状态顺序")),
    el("div", {class: "project-order-actions"},
      button("保存为默认排序", event => changeDefaults(false, event.currentTarget), "outline"),
      button("恢复默认排序", event => changeDefaults(true, event.currentTarget), "outline")));
}

function renderProjects() {
  const gantt = projectList.mode === "gantt";
  const ganttScrollTop = $("project-gantt")?.querySelector(".gantt-scroll").scrollTop || 0;
  const all = wb.projects || [];
  const ids = new Set(all.map(project => project.id));
  for (const id of [...wb.chosen]) if (!ids.has(id)) wb.chosen.delete(id);
  const stateNames = {...projectStates, [MISSING_STATE]: MISSING_LABEL};
  const counts = Object.fromEntries(Object.keys(stateNames).map(key => [key, all.filter(p => projectStateKey(p) === key).length]));
  const shownStates = Object.keys(stateNames).filter(key => key !== MISSING_STATE || counts[key] ||
    Array.isArray(wb.statusFilter) && wb.statusFilter.includes(key));
  $("view-summary").textContent = wb.projects ?
    "共 " + all.length + " 个项目 · " + shownStates.map(key => stateNames[key] + " " + counts[key]).join(" · ") :
    "正在扫描项目目录…";

  const subtabsControl = segmentedFilter([
    ["list", "列表"],
    ["gantt", "甘特图"],
    ["sources", "来源目录"],
    ["states", "状态"],
    ["schedules", "定时任务"],
  ], mode, "项目管理视图", value => {
    projectList.mode = value;
    if (value === "list" || value === "gantt") writeStored("wb-projects-view", value);
    if (["sources", "states", "schedules"].includes(value)) {
      wb.chosen.clear();
      const bar = $("project-selection");
      if (bar) {
        bar.hidden = true;
        bar.classList.remove("shown");
      }
    }
    renderProjects();
    if (value === "gantt") refreshProjectGanttTasks();
  });
  const subtabsHost = $("projects-subtabs");
  if (subtabsHost) {
    subtabsHost.hidden = view !== "projects";
    subtabsHost.replaceChildren(subtabsControl);
  }

  const sidebar = $("projects-sidebar");
  if (sidebar) sidebar.hidden = isSettings;

  if (mode === "schedules") {
    void showDispatchSchedules(null, $("projects-view"));
    return;
  }
  if (isSettings) {
    const bar = $("project-selection");
    if (bar) {
      bar.hidden = true;
      bar.classList.remove("shown");
    }
    const content = mode === "sources" ? sourcesPanel()
      : el("div", {class: "projects-settings-page"}, statesPanel());
    $("projects-view").replaceChildren(content);
    return;
  }

  const search = input("search", wb.query, {placeholder: "搜索", "aria-label": "搜索项目或备注"});
  search.addEventListener("input", () => {
    wb.query = search.value;
    drawRows();
  });
  const toolbar = el("div", {class: "mac-toolbar"},
    button("资源管理器配置", event => action(event.currentTarget, openFileManagerSettings)),
    el("label", {class: "mac-search"}, el("span", {"aria-hidden": "true"}, "⌕"), search),
    segmentedFilter([["list", "列表"], ["gantt", "甘特图"]], projectList.mode, "项目视图", value => {
      projectList.mode = value;
      writeStored("wb-projects-view", value);
      renderProjects();
      if (value === "gantt") refreshProjectGanttTasks();
    }),
    gantt ? null : el("span", {class: "projects-group-label"}, "分组"),
    gantt ? null : segmentedFilter([["none", "不分组"], ["state", "按状态"]], projectList.group, "项目管理分组", value => {
      projectList.group = value;
      writeStored("wb-projects-group", value);
      renderProjects();
    }));

  const header = el("div", {class: "mac-row mac-head", role: "row"},
    el("span", {class: "mac-check", role: "columnheader"}),
    projectColumns.map(column => {
      const byState = projectList.group === "state" && column.key === "status";
      const active = !byState && projectList.sort === column.key;
      return el("button", {disabled: byState, title: byState ? "按状态分组时，状态顺序由项目状态设置决定" : null,
        type: "button", role: "columnheader", class: "mac-sort" + (active ? " active" : ""),
        "aria-sort": active ? (projectList.dir > 0 ? "ascending" : "descending") : "none",
        onclick: () => {
          if (active) projectList.dir = -projectList.dir;
          else {
            projectList.sort = column.key;
            projectList.dir = column.key === "activity" || column.key === "todos" ? -1 : 1;
          }
          renderProjects();
        },
      }, column.label, el("span", {class: "mac-chevron", "aria-hidden": "true"}, active ? (projectList.dir > 0 ? "▲" : "▼") : ""));
    }),
    el("span", {role: "columnheader"}, "备注"));
  const body = el("div", {class: "mac-body", role: projectList.group === "state" ? "presentation" : "rowgroup"});
  const list = el("div", {class: "mac-list", role: "grid", "aria-multiselectable": "true", tabindex: "0"}, header, body);
  const bar = $("project-selection") || el("div", {id: "project-selection", class: "selection-bar", role: "toolbar",
    "aria-label": "批量操作", hidden: true});
  if (!bar.isConnected) document.body.append(bar);

  $("projects-view").replaceChildren(...[toolbar,
    noSourcesGuide(), missingBanner(all),
    gantt ? null : el("p", {class: "wb-hint project-list-hint"}, "点选 / ⌘或Ctrl 多选 / Shift 连选 / 拖动框选；双击项目名重命名目录，右键更多；备注与待办存于项目 .workbench。"),
    gantt ? el("div", {id: "project-gantt"}) : list].filter(Boolean));
  renderProjectsSidebar(stateNames, shownStates, counts, drawRows);
  if (!gantt) bindMarquee(list, body);
  drawRows();
  if (gantt) $("project-gantt").querySelector(".gantt-scroll").scrollTop = ganttScrollTop;

  function select_(id, event) {
    const rows = selectionRows().map(row => row.dataset.id);
    if (event.shiftKey && projectList.anchor && rows.includes(projectList.anchor)) {
      const [from, to] = [rows.indexOf(projectList.anchor), rows.indexOf(id)].sort((a, b) => a - b);
      if (!(event.metaKey || event.ctrlKey)) wb.chosen.clear();
      rows.slice(from, to + 1).forEach(row => wb.chosen.add(row));
    } else if (event.metaKey || event.ctrlKey) {
      wb.chosen.has(id) ? wb.chosen.delete(id) : wb.chosen.add(id);
      projectList.anchor = id;
    } else {
      wb.chosen.clear();
      wb.chosen.add(id);
      projectList.anchor = id;
    }
    paintSelection();
  }

  function drawRows() {
    const visible = visibleProjects();
    if (gantt) {
      renderProjectGantt($("project-gantt"), visible, {
        select: select_,
        menu: (event, project) => showProjectMenu(event, project, select_),
      });
      paintSelection();
      return;
    }
    const makeRow = project => {
      const check = el("button", {
        type: "button", class: "mac-check", "aria-label": "选择 " + project.name,
        onclick: event => {
          event.stopPropagation();
          select_(project.id, {metaKey: true, shiftKey: event.shiftKey});
        },
      });
      const status = project.missing ? missingStatus(project) : statePicker(project.status, (value, control) => setProjectStatus(
        wb.chosen.has(project.id) && wb.chosen.size > 1 ? [...wb.chosen] : [project.id], value, control),
      {"aria-label": project.name + " 的状态", class: "pill-select"});
      const note = input("text", project.note, {placeholder: "添加备注", "aria-label": project.name + " 的备注",
        title: project.note || "保存在项目目录的 .workbench/note.md"});
      note.addEventListener("change", () => action(note, async () => {
        await api("/projects", "POST", {ids: [project.id], note: note.value});
        project.note = note.value.trim();
        note.title = project.note || "保存在项目目录的 .workbench/note.md";
      }));
      return el("div", {
        class: "mac-row" + (project.missing ? " missing" : ""), role: "row", "data-id": project.id,
        onclick: event => {
          if (event.target.closest("input, select, button, a") || projectList.marquee?.moved) return;
          select_(project.id, event);
        },
        oncontextmenu: event => {
          if (!event.target.closest("input, select, .state-picker")) showProjectMenu(event, project, select_);
        },
      }, check,
      el("span", {class: "mac-status-cell"}, status),
      el("span", {class: "mac-name", title: project.path + "\n双击名称重命名 · 右键更多"},
        projectGitBadge(project) || el("span", {class: "project-git-badge-placeholder", "aria-hidden": "true"}),
        wb.renaming?.id === project.id ? renameField(project) : el("strong", {ondblclick: event => {
          event.stopPropagation();
          getSelection()?.removeAllRanges();
          startRename(project);
        }}, project.name),
        projectAgentLockBadge(project),
        project.is_new && !project.missing ? el("small", {class: "project-new"}, "新") : null,
        project.sync_error && !project.missing ? el("small", {class: "missing-tag", title: project.sync_error + "\n详情见日志"},
          "文件读取失败") : null),
      el("span", {class: "mac-muted", title: project.source}, project.source),
      el("span", {class: "mac-muted", title: project.last_activity || ""}, relativeDay(project.last_activity)),
      el("span", {}, status),
      el("span", {class: "mac-count" + (project.open_todos ? "" : " zero")}, String(project.open_todos || 0)),
      projectDateCell(project, "start"), projectDateCell(project, "end"),
      el("span", {}, note));
    };
    const grouped = projectList.group === "state";
    const rowsByState = Object.keys(stateNames).map(key => [key, visible.filter(project => projectStateKey(project) === key)])
      .filter(([, rows]) => rows.length);
    const changeCollapsed = keys => {
      projectList.collapsed = new Set(keys);
      writeStored("wb-projects-collapsed-states", [...projectList.collapsed]);
      drawRows();
    };
    const makeGroup = ([key, projects]) => {
      const collapsed = projectList.collapsed.has(key);
      const title = button([
        el("span", {"aria-hidden": "true"}, collapsed ? "▸" : "▾"), el("i", {class: "dot", "aria-hidden": "true"}),
        stateNames[key], el("span", {class: "mac-muted"}, String(projects.length)),
      ], () => {
        const keys = new Set(projectList.collapsed);
        if (collapsed) keys.delete(key);
        else keys.add(key);
        changeCollapsed(keys);
        $("project-group-" + key)?.focus({preventScroll: true});
      }, "project-group-toggle state-" + key, {id: "project-group-" + key, "aria-expanded": String(!collapsed)});
      const heading = el("div", {class: "project-group-heading", role: "row",
        oncontextmenu: event => showContextMenu(event, [
          {label: "展开全部", run: () => changeCollapsed([])},
          {label: "折叠全部", run: () => changeCollapsed(Object.keys(stateNames))},
          {label: "选中本组全部项目", run: () => {
            wb.chosen.clear();
            projects.forEach(project => wb.chosen.add(project.id));
            projectList.anchor = collapsed ? null : projects[0].id;
            paintSelection();
          }},
        ])}, el("div", {role: "gridcell"}, title));
      return el("div", {class: "project-state-group", role: "rowgroup"}, heading, collapsed ? [] : projects.map(makeRow));
    };
    body.replaceChildren(...(visible.length ? grouped ? rowsByState.map(makeGroup) : visible.map(makeRow) :
      [el("p", {class: "todo-empty"}, wb.sourceFilter === "none" ? "未选择任何来源，勾选要显示的来源" :
        wb.statusFilter === "none" ? "未选择任何状态，勾选要显示的状态" : wb.loading ? "正在读取…" : "没有符合条件的项目")]));
    paintSelection();
  }

  function selectionRows() {
    return [...(gantt ? $("project-gantt").querySelectorAll(".gantt-row[data-id]") :
      body.querySelectorAll(".mac-row[data-id]"))];
  }

  function paintSelection() {
    for (const row of selectionRows()) {
      const on = wb.chosen.has(row.dataset.id);
      row.classList.toggle("selected", on);
      row.setAttribute("aria-selected", String(on));
    }
    const count = wb.chosen.size;
    const selected = count === 1 ? all.find(project => wb.chosen.has(project.id)) : null;
    bar.hidden = !count;
    bar.classList.toggle("shown", count > 0);
    bar.replaceChildren(
      el("span", {class: "selection-count"}, "已选 " + count + " 个"),
      ...(selected && !selected.missing ? [button("审核设置…", event =>
        openReviewSettings(selected, event.currentTarget), "bar-btn"), button("清理已合并分支…", event =>
        openBranchCleanup(selected, event.currentTarget), "bar-btn")] : []),
      ...Object.entries(projectStates).map(([key, label]) => el("button", {
        type: "button", class: "bar-btn", onclick: event => setProjectStatus([...wb.chosen], key, event.currentTarget),
      }, el("i", {class: "dot state-" + key, "aria-hidden": "true"}), "设为" + label)),
      el("button", {type: "button", class: "bar-btn plain", onclick: () => {
        wb.chosen.clear();
        paintSelection();
      }}, "取消选择"));
  }

  function bindMarquee(container, rowsHost) {
    const box = el("div", {class: "marquee", hidden: true});
    container.append(box);
    container.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest("input, select, button, a, .mac-head")) return;
      const origin = {x: event.pageX, y: event.pageY};
      const additive = event.metaKey || event.ctrlKey || event.shiftKey;
      const start = new Set(additive ? wb.chosen : []);
      projectList.marquee = {moved: false};
      const move = moveEvent => {
        const dx = moveEvent.pageX - origin.x;
        const dy = moveEvent.pageY - origin.y;
        if (!projectList.marquee.moved && Math.hypot(dx, dy) < 5) return;
        projectList.marquee.moved = true;
        moveEvent.preventDefault();
        const frame = container.getBoundingClientRect();
        const left = Math.min(origin.x, moveEvent.pageX);
        const top = Math.min(origin.y, moveEvent.pageY);
        const right = Math.max(origin.x, moveEvent.pageX);
        const bottom = Math.max(origin.y, moveEvent.pageY);
        Object.assign(box.style, {
          left: left - frame.left - scrollX + "px", top: top - frame.top - scrollY + "px",
          width: right - left + "px", height: bottom - top + "px",
        });
        box.hidden = false;
        wb.chosen = new Set(start);
        for (const row of rowsHost.querySelectorAll(".mac-row[data-id]")) {
          const rect = row.getBoundingClientRect();
          const rowTop = rect.top + scrollY;
          const rowBottom = rect.bottom + scrollY;
          if (rowBottom > top && rowTop < bottom) {
            if (additive && start.has(row.dataset.id)) wb.chosen.delete(row.dataset.id);
            else wb.chosen.add(row.dataset.id);
          }
        }
        paintSelection();
        if (moveEvent.clientY > innerHeight - 40) scrollBy(0, 16);
        else if (moveEvent.clientY < 40) scrollBy(0, -16);
      };
      const up = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", up);
        box.hidden = true;
        // Let the click that follows a drag see `moved`, then reset.
        setTimeout(() => { projectList.marquee = null; });
        if (!projectList.marquee?.moved && !event.target.closest(".mac-row")) {
          wb.chosen.clear();
          paintSelection();
        }
      };
      addEventListener("pointermove", move);
      addEventListener("pointerup", up);
    });
    container.addEventListener("keydown", event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        for (const row of rowsHost.querySelectorAll(".mac-row[data-id]")) wb.chosen.add(row.dataset.id);
        paintSelection();
      }
    });
  }
}

// 清理已合并分支: list what goes and what stays, then delete after one confirmation.
async function openBranchCleanup(project, control) {
  const path = "/projects/" + encodeURIComponent(project.id) + "/branch-cleanup";
  await action(control, async () => {
    const plan = await api(path);
    const count = plan.repositories.reduce((sum, entry) => sum + entry.delete.length + entry.detached.length, 0) +
      plan.leftovers.length;
    const list = (title, items) => items.length ? [el("h4", {class: "cleanup-heading"}, title + "（" + items.length + "）"),
      el("ul", {class: "folder-summary cleanup-list"}, items.map(text => el("li", {}, text)))] : [];
    const body = plan.repositories.flatMap(entry => [
      el("p", {class: "todo-meta"}, entry.repository + " · 集成分支 " + entry.integration),
      ...list("将删除的分支", entry.delete.map(item => item.branch + " " + item.commit +
        (item.squashed ? " · 已压缩合并为 " + item.squashed : "") +
        (item.worktree ? " · 工作树 " + item.worktree : ""))),
      ...list("将移除的工作树（分离或非 agent/* 分支；分支本身不删）", entry.detached.map(item => item.worktree + " " + item.commit +
        (item.reason ? " · " + item.reason : ""))),
      ...list("保留的分支", entry.keep.map(item => item.branch + " " + item.commit + " · " + item.reason)),
    ]);
    const stray = [...list("将移到回收站的残留文件夹（任务已结束，已不是 Git 工作树）", plan.leftovers),
      ...list("不属于 Git 工作树的文件夹（不处理）", plan.stray)];
    const run = button(count ? "删除 " + count + " 项" : "没有可清理的分支", event => action(event.currentTarget, async () => {
      const result = await api(path, "POST");
      $("dialog").close();
      const kept = result.repositories.reduce((sum, entry) => sum + entry.keep.length, 0);
      toast("已删除 " + result.deleted.length + " 个分支，保留 " + kept + " 个" +
        (result.recycled.length ? "，" + result.recycled.length + " 个残留文件夹移到回收站" : "") +
        (result.kept_worktrees.length ? "，保留 " + result.kept_worktrees.length + " 个工作树或文件夹" : "") +
        (result.backup ? "；备份 " + result.backup : ""), "success");
    }, dialogError), "primary danger", {disabled: !count});
    dialog(project.name + " · 清理已合并分支",
      el("p", {}, "只删已合并的分支（压缩合并的分支要核对内容一致），工作树用不带 --force 的 git worktree remove；删除前把分支和完整 hash 写入 .workbench/branch-cleanup-<时间>.txt，可用 git branch <名> <hash> 恢复。"),
      ...body, ...stray,
      el("div", {class: "form-actions"}, button("取消", () => $("dialog").close(), "outline"), run));
  });
}

async function openReviewSettings(project, control) {
  const path = "/projects/" + encodeURIComponent(project.id) + "/review-settings";
  await action(control, async () => {
    const settings = await api(path);
    const command = el("textarea", {rows: 5,
      placeholder: "powershell.exe\n-NoProfile\n-File\nscripts/restart.ps1"}, settings.command.join("\n"));
    const cwd = input("text", settings.cwd);
    const timeout = input("number", settings.timeout, {min: 1, max: 600, required: true});
    const stop = input("url", settings.stop_url);
    const ready = input("url", settings.ready_url);
    const targets = el("textarea", {rows: 3}, settings.open.join("\n"));
    const mergeBranch = input("text", settings.merge_branch || "", {placeholder: "例如 feat；留空时合并到交付记录里「基于」的分支"});
    const releaseBranch = input("text", settings.release_branch || "", {placeholder: "例如 dev；留空表示不分两级"});
    const lines = control => control.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    const save = el("button", {type: "submit", class: "primary"}, "保存");
    const form = el("form", {onsubmit: event => {
      event.preventDefault();
      action(save, async () => {
        await api(path, "PUT", {command: lines(command), cwd: cwd.value.trim() || ".",
          timeout: Number(timeout.value), stop_url: stop.value.trim(), ready_url: ready.value.trim(),
          open: lines(targets), merge_branch: mergeBranch.value.trim(), release_branch: releaseBranch.value.trim()});
        $("dialog").close();
        toast("审核设置已保存", "success");
      }, dialogError);
    }},
    field("重启命令（程序和每个参数各占一行）", command),
    field("工作目录（项目内相对路径）", cwd), field("超时（秒）", timeout),
    field("停止网址（可选，发送 POST）", stop), field("就绪检查网址（可选）", ready),
    field("验收环境打开目标（每行一个网址或相对路径）", targets),
    field("集成分支（执行者交付时快进到这里）", mergeBranch),
    field("发布到（发布分支，清理分支时保留；发布请新建任务人工完成）", releaseBranch),
    el("div", {class: "form-actions editor-actions"}, button("取消", () => requestDialogClose($("dialog"))), save));
    dialog(project.name + " · 审核设置", form);
  });
}

const reviewLaunchPolls = new Map();

async function openFileManagerSettings() {
  const endpoint = "/settings/file-manager";
  const settings = await api(endpoint);
  const path = input("text", settings.path, {placeholder: "留空使用 Windows 资源管理器"});
  const args = input("text", settings.args, {placeholder: '例如 --open "{path}"'});
  const save = el("button", {type: "submit", class: "primary"}, "保存");
  async function apply(values) {
    await api(endpoint, "PUT", values);
    $("dialog").close();
    toast(values.path.trim() ? "资源管理器配置已保存" : "已恢复 Windows 资源管理器", "success");
  }
  const form = el("form", {onsubmit: event => {
    event.preventDefault();
    action(save, () => apply({path: path.value, args: args.value}), dialogError);
  }},
  field("可执行文件路径", path),
  settings.candidates.map(candidate => button("使用 " + candidate.name, () => {
    path.value = candidate.path;
    path.focus();
  }, "outline", {title: candidate.path})),
  field("启动参数模板（可选）", args),
  el("p", {class: "wb-hint"}, "用 {path} 指定目录参数的位置。没有占位符时，目录会加到参数末尾。"),
  el("div", {class: "form-actions"},
    button("恢复默认", event => action(event.currentTarget, () => apply({path: "", args: ""}), dialogError)),
    save));
  dialog("资源管理器配置", form);
}

function watchReviewLaunch(projectId, initial) {
  const path = "/projects/" + encodeURIComponent(projectId) + "/review-launch";
  const token = {};
  reviewLaunchPolls.set(projectId, token);
  const deadline = Date.now() + 660000;
  let reported = "";
  function report(message, level = "info", control = null) {
    if (message === reported) return;
    reported = message;
    toast(message, level, control, level === "error" ? 30000 : 5000);
  }
  async function poll() {
    if (reviewLaunchPolls.get(projectId) !== token) return;
    let status;
    try {
      status = await api(path);
      if (status.instance !== initial.instance) return location.reload();
    } catch {
      report("正在重新连接工作台…");
      try {
        const runtime = await api("/runtime");
        if (runtime.instance !== initial.instance) return location.reload();
      } catch {}
    }
    if (reviewLaunchPolls.get(projectId) !== token) return;
    const job = status?.job;
    const title = (job?.task_id || initial.task_id) + " · ";
    if (job?.phase === "failed") {
      const retry = button("重试重启", event => action(event.currentTarget, async () => {
        watchReviewLaunch(projectId, await api(path + "/retry", "POST"));
      }), "toast-action");
      report(title + job.error, "error", retry);
    } else if (job?.restart_deferred && ["opened", "done"].includes(job.phase)) {
      report(title + "检测到服务端更新，当前有 Agent 任务运行中，待完成后请重启工作台", "warning");
    } else if (job?.restart_manual_hint && ["opened", "done"].includes(job.phase)) {
      report(title + job.restart_manual_hint, "warning");
    } else if (job?.auto_restarting && job?.phase === "restarting") {
      report(title + "检测到服务端更新，正在自动重启工作台…");
      setTimeout(poll, 1000);
      return;
    } else if (job?.phase === "opened") {
      report(title + "已打开", "success");
    } else if (job?.phase === "done") {
      if (reported) report(title + "审核环境已就绪", "success");
    } else if (Date.now() >= deadline) {
      report(title + "等待工作台或审核环境超时", "error");
    } else {
      if (job?.phase === "restarting") report(title + "重启中…");
      else if (job?.phase === "waiting") report(title + "等待就绪…");
      setTimeout(poll, 1000);
      return;
    }
    reviewLaunchPolls.delete(projectId);
  }
  void poll();
}

function projectAgentLockBadge(project) {
  const lock = project.agent_lock;
  if (!lock || (!lock.error && !lock.stale)) return null;
  const label = lock.error || lock.task_id + " 锁已失效";
  return el("small", {class: "project-git-badge project-agent-lock git-missing",
    title: [lock.executor, lock.started_at].filter(Boolean).join(" · ")}, label);
}

function unlockProjectAgent(project) {
  return action(null, async () => {
    const lock = project.agent_lock;
    if (!await askConfirm({title: "解除锁定", message: "解除 " + lock.task_id + " 的已失效项目锁？", confirmLabel: "解除锁定"})) return;
    const query = new URLSearchParams({task_id: lock.task_id, started_at: lock.started_at});
    await api("/projects/" + encodeURIComponent(project.id) + "/agent-lock?" + query, "DELETE");
    await loadWorkbench();
    toast("已解除项目锁", "success");
  });
}

function projectGitAction(project) {
  if (project.missing || project.available === false) return "";
  if (!project.git) return "初始化 Git 仓库";
  return project.git.missing_branches?.length ? "补齐 main / dev 分支" : "";
}

function projectGitBadge(project) {
  if (project.missing || project.available === false) return null;
  const git = project.git;
  if (git?.error) return el("small", {class: "project-git-badge git-missing", title: git.error}, "Git 状态不可用");
  const missing = git?.missing_branches || [];
  const label = git ? [git.branch || "分离 HEAD", ...missing.map(name => "缺 " + name)].join(" · ") : "非 git";
  const actionLabel = projectGitAction(project);
  const cls = "project-git-badge" + (!git ? " is-non-git" : missing.length ? " git-missing" : "") + (actionLabel ? " is-clickable" : "");
  if (actionLabel) {
    return el("button", {
      type: "button",
      class: cls,
      title: `${label} · 点击${actionLabel}`,
      onclick: event => {
        event.stopPropagation();
        confirmAndOpenGitSetup(project, event.currentTarget);
      },
    }, label);
  }
  return el("small", {class: cls, title: label}, label);
}

async function confirmAndOpenGitSetup(project, control) {
  const isInit = !project.git;
  const ok = await askConfirm({
    title: isInit ? "初始化 Git 仓库" : "补齐 main / dev 分支",
    message: isInit
      ? `确定为「${project.name}」初始化 Git 仓库并建立 main / dev 分支吗？按 Enter 立即确认。`
      : `确定为「${project.name}」补齐缺失分支（${project.git.missing_branches.join("、")}）吗？按 Enter 立即确认。`,
    confirmLabel: isInit ? "初始化" : "补齐分支",
    cancelLabel: "取消",
  });
  if (!ok) return;
  await openGitSetup(project, control);
}

const gitSetupBusy = new Set();

async function openGitSetup(project, control) {
  if (gitSetupBusy.has(project.id)) return;
  gitSetupBusy.add(project.id);
  const path = "/projects/" + encodeURIComponent(project.id) + "/git-setup";
  try {
    await action(control, async () => {
      const result = await api(path, "POST", {initialize: !project.git});
      await loadWorkbench();
      const baseMsg = result.switched
        ? "Git 分支已就绪，当前为 dev"
        : "Git 分支已就绪，请在合适时切到 dev";
      const skipped = result.large?.length
        ? `；已跳过 ${result.large.length} 个超过 50 MB 的文件` +
          (result.large.length <= 3 ? `（${result.large.join("、")}）` : "")
        : "";
      toast(baseMsg + skipped, "success");
    });
  } finally {
    gitSetupBusy.delete(project.id);
  }
}
