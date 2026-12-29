"use strict";

let calendarMode = "week";
let calendarPage = "calendar";
const savedCalendarSlot = Number(localStorage.getItem("calendar-slot-minutes"));
let calendarSlotMinutes = [30, 60, 120].includes(savedCalendarSlot) ? savedCalendarSlot : 60;
let activeDay;
let tableKind = "event";
let todoPage = 1;
let selectedCalendars = null;
let calendarEntries = new Map();
let calendarColors = new Map();
let defaultCalendarId = "";

const calendarModes = {day: "日", week: "周", month: "月"};
const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const todoPageSize = 30;
const calendarPalette = [
  "#2563eb", "#15803d", "#a21caf", "#b45309", "#0284c7", "#0f766e", "#6d28d9",
  "#8b5cf6", "#0369a1", "#586120", "#9a3412", "#475569", "#4d7c0f", "#4338ca",
];

function colorDistance(a, b) {
  const left = Number.parseInt(a.slice(1), 16);
  const right = Number.parseInt(b.slice(1), 16);
  return Math.hypot(...[16, 8, 0].map(shift => ((left >> shift) & 255) - ((right >> shift) & 255)));
}

function assignCalendarColors(entries) {
  const colors = new Map();
  const used = new Set();
  const separated = color => [...used].every(other => colorDistance(color, other) >= 48);
  const ordered = [...entries.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of ordered) {
    const color = entry.color?.toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(color) && colorDistance(color, "#ffffff") >= 100 && separated(color)) {
      colors.set(entry.id, color);
      used.add(color);
    }
  }
  let generated = 0;
  for (const {id} of ordered) {
    if (colors.has(id)) continue;
    const color = calendarPalette.find(separated) || calendarPalette.find(candidate => !used.has(candidate));
    if (color) used.add(color);
    colors.set(id, color || `hsl(${(generated++ * 137.508) % 360} 61% 42%)`);
  }
  return colors;
}

function eventCalendarId(item) {
  return item.container_id || defaultCalendarId;
}

function eventCalendarColor(item) {
  return calendarColors.get(eventCalendarId(item)) || calendarPalette[0];
}

const calendarHiddenKey = "calendar-hidden-groups";
let hiddenCalendars = null;

function getHiddenCalendars() {
  if (hiddenCalendars === null) {
    const raw = typeof readStored === "function" ? readStored(calendarHiddenKey, []) : [];
    hiddenCalendars = new Set(Array.isArray(raw) ? raw : []);
  }
  return hiddenCalendars;
}

function saveHiddenCalendars(next) {
  hiddenCalendars = new Set([...next].filter(id => calendarEntries.has(id)));
  writeStored(calendarHiddenKey, [...hiddenCalendars]);
  if (selectedCalendars) {
    selectedCalendars = new Set([...selectedCalendars].filter(id => !hiddenCalendars.has(id)));
    writeStored("calendar-filter-selection", [...selectedCalendars]);
  }
  refreshCalendarChoices();
  render();
}

function hideCalendarGroup(id) {
  const next = new Set(getHiddenCalendars());
  next.add(id);
  saveHiddenCalendars(next);
}

function openCalendarGroupsManager() {
  const all = [...calendarEntries.values()];
  const pendingHidden = new Set(getHiddenCalendars());
  const rows = all.map(({id, name, writable}) => {
    const box = input("checkbox", id, {"aria-label": "显示 " + name});
    box.checked = !pendingHidden.has(id);
    box.addEventListener("change", () => {
      if (box.checked) pendingHidden.delete(id);
      else pendingHidden.add(id);
    });
    const swatch = filterDot({color: calendarColors.get(id)});
    const lock = writable === false ? el("span", {role: "img", "aria-label": "只读", title: "只读"}, "🔒") : null;
    return el("label", {class: "calendar-manage-row"},
      box, swatch, el("span", {class: "calendar-manage-name"}, name), lock);
  });
  dialog("管理显示的日历组",
    el("p", {class: "muted"}, "取消勾选可将该日历组从左侧栏隐藏（不影响远端 Outlook 日历，也不被「全选」误勾选）。"),
    all.length ? el("div", {class: "calendar-manage-list"}, rows) : notice("暂无日历组"),
    el("div", {class: "form-actions editor-actions"},
      button("全部显示", () => {
        saveHiddenCalendars(new Set());
        if ($("dialog").open) $("dialog").close();
      }, "outline"),
      button("取消", () => $("dialog").close(), "outline"),
      button("保存", () => {
        saveHiddenCalendars(pendingHidden);
        if ($("dialog").open) $("dialog").close();
      }, "primary")));
}

function calendarIsSelected(id) {
  if (getHiddenCalendars().has(id)) return false;
  return selectedCalendars === null || selectedCalendars.has(id);
}

function singleSelectedCalendar() {
  return selectedCalendars?.size === 1 ? selectedCalendars.values().next().value : "";
}

function updateCalendarSelection() {
  const hidden = getHiddenCalendars();
  const visible = [...calendarEntries.keys()].filter(id => !hidden.has(id));
  const selectedVisible = selectedCalendars === null
    ? visible.length
    : visible.filter(id => selectedCalendars.has(id)).length;
  $("calendar-select-all").hidden = !visible.length || selectedCalendars === null;
  $("calendar-clear-selection").hidden = !visible.length || selectedVisible === 0;
  const manageBtn = $("calendar-manage-groups");
  if (manageBtn) {
    const hiddenCount = [...calendarEntries.keys()].filter(id => hidden.has(id)).length;
    manageBtn.textContent = hiddenCount ? `已隐藏 ${hiddenCount} 个` : "管理";
    manageBtn.title = hiddenCount ? "管理显示的日历组（有 " + hiddenCount + " 个已隐藏）" : "管理显示的日历组";
  }
  for (const checkbox of $("calendar-choices").querySelectorAll("input")) {
    checkbox.checked = calendarIsSelected(checkbox.value);
  }
}

