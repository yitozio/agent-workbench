const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const scope = vm.createContext({
  document: {addEventListener() {}},
  window: {addEventListener() {}},
  setInterval() {},
  readStored: (_, fallback) => fallback,
  state: {today: "2026-12-03"},
});
for (const name of ["multi-filter", "views", "todo-filters"]) {
  const code = fs.readFileSync(path.join(__dirname, "../web/static", name + ".js"), "utf8");
  vm.runInContext(code, scope);
}

const entries = {
  list: [["a", "甲"], ["b", "乙"]],
  category: [[null, "无分类"], ["work", "工作"]],
  status: [["overdue", "已过期"], ["today", "今天到期"], ["completed", "已完成"]],
};
const items = [
  {title: "Alpha past", container_id: "a", categories: [], due_date: "2026-12-02"},
  {title: "Alpha today", container_id: "b", categories: ["work"], due_date: "2026-12-03"},
  {title: "Alpha closed", container_id: "a", categories: [], status: "completed"},
  {title: "Beta today", container_id: "a", categories: [], due_date: "2026-12-03"},
];
function query(overrides = {}, phrase = "") {
  return JSON.parse(JSON.stringify(scope.queryTodoFilters(items, {
    list: [], category: [], status: [], ...overrides,
  }, entries, phrase)));
}
const titles = result => result.rows.map(row => row.title);
assert.deepEqual(titles(query({status: ["overdue", "today"]})), ["Alpha past", "Alpha today", "Beta today"]);
assert.deepEqual(titles(query({category: [null]})), ["Alpha past", "Alpha closed", "Beta today"]);
assert.deepEqual(titles(query({list: ["a"], category: [null], status: ["overdue", "today"]}, " ALPHA ")), ["Alpha past"]);
for (const key of Object.keys(entries)) assert.deepEqual(titles(query({[key]: "none"})), []);
const counts = query({list: ["a"], category: [null], status: ["overdue", "today"]}, "alpha");
assert.deepEqual(counts.facets.list.map(option => option[3]), [1, 0]);
assert.deepEqual(counts.facets.category.map(option => option[3]), [1, 0]);
assert.deepEqual(counts.facets.status.map(option => option[3]), [1, 0, 1]);
assert.equal(counts.total, 4);
assert.equal(counts.active, true);
assert.equal(query().active, false);
assert.deepEqual([...scope.normalizeMultiFilter(["a", "removed"], ["a", "b"])], ["a"]);
assert.deepEqual([...scope.normalizeMultiFilter(["removed"], ["a", "b"])], []);
assert.equal(scope.normalizeMultiFilter("none", ["a", "b"]), "none");
const lists = [
  ["b", {id: "b"}], ["a", {id: "a"}], ["c", {id: "c", color: "#234567"}],
];
const colors = scope.assignCalendarColors(new Map(lists));
assert.deepEqual([...colors], [...scope.assignCalendarColors(new Map(lists.toReversed()))]);
assert.equal(colors.get("c"), "#234567");
assert.equal(new Set(colors.values()).size, lists.length);

const dots = ["a", "b", "c", "d", "e"].map(value => [value, value, value]);
for (const [selection, expected] of [
  [[], []], ["none", []], [["b"], ["b"]], [["d", "b"], ["b", "d"]],
  [["d", "a", "b", "c"], ["a", "b", "c"]],
]) {
  assert.deepEqual([...scope.selectedFilterDots(selection, dots)], expected);
}
console.log("Todo multi-filter tests passed");
