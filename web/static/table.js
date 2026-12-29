"use strict";

let table;
let tableReady = false;
let tableColumnKind;
let tableAnchor;
let draftNumber = 0;
let tableDrafts = new Map();

const tableFields = {
  event: ["title", "start_at", "end_at", "all_day", "location", "container_id", "categories", "notes"],
  todo: ["title", "due_date", "status", "container_id", "categories", "notes"],
};
const dateFields = {start_at: "开始", end_at: "结束", due_date: "截止日期"};
const taskStatuses = [["notStarted", "未完成"], ["completed", "已完成"]];
const allDayOptions = [["false", "否"], ["true", "是"]];

function tableContainerOptions(kind, row) {
  const entries = containers(kind);
  if (row?.container_id && !entries.some(([id]) => id === row.container_id)) {
    entries.push([row.container_id, row.container_name || row.container_id]);
  }
  return entries;
}

function newTableDraft(kind) {
  const initial = {kind, local_id: "draft-" + ++draftNumber, title: "", notes: "", categories: [],
    container_id: containerFilter(kind).value, sync_state: "new"};
  if (kind === "event") {
    Object.assign(initial, {start_at: state.today + "T09:00", end_at: state.today + "T10:00",
      all_day: false, location: ""});
  } else {
    Object.assign(initial, {due_date: state.today, status: "notStarted"});
  }
  return {kind, initial, values: {}};
}

function tableRow(item, draft) {
  const row = {...item, all_day: String(Boolean(item.all_day))};
  for (const key of Object.keys(dateFields)) row[key] = shortDate(item[key]);
  return Object.assign(row, draft?.values, {draft: draft || null});
}

function tableDisplayRow(item, draft) {
  const row = tableRow(item, draft);
  const before = {};
  if (!draft?.initial && !draft?.deleted && (draft || item.sync_state === "modified")) {
    const saved = tableRow(item);
    const synced = item.sync_state === "modified" && item.baseline ? tableRow(item.baseline) : null;
    for (const key of tableFields[item.kind]) {
      const prior = Object.hasOwn(draft?.values || {}, key) ? saved : synced;
      if (prior && JSON.stringify(prior[key]) !== JSON.stringify(row[key])) before[key] = prior;
    }
  }
  return {...row, before};
}

function tableContainerName(row) {
  return tableContainerOptions(row.kind, row)
    .find(([id]) => id === row.container_id)?.[1] || row.container_name;
}

function displayTableValue(row, key) {
  const value = row[key];
  switch (key) {
    case "start_at":
    case "end_at": return displayEventTime(value);
    case "all_day": return value === "true" ? "是" : "否";
    case "container_id": return tableContainerName(row);
    case "status": return tags[value] || value;
    case "categories": return value.join("、");
    default: return value;
  }
}

function tableCellDiff(cell) {
  const row = cell.getRow().getData();
  const key = cell.getField();
  const before = row.before?.[key];
  if (!before) return null;
  const removed = displayTableValue(before, key) || "空";
  const added = displayTableValue(row, key) || "空";
  return el("span", {class: "grid-change"},
    el("del", {title: "改前 " + removed}, el("span", {class: "sr-only"}, "改前 "), removed),
    el("ins", {title: "改后 " + added}, el("span", {class: "sr-only"}, "改后 "), added));
}

function canEditTableCell(cell) {
  const row = cell.getRow().getData();
  return !busy && !row.draft?.deleted && writable(row);
}

function tablePicker(optionsFor, extra = {}) {
  return {editor: "list", editable: canEditTableCell, editorParams: cell => ({
    values: optionsFor(cell.getRow().getData()).map(([value, label]) => ({value, label})), ...extra,
  })};
}