function selectCalendars(selection) {
  selectedCalendars = selection;
  writeStored("calendar-filter-selection", selection === null ? null : [...selection]);
  updateCalendarSelection();
  render();
}

let calendarSidebarBound = false;
function bindCalendarManageControls() {
  if (calendarSidebarBound) return;
  calendarSidebarBound = true;
  $("calendar-manage-groups")?.addEventListener("click", openCalendarGroupsManager);
  $("calendar-sidebar-body")?.addEventListener("contextmenu", event => {
    if (event.target.closest("#calendar-choices li")) return;
    showContextMenu(event, [{label: "管理显示的日历组…", run: openCalendarGroupsManager}]);
  });
}

function refreshCalendarChoices() {
  bindCalendarManageControls();
  const entries = options("event");
  defaultCalendarId = entries.find(entry => entry.default)?.id || "";
  calendarEntries = new Map(entries.map(entry => [entry.id, entry]));
  for (const item of state.items) {
    if (item.kind !== "event" || item.sync_state === "deleted") continue;
    const id = eventCalendarId(item);
    if (!calendarEntries.has(id)) {
      calendarEntries.set(id, {id, name: item.container_name || "默认日历"});
    }
  }
  const hidden = getHiddenCalendars();
  if (calendarEntries.size) {
    const validHidden = new Set([...hidden].filter(id => calendarEntries.has(id)));
    if (validHidden.size !== hidden.size) {
      hiddenCalendars = validHidden;
      writeStored(calendarHiddenKey, [...hiddenCalendars]);
    }
  }
  if (selectedCalendars) {
    selectedCalendars = new Set([...selectedCalendars].filter(id => calendarEntries.has(id)));
  }
  calendarColors = assignCalendarColors(calendarEntries);
  const visibleEntries = [...calendarEntries.values()].filter(({id}) => !getHiddenCalendars().has(id));
  const visibleIds = visibleEntries.map(entry => entry.id);
  const choices = visibleEntries.map(({id, name, writable}) => {
    const row = sidebarChoice(id, name, calendarColors.get(id), {readonly: writable === false,
      onChange(checked) {
        const selected = new Set(selectedCalendars || visibleIds);
        if (checked) selected.add(id);
        else selected.delete(id);
        selectCalendars(selected);
      },
      onOnly: () => selectCalendars(new Set([id])),
    });
    row.addEventListener("contextmenu", event => {
      event.stopPropagation();
      showContextMenu(event, [
        {label: `仅看「${name}」`, run: () => selectCalendars(new Set([id]))},
        {label: "隐藏此日历组", run: () => hideCalendarGroup(id)},
        "-",
        {label: "管理显示的日历组…", run: openCalendarGroupsManager},
      ]);
    });
    return row;
  });
  const emptyText = calendarEntries.size
    ? "所有日历组已隐藏，点击「管理」重新显示。"
    : "拉取 Outlook 后显示日历。";
  $("calendar-choices").replaceChildren(...(choices.length ? choices : [
    el("li", {class: "muted"}, emptyText),
  ]));
  updateCalendarSelection();
}

function sidebarChoice(id, name, color, {count, readonly = false, onChange, onOnly}) {
  const checkbox = input("checkbox", id, {"aria-label": name});
  checkbox.addEventListener("change", () => onChange(checkbox.checked));
  const swatch = filterDot({color});
  const lock = readonly ? el("span", {role: "img", "aria-label": "只读", title: "只读"}, "🔒") : null;
  const badge = count === undefined ? null :
    el("span", {class: "view-sidebar-count", title: count + " 项未完成"}, String(count));
  return el("li", {class: "view-sidebar-choice"},
    el("label", {}, checkbox, swatch, el("span", {class: "view-sidebar-name"}, name), lock, badge),
    button("仅看", onOnly, "link", {"aria-label": "仅看" + name}));
}

function bindViewSidebar(name, title, {sidebarId = name + "-sidebar", side = "left",
    storageKey = name + "-sidebar-expanded", defaultExpanded, onChange} = {}) {
  const sidebar = $(sidebarId);
  const toggle = $(name + "-sidebar-toggle");
  const media = matchMedia("(min-width: 900px)");
  let preference = readStored(storageKey, null);
  const updateWidth = bindSidebarResize(sidebar, side, name, title, media);
  function update() {
    const open = preference ?? defaultExpanded ?? media.matches;
    sidebar.classList.toggle("collapsed", !open);
    $(name + "-sidebar-body").hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.title = open ? "收起" : "展开";
    toggle.setAttribute("aria-label", toggle.title + title + "侧栏");
    toggle.textContent = open === (side === "left") ? "‹" : "›";
    onChange?.(open);
    updateWidth();
  }
  toggle.addEventListener("click", () => {
    preference = toggle.getAttribute("aria-expanded") !== "true";
    writeStored(storageKey, preference);
    update();
  });
  if (name === "board" || sidebar.classList.contains("rail-sidebar")) {
    sidebar.addEventListener("click", event => {
      if (media.matches && sidebar.classList.contains("collapsed") && !toggle.contains(event.target)) {
        toggle.click();
        toggle.focus();
      }
    });
  }
  media.addEventListener("change", update);
  update();
}

