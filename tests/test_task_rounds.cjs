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

test("user actions are independent and default to none", () => {
  for (const text of ["- 效果：完成", "- 需要你做：无", "* 需要我做什么: 无"]) {
    assert.equal(context.taskRoundDelivery(text).userAction, "无");
  }
  assert.equal(context.taskRoundDelivery("- 需要你做：确认设置").userAction, "确认设置");
  const parsed = context.taskRoundDelivery(
    "- 效果：完成\n### 需要我做什么：\n1. 打开设置\n2. 确认名称\n- 如何验收：刷新页面"
  );
  assert.equal(parsed.userAction, "1. 打开设置\n2. 确认名称");
  assert.equal(parsed.outcome, "- 效果：完成");
  assert.equal(parsed.acceptance, "刷新页面");
});

test("nested delivery points retain first items, screenshots and distinct fields", () => {
  const parsed = context.taskRoundDelivery([
    "- 做了什么：",
    "  - **第一项完成。** 说明",
    "  - **第二项完成。** 说明",
    "- 效果：",
    "  - **初始页面。** 说明",
    "    ![](assets/one.png)",
    "  - **展开页面。** 说明",
    "    ![](assets/two.png)",
    "- 验证：通过",
    "- 未完成 / 风险：无",
    "- 需要你做：",
    "  - **确认设置。** 打开页面",
    "- 如何验收：",
    "  - **刷新页面。** 检查结果",
  ].join("\n"));
  assert.equal(parsed.execution, "- **第一项完成。** 说明\n- **第二项完成。** 说明");
  assert.match(parsed.outcome, /初始页面[\s\S]*one\.png[\s\S]*展开页面[\s\S]*two\.png[\s\S]*验证：通过[\s\S]*风险：无/);
  assert.equal(parsed.userAction, "- **确认设置。** 打开页面");
  assert.equal(parsed.acceptance, "- **刷新页面。** 检查结果");
  assert.doesNotMatch(parsed.outcome, /确认设置|刷新页面/);
});

test("requirement editor follows the source round, preserving repeated return text", () => {
  assert.equal(context.todoRequestRound({rounds:[{index:3},{index:2},{index:1}]}),1);
  assert.equal(context.todoRequestRound({rounds:[{index:3},{index:2,requirement_changed:true},{index:1}]}),2);
  assert.equal(context.todoRequestRound({rounds:[]}),undefined);
});
