"use strict";

// Quick capture on the 今天 / 日历 / 待办 pages: type free text, get an editable table of events and todos,
// then add them all at once (as local items, pushed to Outlook with 预览并推送 as usual).
// Also pulls the latest from Outlook when those pages open and every few minutes after.
const qc = {rows: [], checks: [], timer: null, open: readQuickOpen()};
const quickLabels = {event: "日程", todo: "待办"};
const quickDestinations = {event: "日历", todo: "待办列表"};
const quickStatus = {new: "可新增", duplicate: "已存在", error: "有问题"};

// The panel stays folded away behind the 「快速录入」 button until asked for.
function readQuickOpen() {
  try { return localStorage.getItem("quick-open") === "1"; } catch { return false; }
}
function setQuickOpen(open) {
  qc.open = open;
  try { localStorage.setItem("quick-open", open ? "1" : "0"); } catch {}
  renderQuick();
  $(open ? "quick-text" : "quick-open")?.focus();
}

function quickKind() {
  return view === "todo" ? "todo" : "event";
}

function quickTargets(kind) {
  const allowed = state.allow[kind];
  const available = options(kind);
  if (!available.length && !allowed.length) {
    return [{id: "", name: "默认" + quickDestinations[kind], default: true}];
  }
  return available.filter(entry => entry.writable !== false && (!allowed.length || allowed.includes(entry.id)));
}

function quickDefault(kind) {
  let stored;
  try { stored = localStorage.getItem("quick-target:" + kind); } catch {}
  const available = quickTargets(kind);
  return available.find(entry => entry.id === stored)?.id ??
    available.find(entry => entry.default)?.id ?? available[0]?.id ?? "";
}

function quickTargetSelect(kind, value, attrs) {
  const entries = quickTargets(kind).map(entry => [entry.id, entry.name]);
  if (!entries.some(([id]) => id === value)) entries.unshift([value, "目标不可写入"]);
  return select(entries, value, {...attrs, disabled: !quickTargets(kind).length});
}

function renderQuick() {
  const host = $("quick-capture");
  const actions = view === "calendar" && calendarPage === "expiries" ? null : $({home: "home-controls", calendar: "calendar-controls", todo: "filters"}[view]);
  let toggle = $("quick-open");
  if (actions && !toggle) {
    toggle = button("快速录入", () => setQuickOpen(!qc.open), "outline", {id: "quick-open",
      "aria-controls": host.id, title: "一次输入多条日程或待办，自动识别后统一新增"});
  }
  if (actions && toggle.parentElement !== actions) actions.append(toggle);
  if (toggle) {
    toggle.hidden = !actions;
    toggle.setAttribute("aria-expanded", String(Boolean(actions && qc.open)));
  }
  host.hidden = !actions || !qc.open;
  if (host.hidden) return;
  if (!host.dataset.ready) buildQuick(host);
  $("quick-text").placeholder = "按空行分条，例如：\n项目评审\n明天 14:00 在3楼会议室\n带上打印稿。\n\n周五前 交基金申请书（附预算表）";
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
      el("span", {class: "wb-hint"}, "条目之间留空行。首行写标题，其他行可写时间、地点和备注。"), toggle),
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
    await showQuickResult(result);
  });
}

async function showQuickResult(result) {
  const rows = result.rows.map(row => ({...row, container: row.container ?? quickDefault(row.kind)}));
  const checks = (await api("/quick/check", "POST", {rows})).checks;
  qc.rows = rows;
  qc.checks = checks;
  drawQuickRows();
}

