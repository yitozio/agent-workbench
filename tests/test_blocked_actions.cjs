const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// canUnreject / canRestoreTodo live in workbench.js; the todo branch is evaluated for every status.
const context = vm.createContext({URLSearchParams, addEventListener() {}, localStorage: {getItem: () => null},
  readStored: (_key, fallback) => fallback,
  document: {createElement: () => ({}), head: {append() {}}},
  canUnreject: () => false, canRestoreTodo: () => false});
for (const file of ["markdown.js", "tasks.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/static", file), "utf8"), context);
}
const blocked = {id: "T261209-01", project_id: "p1", status: "blocked", editable: true, title: "发布 v0.3.0"};

test("blocked tasks offer 标为待审核 and 标为已完成 without changing the primary button", () => {
  const actions = context.taskNextActions(blocked);
  const byName = Object.fromEntries(actions.map(action => [action.name, action]));
  assert.equal(actions[0].name, "approve");
  assert.equal(actions[0].label, "重新批准");
  assert.equal(actions[0].kind, "primary");
  assert.equal(byName.dispatch.label, "标为已派发");
  assert.equal(byName.mark_review.label, "标为待审核");
  assert.equal(byName.mark_done.label, "标为已完成");
  assert.equal(byName.mark_review.kind, "normal");
  assert.equal(byName.mark_done.kind, "normal");
});

test("only blocked tasks get the manual mark actions", () => {
  for (const status of ["todo", "draft", "approved", "queued", "in-progress", "review", "done", "closed"]) {
    const names = context.taskNextActions({...blocked, status}).map(action => action.name);
    assert.ok(!names.includes("dispatch"));
    assert.ok(!names.includes("mark_review") && !names.includes("mark_done"), status);
  }
  const archived = context.taskNextActions({...blocked, archived: true}).map(action => action.name);
  assert.equal(archived.join(), "unarchive");
});

test("batch status menu lists the mark actions", () => {
  const source = fs.readFileSync(path.join(__dirname, "../web/static/workbench.js"), "utf8");
  const manual = source.match(/const manualTaskActions = \[([\s\S]*?)\];/)[1];
  assert.ok(manual.includes('["mark_review", "标为待审核"]') && manual.includes('["mark_done", "标为已完成"]'));
  const batch = source.match(/includeStatus \|\| \[([^\]]*)\]/)[1];
  assert.ok(manual.includes('["dispatch", "标为已派发"]'));
  assert.ok(batch.includes('"dispatch"'));
  assert.ok(batch.includes('"mark_review"') && batch.includes('"mark_done"'));
});
