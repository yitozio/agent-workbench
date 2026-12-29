"use strict";

// Small, safe Markdown renderer for task text: everything is escaped first, then a
// limited set of block and inline forms is turned into markup.
function escapeHtml(text) {
  return text.replace(/[&<>"']/g, char => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[char]);
}

// Local paths written in task text become links (options.paths): Windows absolute paths, and
// relative paths and standalone filenames with known extensions.
const pathExtensions = "md|markdown|txt|log|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|xml|html?|css|s[ac]ss|" +
  "c?js|mjs|tsx?|jsx|vue|py|pyi|ipynb|r|m|c|h|cpp|hpp|cs|java|kt|go|rs|rb|php|sql|sh|ps1|bat|cmd|wsf|vbs|" +
  "tex|bib|sty|cls|pdf|docx?|xlsx?|xlsm|pptx?|odt|rtf|png|jpe?g|gif|svg|webp|bmp|ico|mp4|mp3|wav|zip|7z|" +
  "drawio|vsdx|dwg|step|stp|stl|mat|fig|slx|npy|npz|h5|pkl|db|sqlite|exe|msi|lnk|whl";
// Ends at whitespace, Chinese punctuation, quotes, brackets or the end of the line.
const pathEnd = "(?=$|[\\s，。；：、）」』】》,;!?)*~\\]]|[.:](?:\\s|$)|&(?:#39|quot|lt|gt);)";
const absolutePath = "[A-Za-z]:[\\\\/][^\\s，。；：、（）「」『』【】《》<>\"|?*`&]*";
const relativePath = "(?:[\\w\\u3400-\\u9fff.@+-]+[\\\\/])+(?:[\\w\\u3400-\\u9fff.@+-]*\\.(?:" + pathExtensions + ")" +
  ")?";
const fileName = "[\\w\\u3400-\\u9fff][\\w\\u3400-\\u9fff.@+-]*\\.(?:" + pathExtensions + ")";
const inlineToken = new RegExp(
  "`([^`]+)`" +                                   // 1: code
  "|(!?\\[[^\\]]*\\]\\([^)\\s]+\\))" +             // 2: image or link markup, left as is
  "|(https?:\\/\\/[^\\s<]+|[\\w.+-]+@[\\w.-]+\\.[a-z]{2,})" +                      // 3: web address or email, left as is
  "|(?<![\\w\\u3400-\\u9fff.:/\\\\@-])(" + absolutePath + ")" +  // 4: absolute path
  "|(?<![\\w\\u3400-\\u9fff.:/\\\\@&#-])(" + relativePath + ")" + pathEnd +  // 5: relative path
  "|(?<![\\w\\u3400-\\u9fff./\\\\@&#-])(" + fileName + ")" + pathEnd, // 6: bare filename
  "giu");
const wholeAbsolute = new RegExp("^" + absolutePath.replace("[^\\s", "[^") + "$", "iu");
const wholeRelative = new RegExp("^" + relativePath + "$", "iu");
// A bare filename with a known extension.
const standaloneFile = new RegExp("^" + fileName + "$", "iu");

function trimPath(path) {
  const trimmed = path.replace(/[.,;:!?)\]]+$/, "");
  return [trimmed, path.slice(trimmed.length)];
}
function isLocalPath(text) {
  return wholeAbsolute.test(text) || (wholeRelative.test(text) && /[\\/]/.test(text) &&
    (/[\\/]$/.test(text) || new RegExp("\\.(?:" + pathExtensions + ")$", "i").test(text))) ||
    standaloneFile.test(text);
}
// The link text is only the last segment; a trailing slash on a directory path stays visible.
function pathBaseName(raw) {
  const trailing = (/[\\/]+$/.exec(raw) || [""])[0];
  const trimmed = raw.replace(/[\\/]+$/, "");
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  return (name || trimmed) + trailing;
}
// Hover text keeps the full path first and adds the unified interaction hint.
function taskPathClickMode() {
  try {
    return localStorage.getItem("task-path-click-mode") === "copy" ? "copy" : "open";
  } catch {
    return "open";
  }
}
function pathHint(full) {
  const actions = taskPathClickMode() === "copy" ? "点击复制路径 · Ctrl+点击打开" : "点击打开 · Ctrl+点击复制路径";
  return (full || "") + "\n" + actions + " · Shift+拖拽选择";
}
function pathLink(path, base, code) {
  const raw = path.replace(/&amp;/g, "&").replace(/&#39;/g, "'");
  const absolute = /^[A-Za-z]:[\\/]/.test(raw);
  const label = escapeHtml(pathBaseName(raw));
  const full = (base && !absolute ? base.replace(/[\\/]+$/, "") + "\\" : "") + raw;
  return '<a href="#" class="md-path" draggable="false" data-path="' + escapeHtml(raw) + '"' +
    (base && !absolute ? ' data-base="' + escapeHtml(base) + '"' : "") +
    ' title="' + escapeHtml(pathHint(full)) + '">' +
    (code ? "<code>" + label + "</code>" : label) + "</a>";
}

let katexMissingWarned = false;

function renderMath(source, tex, displayMode) {
  const katex = globalThis.katex;
  if (typeof katex?.renderToString === "function") {
    try {
      return katex.renderToString(tex, {
        displayMode, throwOnError: false, strict: "ignore", trust: false,
      });
    } catch {
      // Fall back to the original source if the renderer fails.
    }
  } else if (!katexMissingWarned) {
    katexMissingWarned = true;
    console.warn("KaTeX renderer is unavailable; rendering LaTeX source as plain text.");
  }
  return escapeHtml(source);
}

// Match code and link destinations first so their delimiters stay literal.
const mathToken = new RegExp(
  "`[^`]+`" +
  "|!?\\[[^\\]\\n]*\\]\\([^\\s)]+\\)" +
  "|https?:\\/\\/[^\\s<]+" +
  "|(?<!\\\\)\\$\\$([^`\\n]+?)(?<!\\\\)\\$\\$" +
  "|(?<!\\\\)\\\\\\[([^`\\n]+?)(?<!\\\\)\\\\\\]" +
  "|(?<!\\\\)\\\\\\(([^`\\n]+?)\\\\\\)" +
  "|(?<![\\\\$])\\$(?![\\s$])([^`$\\n]*?[^\\s`$\\\\])\\$(?![\\d$])" +
  "|(\\\\\\$)",
  "g"
);

const displayMathStart = /^\s*(\$\$|\\\[)/;

function displayMath(lines, start) {
  const opener = lines[start].trimStart().match(displayMathStart);
  if (!opener) return null;
  const close = opener[1] === "$$" ? "$$" : "\\]";
  const body = [];
  for (let end = start; end < lines.length; end++) {
    const line = end === start ? lines[end].trimStart().slice(opener[1].length) : lines[end];
    if (/^\s*```/.test(line)) return null;
    if (line.trimEnd().endsWith(close)) {
      body.push(line.trimEnd().slice(0, -close.length));
      const tex = body.join("\n").trim();
      if (tex) {
        const source = lines.slice(start, end + 1).join("\n");
        return {end, html: '<div class="md-display-math">' + renderMath(source, tex, true) + "</div>"};
      }
      return null;
    }
    if (end > start && !line.trim()) return null;
    body.push(line);
  }
  return null;
}

function inlineMarkdown(text, imageUrl, options = {}) {
  const fragments = [];
  const hold = html => {
    fragments.push(html);
    return "\u0000" + (fragments.length - 1) + "\u0000";
  };
  let base = "";
  let relativeFolder = "";
  const link = (path, code) => {
    const bare = standaloneFile.test(path);
    const html = pathLink(path, bare ? relativeFolder || base : base, code);
    if (!bare && !/^[A-Za-z]:[\\/]/.test(path) && /[\\/]/.test(path)) {
      relativeFolder = path.replace(/[^\\/]*$/, "").replace(/[\\/]+$/, "");
      if (base && relativeFolder) relativeFolder = base.replace(/[\\/]+$/, "") + "\\" + relativeFolder;
    }
    if (/^[A-Za-z]:[\\/]/.test(path)) {
      base = path.replace(/&amp;/g, "&");
      relativeFolder = "";
    }
    return html;
  };
  const protectedText = text.replace(mathToken, (match, displayDollars, displayBrackets, parens, dollars, escapedDollar) => {
    if (displayDollars !== undefined || displayBrackets !== undefined) {
      const tex = (displayDollars ?? displayBrackets).trim();
      return tex ? hold(renderMath(match, tex, true)) : match;
    }
    if (parens !== undefined || dollars !== undefined) {
      return hold(renderMath(match, parens ?? dollars, false));
    }
    if (escapedDollar !== undefined) return hold("$");
    return match;
  });
  let html = escapeHtml(protectedText).replace(inlineToken, (match, code, markup, web, absolute, relative, bare) => {
    if (code !== undefined) {
      const path = code.trim();
      return hold(options.paths && isLocalPath(path) ? link(path, true) : "<code>" + code + "</code>");
    }
    if (markup !== undefined && options.paths && !markup.startsWith("!")) {
      const destination = /\]\(([^)]+)\)$/.exec(markup)?.[1];
      if (destination && isLocalPath(destination)) return hold(link(destination, false));
    }
    if (markup !== undefined || web !== undefined || !options.paths) return match;
    const [path, rest] = trimPath(absolute ?? relative ?? bare);
    if (!path || (relative !== undefined && !isLocalPath(path))) return match;
    return hold(link(path, false)) + rest;
  });
  if (imageUrl) {
    html = html.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (original, alt, path) => {
      const url = imageUrl(path);
      if (url) {
        fragments.push('<button type="button" class="md-image" aria-label="查看大图"><img src="' +
          escapeHtml(url) + '" alt="' + alt + '" loading="lazy"></button>');
      } else if (/^https?:\/\//i.test(path)) {
        fragments.push('<a href="' + path + '" target="_blank" rel="noopener noreferrer">' +
          (alt || "查看外部图片") + '</a>');
      } else return original;
      return "\u0000" + (fragments.length - 1) + "\u0000";
    });
  }
  html = html
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return html.replace(/\u0000(\d+)\u0000/g, (_, index) => fragments[Number(index)]);
}

function tableCells(line) {
  const cells = [];
  let cell = "";
  let hasPipe = false;
  const row = line.trim();
  const inlineMathPattern = /^(?:(?<!\\)\$\$([^`\n]+?)(?<!\\)\$\$|(?<!\\)\\\[([^`\n]+?)(?<!\\)\\\]|(?<!\\)\\\(([^`\n]+?)\\\)|(?<![\\$])\$(?![\s$])([^`$\n]*?[^\s`$\\])\$(?![\d$]))/;
  for (let index = 0; index < row.length; index++) {
    const char = row[index];
    if (char === "`") {
      const close = row.indexOf("`", index + 1);
      if (close !== -1) {
        cell += row.slice(index, close + 1).replace(/\\\|/g, "|");
        index = close;
        continue;
      }
    }
    if (char === "$" || char === "\\") {
      const mathMatch = row.slice(index).match(inlineMathPattern);
      if (mathMatch) {
        cell += mathMatch[0];
        index += mathMatch[0].length - 1;
        continue;
      }
    }
    if (char === "\\" && /[\\|]/.test(row[index + 1] || "")) {
      cell += row[index + 1] === "|" ? "|" : row.slice(index, index + 2);
      index++;
    } else if (char === "|") {
      hasPipe = true;
      if (index !== 0) cells.push(cell.trim());
      cell = "";
    } else {
      cell += char;
    }
  }
  if (!hasPipe || cell || !row.endsWith("|")) cells.push(cell.trim());
  return {cells, hasPipe};
}

const tableBlockStart = /^\s*(?:```|#{1,6}\s|>|(?:[-*+]|\d+[.)])\s|(?:---|\*\*\*)\s*$)/;

function markdownTable(lines, start, inline) {
  if (start + 1 >= lines.length) return null;
  const header = tableCells(lines[start]);
  const divider = tableCells(lines[start + 1]);
  if ((!header.hasPipe && !divider.hasPipe) || !header.cells.length ||
      header.cells.length !== divider.cells.length ||
      !divider.cells.every(cell => /^:?-+:?$/.test(cell))) return null;

  const alignments = divider.cells.map(cell => {
    if (cell.endsWith(":")) return cell.startsWith(":") ? "center" : "right";
    return cell.startsWith(":") ? "left" : "";
  });
  const row = (cells, tag) => "<tr>" + alignments.map((align, index) =>
    "<" + tag + (align ? ' class="md-align-' + align + '"' : "") + ">" +
    inline(cells[index] ?? "") + "</" + tag + ">"
  ).join("") + "</tr>";
  const body = [];
  let end = start + 2;
  for (; end < lines.length && lines[end].trim() && !tableBlockStart.test(lines[end]) && !displayMathStart.test(lines[end]); end++) {
    body.push(row(tableCells(lines[end]).cells, "td"));
  }
  const html = '<div class="md-table"><table><thead>' + row(header.cells, "th") +
    "</thead><tbody>" + body.join("") + "</tbody></table></div>";
  return {html, end};
}

function markdownHtml(source, imageUrl, options = {}) {
  const inline = text => inlineMarkdown(text, imageUrl, options);
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let paragraph = [];
  const lists = [];  // stack of {type, indent}
  const flush = () => {
    if (paragraph.length) out.push("<p>" + paragraph.map(inline).join("<br>") + "</p>");
    paragraph = [];
  };
  const closeLists = (indent = -1) => {
    while (lists.length && lists.at(-1).indent > indent) out.push("</li></" + lists.pop().type + ">");
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = line.match(/^\s*```/);
    if (fence) {
      flush();
      closeLists();
      const code = [];
      while (++index < lines.length && !/^\s*```/.test(lines[index])) code.push(lines[index]);
      out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
      continue;
    }
    const formula = displayMath(lines, index);
    if (formula) {
      flush();
      if (!(lists.length && /^\s+/.test(line))) closeLists();
      out.push(formula.html);
      index = formula.end;
      continue;
    }
    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      flush();
      const indent = item[1].replace(/\t/g, "    ").length;
      const type = /\d/.test(item[2]) ? "ol" : "ul";
      closeLists(indent);
      if (lists.at(-1)?.indent === indent && lists.at(-1).type !== type) out.push("</li></" + lists.pop().type + ">");
      const top = lists.at(-1);
      if (!top || top.indent < indent) {
        out.push("<" + type + "><li>");
        lists.push({type, indent});
      } else out.push("</li><li>");
      const task = item[3].match(/^\[([ xX])\]\s+(.*)$/);
      out.push(task ? '<span class="md-check' + (task[1] === " " ? "" : " done") + '"></span>' + inline(task[2]) :
        inline(item[3]));
      continue;
    }
    if (!line.trim()) {
      flush();
      closeLists();
      continue;
    }
    const table = markdownTable(lines, index, inline);
    if (table) {
      flush();
      closeLists();
      out.push(table.html);
      index = table.end - 1;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flush();
      closeLists();
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>` + inline(heading[2]) + `</h${level}>`);
      continue;
    }
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      flush();
      closeLists();
      out.push("<hr>");
      continue;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      flush();
      closeLists();
      const quoted = [inline(quote[1])];
      while (index + 1 < lines.length) {
        const next = lines[index + 1].match(/^>\s?(.*)$/);
        if (!next) break;
        quoted.push(inline(next[1]));
        index++;
      }
      out.push("<blockquote>" + quoted.join("<br>") + "</blockquote>");
      continue;
    }
    if (lists.length && /^\s+/.test(line)) {
      out.push(" " + inline(line.trim()));
      continue;
    }
    closeLists();
    paragraph.push(line.trim());
  }
  flush();
  closeLists();
  return out.join("");
}

function markdown(source, imageUrl, options = {}) {
  const node = el("div", {class: "md"});
  node.innerHTML = markdownHtml(source || "", imageUrl, options);
  return node;
}
