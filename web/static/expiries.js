"use strict";

// Expiry reminders ("到期提醒"): things with a validity period, shown on the calendar and on 今天.
let expiryList = [];
let expiryFilter = "active";
let expiryLocatedId = null;
let expiryLocateTimer;
let expirySyncTarget = "";
const repeatLabels = {none: "不重复", monthly: "每月", yearly: "每年"};
const calcModeLabels = [
  ["standard", "标准公历"],
  ["legal", "法律时效计算（暂未开放，规则待完善）"],
];

function daysInMonth(year, month) {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] || 0;
}

function parseISODateParts(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "").trim());
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1 || year > 9999 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return [year, month, day];
}

function formatISODateParts(year, month, day) {
  return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
}

function addExpiryDuration(startIso, years = 0, months = 0, days = 0) {
  const parts = parseISODateParts(startIso);
  if (!parts) return "";
  const duration = [Number(years || 0), Number(months || 0), Number(days || 0)];
  if (!duration.every(Number.isInteger)) return "";
  const [y, m, d] = parts;
  const totalMonths = y * 12 + (m - 1) + duration[0] * 12 + duration[1];
  const targetYear = Math.floor(totalMonths / 12);
  if (targetYear < 1 || targetYear > 9999) return "";
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const clampedDay = Math.min(d, daysInMonth(targetYear, targetMonth));
  const dt = new Date(0);
  dt.setUTCFullYear(targetYear, targetMonth - 1, clampedDay);
  dt.setUTCDate(dt.getUTCDate() + duration[2]);
  const outYear = dt.getUTCFullYear();
  if (outYear < 1 || outYear > 9999) return "";
  return formatISODateParts(outYear, dt.getUTCMonth() + 1, dt.getUTCDate());
}

function expiryDateProblem(startValue, dueValue, {required = true} = {}) {
  const start = String(startValue || "").trim();
  const due = String(dueValue || "").trim();
  if (start && !parseISODateParts(start)) return "开始日期必须是 0001 至 9999 年的有效日期";
  if (!due) return required ? "请填写截止日期" : "";
  if (!parseISODateParts(due)) return "截止日期必须是 0001 至 9999 年的有效日期";
  if (start && due < start) return "截止日期不能早于开始日期";
  return "";
}

