const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../web/static/tasks.js"), "utf8");
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf("function taskRoundDelivery("), source.indexOf("function taskRounds(")), context);

test("delivery groups multiline Markdown, validation and acceptance without duplication", () => {
  const parsed = context.taskRoundDelivery("- 做了什么：更新界面\n- 执行结果：![验收截图](assets/one.png)\n- 验证：通过\n- 如何验收：打开看板\n打开：https://example.invalid/");
  assert.equal(parsed.execution, "更新界面");
  assert.match(parsed.outcome, /assets\/one.png.*\n- 验证：通过/);
  assert.equal(parsed.acceptance, "打开看板\n打开：https://example.invalid/");
  assert.doesNotMatch(parsed.outcome, /example.invalid/);
});
