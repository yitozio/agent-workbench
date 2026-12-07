"use strict";

// Quick capture on the 日历 / 待办 pages: type free text, get an editable table of events and todos,
// then add them all at once (as local items, pushed to Outlook with 预览并推送 as usual).
// Also pulls the latest from Outlook when those pages open and every few minutes after.
const qc = {rows: [], checks: [], timer: null, open: readQuickOpen()};
const quickStatus = {new: "可新增", duplicate: "已存在", error: "有问题"};

// The panel stays folded away behind the 「快速录入」 button until asked for.
function readQuickOpen() {
  try { return localStorage.getItem("quick-open") === "1"; } catch { return false; }
}
function setQuickOpen(open) {
  qc.open = open;
  try { localStorage.setItem("quick-open", open ? "1" : "0"); } catch {}
  renderQuick();
  if (open) $("quick-text")?.focus();
}

function quickKind() {
  return view === "todo" ? "todo" : "event";
}

function renderQuick() {
  const host = $("quick-capture");
  const shown = view === "calendar" || view === "todo";
  const buttons = $("quick-buttons");
  buttons.hidden = !shown;
  if (shown && !buttons.dataset.ready) {
    buttons.dataset.ready = "1";
    buttons.append(button("快速录入", () => setQuickOpen(!qc.open), "outline", {id: "quick-open",
      title: "一次输入多条日程或待办，自动识别后统一新增"}), autoPullControl());
  }
  $("quick-open")?.setAttribute("aria-pressed", String(qc.open && shown));
  host.hidden = !shown || !qc.open;
  if (host.hidden) return;
  if (!host.dataset.ready) buildQuick(host);
  $("quick-text").placeholder = view === "todo" ?
    "一行一条，例如：\n周五前 交基金申请书（附预算表）\n明天 记得给王老师回邮件" :
    "一行一条，例如：\n明天下午2点半到4点 项目评审 在3楼会议室\n12月3日 14:00 和王老师讨论论文（带上打印稿）\n下周三前 提交基金申请书";
  drawQuickRows();
}

function buildQuick(host) {
  host.dataset.ready = "1";
  const text = el("textarea", {id: "quick-text", rows: "4", "aria-label": "输入要识别的日程或待办"});
  const parse = button("识别", () => quickParse(parse), "primary", {id: "quick-parse", title: "Ctrl+Enter"});
  text.addEventListener("keydown", event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      event.stopPropagation();
      quickParse(parse);
    }
  });
  const toggle = button("收起", () => setQuickOpen(false), "link", {id: "quick-toggle"});
  host.replaceChildren(
    el("div", {class: "quick-head"}, el("h2", {}, "快速录入"),
      el("span", {class: "wb-hint"}, "自动识别日期、时间、地点、备注；写「截止 / 之前 / 前提交」等会识别为待办。"), toggle),
    el("div", {id: "quick-body"},
      el("div", {class: "quick-input"}, text, el("div", {class: "quick-actions"}, parse,
        button("清空", () => {
          text.value = "";
          qc.rows = [];
          qc.checks = [];
          drawQuickRows();
        }, "outline"))),
      el("div", {id: "quick-rows"})));
}

async function quickParse(control) {
  const text = $("quick-text").value;
  if (!text.trim()) return $("quick-text").focus();
  await action(control, async () => {
    const result = await api("/quick/parse", "POST", {text, kind: quickKind()});
    qc.rows = result.rows;
    qc.checks = result.checks;
    drawQuickRows();
  });
}

let quickCheckTimer = null;
function quickRecheck() {
  clearTimeout(quickCheckTimer);
  quickCheckTimer = setTimeout(async () => {
    if (!qc.rows.length) return;
    try {
      qc.checks = (await api("/quick/check", "POST", {rows: qc.rows})).checks;
      paintQuickChecks();
    } catch (error) {
      toast(error.message, "error");
    }
  }, 350);
}

function paintQuickChecks() {
  document.querySelectorAll("#quick-rows tbody tr").forEach((row, index) => {
    const check = qc.checks[index] || {status: "error", message: ""};
    const cell = row.querySelector(".quick-status");
    const note = check.message || qc.rows[index].hint;
    cell.replaceChildren(badge(check.status, quickStatus[check.status] || check.status), ...(note ? [el("small", {}, note)] : []));
  });
  const ready = qc.checks.filter(check => check.status === "new").length;
  const add = $("quick-add");
  if (add) {
    add.disabled = !ready;
    add.textContent = "新增 " + ready + " 条到本地";
  }
}

