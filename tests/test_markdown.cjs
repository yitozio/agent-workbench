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

const raw = String.raw;
assert.equal(render(raw`$x < y$`), "<p>$x &lt; y$</p>");
context.katex = require("../web/static/vendor/katex/katex.min.js");
const inlineMath = render(raw`**$A_{\text{mesh}}$** 与 \(x^2 + y^2\)`, null, {paths: true});
assert.equal((inlineMath.match(/class="katex"/g) || []).length, 2);
assert.match(inlineMath, /<strong><span class="katex">/);
assert.equal((render(raw`$$
E = mc^2
$$
\[ \frac{a}{b} \]
$$ z $$`).match(/class="katex-display"/g) || []).length, 3);
assert.equal(render("`$x$`\n\n```\n$$ x $$\n```"), "<p><code>$x$</code></p><pre><code>$$ x $$</code></pre>");
assert.equal(render("预算 $100，约 $5 到 $10"), "<p>预算 $100，约 $5 到 $10</p>");
assert.match(render(raw`$\frac{$`), /katex-error/);
const unsafeMath = render(raw`$\href{javascript:alert(1)}{x}$ <script>alert(1)</script>`);
assert.doesNotMatch(unsafeMath, /<script|href="javascript:/i);
assert.match(unsafeMath, /&lt;script&gt;/);

// 列表项与段落内的行内 $$...$$ / \[...\]
const inlineDisplay = render(raw`- 公式：$$E = mc^2$$
- 段落内 \[a^2 + b^2 = c^2\] 完成`);
assert.equal((inlineDisplay.match(/class="katex-display"/g) || []).length, 2);

// 有序列表内缩进的多行块级公式不打断编号
const orderedWithMath = render(raw`1. 第一步推导：
   $$
   a^2 + b^2 = c^2
   $$
2. 第二步结论`);
assert.equal((orderedWithMath.match(/<ol>/g) || []).length, 1);
assert.equal((orderedWithMath.match(/<li>/g) || []).length, 2);
assert.match(orderedWithMath, /class="md-display-math"/);

// 表格单元格内公式竖线 $|x|$ 与行内代码 `a|b` 不拆列
const mathTable = render(raw`| 表达式 | 说明 |
| --- | --- |
| $|x|$ | 绝对值 |
| ` + "`a|b`" + raw` | 按位或 |`);
assert.equal((mathTable.match(/<td>/g) || []).length, 4);
assert.match(mathTable, /class="katex"/);
assert.match(mathTable, /<code>a\|b<\/code>/);

// 转义 \$100 渲染为 $100，普通金额保持原样，代码内 \$100 保持原样
assert.equal(render(raw`价格是 \$100，预算 $100，约 $5 到 $10`), "<p>价格是 $100，预算 $100，约 $5 到 $10</p>");
assert.equal(render("`\\$100`"), "<p><code>\\$100</code></p>");

// 截图同款嵌套列表 + 行内代码 + 本地路径 + LaTeX 公式混排
const nestedPromptSample = render([
  raw`- **实验一**：拟合 $\ln R$ 曲线`,
  raw`  1. 检查温度参数 $B > 0$ 且环境温度 $\ge 20\text{℃}$，要求 $R^2 \ge 0.99$。`,
  raw`  2. 参数说明：$B$ 为材料常数，$\alpha$ 为温度系数，$E_a$ 为活化能，$R^2$ 为决定系数，数量级 $10^n$。`,
  raw`  3. 输出脚本 ` + "`fit_curve.py`" + raw` 到 ` + "`scripts/fit_curve.py`" + raw`。`,
].join("\n"), null, {paths: true});
assert.equal((nestedPromptSample.match(/class="katex"/g) || []).length, 9);
assert.doesNotMatch(nestedPromptSample.replace(/<[^>]+>/g, ""), /\$/);
assert.match(nestedPromptSample, /class="md-path"/);
console.log("Markdown LaTeX rendering and boundary cases passed");
