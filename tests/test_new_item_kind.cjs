const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {runInThisContext} = require("node:vm");

const source = readFileSync("web/static/app.js", "utf8");
const {readLastItemKind, newItemKind} = runInThisContext(
  source.slice(source.indexOf("function readLastItemKind"), source.indexOf("function containerFilter")) +
  "\n({readLastItemKind, newItemKind})"
);
for (const page of ["home", "board", "projects", "todo"]) {
  for (const stored of [null, "event", "contact", "invalid"]) {
    assert.equal(newItemKind(page, "todo", undefined, stored), "event");
  }
  assert.equal(newItemKind(page, "event", undefined, "todo"), "todo");
}
assert.equal(newItemKind("calendar", "todo", undefined, "todo"), "event");
assert.equal(newItemKind("contacts", "todo", undefined, "event"), "contact");
for (const kind of ["event", "todo", "contact"]) {
  assert.equal(newItemKind("table", kind, undefined, "event"), kind);
}
for (const page of ["home", "todo", "calendar"]) {
  assert.equal(newItemKind(page, "todo", "event", "todo"), "event");
}
assert.equal(readLastItemKind({getItem(key) {
  assert.equal(key, "item:last-kind");
  return "todo";
}}), "todo");
assert.equal(readLastItemKind({getItem() {throw Error("Storage denied");}}), null);
assert.equal(readLastItemKind(), null);
console.log("New item defaults and unavailable storage passed");
