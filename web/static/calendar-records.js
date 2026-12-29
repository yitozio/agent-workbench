function calendarSourceKey(item, kind) {
  return kind === "task" ? "task:" + item.project_id + "/" + item.id : "todo:" + item.local_id;
}

function calendarRecord(key) {
  const record = state?.calendar_records?.[key];
  return record?.event_id ? record : null;
}

function calendarRecordMark(key) {
  const record = calendarRecord(key);
  if (!record) return null;
  const start = record.start_at;
  const [, month, day] = start.slice(0, 10).split("-").map(Number);
  const when = month + "/" + day + (record.all_day ? " 全天" : " " + start.slice(11, 16));
  return el("span", {class: "todo-category-tag calendar-record-mark",
    title: record.title + " · " + when}, record.method === "scheduled" ? "已排入 " + when : "已记入");
}

function calendarRecordMenu(key) {
  const record = calendarRecord(key);
  const event = record && state.items.find(item => item.local_id === record.event_id);
  const scheduled = record?.method === "scheduled";
  return [
    ...(scheduled ? [] : [{label: "加入日历…", run: () => openCalendarRecords([key])}]),
    ...(event ? [
      {label: "打开日程", run: () => openItem(event)},
      {label: scheduled ? "取消安排" : "取消标记", run: () => action(null, async () => {
        await api("/calendar-records/remove", "POST", {source: key});
        await reload();
        toast(scheduled ? "已取消安排，日程仍保留" : "已取消日历标记");
      })},
    ] : []),
  ];
}

const calendarRecordHiddenKey = "calendar-hidden-groups";

function recordHiddenCalendars() {
  if (typeof getHiddenCalendars === "function") return getHiddenCalendars();
  let raw = [];
  try {
    if (typeof readStored === "function") raw = readStored(calendarRecordHiddenKey, []);
    else {
      const stored = typeof localStorage !== "undefined" ? localStorage.getItem(calendarRecordHiddenKey) : null;
      raw = stored ? JSON.parse(stored) : [];
    }
  } catch { raw = []; }
  return new Set(Array.isArray(raw) ? raw : []);
}

function recordCalendarChoices(entries, hidden = recordHiddenCalendars()) {
  return entries.filter(entry => entry && entry.writable !== false && !hidden.has(entry.id));
}

function recordCalendarEmptyReason(entries, hidden = recordHiddenCalendars()) {
  const total = entries.filter(Boolean);
  if (!total.length) return "暂无可写入的日历，请先拉取 Outlook 日历";
  const writable = total.filter(entry => entry.writable !== false);
  if (!writable.length) return "没有可写入的日历（均为只读）";
  if (writable.every(entry => hidden.has(entry.id))) {
    return "可写入的日历均已隐藏，请在日历侧栏点击「管理」显示";
  }
  return "没有可见且可写的日历";
}

function preferredRecordCalendar(choices, preferredIds = []) {
  for (const id of preferredIds) {
    const match = choices.find(entry => entry.id === id);
    if (match) return match;
  }
  return choices.find(entry => entry.default) || choices[0] || null;
}

function recordAllDayEndDate(startAt, endAt) {
  const startDay = startAt?.slice(0, 10) || "";
  const endDay = endAt?.slice(0, 10) || startDay;
  if (!startDay || !endDay || endDay <= startDay) return startDay || endDay;
  const previous = step(endDay, -1);
  return previous < startDay ? startDay : previous;
}