function tableColumns(kind) {
  const events = kind === "event";
  const editor = {editor: "input", editable: canEditTableCell};
  const dateColumn = (key, digits) => ({title: dateFields[key], field: key, width: digits === 10 ? 132 : 112,
    ...editor, formatter: cell => el("span", {},
      digits === 10 ? displayEventTime(cell.getValue()) : cell.getValue()),
    editorParams: {elementAttributes: {inputmode: "numeric", maxlength: digits,
      placeholder: digits === 10 ? "2611110130" : "261112"}}});
  const eventColumns = [
    dateColumn("start_at", 10), dateColumn("end_at", 10),
    {title: "全天", field: "all_day", width: 78, formatter: cell => cell.getValue() === "true" ? "是" : "否",
      ...tablePicker(() => allDayOptions)},
    {title: "地点", field: "location", ...editor},
  ];
  const todoColumns = [
    dateColumn("due_date", 6),
    {title: "状态", field: "status", minWidth: 100, formatter: cell => {
      const row = cell.getRow().getData();
      let due = null;
      try {
        const original = (row.draft?.initial || chosenItem(row.local_id))?.due_date;
        due = readShortDate(row.due_date, "截止日期", {dateOnly: true, original});
      } catch {
        // Incomplete dates stay editable until the batch is saved.
      }
      const task = {...row, due_date: due};
      return taskMatchesStatus(task, "overdue") ? badge("error", "已过期") : el("span", {}, tags[row.status] || "");
    }, ...tablePicker(() => taskStatuses)},
  ];
  const columns = [
    {title: "", formatter: "rowSelection", titleFormatter: "rowSelection", headerSort: false,
      minWidth: 42, width: 42, hozAlign: "center", frozen: true},
    {title: "标题", field: "title", minWidth: 174, widthGrow: 4, ...editor,
      cssClass: "wrap-cell", variableHeight: true,
      formatter: cell => el("span", {}, cell.getValue(),
        cell.getRow().getData().is_readonly ? el("span", {title: "循环日程 · 只读"}, " ↻") : null)},
    ...(events ? eventColumns : todoColumns),
    {title: events ? "日历" : "待办列表", field: "container_id", minWidth: 108,
      cssClass: "wrap-cell", variableHeight: true,
      formatter: cell => el("span", {}, tableContainerName(cell.getRow().getData())),
      sorter: (_a, _b, a, b) => tableContainerName(a.getData()).localeCompare(tableContainerName(b.getData())),
      ...tablePicker(row => tableContainerOptions(kind, row))},
    {title: "分类", field: "categories", minWidth: 102, cssClass: "wrap-cell", variableHeight: true,
      formatter: cell => el("span", {}, cell.getValue().join("、")),
      ...tablePicker(row => [...new Set([...categoryOptions(), ...row.categories])].map(name => [name, name]),
        {multiselect: true, clearable: true})},
    {title: "备注", field: "notes", ...editor},
    {title: "同步状态", field: "sync_state", minWidth: 112, formatter: cell => {
      const row = cell.getRow().getData();
      if (row.draft?.deleted) return el("span", {class: "grid-draft"}, "待删除");
      const label = row.draft ? el("span", {class: "grid-draft"}, row.draft.initial ? "待新增" : "待保存") :
        badge(row.sync_state, row.sync_state === "new" ? "待同步新增" : undefined);
      return button([label, row.sync_error ? " !" : ""],
        () => openTableItem(row.local_id), "link", {title: row.sync_error || "打开条目"});
    }},
  ];
  return columns.map(column => tableFields[kind].includes(column.field) ? {
    ...column, variableHeight: true,
    formatter: cell => tableCellDiff(cell) || (column.formatter ? column.formatter(cell) :
      el("span", {}, String(cell.getValue() ?? ""))),
  } : column);
}

function updateActions() {
  if (!state) return;
  const selection = tableReady ? table.getSelectedData() : [];
  $("selection").textContent = "已选 " + selection.length + " 条";
  $("open-bulk").hidden = !selection.length || tableDrafts.size > 0;
  $("open-bulk").disabled = busy || !selection.length || tableDrafts.size > 0;
  $("undo").hidden = !state.can_undo || tableDrafts.size > 0;
  $("undo").disabled = busy || !state.can_undo || tableDrafts.size > 0;
  $("add-table-row").disabled = $("add-table-batch").disabled = busy || !tableReady;
  $("edit-table-cell").hidden = !editableTableAnchor();
  $("edit-table-cell").disabled = !editableTableAnchor();
  $("copy-table-rows").hidden = !selection.some(row => !row.draft?.deleted);
  $("copy-table-rows").disabled = busy || !selection.some(row => !row.draft?.deleted);
  $("delete-table-rows").hidden = !selection.length;
  $("delete-table-rows").disabled = busy || !selection.length;
  $("delete-table-rows").textContent = selection.length && selection.every(row => row.draft?.deleted) ?
    "取消删除" : "删除所选";
  $("discard-table").hidden = !tableDrafts.size;
  $("discard-table").disabled = busy;
  $("save-table").hidden = !tableDrafts.size;
  $("save-table").disabled = busy || !tableDrafts.size;
  $("save-table").textContent = tableDrafts.size ? "保存改动（" + tableDrafts.size + "）" : "保存改动";
}

