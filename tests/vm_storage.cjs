const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../web/static/workbench.js"), "utf8");

function installStorage(context) {
  const values = new Map();
  context.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  vm.runInContext(source.slice(source.indexOf("function readStored("),
    source.indexOf("function projectGroupKey(")), context);
  assert.equal(context.readStored("fixture", "fallback"), "fallback");
  context.writeStored("fixture", false);
  assert.equal(context.readStored("fixture", true), false);
  context.localStorage.removeItem("fixture");
  assert.equal(context.readStored("fixture", "fallback"), "fallback");
}

module.exports = {installStorage};
