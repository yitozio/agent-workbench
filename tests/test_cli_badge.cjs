const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {runInNewContext} = require("node:vm");

const script = readFileSync(join(__dirname, "../web/static/tasks.js"), "utf8");
let preference;
let clicked;
const runs = ["model-A", "model-B", ""].map((model, index) => ({
  id: index, agent: "codex", project: "p", tasks: [String(index)], model, effort: ["high", "low", ""][index],
  result: "running", started: new Date().toISOString(),
}));
const {activeCLIRunBadge, cliBadgeMode, taskDispatchMarker} = runInNewContext(
  script.slice(script.indexOf("const CLI_SILENT_THRESHOLD_MS"), script.indexOf("function batchWaitingTasks")) +
  "\n({activeCLIRunBadge, cliBadgeMode, taskDispatchMarker});", {
    taskActiveSchedule: task => task.schedule,
    scheduleStageText: schedule => schedule.stage === "planning" ? "定时规划" : "定时执行",
    scheduleShortText: () => "22:00",
    scheduleFullText: () => "22:00",
    readStored: (_, fallback) => preference ?? fallback,
    agentStatsData: {agents: [{name: "Codex", active_runs: runs}]},
    el: (tag, attrs, label) => ({tag, attrs, label}),
    openCLIRuns: (agent, id) => { clicked = [agent, id]; },
  });
const badge = id => activeCLIRunBadge({id: String(id), project_id: "p"});
for (const value of [undefined, "bad", ["agent"], "agent"]) {
  preference = value;
  assert.equal(cliBadgeMode(), "agent");
  assert.equal(badge(1).label, "Codex 运行中");
}
preference = "both";
assert.equal(badge(1).label, "Codex · model-B (low) 运行中");
assert.equal(badge(2).label, "Codex · CLI 默认 运行中");
preference = "model";
assert.equal(badge(1).label, "model-B (low) 运行中");
assert.equal(badge(2).label, "CLI 默认 运行中");
assert.equal(badge(3), null);
runs[1].last_output_at = new Date(Date.now() - 360000).toISOString();
assert.equal(badge(1).label, "model-B (low) CLI 静默 6m");
assert.match(badge(1).attrs.title, /Codex · model-B/);
let stopped = false;
badge(1).attrs.onclick({preventDefault() {}, stopPropagation() { stopped = true; }});
assert.deepEqual(clicked, ["codex", 1]);
assert.ok(stopped);
runs[1].result = "done";
assert.equal(badge(1), null);

const recent = new Date().toISOString();
const planning = {id: "plan", project_id: "p", status: "planning", planner: "Claude",
  executor: "wrong", dispatched: recent};
const scheduled = stage => ({id: stage, project_id: "p", schedule: {
  stage, status: "pending", agent_name: "Codex", model: "model-A", effort: stage === "planning" ? "high" : "low", due: planning.dispatched
}});
for (const [mode, identity] of [["agent", "Codex"], ["both", "Codex · model-A (high)"], ["model", "model-A (high)"]]) {
  preference = mode;
  const known = {...planning, dispatch_identity_at: planning.dispatched,
    dispatch_identity_stage: "planning", dispatch_agent: "Codex", dispatch_model: "model-A", dispatch_effort: "high"};
  // Historical dispatch snapshots (snapshot equal to dispatched) no longer render identity, stage or time.
  assert.equal(taskDispatchMarker(known), null);
  assert.equal(taskDispatchMarker({...known, status: "queued"}), null);
  assert.equal(taskDispatchMarker({...known, status: "draft"}), null);
  assert.equal(taskDispatchMarker({...known, status: "approved"}), null);
  assert.equal(taskDispatchMarker({...known, status: "review"}), null);
  assert.equal(taskDispatchMarker({...known, status: "done"}), null);
  assert.equal(taskDispatchMarker({...known, status: "todo"}), null);
  assert.equal(taskDispatchMarker({...known, status: "blocked"}), null);
  assert.equal(taskDispatchMarker(known)?.label?.includes("已规划") ?? false, false);
  assert.equal(taskDispatchMarker(scheduled("planning")).label, identity + " 定时规划 22:00");
  assert.match(taskDispatchMarker(scheduled("execution")).label, /定时执行 22:00/);
}
preference = "both";
assert.equal(taskDispatchMarker(planning), null);
assert.equal(activeCLIRunBadge({id: "0", project_id: "other"}), null);

// Anomaly reminders stay available without showing the Agent identity.
const stale = new Date(Date.now() - 3 * 3600000).toISOString();
const planningOverdue = taskDispatchMarker({id: "overdue", project_id: "p", status: "planning", dispatched: stale, planner: "Claude"});
assert.equal(planningOverdue.label, "规划超时");
assert.match(planningOverdue.attrs.title, /规划已超过 2 小时/);
const queuedOverdue = taskDispatchMarker({id: "overdue", project_id: "p", status: "queued", dispatched: stale, executor: "Claude"});
assert.equal(queuedOverdue.label, "派发超时");
assert.match(queuedOverdue.attrs.title, /派发 2 小时未开始/);
assert.equal(taskDispatchMarker({id: "stale", project_id: "p", status: "in-progress", updated: stale}).label, "可能已中断");

const reservation = scheduled("planning");
reservation.schedule.status = "starting";
assert.match(taskDispatchMarker(reservation).label, /触发中 22:00/);
assert.match(taskDispatchMarker(reservation).attrs.class, /is-starting/);
reservation.schedule.status = "missed";
assert.match(taskDispatchMarker(reservation).label, /已错过 22:00/);
assert.match(taskDispatchMarker(reservation).attrs.class, /is-missed/);
reservation.schedule = null;
assert.equal(taskDispatchMarker(reservation), null);
