const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("web/static/calendar-records.js", "utf8");
const helpers = source.slice(source.indexOf("const calendarRecordHiddenKey"),
  source.indexOf("function calendarEventInputs"));
const context = vm.createContext({
  step: (day, amount) => {
    const value = new Date(day + "T00:00:00Z");
    value.setUTCDate(value.getUTCDate() + amount);
    return value.toISOString().slice(0, 10);
  },
});
const {recordEventValues, recordCalendarChoices, recordCalendarEmptyReason,
  preferredRecordCalendar, recordAllDayEndDate} = vm.runInContext(helpers + `
  ({recordEventValues, recordCalendarChoices, recordCalendarEmptyReason,
    preferredRecordCalendar, recordAllDayEndDate})`, context);

const calendars = [
  {id: "hidden", name: "隐藏", default: true, writable: true, color: "#b45309"},
  {id: "readonly", name: "只读", writable: false, color: "#a21caf"},
  {id: "orange", name: "橙色", writable: true, color: "#e67700"},
  {id: "blue", name: "蓝色", default: true, writable: true, color: "#2563eb"},
];
const hidden = new Set(["hidden"]);
const choices = recordCalendarChoices(calendars, hidden);
assert.deepEqual(choices.map(entry => entry.id), ["orange", "blue"]);
assert.equal(preferredRecordCalendar(choices, ["hidden", "missing"]).id, "blue");
assert.equal(preferredRecordCalendar(choices.slice(0, 1), ["hidden"]).id, "orange");
assert.equal(recordCalendarChoices(calendars, new Set()).length, 3);
assert.match(recordCalendarEmptyReason([], hidden), /拉取/);
assert.match(recordCalendarEmptyReason(calendars.filter(entry => entry.writable === false), hidden), /只读/);
assert.match(recordCalendarEmptyReason(calendars, new Set(["hidden", "orange", "blue"])), /隐藏/);

assert.equal(recordAllDayEndDate("2026-12-09T00:00:00", "2026-12-10T00:00:00"), "2026-12-09");
assert.equal(recordAllDayEndDate("2026-12-09T00:00:00", "2026-12-12T00:00:00"), "2026-12-11");
assert.equal(recordAllDayEndDate("2026-12-09T00:00:00", "2026-12-09T00:00:00"), "2026-12-09");

const values = input => ({...recordEventValues(input)});
assert.deepEqual(values({
  startDate: "2026-12-09", startTime: "14:30", endDate: "2026-12-09", endTime: "15:45", allDay: false,
}), {start_at: "2026-12-09T14:30", end_at: "2026-12-09T15:45"});
assert.deepEqual(values({
  startDate: "2026-12-09", startTime: "23:30", endDate: "2026-12-10", endTime: "00:30", allDay: false,
}), {start_at: "2026-12-09T23:30", end_at: "2026-12-10T00:30"});
assert.deepEqual(values({
  startDate: "2026-12-09", startTime: "09:00", endDate: "2026-12-09", endTime: "10:00", allDay: true,
}), {start_at: "2026-12-09T00:00", end_at: "2026-12-10T00:00"});
assert.deepEqual(values({
  startDate: "2026-12-09", startTime: "09:00", endDate: "2026-12-11", endTime: "10:00", allDay: true,
}), {start_at: "2026-12-09T00:00", end_at: "2026-12-12T00:00"});

assert.throws(() => recordEventValues({
  startDate: "2026-02-30", startTime: "09:00", endDate: "2026-03-02", endTime: "10:00", allDay: false,
}), /有效.*开始日期/);
assert.throws(() => recordEventValues({
  startDate: "2026-12-09", startTime: "09:00", endDate: "", endTime: "10:00", allDay: false,
}), /有效.*结束日期/);
assert.throws(() => recordEventValues({
  startDate: "2026-12-09", startTime: "09:00", endDate: "2026-12-09", endTime: "08:59", allDay: false,
}), /晚于开始时间/);
assert.throws(() => recordEventValues({
  startDate: "2026-12-09", startTime: "09:00", endDate: "2026-12-09", endTime: "09:00", allDay: false,
}), /晚于开始时间/);
assert.throws(() => recordEventValues({
  startDate: "2026-12-09", startTime: "09:00", endDate: "2026-12-08", endTime: "10:00", allDay: true,
}), /不能早于开始日期/);
assert.throws(() => recordEventValues({
  startDate: "2026-12-09", startTime: "", endDate: "2026-12-09", endTime: "10:00", allDay: false,
}), /有效.*开始时间/);

console.log("calendar record form helpers passed");