let quickCheckTimer = null;
function quickRecheck() {
  clearTimeout(quickCheckTimer);
  qc.checks = [];
  paintQuickChecks();
  quickCheckTimer = setTimeout(async () => {
    if (!qc.rows.length) return;
    try {
      const rows = JSON.stringify(qc.rows);
      const result = await api("/quick/check", "POST", {rows: JSON.parse(rows)});
      if (rows === JSON.stringify(qc.rows)) {
        qc.checks = result.checks;
        paintQuickChecks();
      }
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
    const control = key === "notes" ? el("textarea", {rows: "3", "aria-label": attrs.label}, row[key] || "") :
      input(attrs.type || "text", row[key] || "", {...attrs, "aria-label": attrs.label});
    control.addEventListener("input", () => {
      row[key] = control.value;
      quickRecheck();
    });
    return control;
  };
  const body = qc.rows.map((row, index) => {
    const kind = select([["event", "日程"], ["todo", "待办"]], row.kind, {"aria-label": "类型"});
    const targetCell = el("td");
    const paintTarget = () => {
      const target = quickTargetSelect(row.kind, row.container, {"aria-label": "日历 / 列表"});
      target.addEventListener("change", () => {
        row.container = target.value;
        row.targetEdited = true;
        quickRecheck();
      });
      targetCell.replaceChildren(target);
    };
    paintTarget();
    const time = cellInput(row, "time", {label: "时间", placeholder: row.kind === "todo" ? "—" : "全天"});
    time.disabled = row.kind === "todo";
    kind.addEventListener("change", () => {
      row.kind = kind.value;
      row.container = quickDefault(row.kind);
      row.targetEdited = false;
      paintTarget();
      paintQuickTotals();
      time.disabled = row.kind === "todo";
      time.placeholder = row.kind === "todo" ? "—" : "全天";
      quickRecheck();
    });
    return el("tr", {},
      el("td", {}, kind),
      targetCell,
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
        quickRecheck();
      }, "icon-btn", {title: "去掉这一行", "aria-label": "去掉这一行"})));
  });
  const add = button("新增", event => quickCommit(event.currentTarget), "primary", {id: "quick-add"});
  const defaults = ["event", "todo"].map(kind => {
    const label = quickLabels[kind] + "写入";
    const target = quickTargetSelect(kind, quickDefault(kind), {"aria-label": label});
    target.addEventListener("change", () => {
      try { localStorage.setItem("quick-target:" + kind, target.value); } catch {}
      for (const row of qc.rows) {
        if (row.kind === kind && !row.targetEdited) row.container = target.value;
      }
      drawQuickRows();
      quickRecheck();
      $("quick-rows").querySelector('[aria-label="' + label + '"]').focus();
    });
    return el("label", {}, label, target);
  });
  host.replaceChildren(
    el("p", {class: "wb-hint", id: "quick-totals"}),
    el("div", {class: "quick-targets"}, defaults),
    el("div", {class: "quick-table"}, el("table", {class: "compact"},
      el("thead", {}, el("tr", {}, ["类型", "日历 / 列表", "日期", "时间", "标题", "地点", "备注", "检查", ""].map(text => el("th", {scope: "col"}, text)))),
      el("tbody", {}, body))),
    el("div", {class: "form-actions"},
      el("span", {class: "wb-hint"}, "可以直接改表格里的内容；已存在和有问题的行会跳过。新增后在「预览并推送」里同步到 Outlook。"), add));
  paintQuickTotals();
  paintQuickChecks();
}

function paintQuickTotals() {
  const events = qc.rows.filter(row => row.kind === "event").length;
  $("quick-totals").textContent = "按空行分成 " + qc.rows.length + " 条 · 日程 " + events +
    " 条 · 待办 " + (qc.rows.length - events) + " 条";
}

async function quickCommit(control) {
  await action(control, async () => {
    const result = await api("/quick/add", "POST", {rows: qc.rows});
    const kept = [];
    const checks = [];
    const created = {event: 0, todo: 0};
    result.checks.forEach((check, index) => {
      if (check.status !== "new") {
        kept.push(qc.rows[index]);
        checks.push(check);
      } else {
        created[qc.rows[index].kind]++;
      }
    });
    qc.rows = kept;
    qc.checks = checks;
    if (!kept.length) $("quick-text").value = "";
    await reload();
    const other = view === "calendar" ? "todo" : view === "todo" ? "event" : null;
    const target = other === "event" ? "calendar" : "todo";
    const details = other && created[other] ? "，其中 " + created[other] + " 条" + quickLabels[other] + "可在" +
      (target === "calendar" ? "日历" : "待办") + "中查看" : "";
    const link = details ? el("a", {href: "#" + target, onclick: event => {
      event.preventDefault();
      document.querySelector('.nav[data-view="' + target + '"]').click();
    }}, "前往查看") : null;
    toast("已新增 " + result.created + " 条到本地" + details + (kept.length ? "，" + kept.length + " 条未新增" : ""),
      kept.length ? "warning" : "success", link);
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
  try {
    const result = await api("/outlook/pull", "POST");
    await reload();
    rememberPull(Date.now(), true);
    if (result.conflicts) toast("自动拉取发现 " + result.conflicts + " 条冲突", "warning");
  } catch (error) {
    toast("自动拉取失败：" + error.message, "error");
  } finally {
    pulling = false;
  }
}
const autoPullOptions = [[0, "不自动拉取"], [5, "每 5 分钟"], [10, "每 10 分钟"], [30, "每 30 分钟"], [60, "每小时"]];
let pullNote = "";
function rememberPull(at, automatic) {
  pullNote = "上次拉取 " + new Date(at).toTimeString().slice(0, 5) + (automatic ? "（自动）" : "");
  try { localStorage.setItem("outlook-last-pull-note", pullNote); } catch {}
  paintPullNote();
}
function paintPullNote() {
  $("open-sync").title = (pullNote ? pullNote + " · " : "") + "同步 Outlook（右键或点 ▾ 查看更多）";
}
function setAutoPullMinutes(minutes) {
  try { localStorage.setItem("auto-pull-minutes", String(minutes)); } catch {}
  autoPull(true);
  const control = document.querySelector("#config-outlook-panel select[aria-label=自动拉取间隔]");
  if (control) control.value = String(minutes);
}
try { pullNote = localStorage.getItem("outlook-last-pull-note") || ""; } catch {}
setInterval(() => autoPull(), 30000);
document.addEventListener("visibilitychange", () => autoPull());