function bindSidebarResize(sidebar, side, name, title, media) {
  const workspace = sidebar.closest(".workspace");
  const heading = sidebar.querySelector(".view-sidebar-heading");
  const key = name + "-sidebar-width";
  let saved = readStored(key, null);
  let drag;
  const resizer = el("div", {class: "view-sidebar-resizer", role: "separator", tabindex: "0",
    "aria-label": "调整" + title + "侧栏宽度", "aria-orientation": "vertical", "aria-controls": sidebar.id});
  sidebar.dataset.sidebarSide = side;
  sidebar.append(resizer);

  function limits() {
    const width = Math.min(workspace.clientWidth, document.documentElement.clientWidth);
    const active = [...workspace.querySelectorAll(":scope > .view-sidebar:not([hidden])")];
    const expanded = active.filter(rail => !rail.classList.contains("collapsed")).length;
    const collapsed = active.filter(rail => rail.classList.contains("collapsed"))
      .reduce((sum, rail) => sum + rail.offsetWidth, 0);
    const available = width - collapsed - Math.min(350, width * .4);
    const max = Math.max(0, Math.floor(Math.min(width / 2, available / Math.max(1, expanded))));
    const physical = [...heading.children].reduce((sum, child) =>
      sum + (child.offsetParent ? child.scrollWidth : 0), 0) + 24;
    return [Math.min(max, Math.max(164, physical)), max];
  }
  function apply() {
    if (!media.matches || sidebar.hidden || sidebar.classList.contains("collapsed")) {
      sidebar.style.removeProperty("--sidebar-user-width");
      return;
    }
    const [min, max] = limits();
    // Remove the inline width when measuring the sidebar's CSS default.
    if (!Number.isFinite(saved)) sidebar.style.removeProperty("--sidebar-user-width");
    const width = Math.min(max, Math.max(min, Number.isFinite(saved) ? saved : sidebar.offsetWidth));
    sidebar.style.setProperty("--sidebar-user-width", width + "px");
    resizer.setAttribute("aria-valuemin", String(min));
    resizer.setAttribute("aria-valuemax", String(max));
    resizer.setAttribute("aria-valuenow", String(width));
  }
  function save(value) {
    saved = value;
    apply();
    if (Number.isFinite(saved)) saved = sidebar.offsetWidth;
    writeStored(key, saved);
  }
  resizer.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    resizer.focus({preventScroll: true});
    drag = {x: event.clientX, width: sidebar.offsetWidth, previous: saved};
    resizer.setPointerCapture(event.pointerId);
    resizer.classList.add("dragging");
  });
  const direction = side === "right" ? -1 : 1;
  resizer.addEventListener("pointermove", event => {
    if (!drag || !resizer.hasPointerCapture(event.pointerId)) return;
    saved = drag.width + direction * (event.clientX - drag.x);
    apply();
  });
  resizer.addEventListener("pointerup", () => {
    if (drag) save(sidebar.offsetWidth);
    drag = null;
  });
  resizer.addEventListener("lostpointercapture", () => {
    if (drag) {
      saved = drag.previous;
      drag = null;
      apply();
    }
    resizer.classList.remove("dragging");
  });
  resizer.addEventListener("dblclick", () => save(null));
  resizer.addEventListener("keydown", event => {
    const step = event.key === "ArrowLeft" ? -10 : event.key === "ArrowRight" ? 10 : 0;
    if (event.key !== "Home" && !step) return;
    event.preventDefault();
    save(event.key === "Home" ? null : sidebar.offsetWidth + direction * step);
  });
  const observer = new ResizeObserver(() => requestAnimationFrame(apply));
  observer.observe(workspace);
  const visibility = new MutationObserver(apply);
  for (const rail of workspace.querySelectorAll(":scope > .view-sidebar")) {
    visibility.observe(rail, {attributes: true, attributeFilter: ["hidden", "class"]});
  }
  return apply;
}

function shortDate(iso) {
  return iso?.slice(2, 16).replace(/[-T:]/g, "") || "";
}

function displayEventTime(value) {
  return value.replace(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, "$1-$2-$3 $4:$5");
}

function compactEventTime(value) {
  return value.trim().replace(/^(\d{2})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/, "$1$2$3$4$5");
}

function readShortDate(value, label, {dateOnly = false, original = null} = {}) {
  const text = value.trim();
  if (dateOnly && !text) return null;
  if (original && text === shortDate(original)) return original;
  const parts = /^(\d{2})(\d{2})(\d{2})(?:(\d{2})(\d{2}))?$/.exec(text);
  if (parts && Boolean(parts[4]) !== dateOnly) {
    const [, year, month, day, hour = "00", minute = "00"] = parts;
    const iso = `20${year}-${month}-${day}T${hour}:${minute}`;
    const parsed = new Date(iso + ":00Z");
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 16) === iso) {
      return dateOnly ? iso.slice(0, 10) : iso;
    }
  }
  throw new Error(label + (dateOnly ? "请输入有效的 6 位日期，例如 261112" :
    "请输入有效的 10 位日期和时间，例如 2611120130"));
}

function defaultEventEnd(start, allDay) {
  if (allDay) return step(start.slice(0, 10), 1) + "T00:00";
  const next = new Date(Date.parse(start + "Z") + 3600000);
  return next.toISOString().slice(0, 16);
}

function eventMatchesStatus(item, status, now) {
  if (status === "all") return true;
  if (!item.start_at || !item.end_at) return false;
  const start = Date.parse(item.start_at + "+08:00");
  const end = Date.parse(item.end_at + "+08:00");
  if (status === "upcoming") return now < start;
  if (status === "ongoing") return start <= now && now < end;
  if (status === "past") return end <= now;
  return true;
}

function moveMonth(day, amount) {
  const value = new Date(day.slice(0, 7) + "-01T00:00:00Z");
  value.setUTCMonth(value.getUTCMonth() + amount);
  return value.toISOString().slice(0, 10);
}

function moveCalendar(amount) {
  if (!state) return;
  if (!amount) activeDay = state.today;
  else if (calendarMode === "month") activeDay = moveMonth(activeDay, amount);
  else activeDay = step(activeDay, amount * (calendarMode === "week" ? 7 : 1));
  render();
}

function showCalendarDay(day) {
  activeDay = day;
  calendarMode = "day";
  render();
}

function calendarRange() {
  // Other views can still ask for a date range while the management page is selected.
  if (calendarMode === "day") {
    return {start: activeDay, end: step(activeDay, 1), heading: dateLabel(activeDay, true)};
  }
  if (calendarMode === "week") {
    const start = firstDay(activeDay);
    const last = step(start, 6);
    return {start, end: step(start, 7), heading: dateLabel(start, true) + " – " +
      dateLabel(last, start.slice(0, 4) !== last.slice(0, 4))};
  }
  const first = moveMonth(activeDay, 0);
  const last = step(moveMonth(activeDay, 1), -1);
  return {
    start: firstDay(first), end: step(firstDay(last), 7),
    heading: first.slice(0, 4) + "年" + Number(first.slice(5, 7)) + "月",
  };
}

