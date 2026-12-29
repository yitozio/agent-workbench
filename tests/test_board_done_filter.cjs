const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {installStorage} = require("./vm_storage.cjs");
const source = fs.readFileSync(path.join(__dirname, "../web/static/workbench.js"), "utf8");

function fixture(filter) {
  const context = vm.createContext({
    wb: {boardTaskFilter: filter}, filterIncludes: (selected, key) => selected.includes(key),
    boardTaskOrder: ["todo", "done"], boardTaskSort: "status", boardGroupsPreference: {statusOrder: []},
    taskLabels: {done: "已完成"}, sortDisplayedTasks: entries => entries,
    boardTaskRow: entry => "task:" + entry.id, boardTodoRow: entry => "todo:" + entry.id,
  });
  installStorage(context);
  for (const [start, end] of [
    ["visibleBoardItems", "renderBoardItemGroup"], ["dependentNeighbors", "taskPackCard"], ["boardCardItems", "taggedBoardRow"],
    ["crossProjectGroups", "projectCard"],
  ]) vm.runInContext(source.slice(source.indexOf("function " + start + "("), source.indexOf("function " + end + "(")), context);
  return context;
}

test("completed todos follow done in both views and never count as pending", () => {
  const card = {id: "alpha", todos: [{id: 1, status: "open"}, {id: 2, status: "done"}],
    tasks: [{id: "T01", status: "done"}]};
  for (const [filter, expected, groups, pending] of [
    [["project-todo"], ["todo:1"], ["project-todo:1"], 1],
    [["done"], ["task:T01", "todo:2"], ["done:2"], 0],
    [["project-todo", "done"], ["task:T01", "todo:2", "todo:1"], ["done:2", "project-todo:1"], 1],
    [[], [], [], 0],
  ]) {
    const ctx = fixture(filter);
    const items = ctx.visibleBoardItems(card);
    assert.deepEqual(Array.from(ctx.boardCardItems(card, items).flat()), expected);
    const grouped = ctx.crossProjectGroups([card], new Map([[card.id, items]]));
    assert.deepEqual(Array.from(grouped, group => group.key + ":" + group.entries.length), groups);
    assert.equal(items.pending, pending);
    assert.equal(items.matched, !!expected.length);
  }
});
