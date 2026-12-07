const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const {runInNewContext} = require("node:vm");

const script = readFileSync(join(__dirname, "../web/static/workbench.js"), "utf8");
const preferences = {};
const {projectGroupKey, isProjectGroupCollapsed, withProjectGroupsCollapsed} = runInNewContext(
  script.slice(script.indexOf("function projectGroupKey("), script.indexOf("async function setProjectGroupsCollapsed(")) +
  "\n({projectGroupKey, isProjectGroupCollapsed, withProjectGroupsCollapsed});"
);

assert.equal(isProjectGroupCollapsed(preferences, "status", "done"), false);
assert.notEqual(projectGroupKey("source", "review"), projectGroupKey("status", "review"));
const folded = withProjectGroupsCollapsed(preferences, "source", ["D:\\Research", "review"], true);
assert.equal(isProjectGroupCollapsed(folded, "source", "d:\\research"), true);
assert.equal(isProjectGroupCollapsed(folded, "status", "review"), false);
assert.equal(isProjectGroupCollapsed(preferences, "source", "review"), false);
const saved = JSON.parse(JSON.stringify(folded));
const expanded = withProjectGroupsCollapsed(saved, "source", ["d:\\research"], false);
assert.equal(isProjectGroupCollapsed(expanded, "source", "D:\\Research"), false);
assert.equal(isProjectGroupCollapsed(expanded, "source", "review"), true);
