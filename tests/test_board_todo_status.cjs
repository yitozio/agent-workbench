const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../web/static/workbench.js"), "utf8");
const start = source.indexOf("function boardSelectionStatusActions(");
const end = source.indexOf("function paintProjectSelection(", start);

test("状态下拉框保留 Agent 操作并复用待办适用计数", () => {
  const selected = [{kind: "todo", item: {status: "done"}}, {kind: "task", item: {status: "done"}}];
  const agent = {name: "archive", count: 1};
  const reopen = {name: "reopenTodo", count: 1};
  const complete = {name: "completeTodo", count: 2};
  const context = vm.createContext({boardStatusActions(items) {
    assert.equal(items, selected);
    return [agent];
  }});
  vm.runInContext(source.slice(start, end), context);
  const actions = context.boardSelectionStatusActions(selected, [reopen, complete, {name: "deleteTodo", count: 1}]);
  assert.equal(actions.length, 3);
  assert.equal(actions[0], agent);
  assert.equal(actions[1], reopen);
  assert.equal(actions[2], complete);
});
