const suggestionGroups = [["merge", "并入已有"], ["combine", "合成"], ["create", "新建"], ["skip", "待补充"]];
let suggestionRefresh = 0;
let suggestionCount = 0;

function suggestionEntryLabel() {
  return ["整理到日历", ...(suggestionCount ? [el("span", {class: "calendar-suggest-count"}, suggestionCount)] : [])];
}

// The board's entry lives in its sticky toolbar, which is redrawn with the board, so it is built here with the last count.
function calendarSuggestButton(id) {
  const node = button(suggestionEntryLabel(), () => openCalendarSuggestions(node), "outline calendar-suggest-entry", {id});
  return node;
}

function paintSuggestionCount(count) {
  suggestionCount = count;
  for (const node of document.querySelectorAll(".calendar-suggest-entry")) {
    node.replaceChildren(...suggestionEntryLabel());
  }
}

async function refreshSuggestionCount() {
  if (!["todo", "board"].includes(view)) return;
  const revision = ++suggestionRefresh;
  try {
    const {count} = await api("/calendar-records/suggestions");
    if (revision === suggestionRefresh) paintSuggestionCount(count);
  } catch {
    if (revision === suggestionRefresh) paintSuggestionCount(0);
  }
}

function suggestionDescription(operation, targets) {
  const label = suggestionGroups.find(([mode]) => mode === operation.mode)[1];
  if (operation.mode === "merge") {
    const target = targets.get(operation.event_id);
    return target ? target.title + " · " + target.start_at.slice(0, 10) : "已有日程";
  }
  const values = operation.values;
  return label + " · " + values.start_at.slice(0, 10) + (values.all_day ? " 全天" :
    " " + values.start_at.slice(11, 16) + "–" + values.end_at.slice(11, 16));
}