const calendarCards = new Map();

function refreshCalendarCards() {
  if (document.hidden || $("calendar-view").hidden) return;
  const now = Date.now();
  updateCalendarNow(now);
  for (const [card, item] of calendarCards) {
    card.classList.toggle("event-past", isAgendaPast(item, now, true));
  }
}

function calendarWallTime(now) {
  return new Date(now + 8 * 3600000).toISOString();
}

function calendarClockMinutes(value) {
  return Number(value.slice(11, 13)) * 60 + Number(value.slice(14, 16));
}

function updateCalendarNow(now) {
  const wallTime = calendarWallTime(now);
  for (const line of $("calendar-grid").querySelectorAll(".calendar-now")) {
    line.hidden = line.closest(".day").dataset.day !== wallTime.slice(0, 10);
    line.style.top = calendarClockMinutes(wallTime) / 14.4 + "%";
  }
}

function calendarTimeAt(column, y, grabMinutes = 0, snap = calendarSlotMinutes === 120 ? 30 : 15) {
  const bounds = column.getBoundingClientRect();
  const minute = (y - bounds.top) * 1440 / bounds.height - grabMinutes;
  return Math.max(0, Math.min(1440 - snap, Math.floor(minute / snap) * snap));
}

function calendarTimeLabel(minutes) {
  return String(Math.floor(minutes / 60)).padStart(2, "0") + ":" + String(minutes % 60).padStart(2, "0");
}

function calendarTimedCards(items, day, now) {
  const segments = items.map(item => {
    const start = item.start_at.startsWith(day) ? calendarClockMinutes(item.start_at) : 0;
    const end = item.end_at.startsWith(day) ? calendarClockMinutes(item.end_at) : 1440;
    return {item, start, end: Math.min(1440, Math.max(end, start + 15))};
  });
  const cards = [];
  let group = [], lanes = [], groupEnd = 0;
  const finish = () => {
    for (const {item, start, end, lane} of group) {
      const card = eventCard(item, day, now, true);
      card.dataset.minute = start;
      card.classList.toggle("event-short", end - start < calendarSlotMinutes / 2);
      Object.assign(card.style, {
        top: start / 14.4 + "%", height: (end - start) / 14.4 + "%",
        left: lane * 100 / lanes.length + "%", width: 100 / lanes.length + "%",
      });
      cards.push(card);
    }
  };
  for (const segment of segments) {
    if (segment.start >= groupEnd && group.length) {
      finish();
      group = [];
      lanes = [];
    }
    let lane = lanes.findIndex(end => end <= segment.start);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = segment.end;
    group.push({...segment, lane});
    groupEnd = Math.max(...lanes);
  }
  finish();
  return cards;
}

setInterval(refreshCalendarCards, 60000);
document.addEventListener("visibilitychange", refreshCalendarCards);

function eventCard(item, day, now, timed = false) {
  const calendar = calendarEntries.get(eventCalendarId(item));
  const start = item.start_at.slice(0, 10) === day ? item.start_at.slice(11, 16) : "00:00";
  const end = item.end_at.slice(0, 10) === day ? item.end_at.slice(11, 16) : "24:00";
  const label = item.all_day ? "" : start + "–" + end;
  const details = calendarMode === "day" ? [item.container_name, item.location].filter(Boolean).join(" · ") :
    calendarMode === "week" ? item.location : "";
  const card = button([
    timed || !label ? null : el("span", {class: "event-time"}, label, item.is_readonly ?
      el("span", {title: "循环日程 · 只读", "aria-label": "循环日程，只读"}, " ↻") : null),
    el("strong", {class: "event-title"}, item.title, (timed || !label) && item.is_readonly ?
      el("span", {"aria-label": "循环日程，只读"}, " ↻") : null),
    details ? el("span", {class: "event-detail"}, details) : null,
  ], event => {
    if (event.ctrlKey) setCalendarSelection(calendarSelection(pickedEvents, [item.local_id], "toggle"));
    else openItem(item);
  }, "event", {title: [item.title, label, item.location, calendar?.name].filter(Boolean).join(" · ")});
  card.style.setProperty("--event-color", eventCalendarColor(item));
  card.classList.toggle("event-past", isAgendaPast(item, now, true));
  calendarCards.set(card, item);
  card.addEventListener("contextmenu", event => {
    if (pickedEvents.has(item.local_id)) {
      showContextMenu(event, [eventOpenMenuAction(item), "-", ...calendarBatchActions(pickedCalendarItems())]);
      return;
    }
    if (pickedEvents.size) setCalendarSelection(new Set());
    showContextMenu(event, eventMenuActions(item));
  });
  return card;
}

function fitCalendarAllDayRow() {
  const grid = $("calendar-grid");
  if (!grid || grid.hidden || !grid.classList.contains("calendar-timeline") || !grid.offsetWidth) return;
  grid.style.setProperty("--all-day-height", "28px");
  let tallest = 0;
  for (const cell of grid.querySelectorAll(".calendar-all-day")) {
    tallest = Math.max(tallest, cell.scrollHeight);
  }
  const height = Math.max(28, Math.min(100, tallest + 1));
  grid.style.setProperty("--all-day-height", height + "px");
}

let calendarAllDayWidth = 0;
function observeCalendarAllDayFit() {
  const grid = $("calendar-grid");
  if (!grid || grid.dataset.allDayFitBound || typeof ResizeObserver !== "function") return;
  grid.dataset.allDayFitBound = "true";
  new ResizeObserver(entries => {
    const width = entries[0].contentRect.width;
    if (!width || width === calendarAllDayWidth) return;
    calendarAllDayWidth = width;
    requestAnimationFrame(fitCalendarAllDayRow);
  }).observe(grid);
}

