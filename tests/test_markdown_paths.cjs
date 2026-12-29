// Local paths in task text become .md-path links (markdown(..., {paths: true})).
// The visible text is only the last path segment; data-path/title keep the full path.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const preferences = new Map();
const context = vm.createContext({localStorage: {getItem: key => preferences.get(key)}});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/static/markdown.js"), "utf8"), context);
const render = (text, options = {paths: true}) => context.markdownHtml(text, () => "/img/a.png", options);
const hint = full => full + "\n点击打开 · Ctrl+点击复制路径 · Shift+拖拽选择";
const links = html => [...html.matchAll(/<a href="#" class="md-path" draggable="false" data-path="([^"]*)"(?: data-base="([^"]*)")?/g)]
  .map(([, link, base]) => base ? [link, base] : link);
const anchors = html => [...html.matchAll(/<a href="#" class="md-path" draggable="false" data-path="([^"]*)"(?: data-base="([^"]*)")? title="([^"]*)">([\s\S]*?)<\/a>/g)]
  .map(([, link, base, title, inner]) => ({link, base: base || "", title, inner}));

// Absolute folder in code, then a relative file on the same line: the folder becomes the base.
const folder = "D:\\Work\\论文\\示例论文/.worktrees/T261204-04";
let html = render("- 如何验收：在 `" + folder + "` 打开 `docs/构思/T261204-04_示例笔记.md`。");
assert.deepEqual(links(html), [folder, ["docs/构思/T261204-04_示例笔记.md", folder]]);
assert.deepEqual(anchors(html), [
  {link: folder, base: "", title: hint(folder), inner: "<code>T261204-04</code>"},
  {link: "docs/构思/T261204-04_示例笔记.md", base: folder,
    title: hint(folder + "\\docs/构思/T261204-04_示例笔记.md"), inner: "<code>T261204-04_示例笔记.md</code>"},
]);
assert.equal((html.match(/draggable="false"/g) || []).length, 2);

