const suggestionGroups = [["merge", "并入已有"], ["combine", "合成"], ["create", "新建"], ["skip", "待补充"]];
let suggestionRefresh = 0;
let suggestionCount = 0;

function suggestionEntryLabel() {
  return ["整理到日历", ...(suggestionCount ? [el("span", {class: "calendar-suggest-count"}, suggestionCount)] : [])];
}

// The board's entry lives in its layout bar, which is redrawn with the board, so it is built here with the last count.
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
    const events = new Map(state.items.filter(item => item.kind === "event").map(item => [item.local_id, item]));
    let data;
    let editing;
    const write = button("写入日历（0）", event => action(event.currentTarget, async () => {
      await writeCalendarOperations(selectedOperations(), {replace_existing: false});
    }, dialogError), "primary");

    function rowKey(row) {
      return JSON.stringify(row.entries.map(entry => entry.source));
    }
    function operationsFor(row) {
      return edits.get(rowKey(row)) || (row.operation ? [row.operation] : []);
    }
    function selectedOperations() {
      return Object.values(data.groups).flat().filter(row => enabled.get(rowKey(row)) ?? row.mode !== "skip")
        .flatMap(operationsFor);
    }
    function updateWrite() {
      const operations = selectedOperations();
      const selected = operations.reduce((total, op) => total + op.sources.length, 0);
      count.textContent = "已选 " + selected + " 条";
      write.textContent = "写入日历（" + selected + "）";
      write.disabled = !operations.length || Boolean(editing);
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
          el("div", {class: "form-actions"},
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
      flag.checked = enabled.get(key) ?? row.mode !== "skip";
      flag.disabled = !operationsFor(row).length;
      flag.addEventListener("change", () => { enabled.set(key, flag.checked); updateWrite(); });
      const area = el("div", {class: "ios-row-expansion"});
      const summary = operationsFor(row).map(op => suggestionDescription(op, events)).join("；");
      const primary = row.entries[0];
      const node = groupedRow({leading: flag, className: "calendar-suggest-row",
        title: [...row.entries.slice(0, 3).map(entry => el("strong", {title: entry.title}, entry.title)),
          row.entries.length > 3 ? el("small", {class: "ios-row-sub"}, "另 " + (row.entries.length - 3) + " 条") : null],
        sub: [primary.label, primary.completed?.slice(0, 10) || "无完成日期"].filter(Boolean).join(" · "),
        trail: el("span", {}, "→ " + (summary || "待补充"),
          el("small", {class: "ios-row-sub suggestion-reason"}, row.reason)),
        actions: row.entries.length === 1 ? ignoreButton(primary) : null,
        onExpand: event => startEditor(row, area, event.currentTarget), details: area,
      });
      node.querySelector("button.ios-row-trail").setAttribute("aria-label", "调整 " + primary.title);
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
    days.addEventListener("change", () => action(days, async () => {
      editing = null;
      enabled.clear();
      edits.clear();
      await fetchSuggestions();
    }, dialogError));
    await fetchSuggestions();
    days.setAttribute("aria-label", "完成日期范围");
    dialog("整理到日历", el("div", {class: "ios-sheet"},
      el("div", {class: "ios-sheet-options"}, days), panel,
      el("footer", {class: "sheet-footer"}, count, el("div", {},
        button("取消", () => $("dialog").close(), "outline"), write))));
  });
}
