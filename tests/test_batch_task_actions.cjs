const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../web/static/workbench.js"), "utf8");
const selected = [
  {kind: "task", item: {id: "running-1", status: "in-progress"}},
  {kind: "task", item: {id: "running-2", status: "in-progress"}},
  {kind: "task", item: {id: "waiting", status: "queued"}},
  {kind: "todo", item: {id: "todo", status: "open"}},
];

test("halt and redispatch are available in the status menu and batch toolbar", () => {
  const manual = source.match(/const manualTaskActions = \[([\s\S]*?)\];/)[1];
  const toolbar = source.match(/includeStatus \|\| \[([^\]]*)\]/)[1];
  for (const [name, label] of [["halt", "中止"], ["redispatch", "中止并重新派发"]]) {
    assert.ok(manual.includes(JSON.stringify(name) + ", " + JSON.stringify(label)));
    assert.ok(toolbar.includes(JSON.stringify(name)));
  }
});

for (const [name, label, status] of [
  ["halt", "中止", "approved"], ["redispatch", "中止并重新派发", "queued"],
]) {
  test(name + " confirms before requesting, skips other statuses and matches the result", async () => {
    let confirmed = false;
    let notice, toastAction, prompt;
    const calls = [];
    const context = {
      canChangeTask: task => task.status === "in-progress",
      askConfirm: async ({message}) => {
        assert.match(message, /2 个任务.*请先确认执行者已经停止/);
        return confirmed;
      },
      taskLabels: {queued: "已派发"},
      columnOf: task => task.status,
      action: async (_, execute) => execute(),
      changeTask: (_, __, send) => send(),
      taskRef: task => ({task_id: task.id}),
      api: async (path, method, body) => {
        assert.equal(path, "/tasks/action");
        assert.equal(method, "POST");
        calls.push(body);
        return {status};
      },
      selectionSkipSummary: (count, reasons) => "，跳过 " + count + " 项 " + reasons.join("、"),
      returnToast: message => {notice = message;},
      toast: (message, _, action) => {notice = message; toastAction = action;},
      button: (title, click) => ({title, click}),
      showTaskPrompt: (mode, tasks) => {prompt = {mode, tasks};},
    };
    vm.createContext(context);
    vm.runInContext(source.slice(source.indexOf("async function applyBoardBatch("),
      source.indexOf("function boardProjectKey(")), context);
    await context.changeSelectedTasks(selected, name, label);
    assert.deepEqual(calls, []);
    confirmed = true;
    await context.changeSelectedTasks(selected, name, label);
    assert.equal(calls.map(row => row.task_id).join(), "running-1,running-2");
    assert.ok(calls.every(row => row.action === name));
    assert.match(notice, /跳过 2 项.*已派发不能直接.*项目待办不适用/);
    if (name === "redispatch") {
      assert.equal(toastAction.title, "复制执行提示词");
      await toastAction.click({});
      assert.equal(prompt.mode, "executor");
      assert.equal(prompt.tasks.map(task => task.id + ":" + task.status).join(), "running-1:queued,running-2:queued");
    } else {
      assert.equal(toastAction, undefined);
    }
  });
}
