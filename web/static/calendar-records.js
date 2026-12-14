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

function calendarEventInputs(values) {
  const title = el("input", {value: values.title, required: ""});
  const notes = el("textarea", {rows: 3}, values.notes);
  const allDay = el("input", {type: "checkbox"});
  allDay.checked = values.all_day;
  const compact = (value, dateOnly) => value.slice(2, dateOnly ? 10 : 16).replace(/[-T:]/g, "");
  const inputs = [values.start_at, values.end_at].map(value => el("input", {
    value: compact(value, allDay.checked), inputmode: "numeric", required: "",
  }));
  const updateTimeFormat = () => {
    inputs.forEach(input => {
      input.placeholder = allDay.checked ? "261111" : "2611110130";
      if (allDay.checked && /^\d{10}$/.test(input.value)) input.value = input.value.slice(0, 6);
      if (!allDay.checked && /^\d{6}$/.test(input.value)) input.value += "0000";
    });
  };
  allDay.addEventListener("change", updateTimeFormat);
  updateTimeFormat();
  const location = el("input", {value: values.location || ""});
  const calendars = options("event").filter(entry => entry.writable !== false);
  const calendar = el("select", {}, ...(calendars.length ? calendars : [{id: "", name: "默认日历"}])
    .map(entry => el("option", {value: entry.id}, entry.name)));
  const preferred = values.container_id ?? localStorage.getItem("wb-record-calendar");
  calendar.value = calendars.find(entry => entry.id === preferred)?.id ||
    calendars.find(entry => entry.default)?.id || calendars[0]?.id || "";
  calendar.addEventListener("change", () => localStorage.setItem("wb-record-calendar", calendar.value));
  const time = (input, label) => {
    const raw = input.value.trim();
    return readShortDate(raw, label, {dateOnly: allDay.checked});
  };
  return {
    node: el("fieldset", {class: "calendar-record-fields"},
      field("标题", title), el("label", {class: "check"}, allDay, "全天"),
      field("开始", inputs[0]), field("结束", inputs[1]), field("日历", calendar), field("地点", location), field("备注", notes)),
    read() {
      if (!title.value.trim()) throw new Error("请填写标题");
      return {title: title.value, notes: notes.value, location: location.value, all_day: allDay.checked,
        start_at: time(inputs[0], "开始"), end_at: time(inputs[1], "结束"), container_id: calendar.value};
    },
  };
}

function calendarMergeInputs(entries, target) {
  const search = el("input", {type: "search", "aria-label": "搜索日程", placeholder: "搜索最近 30 天的日程"});
  const events = el("div", {class: "calendar-merge-events", role: "radiogroup", "aria-label": "已有日程"});
  const calendarById = new Map(options("event").map(entry => [entry.id, entry]));

  const days = entries.map(entry => Date.parse((entry.completed || state.today).slice(0, 10)));
  const dayMs = 86400000;
  let selected = target;
  const update = () => {
    const query = search.value.trim().toLowerCase();
    const matches = state.items.filter(item => {
      if (item.kind !== "event" || !writable(item) || calendarById.get(item.container_id)?.writable === false) return false;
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
  let sequence = 0;
  const setMode = async mode => {
    const revision = ++sequence;
    read = null;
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
    content.replaceChildren(...editors.map(editor => editor.node));
    read = () => operations.map((op, index) => ({...op, values: editors[index].read()}));
  };
  await setMode(initialMode);
  return {node, read() {
    if (!read) throw new Error("日程草稿正在加载");
    return read();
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
    const save = button("确认安排", event => action(event.currentTarget, () => {
      const entries = operations.map((op, index) => {
        const values = editors[index].read();
        if (values.all_day && values.start_at === values.end_at) {
          values.end_at = step(values.start_at.slice(0, 10), 1);
        }
        return {...op, values};
      });
      localStorage.setItem("wb-record-calendar", entries.at(-1).values.container_id);
      return writeCalendarOperations(entries);
    }, dialogError), "primary");
    dialog("安排到日历",
      ...(items.length > keys.length ? [notice("已跳过 " + (items.length - keys.length) + " 条有关联日程的待办")] : []),
      el("div", {class: "calendar-record-inputs"}, editors.map(editor => editor.node)),
      el("div", {class: "form-actions"}, button("取消", () => $("dialog").close()), save));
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
      inputArea.replaceChildren();
      if (!selected.size) return;
      const next = await calendarOperationEditor(entries.filter(entry => selected.has(entry.source)));
      if (revision !== generation) return;
      editor = next;
      inputArea.replaceChildren(editor.node);
      confirm.disabled = false;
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
