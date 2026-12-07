const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("web/static/app.js", "utf8");
const definition = source.slice(source.indexOf("function eventFormRange"), source.indexOf("function dateControl"));
const range = vm.runInThisContext(definition + "\n eventFormRange");
const a = "2026-12-01T09:00";
const b = "2026-12-01T10:00";
const c = "2026-12-01T11:00";
assert.deepEqual(range(a, "", "", false, false), [a, b]);
assert.deepEqual(range("", b, "", false, false), [a, b]);
assert.deepEqual(range(b, b, a, true, false), [b, c]);
assert.deepEqual(range(b, c, a, false, false), [b, c]);
assert.deepEqual(range("2026-12-01T23:30", "", "", false, false),
  ["2026-12-01T23:30", "2026-12-02T00:30"]);
assert.deepEqual(range("2026-12-01", "", "", false, true), ["2026-12-01", "2026-12-01"]);
