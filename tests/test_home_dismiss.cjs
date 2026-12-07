const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("web/static/workbench.js", "utf8").replaceAll("\r\n", "\n");
const start = source.indexOf("let unsavedHintTimer");
const code = source.slice(start, source.indexOf("function fitTextarea", start));

function setup(view, {dirty = false, overlay = false} = {}) {
  const inside = {}, calls = {closed: 0, removed: 0};
  const row = {contains: () => false, matches: () => true, focus() {}, setAttribute() {},
    classList: {remove() {}}, querySelector: () => null};
  const panel = {contains: node => node === inside, closest: () => null, remove: () => calls.removed++,
    classList: {contains: () => false}, previousElementSibling: row, querySelector: () => null};
  const context = {view, busy: false, wb: {editing: {dirty}}, tk: {picked: new Set()},
    $: id => ({querySelector: () => id === view + "-view" ? panel : null}),
    currentOutlookEditor: () => null, getSelection: () => null, setTimeout, clearTimeout,
    closeEditor: () => calls.closed++,
    document: {documentElement: {clientWidth: 1000, closest: () => null}, querySelector: () => overlay ? {} : null}};
  vm.createContext(context);
  vm.runInContext(code, context);
  const outside = {closest: () => null};
  const press = target => context.dismissInlineDetailOutside({button: 0, clientX: 1005, target, preventDefault() {}});
  const escape = (extra = {}) => context.closeInlineDetailOnEscape({key: "Escape", target: outside,
    preventDefault() {}, stopPropagation() {}, ...extra});
  return {context, calls, inside, outside, press, escape};
}

for (const view of ["home", "board"]) {
  let t = setup(view);
  t.inside.closest = () => null;
  t.press(t.inside);
  t.press(t.context.document.documentElement); // page scrollbar
  assert.equal(t.calls.removed, 0, view);
  t.press(t.outside);
  assert.equal(t.calls.removed, 1, view);
  assert.equal(t.context.wb.editing, null, view);

  t = setup(view, {dirty: true});
  t.press(t.outside);
  assert.equal(t.calls.removed, 0, view + " unsaved text");

  t = setup(view);
  t.escape({defaultPrevented: true});
  assert.equal(t.calls.closed, 0, view);
  t.escape();
  assert.equal(t.calls.closed, 1, view);

  t = setup(view, {overlay: true});
  t.escape();
  assert.equal(t.calls.closed, 0, view + " overlay");
}
const other = setup("projects");
other.escape();
other.press(other.outside);
assert.deepEqual(other.calls, {closed: 0, removed: 0});