function renderCalendar(rows, range) {
  const grid = $("calendar-grid");
  finishCalendarGesture();
  const rangeKey = [calendarMode, range.start, range.end, activeDay, calendarSlotMinutes].join("/");
  const rangeChanged = rangeKey !== calendarRangeKey;
  const previousScroll = grid.scrollTop;
  if (rangeChanged) {
    pickedEvents.clear();
    calendarRangeKey = rangeKey;
  }
  calendarCards.clear();
  const now = Date.now();
  const events = rows.filter(item => item.start_at && item.end_at &&
      item.start_at < range.end + "T00:00:00" && item.end_at > range.start + "T00:00:00")
    .sort((a, b) => Number(b.all_day) - Number(a.all_day) ||
      a.start_at.localeCompare(b.start_at) || a.title.localeCompare(b.title, "zh-CN"));
  const cells = [];
  const timed = calendarMode !== "month";
  const slotCount = 1440 / calendarSlotMinutes;
  grid.dataset.slotMinutes = String(calendarSlotMinutes);
  $("calendar-slot-control").hidden = !timed;
  $("calendar-slot-minutes").value = String(calendarSlotMinutes);
  const completionRange = calendarCompletionRange === "recent" ?
    {start: step(state.today, -6), end: step(state.today, 1)} : range;
  const completions = timed ? completionsIn(completionRange) : [];
  const shelves = timed && showCalendarCompletions;
  const completionKeys = new Set(completions.map(entry => entry.source));
  for (const key of pickedCompletions) {
    if (!completionKeys.has(key)) pickedCompletions.delete(key);
  }
  const completionToggle = $("calendar-completions-toggle");
  completionToggle.textContent = "已完成" + (completions.length ? " · " + completions.length : "");
  completionToggle.setAttribute("aria-pressed", String(shelves));
  renderCompletionPanel(completions, timed);
  for (let day = range.start; day < range.end; day = step(day, 1)) {
    const next = step(day, 1);
    const dayEvents = events.filter(item => item.start_at < next + "T00:00:00" &&
      item.end_at > day + "T00:00:00");
    const isToday = day === state.today;
    const outside = calendarMode === "month" && day.slice(0, 7) !== activeDay.slice(0, 7);
    const weekday = (new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7;
    const dateNumber = el("time", {class: "date-number", datetime: day, "aria-current": isToday ? "date" : null},
      String(Number(day.slice(-2))));
    const dayNumber = calendarMode === "day" ? dateNumber :
      button(dateNumber, () => showCalendarDay(day), "day-open", {"aria-label": "查看" + dateLabel(day)});
    const lunar = lunarDate(day);
    const addEvent = () => openItem(null, day, {kind: "event"});
    const add = button("+", addEvent, "day-add",
      {title: "新建日程", "aria-label": dateLabel(day) + "新建日程"});
    const monthVisibleLimit = 3;
    const bodyEvents = dayEvents.filter(item => !timed || item.all_day);
    const visibleBodyEvents = timed || bodyEvents.length <= monthVisibleLimit ?
      bodyEvents : bodyEvents.slice(0, monthVisibleLimit);
    const hiddenEventCount = bodyEvents.length - visibleBodyEvents.length;
    const moreEvents = hiddenEventCount > 0 ?
      button("+" + hiddenEventCount, () => showCalendarDay(day), "event-more",
        {title: "查看" + dateLabel(day) + "全部 " + bodyEvents.length + " 项日程",
          "aria-label": dateLabel(day) + " 还有 " + hiddenEventCount + " 项日程"}) : null;
    cells.push(el("section", {
      class: "day" + (isToday ? " today" : "") + (outside ? " outside-month" : ""),
      "aria-label": dateLabel(day) + " " + weekdays[weekday],
      "data-day": day,
      ondblclick: event => {
        if (event.target.closest("button")) return;
        const column = event.target.closest(".calendar-time-column");
        if (!column) return addEvent();
        const minute = calendarTimeAt(column, event.clientY, 0, calendarSlotMinutes);
        const start_at = day + "T" + calendarTimeLabel(minute);
        const end_at = new Date(Date.parse(start_at + "Z") + calendarSlotMinutes * 60000).toISOString().slice(0, 16);
        openItem(null, day, {kind: "event", template: {start_at, end_at, all_day: false}});
      },
    }, el("header", {class: "day-head"}, dayNumber,
      el("span", {class: "day-lunar" + (lunar.festival ? " festival" : ""), title: "农历" + lunar.full}, lunar.label),
      calendarMode === "month" ? null : el("span", {class: "day-weekday"}, weekdays[weekday]), add),
    el("div", {class: timed ? "day-body calendar-all-day" : "day-body"},
      expiriesOn(day).map(expiryMark),
      visibleBodyEvents.map(item => eventCard(item, day, now)),
      moreEvents),
    timed ? el("div", {class: "calendar-time-column" + (weekday >= 5 ? " weekend" : "")},
      calendarTimedCards(dayEvents.filter(item => !item.all_day), day, now),
      el("span", {class: "calendar-now", "aria-hidden": "true"}, "")) : null));
  }
  const monthLabels = calendarMode === "month" ?
    weekdays.map(label => el("div", {class: "month-weekday"}, label)) : [];
  grid.className = "calendar-grid calendar-" + calendarMode + (timed ? " calendar-timeline" : "");
  grid.style.setProperty("--slot-count", slotCount);
  const ruler = timed ? [
    el("div", {class: "calendar-ruler-head"}, ""),
    el("div", {class: "calendar-ruler-all-day"}, "全天"),
    el("div", {class: "calendar-time-ruler", "aria-hidden": "true"},
      Array.from({length: slotCount}, (_, index) => el("span", {}, calendarTimeLabel(index * calendarSlotMinutes)))),
  ] : [];
  grid.replaceChildren(...ruler, ...monthLabels, ...cells, ...(!timed && !events.length ? [
    el("p", {class: "calendar-empty"}, "这段时间暂无日程"),
  ] : []));
  if (timed) {
    observeCalendarAllDayFit();
    fitCalendarAllDayRow();
    updateCalendarNow(now);
    const wallTime = calendarWallTime(now);
    const minute = activeDay === wallTime.slice(0, 10) ? Math.max(480, calendarClockMinutes(wallTime) - 45) : 480;
    grid.scrollTop = rangeChanged ? grid.querySelector(".calendar-time-ruler").offsetHeight * minute / 1440 : previousScroll;
  }
  const visibleIds = new Set([...calendarCards.values()].map(item => item.local_id));
  setCalendarSelection(new Set([...pickedEvents].filter(id => visibleIds.has(id))));
}

function taskMatchesStatus(item, status) {
  const complete = item.status === "completed";
  const due = item.due_date;
  switch (status) {
    case "pending": return !complete;
    case "completed": return complete;
    case "overdue": return !complete && Boolean(due) && due < state.today;
    case "today": return !complete && due === state.today;
    case "undated": return !due;
    default: return true;
  }
}

function taskRow(item, listColors, categoryColors, selectable = false) {
  const complete = item.status === "completed";
  const recordKey = calendarSourceKey(item, "todo");
  const selectCheckbox = selectable && view === "home";
  const toggleComplete = (control = null) => action(control, async () => {
    await api("/items/" + item.local_id, "PATCH", {status: complete ? "notStarted" : "completed"});
    localSaveToast();
    await reload().catch(error => toast("已保存到本地，但刷新失败：" + error.message, "warning"));
  });
  const box = el("input", {
    type: "checkbox",
    "aria-label": selectCheckbox
      ? ("选择 " + item.title)
      : ((complete ? "取消完成 " : "完成 ") + item.title),
    disabled: selectCheckbox ? false : !writable(item),
  });
  if (selectCheckbox) {
    box.checked = todoPicked.has(item.local_id);
    box.addEventListener("click", event => {
      event.stopPropagation();
      const ids = event.shiftKey
        ? selectionRange([...todoVisibleRows.keys()], todoAnchor, item.local_id)
        : [item.local_id];
      const mode = event.shiftKey ? "add" : "toggle";
      setTodoSelection(calendarSelection(todoPicked, ids, mode));
      todoAnchor = item.local_id;
    });
  } else {
    box.checked = complete;
    box.addEventListener("change", () => action(box, async () => {
      try {
        await api("/items/" + item.local_id, "PATCH", {status: box.checked ? "completed" : "notStarted"});
      } catch (error) {
        box.checked = complete;
        throw error;
      }
      localSaveToast();
      await reload().catch(error => toast("已保存到本地，但刷新失败：" + error.message, "warning"));
    }));
  }
  const overdue = taskMatchesStatus(item, "overdue");
  const due = item.due_date ? dateLabel(item.due_date, item.due_date.slice(0, 4) !== state.today.slice(0, 4)) : "无截止日期";
  const categories = categoryColors && (item.categories || []).map(name =>
    el("span", {class: "todo-category-tag", title: name,
      style: "--category-color: " + (categoryColors.get(name) ?? categorySwatches.none)}, name));
  const notesMark = item.notes?.trim()
    ? el("span", {class: "notes-mark", "aria-label": "有备注", title: "有备注"}, "≡")
    : null;
  const title = button([el("span", {class: "outlook-todo-title-text"}, item.title), notesMark], null,
    "todo-title", {title: item.title, "aria-expanded": "false"});
  const row = el("li", {class: "todo-row outlook-list-row" + (complete ? " done" : "")}, box,
    el("div", {class: "todo-detail"}, title),
    el("div", {class: "outlook-row-meta"},
      item.container_name ? el("span", {class: "todo-list-name", title: item.container_name},
        filterDot({color: listColors.get(item.container_id) ?? "var(--sys-gray)"}), item.container_name) : null,
      categories, calendarRecordMark(recordKey),
      item.due_date ? el("time", {datetime: item.due_date, class: overdue ? "late" : ""}, due) : el("span", {}, due)));
  const inline = outlookInline(item, row, title);
  const useModal = view === "home";
  const openModal = () => openItem(item, state.today, {rejectImagePaste: true});
  const expandItem = useModal ? openModal : inline.expand;
  const editItem = useModal ? openModal : inline.edit;
  if (selectable) row.addEventListener("click", event => pickTodo(event, item.local_id));
  onRowClick(row, expandItem, editItem, view);
  row.addEventListener("contextmenu", event => {
    if (event.target.closest(".outlook-todo-detail, .inline-title-input")) return;
    if (selectable && view === "home" && !todoPicked.has(item.local_id)) {
      setTodoSelection(new Set([item.local_id]));
      todoAnchor = item.local_id;
    }
    if (selectable && todoPicked.size > 1 && todoPicked.has(item.local_id)) {
      return showContextMenu(event, todoBatchActions().filter(item => !item.disabled).map(entry =>
        ({...entry, run: () => entry.managesAction ? entry.run() : action(null, entry.run)})));
    }
    showContextMenu(event, [
      ...(useModal ? [] : [{label: "展开", run: inline.show}]),
      {label: "编辑", run: editItem, disabled: !useModal && inline.readOnly},
      {label: "复制标题", run: () => navigator.clipboard.writeText(item.title)},
      {label: complete ? "重新打开" : "标记完成", run: () => toggleComplete(), disabled: inline.readOnly},
      ...(!calendarRecord(recordKey) ? [{label: "安排到日历…", run: () => openScheduleTodos([item])}] : []),
      ...(complete || calendarRecord(recordKey)?.method === "scheduled" ? calendarRecordMenu(recordKey) : []),
      {label: "移到项目待办", disabled: !writable(item) || (complete && Boolean(state.moved?.[item.local_id])),
        children: () => moveToProjectMenuChildren([item])},
      {label: "删除", danger: true, disabled: inline.readOnly, run: async () => {
        if (!await askConfirm({title: "删除待办", message: "删除这条待办？", danger: true})) return;
        await api("/bulk", "POST", {ids: [item.local_id], action: "delete"});
        await reload();
      }},
    ]);
  });
  return row;
}


let todoPicked = new Set();
let homeTodoSelectionBound = false;
let todoAnchor;
let todoFilteredRows = [];
let todoVisibleRows = new Map();

function selectedTodoRows() {
  return todoFilteredRows.filter(item => todoPicked.has(item.local_id));
}

function todoBatchActions() {
  const selected = selectedTodoRows();
  const editable = selected.filter(writable);
  const changeStatus = async (ids, actionName) => {
    await api("/bulk", "POST", {ids, action: actionName});
    await reload();
    localSaveToast();
  };
  const pending = editable.filter(item => item.status !== "completed").map(item => item.local_id);
  const completed = editable.filter(item => item.status === "completed").map(item => item.local_id);
  const finished = selected.filter(item => item.status === "completed" &&
    calendarRecord(calendarSourceKey(item, "todo"))?.method !== "scheduled");
  const movable = selected.filter(item => item.kind === "todo" && writable(item) &&
    !(item.status === "completed" && state.moved?.[item.local_id]));
  return [
    ...(selected.some(item => !calendarRecord(calendarSourceKey(item, "todo")))
      ? [{label: "安排到日历…", managesAction: true, run: () => openScheduleTodos(selected)}] : []),
    ...(finished.length ? [{label: "加入日历…", managesAction: true, run: () =>
      openCalendarRecords(finished.map(item => calendarSourceKey(item, "todo")), selected.length - finished.length)}] : []),
    {label: "移到项目待办", disabled: !movable.length,
      children: () => moveToProjectMenuChildren(selected),
      run: () => openMoveToProject(selected)},
    ...(editable.length ? [{label: "设置截止日期…", managesAction: true, run: () => openTodoBatchDue(editable)}] : []),
    ...(editable.some(item => item.due_date)
      ? [{label: "清除截止日期", run: () => setTodoBatchDue(editable, null)}] : []),
    ...(pending.length ? [{label: "完成", run: () => changeStatus(pending, "complete")}] : []),
    ...(completed.length ? [{label: "取消完成", run: () => changeStatus(completed, "reopen")}] : []),
    {label: "更多批量操作…", run: () => openBulk(selected), disabled: !editable.length},
    {label: "取消选择", run: clearTodoSelection},
  ];
}

function clearTodoSelection() {
  todoAnchor = undefined;
  setTodoSelection(new Set());
}

function setTodoSelection(selection) {
  todoPicked = selection;
  for (const [id, row] of todoVisibleRows) {
    const picked = selection.has(id);
    row.classList.toggle("picked", picked);
    if (view === "home") {
      const box = row.querySelector('input[type="checkbox"]');
      if (box) box.checked = picked;
    }
  }
  if (view === "home" && selection.size) clearPicked();
  const toolbar = $("todo-selection");
  if (!toolbar) return;
  const show = selection.size > 0 && (view === "todo" || view === "home");
  toolbar.hidden = !show;
  toolbar.replaceChildren(...(show ? [
    el("span", {role: "status"}, "已选 " + selection.size + " 条"),
    ...todoBatchActions().filter(item => !item.disabled).map(({label, run, disabled, managesAction}) =>
      button(label, event => managesAction ? run() : action(event.currentTarget, run), "outline", {disabled: Boolean(disabled)})),
  ] : []));
}

function pickTodo(event, id) {
  if (event.altKey || getSelection()?.toString() ||
      event.target.closest("input, textarea, select, a, button:not(.todo-title)")) return;
  const append = event.ctrlKey || event.metaKey;
  const ids = event.shiftKey ? selectionRange([...todoVisibleRows.keys()], todoAnchor, id) : [id];
  const mode = event.shiftKey ? (append ? "add" : "replace") : (append ? "toggle" : "replace");
  setTodoSelection(calendarSelection(todoPicked, ids, mode));
  todoAnchor = id;
}

function bindTodoSelection(list, {home = false} = {}) {
  list.addEventListener("pointerdown", down => {
    if (down.button !== 0 || down.pointerType !== "mouse") return;
    if (down.altKey) {
      const row = down.target.closest(".outlook-list-row");
      if (row) {
        row.classList.add("board-select-text");
        window.addEventListener("pointerdown", () => row.classList.remove("board-select-text"),
          {capture: true, once: true});
      }
      return;
    }
    if (down.target.closest("input, textarea, select, button, a, .outlook-todo-detail")) return;
    const original = todoPicked;
    const marquee = el("div", {class: "task-marquee", "aria-hidden": "true"});
    const append = down.ctrlKey || down.metaKey;
    let dragging = false;
    const move = event => {
      if (event.pointerId !== down.pointerId) return;
      if (!dragging && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 5) return;
      if (!dragging) {
        dragging = true;
        getSelection()?.removeAllRanges();
        list.classList.add("marquee-active");
        document.body.append(marquee);
      }
      const left = Math.min(down.clientX, event.clientX);
      const right = Math.max(down.clientX, event.clientX);
      const top = Math.min(down.clientY, event.clientY);
      const bottom = Math.max(down.clientY, event.clientY);
      Object.assign(marquee.style, {left: left + "px", top: top + "px",
        width: (right - left) + "px", height: (bottom - top) + "px"});
      const bounds = {left, right, top, bottom};
      const hits = [...todoVisibleRows].filter(([, row]) =>
        calendarIntersects(bounds, row.getBoundingClientRect())).map(([id]) => id);
      setTodoSelection(calendarSelection(original, hits, append ? "add" : "replace"));
    };
    const end = event => {
      if (event.pointerId !== down.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      list.classList.remove("marquee-active");
      marquee.remove();
      if (!dragging) return;
      if (event.type === "pointercancel") {
        setTodoSelection(original);
        return;
      }
      const suppressClick = click => {
        click.preventDefault();
        click.stopImmediatePropagation();
      };
      window.addEventListener("click", suppressClick, {capture: true, once: true});
      setTimeout(() => window.removeEventListener("click", suppressClick, true), 0);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  });
  if (home) {
    if (!homeTodoSelectionBound) {
      homeTodoSelectionBound = true;
      document.addEventListener("click", event => {
        if (view !== "home" || !todoPicked.size || $("dialog").open || $("item-dialog").open || event.defaultPrevented ||
            event.target.closest(".home-outlook-todos, #todo-selection, button, input, select, textarea, a, label, [role=menu]")) return;
        clearTodoSelection();
      });
      document.addEventListener("keydown", event => {
        if (event.key === "Escape" && view === "home" && todoPicked.size && !$("dialog").open && !$("item-dialog").open &&
            !event.defaultPrevented && !(event.target instanceof Element && event.target.closest("input:not([type=checkbox]), textarea, select, [contenteditable=true]"))) {
          clearTodoSelection();
        }
      });
    }
    return;
  }
  document.addEventListener("click", event => {
    if (view !== "todo" || !todoPicked.size || $("dialog").open || event.defaultPrevented ||
        event.target.closest("#todo-items, #todo-pager, #todo-selection, button, input, select, textarea, a, label, [role=menu]")) return;
    clearTodoSelection();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && view === "todo" && !$("dialog").open && !event.defaultPrevented) clearTodoSelection();
  });
}

const todoQuickDraftKey = "todo-quick";
let todoQuickReveal;

function saveTodoQuickDraft(value) {
  if (value) wb.drafts.set(todoQuickDraftKey, value);
  else wb.drafts.delete(todoQuickDraftKey);
  writeStored(todoQuickDraftKey, value);
}

function todoQuickRow() {
  const targets = quickTargets("todo");
  const unavailable = !targets.length;
  const text = el("textarea", {id: "todo-quick-text", rows: 1, disabled: unavailable,
    placeholder: unavailable ? "没有可写入的待办列表" : "添加待办，回车新增",
    "aria-label": "快速添加待办"}, wb.drafts.get(todoQuickDraftKey) ?? readStored(todoQuickDraftKey, ""));
  const add = el("button", {type: "submit", class: "outline", disabled: unavailable}, "添加");
  const form = el("form", {class: "wb-add todo-quick-form"}, text, add);
  text.addEventListener("input", () => saveTodoQuickDraft(text.value));
  text.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      text.value = "";
      saveTodoQuickDraft("");
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const draft = text.value;
    if (!draft.trim() || unavailable) return;
    action(add, async () => {
      const result = await api("/quick/parse", "POST", {text: draft, kind: "todo"});
      const [row] = result.rows;
      if (result.rows.length === 1 && row.kind === "todo") {
        const selection = todoFilterState.list;
        row.container = targets.find(target => Array.isArray(selection) && selection.includes(target.id))?.id ??
          quickDefault("todo");
        const {checks} = await api("/quick/check", "POST", {rows: [row]});
        if (checks[0]?.status === "new") {
          const saved = await api("/quick/add", "POST", {rows: [row]});
          if (saved.created === 1) {
            if (text.value === draft) saveTodoQuickDraft("");
            todoQuickReveal = row;
            await reload();
            $("todo-quick-text")?.focus();
            toast("已新增 1 条待办", "success");
            return;
          }
        }
        row.targetEdited = true;
      }
      setQuickOpen(true);
      $("quick-text").value = draft;
      await showQuickResult(result);
      $("quick-text").focus();
    });
  });
  return el("li", {class: "todo-quick-row"}, form);
}

