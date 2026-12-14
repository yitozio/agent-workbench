"use strict";

// Expiry reminders ("到期提醒"): things with a validity period, shown on the calendar and on 今天.
let expiryList = [];
let expiryFilter = "active";
const repeatLabels = {none: "不重复", monthly: "每月", yearly: "每年"};
const calcModeLabels = [
  ["standard", "标准公历"],
  ["legal", "法律时效计算（暂未开放，规则待完善）"],
];

function parseISODateParts(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatISODateParts(year, month, day) {
  return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

function addExpiryDuration(startIso, years = 0, months = 0, days = 0) {
  const parts = parseISODateParts(startIso);
  if (!parts) return "";
  const [y, m, d] = parts;
  const totalMonths = y * 12 + (m - 1) + Number(years || 0) * 12 + Number(months || 0);
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const clampedDay = Math.min(d, daysInMonth(targetYear, targetMonth));
  const dt = new Date(Date.UTC(targetYear, targetMonth - 1, clampedDay + Number(days || 0)));
  return formatISODateParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function formatDurationLabel(years, months, days) {
  const parts = [];
  if (Number(years) > 0) parts.push(Number(years) + " 年");
  if (Number(months) > 0) parts.push(Number(months) + " 个月");
  if (Number(days) > 0) parts.push(Number(days) + " 天");
  return parts.join(" ");
}

function formatPeriodRange(item) {
  return item?.start_date ? item.start_date + " ~ " + item.due_date : "截止 " + item.due_date;
}

function nowLocalDateTimeInput() {
  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  return now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate()) +
    "T" + pad(now.getHours()) + ":" + pad(now.getMinutes());
}

function expiryDaysLeft(due, today) {
  return Math.round((Date.parse(due) - Date.parse(today)) / 86400000);
}

function expiryReminding(entry, today) {
  return entry.status === "active" && expiryDaysLeft(entry.due_date, today) <= entry.remind_days;
}

function expiryCountdown(days) {
  return days < 0 ? "已过期 " + -days + " 天" : days === 0 ? "今天到期" : "还剩 " + days + " 天";
}

function expiriesOn(day) {
  return expiryList.filter(entry => entry.status === "active" && entry.due_date === day);
}

function expiriesDue(today) {
  return expiryList.filter(entry => expiryReminding(entry, today))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
}

async function refreshExpiries() {
  expiryList = (await api("/expiries?include_done=1")).expiries;
  if (view === "calendar") render();
  else if (view === "home" && typeof renderHome === "function") renderHome();
}

async function changeExpiries(task, message) {
  const result = await task();
  await refreshExpiries();
  if (message) toast(message, "success", null, 3000);
  return result;
}

function expiryMark(entry) {
  const days = expiryDaysLeft(entry.due_date, state.today);
  return button([el("span", {class: "event-time"}, "到期"), el("strong", {class: "event-title"}, entry.title)],
    () => openExpiryDialog(entry), "event expiry-mark" + (days < 0 ? " expiry-overdue" : ""),
    {title: [entry.title, formatPeriodRange(entry), expiryCountdown(days), entry.notes].filter(Boolean).join(" · ")});
}

function expiryRenewButton(entry) {
  return button("续期", () => openRenewDialog(entry), "outline expiry-renew", {title: "确认续期并记录新一期"});
}

function expiryDone(entry) {
  return button("已处理", event => action(event.currentTarget, () => changeExpiries(
    () => api("/expiries/" + entry.id + "/done?close=1", "POST"), "已标记为已处理")),
  "outline expiry-done", {title: "不再续期，标记为已处理"});
}

function expiryRow(entry) {
  const days = expiryDaysLeft(entry.due_date, state.today);
  const periodTag = entry.period_count > 1 ? "第 " + entry.period_count + " 期 · " : "";
  const rangeText = entry.start_date
    ? entry.start_date + " ~ " + dateLabel(entry.due_date, entry.due_date.slice(0, 4) !== state.today.slice(0, 4))
    : dateLabel(entry.due_date, entry.due_date.slice(0, 4) !== state.today.slice(0, 4));
  return el("li", {class: "expiry-row" + (days < 0 ? " expiry-overdue" : "")},
    el("button", {type: "button", class: "link expiry-title", onclick: () => openExpiryDialog(entry)}, entry.title),
    el("span", {class: "todo-meta"}, periodTag + rangeText + " · " + expiryCountdown(days)),
    expiryRenewButton(entry), expiryDone(entry));
}

function expiryPanel() {
  const due = expiriesDue(state.today);
  if (!due.length) return null;
  return panel("即将到期", button("全部", openExpiryPage, "link"),
    el("ul", {class: "todo-items expiry-list"}, due.map(expiryRow)));
}

async function openExpiryPage() {
  if (!await switchView("calendar")) return;
  calendarMode = "expiries";
  render();
  await refreshExpiries().catch(showError);
}

function renderExpiryPage() {
  const root = $("calendar-expiry-view");
  const choices = [["active", "生效中"], ["due", "即将到期与已过期"], ["done", "已处理"], ["all", "全部"]];
  const filter = select(choices, expiryFilter);
  filter.setAttribute("aria-label", "筛选到期事项");
  filter.addEventListener("change", () => {
    expiryFilter = filter.value;
    renderExpiryPage();
    root.querySelector("select").focus();
  });
  const rows = expiryList.filter(entry => expiryFilter === "all" ||
    (expiryFilter === "due" ? expiryReminding(entry, state.today) : entry.status === expiryFilter));
  root.replaceChildren(
    el("header", {class: "expiry-page-actions"}, field("状态", filter),
      button("新增到期事项", () => openExpiryDialog(), "primary")),
    rows.length ? el("ul", {class: "todo-items expiry-page-list"}, rows.map(entry => {
      const duration = formatDurationLabel(entry.duration_years, entry.duration_months, entry.duration_days);
      const periodCount = entry.period_count || (entry.periods ? entry.periods.length : 1);
      const metaParts = [
        "第 " + periodCount + " 期",
        formatPeriodRange(entry),
        duration ? "区间 " + duration : "",
        entry.status === "done" ? "已处理" : expiryCountdown(expiryDaysLeft(entry.due_date, state.today)),
        "提前 " + entry.remind_days + " 天提醒",
        repeatLabels[entry.repeat],
      ].filter(Boolean);
      return el("li", {class: "expiry-page-row"},
        el("div", {class: "expiry-page-copy"}, el("strong", {}, entry.title),
          el("span", {class: "todo-meta"}, metaParts.join(" · ")),
          entry.notes ? el("p", {}, entry.notes) : null),
        el("div", {class: "expiry-page-actions"},
          entry.status === "active" ? expiryRenewButton(entry) : null,
          entry.status === "active" ? expiryDone(entry) : null,
          button("编辑", () => openExpiryDialog(entry), "outline"),
          button("删除", event => deleteExpiry(entry, event.currentTarget), "outline")));
    })) : notice("没有符合筛选条件的到期事项"));
}

async function deleteExpiry(entry, control) {
  if (!await askConfirm({title: "删除到期事项", message: "「" + entry.title + "」将被删除。", confirmLabel: "删除", danger: true})) return;
  await action(control, async () => {
    await changeExpiries(() => api("/expiries/" + entry.id, "DELETE"), "已删除");
    if ($("dialog").open) $("dialog").close();
  }, dialogError);
}

function createDurationController(initial = {}) {
  const start = input("date", initial.start_date ?? "");
  const due = input("date", initial.due_date ?? "", {required: ""});
  const years = input("number", initial.duration_years ?? 0, {min: 0, max: 1000, step: 1});
  const months = input("number", initial.duration_months ?? 0, {min: 0, max: 1000, step: 1});
  const days = input("number", initial.duration_days ?? 0, {min: 0, max: 36600, step: 1});
  const recalc = () => {
    const y = Number(years.value || 0);
    const m = Number(months.value || 0);
    const d = Number(days.value || 0);
    if (start.value && (y > 0 || m > 0 || d > 0)) {
      const next = addExpiryDuration(start.value, y, m, d);
      if (next) due.value = next;
    }
  };
  for (const control of [start, years, months, days]) {
    control.addEventListener("input", recalc);
    control.addEventListener("change", recalc);
  }
  const durationRow = el("div", {class: "expiry-duration-grid"},
    field("年", years), field("月", months), field("日", days));
  return {start, due, years, months, days, recalc, durationRow};
}

function buildCalcModeSelect(selected = "standard") {
  const picker = select(calcModeLabels, selected);
  for (const option of picker.options) {
    if (option.value === "legal") option.disabled = true;
  }
  return picker;
}

function renderPeriodsSection(entry) {
  const periods = entry.periods || [];
  if (!periods.length) return null;
  const list = el("ul", {class: "expiry-periods-list"}, periods.map((period, index) => {
    const isLatest = index === periods.length - 1;
    const duration = formatDurationLabel(period.duration_years, period.duration_months, period.duration_days);
    const noteInput = el("textarea", {rows: 2, class: "expiry-period-note-input",
      placeholder: "填写第 " + period.period_no + " 期备注…"}, period.notes ?? "");
    const saveBtn = button("保存本期备注", event => action(event.currentTarget, async () => {
      const pid = period.id == null ? 0 : period.id;
      const updated = await changeExpiries(
        () => api("/expiries/" + entry.id + "/periods/" + pid, "PUT", {notes: noteInput.value}),
        "已保存第 " + period.period_no + " 期备注");
      openExpiryDialog(updated);
    }, dialogError), "outline");
    return el("li", {class: "expiry-period-card" + (isLatest ? " is-current" : "")},
      el("div", {class: "expiry-period-head"},
        el("strong", {}, "第 " + period.period_no + " 期" + (isLatest ? "（当前）" : "")),
        el("span", {class: "todo-meta"}, formatPeriodRange(period) +
          (duration ? " · 区间 " + duration : ""))),
      el("div", {class: "todo-meta expiry-period-time"},
        period.renewed_at ? "确认续期时间：" + period.renewed_at : "初始周期"),
      el("div", {class: "expiry-period-note-row"}, noteInput, saveBtn));
  }));
  return el("section", {class: "expiry-periods-section"},
    el("h3", {}, "各期记录（共 " + periods.length + " 期）"),
    list);
}

function openRenewDialog(entry) {
  const defaultYears = Number(entry.duration_years || 0) || (entry.repeat === "yearly" ? 1 : 0);
  const defaultMonths = Number(entry.duration_months || 0) || (entry.repeat === "monthly" ? 1 : 0);
  const defaultDays = Number(entry.duration_days || 0);
  const ctrl = createDurationController({
    start_date: entry.due_date,
    due_date: entry.due_date,
    duration_years: defaultYears,
    duration_months: defaultMonths,
    duration_days: defaultDays,
  });
  ctrl.start.disabled = true;
  ctrl.recalc();
  const [usePrevLabel, usePrevCheck] = checks(
    "沿用上期截止日期（" + entry.due_date + "）作为新开始日期", true);
  usePrevCheck.addEventListener("change", () => {
    if (usePrevCheck.checked) {
      ctrl.start.value = entry.due_date;
      ctrl.start.disabled = true;
    } else {
      ctrl.start.disabled = false;
      if (ctrl.start.value === entry.due_date) ctrl.start.value = state.today;
    }
    ctrl.recalc();
  });
  const renewedAt = input("datetime-local", nowLocalDateTimeInput(), {required: ""});
  const notes = el("textarea", {rows: 2, placeholder: "如：续费金额、新合同/证书编号等"}, "");
  const submitRenew = async () => {
    const body = {
      use_prev_due: usePrevCheck.checked,
      start_date: ctrl.start.value || null,
      due_date: ctrl.due.value,
      duration_years: Number(ctrl.years.value || 0),
      duration_months: Number(ctrl.months.value || 0),
      duration_days: Number(ctrl.days.value || 0),
      renewed_at: String(renewedAt.value || "").replace("T", " "),
      notes: notes.value,
    };
    const updated = await changeExpiries(
      () => api("/expiries/" + entry.id + "/renew", "POST", body),
      "已确认续期（第 " + (Number(entry.period_count || 1) + 1) + " 期）");
    if ($("dialog").open) $("dialog").close();
    return updated;
  };
  dialog("续期确认 · " + entry.title,
    el("form", {class: "expiry-form expiry-renew-form", onsubmit: event => {
      event.preventDefault();
      action(null, submitRenew, dialogError);
    }},
    el("p", {class: "todo-meta"}, "当前为第 " + (entry.period_count || 1) + " 期 · 上期截止日期：" + entry.due_date),
    usePrevLabel,
    el("div", {class: "expiry-date-grid"},
      field("新开始日期", ctrl.start),
      field("新截止日期", ctrl.due)),
    el("div", {class: "field"}, el("span", {}, "新区间（填写开始日期与区间将自动推算截止日期）"), ctrl.durationRow),
    field("确认续期时间", renewedAt),
    field("本期备注", notes),
    el("div", {class: "dialog-actions"},
      button("取消", () => $("dialog").close()),
      el("button", {type: "submit", class: "primary"}, "确认续期"))));
}

function openExpiryDialog(entry) {
  const title = input("text", entry?.title, {required: "", maxlength: 200});
  const ctrl = createDurationController({
    start_date: entry?.start_date ?? "",
    due_date: entry?.due_date ?? state.today,
    duration_years: entry?.duration_years ?? 0,
    duration_months: entry?.duration_months ?? 0,
    duration_days: entry?.duration_days ?? 0,
  });
  const calcMode = buildCalcModeSelect(entry?.calc_mode ?? "standard");
  const remind = input("number", entry?.remind_days ?? 7, {min: 0, max: 365, step: 1});
  const repeat = select(Object.entries(repeatLabels), entry?.repeat ?? "none");
  const notes = el("textarea", {rows: 3}, entry?.notes ?? "");
  const save = async () => {
    const body = {
      title: title.value,
      start_date: ctrl.start.value || null,
      due_date: ctrl.due.value,
      duration_years: Number(ctrl.years.value || 0),
      duration_months: Number(ctrl.months.value || 0),
      duration_days: Number(ctrl.days.value || 0),
      calc_mode: calcMode.value,
      remind_days: Number(remind.value),
      repeat: repeat.value,
      notes: notes.value,
    };
    await changeExpiries(() => entry ? api("/expiries/" + entry.id, "PUT", body) : api("/expiries", "POST", body));
    if ($("dialog").open) $("dialog").close();
  };
  const renewBtn = entry && entry.status === "active" &&
    button("续期", () => openRenewDialog(entry), "outline");
  const remove = entry && button("删除", event => deleteExpiry(entry, event.currentTarget), "outline danger");
  dialog(entry ? "编辑到期事项" : "新增到期事项",
    el("form", {class: "expiry-form", onsubmit: event => {
      event.preventDefault();
      action(null, save, dialogError);
    }},
    field("标题", title),
    el("div", {class: "expiry-date-grid"},
      field("开始日期（可选）", ctrl.start),
      field("截止日期", ctrl.due)),
    el("div", {class: "field"}, el("span", {}, "区间（填写开始日期与非零区间自动推算截止日期）"), ctrl.durationRow),
    el("div", {class: "expiry-date-grid"},
      field("计算方式", calcMode),
      field("提前提醒天数", remind)),
    field("重复周期", repeat),
    field("本期备注", notes),
    el("div", {class: "dialog-actions"}, renewBtn, remove,
      button("取消", () => $("dialog").close()),
      el("button", {type: "submit", class: "primary"}, "保存"))),
    entry ? renderPeriodsSection(entry) : null);
  title.focus();
}

if (typeof module !== "undefined") {
  module.exports = {expiryDaysLeft, expiryReminding, expiryCountdown, addExpiryDuration, formatDurationLabel};
}
