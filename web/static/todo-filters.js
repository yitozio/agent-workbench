"use strict";

const todoFilterState = {
  list: readStored("todo-filter-list", []),
  category: readStored("todo-filter-category", []),
  status: readStored("todo-filter-status", []),
};
const todoFilterLabels = {category: "分类", status: "状态"};
const todoStatusEntries = [
  ["pending", "未完成", "todo-pending"], ["completed", "已完成", "todo-completed"],
  ["overdue", "已过期", "todo-overdue"], ["today", "今天到期", "todo-today"],
  ["undated", "无截止日期", "todo-undated"],
];

function todoMatchesFilter(item, key, selection) {
  if (selection === "none") return false;
  if (!selection.length) return true;
  switch (key) {
    case "list": return selection.includes(item.container_id);
    case "category": return item.categories?.length
      ? item.categories.some(category => selection.includes(category))
      : selection.includes(null);
    case "status": return selection.some(status => taskMatchesStatus(item, status));
  }
}

function queryTodoFilters(items, filters, entries, query) {
  const keys = Object.keys(entries);
  const phrase = query.trim().toLocaleLowerCase();
  const matchingTitle = items.filter(item => !phrase || item.title.toLocaleLowerCase().includes(phrase));
  const rows = matchingTitle.filter(item => keys.every(key => todoMatchesFilter(item, key, filters[key])));
  const facets = Object.fromEntries(keys.map(key => {
    const others = keys.filter(other => other !== key);
    const scope = matchingTitle.filter(item => others.every(other => todoMatchesFilter(item, other, filters[other])));
    return [key, entries[key].map(([value, label, dot]) =>
      [value, label, dot, scope.filter(item => todoMatchesFilter(item, key, [value])).length])];
  }));
  return {rows, facets, total: items.length, active: Boolean(phrase) || keys.some(key => filters[key].length > 0)};
}

function todoCategoryColors() {
  return new Map(state.catalog.categories.map(({name, color}) =>
    [name, categorySwatches[categoryColor(color)]]));
}

function todoListColors(lists = options("todo")) {
  return assignCalendarColors(new Map(lists.map(entry => [entry.id, entry])));
}

function filterableTodos() {
  return state.items.filter(item => item.kind === "todo" && item.sync_state !== "deleted" &&
    !(item.sync_state === "conflict" && item.conflict?.previous === "deleted"));
}

function updateTodoListSelection() {
  const selection = todoFilterState.list;
  const boxes = $("todo-choices").querySelectorAll("input");
  $("todo-select-all").setAttribute("aria-pressed", String(Array.isArray(selection) && !selection.length));
  $("todo-clear-selection").setAttribute("aria-pressed", String(selection === "none"));
  for (const box of boxes) box.checked = filterIncludes(selection, box.value);
}

function selectTodoLists(selection) {
  todoFilterState.list = selection;
  writeStored("todo-filter-list", selection);
  todoPage = 1;
  render();
}

function refreshTodoListChoices() {
  const lists = options("todo");
  const keys = lists.map(({id}) => id);
  const colors = todoListColors(lists);
  const counts = new Map();
  for (const item of filterableTodos()) {
    if (item.status !== "completed") counts.set(item.container_id, (counts.get(item.container_id) || 0) + 1);
  }
  const choices = lists.map(({id, name}) => sidebarChoice(id, name, colors.get(id), {
    count: counts.get(id) || 0,
    onChange(checked) {
      const previous = todoFilterState.list;
      const next = new Set(previous === "none" ? [] : previous.length ? previous : keys);
      if (checked) next.add(id);
      else next.delete(id);
      selectTodoLists(next.size ? normalizeMultiFilter([...next], keys) : "none");
    },
    onOnly: () => selectTodoLists([id]),
  }));
  $("todo-choices").replaceChildren(...(choices.length ? choices : [
    el("li", {class: "muted"}, "拉取 Outlook 后显示待办列表。"),
  ]));
  updateTodoListSelection();
}

function todoFilterView() {
  const lists = options("todo");
  const listColors = todoListColors(lists);
  const categoryColors = todoCategoryColors();
  const entries = {
    list: lists.map(({id, name}) => [id, name, {color: listColors.get(id)}]),
    category: [[null, "无分类", {color: "var(--sys-gray)"}],
      ...categoryOptions().map(name => [name, name, {color: categoryColors.get(name) ?? categorySwatches.none}])],
    status: todoStatusEntries,
  };
  for (const [key, options] of Object.entries(entries)) {
    const normalized = normalizeMultiFilter(todoFilterState[key], options.map(([value]) => value));
    if (JSON.stringify(todoFilterState[key]) !== JSON.stringify(normalized)) {
      todoFilterState[key] = normalized;
      writeStored("todo-filter-" + key, normalized);
    }
  }
  const items = filterableTodos();
  return {...queryTodoFilters(items, todoFilterState, entries, $("filter-text").value), listColors, categoryColors};
}

function renderTodoFilters({facets: {category, status}}) {
  updateTodoListSelection();
  const container = $("todo-filters");
  container.replaceChildren(...Object.entries({category, status}).map(([key, entries]) =>
    multiFilter(todoFilterState, key, todoFilterLabels[key], entries, () => {
      writeStored("todo-filter-" + key, todoFilterState[key]);
      todoPage = 1;
      render();
    })));
}