function renderTasks({rows, listColors}) {
  const sorted = rows.slice().sort((a, b) =>
    Number(a.status === "completed") - Number(b.status === "completed") ||
    (a.due_date || "9999").localeCompare(b.due_date || "9999") ||
    a.title.localeCompare(b.title, "zh-CN"));
  const pages = Math.max(1, Math.ceil(sorted.length / todoPageSize));
  if (todoQuickReveal) {
    const {title, date, container} = todoQuickReveal;
    const index = sorted.findIndex(item => item.title === title && item.due_date === date && item.container_id === container);
    if (index >= 0) todoPage = Math.floor(index / todoPageSize) + 1;
    todoQuickReveal = null;
  }
  todoPage = Math.min(todoPage, pages);
  const start = (todoPage - 1) * todoPageSize;
  const list = $("todo-items");
  const pager = $("todo-pager");
  if (!list.dataset.selectionBound) {
    bindTodoSelection(list);
    list.dataset.selectionBound = "true";
  }
  todoFilteredRows = sorted;
  todoVisibleRows = new Map(sorted.slice(start, start + todoPageSize).map(item =>
    [item.local_id, taskRow(item, listColors, null, true)]));
  if (!todoVisibleRows.has(todoAnchor)) todoAnchor = undefined;
  const previousQuick = $("todo-quick-text");
  const keepFocus = Boolean(previousQuick && document.activeElement === previousQuick);
  const quick = todoQuickRow();
  list.replaceChildren(...(todoVisibleRows.size ? todoVisibleRows.values() : [
    el("li", {class: "todo-empty"}, "没有符合筛选的待办"),
  ]), pager, quick);
  if (keepFocus) {
    const nextQuick = quick.querySelector("textarea");
    nextQuick.focus({preventScroll: true});
    nextQuick.setSelectionRange(previousQuick.selectionStart, previousQuick.selectionEnd);
  }
  setTodoSelection(pruneSelection(todoPicked, sorted.map(item => item.local_id)));
  pager.hidden = pages < 2;
  const go = offset => {
    todoPage += offset;
    renderTasks({rows, listColors});
    list.scrollIntoView({block: "nearest"});
  };
  pager.replaceChildren(
    el("span", {}, (start + 1) + "–" + Math.min(start + todoPageSize, sorted.length) + " / " + sorted.length),
    button("上一页", () => go(-1), "outline", {hidden: todoPage === 1}),
    button("下一页", () => go(1), "outline", {hidden: todoPage === pages}));
}
