const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {runInNewContext} = require("node:vm");

const script = readFileSync(join(__dirname, "../web/static/agent-dispatch.js"), "utf8");
const {summarizeCLITaskStatuses} = runInNewContext(
  script.slice(script.indexOf("const cliTaskStatusPriority"), script.indexOf("const cliStoppingIds")) +
  "\n({summarizeCLITaskStatuses});", {});

// 混合状态的 5 个任务按主状态优先级取主状态，并标出总数。
const mixed = summarizeCLITaskStatuses([
  {id: "T1", status: "done", label: "已完成"},
  {id: "T2", status: "queued", label: "已排队"},
  {id: "T3", status: "blocked", label: "待确认"},
  {id: "T4", status: "review", label: "待审核"},
  {id: "T5", status: "done", label: "已完成"},
]);
assert.equal(mixed.status, "blocked");
assert.equal(mixed.label, "待确认 (5)");
assert.equal(mixed.title, "T1：已完成\nT2：已排队\nT3：待确认\nT4：待审核\nT5：已完成");
assert.equal(mixed.all.length, 5);
assert.doesNotMatch(mixed.label, /\+/);

// 同状态多任务也显示总数，不再用 ×N。
const same = summarizeCLITaskStatuses([
  {id: "T1", status: "blocked", label: "待确认"},
  {id: "T2", status: "blocked", label: "待确认"},
]);
assert.equal(same.status, "blocked");
assert.equal(same.label, "待确认 (2)");
assert.equal(same.title, "T1：待确认\nT2：待确认");

// 单任务省略数字。
const single = summarizeCLITaskStatuses([{id: "T1", status: "blocked", label: "待确认"}]);
assert.equal(single.label, "待确认");
assert.equal(single.title, "T1：待确认");

// 空列表、无编号条目不显示徽标；无编号条目不计入总数。
assert.equal(summarizeCLITaskStatuses([]), null);
assert.equal(summarizeCLITaskStatuses(null), null);
assert.equal(summarizeCLITaskStatuses(undefined), null);
assert.equal(summarizeCLITaskStatuses([{status: "blocked", label: "待确认"}]), null);
assert.equal(summarizeCLITaskStatuses([
  {id: "T1", status: "blocked", label: "待确认"},
  {status: "blocked", label: "待确认"},
]).label, "待确认");

// 未列出的状态排在已知状态之后。
const unknown = summarizeCLITaskStatuses([
  {id: "T1", status: "mystery", label: "未知状态"},
  {id: "T2", status: "closed", label: "已关闭"},
  {id: "T3", status: "mystery", label: "未知状态"},
]);
assert.equal(unknown.status, "closed");
assert.equal(unknown.label, "已关闭 (3)");

console.log("CLI task summary checks passed");
