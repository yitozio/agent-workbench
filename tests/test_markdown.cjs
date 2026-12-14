const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../web/static/markdown.js"), "utf8"), context);
const render = context.markdownHtml;

assert.equal(
  render("第一段\n段内换行\n\n\n第二段"),
  "<p>第一段<br>段内换行</p><p>第二段</p>"
);

const html = render([
  "- 提交记录",
  "",
  "A | B | C",
  ":--- | :---: | ---:",
  "| **粗体** | `x\\|y` | [链接](https://example.com) | 丢弃 |",
  "| ![图片](assets/one.png) | <script>alert(1)</script> | <img onerror=alert(1)> |",
  "| 单个 |",
  "",
  "> 引用一",
  "> **引用二**",
  "",
  "普通 | 文本",
].join("\n"), () => "/assets/one.png");

assert.match(html, /^<ul><li>提交记录<\/li><\/ul><div class="md-table"><table><thead>/);
assert.match(html, /<th class="md-align-left">A<\/th><th class="md-align-center">B<\/th><th class="md-align-right">C<\/th>/);
assert.match(html, /<strong>粗体<\/strong>.*<code>x\|y<\/code>.*<a href="https:\/\/example\.com"/);
assert.match(html, /<img src="\/assets\/one.png" alt="图片"/);
assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;.*&lt;img onerror=alert\(1\)&gt;/);
assert.doesNotMatch(html, /<script|<img onerror|丢弃/);
assert.match(html, /单个<\/td><td class="md-align-center"><\/td><td class="md-align-right"><\/td>/);
assert.match(html, /<\/tbody><\/table><\/div><blockquote>引用一<br><strong>引用二<\/strong><\/blockquote><p>普通 \| 文本<\/p>$/);
assert.equal(render("a | b\n| --- |"), "<p>a | b<br>| --- |</p>");
assert.match(render("| 单列 |\n| --- |\n普通行\n\n后续段落"), /<td>普通行<\/td>.*<p>后续段落<\/p>/);
assert.match(render("x | y\n--- | ---\na\\|b | c\n> next | quote"), /<td>a\|b<\/td>.*<blockquote>next \| quote<\/blockquote>/);
console.log("Markdown tables, quoting and HTML escaping passed");
