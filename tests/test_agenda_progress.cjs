const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const vm = require("node:vm");

const source = readFileSync("web/static/workbench.js", "utf8");
const start = source.indexOf("function isAgendaInProgress(");
const end = source.indexOf("\nconst todayAgenda", start);
const {isAgendaInProgress, isAgendaPast} = vm.runInNewContext(source.slice(start, end) + "\n({isAgendaInProgress, isAgendaPast})");

const event = {start_at: "2026-12-02T09:00:00", end_at: "2026-12-02T10:00:00"};
const cases = [
  [event, "2026-12-02T08:59:00", false],
  [event, "2026-12-02T09:00:00", true],
  [event, "2026-12-02T09:30:00", true],
  [event, "2026-12-02T10:00:00", false],
  [{...event, all_day: true}, "2026-12-02T09:30:00", false],
  [{start_at: "2026-12-02T23:00:00", end_at: "2026-12-03T01:00:00"}, "2026-12-03T00:30:00", true],
];
for (const [item, now, expected] of cases) assert.equal(isAgendaInProgress(item, Date.parse(now)), expected, now);
const overnight = {start_at: "2026-12-01T23:00:00", end_at: "2026-12-02T01:00:00"};
const pastCases = [
  [event, "2026-12-02T09:59:00", false],
  [event, "2026-12-02T10:00:00", true],
  [event, "2026-12-02T10:01:00", true],
  [{...event, all_day: true}, "2026-12-02T10:01:00", false],
  [overnight, "2026-12-02T00:30:00", false],
  [overnight, "2026-12-02T01:00:00", true],
  [event, "2026-12-02T08:59:00", false],
];
for (const [item, now, expected] of pastCases) assert.equal(isAgendaPast(item, Date.parse(now)), expected, now);
const allDayYesterday = {all_day: true, start_at: "2026-12-01T00:00:00", end_at: "2026-12-02T00:00:00"};
const allDayToday = {all_day: true, start_at: "2026-12-02T00:00:00", end_at: "2026-12-03T00:00:00"};
for (const [item, now, expected] of [
  ...pastCases,
  [allDayYesterday, "2026-12-02T00:00:00", true],
  [allDayToday, "2026-12-02T23:59:00", false],
  [{...allDayYesterday, end_at: allDayToday.end_at}, "2026-12-02T12:00:00", false],
]) assert.equal(isAgendaPast(item, Date.parse(now), true), expected, now);
console.log("Agenda and calendar timing cases passed");
