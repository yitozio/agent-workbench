// Local paths in task text become .md-path links (markdown(..., {paths: true})).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/static/markdown.js"), "utf8"), context);
const render = (text, options = {paths: true}) => context.markdownHtml(text, () => "/img/a.png", options);
const links = html => [...html.matchAll(/<a href="#" class="md-path" data-path="([^"]*)"(?: data-base="([^"]*)")?/g)]
  .map(([, link, base]) => base ? [link, base] : link);

// Absolute folder in code, then a relative file on the same line: the folder becomes the base.
const folder = "D:\\Work\\论文\\示例论文/.worktrees/T261204-04";
let html = render("- 如何验收：在 `" + folder + "` 打开 `docs/构思/T261204-04_示例笔记.md`。");
assert.deepEqual(links(html), [folder, ["docs/构思/T261204-04_示例笔记.md", folder]]);
assert.match(html, /<a [^>]*title="D:\\Work[^"]*T261204-04\\docs\/构思\/T261204-04_示例笔记\.md"><code>docs/);

// Plain-text paths end at whitespace and Chinese punctuation; trailing ASCII punctuation stays outside.
html = render("目录 D:\\Projects\\agent-workbench\\.worktrees\\T261207-05，文件 web/static/app.js。见 docs/说明.md, progress/ 目录：tests\\fixtures\\a.json.");
assert.deepEqual(links(html), [
  "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05",
  ["web/static/app.js", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
  ["docs/说明.md", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
  ["progress/", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
  ["tests\\fixtures\\a.json", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
]);
assert.match(html, /T261207-05<\/a>，文件/);
assert.match(html, /a\.json<\/a>\.<\/p>$/);
assert.match(html, /docs\/说明\.md<\/a>, /);

// Ordinary words with slashes, branch names, globs and versions are not paths.
for (const text of ["输入/输出 and/or 1/2", "分支 agent/T261207-05，基于 feat@396aa44", "运行 tests/test_x 与 a/b.unknownext",
                    "`node --check web/static/*.js`", "C:不是路径", "比例 3/4。"]) {
  assert.deepEqual(links(render(text)), [], text);
}

// Images and web links keep their behaviour; addresses are not split into paths.
html = render("![图](assets/T261207-08/a.png) [文档](https://example.com/docs/a.md) https://example.com/x/y.md");
assert.deepEqual(links(html), []);
assert.match(html, /<button type="button" class="md-image"[^>]*><img src="\/img\/a\.png"/);
assert.match(html, /<a href="https:\/\/example\.com\/docs\/a\.md" target="_blank"/);

// Without the option (todo notes, other text) nothing changes; HTML stays escaped.
assert.deepEqual(links(render("见 docs/说明.md 和 D:\\x\\y", {})), []);
html = render("D:\\a\\<b>.md 和 `x/\"y\".md`");
assert.doesNotMatch(html, /<b>|data-path="[^"]*"[^ >]*"/);

console.log("markdown path links OK");
