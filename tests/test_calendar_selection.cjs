const assert = require("node:assert/strict");
const {calendarIntersects, calendarSelection, calendarDayOffset, calendarWritableIds} =
  require("../web/static/calendar-selection.js");

const box = {left: 10, right: 20, top: 10, bottom: 20};
assert.equal(calendarIntersects(box, {left: 20, right: 30, top: 15, bottom: 25}), true);
assert.equal(calendarIntersects(box, {left: 21, right: 30, top: 15, bottom: 25}), false);
assert.equal(calendarIntersects(box, {left: 15, right: 30, top: 21, bottom: 25}), false);
const original = new Set(["a", "b"]);
assert.deepEqual([...calendarSelection(original, ["b", "b", "c"], "toggle")], ["a", "c"]);
assert.deepEqual([...calendarSelection(original, ["b", "b", "c"], "add")], ["a", "b", "c"]);
assert.deepEqual([...calendarSelection(original, ["b", "b"])], ["b"]);
assert.deepEqual([...original], ["a", "b"]);
assert.equal(calendarDayOffset("2026-12-31", "2027-01-01"), 1);
assert.equal(calendarDayOffset("2024-03-01", "2024-02-28"), -2);
const items = [{local_id: "a"}, {local_id: "a"}, {local_id: "b", is_readonly: true},
  {local_id: "c", sync_state: "conflict"}, {local_id: "d", sync_state: "deleted"}];
assert.deepEqual(calendarWritableIds(items, item => !item.is_readonly && !["conflict", "deleted"].includes(item.sync_state)), ["a"]);
console.log("calendar selection checks passed");