function expiryDurationProblem(years, months, days) {
  const y = Number(years || 0);
  const m = Number(months || 0);
  const d = Number(days || 0);
  if (!Number.isInteger(y) || y < 0 || y > 1000) return "年数必须是 0 到 1000 的整数";
  if (!Number.isInteger(m) || m < 0 || m > 1000) return "月数必须是 0 到 1000 的整数";
  if (!Number.isInteger(d) || d < 0 || d > 36600) return "天数必须是 0 到 36600 的整数";
  return "";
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

function expiryHasVisibleLinkedEvent(entry) {
  if (!entry?.event_id || typeof state === "undefined" || !Array.isArray(state?.items)) return false;
  const linked = state.items.find(item => item.local_id === entry.event_id && item.sync_state !== "deleted");
  if (!linked) return false;
  if (typeof calendarIsSelected === "function" && typeof eventCalendarId === "function") {
    return calendarIsSelected(eventCalendarId(linked));
  }
  return true;
}

function expiriesOn(day) {
  return expiryList.filter(entry => entry.status === "active" && entry.due_date === day &&
    !expiryHasVisibleLinkedEvent(entry));
}

function expiriesDue(today) {
  return expiryList.filter(entry => expiryReminding(entry, today))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
}

async function refreshExpiries() {
  const [listData, targetData] = await Promise.all([
    api("/expiries?include_done=1"),
    api("/expiries/sync-target").catch(() => ({calendar_id: expirySyncTarget})),
  ]);
  expiryList = listData.expiries;
  expirySyncTarget = targetData?.calendar_id || "";
  if (view === "calendar") render();
  else if (view === "home" && typeof renderHome === "function") renderHome();
}

async function changeExpiries(task, message) {
  const result = await task();
  await Promise.all([
    refreshExpiries(),
    typeof reload === "function" ? reload().catch(() => {}) : Promise.resolve(),
  ]);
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

function expiryTitlePreference() {
  const stored = readStored("wb-expiry-title", {});
  return {
    prefix: typeof stored.prefix === "string" ? stored.prefix : "到期：",
    suffix: typeof stored.suffix === "string" ? stored.suffix : "",
  };
}

function expiryRow(entry, time = "") {
  const {prefix, suffix} = expiryTitlePreference();
  const displayTitle = prefix + entry.title + suffix;
  const days = expiryDaysLeft(entry.due_date, state.today);
  const tooltip = [displayTitle, entry.due_date, expiryCountdown(days)].join(" · ");
  const row = el("li", {
    class: "expiry-row" + (days < 0 ? " expiry-overdue" : ""),
    "data-expiry-id": entry.id,
    title: tooltip,
    onclick: () => openExpiryPage(entry.id),
    oncontextmenu: event => showContextMenu(event, [
      {label: "编辑详情", run: () => openExpiryDialog(entry)},
    ]),
  }, time ? el("span", {class: "agenda-time"}, time) : null,
    el("button", {type: "button", class: "link expiry-title", title: displayTitle}, displayTitle));
  return row;
}

function locateExpiryRow(id) {
  const root = $("calendar-expiry-view");
  const row = root.querySelector('.expiry-page-row[data-expiry-id="' + id + '"]');
  if (!row) return false;
  row.scrollIntoView({block: "center"});
  row.querySelector(".expiry-page-title").focus({preventScroll: true});
  clearTimeout(expiryLocateTimer);
  expiryLocatedId = String(id);
  root.querySelector(".flash-highlight")?.classList.remove("flash-highlight");
  row.classList.add("flash-highlight");
  expiryLocateTimer = setTimeout(() => {
    expiryLocatedId = null;
    root.querySelector(".flash-highlight")?.classList.remove("flash-highlight");
  }, 1600);
  return true;
}

async function openExpiryPage(id = null) {
  if (!await switchView("calendar")) return;
  calendarPage = "expiries";
  render();
  try {
    await refreshExpiries();
  } catch (error) {
    showError(error);
    return;
  }
  if (typeof id !== "number" && typeof id !== "string") return;
  if (view !== "calendar" || calendarPage !== "expiries" || locateExpiryRow(id)) return;
  if (!expiryList.some(entry => String(entry.id) === String(id))) {
    toast("该到期事项已不存在", "info");
    return;
  }
  toast("当前状态筛选或搜索隐藏了该到期事项", "info",
    button("显示目标", () => {
      if (view !== "calendar" || calendarPage !== "expiries") return;
      expiryFilter = "all";
      $("filter-text").value = "";
      render();
      locateExpiryRow(id);
    }, "toast-action"), 12000);
}

function writableCalendarChoices() {
  const all = typeof options === "function" ? options("event") : [];
  return all.filter(entry => entry.writable !== false).map(entry => [entry.id, entry.name]);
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
  const calendars = writableCalendarChoices();
  const targetChoices = [["", "不同步"], ...calendars];
  if (expirySyncTarget && !targetChoices.some(([id]) => id === expirySyncTarget)) {
    targetChoices.push([expirySyncTarget, "已选日历（不可用）"]);
  }
  const targetPicker = select(targetChoices, expirySyncTarget);
  targetPicker.setAttribute("aria-label", "到期事项同步到日历");
  targetPicker.addEventListener("change", () => action(targetPicker, async () => {
    const prevTarget = expirySyncTarget;
    const nextTarget = targetPicker.value;
    let deleteOld = false;
    if (!nextTarget && prevTarget) {
      const hasLinked = expiryList.some(entry => entry.status === "active" && entry.event_id);
      if (hasLinked) {
        deleteOld = await askConfirm({
          title: "关闭默认日历同步",
          message: "是否一并删除旧日历组中已同步的到期提醒日程？（选「取消」将仅解除关联、保留已有日程）",
          confirmLabel: "一并删除",
          danger: true,
        });
      }
    }
    const res = await api("/expiries/sync-target", "PUT", {
      calendar_id: nextTarget,
      sync_all: true,
      delete_old: deleteOld,
    });
    expirySyncTarget = res.calendar_id || "";
    const s = res.sync || {};
    await Promise.all([
      refreshExpiries(),
      typeof reload === "function" ? reload().catch(() => {}) : Promise.resolve(),
    ]);
    const summary = nextTarget
      ? `已切换同步目标：新增 ${s.created || 0} · 迁移 ${s.replaced || 0} · 更新 ${s.updated || 0} · 跳过 ${s.skipped || 0}`
      : (deleteOld
        ? `已关闭同步并标记删除 ${s.deleted || 0} 条旧日程`
        : "已关闭到期事项默认日历同步（保留已有日程）");
    toast(summary, "success", null, 4000);
  }));
  const hasUnlinked = Boolean(expirySyncTarget) && expiryList.some(entry =>
    entry.status === "active" && !entry.event_id && entry.calendar_id !== "");
  const syncUnlinkedBtn = hasUnlinked ? button("同步未关联事项", event => action(event.currentTarget, async () => {
    const s = await api("/expiries/sync-all", "POST");
    await Promise.all([
      refreshExpiries(),
      typeof reload === "function" ? reload().catch(() => {}) : Promise.resolve(),
    ]);
    toast(`已同步：新增 ${s.created || 0} · 迁移 ${s.replaced || 0} · 更新 ${s.updated || 0} · 跳过 ${s.skipped || 0}`, "success", null, 4000);
  }), "outline") : null;
  const rows = expiryList.filter(entry => expiryFilter === "all" ||
    (expiryFilter === "due" ? expiryReminding(entry, state.today) : entry.status === expiryFilter));
  const query = ($("filter-text")?.value || "").trim().toLocaleLowerCase();
  const visibleRows = query ? rows.filter(entry =>
    [entry.title, entry.notes].some(text => String(text || "").toLocaleLowerCase().includes(query))) : rows;
  if ($("view-summary")) $("view-summary").textContent = "共 " + visibleRows.length + " 条到期事项";
  root.replaceChildren(
    el("header", {class: "expiry-page-actions"},
      field("状态", filter),
      field("同步到日历", targetPicker),
      syncUnlinkedBtn,
      button("新增到期事项", () => openExpiryDialog(), "primary")),
    visibleRows.length ? el("ul", {class: "todo-items expiry-page-list"}, visibleRows.map(entry => {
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
      const notes = String(entry.notes || "").replace(/\s+/g, " ").trim();
      const meta = metaParts.join(" · ") + (notes ? " · 备注：" + notes : "");
      return el("li", {class: "expiry-page-row" + (String(entry.id) === expiryLocatedId ? " flash-highlight" : ""), "data-expiry-id": entry.id, title: entry.title + " · " + meta},
        el("button", {type: "button", class: "link expiry-page-title", title: entry.title,
          onclick: () => openExpiryDialog(entry)}, entry.title),
        el("span", {class: "todo-meta expiry-page-meta", title: meta}, meta),
        el("div", {class: "expiry-row-actions"},
          entry.status === "active" ? expiryRenewButton(entry) : null,
          entry.status === "active" ? expiryDone(entry) : null,
          button("编辑", () => openExpiryDialog(entry), "outline", {title: "编辑到期事项"}),
          button("删除", event => deleteExpiry(entry, event.currentTarget), "outline", {title: "删除到期事项"})));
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
  const calcError = el("span", {class: "expiry-calc-error", role: "alert", hidden: ""}, "");
  const setCalcError = text => {
    calcError.textContent = text;
    calcError.hidden = !text;
  };
  const recalc = () => {
    const y = Number(years.value || 0);
    const m = Number(months.value || 0);
    const d = Number(days.value || 0);
    setCalcError("");
    if (!start.value || !(y > 0 || m > 0 || d > 0)) return;
    if (!parseISODateParts(start.value) || expiryDurationProblem(y, m, d)) return;
    const next = addExpiryDuration(start.value, y, m, d);
    if (next) due.value = next;
    else setCalcError("推算日期超出 0001–9999 年范围");
  };
  for (const control of [start, years, months, days]) {
    control.addEventListener("input", recalc);
    control.addEventListener("change", recalc);
  }
  const durationRow = el("div", {class: "expiry-duration-grid"},
    field("年", years), field("月", months), field("日", days));
  return {start, due, years, months, days, recalc, durationRow, calcError};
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
    const problem = expiryDateProblem(ctrl.start.value, ctrl.due.value) ||
      expiryDurationProblem(ctrl.years.value, ctrl.months.value, ctrl.days.value);
    if (problem) throw new Error(problem);
    if (!String(renewedAt.value || "").trim()) throw new Error("请填写确认续期时间");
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
    let updated;
    try {
      updated = await changeExpiries(
        () => api("/expiries/" + entry.id + "/renew", "POST", body),
        "已确认续期（第 " + (Number(entry.period_count || 1) + 1) + " 期）");
    } catch (error) {
      if (error.status === 404) await refreshExpiries().catch(() => {});
      throw error;
    }
    if ($("dialog").open) $("dialog").close();
    return updated;
  };
  dialog("续期确认 · " + entry.title,
    el("form", {class: "expiry-form expiry-renew-form", novalidate: "", "data-no-dirty-check": "",
      onsubmit: event => {
        event.preventDefault();
        action(null, submitRenew, dialogError);
      }},
    el("p", {class: "todo-meta"}, "当前为第 " + (entry.period_count || 1) + " 期 · 上期截止日期：" + entry.due_date),
    usePrevLabel,
    el("div", {class: "expiry-date-grid"},
      field("新开始日期", ctrl.start),
      field("新截止日期", ctrl.due)),
    el("div", {class: "field"}, el("span", {}, "新区间（填写开始日期与区间将自动推算截止日期）"), ctrl.durationRow,
      ctrl.calcError),
    field("确认续期时间", renewedAt),
    field("本期备注", notes),
    el("div", {class: "dialog-actions"},
      button("取消", () => $("dialog").close()),
      el("button", {type: "submit", class: "primary", "data-save": "", title: saveHint("确认续期")}, "确认续期"))));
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
  const calChoices = [["__default__", "跟随默认设置"], ["", "不同步"], ...writableCalendarChoices()];
  const currentCal = entry?.calendar_id == null ? "__default__" : entry.calendar_id;
  if (currentCal && currentCal !== "__default__" && !calChoices.some(([id]) => id === currentCal)) {
    calChoices.push([currentCal, "已选日历（不可用）"]);
  }
  const syncCalendar = select(calChoices, currentCal);
  const notes = el("textarea", {rows: 3}, entry?.notes ?? "");
  const save = async () => {
    if (!title.value.trim()) throw new Error("请填写标题");
    const problem = expiryDateProblem(ctrl.start.value, ctrl.due.value) ||
      expiryDurationProblem(ctrl.years.value, ctrl.months.value, ctrl.days.value);
    if (problem) throw new Error(problem);
    const remindValue = String(remind.value ?? "").trim();
    const remindDays = remindValue === "" ? 0 : Number(remindValue);
    if (!Number.isInteger(remindDays) || remindDays < 0 || remindDays > 365) {
      throw new Error("提前提醒天数必须是 0 到 365 的整数");
    }
    const body = {
      title: title.value.trim(),
      start_date: ctrl.start.value || null,
      due_date: ctrl.due.value,
      duration_years: Number(ctrl.years.value || 0),
      duration_months: Number(ctrl.months.value || 0),
      duration_days: Number(ctrl.days.value || 0),
      calc_mode: calcMode.value,
      remind_days: remindDays,
      repeat: repeat.value,
      calendar_id: syncCalendar.value === "__default__" ? null : syncCalendar.value,
      notes: notes.value,
    };
    try {
      await changeExpiries(() => entry ? api("/expiries/" + entry.id, "PUT", body) : api("/expiries", "POST", body));
    } catch (error) {
      // A truly deleted item stays deleted: keep the dialog/input and no new record is created.
      if (error.status === 404) await refreshExpiries().catch(() => {});
      throw error;
    }
    if ($("dialog").open) $("dialog").close();
  };
  const renewBtn = entry && entry.status === "active" &&
    button("续期", () => openRenewDialog(entry), "outline");
  const remove = entry && button("删除", event => deleteExpiry(entry, event.currentTarget), "outline danger");
  dialog(entry ? "编辑到期事项" : "新增到期事项",
    el("form", {class: "expiry-form", novalidate: "", "data-no-dirty-check": "",
      onsubmit: event => {
        event.preventDefault();
        action(null, save, dialogError);
      }},
    field("标题", title),
    el("div", {class: "expiry-date-grid"},
      field("开始日期（可选）", ctrl.start),
      field("截止日期", ctrl.due)),
    el("div", {class: "field"}, el("span", {}, "区间（填写开始日期与非零区间自动推算截止日期）"), ctrl.durationRow,
      ctrl.calcError),
    el("div", {class: "expiry-date-grid"},
      field("计算方式", calcMode),
      field("提前提醒天数", remind)),
    el("div", {class: "expiry-date-grid"},
      field("重复周期", repeat),
      field("同步到日历", syncCalendar)),
    field("本期备注", notes),
    el("div", {class: "dialog-actions editor-actions"}, renewBtn, remove,
      button("取消", () => $("dialog").close()),
      el("button", {type: "submit", class: "primary", "data-save": "", title: saveHint("保存")}, "保存"))),
    entry ? renderPeriodsSection(entry) : null);
  title.focus();
}

if (typeof module !== "undefined") {
  module.exports = {
    expiryDaysLeft, expiryReminding, expiryCountdown, addExpiryDuration, formatDurationLabel,
    parseISODateParts, expiryDateProblem, expiryDurationProblem,
  };
}
