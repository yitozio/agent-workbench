const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {installStorage} = require("./vm_storage.cjs");

const context = vm.createContext({URLSearchParams, addEventListener() {}, document: {createElement: () => ({}), head: {append() {}}}});
installStorage(context);
for (const file of ["markdown.js", "tasks.js"]) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/static", file), "utf8"), context);
}
const task = {id: "T261206-04", project_id: "p1"};
const render = text => context.markdownHtml(text, src => context.imageMarkdownUrl("task", task, src));
const image = src => {
  const query = new URLSearchParams({project_id: "p1", path: src}).toString().replace("&", "&amp;");
  assert.ok(render(`![截图](${src})`).includes(`<img src="/api/tasks/image?${query}" alt="截图"`), src);
};
const raw = src => assert.equal(render(`![](${src})`), `<p>![](${src})</p>`, src);

// 执行者自己命名、中文、大写扩展名、其他任务编号、旧的时间戳文件名
image("assets/T261206-04/board.png");
image("assets/T261206-04/看板-1.JPG");
image("assets/T261206-01/readme_top.v2.jpeg");
image("assets/T261206-04/20261206-174722.png");
for (const src of ["assets/T261206-04/../x.png", "assets/T261206-04/sub/x.png", "assets/T261206-04/.x.png",
  "assets/T261206-04/x.svg", "assets/T261206-04/x.txt", "assets/bad/x.png", "todo-assets/1/x.png",
  "assets/T261206-04/" + "x".repeat(97) + ".png"]) raw(src);
const todo = {id: 3, project_id: "p1"};
assert.ok(context.imageMarkdownUrl("todo", todo, "todo-assets/7/草图.webp"));
assert.equal(context.imageMarkdownUrl("todo", todo, "assets/T261206-04/x.png"), null);
console.log("Task image paths passed");