function recordEventValues({startDate, startTime, endDate, endTime, allDay}) {
  const validDate = raw => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw || "")) return false;
    const iso = raw + "T00:00";
    const parsed = new Date(iso + ":00Z");
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 16) === iso;
  };
  const validTime = raw => /^([01]\d|2[0-3]):[0-5]\d$/.test(raw || "");
  if (!validDate(startDate)) throw new Error("请选择有效的开始日期");
  if (!validDate(endDate)) throw new Error("请选择有效的结束日期");
  if (allDay) {
    if (endDate < startDate) throw new Error("结束日期不能早于开始日期");
    return {start_at: startDate + "T00:00", end_at: step(endDate, 1) + "T00:00"};
  }
  if (!validTime(startTime)) throw new Error("请填写有效的开始时间");
  if (!validTime(endTime)) throw new Error("请填写有效的结束时间");
  const start_at = startDate + "T" + startTime;
  const end_at = endDate + "T" + endTime;
  if (end_at <= start_at) throw new Error("结束时间必须晚于开始时间");
  return {start_at, end_at};
}

function recordCalendarColors(entries) {
  const colors = new Map();
  for (const entry of entries) {
    const existing = typeof calendarColors !== "undefined" && calendarColors ? calendarColors.get(entry.id) : null;
    if (existing) colors.set(entry.id, existing);
  }
  const missing = entries.filter(entry => !colors.has(entry.id));
  if (missing.length && typeof assignCalendarColors === "function") {
    for (const [id, color] of assignCalendarColors(new Map(missing.map(entry => [entry.id, entry])))) {
      colors.set(id, color);
    }
  }
  for (const entry of entries) if (!colors.has(entry.id)) colors.set(entry.id, "#64748b");
  return colors;
}

function recordCalendarPicker(selectNode, entries, colors) {
  const label = entry => [
    el("span", {class: "calendar-record-swatch", style: "background-color: " + colors.get(entry.id), "aria-hidden": "true"}),
    el("span", {class: "calendar-record-calendar-name"}, entry.name),
  ];
  const popup = el("div", {class: "calendar-record-calendar-options", popover: "auto", role: "listbox", "aria-label": "选择日历"});
  const trigger = button("", () => {}, "outline calendar-record-calendar-trigger", {
    "aria-haspopup": "listbox", "aria-expanded": "false",
  });
  const choices = entries.map(entry => button(label(entry), () => {
    selectNode.value = entry.id;
    selectNode.dispatchEvent(new Event("change", {bubbles: true}));
    update();
    popup.hidePopover();
    trigger.focus();
  }, "calendar-record-calendar-option", {role: "option", tabindex: "-1"}));
  function update() {
    const index = entries.findIndex(entry => entry.id === selectNode.value);
    const entry = entries[index] || entries[0];
    if (!entry) return;
    trigger.replaceChildren(...label(entry),
      el("span", {class: "calendar-record-calendar-caret", "aria-hidden": "true"}, "▾"));
    trigger.setAttribute("aria-label", "日历：" + entry.name);
    choices.forEach((choice, choiceIndex) => choice.setAttribute("aria-selected", String(choiceIndex === index)));
  }
  function open(direction = 1) {
    if (!entries.length) return;
    const rect = trigger.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom;
    const above = rect.top;
    const upward = below < 200 && above > below;
    popup.style.left = rect.left + "px";
    popup.style.width = rect.width + "px";
    popup.style.maxHeight = Math.min(260, Math.max(120, (upward ? above : below) - 8)) + "px";
    popup.style.top = upward ? "auto" : rect.bottom + 4 + "px";
    popup.style.bottom = upward ? window.innerHeight - rect.top + 4 + "px" : "auto";
    popup.showPopover();
    trigger.setAttribute("aria-expanded", "true");
    const index = entries.findIndex(entry => entry.id === selectNode.value);
    const focused = choices[index >= 0 ? index : direction === 1 ? 0 : choices.length - 1];
    focused?.focus();
  }
  trigger.addEventListener("click", () => {
    if (popup.matches(":popover-open")) popup.hidePopover();
    else open();
  });
  trigger.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowDown" ? 1 : -1);
  });
  popup.addEventListener("toggle", event => trigger.setAttribute("aria-expanded", String(event.newState === "open")));
  popup.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      popup.hidePopover();
      trigger.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const current = choices.indexOf(document.activeElement);
      const direction = event.key === "ArrowDown" ? 1 : -1;
      choices[(current + direction + choices.length) % choices.length]?.focus();
    }
  });
  popup.append(...choices);
  update();
  return el("div", {class: "calendar-record-calendar-picker"}, trigger, popup);
}

