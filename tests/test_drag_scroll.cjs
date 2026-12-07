const assert = require("node:assert/strict");
const {dragScrollSpeed} = require("../web/static/drag-scroll.js");

for (const y of [-1, 60, 400, 740, 801]) assert.equal(dragScrollSpeed(y, 800, 60), 0);
assert.equal(dragScrollSpeed(0, 800), -24);
assert.equal(dragScrollSpeed(800, 800), 24);
assert.equal(dragScrollSpeed(30, 800), -14);
assert.equal(dragScrollSpeed(770, 800), 14);
assert.equal(dragScrollSpeed(59, 800), -4);
assert.equal(dragScrollSpeed(741, 800), 4);
assert.equal(dragScrollSpeed(20, 40), 0);