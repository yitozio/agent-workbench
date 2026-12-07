"use strict";

const todoFilterState = {
  list: readStored("todo-filter-list", []),
  category: readStored("todo-filter-category", []),
  status: readStored("todo-filter-status", []),
};
const todoFilterLabels = {list: "待办列表", category: "分类", status: "状态"};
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
  const items = state.items.filter(item => item.kind === "todo" && item.sync_state !== "deleted" &&
    !(item.sync_state === "conflict" && item.conflict?.previous === "deleted"));
  return {...queryTodoFilters(items, todoFilterState, entries, $("filter-text").value), listColors, categoryColors};
}

function renderTodoFilters({facets}) {
  const container = $("todo-filters");
  const previous = container.querySelector(".project-filter button[aria-expanded=true]")?.parentElement;
  const focused = previous?.contains(document.activeElement) ? document.activeElement : null;
  const scrollTop = previous?.lastElementChild.scrollTop;
  container.replaceChildren(...Object.entries(facets).map(([key, entries]) =>
    multiFilter(todoFilterState, key, todoFilterLabels[key], entries, () => {
      writeStored("todo-filter-" + key, todoFilterState[key]);
      todoPage = 1;
      render();
    })));
  const current = container.querySelector(".project-filter button[aria-expanded=true]")?.parentElement;
  if (current && previous) {
    current.lastElementChild.scrollTop = scrollTop;
    if (focused) {
      const replacement = focused.dataset.filterOption === undefined ? current.firstElementChild :
        current.querySelector('[data-filter-option="' + focused.dataset.filterOption + '"]');
      replacement?.focus({preventScroll: true});
    }
  }
}