function calendarEventInputs(values) {
  const title = input("text", values.title || "", {required: "", "aria-label": "标题"});
  const notes = el("textarea", {rows: 3, "aria-label": "备注"}, values.notes || "");
  const location = input("text", values.location || "", {"aria-label": "地点"});
  const allDay = el("input", {type: "checkbox"});
  allDay.checked = Boolean(values.all_day);
  const allCalendars = options("event");
  const calendars = recordCalendarChoices(allCalendars);
  const unavailable = calendars.length ? "" : recordCalendarEmptyReason(allCalendars);
  let remembered = null;
  try { remembered = localStorage.getItem("wb-record-calendar"); } catch { /* ignore */ }
  const startDay = values.start_at?.slice(0, 10) || state?.today || "";
  const endDay = allDay.checked ? recordAllDayEndDate(values.start_at, values.end_at)
    : values.end_at?.slice(0, 10) || startDay;
  const timePart = (value, fallback) => value?.slice(11, 16) || fallback;
  const startTime = allDay.checked ? "09:00" : timePart(values.start_at, "09:00");
  const endTime = allDay.checked ? "10:00" : timePart(values.end_at, "10:00");
  const whenPair = (label, dateValue, timeValue) => {
    const date = input("date", dateValue, {"aria-label": label + "日期", required: ""});
    const time = input("time", timeValue, {"aria-label": label + "时间", required: ""});
    return {date, time, label, row: el("div", {class: "field calendar-record-when"},
      el("span", {}, label), el("div", {class: "calendar-record-when-inputs"}, date, time))};
  };
  const start = whenPair("开始", startDay, startTime);
  const end = whenPair("结束", endDay, endTime);
  const syncAllDay = () => {
    start.time.hidden = end.time.hidden = allDay.checked;
    start.time.required = end.time.required = !allDay.checked;
  };
  allDay.addEventListener("change", () => {
    if (allDay.checked && start.date.value && end.date.value && end.date.value < start.date.value) {
      end.date.value = start.date.value;
    }
    syncAllDay();
  });
  syncAllDay();
  const calendar = el("select", {hidden: "", "aria-label": "日历"},
    ...calendars.map(entry => el("option", {value: entry.id}, entry.name)));
  calendar.value = preferredRecordCalendar(calendars, [values.container_id, remembered])?.id ?? "";
  calendar.addEventListener("change", () => {
    try { localStorage.setItem("wb-record-calendar", calendar.value); } catch { /* ignore */ }
  });
  const calendarPicker = calendars.length ? recordCalendarPicker(calendar, calendars, recordCalendarColors(calendars)) : null;
  const calendarField = calendarPicker
    ? el("div", {class: "field calendar-record-calendar-field"},
      el("span", {}, "日历"), el("div", {class: "calendar-record-calendar-control"}, calendarPicker, calendar))
    : null;
  const reason = unavailable ? notice(unavailable, "alert") : null;
  return {
    node: el("fieldset", {class: "calendar-record-fields" + (unavailable ? " calendar-record-unavailable" : "")},
      reason, field("标题", title), el("label", {class: "check"}, allDay, "全天"),
      start.row, end.row, calendarField, field("地点", location), field("备注", notes)),
    unavailable,
    read() {
      if (unavailable) throw new Error(unavailable);
      if (!title.value.trim()) throw new Error("请填写标题");
      if (!calendar.value) throw new Error("请选择日历");
      const range = recordEventValues({
        startDate: start.date.value, startTime: start.time.value,
        endDate: end.date.value, endTime: end.time.value, allDay: allDay.checked,
      });
      return {title: title.value, notes: notes.value, location: location.value,
        all_day: allDay.checked, ...range, container_id: calendar.value};
    },
  };
}

