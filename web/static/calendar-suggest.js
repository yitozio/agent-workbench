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
    return label + " · " + (target ? target.title + "（" + target.start_at.slice(0, 10) + "）" : "已有日程");
  }
  const values = operation.values;
  return label + " · " + values.start_at.slice(0, 10) + (values.all_day ? " 全天" :
    " " + values.start_at.slice(11, 16) + "–" + values.end_at.slice(11, 16));
}

function openCalendarSuggestions(control) {
  return action(control, async () => {
    const panel = el("div", {class: "calendar-suggest-panel"});
    const enabled = new Map();
    const edits = new Map();
    const events = new Map(state.items.filter(item => item.kind === "event").map(item => [item.local_id, item]));
    let data;
    let editing;
    const write = button("写入所选（0）", event => action(event.currentTarget, async () => {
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
      write.textContent = "写入所选（" + operations.reduce((total, op) => total + op.sources.length, 0) + "）";
      write.disabled = !operations.length || Boolean(editing);
    }
    async function fetchSuggestions() {
      data = await api("/calendar-records/suggestions");
      ++suggestionRefresh;
      paintSuggestionCount(data.count);
      draw();
    }
    function startEditor(row, area, control) {
      return action(control, async () => {
        const key = rowKey(row);
        const current = operationsFor(row);
        const initial = current[0];
        const editor = await calendarOperationEditor(row.entries, initial?.mode || "create",
          current.length === 1 ? initial : null);
        editing?.remove();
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
            }, "primary")));
        area.replaceChildren(editing);
        updateWrite();
      }, dialogError);
    }
    function rowNode(row) {
      const key = rowKey(row);
      const flag = el("input", {type: "checkbox", "aria-label": "选择 " + row.entries.map(entry => entry.title).join("、")});
      flag.checked = enabled.get(key) ?? row.mode !== "skip";
      flag.disabled = !operationsFor(row).length;
      flag.addEventListener("change", () => { enabled.set(key, flag.checked); updateWrite(); });
      const area = el("div", {});
      const summary = operationsFor(row).map(op => suggestionDescription(op, events)).join("；");
      return el("article", {class: "calendar-suggest-row"},
        el("div", {class: "calendar-suggest-row-heading"}, flag,
          el("span", {}, summary || "暂不推荐", " · ", row.reason),
          button("调整", event => startEditor(row, area, event.currentTarget), "outline")),
        el("ul", {}, row.entries.map(entry => el("li", {}, el("strong", {}, entry.title),
          el("small", {}, entry.label + " · " + (entry.completed?.slice(0, 10) || "无完成日期")),
          button("忽略", event => action(event.currentTarget, async () => {
            await api("/calendar-records/ignore", "POST", {source: entry.source});
            editing = null;
            await fetchSuggestions();
          }, dialogError), "link", {"aria-label": "忽略 " + entry.title})))),
        area);
    }
    function draw() {
      const displayed = suggestionGroups.filter(([mode]) => data.groups[mode].length);
      const restored = panel.querySelector("details")?.open;
      panel.replaceChildren(...displayed.map(([mode, label]) => el("section", {class: "calendar-suggest-group"},
        el("h3", {}, label), ...data.groups[mode].map(rowNode))),
        ...(!displayed.length ? [notice("最近 " + data.days + " 天的已完成事项都已记入日历")] : []),
        ...(data.ignored.length ? [el("details", {open: restored || null},
          el("summary", {}, "已忽略 " + data.ignored.length + " 条"),
          el("ul", {}, data.ignored.map(entry => el("li", {}, entry.title,
            button("恢复", event => action(event.currentTarget, async () => {
              await api("/calendar-records/restore-ignored", "POST", {source: entry.source});
              await fetchSuggestions();
            }, dialogError), "link", {"aria-label": "恢复 " + entry.title})))))] : []));
      updateWrite();
    }
    await fetchSuggestions();
    dialog("整理到日历", panel, el("div", {class: "form-actions"},
      button("取消", () => $("dialog").close()), write));
  });
}