function highlightTableAnchor() {
  $("item-table").querySelector(".grid-anchor")?.classList.remove("grid-anchor");
  if (!tableAnchor) return;
  const row = table.getRow(tableAnchor.id);
  if (row) row.getCell(tableAnchor.field)?.getElement().classList.add("grid-anchor");
}

function selectTableCell(cell, focus = false) {
  const field = cell.getField();
  if (!tableFields[tableKind].includes(field)) return;
  tableAnchor = {id: cell.getRow().getIndex(), field};
  highlightTableAnchor();
  updateActions();
  if (focus) $("item-table").focus({preventScroll: true});
}

function editableTableAnchor() {
  if (!tableReady || !tableAnchor || busy) return null;
  const row = table.getRow(tableAnchor.id);
  const cell = row && row.getCell(tableAnchor.field);
  return cell && canEditTableCell(cell) ? cell : null;
}

function renderTable(items, kind) {
  if (!table) {
    if (!globalThis.Tabulator) {
      $("item-table").textContent = "无法加载编辑表格，请检查本地 Tabulator 文件。";
      return;
    }
    tableColumnKind = kind;
    table = new Tabulator("#item-table", {
      index: "local_id", layout: "fitColumns", maxHeight: "68vh",
      placeholder: "没有符合筛选条件的条目", selectableRows: true,
      selectableRowsCheck: row => writable(row.getData()), editTriggerEvent: "manual",
      rowFormatter: row => {
        const data = row.getData();
        row.getElement().classList.toggle("readonly-row", !writable(data));
        row.getElement().classList.toggle("grid-deleted", Boolean(data.draft?.deleted));
        row.getElement().classList.toggle("grid-added", data.sync_state === "new" && !data.draft?.deleted);
      },
      columnDefaults: {minWidth: 90, formatter: cell => el("span", {}, String(cell.getValue() ?? "")), tooltip: false},
      columns: tableColumns(kind),
    });
    table.on("tableBuilt", () => {
      tableReady = true;
      if (view === "table") renderTable(filtered(), tableKind);
    });
    table.on("rowSelectionChanged", updateActions);
    table.on("cellClick", (event, cell) => selectTableCell(cell, !event.target.closest("input, button")));
    table.on("rowDblClick", (event, row) => {
      if (event.target.closest("input, button, select, textarea, [contenteditable=true]")) return;
      const field = event.target.closest("[tabulator-field]")?.getAttribute("tabulator-field");
      if (tableFields[row.getData().kind].includes(field) && (field !== "title" || event.shiftKey)) {
        const cell = row.getCell(field);
        if (canEditTableCell(cell)) {
          cell.edit();
          return;
        }
      }
      openTableItem(row.getIndex());
    });
    table.on("cellEditing", cell => selectTableCell(cell));
    table.on("cellEdited", editTableCell);
    return;
  }
  if (!tableReady) return;
  let selectedIds = table.getSelectedData().map(item => item.local_id);
  if (tableColumnKind !== kind) {
    tableColumnKind = kind;
    tableAnchor = null;
    selectedIds = [];
    table.setColumns(tableColumns(kind));
  }
  const rows = [...tableDrafts.values()].filter(draft => draft.kind === kind && draft.initial)
    .map(draft => tableDisplayRow(draft.initial, draft));
  const sorted = items.slice().sort((a, b) => Number(b.sync_state === "new") - Number(a.sync_state === "new"));
  rows.push(...sorted.map(item => tableDisplayRow(item, tableDrafts.get(item.local_id))));
  if (tableAnchor && !rows.some(row => row.local_id === tableAnchor.id)) tableAnchor = null;
  return table.replaceData(rows).then(() => {
    if (kind !== tableColumnKind) return;
    const eligible = new Set(rows.filter(writable).map(row => row.local_id));
    if (selectedIds.length) table.selectRow(selectedIds.filter(id => eligible.has(id)));
    highlightTableAnchor();
    updateActions();
  });
}