function calendarMergeInputs(entries, target) {
  const search = el("input", {type: "search", "aria-label": "搜索日程", placeholder: "搜索最近 30 天的日程"});
  const events = el("div", {class: "calendar-merge-events", role: "radiogroup", "aria-label": "已有日程"});
  const calendarById = new Map(options("event").map(entry => [entry.id, entry]));
  const hidden = recordHiddenCalendars();

  const days = entries.map(entry => Date.parse((entry.completed || state.today).slice(0, 10)));
  const dayMs = 86400000;
  let selected = target;
  const update = () => {
    const query = search.value.trim().toLowerCase();
    const matches = state.items.filter(item => {
      if (item.kind !== "event" || !writable(item) || calendarById.get(item.container_id)?.writable === false ||
          hidden.has(item.container_id)) return false;
      const day = Date.parse(item.start_at.slice(0, 10));
      if (item.local_id === target && !query) return true;
      return query ? Math.abs(day - Date.parse(state.today)) <= 30 * dayMs && item.title.toLowerCase().includes(query) :
        days.some(date => Math.abs(date - day) <= dayMs);
    }).sort((a, b) => a.start_at.localeCompare(b.start_at) || a.title.localeCompare(b.title));
    events.replaceChildren(...matches.map(item => {
      const input = el("input", {type: "radio", name: "calendar-record-target", value: item.local_id});
      input.checked = item.local_id === selected;
      input.addEventListener("change", () => { selected = item.local_id; });
      return el("label", {class: "calendar-merge-option"}, input,
        filterDot({color: eventCalendarColor(item)}),
        item.start_at.slice(0, 10) + " " + formatTime(item), el("strong", {}, item.title));
    }), ...(matches.length ? [] : [notice("此范围内没有可写日程")]));
    if (!matches.some(item => item.local_id === selected)) selected = undefined;
  };
  search.addEventListener("input", update);
  update();
  return {
    node: el("div", {}, search, events),
    read() {
      if (!selected) throw new Error("请选择要并入的日程");
      return selected;
    },
  };
}

const calendarRecordModes = [["create", "每条新建一条日程"], ["combine", "合成一条日程"], ["merge", "并入已有日程"]];

async function calendarOperationEditor(entries, initialMode = "create", initialOperation = null) {
  const node = el("div", {class: "calendar-record-editor"});
  const tabs = el("div", {class: "calendar-record-modes", role: "group", "aria-label": "写入方式"});
  const content = el("div", {class: "calendar-record-inputs"});
  node.append(tabs, content);
  const keys = entries.map(entry => entry.source);
  let read;
  let unavailable = "";
  let sequence = 0;
  const setMode = async mode => {
    const revision = ++sequence;
    read = null;
    unavailable = "";
    tabs.replaceChildren(...calendarRecordModes.filter(([type]) => type !== "combine" || keys.length > 1)
      .map(([type, label]) => button(label, () => setMode(type).catch(dialogError),
        mode === type ? "primary" : "outline", {"aria-pressed": String(mode === type)})));
    if (mode === "merge") {
      const target = calendarMergeInputs(entries, initialOperation?.event_id);
      content.replaceChildren(target.node);
      read = () => [{mode, sources: keys, event_id: target.read()}];
      return;
    }
    const operations = mode === "combine" ? [{mode, sources: keys}] :
      keys.map(key => ({mode, sources: [key]}));
    content.replaceChildren(notice("正在生成日程草稿…"));
    const {defaults} = await api("/calendar-records/defaults", "POST", {operations});
    if (revision !== sequence) return;
    const editors = defaults.map(values => calendarEventInputs({
      ...values, ...(initialOperation?.mode === mode ? initialOperation.values : null),
    }));
    unavailable = editors.find(editor => editor.unavailable)?.unavailable || "";
    content.replaceChildren(...editors.map(editor => editor.node));
    read = () => operations.map((op, index) => ({...op, values: editors[index].read()}));
  };
  await setMode(initialMode);
  return {node, read() {
    if (!read) throw new Error("日程草稿正在加载");
    return read();
  }, get unavailable() {
    return unavailable;
  }};
}

