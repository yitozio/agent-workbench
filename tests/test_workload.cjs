const assert = require("node:assert/strict");
const {workloadLevels, workloadFilter, workloadGroups, workloadMonthLabels, workloadActivityMonths,
  workloadBucket, workloadDayBounds, workloadDayCell, workloadCountLabel} = require("../web/static/workload.js");
global.step = (day, days) => new Date(Date.parse(day) + days * 86400000).toISOString().slice(0, 10);
const rows = [
  {kind:"task", project_id:"p", date:"2026-12-01"},
  {kind:"todo", project_id:"q", date:"2026-12-02"},
  {kind:"event", container_id:"c", date:"2026-12-07"},
];
assert.deepEqual(workloadLevels([0, 1, 2, 3, 4, 5, 6, 7, 8]), [2, 4, 6]);
assert.deepEqual([...workloadGroups(rows, "week").keys()], ["2026-11-30", "2026-12-07"]);
assert.equal(workloadGroups(rows, "month").get("2026-12-01").length, 3);
assert.deepEqual(workloadFilter(rows, {project:["p"], container:["event:c"]}), [rows[0], rows[2]]);
assert.deepEqual(workloadFilter(rows, {kind:"none"}), []);
const days = Array.from({length: 70}, (_, i) => step("2026-11-29", i));
assert.deepEqual(workloadMonthLabels(days), [
  {column: 2, label: "12月"}, {column: 6, label: "1月"}, {column: 11, label: "2月"},
]);
assert.deepEqual(workloadActivityMonths([...rows, {...rows[0], date:"2026-10-03"}])
  .map(([month, entries]) => [month, entries.length]), [["2026-12-01", 3], ["2026-10-01", 1]]);
// Day grid starts each column on Monday (row 2) and ends on Sunday (row 8).
assert.equal(workloadBucket("2026-12-06", "week"), "2026-11-30");
assert.deepEqual(workloadDayBounds("2025-12-07", "2026-12-06"), ["2025-12-01", "2026-12-06"]);
const [first] = workloadDayBounds("2025-12-07", "2026-12-06");
assert.deepEqual(workloadDayCell("2025-12-01", first), {row: 2, column: 2}, "Monday is the first row");
assert.deepEqual(workloadDayCell("2025-12-07", first), {row: 8, column: 2}, "Sunday is the last row of the same column");
assert.deepEqual(workloadDayCell("2025-12-08", first), {row: 2, column: 3}, "the next Monday starts a new column");
// Across the new year: 2025-12-29 is a Monday, 2026-01-01 a Thursday, 2026-01-04 a Sunday.
assert.deepEqual(workloadDayCell("2025-12-29", first), {row: 2, column: 6});
assert.deepEqual(workloadDayCell("2026-01-01", first), {row: 5, column: 6});
assert.deepEqual(workloadDayCell("2026-01-04", first), {row: 8, column: 6});
assert.deepEqual(workloadDayBounds("2026-01-01", "2026-12-31"), ["2025-12-29", "2027-01-03"]);
assert.deepEqual([0, 1, 42, 99, 100, 250].map(workloadCountLabel), ["", "1", "42", "99", "99+", "99+"]);
console.log("Workload aggregation and filtering passed");

const {workloadQuotaSeries, workloadMetricRange} = require("../web/static/workload.js");
assert.deepEqual(workloadMetricRange("today", "2026-12-28"),
  ["2026-12-28T00:00:00+08:00", "2026-12-29T00:00:00+08:00"]);
const series = workloadQuotaSeries([
  {agent:"codex", sampled:"2026-12-27T23:00:00+08:00", windows:[{label:"5h",remaining:20},{label:"week",remaining:30}]},
  {agent:"codex", sampled:"2026-12-28T01:00:00+08:00", windows:[{label:"5h",remaining:100}]},
  {agent:"antigravity", sampled:"2026-12-28T01:00:00+08:00", windows:[{label:"5h",remaining:70}]},
  {agent:"codex", status:"failed", windows:[]}
]);
assert.deepEqual(series.map(([key, points]) => [key, points.map(p => p.remaining)]),
  [["codex · 5h",[20,100]],["codex · week",[30]],["antigravity · 5h",[70]]]);