function rememberTableDraft(drafts, id, draft) {
  if (draft.initial || draft.deleted || Object.keys(draft.values).length) drafts.set(id, draft);
  else drafts.delete(id);
}

function openTableItem(id) {
  const draft = tableDrafts.get(id);
  if (busy || draft?.deleted || $("item-dialog").open) return;
  const item = draft?.initial || chosenItem(id);
  if (!item) return;
  openItem(item, state.today, {tableEdit: {
    values: draft?.values,
    followStart: Boolean(draft?.initial && !draft.manualEnd),
    manualEnd: draft?.manualEnd,
    apply: (values, manualEnd) => {
      const baseline = tableRow(item);
      const updated = tableRow({...item, ...values});
      const changed = {};
      for (const key of tableFields[item.kind]) {
        if (JSON.stringify(updated[key]) !== JSON.stringify(baseline[key])) changed[key] = updated[key];
      }
      rememberTableDraft(tableDrafts, id, {...draft, kind: item.kind, values: changed,
        manualEnd: draft?.manualEnd || manualEnd});
      return renderTable(filtered(), tableKind);
    },
    remove: () => stageTableDeletion([id], false),
  }});
}

function stageTableCell(drafts, id, key, value, {pasted = false} = {}) {
  const previous = drafts.get(id);
  const item = previous?.initial || chosenItem(id);
  if (!item || !writable(item) || previous?.deleted) throw new Error("所选区域包含无法编辑的条目");
  const draft = {...previous, kind: item.kind, values: {...previous?.values}};
  const base = tableRow(item);
  const set = (field, next) => {
    if (JSON.stringify(next) === JSON.stringify(base[field])) delete draft.values[field];
    else draft.values[field] = next;
  };
  if (key === "end_at") {
    if (pasted && !value && draft.initial && !draft.manualEnd) return;
    draft.manualEnd = true;
  }
  set(key, value);
  if (item.kind === "event" && (key === "start_at" || key === "all_day")) {
    const row = tableRow(item, draft);
    try {
      const start = readShortDate(row.start_at, "开始", {original: item.start_at});
      const allDay = row.all_day === "true";
      if (allDay && key === "all_day") set("start_at", shortDate(start.slice(0, 10) + "T00:00"));
      if ((draft.initial && !draft.manualEnd) ||
          (allDay && key === "all_day" && row.end_at.slice(0, 6) <= row.start_at.slice(0, 6))) {
        set("end_at", shortDate(defaultEventEnd(start, allDay)));
      }
    } catch {
      if (draft.initial && !draft.manualEnd) set("end_at", "");
    }
  }
  rememberTableDraft(drafts, id, draft);
}

function editTableCell(cell) {
  const row = cell.getRow();
  const key = cell.getField();
  const value = key === "categories" ? cell.getValue() || [] : cell.getValue();
  const id = row.getIndex();
  stageTableCell(tableDrafts, id, key, value);
  const draft = tableDrafts.get(id);
  const data = tableDisplayRow(draft?.initial || chosenItem(id), draft);
  row.update(data).then(() => {
    const fields = key === "due_date" ? [key, "status", "sync_state"] : [key, "sync_state"];
    for (const name of fields) {
      const changed = row.getCell(name);
      if (!changed.getElement().classList.contains("tabulator-editing")) {
        changed.setValue(changed.getValue(), false);
      }
    }
    row.normalizeHeight();
    highlightTableAnchor();
    updateActions();
  });
}

async function appendTableDrafts(drafts) {
  for (const draft of drafts) rememberTableDraft(tableDrafts, draft.initial.local_id, draft);
  const id = drafts[0].initial.local_id;
  tableAnchor = {id, field: "title"};
  await renderTable(filtered(), tableKind);
  const row = table.getRow(id);
  if (row) await row.scrollTo("top", false);
  $("item-table").focus({preventScroll: true});
}