// Plain-text paths end at whitespace and Chinese punctuation; trailing ASCII punctuation stays outside.
// The link text is the last name; a trailing slash on a folder stays visible.
html = render("目录 D:\\Projects\\agent-workbench\\.worktrees\\T261207-05，文件 web/static/app.js。见 docs/说明.md, progress/ 目录：tests\\fixtures\\a.json.");
assert.deepEqual(links(html), [
  "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05",
  ["web/static/app.js", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
  ["docs/说明.md", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
  ["progress/", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
  ["tests\\fixtures\\a.json", "D:\\Projects\\agent-workbench\\.worktrees\\T261207-05"],
]);
assert.deepEqual(anchors(html).map(anchor => anchor.inner),
  ["T261207-05", "app.js", "说明.md", "progress/", "a.json"]);
assert.match(html, />T261207-05<\/a>，文件/);
assert.match(html, />a\.json<\/a>\.<\/p>$/);
assert.match(html, />说明\.md<\/a>, /);
assert.match(html, />progress\/<\/a> 目录/);

// Long absolute file/directory paths and relative scripts show only the last name.
html = render("脚本 `run/Prepare-SimQueueSteady1To10W.ps1` 输出 D:\\34Experiment_APDL\\results\\apdl\\export_p01w.inp" +
  "，结果目录 D:\\34Experiment_APDL\\results\\20261226-003528，临时目录 `results/`。");
assert.deepEqual(anchors(html), [
  {link: "run/Prepare-SimQueueSteady1To10W.ps1", base: "", title: hint("run/Prepare-SimQueueSteady1To10W.ps1"),
    inner: "<code>Prepare-SimQueueSteady1To10W.ps1</code>"},
  {link: "D:\\34Experiment_APDL\\results\\apdl\\export_p01w.inp", base: "",
    title: hint("D:\\34Experiment_APDL\\results\\apdl\\export_p01w.inp"), inner: "export_p01w.inp"},
  {link: "D:\\34Experiment_APDL\\results\\20261226-003528", base: "",
    title: hint("D:\\34Experiment_APDL\\results\\20261226-003528"), inner: "20261226-003528"},
  {link: "results/", base: "D:\\34Experiment_APDL\\results\\20261226-003528",
    title: hint("D:\\34Experiment_APDL\\results\\20261226-003528\\results/"), inner: "<code>results/</code>"},
]);

// Bare file names with a known extension are recognised in prose and inline code.
html = render("修改 `PROGRESS.md` 与 `README.md`、`scripts/fit_curve.py`，不处理 `foo.bar()`、`example.com`、`os.path`、`v1.0`、`输入/输出`。");
assert.deepEqual(anchors(html), [
  {link: "PROGRESS.md", base: "", title: hint("PROGRESS.md"), inner: "<code>PROGRESS.md</code>"},
  {link: "README.md", base: "", title: hint("README.md"), inner: "<code>README.md</code>"},
  {link: "scripts/fit_curve.py", base: "", title: hint("scripts/fit_curve.py"), inner: "<code>fit_curve.py</code>"},
]);
assert.match(html, /<code>foo\.bar\(\)<\/code>/);
assert.match(html, /<code>example\.com<\/code>/);
assert.match(html, /<code>os\.path<\/code>/);
assert.match(html, /<code>v1\.0<\/code>/);

assert.deepEqual(links(render("打开：报告.md，核对 audit.csv。运行 audit.py。")), ["报告.md", "audit.csv", "audit.py"]);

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

// Unified path-link interaction in tasks.js and styles.css: configured click, Ctrl/Cmd reverses,
// Shift selects text (href temporarily removed while Shift is held), right click keeps the menu.
const tasksJs = fs.readFileSync(path.join(__dirname, "../web/static/tasks.js"), "utf8");
const withPathLinks = tasksJs.slice(tasksJs.indexOf("const pathLinkSelector"),
  tasksJs.indexOf("// 与 web/app.py 的 IMAGE_NAME"));
for (const pattern of [/event\.ctrlKey \|\| event\.metaKey/, /event\.shiftKey/, /window\.getSelection/,
                       /event\.preventDefault\(\)/, /draggable = false/, /removeAttribute\("href"\)/,
                       /setAttribute\("href"/, /showContextMenu\(event, items\)/, /"复制路径"/,
                       /"打开文件 \/ 在资源管理器中显示"/]) {
  assert.match(withPathLinks, pattern, String(pattern));
}
assert.match(tasksJs, /function taskFilePath[\s\S]*?draggable: "false"[\s\S]*?pathBaseName\(path\)/);
const stylesCss = fs.readFileSync(path.join(__dirname, "../web/static/styles.css"), "utf8");
assert.match(stylesCss, /\.md-path, a\.open-path \{[^}]*user-select: text/);

assert.deepEqual(links(render("Open: delivery/report.md, audit.csv. Verify: audit.py => PASS 10")),
  ["delivery/report.md", ["audit.csv", "delivery"], ["audit.py", "delivery"]]);
assert.deepEqual(links(render("报告.md，数据.csv。 audit.py")), ["报告.md", "数据.csv", "audit.py"]);
assert.deepEqual(links(render("https://example.com/a.csv audit.csv@example.com v1.2.3 1.5 example.com")), []);
assert.deepEqual(links(render("```\naudit.csv\n```")), []);
assert.deepEqual(links(render("[report](delivery/report.md)")), ["delivery/report.md"]);
assert.deepEqual(links(render("**audit.csv**")), ["audit.csv"]);
preferences.set("task-path-click-mode", "copy");
assert.match(anchors(render("报告.md"))[0].title, /点击复制路径 · Ctrl\+点击打开/);
preferences.set("task-path-click-mode", "open");
assert.equal(anchors(render("报告.md"))[0].title, hint("报告.md"));
console.log("markdown path links OK");
