const assert = require("node:assert/strict");
const test = require("node:test");
const {calendarSelection, selectionRange, pruneSelection} = require("../web/static/calendar-selection");

test("selection replace, append and toggle leave the original IDs intact", () => {
  const current = new Set(["off-page", "a"]);
  assert.deepEqual([...calendarSelection(current, ["b"])], ["b"]);
  assert.deepEqual([...calendarSelection(current, ["b", "a"], "add")], ["off-page", "a", "b"]);
  assert.deepEqual([...calendarSelection(current, ["a", "b", "b"], "toggle")], ["off-page", "b"]);
  assert.deepEqual([...current], ["off-page", "a"]);
});

test("Shift selects both endpoints and falls back to the clicked ID across pages", () => {
  const visible = ["a", "b", "c", "d"];
  assert.deepEqual(selectionRange(visible, "d", "b"), ["b", "c", "d"]);
  assert.deepEqual(selectionRange(visible, "previous-page", "c"), ["c"]);
});

test("filter cleanup keeps selected IDs found on other pages", () => {
  assert.deepEqual([...pruneSelection(new Set(["a", "off-page", "removed"]), ["a", "b", "off-page"])],
    ["a", "off-page"]);
});
