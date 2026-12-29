function calendarIntersects(a, b) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function calendarSelection(current, ids, mode = "replace") {
  const next = new Set(mode === "replace" ? [] : current);
  for (const id of new Set(ids)) {
    if (mode === "toggle" && next.has(id)) next.delete(id);
    else next.add(id);
  }
  return next;
}

function selectionRange(ids, anchor, id) {
  const start = ids.indexOf(anchor);
  const end = ids.indexOf(id);
  return start < 0 || end < 0 ? [id] : ids.slice(Math.min(start, end), Math.max(start, end) + 1);
}

function pruneSelection(current, ids) {
  const allowed = new Set(ids);
  return new Set([...current].filter(id => allowed.has(id)));
}

function calendarDayOffset(from, to) {
  return (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000;
}

function calendarWritableIds(items, canWrite) {
  return [...new Set(items.filter(canWrite).map(item => item.local_id))];
}

if (typeof module !== "undefined") {
  module.exports = {calendarIntersects, calendarSelection, calendarDayOffset, calendarWritableIds, selectionRange, pruneSelection};
}

let pickedEvents = new Set();
let calendarRangeKey;
let calendarGesture;

function pickedCalendarItems() {
  return [...new Map([...calendarCards.values()]
    .filter(item => pickedEvents.has(item.local_id)).map(item => [item.local_id, item])).values()];
}

function eventOpenMenuAction(item) {
  return {label: writable(item) ? "编辑日程" : "查看日程", run: () => openItem(item)};
}

function eventMenuActions(item) {
  const disabled = !writable(item);
  const title = disabled ? "只读日程不能移动或删除" : null;
  return [
    eventOpenMenuAction(item),
    copyEventMenuItem(item),
    "-",
    {label: "移动…", run: () => openCalendarMove([item]), disabled, title},
    {label: "删除", run: () => removeCalendarEvents([item]), disabled, title, danger: true},
  ];
}

function calendarBatchActions(items) {
  const disabled = !calendarWritableIds(items, writable).length;
  return [
    {label: "移动…", run: () => openCalendarMove(items), disabled},
    {label: "删除", run: () => removeCalendarEvents(items), disabled, danger: true},
    {label: "更多批量操作…", run: () => openBulk(items), disabled},
    {label: "取消选择", run: () => setCalendarSelection(new Set())},
  ];
}

function setCalendarSelection(ids) {
  pickedEvents = ids;
  for (const [card, item] of calendarCards) {
    const selected = ids.has(item.local_id);
    card.classList.toggle("event-selected", selected);
    card.setAttribute("aria-pressed", String(selected));
  }
  const items = pickedCalendarItems();
  const bar = $("calendar-selection");
  const count = items.length;
  const readonly = count - calendarWritableIds(items, writable).length;
  bar.hidden = !count;
  bar.replaceChildren(...(count ? [
    el("strong", {role: "status"}, "已选 " + count + " 条" + (readonly ? "，其中 " + readonly + " 条只读，将跳过" : "")),
    ...calendarBatchActions(items).filter(item => !item.disabled).map(({label, run, disabled}) => button(label, run, "outline", {disabled})),
  ] : []));
}

function setCalendarDropTarget(gesture, day) {
  gesture.target?.classList.remove("calendar-drop-target");
  gesture.target = day;
  if (day) day.classList.add("calendar-drop-target");
}

function finishCalendarGesture() {
  const gesture = calendarGesture;
  calendarGesture = null;
  if (!gesture) return;
  setCalendarDropTarget(gesture, null);
  gesture.overlay?.remove();
  if (gesture.grid.hasPointerCapture(gesture.pointer)) gesture.grid.releasePointerCapture(gesture.pointer);
}

function bindCalendarSelection() {
  const grid = $("calendar-grid");
  grid.addEventListener("pointerdown", event => {
    if (event.button !== 0 || event.pointerType !== "mouse" || !event.isPrimary || busy ||
        event.target.closest(".calendar-completion")) return;
    const day = event.target.closest(".day[data-day]");
    if (!day) return;
    const card = event.target.closest(".event");
    const item = calendarCards.get(card);
    const move = Boolean(item);
    if (move && event.ctrlKey) return;
    if (!move && event.target.closest("button")) return;
    if (move && !writable(item)) return;
    const items = move && pickedEvents.has(item.local_id) ? pickedCalendarItems() : [item];
    const minute = card?.dataset.minute;
    const timeColumn = card?.closest(".calendar-time-column");
    const ids = move ? calendarWritableIds(minute === undefined ? items : items.filter(entry => !entry.all_day), writable) : [];
    if (move && !ids.length) return;
    calendarGesture = {grid, pointer: event.pointerId, x: event.clientX, y: event.clientY,
      originDay: day.dataset.day, move, ids, append: event.ctrlKey, target: null,
      minute, grabMinutes: timeColumn ? (event.clientY - card.getBoundingClientRect().top) * 1440 /
        timeColumn.getBoundingClientRect().height : 0};
  });
  grid.addEventListener("dragstart", event => {
    if (calendarGesture) event.preventDefault();
  });
  window.addEventListener("pointermove", event => {
    const gesture = calendarGesture;
    if (!gesture || event.pointerId !== gesture.pointer) return;
    if (!(event.buttons & 1)) {
      finishCalendarGesture();
      return;
    }
    const x = event.clientX;
    const y = event.clientY;
    if (!gesture.overlay) {
      if (Math.hypot(x - gesture.x, y - gesture.y) <= 5) return;
      gesture.overlay = el("div", {class: gesture.move ? "calendar-drop-label" : "calendar-marquee"});
      document.body.append(gesture.overlay);
      grid.setPointerCapture(event.pointerId);
      window.getSelection()?.removeAllRanges();
    }
    if (gesture.move) {
      const day = document.elementFromPoint(x, y)?.closest(".day[data-day]");
      const timed = gesture.minute !== undefined;
      const column = day && document.elementFromPoint(x, y)?.closest(".calendar-time-column");
      setCalendarDropTarget(gesture, day && grid.contains(day) && (!timed || column) ? timed ? column : day : null);
      gesture.destination = gesture.target ? day.dataset.day : null;
      gesture.dropMinute = timed && column ? calendarTimeAt(column, y, gesture.grabMinutes) : null;
      gesture.overlay.hidden = !gesture.target;
      gesture.overlay.textContent = gesture.target ? "移动 " + gesture.ids.length + " 条到 " + dateLabel(gesture.destination) +
        (gesture.dropMinute === null ? "" : " " + calendarTimeLabel(gesture.dropMinute)) : "";
      Object.assign(gesture.overlay.style, {left: x + 12 + "px", top: y + 12 + "px"});
      return;
    }
    const rect = {left: Math.min(x, gesture.x), right: Math.max(x, gesture.x),
      top: Math.min(y, gesture.y), bottom: Math.max(y, gesture.y)};
    gesture.rect = rect;
    Object.assign(gesture.overlay.style, {left: rect.left + "px", top: rect.top + "px",
      width: rect.right - rect.left + "px", height: rect.bottom - rect.top + "px"});
  });
  window.addEventListener("pointerup", event => {
    const gesture = calendarGesture;
    if (!gesture || event.pointerId !== gesture.pointer) return;
    const destination = gesture.destination;
    finishCalendarGesture();
    if (!gesture.overlay) {
      if (!gesture.move && !gesture.append && grid.contains(event.target)) setCalendarSelection(new Set());
      return;
    }
    if (gesture.move) {
      if (!destination) return;
      const days = calendarDayOffset(gesture.originDay, destination);
      const timed = gesture.minute !== undefined;
      const offset = timed ? days * 1440 + gesture.dropMinute - Number(gesture.minute) : days;
      if (offset) action(null, () => saveCalendarBatch(gesture.ids, timed ? "minutes" : "days", {value: offset}, "移动"));
      return;
    }
    const ids = [...calendarCards].filter(([card]) => calendarIntersects(gesture.rect, card.getBoundingClientRect()))
      .map(([, item]) => item.local_id);
    setCalendarSelection(calendarSelection(pickedEvents, ids, gesture.append ? "add" : "replace"));
  });
  grid.addEventListener("lostpointercapture", finishCalendarGesture);
  window.addEventListener("pointercancel", event => {
    if (event.pointerId === calendarGesture?.pointer) finishCalendarGesture();
  });
  window.addEventListener("blur", finishCalendarGesture);
  document.addEventListener("keydown", event => {
    if (view !== "calendar" || event.defaultPrevented || document.querySelector("dialog:modal, .context-menu")) return;
    if (event.key === "Escape") {
      if (!calendarGesture && !pickedEvents.size) return;
      finishCalendarGesture();
      setCalendarSelection(new Set());
    } else if (event.target.closest("input, textarea, select, [contenteditable]")) {
      return;
    } else if (event.ctrlKey && event.key.toLowerCase() === "a") {
      setCalendarSelection(calendarSelection([], [...calendarCards.values()].map(item => item.local_id)));
    } else if (event.key === "Delete") {
      const item = calendarCards.get(event.target.closest(".event"));
      if (!pickedEvents.size && !item) return;
      removeCalendarEvents(pickedEvents.size ? pickedCalendarItems() : [item]);
    } else return;
    event.preventDefault();
  });
}

async function saveCalendarBatch(ids, name, payload, verb, modal = null) {
  const {changed} = await api("/bulk", "POST", {ids, action: name, ...payload});
  modal?.close();
  setCalendarSelection(new Set());
  const undo = changed ? button("撤销", event => action(event.currentTarget, undoLocalEdit)) : null;
  const refreshError = await reload().then(() => "", error => "，刷新失败：" + error.message);
  const suffix = verb === "删除" && changed ? "，可撤销" : "";
  toast("已" + verb + " " + changed + " 条" + suffix + refreshError, refreshError ? "warning" : "success", undo);
}

function openCalendarMove(items) {
  const ids = calendarWritableIds(items, writable);
  if (!ids.length || busy) return;
  const writableItems = items.filter(writable);
  const earliest = writableItems.map(item => item.start_at.slice(0, 10)).sort()[0];
  const timedIds = calendarWritableIds(writableItems.filter(item => !item.all_day), writable);
  const picker = select([["days", "平移天数"], ["minutes", "平移分钟（仅非全天）"], ["date", "移到某一天（保持时间）"]], "days");
  picker.querySelector('[value="minutes"]').disabled = !timedIds.length;
  const amount = input("number", 1, {required: true, step: "1", min: "-100000", max: "100000"});
  const date = input("date", earliest, {required: true});
  const amountField = field("偏移量（正数后移，负数前移）", amount);
  const dateField = field("最早一条日程的目标日期", date);
  const submit = el("button", {type: "submit", class: "primary"}, "移动");
  const form = el("form", {class: "stack"}, field("移动方式", picker), amountField, dateField,
    el("div", {class: "form-actions"}, submit));
  function updateFields() {
    amountField.hidden = amount.disabled = picker.value === "date";
    dateField.hidden = date.disabled = picker.value !== "date";
  }
  picker.addEventListener("change", updateFields);
  updateFields();
  form.addEventListener("submit", event => {
    event.preventDefault();
    const mode = picker.value;
    const value = mode === "date" ? calendarDayOffset(earliest, date.value) : Number(amount.value);
    action(submit, () => saveCalendarBatch(mode === "minutes" ? timedIds : ids,
      mode === "date" ? "days" : mode, {value}, "移动", $("dialog")), dialogError);
  });
  dialog("移动日程 · " + ids.length + " 条", form);
}

async function removeCalendarEvents(items) {
  const ids = calendarWritableIds(items, writable);
  if (!ids.length || busy) return;
  const title = items.length === 1 ? "删除日程「" + items[0].title + "」？" : "删除 " + ids.length + " 条日程";
  let confirmation;
  if (ids.length > 10) {
    confirmation = await askText({title, label: "请输入「删除」确认", placeholder: "删除", confirmLabel: "删除"});
    if (confirmation === null) return;
    if (confirmation.trim() !== "删除") return toast("请输入「删除」确认", "warning");
  } else if (!await askConfirm({title, message: "日程将移至本地回收站。", confirmLabel: "删除", danger: true})) return;
  await action(null, () => saveCalendarBatch(ids, "delete", {confirmation: confirmation?.trim()}, "删除"));
}