function openTableBatchCreate() {
  const amount = input("number", 5, {required: true, min: 1, step: 1});
  const submit = el("button", {type: "submit", class: "primary"}, "新增草稿行");
  const form = el("form", {class: "stack"}, field("新增行数", amount),
    el("div", {class: "form-actions"}, submit));
  form.addEventListener("submit", event => {
    event.preventDefault();
    action(submit, async () => {
      const count = amount.valueAsNumber;
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("请输入有效的新增行数");
      const drafts = Array.from({length: count}, () => newTableDraft(tableKind));
      $("dialog").close();
      await appendTableDrafts(drafts);
    }, dialogError);
  });
  dialog("批量新增" + (tableKind === "event" ? "日程" : "待办"), form);
  amount.focus();
}

function copySelectedRows() {
  const drafts = table.getSelectedData().filter(row => !row.draft?.deleted).map(row => {
    const prior = tableDrafts.get(row.local_id);
    const source = prior?.initial || chosenItem(row.local_id);
    const copy = newTableDraft(row.kind);
    for (const key of tableFields[row.kind]) copy.initial[key] = source[key];
    copy.initial.container_name = source.container_name;
    copy.values = {...prior?.values};
    copy.manualEnd = row.kind === "event";
    return copy;
  });
  if (drafts.length) appendTableDrafts(drafts);
}

function stageTableDeletion(ids, restoring) {
  for (const id of ids) {
    const draft = tableDrafts.get(id);
    if (draft?.initial) tableDrafts.delete(id);
    else rememberTableDraft(tableDrafts, id,
      {kind: chosenItem(id).kind, values: {}, ...draft, deleted: !restoring});
  }
  return renderTable(filtered(), tableKind);
}

function deleteSelectedRows() {
  const rows = table.getSelectedData();
  stageTableDeletion(rows.map(row => row.local_id), rows.every(row => row.draft?.deleted));
}

function tablePayload(id, draft) {
  if (draft.deleted) return {operation: "delete", id};
  const item = draft.initial || chosenItem(id);
  const values = {...draft.values};
  if (draft.initial) {
    const row = tableRow(item, draft);
    for (const key of tableFields[draft.kind]) values[key] = row[key];
    values.kind = draft.kind;
  }
  for (const [key, label] of Object.entries(dateFields)) {
    if (key in values) {
      values[key] = readShortDate(values[key], label, {dateOnly: key === "due_date", original: item[key]});
    }
  }
  if ("all_day" in values) values.all_day = values.all_day === "true";
  return draft.initial ? {operation: "create", values} : {operation: "update", id, values};
}

function saveTableChanges() {
  const changes = [...tableDrafts];
  const count = changes.filter(([, draft]) => draft.deleted).length;
  const save = (control, confirmation = "") => action(control, async () => {
    const rows = changes.map(([id, draft], index) => {
      try {
        return tablePayload(id, draft);
      } catch (error) {
        throw new Error("第 " + (index + 1) + " 条改动：" + error.message);
      }
    });
    await api("/table/changes", "POST", {rows, confirmation});
    tableDrafts.clear();
    if (count > 10) $("dialog").close();
    localSaveToast();
    await reload().catch(error => toast("已保存到本地，但刷新失败：" + error.message, "warning"));
  }, count > 10 ? error => {
    dialogError(error);
    toast(error.message, "error");
  } : undefined);
  if (count <= 10) {
    save($("save-table"));
    return;
  }
  const confirmation = confirmDelete("删除");
  const form = el("form", {class: "stack"},
    notice("将有 " + count + " 条移至本地回收站。", "alert"),
    field("请输入「删除」确认", confirmation));
  const submit = el("button", {type: "submit", class: "primary"}, "保存改动");
  form.append(el("div", {class: "form-actions"}, submit));
  form.addEventListener("submit", event => {
    event.preventDefault();
    save(submit, confirmation.value);
  });
  dialog("保存表格改动", form);
}