async function writeCalendarOperations(operations, {replace_existing = true, keepOpen = false} = {}) {
  const result = await api("/calendar-records/apply", "POST", {operations, replace_existing});
  if (!keepOpen) $("dialog").close();
  toast("已写入本地日历 " + result.changed + " 条，需推送到 Outlook", "success");
  await reload().catch(error => toast("已写入本地日历，但刷新失败：" + error.message, "warning"));
}

function openScheduleTodos(items) {
  return action(null, async () => {
    const keys = items.map(item => calendarSourceKey(item, "todo")).filter(key => !calendarRecord(key));
    if (!keys.length) return;
    const operations = keys.map(key => ({mode: "schedule", sources: [key]}));
    const {defaults} = await api("/calendar-records/defaults", "POST", {operations});
    const editors = defaults.map(values => calendarEventInputs(values));
    const blocked = editors.find(editor => editor.unavailable)?.unavailable || "";
    const save = button("确认安排", event => action(event.currentTarget, () => {
      const entries = operations.map((op, index) => ({...op, values: editors[index].read()}));
      localStorage.setItem("wb-record-calendar", entries.at(-1).values.container_id);
      return writeCalendarOperations(entries);
    }, dialogError), "primary", {disabled: Boolean(blocked)});
    if (blocked) save.title = blocked;
    dialog("安排到日历",
      ...(items.length > keys.length ? [notice("已跳过 " + (items.length - keys.length) + " 条有关联日程的待办")] : []),
      el("div", {class: "calendar-record-inputs"}, editors.map(editor => editor.node)),
      el("div", {class: "form-actions editor-actions"}, button("取消", () => $("dialog").close()), save));
  });
}

function openCalendarRecords(keys, skipped = 0) {
  return action(null, async () => {
    const {records, sources} = await api("/calendar-records");
    const entries = keys.map(key => sources[key]).filter(Boolean);
    if (!entries.length) throw new Error("请选择已完成的事项");
    skipped += keys.length - entries.length;
    const selected = new Set(entries.filter(entry => !records[entry.source]?.event_id).map(entry => entry.source));
    const inputArea = el("div", {});
    const confirm = button("确认写入", event => action(event.currentTarget,
      () => writeCalendarOperations(editor.read()), dialogError), "primary");
    let editor;
    let generation = 0;
    const update = async () => {
      const revision = ++generation;
      confirm.disabled = true;
      confirm.removeAttribute("title");
      inputArea.replaceChildren();
      if (!selected.size) return;
      const next = await calendarOperationEditor(entries.filter(entry => selected.has(entry.source)));
      if (revision !== generation) return;
      editor = next;
      inputArea.replaceChildren(editor.node);
      confirm.disabled = Boolean(editor.unavailable);
      if (editor.unavailable) confirm.title = editor.unavailable;
    };
    const rows = entries.map(entry => {
      const record = records[entry.source];
      const box = el("input", {type: "checkbox"});
      box.checked = selected.has(entry.source);
      box.addEventListener("change", () => {
        if (box.checked) selected.add(entry.source);
        else selected.delete(entry.source);
        update().catch(dialogError);
      });
      return el("label", {class: "calendar-record-choice"}, box, entry.title,
        record?.event_id ? el("small", {}, "已记入：" + record.title) : null);
    });
    dialog("加入日历", skipped ? notice("已跳过 " + skipped + " 条未完成事项") : el("span", {hidden: ""}),
      el("div", {class: "calendar-record-sources"}, rows), inputArea,
      el("div", {class: "form-actions"}, button("取消", () => $("dialog").close()), confirm));
    await update();
  });
}