function drawQuickRows() {
  const host = $("quick-rows");
  if (!host) return;
  if (!qc.rows.length) {
    host.replaceChildren();
    return;
  }
  const cellInput = (row, key, attrs = {}) => {
    const control = input(attrs.type || "text", row[key] || "", {...attrs, "aria-label": attrs.label});
    control.addEventListener("input", () => {
      row[key] = control.value;
      quickRecheck();
    });
    return control;
  };
  const body = qc.rows.map((row, index) => {
    const kind = select([["event", "日程"], ["todo", "待办"]], row.kind, {"aria-label": "类型"});
    const time = cellInput(row, "time", {label: "时间", placeholder: row.kind === "todo" ? "—" : "全天"});
    time.disabled = row.kind === "todo";
    kind.addEventListener("change", () => {
      row.kind = kind.value;
      time.disabled = row.kind === "todo";
      time.placeholder = row.kind === "todo" ? "—" : "全天";
      quickRecheck();
    });
    return el("tr", {},
      el("td", {}, kind),
      el("td", {}, cellInput(row, "date", {type: "date", label: "日期"})),
      el("td", {}, time),
      el("td", {}, cellInput(row, "title", {label: "标题"})),
      el("td", {}, cellInput(row, "location", {label: "地点"})),
      el("td", {}, cellInput(row, "notes", {label: "备注"})),
      el("td", {class: "quick-status"}),
      el("td", {}, button("×", () => {
        qc.rows.splice(index, 1);
        qc.checks.splice(index, 1);
        drawQuickRows();
      }, "icon-btn", {title: "去掉这一行", "aria-label": "去掉这一行"})));
  });
  const add = button("新增", event => quickCommit(event.currentTarget), "primary", {id: "quick-add"});
  host.replaceChildren(
    el("div", {class: "quick-table"}, el("table", {class: "compact"},
      el("thead", {}, el("tr", {}, ["类型", "日期", "时间", "标题", "地点", "备注", "检查", ""].map(text => el("th", {scope: "col"}, text)))),
      el("tbody", {}, body))),
    el("div", {class: "form-actions"},
      el("span", {class: "wb-hint"}, "可以直接改表格里的内容；已存在和有问题的行会跳过。新增后在「预览并推送」里同步到 Outlook。"), add));
  paintQuickChecks();
}

async function quickCommit(control) {
  await action(control, async () => {
    const result = await api("/quick/commit", "POST", {rows: qc.rows});
    const kept = [];
    const checks = [];
    result.checks.forEach((check, index) => {
      if (check.status !== "new") {
        kept.push(qc.rows[index]);
        checks.push(check);
      }
    });
    qc.rows = kept;
    qc.checks = checks;
    if (!kept.length) $("quick-text").value = "";
    await reload();
    toast("已新增 " + result.created + " 条到本地" + (kept.length ? "，" + kept.length + " 条未新增" : ""), kept.length ? "warning" : "success");
  });
}

// Auto pull from Outlook: when 日历 / 待办 opens, then every N minutes while it stays open.
function autoPullMinutes() {
  try { return Number(localStorage.getItem("auto-pull-minutes") ?? 10); } catch { return 10; }
}
// Remembered across reloads, so refreshing the page does not start another long pull each time.
let lastAutoPull = Number((() => { try { return localStorage.getItem("last-auto-pull"); } catch { return 0; } })()) || 0;
let pulling = false;
function notePull() {
  lastAutoPull = Date.now();
  try { localStorage.setItem("last-auto-pull", String(lastAutoPull)); } catch {}
}
async function autoPull(force = false) {
  if (!state?.configured || busy || exited || document.visibilityState !== "visible") return;
  if (view !== "calendar" && view !== "todo") return;
  const minutes = autoPullMinutes();
  if (!minutes) return;
  if (pulling || Date.now() - lastAutoPull < (force ? 60000 : minutes * 60000)) return;
  if (document.querySelector("dialog[open]") || document.activeElement?.matches("input, textarea, select")) return;
  notePull();
  pulling = true;
  $("auto-pull-note").textContent = "正在后台拉取…";
  try {
    const result = await api("/outlook/pull", "POST");
    await reload();
    $("auto-pull-note").textContent = "已自动拉取 " + new Date().toTimeString().slice(0, 5) +
      (result.conflicts ? "，冲突 " + result.conflicts + " 条" : "");
  } catch (error) {
    $("auto-pull-note").textContent = "自动拉取失败：" + error.message;
  } finally {
    pulling = false;
  }
}
function autoPullControl() {
  const picker = select([["0", "不自动拉取"], ["5", "每 5 分钟"], ["10", "每 10 分钟"], ["30", "每 30 分钟"], ["60", "每小时"]],
    String(autoPullMinutes()), {id: "auto-pull-minutes", "aria-label": "自动拉取间隔", title: "打开日历/待办时和之后按这个间隔从 Outlook 拉取最新内容"});
  picker.addEventListener("change", () => {
    try { localStorage.setItem("auto-pull-minutes", picker.value); } catch {}
    autoPull(true);
  });
  const now = button("立即拉取", event => action(event.currentTarget, async () => {
    if (!state?.configured) throw new Error("还没有配置 Outlook，请先在「同步」里连接");
    const result = await api("/outlook/pull", "POST");
    notePull();
    await reload();
    $("auto-pull-note").textContent = "已拉取 " + new Date().toTimeString().slice(0, 5);
    toast("已拉取 " + result.received + " 条" + (result.conflicts ? "，冲突 " + result.conflicts + " 条" : ""), result.conflicts ? "warning" : "success");
  }), "outline", {id: "pull-now", title: "马上从 Outlook 拉取最新的日历和待办"});
  return el("span", {class: "auto-pull"}, now, el("label", {class: "auto-pull"}, "自动拉取", picker),
    el("small", {id: "auto-pull-note", class: "todo-meta"}));
}
setInterval(() => autoPull(), 30000);
document.addEventListener("visibilitychange", () => autoPull());