function clipboardRows(text) {
  const rows = [[]];
  let value = "";
  let quoted = false;
  const source = text.replace(/\r\n?/g, "\n");
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const row = rows.at(-1);
    if (quoted && char === '"' && source[index + 1] === '"') {
      value += '"';
      index++;
    } else if (char === '"' && (quoted || (!value && /[\t\n]|^$/.test(source[index - 1] || "")))) {
      quoted = !quoted;
    } else if (!quoted && (char === "\t" || char === "\n")) {
      row.push(value);
      value = "";
      if (char === "\n") rows.push([]);
    } else {
      value += char;
    }
  }
  if (quoted) throw new Error("粘贴内容中有未闭合的引号");
  if (!source.endsWith("\n") || value || rows.at(-1).length) rows.at(-1).push(value);
  else rows.pop();
  return rows;
}

function clipboardValue(key, text, row) {
  const value = text.trim();
  if (key === "start_at" || key === "end_at") return compactEventTime(value);
  if (key === "categories") return value.split(/[、,，;]/).map(part => part.trim()).filter(Boolean);
  const choices = {all_day: allDayOptions, status: taskStatuses};
  if (key === "container_id") choices[key] = tableContainerOptions(row.kind, row);
  if (!(key in choices)) return key in dateFields ? value : text;
  const match = choices[key].find(([id, label]) => value === id || value === label);
  if (match) return match[0];
  if (!value) return {all_day: "false", status: "notStarted", container_id: ""}[key];
  throw new Error("识别不了「" + value + "」，请使用表格中的选项");
}

function pasteTableCells(event) {
  const text = event.clipboardData?.getData("text/plain");
  if (!tableReady || !text || busy || event.target.closest('input[type="checkbox"], button')) return;
  const editing = event.target.closest("input, textarea, [contenteditable=true]");
  if (editing && !/[\t\n\r]/.test(text)) return;
  event.preventDefault();
  event.stopPropagation();
  const fields = tableFields[tableKind];
  const rows = table.getRows("active");
  const start = tableAnchor ? rows.findIndex(row => row.getIndex() === tableAnchor.id) : -1;
  const startColumn = start < 0 ? 0 : fields.indexOf(tableAnchor.field);
  const drafts = new Map(tableDrafts);
  try {
    for (const [offset, cells] of clipboardRows(text).entries()) {
      if (cells.length > fields.length - startColumn) throw new Error("粘贴区域超出表格列数");
      const row = start < 0 ? null : rows[start + offset];
      let id = row?.getIndex();
      if (!id) {
        const draft = newTableDraft(tableKind);
        id = draft.initial.local_id;
        drafts.set(id, draft);
      }
      for (const [column, text] of cells.entries()) {
        const key = fields[startColumn + column];
        const draft = drafts.get(id);
        const data = tableRow(draft?.initial || chosenItem(id), draft);
        stageTableCell(drafts, id, key, clipboardValue(key, text, data), {pasted: true});
      }
    }
  } catch (error) {
    toast(error.message, "error");
    return;
  }
  if (editing && start >= 0) rows[start].getCell(tableAnchor.field)?.cancelEdit();
  tableDrafts = drafts;
  renderTable(filtered(), tableKind);
  $("item-table").focus({preventScroll: true});
}

function bindTableActions() {
  $("open-bulk").addEventListener("click", () => openBulk(table.getSelectedData().map(row => chosenItem(row.local_id))));
  $("add-table-row").addEventListener("click", () => appendTableDrafts([newTableDraft(tableKind)]));
  $("add-table-batch").addEventListener("click", openTableBatchCreate);
  $("edit-table-cell").addEventListener("click", () => editableTableAnchor()?.edit());
  $("copy-table-rows").addEventListener("click", copySelectedRows);
  $("delete-table-rows").addEventListener("click", deleteSelectedRows);
  $("save-table").addEventListener("click", saveTableChanges);
  $("discard-table").addEventListener("click", () => {
    tableDrafts.clear();
    renderTable(filtered(), tableKind);
  });
  $("item-table").addEventListener("keydown", event => {
    if (!["Enter", "F2"].includes(event.key) ||
        event.target.closest("input, button, textarea, select, [contenteditable=true]")) return;
    const cell = editableTableAnchor();
    if (cell) {
      event.preventDefault();
      cell.edit();
    }
  });
  $("item-table").addEventListener("paste", pasteTableCells, {capture: true});
}