function openCalendarSuggestions(control) {
  return action(control, async () => {
    const panel = el("div", {class: "calendar-suggest-panel ios-sheet-body"});
    const enabled = new Map();
    const edits = new Map();
    const count = el("span", {role: "status"}, "");
    const days = select([7, 14, 30, 60, 90].map(day => [String(day), "最近 " + day + " 天"]), "14");
    const allCalendars = options("event");
    const calendars = recordCalendarChoices(allCalendars);
    const calendarUnavailable = calendars.length ? "" : recordCalendarEmptyReason(allCalendars);
    let rememberedCalendar = null;
    try { rememberedCalendar = localStorage.getItem("wb-suggest-calendar"); } catch { /* ignore */ }
    const calendar = select(calendars.map(({id, name}) => [id, name]),
      preferredRecordCalendar(calendars, [rememberedCalendar])?.id ?? "", {"aria-label": "写入到"});
    const calendarPicker = calendars.length ? recordCalendarPicker(calendar, calendars, recordCalendarColors(calendars)) : null;
    const summary = el("div", {class: "ios-row-sub calendar-suggest-summary"});
    const sourcesLabel = row => row.entries.map(entry =>
      [entry.title, entry.project_name || entry.label, entry.completed].filter(Boolean).join(" · ")).join("\n");
    let anchor;
    const events = new Map(state.items.filter(item => item.kind === "event").map(item => [item.local_id, item]));
    let data;
    let editing;
    const write = button("写入日历（0）", event => action(event.currentTarget, async () => {
      await writeCalendarOperations(selectedOperations(), {replace_existing: false, keepOpen: true});
      enabled.clear();
      anchor = undefined;
      await fetchSuggestions();
    }, dialogError), "primary");

    function rowKey(row) {
      return JSON.stringify(row.entries.map(entry => entry.source));
    }
    function operationsFor(row) {
      const operations = edits.get(rowKey(row)) || (row.operation ? [row.operation] : []);
      return operations.map(op => op.mode === "merge" ? op : {
        ...op, values: {...op.values, container_id: op.values?.container_id ?? calendar.value},
      });
    }
    function operationsBlocked(operations) {
      return Boolean(calendarUnavailable) && operations.some(op => op.mode !== "merge");
    }
    function selectedOperations() {
      return Object.values(data.groups).flat().filter(row => enabled.get(rowKey(row)) === true)
        .flatMap(operationsFor);
    }
    function updateWrite() {
      const operations = selectedOperations();
      const selected = operations.reduce((total, op) => total + op.sources.length, 0);
      const creates = operations.filter(op => op.mode !== "merge").length;
      const rows = Object.values(data.groups).flat().filter(row => enabled.get(rowKey(row)));
      const targets = operations.map(op => op.mode === "merge" ? events.get(op.event_id) : op.values).filter(Boolean);
      const dates = targets.flatMap(values => [values.start_at, values.end_at]).filter(Boolean).sort();
      const names = [...new Set(targets.map(values =>
        calendars.find(entry => entry.id === values.container_id)?.name || values.container_name || "默认日历"))];
      count.textContent = "已选 " + selected + " 条";
      summary.textContent = operations.length ? [
        rows.length + " 条建议 · 新建 " + creates + " 个 · 并入 " + (operations.length - creates) + " 个",
        dates.length ? dates[0] + " – " + dates.at(-1) : "",
        names.join("、"),
        rows.length === 1 ? targets.map(values => [values.title, values.location, values.notes].filter(Boolean).join(" · ")).join("\n") +
          "\n" + sourcesLabel(rows[0]) : "",
      ].filter(Boolean).join("\n") : "";
      write.textContent = "写入日历（" + selected + "）";
      write.disabled = !operations.length || Boolean(editing) || operationsBlocked(operations);
      if (operationsBlocked(operations)) write.title = calendarUnavailable;
      else write.removeAttribute("title");
    }
    async function fetchSuggestions() {
      data = await api("/calendar-records/suggestions?days=" + days.value);
      if (days.value === "14") {
        ++suggestionRefresh;
        paintSuggestionCount(data.count);
      }
      draw();
    }
    function startEditor(row, area, control) {
      if (area.contains(editing)) {
        editing = null;
        draw();
        return;
      }
      return action(control, async () => {
        const key = rowKey(row);
        const current = operationsFor(row);
        const initial = current[0];
        const editor = await calendarOperationEditor(row.entries, initial?.mode || "create",
          current.length === 1 ? initial : null);
        if (editing) {
          editing.closest(".ios-row").querySelector("[aria-expanded]").setAttribute("aria-expanded", "false");
          editing.remove();
        }
        control.setAttribute("aria-expanded", "true");
        editing = el("div", {class: "calendar-suggest-edit"}, editor.node,
          el("div", {class: "form-actions editor-actions"},
            button("取消修改", () => { editing = null; draw(); }),
            button("应用修改", () => {
              try {
                edits.set(key, editor.read());
                enabled.set(key, true);
                editing = null;
                draw();
              } catch (error) { dialogError(error); }
            }, "primary")), row.entries.length > 1 ? el("ul", {},
          row.entries.map(entry => el("li", {}, entry.title, ignoreButton(entry)))) : null);
        moveEditorActions(editing);
        area.replaceChildren(editing);
        updateWrite();
      }, dialogError);
    }
    function ignore(entry, control) {
      return action(control, async () => {
        await api("/calendar-records/ignore", "POST", {source: entry.source});
        editing = null;
        await fetchSuggestions();
      }, dialogError);
    }
    function ignoreButton(entry) {
      return button("忽略", event => ignore(entry, event.currentTarget),
        "link", {"aria-label": "忽略 " + entry.title});
    }
    function rowNode(row) {
      const key = rowKey(row);
      const flag = el("input", {type: "checkbox", "aria-label": "选择 " + row.entries.map(entry => entry.title).join("、")});
      flag.checked = enabled.get(key) === true;
      flag.disabled = !operationsFor(row).length || operationsBlocked(operationsFor(row));
      flag.addEventListener("change", () => { enabled.set(key, flag.checked); updateWrite(); });
      const area = el("div", {class: "ios-row-expansion"});
      const operations = operationsFor(row);
      const target = operations[0]?.mode === "merge" ? events.get(operations[0].event_id) : operations[0]?.values;
      const summary = operations.map(op => suggestionDescription(op, events)).join("；");
      const primary = row.entries[0];
      const node = groupedRow({leading: flag, className: "calendar-suggest-row",
        title: el("strong", {}, target?.title || primary.title),
        sub: [target?.start_at?.replace("T", " "), target?.notes?.split("\n")[0], edits.has(key) ? "已编辑" : ""].filter(Boolean).join(" · "),
        trail: el("span", {}, target ? filterDot({color: eventCalendarColor(target)}) : null,
          "→ " + (summary || "待补充"),
          el("small", {class: "ios-row-sub suggestion-reason"}, row.reason)),
        actions: row.entries.length === 1 ? ignoreButton(primary) : null,
        onExpand: event => startEditor(row, area, event.currentTarget), details: area,
      });
      node.querySelector(".ios-row-copy").title = [target?.title || primary.title, target?.notes].filter(Boolean).join("\n");
      const adjust = node.querySelector("button.ios-row-trail");
      adjust.setAttribute("aria-label", "调整 " + primary.title);
      node.dataset.suggestionKey = key;
      node.title = [sourcesLabel(row), operations[0]?.mode === "merge" && target ?
        [target.title, target.start_at, target.end_at, target.container_name].filter(Boolean).join(" · ") : ""].filter(Boolean).join("\n");
      node.tabIndex = 0;
      const editRow = event => {
        if (!event.target.closest("button, input, select, textarea, .ios-row-expansion")) {
          event.preventDefault();
          startEditor(row, area, adjust);
        }
      };
      node.addEventListener("dblclick", editRow);
      node.addEventListener("keydown", event => {
        if (event.key === "Enter") editRow(event);
        if (event.key === "Escape" && editing) {
          event.preventDefault();
          editing = null;
          draw();
        }
      });
      node.addEventListener("click", event => {
        if (flag.disabled || event.target.closest("button, .ios-row-expansion")) return;
        if (event.shiftKey && anchor) {
          event.preventDefault();
          const keys = [...panel.querySelectorAll("[data-suggestion-key]")]
            .filter(row => !row.querySelector("input").disabled).map(row => row.dataset.suggestionKey);
          if (keys.includes(anchor)) {
            const bounds = [keys.indexOf(anchor), keys.indexOf(key)].sort((a, b) => a - b);
            keys.slice(bounds[0], bounds[1] + 1).forEach(id => enabled.set(id, true));
            draw();
          }
          return;
        }
        anchor = key;
        if ((event.ctrlKey || event.metaKey) && event.target !== flag) flag.click();
      });
      node.addEventListener("contextmenu", event => {
        if (event.target.closest(".ios-row-expansion, input")) return;
        showContextMenu(event, row.entries.map(entry => ({
          label: row.entries.length === 1 ? "忽略" : "忽略 " + entry.title, run: () => ignore(entry),
        })));
      });
      return node;
    }
    function draw() {
      const displayed = suggestionGroups.filter(([mode]) => data.groups[mode].length);
      const restored = panel.querySelector("details")?.open;
      panel.replaceChildren(groupedList(displayed.map(([mode, label]) => {
        const rows = data.groups[mode];
        const controls = ["全选", "全不选"].map((title, index) => button(title, () => {
          rows.filter(row => operationsFor(row).length).forEach(row => enabled.set(rowKey(row), index === 0));
          editing = null;
          draw();
        }, "link"));
        return {title: label, count: rows.reduce((sum, row) => sum + row.entries.length, 0), controls, rows: rows.map(rowNode)};
      })),
        ...(!displayed.length ? [notice("最近 " + data.days + " 天的已完成事项都已记入日历")] : []),
        ...(data.ignored.length ? [el("details", {open: restored || null},
          el("summary", {}, "已忽略（" + data.ignored.length + "）"),
          el("ul", {}, data.ignored.map(entry => el("li", {}, entry.title,
            button("恢复", event => action(event.currentTarget, async () => {
              await api("/calendar-records/restore-ignored", "POST", {source: entry.source});
              await fetchSuggestions();
            }, dialogError), "link", {"aria-label": "恢复 " + entry.title})))))] : []));
      updateWrite();
    }
    panel.addEventListener("pointerdown", event => {
      if (event.button !== 0 || editing || event.target.closest(".calendar-suggest-row, button, summary")) return;
      const start = {x: event.clientX, y: event.clientY};
      const before = new Set([...enabled].filter(([, selected]) => selected).map(([key]) => key));
      const append = event.ctrlKey || event.metaKey;
      const box = el("div", {class: "calendar-marquee"});
      const move = pointer => {
        if (!box.isConnected && Math.hypot(pointer.clientX - start.x, pointer.clientY - start.y) < 5) return;
        if (!box.isConnected) $("dialog").append(box);
        const rect = {left: Math.min(start.x, pointer.clientX), right: Math.max(start.x, pointer.clientX),
          top: Math.min(start.y, pointer.clientY), bottom: Math.max(start.y, pointer.clientY)};
        Object.assign(box.style, {position: "fixed", left: rect.left + "px", top: rect.top + "px",
          width: rect.right - rect.left + "px", height: rect.bottom - rect.top + "px"});
        const rows = [...panel.querySelectorAll("[data-suggestion-key]")];
        const picked = calendarSelection(before, rows.filter(row =>
          !row.querySelector("input").disabled && calendarIntersects(rect, row.getBoundingClientRect()))
          .map(row => row.dataset.suggestionKey), append ? "append" : "replace");
        for (const row of rows) {
          const selected = picked.has(row.dataset.suggestionKey);
          enabled.set(row.dataset.suggestionKey, selected);
          row.querySelector("input").checked = selected;
        }
        updateWrite();
      };
      const abort = new AbortController();
      const end = () => { abort.abort(); box.remove(); };
      window.addEventListener("pointermove", move, {signal: abort.signal});
      window.addEventListener("pointerup", end, {signal: abort.signal});
      window.addEventListener("pointercancel", end, {signal: abort.signal});
    });
    calendar.addEventListener("change", () => {
      try { localStorage.setItem("wb-suggest-calendar", calendar.value); } catch { /* ignore */ }
      editing = null;
      draw();
    });
    days.addEventListener("change", () => action(days, async () => {
      editing = null;
      enabled.clear();
      edits.clear();
      await fetchSuggestions();
    }, dialogError));
    await fetchSuggestions();
    days.setAttribute("aria-label", "完成日期范围");
    const calendarControl = calendarPicker
      ? el("div", {class: "calendar-record-calendar-field"},
        el("span", {}, "写入到"),
        el("div", {class: "calendar-record-calendar-control"}, calendarPicker, calendar))
      : el("span", {class: "muted"}, "写入到：" + calendarUnavailable);
    dialog("整理到日历", el("div", {class: "ios-sheet calendar-suggest-sheet"},
      el("div", {class: "calendar-suggest-options"}, days, calendarControl), panel,
      el("footer", {class: "sheet-footer"}, el("div", {}, count, summary), el("div", {},
        button("完成", () => $("dialog").close(), "outline"), write))));
  });
}
