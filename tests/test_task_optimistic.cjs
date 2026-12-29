const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {installStorage} = require("./vm_storage.cjs");

let drawn = 0;
const context = vm.createContext({URLSearchParams, addEventListener() {}, 
  canUnreject: () => false, canRestoreTodo: () => false, view: "board", renderWorkbench: () => { drawn++; },
  wb: {board: [], active: []}, setTimeout: () => 0, clearTimeout() {}, document: {activeElement: null, createElement: () => ({}), head: {append() {}}}});
installStorage(context);
for (const file of ["markdown.js", "tasks.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/static", file), "utf8"), context);
}
const run = code => vm.runInContext(code, context);
const task = (status, extra = {}) => ({id: "T1-01", project_id: "p", status, archived: false, ...extra});

test("predicted changes match the server transitions", () => {
  const source = fs.readFileSync(path.join(__dirname, "../workbench/tasks.py"), "utf8");
  const block = source.match(/TRANSITIONS = \{([\s\S]*?)\n\}/)[1];
  const server = {};
  for (const [, name, from, target] of block.matchAll(/"(\w+)": \(\{([^}]*)\}, (None|"[\w-]+")\)/g)) {
    server[name] = [from.match(/"([\w-]+)"/g).map(item => item.slice(1, -1)).sort(), target === "None" ? null : target.slice(1, -1)];
  }
  const client = run("taskTransitions");
  assert.deepEqual(Object.keys(client).sort(), Object.keys(server).sort());
  for (const name of Object.keys(server)) {
    assert.deepEqual([[...client[name][0]].sort(), client[name][1]], server[name], name);
  }
});

test("predictTaskChange gives the new status and editability", () => {
  assert.equal(run("predictTaskChange")(task("review"), "accept").status, "done");
  const approved = run("predictTaskChange")(task("draft"), "approve");
  assert.deepEqual({status: approved.status, editable: approved.editable}, {status: "approved", editable: false});
  assert.equal(run("predictTaskChange")(task("review"), "reject").returned_from, "review");
  assert.equal(run("predictTaskChange")(task("draft", {returned_from: ""}), "reject").returned_from, "draft");
  assert.equal(run("predictTaskChange")(task("todo", {returned_from: "draft"}), "unreject").status, "draft");
  assert.equal(run("predictTaskChange")(task("done"), "archive").archived, true);
  assert.equal(run("predictTaskChange")(task("done", {archived: true}), "unarchive").archived, false);
  assert.equal(run("predictTaskChange")(task("done"), "reopen").archived, false);
});

test("a change that the server would refuse is not predicted", () => {
  assert.equal(run("predictTaskChange")(task("approved"), "accept"), null);
  assert.equal(run("predictTaskChange")(task("todo"), "unreject"), null);
  assert.equal(run("predictTaskChange")(task("review"), "archive"), null);
});

test("changeTask redraws before the server answers and merges the reply", async () => {
  const mine = task("review");
  const card = task("review");
  context.mine = mine;
  run("tk").tasks = [mine];
  context.wb.board = [{id: "p", tasks: [card]}];
  drawn = 0;
  let release;
  const pending = context.changeTask(mine, "accept", () => new Promise(resolve => { release = resolve; }));
  assert.equal(mine.status, "done");
  assert.equal(card.status, "done");
  assert.equal(drawn, 1);
  release({id: "T1-01", status: "done", completed: "now"});
  await pending;
  assert.equal(card.completed, "now");
  assert.equal(drawn, 2);
});

test("changeTask rolls the local change back when the server refuses", async () => {
  const mine = task("review");
  run("tk").tasks = [mine];
  context.wb.board = [];
  drawn = 0;
  await assert.rejects(context.changeTask(mine, "accept", () => Promise.reject(new Error("no"))), /no/);
  assert.equal(mine.status, "review");
  assert.equal(drawn, 2);
});
