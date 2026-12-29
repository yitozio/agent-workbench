"use strict";

const $ = id => document.getElementById(id);
const tags = {event: "日程", todo: "待办", contact: "联系人", notStarted: "未完成", completed: "已完成",
  synced: "已同步", new: "新增", modified: "待推送", deleted: "待删除", conflict: "冲突",
  duplicate: "重复", error: "错误"};
let state;
const allViews = ["home", "board", "projects", "calendar", "todo", "contacts", "workload", "agent-config"];
// "#tasks" was the old Agent 任务 page; it now lives on the project board.
if (typeof bindTableActions === "function") allViews.push("table");
// The top tabs can be dragged into any order (saved in this browser); a page opened without
// "#view" starts on the first tab.
const navOrderKey = "wb-nav-order";
const navHiddenKey = "wb-nav-hidden";
const navBar = document.querySelector(".masthead nav");
const defaultNavOrder = [...navBar.querySelectorAll(".nav[data-view]")].map(node => node.dataset.view);
const navLabels = Object.fromEntries([...navBar.querySelectorAll(".nav[data-view]")].map(node => [node.dataset.view, node.textContent.trim()]));
function savedNavOrder() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(navOrderKey) || "[]"); } catch { saved = []; }
  if (!Array.isArray(saved)) saved = [];
  const known = saved.filter((name, index) => defaultNavOrder.includes(name) && saved.indexOf(name) === index);
  return [...known, ...defaultNavOrder.filter(name => !known.includes(name))];
}
function savedNavHidden() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(navHiddenKey) || "[]"); } catch { saved = []; }
  if (!Array.isArray(saved)) saved = [];
  const hidden = new Set(saved.filter(name => defaultNavOrder.includes(name)));
  if (hidden.size >= defaultNavOrder.length) hidden.delete(savedNavOrder()[0] || defaultNavOrder[0]);
  return hidden;
}
function visibleNavOrder(order = savedNavOrder(), hidden = savedNavHidden()) {
  const visible = order.filter(name => !hidden.has(name));
  return visible.length ? visible : [order[0] || defaultNavOrder[0]];
}
function applyNavOrder(order, hidden = savedNavHidden()) {
  for (const name of order) {
    const node = navBar.querySelector(`.nav[data-view="${name}"]`);
    if (!node) continue;
    navBar.append(node);
    node.hidden = hidden.has(name);
  }
}
function saveNavPrefs(order, hidden) {
  const cleanHidden = new Set([...hidden].filter(name => defaultNavOrder.includes(name)));
  if (cleanHidden.size >= defaultNavOrder.length) {
    toast("至少保留 1 个可见标签页", "warning");
    return false;
  }
  try {
    localStorage.setItem(navOrderKey, JSON.stringify(order));
    localStorage.setItem(navHiddenKey, JSON.stringify([...cleanHidden]));
  } catch {}
  applyNavOrder(order, cleanHidden);
  if (cleanHidden.has(view) && typeof switchView === "function") {
    switchView(visibleNavOrder(order, cleanHidden)[0]);
  }
  return true;
}
function resetNavPrefs() {
  try {
    localStorage.removeItem(navOrderKey);
    localStorage.removeItem(navHiddenKey);
  } catch {}
  applyNavOrder(defaultNavOrder, new Set());
  toast("已恢复默认标签页显示和顺序", "success", null, 3000);
}
function openNavCustomizeDialog() {
  const order = [...savedNavOrder()];
  const hidden = new Set(savedNavHidden());
  const listWrap = el("div", {class: "nav-customize-list"});
  const redraw = () => {
    const visibleCount = order.filter(name => !hidden.has(name)).length;
    const rows = order.map((name, idx) => {
      const isVisible = !hidden.has(name);
      const box = el("input", {type: "checkbox", "aria-label": "显示 " + (navLabels[name] || name)});
      box.checked = isVisible;
      box.disabled = isVisible && visibleCount <= 1;
      box.addEventListener("change", () => {
        if (!box.checked) {
          if (order.filter(n => !hidden.has(n)).length <= 1) {
            box.checked = true;
            toast("至少保留 1 个可见标签页", "warning");
            return;
          }
          hidden.add(name);
        } else {
          hidden.delete(name);
        }
        redraw();
      });
      return el("div", {class: "nav-customize-row"},
        el("label", {class: "nav-customize-check"}, box, el("span", {}, navLabels[name] || name)),
        el("div", {class: "nav-customize-actions"},
          button("↑", () => {
            if (idx === 0) return;
            [order[idx - 1], order[idx]] = [order[idx], order[idx - 1]];
            redraw();
          }, "outline", {title: "上移", disabled: idx === 0}),
          button("↓", () => {
            if (idx >= order.length - 1) return;
            [order[idx + 1], order[idx]] = [order[idx], order[idx + 1]];
            redraw();
          }, "outline", {title: "下移", disabled: idx >= order.length - 1})));
    });
    listWrap.replaceChildren(...rows);
  };
  redraw();
  dialog("自定义标签页",
    el("p", {class: "muted"}, "勾选要显示在顶部导航栏的标签页，并调整排列顺序（至少保留 1 个）。"),
    listWrap,
    el("div", {class: "form-actions editor-actions"},
      button("恢复默认", () => { resetNavPrefs(); if ($("dialog").open) $("dialog").close(); }, "outline"),
      button("取消", () => $("dialog").close(), "outline"),
      button("保存", () => {
        if (saveNavPrefs(order, hidden)) {
          if ($("dialog").open) $("dialog").close();
          toast("已保存标签页设置", "success", null, 3000);
        }
      }, "primary")));
}
navBar.addEventListener("contextmenu", event => {
  if (typeof showContextMenu !== "function") return;
  const tab = event.target.closest(".nav[data-view]");
  const order = savedNavOrder();
  const hidden = savedNavHidden();
  const visible = visibleNavOrder(order, hidden);
  const items = [];
  if (tab) {
    const name = tab.dataset.view;
    const label = navLabels[name] || name;
    items.push({
      label: `隐藏「${label}」`,
      disabled: visible.length <= 1,
      run: () => {
        const nextHidden = new Set(hidden);
        nextHidden.add(name);
        saveNavPrefs(order, nextHidden);
      },
    });
  }
  if (hidden.size) {
    if (items.length) items.push("-");
    for (const name of order) {
      if (!hidden.has(name)) continue;
      items.push({
        label: `显示「${navLabels[name] || name}」`,
        run: () => {
          const nextHidden = new Set(hidden);
          nextHidden.delete(name);
          saveNavPrefs(order, nextHidden);
        },
      });
    }
  }
  if (items.length) items.push("-");
  items.push({label: "自定义标签页…", run: openNavCustomizeDialog});
  items.push({label: "恢复默认显示和顺序", run: resetNavPrefs});
  showContextMenu(event, items);
});
applyNavOrder(savedNavOrder(), savedNavHidden());
const startView = location.hash.slice(1) === "tasks" ? "board" : location.hash.slice(1);
let view = allViews.includes(startView) ? startView : visibleNavOrder()[0];
let toastTimer;
let busy = false;
let drawerOnClose;
let itemDialogOnClose;
let exited = false;
const dialogChanges = new WeakMap();

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== null && value !== false) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat(Infinity).filter(value => value != null));
  return node;
}

function button(text, fn, style = "outline", attrs = {}) {
  return el("button", {type: "button", class: style, onclick: fn, ...attrs}, text);
}
function field(label, input) {
  return el("label", {class: "field"}, el("span", {}, label), input);
}
function select(entries, selected, attrs = {}) {
  const picker = el("select", attrs, entries.map(([value, label]) => el("option", {value}, label)));
  if (Array.isArray(selected)) {
    for (const option of picker.options) option.selected = selected.includes(option.value);
  } else picker.value = selected ?? "";
  return picker;
}
const _nativeInputValueDesc = typeof HTMLInputElement !== "undefined"
  ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
  : null;

function wrapDateInput(node) {
  if (!node || !node.parentNode || node.parentElement?.classList.contains("wb-date-wrap")) return;
  const wrap = document.createElement("span");
  wrap.className = "wb-date-wrap";
  if (node.classList.contains("project-date")) wrap.classList.add("is-fill");
  const placeholder = document.createElement("span");
  placeholder.className = "wb-date-placeholder";
  placeholder.setAttribute("aria-hidden", "true");
  placeholder.textContent = "yyyy/mm/dd";
  const parent = node.parentNode;
  parent.insertBefore(wrap, node);
  wrap.append(node, placeholder);
  wrap.classList.toggle("is-empty", !node.value);
}

let _dateWrapObserverStarted = false;
function ensureDateWrapObserver() {
  if (_dateWrapObserverStarted || typeof MutationObserver === "undefined" || !document.body) return;
  _dateWrapObserverStarted = true;
  const scan = root => {
    if (!root || root.nodeType !== 1) return;
    if (root.matches?.('input[type="date"].wb-date-input')) wrapDateInput(root);
    root.querySelectorAll?.('input[type="date"].wb-date-input').forEach(wrapDateInput);
  };
  scan(document.body);
  new MutationObserver(mutations => {
    for (const m of mutations) {
      for (const added of m.addedNodes) scan(added);
    }
  }).observe(document.body, {childList: true, subtree: true});
}

const DATE_VALUE_ERROR = "年份须为四位（0001–9999），且日期必须有效";
function validISODateValue(raw) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1 || year > 9999 || month < 1 || month > 12) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day >= 1 && day <= days;
}
function sanitizeDateValue(node) {
  const raw = _nativeInputValueDesc?.get ? _nativeInputValueDesc.get.call(node) : node.value;
  if (!raw) {
    node.setCustomValidity("");
    return;
  }
  const match = /^(-?\d+)-(\d{2})-(\d{2})$/.exec(raw);
  const yearDigits = match ? match[1].replace("-", "") : "";
  if (!match || yearDigits.length !== 4 || !validISODateValue(raw)) {
    // Reject six-digit/out-of-range years (e.g. 202707) instead of keeping them in the date control.
    if (_nativeInputValueDesc?.set) _nativeInputValueDesc.set.call(node, "");
    node.setCustomValidity(DATE_VALUE_ERROR);
    return;
  }
  node.setCustomValidity("");
}

function decorateDateInput(node) {
  node.classList.add("wb-date-input");
  if (!node.hasAttribute("min")) node.setAttribute("min", "0001-01-01");
  if (!node.hasAttribute("max")) node.setAttribute("max", "9999-12-31");
  const sync = () => {
    sanitizeDateValue(node);
    const empty = !node.value;
    node.classList.toggle("is-empty", empty);
    if (node.parentElement?.classList.contains("wb-date-wrap")) {
      node.parentElement.classList.toggle("is-empty", empty);
      if (node.classList.contains("project-date")) node.parentElement.classList.add("is-fill");
    }
  };
  if (_nativeInputValueDesc?.get && _nativeInputValueDesc?.set) {
    Object.defineProperty(node, "value", {
      configurable: true,
      enumerable: _nativeInputValueDesc.enumerable,
      get() { return _nativeInputValueDesc.get.call(this); },
      set(val) {
        _nativeInputValueDesc.set.call(this, val ?? "");
        sync();
      },
    });
  }
  node.addEventListener("input", sync);
  node.addEventListener("change", sync);
  node.addEventListener("blur", sync);
  node.addEventListener("focus", sync);
  sync();
  if (document.body) ensureDateWrapObserver();
  else document.addEventListener("DOMContentLoaded", ensureDateWrapObserver, {once: true});
  return node;
}

function input(type, value = "", attrs = {}) {
  const node = el("input", {type, ...attrs});
  node.value = value ?? "";
  return type === "date" ? decorateDateInput(node) : node;
}
function checks(label, active, attrs = {}) {
  const checkbox = el("input", {type: "checkbox", ...attrs});
  checkbox.checked = active;
  return [el("label", {class: "check-label"}, checkbox, label), checkbox];
}
function notice(text, kind = "muted") {
  return el("p", {class: kind}, text);
}
function badge(status, label = tags[status] || status) {
  return el("span", {class: "status " + status}, label);
}
function selected(picker) {
  return Array.from(picker.selectedOptions, option => option.value);
}
function compact(headings, rows) {
  return el("table", {class: "compact"},
    el("thead", {}, el("tr", {}, headings.map(heading => el("th", {scope: "col"}, heading)))),
    el("tbody", {}, rows.map(row => el("tr", {}, row.map(value => el("td", {}, value))))));
}
function trackDialogChanges(modal, content, hasDraft = false) {
  const snapshot = () => JSON.stringify(Array.from(content.querySelectorAll("input, select, textarea"), control => {
    if (control.type === "checkbox" || control.type === "radio") return control.checked;
    if (control.multiple && control.tagName === "SELECT") return selected(control);
    return control.value;
  }));
  const initial = snapshot();
  dialogChanges.set(modal, () => hasDraft || snapshot() !== initial);
}

function askConfirm({title, message, confirmLabel = "确定", cancelLabel = "取消", danger = false}) {
  return askWorkbench({title, message, confirmLabel, cancelLabel, danger});
}

function askText({title, label, value = "", placeholder = "", confirmLabel = "确定"}) {
  return askWorkbench({title, label, value, placeholder, confirmLabel, cancelLabel: "取消"});
}

async function askWorkbench(options) {
  const modal = $("confirm-dialog");
  const isText = options.label !== undefined;
  const cancelled = isText ? null : false;
  // Ignore repeated triggers while the original caller owns the open dialog.
  if (modal.open || modal.dataset.pending === "true") return cancelled;
  const form = modal.querySelector("form");
  const field = $("confirm-field");
  const input = $("confirm-input");
  const message = $("confirm-message");
  const accept = $("confirm-accept");
  const cancel = $("confirm-cancel");
  const previous = document.activeElement;
  $("confirm-title").textContent = options.title;
  message.textContent = options.message || "";
  field.hidden = !isText;
  message.hidden = isText;
  $("confirm-label").textContent = options.label || "";
  input.value = options.value || "";
  input.placeholder = options.placeholder || "";
  accept.textContent = options.confirmLabel;
  accept.className = options.danger ? "danger" : "primary";
  cancel.textContent = options.cancelLabel;
  const handlers = new AbortController();
  const {signal} = handlers;

  return new Promise(resolve => {
    function finish(value) {
      handlers.abort();
      modal.close();
      previous?.focus({preventScroll: true});
      resolve(value);
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      finish(isText ? input.value : true);
    }, {signal});
    modal.addEventListener("cancel", event => {
      event.preventDefault();
      finish(cancelled);
    }, {signal});
    cancel.addEventListener("click", () => finish(cancelled), {signal});
    let backdropPressed = false;
    modal.addEventListener("pointerdown", event => {
      backdropPressed = event.target === modal;
    }, {signal});
    modal.addEventListener("click", event => {
      if (backdropPressed && event.target === modal) finish(cancelled);
    }, {signal});
    modal.addEventListener("keydown", event => {
      if (event.key !== "Tab") return;
      const controls = isText ? [input, accept, cancel] : [accept, cancel];
      const index = controls.indexOf(document.activeElement);
      event.preventDefault();
      controls[(index + (event.shiftKey ? controls.length - 1 : 1)) % controls.length].focus();
    }, {signal});
    // Open after the triggering key event and its default action.
    modal.dataset.pending = "true";
    setTimeout(() => {
      delete modal.dataset.pending;
      modal.showModal();
      (isText ? input : accept).focus();
      if (isText) input.select();
    }, 0);
  });
}

function confirmDiscard(message = "放弃未保存的修改？") {
  return askConfirm({title: "放弃修改", message, confirmLabel: "放弃修改", cancelLabel: "继续编辑", danger: true});
}

async function requestDialogClose(modal) {
  if (busy || exited || !modal.open) return;
  if (dialogChanges.get(modal)?.() && !await confirmDiscard("有未保存的修改。确定放弃并关闭吗？")) return;
  modal.close();
}
function bindDialogDismiss(modal, closeButton) {
  let startedOutside = false;
  function onBackdrop(event) {
    const {left, top, right, bottom} = modal.getBoundingClientRect();
    return event.target === modal &&
      (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom);
  }
  closeButton.addEventListener("click", () => requestDialogClose(modal));
  modal.addEventListener("pointerdown", event => { startedOutside = onBackdrop(event); });
  modal.addEventListener("click", event => {
    if (startedOutside && onBackdrop(event)) requestDialogClose(modal);
    startedOutside = false;
  });
  modal.addEventListener("cancel", event => {
    event.preventDefault();
    requestDialogClose(modal);
  });
}
// Board editors share the page scrollport with the sticky navigation and toolbar.
const editorMasthead = document.querySelector(".masthead");
const editorPageHeading = document.querySelector(".page-heading");
function updateEditorPageOffset() {
  const masthead = editorMasthead?.getBoundingClientRect().bottom || 0;
  const heading = editorPageHeading && getComputedStyle(editorPageHeading).position === "sticky"
    ? editorPageHeading.getBoundingClientRect().bottom : 0;
  document.documentElement.style.setProperty("--editor-page-offset", Math.max(0, masthead, heading) + "px");
}
const editorPageResize = new ResizeObserver(updateEditorPageOffset);
[editorMasthead, editorPageHeading].filter(Boolean).forEach(node => editorPageResize.observe(node));
window.addEventListener("resize", updateEditorPageOffset);
window.addEventListener("scroll", updateEditorPageOffset, {passive: true});
function moveEditorActions(root) {
  for (const bar of root.querySelectorAll(".editor-actions")) bar.parentElement.prepend(bar);
}
function dialog(title, ...parts) {
  const modal = $("dialog");
  const content = $("dialog-content");
  $("dialog-title").textContent = title;
  content.replaceChildren(...parts.flat(Infinity).filter(part => part != null));
  moveEditorActions(content);
  if (content.querySelector("[data-no-dirty-check]")) dialogChanges.delete(modal);
  else trackDialogChanges(modal, content);
  if (!modal.open) modal.showModal();
}
function dialogError(error) {
  $("dialog-content").querySelector(".request-error")?.remove();
  $("dialog-content").prepend(notice(error.message, "alert request-error"));
}
const toastLevels = ["info", "success", "warning", "error"];
// Choose a free rectangle in the visible viewport, preferring the board content's left edge.
function positionToast() {
  const node = $("toast");
  if (!node.matches(":popover-open")) return;
  const gap = 12;
  const viewport = window.visualViewport;
  const left = (viewport?.offsetLeft || 0) + gap;
  const top = (viewport?.offsetTop || 0) + gap;
  const right = left + (viewport?.width || innerWidth) - 2 * gap;
  const bottom = top + (viewport?.height || innerHeight) - 2 * gap;
  const board = view === "board" && !node.closest("dialog");
  const mainLeft = board ? Math.max(left, $("board-view").getBoundingClientRect().left + gap) : left;
  const preferred = {left: mainLeft, top, right, bottom};
  const panel = $(view === "board" ? "agent-stats-board" : "agent-stats-home");
  const quota = panel?.getBoundingClientRect();
  let regions = [preferred];
  if (quota?.width && quota.height && quota.right > mainLeft && quota.left < right &&
      quota.bottom > top && quota.top < bottom) {
    regions = [
      {...preferred, right: quota.left - gap},
      {...preferred, left: quota.right + gap},
      {...preferred, top: quota.bottom + gap},
      {...preferred, bottom: quota.top - gap},
    ];
  }
  const usable = regions.filter(r => r.right > r.left && r.bottom > r.top);
  const width = Math.min(450, right - left);
  const height = Math.min((bottom - top) * .4, 180);
  const region = usable.find(r => r.right - r.left >= width && r.bottom - r.top >= height)
    || usable.sort((a, b) => Math.min(width, b.right - b.left) * Math.min(height, b.bottom - b.top)
      - Math.min(width, a.right - a.left) * Math.min(height, a.bottom - a.top))[0]
    || {left, top, right, bottom};
  const maxWidth = Math.min(width, region.right - region.left);
  node.style.maxWidth = maxWidth + "px";
  node.style.maxHeight = Math.min((bottom - top) * .4, region.bottom - region.top) + "px";
  node.style.left = (board && region === preferred ? region.left :
    region.left + Math.max(0, (region.right - region.left - node.offsetWidth) / 2)) + "px";
  node.style.bottom = Math.max(0, innerHeight - region.bottom) + "px";
}

const toastLayoutObserver = new ResizeObserver(positionToast);
for (const id of ["board-view", "agent-stats-board", "agent-stats-home"]) {
  toastLayoutObserver.observe($(id));
}
window.addEventListener("resize", positionToast);
window.addEventListener("scroll", positionToast, true);
window.visualViewport?.addEventListener("resize", positionToast);
window.visualViewport?.addEventListener("scroll", positionToast);

// level: "info" (default), "success", "warning" or "error"; true/false still mean error/info.
// Warnings and errors stay until closed so long messages can be read in full.
function toast(message, level = "info", control = null, duration = 5500) {
  if (typeof level === "boolean" || !toastLevels.includes(level)) level = level === true ? "error" : "info";
  const node = $("toast");
  const [title, ...rest] = String(message).split(/\r?\n/);
  const detail = rest.join("\n").replace(/^\s*\n|\s+$/g, "");
  const sticky = level === "warning" || level === "error";
  const close = sticky ? button("✕", () => { clearTimeout(toastTimer); node.hidePopover(); }, "toast-close") : null;
  if (close) close.setAttribute("aria-label", "关闭提示");
  const head = el("div", {class: "toast-head"}, el("span", {class: detail ? "toast-title" : "toast-text"}, title));
  if (control) head.append(" ", control);
  node.replaceChildren(head);
  if (detail) node.append(el("pre", {class: "toast-detail"}, detail));
  if (close) node.append(close);
  const host = [...document.querySelectorAll("dialog:modal")].at(-1) || document.body;
  if (node.parentElement !== host || node.matches(":popover-open")) {
    node.hidePopover();
    if (node.parentElement !== host) host.append(node);
  }
  node.className = "toast-" + level;
  node.setAttribute("role", level === "error" ? "alert" : "status");
  node.showPopover();
  positionToast();
  clearTimeout(toastTimer);
  if (level !== "error") toastTimer = setTimeout(() => node.hidePopover(), sticky ? Math.max(duration, 15000) : duration);
}

function localSaveToast() {
  toast("已保存到本地，推送后同步到 Outlook", "success", null, 3000);
}
async function api(path, method = "GET", body) {
  const headers = {};
  const payload = body;
  if (body !== undefined && !(body instanceof FormData)) {
    body = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  const response = await fetch("/api" + path, {method, body, headers});
  const text = await response.text();
  let result = null;
  try {
    result = text ? JSON.parse(text) : {};
  } catch {
    result = null;
  }
  if (!response.ok || result === null) {
    // A plain-text reply (e.g. "Internal Server Error") is not JSON: say what happened instead.
    const issue = result?.detail;
    const message = Array.isArray(issue) ? issue.map(item => item.msg).join("；") : issue;
    const internal = response.status >= 500 || result === null;
    const error = new Error(message || (internal ? `服务器内部错误（HTTP ${response.status}），详情见日志` : "操作失败，请重试"));
    error.status = response.status
    error.log = internal || Boolean(result?.log);
    throw error;
  }
  if (path === "/tasks/action" && result.review_launch) {
    watchReviewLaunch(payload.project_id, result.review_launch);
  }
  return result;
}
async function openLogFolder(control) {
  try {
    const result = await api("/logs/open", "POST");
    toast("已打开日志文件夹：" + result.path, "success", null, 3000);
  } catch (error) {
    toast(error.message, "error");
  } finally {
    if (control?.isConnected) control.disabled = false;
  }
}
function logButton() {
  return button("查看日志", event => {
    event.currentTarget.disabled = true;
    openLogFolder(event.currentTarget);
  }, "bar-btn plain", {title: "打开数据目录下的 data 文件夹，workbench.log 记录了服务端报错"});
}
function showError(error) {
  toast(error.message, "error", error.log ? logButton() : null);
}
async function action(control, task, errorHandler = showError) {
  if (busy) return;
  busy = true;
  if (control) control.disabled = true;
  if (typeof updateActions === "function") updateActions();
  try {
    await task();
  } catch (error) {
    errorHandler(error);
  } finally {
    busy = false;
    if (control?.isConnected) control.disabled = false;
    if (typeof updateActions === "function") updateActions();
  }
}
function step(day, amount) {
  const value = new Date(day + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + amount);
  return value.toISOString().slice(0, 10);
}
function firstDay(day) {
  return step(day, -((new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7));
}
function dateLabel(day, year = false) {
  const [y, m, d] = day.split("-").map(Number);
  return (year ? y + "年" : "") + m + "月" + d + "日";
}
function formatTime(item) {
  if (item.kind !== "event" || !item.start_at || !item.end_at) return "";
  if (item.all_day) return "全天";
  const overnight = item.start_at.slice(0, 10) !== item.end_at.slice(0, 10);
  return item.start_at.slice(11, 16) + "–" + (overnight ? "次日 " : "") + item.end_at.slice(11, 16);
}
function itemDay(item) {
  return item.kind === "event" ? item.start_at?.slice(0, 10) : item.due_date;
}
function options(kind) {
  return state.catalog[{event: "calendars", todo: "todo_lists", contact: "contact_folders"}[kind]] || [];
}
function containers(kind, withDefault = true) {
  const result = options(kind).map(option => [option.id, option.name]);
  if (withDefault) result.unshift(["", {event: "默认日历", todo: "默认待办列表", contact: "默认联系人"}[kind]]);
  return result;
}
function categoryOptions() {
  return [...new Set([...state.catalog.categories.map(entry => entry.name),
    ...state.catalog.pending_categories])].sort((a, b) => a.localeCompare(b, "zh-CN"));
}
function chosenItem(id) {
  return state.items.find(item => item.local_id === id);
}
function uncertain(item) {
  return item.sync_error?.startsWith("创建结果待核对");
}
function writable(item) {
  return !item.is_readonly && !item.move_target && !uncertain(item) &&
    !["conflict", "deleted"].includes(item.sync_state);
}
function currentKind() {
  return view === "table" ? tableKind : {calendar: "event", todo: "todo", contacts: "contact"}[view] || "todo";
}
function readLastItemKind(storage) {
  try { return (storage ?? localStorage).getItem("item:last-kind"); }
  catch { return null; }
}
function newItemKind(page, tableType, explicitKind, storedKind) {
  if (explicitKind) return explicitKind;
  if (page === "calendar") return "event";
  if (page === "contacts") return "contact";
  if (page === "table") return tableType;
  return storedKind === "todo" ? "todo" : "event";
}
function containerFilter(kind) {
  return $({event: "filter-calendar", todo: "filter-list", contact: "filter-contact-folder"}[kind]);
}
function refreshOptions() {
  for (const [kind, label] of [["event", "全部日历"], ["todo", "全部待办列表"], ["contact", "全部文件夹"]]) {
    const picker = containerFilter(kind);
    const active = picker.value;
    const available = options(kind);
    picker.replaceChildren(el("option", {value: ""}, label),
      ...available.map(entry => el("option", {value: entry.id}, entry.name)));
    picker.value = available.some(entry => entry.id === active) ? active : "";
  }
  refreshCalendarChoices();
  refreshTodoListChoices();
}
function filtered() {
  if (view === "todo") return todoFilterView().rows;
  const kind = currentKind();
  const container = containerFilter(kind).value;
  const contacts = kind === "contact";
  const phrase = $(contacts ? "filter-contact-query" : "filter-text").value.trim().toLocaleLowerCase();
  const status = $("filter-status").value;
  const editing = view === "table";
  const eventStatus = editing && kind === "event" ? $("filter-event").value : "all";
  const now = Date.now();
  return state.items.filter(item => {
    if (item.kind !== kind || item.sync_state === "deleted" ||
        (item.sync_state === "conflict" && item.conflict.previous === "deleted")) return false;
    if (editing && item.sync_state === "new") return true;
    return (view === "calendar" ? calendarIsSelected(eventCalendarId(item)) : !container || item.container_id === container) &&
      (kind !== "todo" || taskMatchesStatus(item, status)) &&
      (kind !== "event" || eventMatchesStatus(item, eventStatus, now)) &&
      (!phrase || (contacts ? contactSearchText(item) : item.title).toLocaleLowerCase().includes(phrase));
  });
}
async function reload() {
  moveProjects = null;
  moveProjectsPromise = null;
  state = await api("/state");
  activeDay ??= state.today;
  refreshOptions();
  render();
  if (view === "agent-config") renderOutlookSettings();
  refreshSuggestionCount();
  refreshExpiries().catch(() => {});
  if (view === "calendar") refreshCalendarCompletions().catch(() => {});
  if (view === "todo" || view === "home") loadMoveProjects().catch(() => {});
}
function render() {
  $("exit-app").hidden = $("exit-app").disabled = !state.can_exit;
  paintOutlookJob();
  if (location.hash !== "#" + view) history.replaceState(null, "", "#" + view);
  const workbench = workbenchViews.has(view);
  for (const name of workbenchViews) {
    $(name + "-view").hidden = view !== name;
    const controls = $(name + "-controls");
    if (controls) controls.hidden = view !== name;
  }
  $("calendar-sidebar").hidden = view !== "calendar" || calendarPage !== "calendar";
  $("calendar-completions-panel").hidden = view !== "calendar" || calendarPage !== "calendar" || calendarMode === "month";
  $("calendar-subtabs").hidden = view !== "calendar";
  $("todo-sidebar").hidden = view !== "todo";
  $("board-sidebar").hidden = view !== "board";
  drawAgentStats();
  $("projects-sidebar").hidden = view !== "projects";
  $("filters").hidden = workbench;
  renderQuick();
  if (workbench) {
    for (const id of ["calendar-view", "calendar-controls", "todo-view", "contacts-view", "contact-controls",
      "table-view", "table-controls"]) $(id).hidden = true;
    markActiveNav();
    renderWorkbench();
    return;
  }
  const calendar = view === "calendar";
  const expiryPage = calendar && calendarPage === "expiries";
  $("calendar-completions").hidden = !calendar || expiryPage || calendarMode === "month";
  $("calendar-expiry-view").hidden = !expiryPage;
  $("calendar-date-nav").hidden = $("calendar-today").hidden = expiryPage;
  $("calendar-slot-control").hidden = !calendar || expiryPage || calendarMode === "month";
  document.querySelector("#calendar-view .calendar-scroll").hidden = expiryPage;
  if (expiryPage) {
    $("calendar-selection").hidden = true;
    $("calendar-completions-panel").hidden = true;
  }
  const todo = view === "todo";
  $("todo-calendar-suggest").hidden = !todo;
  $("new-todo").hidden = !todo;
  const contacts = view === "contacts";
  const editing = view === "table";
  const kind = currentKind();
  $("calendar-view").hidden = !calendar;
  $("calendar-controls").hidden = !calendar || expiryPage;
  $("todo-view").hidden = !todo;
  $("contacts-view").hidden = $("contact-controls").hidden = !contacts;
  $("connect-contacts").hidden = state.contacts_enabled;
  $("connect-contacts").disabled = !state.configured;
  for (const note of document.querySelectorAll(".outlook-missing")) note.hidden = state.configured || Boolean(state.config_error);
  $("table-view").hidden = $("table-controls").hidden = $("table-kind-controls").hidden = !editing;
  $("calendar-filter").hidden = !editing || kind !== "event";
  $("event-filter").hidden = !editing || kind !== "event";
  $("todo-filters").hidden = !todo;
  $("list-filter").hidden = $("status-filter").hidden = !editing || kind !== "todo";
  $("contact-folder-filter").hidden = $("contact-search").hidden = !contacts;
  const itemSearch = $("item-search");
  itemSearch.hidden = contacts;
  itemSearch.classList.toggle("search", !todo);
  if (itemSearch.classList.toggle("mac-search", todo)) {
    if ($("filters").firstElementChild !== itemSearch) $("filters").prepend(itemSearch);
  } else if (itemSearch.nextElementSibling !== $("contact-search")) {
    $("contact-search").before(itemSearch);
  }
  markActiveNav();
  document.querySelectorAll("[data-mode]").forEach(node =>
    node.setAttribute("aria-pressed", String(node.dataset.mode === calendarMode)));
  document.querySelectorAll("[data-calendar-page]").forEach(node =>
    node.setAttribute("aria-pressed", String(node.dataset.calendarPage === calendarPage)));
  document.querySelectorAll("[data-table-kind]").forEach(node =>
    node.setAttribute("aria-pressed", String(node.dataset.tableKind === tableKind)));
  for (const [id, prefix] of [["calendar-prev", "上一"], ["calendar-next", "下一"]]) {
    const label = prefix + calendarModes[calendarMode];
    $(id).title = label;
    $(id).setAttribute("aria-label", label);
  }
  const todoResult = todo ? todoFilterView() : null;
  const rows = todoResult?.rows ?? filtered();
  if (todoResult) renderTodoFilters(todoResult);
  $("table-pending-hint").hidden = !editing || !rows.some(item => item.sync_state === "new");
  const range = calendar && !expiryPage ? calendarRange() : null;
  document.title = ({calendar: "日历", todo: "待办", contacts: "联系人", table: "编辑表格"})[view] + " · AI Agent 工作台";
  $("view-summary").textContent = expiryPage ? "到期事项" : range ? range.heading :
    "共 " + (todoResult?.total ?? rows.length) + " 条" + (kind === "event" ? "日程" : tags[kind]) +
    (todoResult?.active ? " · 显示 " + rows.length + " 条" : "");
  const pending = state.items.filter(pendingForOutlook).length;
  $("pending-dot").hidden = !pending;
  $("pending-dot").textContent = pending;
  if (expiryPage) renderExpiryPage();
  else if (calendar) renderCalendar(rows, range);
  else if (todo) renderTasks(todoResult);
  else if (contacts) renderContacts(rows);
  else if (editing && typeof renderTable === "function") renderTable(rows, tableKind);
  if (typeof updateActions === "function") updateActions();
}

function saveNavOrder(order) {
  const changed = order.join() !== savedNavOrder().join();
  if (order.join() === defaultNavOrder.join()) localStorage.removeItem(navOrderKey);
  else localStorage.setItem(navOrderKey, JSON.stringify(order));
  applyNavOrder(order);
  const first = navBar.querySelector(`.nav[data-view="${order[0]}"]`).textContent;
  if (changed) toast(`已调整顺序，打开页面时默认进入「${first}」`);
}
// Drag a tab onto another to place it before or after; right-click for 设为默认 / 恢复默认顺序.
function bindNavDrag() {
  let dragging = null;
  const clearMarks = () => navBar.querySelectorAll(".drop-before, .drop-after")
    .forEach(node => node.classList.remove("drop-before", "drop-after"));
  const dropAfter = (node, event) => {
    const {left, width} = node.getBoundingClientRect();
    return event.clientX > left + width / 2;
  };
  navBar.querySelectorAll(".nav[data-view]").forEach(node => {
    node.draggable = true;
    node.title = "拖动调整顺序，第一个是打开页面时的默认页；右键可设为默认";
    node.addEventListener("dragstart", event => {
      dragging = node.dataset.view;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", node.textContent);
      requestAnimationFrame(() => node.classList.add("dragging"));
    });
    node.addEventListener("dragend", () => {
      dragging = null;
      node.classList.remove("dragging");
      clearMarks();
    });
    node.addEventListener("dragover", event => {
      if (!dragging || dragging === node.dataset.view) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const after = dropAfter(node, event);
      clearMarks();
      node.classList.add(after ? "drop-after" : "drop-before");
    });
    node.addEventListener("dragleave", () => node.classList.remove("drop-before", "drop-after"));
    node.addEventListener("drop", event => {
      if (!dragging || dragging === node.dataset.view) return;
      event.preventDefault();
      const after = dropAfter(node, event);
      clearMarks();
      const order = savedNavOrder().filter(name => name !== dragging);
      order.splice(order.indexOf(node.dataset.view) + (after ? 1 : 0), 0, dragging);
      saveNavOrder(order);
    });
    node.addEventListener("contextmenu", event => {
      const name = node.dataset.view;
      const order = savedNavOrder();
      showContextMenu(event, [
        {label: "设为默认（移到第一个）", disabled: order[0] === name,
          run: () => saveNavOrder([name, ...order.filter(entry => entry !== name)])},
        {label: "恢复默认顺序", disabled: order.join() === defaultNavOrder.join(),
          run: () => saveNavOrder(defaultNavOrder)},
      ]);
    });
  });
}

function markActiveNav() {
  document.querySelectorAll("[data-view]").forEach(node => {
    const active = node.dataset.view === view;
    node.classList.toggle("active", active);
    if (active) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  });
}

function describe(item) {
  if (!item) return "无条目";
  if (item.kind === "contact") return describeContact(item);
  const endDate = item.end_at?.slice(0, 10);
  const startDate = itemDay(item);
  const time = item.kind === "event" ? formatTime(item) : "";
  const displayDate = startDate && endDate && endDate !== startDate ?
    startDate + " 至 " + (item.all_day ? step(endDate, -1) : endDate) : startDate;
  return [
    tags[item.kind] + " · " + item.title, displayDate || "无截止日期", time,
    item.container_name, item.location && "地点 " + item.location,
    item.status && tags[item.status], item.notes && "备注 " + item.notes,
  ].filter(Boolean).join("\n");
}
function previewFields(item) {
  const fields = {
    "标题": item?.title,
    "列表": item?.container_name || item?.container_id,
    "开始": item?.start_at?.slice(0, 10),
    "截止": item?.kind === "event" ? (item.all_day && item.end_at
      ? step(item.end_at.slice(0, 10), -1) : item.end_at?.slice(0, 10)) : item?.due_date,
    "时间": item ? formatTime(item) : "",
    "地点": item?.location,
    "状态": tags[item?.status] || item?.status,
  };
  if (item?.kind === "todo") fields["优先级"] = {low: "低", normal: "一般", high: "高"}[item.importance] || item.importance;
  if (item?.kind === "contact") {
    const info = item.contact || {};
    for (const [key, label] of contactFields) fields[label] = info[key];
    fields["邮箱"] = info.emails?.map(emailText).join("、");
    fields["办公电话"] = info.business_phones?.join("、");
    fields["家庭电话"] = info.home_phones?.join("、");
  }
  fields["备注"] = item?.notes;
  return fields;
}
function changedPreviewFields(before, after) {
  const oldFields = previewFields(before);
  const newFields = previewFields(after);
  return [...new Set([...Object.keys(oldFields), ...Object.keys(newFields)])].flatMap(label => {
    const oldValue = oldFields[label] || "";
    const newValue = newFields[label] || "";
    return oldValue === newValue ? [] : [{label, oldValue, newValue}];
  });
}
function previewDiff(before, after, conflict = false) {
  const oldTag = conflict ? "span" : "del";
  const newTag = conflict ? "span" : "ins";
  const oldNode = value => el(oldTag, {class: "preview-old"}, value || "无");
  const newNode = value => el(newTag, {class: "preview-new"}, value || "无");
  const clip = points => points.length > 60 ? points.slice(0, 60).join("") + "…" : points.join("");
  const rows = changedPreviewFields(before, after).map(({label, oldValue, newValue}) => {
    const oldChars = Array.from(oldValue);
    const newChars = Array.from(newValue);
    const row = el("span", {class: "preview-line"}, label + "：",
      oldNode(clip(oldChars)), conflict ? " ｜ " : " → ", newNode(clip(newChars)));
    if (oldChars.length <= 60 && newChars.length <= 60) return row;
    return el("details", {class: "preview-long"},
      el("summary", {"aria-label": label + "全文"}, row),
      el("div", {class: "preview-full"},
        el("div", {}, (conflict ? "Outlook：" : "改前："), oldNode(oldValue)),
        el("div", {}, (conflict ? "本地：" : "改后："), newNode(newValue))));
  });
  if (conflict && (!before || !after)) {
    rows.unshift(el("span", {class: "preview-line"}, !before ? "Outlook 已删除" : "本地已删除"));
  }
  return rows.length ? el("div", {class: "preview-diff"},
    conflict ? el("span", {class: "pending-meta"}, oldNode("Outlook 值"), " ｜ ", newNode("本地值")) : null,
    rows) : null;
}
function dismissDrawer() {
  if ($("drawer").hidden) return;
  $("drawer").hidden = true;
  const onClose = drawerOnClose;
  drawerOnClose = null;
  onClose?.();
}
function eventFormRange(start, end, previousStart, follow, allDay) {
  const shift = (value, milliseconds) => new Date(Date.parse(value + "Z") + milliseconds).toISOString().slice(0, 16);
  const hour = 3600000;
  if (allDay) {
    if (start && end && previousStart && follow && start !== previousStart) {
      const delta = Date.parse(start) - Date.parse(previousStart.slice(0, 10));
      end = shift(end, delta).slice(0, 10);
    }
    return [start || end, end || start];
  }
  if (!start && end) start = shift(end, -hour);
  else if (start && !end) end = shift(start, hour);
  else if (start && end && previousStart && follow && start !== previousStart) {
    end = shift(end, Date.parse(start + "Z") - Date.parse(previousStart + "Z"));
  }
  return [start, end];
}

function dateControl(value, label) {
  return input("date", value?.slice(0, 10) || "", {"aria-label": label});
}

function rejectOutlookImagePaste(notes) {
  notes.addEventListener("paste", event => {
    if (![...event.clipboardData.items].some(item => item.kind === "file" && item.type.startsWith("image/"))) return;
    event.preventDefault();
    toast("Outlook 待办不支持图片", "warning");
  });
}

function eventCalendarDropdown(container, entries, calendars, locked) {
  const colors = assignCalendarColors(new Map(calendars.map(entry => [entry.id, entry])));
  const label = (id, name) => [
    el("span", {class: "event-calendar-swatch", "aria-hidden": "true",
      style: "background-color: " + (colors.get(id) || "#64748b")}),
    el("span", {class: "event-calendar-name"}, name),
  ];
  const popup = el("div", {id: "event-calendar-options", class: "event-calendar-options", popover: "auto",
    role: "listbox", "aria-label": "日历"});
  const trigger = button([], null, "outline event-calendar-trigger", {
    disabled: locked, "aria-haspopup": "listbox", "aria-controls": popup.id, "aria-expanded": "false",
  });
  const options = entries.map(([id, name]) => button(label(id, name), () => {
    container.value = id;
    container.dispatchEvent(new Event("change", {bubbles: true}));
    update();
    popup.hidePopover();
    trigger.focus();
  }, "event-calendar-option", {role: "option", tabindex: "-1",
    disabled: calendars.find(entry => entry.id === id)?.writable === false}));
  const enabled = options.filter(option => !option.disabled);
  trigger.disabled ||= !enabled.length;
  function update() {
    const selected = entries.findIndex(([id]) => id === container.value);
    const entry = entries[selected];
    trigger.replaceChildren(...(entry ? label(...entry) : ["选择日历"]), el("span", {"aria-hidden": "true"}, "▾"));
    trigger.setAttribute("aria-label", entry ? "日历：" + entry[1] : "选择日历");
    options.forEach((option, index) => option.setAttribute("aria-selected", String(index === selected)));
    return options[selected];
  }
  function open(direction = 1) {
    const rect = trigger.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom;
    const above = rect.top;
    const upward = below < 180 && above > below;
    popup.style.left = rect.left + "px";
    if (CSS.supports("left", "anchor(left)")) popup.style.left = "anchor(left)";
    popup.style.width = rect.width + "px";
    popup.style.maxHeight = Math.min(260, (upward ? above : below) - 8) + "px";
    popup.style.top = upward ? "auto" : rect.bottom + 4 + "px";
    popup.style.bottom = upward ? window.innerHeight - rect.top + 4 + "px" : "auto";
    if (CSS.supports("top", "anchor(bottom)")) {
      if (upward) popup.style.bottom = "calc(anchor(top) + 4px)";
      else popup.style.top = "calc(anchor(bottom) + 4px)";
    }
    popup.showPopover({source: trigger});
    trigger.setAttribute("aria-expanded", "true");
    const current = update();
    (enabled.includes(current) ? current : direction === 1 ? enabled[0] : enabled.at(-1))?.focus();
  }
  trigger.addEventListener("click", () => {
    if (popup.matches(":popover-open")) popup.hidePopover();
    else open();
  });
  trigger.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowDown" ? 1 : -1);
  });
  popup.addEventListener("toggle", event => trigger.setAttribute("aria-expanded", String(event.newState === "open")));
  popup.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      popup.hidePopover();
      trigger.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      enabled[(enabled.indexOf(document.activeElement) + step + enabled.length) % enabled.length]?.focus();
    }
  });
  popup.append(...options);
  update();
  return el("div", {class: "event-calendar-dropdown"}, trigger, popup);
}

function itemDateField(label, control) {
  return el("div", {class: "field item-date-field"}, el("span", {}, label), control);
}

function historySuggestions(items, kind, query) {
  const key = title => title.trim().toLocaleLowerCase();
  const text = key(query);
  if (!text) return [];
  const recent = item => Date.parse(item.remote_modified || item.start_at ||
    item.completed_date || item.due_date) || 0;
  const seen = new Set();
  return items.filter(item => item.kind === kind && item.sync_state !== "deleted" && key(item.title).includes(text))
    .sort((a, b) => recent(b) - recent(a))
    .filter(item => {
      const title = key(item.title);
      if (seen.has(title)) return false;
      seen.add(title);
      return true;
    }).slice(0, 6);
}

function itemDraft(item) {
  const {title, container_id, notes, kind} = item;
  const draft = {title, container_id, notes, kind, categories: [...(item.categories || [])]};
  if (kind === "todo") return {...draft, importance: item.importance || "normal"};
  const {location, start_at, end_at} = item;
  return {...draft, location, start_at, end_at, all_day: Boolean(item.all_day)};
}

function historyDraft(item, currentStart) {
  const draft = itemDraft(item);
  if (item.kind !== "event") return draft;
  const dateTime = value => Date.parse(value?.slice(0, 19) + "Z");
  const start = draft.all_day ? currentStart.slice(0, 10) + "T00:00" : currentStart;
  const duration = dateTime(draft.end_at) - dateTime(draft.start_at);
  const end = dateTime(start) + (duration > 0 ? duration : draft.all_day ? 86400000 : 3600000);
  return {...draft, start_at: start, end_at: new Date(end).toISOString().slice(0, 16)};
}

async function copyEvent(item) {
  const show = () => openItem(null, item.start_at?.slice(0, 10), {kind: "event", template: itemDraft(item)});
  const modal = $("item-dialog");
  if (!modal.open) return show();
  if (dialogChanges.get(modal)?.() && !await confirmDiscard()) return;
  modal.addEventListener("close", show, {once: true});
  modal.close();
}

function copyEventMenuItem(item) {
  return {label: "复制日程", run: () => copyEvent(item)};
}

function openItem(item, day = state.today, {kind: explicitKind, onClose, tableEdit, rejectImagePaste, template} = {}) {
  const preferredKind = item?.kind || newItemKind(view, tableKind, explicitKind, readLastItemKind());
  if (!day) day = state.today;
  if (item?.sync_state === "conflict") return openConflict(item);
  if (item && uncertain(item)) return openRecovery(item);
  if ((item?.kind || preferredKind) === "contact") return openContact(item, onClose);
  const modal = $("item-dialog");
  itemDialogOnClose = onClose;
  const locked = item && !writable(item);
  const edited = tableEdit?.values || {};
  const shown = {...(item || template), ...edited};
  const form = el("form");
  const errors = el("div", {role: "status"});
  let kind = item?.kind || preferredKind;
  let presetContainer = shown.container_id;
  const kindOptions = [["event", "日程"], ["todo", "待办"]];
  const kindGroup = el("div", {class: "mac-segmented", role: "radiogroup", "aria-label": "类型"});
  const radios = kindOptions.map(([value, label]) => button(label, () => selectKind(value), "", {
    role: "radio", "aria-checked": String(kind === value), tabindex: kind === value ? 0 : -1,
  }));
  kindGroup.append(...radios);
  kindGroup.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = kind === "event" ? 1 : 0;
    selectKind(kindOptions[next][0]);
    radios[next].focus();
  });
  function selectKind(value) {
    if (kind === value) return;
    kind = value;
    presetContainer = undefined;
    radios.forEach((radio, index) => {
      const checked = kindOptions[index][0] === kind;
      radio.setAttribute("aria-checked", String(checked));
      radio.tabIndex = checked ? 0 : -1;
    });
    changeKind();
    suggest();
  }
  const title = input("text", shown.title, {required: true, maxlength: 500});
  title.addEventListener("invalid", () => toast("请填写标题", "warning"));
  const container = select([], "");
  const containerField = el("div", {class: "field"}, el("span"), container);
  const eventChoices = el("div", {class: "event-calendar-choices"});
  containerField.append(eventChoices);
  const place = input("text", shown.location);
  const notes = el("textarea", {rows: 3}, shown.notes || "");
  if (rejectImagePaste) rejectOutlookImagePaste(notes);
  let templateCategories = shown.categories;
  const status = select([["notStarted", "未完成"], ["completed", "已完成"]], shown.status || "notStarted");
  const importance = select([["low", "低"], ["normal", "普通"], ["high", "重要"]], shown.importance || "normal");
  const [allLabel, allDay] = checks("全天日程", (edited.all_day ?? String(shown.all_day)) === "true");
  const datePairs = ["开始", "结束"].map((label, index) => {
    const key = index ? "end_at" : "start_at";
    let value = (item || template)?.[key] || (!item ? day + (index ? "T10:00" : "T09:00") : "");
    const draft = edited[key];
    let invalidDraft = "";
    if (draft !== undefined) {
      try { value = readShortDate(compactEventTime(draft), label, {original: item?.[key]}); }
      catch { value = ""; invalidDraft = draft; }
    }
    const date = dateControl(index && allDay.checked && value ? step(value.slice(0, 10), -1) : value, label + "日期");
    const week = el("span", {class: "muted"});
    const time = input("text", invalidDraft || (allDay.checked ? (index ? "10:00" : "09:00") : value.slice(11, 16)),
      {list: "event-half-hours", inputmode: "numeric", "aria-label": label + "时间", placeholder: "18:00"});
    const toggleWeek = () => { week.textContent = date.value ?
      new Intl.DateTimeFormat("zh-CN", {weekday: "short", timeZone: "UTC"}).format(new Date(date.value)) : ""; };
    toggleWeek();
    date.addEventListener("input", toggleWeek);
    return {date, time, label, toggleWeek, row: itemDateField(label, el("div", {class: "event-form-date"}, date, week, time))};
  });
  const timeChoices = el("datalist", {id: "event-half-hours"}, Array.from({length: 48}, (_, i) =>
    el("option", {value: String(Math.floor(i / 2)).padStart(2, "0") + (i % 2 ? ":30" : ":00")})));
  const due = tableEdit ? input("text", edited.due_date ?? shortDate(item ? item.due_date : day),
    {inputmode: "numeric", placeholder: "261112", autocomplete: "off", "aria-label": "截止日期"}) : dateControl(item ? item.due_date : day, "截止日期");
  let manualEnd = Boolean(tableEdit?.manualEnd);
  const eventDates = el("div", {}, datePairs.map(pair => pair.row), timeChoices);
  const dueField = itemDateField("截止日期", due);
  const location = field("地点", place);
  const statusField = field("状态", status);
  const importanceField = field("重要性", importance);
  function rememberedContainer() {
    try { return localStorage.getItem("item:last-container:" + kind); }
    catch { return null; }
  }
  function changeKind() {
    const isEvent = kind === "event";
    if (!item) $("item-dialog-title").textContent = isEvent ? "新建日程" : "新建待办";
    const containerLabel = isEvent ? "日历" : "待办列表";
    containerField.firstElementChild.textContent = containerLabel;
    container.setAttribute("aria-label", containerLabel);
    const remembered = item ? null : rememberedContainer();
    const calendars = isEvent ? [...options("event")].sort((a, b) => Number(b.default) - Number(a.default)) : [];
    const visible = calendars.filter(entry => entry.show_in_picker !== false &&
      (entry.show_in_picker === true || entry.default || entry.color !== "auto") ||
      entry.id === presetContainer || entry.id === remembered);
    const entries = isEvent ? visible.map(({id, name}) => [id, name]) : containers(kind);
    if (item && shown.container_id && !entries.some(([id]) => id === shown.container_id)) {
      entries.push([shown.container_id, shown.container_name || shown.container_id]);
    }
    container.replaceChildren(...entries.map(([id, name]) => el("option", {value: id}, name)));
    const preferredContainer = isEvent && view === "calendar" ? singleSelectedCalendar() : containerFilter(kind).value;
    const usable = id => entries.some(([value]) => value === id) &&
      !options(kind).some(entry => entry.id === id && entry.writable === false);
    container.value = item ? shown.container_id :
      [presetContainer, remembered, preferredContainer].find(usable) ?? "";
    if (isEvent && (!item && !visible.some(entry => entry.id === container.value && entry.writable !== false)
        || container.selectedIndex < 0)) {
      container.value = visible.find(entry => entry.writable !== false)?.id || "";
    }
    if (container.selectedIndex < 0) container.value = "";
    container.hidden = isEvent && entries.length > 0;
    eventChoices.hidden = !isEvent || !entries.length;
    eventChoices.replaceChildren();
    if (!eventChoices.hidden) eventChoices.append(eventCalendarDropdown(container, entries, calendars, locked));
    eventDates.hidden = !isEvent;
    allLabel.hidden = location.hidden = !isEvent;
    dueField.hidden = statusField.hidden = importanceField.hidden = isEvent;
  }
  let previousStart = allDay.checked ? datePairs[0].date.value : datePairs[0].date.value + "T" + datePairs[0].time.value;
  function pairValue({date, time, label}) {
    const rawTime = time.value.trim();
    if (!allDay.checked && /^\d{10}$/.test(rawTime)) return readShortDate(rawTime, label);
    if (!date.value && (allDay.checked || !rawTime)) return "";
    if (allDay.checked) return date.value;
    if (!date.value || !rawTime) throw new Error(label + "日期和时间需一起填写");
    return readShortDate(date.value.slice(2).replaceAll("-", "") + rawTime.replace(":", ""), label);
  }
  function setPair(pair, value) {
    pair.date.value = value.slice(0, 10);
    if (!allDay.checked) pair.time.value = value.slice(11, 16);
    pair.toggleWeek();
  }
  function updateEventRange(changed) {
    const [first, last] = datePairs.map(pairValue);
    const [startValue, endValue] = eventFormRange(first, last, previousStart,
      changed === 0 && !manualEnd && (!tableEdit || tableEdit.followStart), allDay.checked);
    datePairs.forEach((pair, index) => setPair(pair, index ? endValue : startValue));
    previousStart = startValue;
    return [startValue, endValue];
  }
  for (const [index, pair] of datePairs.entries()) {
    const update = () => {
      if (index === 1) manualEnd = true;
      try { updateEventRange(index); } catch { /* Validate incomplete entries on save. */ }
    };
    pair.date.addEventListener("change", update);
    pair.time.addEventListener("change", update);
  }
  const updateAllDay = () => {
    for (const pair of datePairs) pair.time.hidden = allDay.checked;
    try {
      if (allDay.checked && !manualEnd &&
          (!tableEdit || datePairs[1].date.value <= datePairs[0].date.value)) {
        setPair(datePairs[1], datePairs[0].date.value);
      }
      updateEventRange();
    } catch { /* Validate incomplete entries on save. */ }
  };
  allDay.addEventListener("change", updateAllDay);
  for (const pair of datePairs) pair.time.hidden = allDay.checked;
  const suggestions = el("div", {id: "item-history", class: "item-history", role: "listbox",
    "aria-label": "历史建议", hidden: true});
  let matches = [];
  let activeSuggestion = -1;
  function closeSuggestions() {
    suggestions.hidden = true;
    activeSuggestion = -1;
    title.setAttribute("aria-expanded", "false");
    title.removeAttribute("aria-activedescendant");
  }
  function applySuggestion(record) {
    let start;
    if (kind === "event") {
      const pair = datePairs[0];
      start = (pair.date.value || day) + "T" + (pair.time.value || "09:00");
      if (!allDay.checked) {
        try { start = pairValue(pair) || start; } catch { /* Keep the selected date. */ }
      }
      if (!Number.isFinite(Date.parse(start + "Z"))) start = (pair.date.value || day) + "T09:00";
    }
    const draft = historyDraft(record, start);
    title.value = draft.title;
    notes.value = draft.notes || "";
    presetContainer = draft.container_id;
    templateCategories = draft.categories;
    if (kind === "todo") importance.value = draft.importance;
    else {
      place.value = draft.location || "";
      allDay.checked = draft.all_day;
      const end = draft.all_day ? step(draft.end_at.slice(0, 10), -1) : draft.end_at;
      setPair(datePairs[0], draft.start_at);
      setPair(datePairs[1], end);
      for (const pair of datePairs) pair.time.hidden = allDay.checked;
      previousStart = pairValue(datePairs[0]);
      manualEnd = false;
    }
    changeKind();
    closeSuggestions();
  }
  function suggest() {
    closeSuggestions();
    if (item) return;
    matches = historySuggestions(state.items, kind, title.value);
    suggestions.replaceChildren(...matches.map((record, index) => el("div", {
      id: "item-history-" + index, role: "option", "aria-selected": "false",
      onmousedown: event => event.preventDefault(),
      onclick: () => { applySuggestion(record); title.focus(); },
    }, record.title)));
    suggestions.hidden = !matches.length;
    title.setAttribute("aria-expanded", String(Boolean(matches.length)));
  }
  if (!item) {
    title.setAttribute("role", "combobox");
    title.setAttribute("aria-autocomplete", "list");
    title.setAttribute("aria-controls", suggestions.id);
    title.setAttribute("aria-expanded", "false");
    title.autocomplete = "off";
    title.addEventListener("input", suggest);
    title.addEventListener("blur", closeSuggestions);
    title.addEventListener("keydown", event => {
      if (suggestions.hidden) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeSuggestions();
      } else if (event.key === "Enter" && activeSuggestion >= 0) {
        event.preventDefault();
        applySuggestion(matches[activeSuggestion]);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const count = matches.length;
        const direction = event.key === "ArrowDown" ? 1 : -1;
        activeSuggestion = activeSuggestion < 0 ? (direction === 1 ? 0 : count - 1) :
          (activeSuggestion + direction + count) % count;
        [...suggestions.children].forEach((option, index) =>
          option.setAttribute("aria-selected", String(index === activeSuggestion)));
        title.setAttribute("aria-activedescendant", suggestions.children[activeSuggestion].id);
      }
    });
  }
  const submit = el("button", {class: "primary", type: "submit", "data-save": "", title: saveHint(tableEdit ? "应用到表格" : "保存到本地")},
    tableEdit ? "应用到表格" : "保存到本地");
  const controls = el("div", {class: locked ? "form-actions" : "form-actions editor-actions"}, button("关闭", () => requestDialogClose(modal)),
    locked ? null : submit);
  if (item && !locked) {
    controls.prepend(button("删除", event => action(event.currentTarget, async () => {
      if (tableEdit) {
        await tableEdit.remove();
        modal.close();
        return;
      }
      await api("/bulk", "POST", {ids: [item.local_id], action: "delete"});
      try { await reload(); } finally { modal.close(); }
      toast("已移至本地回收站", "success");
    }, error => errors.replaceChildren(notice(error.message, "alert"))), "danger"));
  }
  if (item?.kind === "event") controls.prepend(button("复制", () => copyEvent(item)));
  const scheduled = item?.kind === "event" && Object.values(state.calendar_records || {})
    .find(record => record.event_id === item.local_id && record.method === "scheduled");
  const source = scheduled && state.items.find(todo => calendarSourceKey(todo, "todo") === scheduled.source);
  const sourceLink = source ? button("来自待办：" + source.title + (source.status === "completed" ? "（已完成）" : ""),
    () => { modal.close(); openItem(source); }, "link") : null;
  form.append(errors, ...(sourceLink ? [sourceLink] : []), item ? itemDateField("类型", kind === "event" ? "日程" : "待办") : kindGroup,
    el("div", {class: "item-title-field"}, field("标题", title), suggestions), containerField,
    allLabel, eventDates, dueField, location, field("备注", notes),
    statusField, importanceField, item?.sync_error ? notice(item.sync_error, "alert") : document.createTextNode(""),
    item?.is_readonly ? notice("Outlook 循环日程，只读") :
      item?.move_target ? notice("已在目标位置创建副本，下次推送会继续完成移动。") : document.createTextNode(""),
    controls);
  changeKind();
  if (locked) for (const node of [title, container, allDay, due, place, notes, status, importance, ...datePairs.flatMap(pair => [pair.date, pair.time])]) node.disabled = true;
  form.addEventListener("submit", event => {
    event.preventDefault();
    errors.replaceChildren();
    action(submit, async () => {
      const values = {title: title.value, container_id: container.value, notes: notes.value};
      if (kind === "event") {
        let [start_at, end_at] = updateEventRange();
        if (!start_at || !end_at) throw new Error("请选择开始或结束日期和时间");
        if (allDay.checked) {
          start_at += "T00:00";
          end_at = step(end_at, 1) + "T00:00";
        }
        if (end_at <= start_at) throw new Error("结束时间必须晚于开始时间");
        Object.assign(values, {start_at, end_at, all_day: allDay.checked, location: place.value});
      } else Object.assign(values, {due_date: tableEdit ? readShortDate(due.value, "截止日期",
        {dateOnly: true, original: item?.due_date}) : due.value || null, status: status.value, importance: importance.value});
      if (tableEdit) {
        await tableEdit.apply(values, manualEnd);
        modal.close();
        toast("已应用到表格，保存改动后写入本地", false, null, 3000);
        return;
      }
      if (!item) {
        values.kind = kind;
        if (templateCategories?.length) values.categories = templateCategories;
      }
      const saved = await api(item ? "/items/" + item.local_id : "/items", item ? "PATCH" : "POST", values);
      if (!item) {
        try {
          localStorage.setItem("item:last-kind", values.kind);
          localStorage.setItem("item:last-container:" + values.kind, saved?.container_id ?? values.container_id);
        }
        catch { /* Storage may be disabled by browser policy. */ }
      }
      modal.close();
      localSaveToast();
      await reload().catch(error => toast("已保存到本地，但刷新失败：" + error.message, "warning"));
    }, error => {
      errors.replaceChildren(notice(error.message, "alert"));
      toast(error.message, "error");
    });
  });
  if (item) $("item-dialog-title").textContent = locked ? "条目详情" : "编辑条目";
  moveEditorActions(form);
  $("item-dialog-content").replaceChildren(form);
  trackDialogChanges(modal, form);
  modal.showModal();
  (locked ? $("close-item-dialog") : title).focus();
}


function openImport(pasted = "") {
  const upload = input("file", null, {accept: ".csv,.tsv,.txt,.xlsx,.xlsm"});
  const paste = el("textarea", {rows: 5, placeholder: "日期,时间,标题,地点,备注,日历,分类,类型"}, pasted);
  const submit = el("button", {class: "primary", type: "submit"}, "查看导入预览");
  const form = el("form", {class: "stack"}, field("选择 CSV 或 Excel 文件", upload),
    field("或粘贴多行数据", paste), el("div", {class: "form-actions"}, submit));
  form.addEventListener("submit", event => {
    event.preventDefault();
    action(submit, async () => {
      const data = new FormData();
      if (upload.files[0]) data.append("file", upload.files[0]);
      else if (paste.value.trim()) data.append("text", paste.value);
      else throw new Error("请选择文件或粘贴内容");
      const preview = await api("/import/preview", "POST", data);
      importPreview(preview, paste.value);
    }, dialogError);
  });
  dialog("批量导入", form);
  if (pasted) {
    trackDialogChanges($("dialog"), form, true);
    submit.focus();
  }
}
function importPreview(preview, pasted) {
  const rows = preview.rows;
  const count = status => rows.filter(row => row.status === status).length;
  const [categoryLabel, categoryBox] = checks("为选中的新增条目排队创建缺少的 Outlook 主分类", false);
  const hasMissing = rows.some(row => row.status === "new" && row.missing_categories.length);
  const eligible = () => rows.filter(row => row.status === "new" &&
    (categoryBox.checked || !row.missing_categories.length)).length;
  const confirm = button("导入到本地", event => action(event.currentTarget, async () => {
    const result = await api("/import/commit", "POST", {token: preview.token, create_categories: categoryBox.checked});
    $("dialog").close();
    await reload();
    toast("已导入 " + result.created + " 条到本地", "success");
  }, dialogError), "primary");
  function update() {
    confirm.disabled = !eligible();
    confirm.textContent = "导入 " + eligible() + " 条到本地";
  }
  categoryBox.addEventListener("change", update);
  update();
  dialog("导入预览", el("div", {class: "sync-stats"},
    ["new", "duplicate", "error"].map(status => badge(status, tags[status] + " " + count(status)))),
    el("div", {class: "preview-scroll"}, compact(["行", "标题", "状态", "内容与提示"], rows.map(row => [
      String(row.row), row.title || "—", badge(row.status),
      el("div", {}, row.item ? [el("p", {}, [tags[row.item.kind], itemDay(row.item), formatTime(row.item),
        row.item.container_name].filter(Boolean).join(" · "))] : null,
      row.message ? notice(row.message) : null),
    ]))),
    hasMissing ? categoryLabel : notice("重复项和错误项将跳过。"),
    el("div", {class: "form-actions"}, button("返回导入", () => openImport(pasted)), confirm));
  trackDialogChanges($("dialog"), $("dialog-content"), true);
}
function confirmDelete(label) {
  return input("text", "", {placeholder: label, autocomplete: "off", spellcheck: "false"});
}
async function setTodoBatchDue(items, dueDate, {closeDialog = false} = {}) {
  const result = await api("/bulk", "POST", {
    ids: items.map(item => item.local_id), action: "set", value: {due_date: dueDate},
  });
  if (closeDialog) $("dialog").close();
  await reload();
  toast("已更新 " + result.changed + " 条", "success");
}

function openTodoBatchDue(items) {
  const due = dateControl(null, "截止日期");
  const submit = el("button", {type: "submit", class: "primary"}, "设置截止日期");
  const clear = el("button", {type: "button"}, "清除截止日期");
  const shortcuts = [["今天", 0], ["明天", 1]].map(([label, days]) => {
    const button = el("button", {type: "button"}, label);
    button.onclick = () => { due.value = step(state.today, days); };
    return button;
  });
  due.required = true;
  const form = el("form", {class: "stack"}, field("截止日期", due),
    el("div", {class: "form-actions"}, ...shortcuts, clear, submit));
  form.onsubmit = event => {
    event.preventDefault();
    action(submit, () => setTodoBatchDue(items, due.value, {closeDialog: true}), dialogError);
  };
  clear.onclick = () => action(clear, () => setTodoBatchDue(items, null, {closeDialog: true}), dialogError);
  dialog("设置截止日期 · 已选 " + items.length + " 条", form);
}

function openBulk(selection) {
  const items = selection.filter(item => item && writable(item));
  if (!items.length) return;
  const ids = items.map(row => row.local_id);
  const kinds = new Set(items.map(item => item.kind));
  const choices = [["set", "设置字段"], ["days", "日期平移"], ["minutes", "时间平移"],
    ["time", "统一起止时间"], ["complete", "完成待办"], ["reopen", "取消完成"], ["delete", "删除"]];
  if (kinds.size === 1 && kinds.has("todo")) choices.push(["move-project", "移到项目待办"]);
  const picker = select(choices, "set");
  const holder = el("div", {class: "stack"});
  const form = el("form", {class: "stack"});
  const submit = el("button", {type: "submit", class: "primary"}, "应用到本地");
  let read = () => ({});
  function fields() {
    const actionName = picker.value;
    const labels = [];
    if (actionName === "set") {
      const sameKind = kinds.size === 1;
      const [setPlace, changePlace] = checks("设置事件地点", false);
      const place = input("text");
      const [setNotes, changeNotes] = checks("设置备注", false);
      const notes = el("textarea", {rows: 2});
      const [setContainer, changeContainer] = checks("设置日历或待办列表", false, {disabled: !sameKind});
      const group = select(sameKind ? containers(items[0].kind) : [], "", {disabled: !sameKind});
      labels.push(setContainer, group,
        sameKind ? null : notice("请仅选择一种类型后设置日历或待办列表。"),
        setPlace, place, setNotes, notes);
      const [setDue, changeDue] = checks("设置待办截止日期", false);
      const due = dateControl(null, "待办截止日期");
      if (kinds.has("todo")) labels.push(setDue, due, notice("勾选后留空则清除截止日期。"));
      read = () => {
        const value = {};
        if (kinds.has("todo") && changeDue.checked) value.due_date = due.value || null;
        if (changeContainer.checked) value.container_id = group.value;
        if (changePlace.checked) value.location = place.value;
        if (changeNotes.checked) value.notes = notes.value;
        if (!Object.keys(value).length) throw new Error("请勾选要修改的字段");
        return {value};
      };
    } else if (["days", "minutes"].includes(actionName)) {
      const amount = input("number", 1, {required: true, step: "1"});
      labels.push(field(actionName === "days" ? "偏移天数" : "偏移分钟数（仅调整非全天事件）", amount),
        notice("正数后移，负数前移。"));
      read = () => ({value: Number(amount.value)});
    } else if (actionName === "time") {
      const time = input("text", "", {placeholder: "例如 09:00-10:30"});
      labels.push(field("事件时间（留空设为全天）", time));
      read = () => ({value: time.value.trim()});
    } else if (actionName === "move-project") {
      const target = projectPicker();
      labels.push(field("目标项目", target), notice(moveNotice));
      read = () => ({project_id: target.value});
    } else if (actionName === "delete") {
      const confirmation = confirmDelete("删除");
      labels.push(notice("条目将移至本地回收站，推送前可以恢复。", "alert"));
      if (ids.length > 10) labels.push(field("请输入「删除」确认", confirmation));
      read = () => ({confirmation: confirmation.value});
    } else {
      labels.push(notice("本次操作只改变选中的待办状态。"));
      read = () => ({});
    }
    holder.replaceChildren(...labels.filter(Boolean));
  }
  picker.addEventListener("change", fields);
  fields();
  form.append(field("操作", picker), holder, el("div", {class: "form-actions"}, submit));
  form.addEventListener("submit", event => {
    event.preventDefault();
    action(submit, async () => {
      if (picker.value === "move-project") {
        await moveToProject(ids, read().project_id);
        return;
      }
      const result = await api("/bulk", "POST", {ids, action: picker.value, ...read()});
      $("dialog").close();
      await reload();
      toast("已更新 " + result.changed + " 条", "success");
    }, dialogError);
  });
  dialog("批量操作 · 已选 " + ids.length + " 条", form);
}
// Outlook 待办移到项目后，经预览确认推送完成状态。
const moveNotice = "待办会写入该项目的 .workbench/todos.md，原待办会在本地标记完成并记录目标项目，经「预览并推送」确认后更新 Outlook。";
const RECENT_MOVE_PROJECTS_LIMIT = 5;
let moveProjects = null;
let moveProjectsPromise = null;
function loadMoveProjects(force = false) {
  if (!moveProjectsPromise || force) {
    moveProjectsPromise = Promise.all([api("/projects?scan=false"), api("/board/layout")]).then(([result, layout]) => {
      moveProjects = {projects: result.projects, sources: result.sources, layout};
      return moveProjects;
    }).catch(error => {
      moveProjectsPromise = null;
      throw error;
    });
  }
  return moveProjectsPromise;
}
function projectActivityStamp(project) {
  return project.last_activity || [project.git?.last_commit_at, project.modified_at].filter(Boolean).sort().pop() || "";
}
function recentMoveProjects(data, limit = RECENT_MOVE_PROJECTS_LIMIT) {
  return (data?.projects || [])
    .filter(project => !project.missing && project.status === "active")
    .slice()
    .sort((a, b) => projectActivityStamp(b).localeCompare(projectActivityStamp(a)) ||
      a.name.localeCompare(b.name, "zh-CN", {numeric: true}))
    .slice(0, limit);
}
function moveToProjectMenuChildren(selection) {
  const items = selection.filter(item => item.kind === "todo" && writable(item) &&
    !(item.status === "completed" && state.moved?.[item.local_id]));
  const ids = items.map(item => item.local_id);
  const build = data => {
    const recent = recentMoveProjects(data);
    const entries = recent.length
      ? recent.map(project => ({
          label: project.name,
          title: project.path,
          run: () => action(null, () => moveToProject(ids, project.id)),
        }))
      : [{label: "没有活动项目", disabled: true}];
    return [...entries, "-", {label: "更多…", run: () => openMoveToProject(selection)}];
  };
  if (moveProjects) return build(moveProjects);
  return loadMoveProjects().then(build, error => [
    {label: "读取项目失败", title: error.message, disabled: true},
    "-",
    {label: "更多…", run: () => openMoveToProject(selection)},
  ]);
}
// Only 活动 projects, grouped by source folder in the board's group order, labelled by alias.
let projectPickerSequence = 0;
function projectPicker({list = false, exclude = []} = {}) {
  const name = "project-picker-" + ++projectPickerSequence;
  const picker = list ? el("div", {class: "project-destination-list", role: "radiogroup", "aria-label": "目标项目"},
    el("p", {}, "正在读取项目…")) : select([], "", {"aria-label": "目标项目"});
  if (list) Object.defineProperty(picker, "value", {get: () => picker.querySelector("input:checked")?.value || ""});
  const fill = ({projects, sources, layout}) => {
    const place = new Map((layout.group_order || []).map((path, index) => [path.toLowerCase(), index]));
    const ordered = sources.map((source, index) => [source, index])
      .sort(([a, i], [b, j]) => (place.get(a.path.toLowerCase()) ?? Infinity) - (place.get(b.path.toLowerCase()) ?? Infinity) || i - j)
      .map(([source]) => source);
    const active = projects.filter(project => !project.missing && project.status === "active" && !exclude.includes(project.id));
    const bySource = new Map(ordered.map(source => [source.label, []]));
    for (const project of active) {
      if (!bySource.has(project.source)) bySource.set(project.source, []);
      bySource.get(project.source).push(project);
    }
    const groups = [...bySource].filter(([, entries]) => entries.length);
    for (const [, entries] of groups) {
      entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", {numeric: true}));
    }
    if (list) {
      const current = picker.value;
      picker.replaceChildren(...(groups.length ? groups.flatMap(([label, projects]) => [
        el("h3", {}, label),
        ...projects.map(project => el("label", {class: "project-destination"},
          el("input", {type: "radio", name, value: project.id, checked: project.id === current}),
          el("span", {class: "project-destination-row"}, el("strong", {}, project.name),
            el("small", {title: project.path}, project.path)))),
      ]) : [el("p", {}, "没有可移动到的活动项目")]));
      return;
    }
    picker.replaceChildren(...(groups.length ? groups.map(([label, list]) => el("optgroup", {label},
      list.map(project => el("option", {value: project.id, title: project.path}, project.name)))) :
      [el("option", {value: "", disabled: true}, "没有活动项目，请先在项目管理中设为活动")]));
  };
  loadMoveProjects(true).then(data => {
    const current = picker.value;
    fill(data);
    if (!list && current) picker.value = current;
  }).catch(error => {
    if (list && !picker.value) picker.replaceChildren(notice(error.message, "alert"));
    else toast(error.message, "error");
  });
  return picker;
}
async function moveToProject(ids, projectId) {
  if (!projectId) throw new Error("请选择项目");
  const result = await api("/items/move-to-project", "POST", {ids, project_id: projectId});
  if ($("dialog").open) $("dialog").close();
  await reload();
  toast("已把 " + result.moved + " 条待办移到「" + result.project_name + "」，已在本地标记完成", "success");
}
function openMoveToProject(selection) {
  const items = selection.filter(item => item.kind === "todo" && writable(item) &&
    !(item.status === "completed" && state.moved?.[item.local_id]));
  const skipped = selection.length - items.length;
  const target = items.length ? projectPicker({list: true}) : null;
  const submit = button("移动 " + items.length + " 条", event => action(event.currentTarget,
    () => moveToProject(items.map(item => item.local_id), target.value), dialogError), "primary");
  dialog("移到项目待办",
    items.length ? el("p", {}, items.map(item => item.title).join("、")) : null,
    skipped ? notice("已跳过 " + skipped + " 条不可移动的待办。") : null,
    target, items.length ? notice(moveNotice) : null,
    el("div", {class: "form-actions"}, button("取消", () => $("dialog").close()), target ? submit : null));
}
function openTrash(kind) {
  const rows = state.items.filter(item => item.sync_state === "deleted" && (!kind || item.kind === kind));
  dialog("本地回收站", rows.length ? compact(["标题", "归属", "操作"], rows.map(item => [
    item.title, item.container_name, button("恢复", event => action(event.currentTarget, async () => {
      await api("/items/" + item.local_id + "/restore", "POST");
      await reload();
      openTrash(kind);
    }, dialogError)),
  ])) : notice("回收站为空。"));
}
function openConflict(item) {
  const {remote, previous, reason} = item.conflict;
  const reasons = {move: "移动未完成", remote_deleted: "本地有修改，但 Outlook 已删除",
    readonly: "Outlook 中的条目已变为只读", local_deleted: "本地删除了条目，但 Outlook 又修改了它",
    both: "本地和 Outlook 都修改了这条记录", version: "推送时 Outlook 版本已变化"};
  const fallback = item.move_target ? "move" : !remote ? "remote_deleted" :
    remote.is_readonly ? "readonly" : previous === "deleted" ? "local_deleted" : "both";
  const showRemaining = () => {
    const remaining = state.items.filter(entry => entry.sync_state === "conflict");
    if (!remaining.length) {
      openSync();
      toast("冲突已全部解决，可以推送", "success");
      return;
    }
    dialog("待处理的同步冲突", ...remaining.map(entry =>
      button(entry.title + " · " + entry.container_name, () => openConflict(entry))));
  };
  const apply = (control, body) => action(control, async () => {
    await api("/items/" + item.local_id + "/resolve", "POST", body);
    await reload();
    showRemaining();
  }, dialogError);
  const local = button(remote ? "保留本地" : "恢复为待推送",
    event => apply(event.currentTarget, {choice: "local"}), "primary", {disabled: remote?.is_readonly});
  const useRemote = button("采用 Outlook", event => apply(event.currentTarget, {choice: "remote"}));
  const editable = {title:"标题", notes:"备注", categories:"分类", start_at:"开始", end_at:"结束", all_day:"全天",
    location:"地点", due_date:"截止", status:"状态", importance:"优先级", contact:"联系人字段"};
  const mergeFields = remote && !remote.is_readonly && previous !== "deleted" && !item.move_target ?
    Object.entries(editable).filter(([key]) => JSON.stringify(item[key]) !== JSON.stringify(remote[key]) &&
      (item.kind === "contact" ? ["title", "notes", "contact"].includes(key) : key !== "contact")) : [];
  const choices = mergeFields.map(([key, label]) => [key, label, select(
    [["local", "本地"], ["remote", "Outlook"]], "local")]);
  const picker = remote?.is_readonly || item.move_target || previous === "deleted" ||
    (remote && item.kind === "contact") ? null : select(
      options(item.kind).filter(opt => opt.writable !== false && opt.id !== item.container_id &&
        (!state.allow[item.kind].length || state.allow[item.kind].includes(opt.id))).map(opt => [opt.id, opt.name]));
  dialog("处理同步冲突", notice(item.title), notice(reasons[reason || fallback], "alert"),
    previewDiff(item.baseline, remote),
    previewDiff(item.baseline, previous === "deleted" ? null : item),
    el("div", {class: "stack"},
      el("div", {}, local, remote ? " 保留本地修改，确认推送后覆盖 Outlook。" : " 把本地内容恢复为待推送的新增条目。"),
      el("div", {}, useRemote, item.move_target ? " 放弃本地修改，已建立的目标副本会作为独立条目保留。" :
        " 放弃本地修改并应用 Outlook 当前版本。"),
      choices.length ? el("details", {}, el("summary", {}, "逐字段合并"),
        choices.map(([, label, input]) => field(label, input)),
        button("保存字段选择", event => apply(event.currentTarget, {choice: "merge",
          fields: Object.fromEntries(choices.map(([key,, input]) => [key, input.value]))})),
        " 按选择保留各字段，合并结果可重新预览。") : null,
      picker?.options.length ? el("div", {}, field("目标日历或列表", picker),
        button("改到其他日历 / 列表", event => apply(event.currentTarget,
          {choice: "retarget", target: picker.value})), " 更新本地目标，下次确认后推送。") : null,
      button("返回待处理列表", showRemaining)));

}
function openRecovery(item) {
  const target = item.container_id || options(item.kind).find(entry => entry.default)?.id;
  const candidates = state.items.filter(row => row.sync_state === "synced" && row.kind === item.kind &&
    row.title === item.title && row.container_id === target);
  const picker = select([["", "请选择 Outlook 条目"], ...candidates.map(row =>
    [row.local_id, describe(row).split("\n").slice(0, 3).join(" · ")])], "");
  const confirmation = confirmDelete("未创建");
  async function recover(body) {
    await api("/items/" + item.local_id + "/recover", "POST", body);
    await reload();
    openSync();
  }
  dialog("核对上次创建结果", notice(item.sync_error, "alert"),
    notice("请在 Outlook 核对。若已经创建，先拉取，再关联确认过的条目；若确认未创建，可以恢复为待推送。"),
    field("已拉取的同名条目", picker),
    button("关联已创建条目", event => action(event.currentTarget, () =>
      recover({choice: "link", candidate_id: picker.value}), dialogError)),
    field("确认未创建时，输入「未创建」", confirmation),
    button("允许重新推送", event => action(event.currentTarget, () =>
      recover({choice: "retry", confirmation: confirmation.value}), dialogError)));
}

function pendingForOutlook(item) {
  return item.sync_state !== "synced" && (item.sync_state !== "deleted" || Boolean(item.remote_id));
}

function pendingButtons(item) {
  if (item.sync_state === "deleted") {
    return [button("恢复删除", event => revertQueued(event.currentTarget, item))];
  }
  if (item.sync_state === "conflict") {
    return [button("处理冲突", () => openConflict(item))];
  }
  if (uncertain(item)) {
    return [button("核对创建", () => openRecovery(item))];
  }
  if (!writable(item)) return [];
  return [
    button("编辑", () => {
      $("dialog").close();
      openItem(item, state.today, {onClose: openSync});
    }),
    button(item.sync_state === "new" ? "撤销新增" : "撤销修改",
      event => revertQueued(event.currentTarget, item)),
  ];
}

function revertQueued(control, item) {
  action(control, async () => {
    const operation = item.sync_state === "deleted" ? "restore" : "revert";
    await api("/items/" + item.local_id + "/" + operation, "POST");
    await reload();
    openSync();
    const message = item.sync_state === "new" ? "已撤销新增，可在本地回收站恢复。" :
      item.sync_state === "deleted" ? "已恢复此条目的删除前版本。" : "已恢复到上次同步的版本。";
    $("dialog-content").prepend(el("p", {class: "muted", role: "status"}, message));
  }, dialogError);
}

function pendingRow(item, {before, after, label, blocked, moving = false}) {
  const display = after || before || item;
  const conflict = item.sync_state === "conflict";
  const deleted = item.sync_state === "deleted";
  const moved = deleted || item.status === "completed" ? state.moved?.[item.local_id] : null;
  const fields = previewFields(display);
  const first = !deleted && before && after ? changedPreviewFields(before, after)[0] : null;
  const summary = moved ? "原待办将标记完成" : first ?
    [first.label, first.oldValue || "无", "→", first.newValue || "无"].join(" ") :
    [display.container_name, fields["时间"], fields["截止"], moving ? "创建目标后移除源条目" : ""].filter(Boolean).join(" · ");
  const error = blocked || item.sync_error;
  const area = el("div", {class: "ios-row-expansion"});
  const commands = pendingButtons(item);
  const retarget = blocked && !conflict && !uncertain(item) && writable(item) && /不可写|白名单|只读|选择目标/.test(blocked);
  if (retarget) commands.unshift(button("改选目标", () => openItem(item, state.today, {
    onClose: () => requestPushPreview(syncPull),
  }), "link"));
  const row = groupedRow({
    leading: el("small", {class: "ios-row-sub"}, {event: "日程", todo: "待办", contact: "联系人"}[display.kind]),
    title: el(deleted ? "del" : "strong", {title: display.title}, display.title),
    sub: error || summary,
    trail: el("span", {class: "ios-row-sub"}, moved ? "→ 项目 " + moved : label),
    actions: commands,
    onExpand: first || conflict ? event => {
      const expanded = event.currentTarget.getAttribute("aria-expanded") === "true";
      event.currentTarget.setAttribute("aria-expanded", String(!expanded));
      area.replaceChildren(...(expanded ? [] : [previewDiff(before, after, conflict)].filter(Boolean)));
    } : null,
    details: area,
    className: "pending-grouped-row" + (error ? " pending-warning" : ""),
  });
  if (commands.length) row.addEventListener("contextmenu", event =>
    showContextMenu(event, commands.map(command => ({label: command.textContent, run: () => command.click()})), $("dialog")));
  return row;
}

function syncTargets(kind) {
  const items = options(kind);
  const restriction = state.allow[kind];
  return items.length ? compact(["名称", "ID", "写入"], items.map(item => [
    item.name, el("code", {}, item.id), item.writable === false ? "Outlook 只读" :
      restriction.length && !restriction.includes(item.id) ? "受配置限制" : "可写入",
  ])) : notice("拉取后显示同步目标。");
}

let outlookJobId;
let latestOutlookJob;
let outlookHistory = [];
let syncPull;

function outlookSummary(result) {
  const counts = result.counts;
  if (!counts) return "已推送 " + result.details.length + " 条 · 成功 " + result.success +
    "、失败 " + result.failed + "、冲突 " + result.conflicts + "、跳过 " + result.blocked;
  const labels = {event: "日程", todo: "待办", contact: "联系人"};
  return "已从 Outlook 拉取 " + result.received + " 条 · " + Object.entries(counts)
    .map(([kind, n]) => labels[kind] + " 新增 " + n.added + "、更新 " + n.updated +
      "、Outlook 已删除 " + n.deleted + "、未变 " + n.unchanged + "、冲突 " + n.conflict)
    .join(" · ");
}

function outlookDetails(job) {
  const labels = {added: "新增", updated: "更新", deleted: "已删除", conflict: "冲突",
    success: "成功", failed: "失败", conflicts: "冲突", blocked: "跳过"};
  dialog("同步详情", notice(job.error || outlookSummary(job.result)), ...(
    job.result?.details || []).map(row => el("section", {class: "pending-group"},
      el("strong", {}, labels[row.change] + " · " + row.title + " · " + row.container),
      row.explanation ? notice(row.explanation) : null,
      row.change === "blocked" && state.items.some(item => item.local_id === row.id && writable(item)) ?
        button("检查或改选日历 / 列表", () => openItem(state.items.find(item => item.local_id === row.id), state.today)) : null,
      previewDiff(row.before, row.after),
      row.local ? previewDiff(row.after, row.local, true) : null,
      ["conflict", "conflicts"].includes(row.change) && state.items.some(
        item => item.local_id === row.id && item.sync_state === "conflict") ?
        button("去处理", () => openConflict(state.items.find(item => item.local_id === row.id))) : null)));
}

let outlookStarting = false;
let outlookPolling = false;
let outlookPollFailed = false;
let outlookGeneration = 0;

function paintOutlookJob() {
  const active = outlookStarting || (!outlookPollFailed && ["queued", "running"].includes(latestOutlookJob?.status));
  const status = $("outlook-job-status");
  const progress = outlookStarting ? "正在请求同步…" : latestOutlookJob?.status === "queued" ? "等待同步…" :
    latestOutlookJob?.kind === "push" ? "正在推送…" : "正在拉取…";
  status.textContent = active ? progress : "";
  const failed = !active && latestOutlookJob?.status === "failed";
  const connected = !outlookPollFailed && outlookConnected();
  const indicator = $("outlook-connection");
  const label = failed ? "同步失败" : connected ? "已连接" : "未连接或状态未知";
  indicator.dataset.status = failed ? "failed" : connected ? "connected" : "unknown";
  indicator.title = failed ? latestOutlookJob.error || label : label;
  $("open-sync").setAttribute("aria-label", "Outlook · " + label);
  $("open-sync").title = "Outlook · " + indicator.title;
  status.classList.toggle("outlook-working", active);
  const split = $("open-sync");
  split.disabled = active;
  split.classList.toggle("outlook-working", active);
  const configStatus = $("config-outlook-status");
  if (configStatus) {
    configStatus.textContent = active ? progress : failed ? latestOutlookJob.error || label : label;
    for (const control of $("config-outlook-panel").querySelectorAll(".settings-group:first-child .toolbar button")) {
      control.disabled = active || !state?.configured;
    }
  }
}

async function pollOutlookJob() {
  if (outlookPolling || outlookStarting) return;
  outlookPolling = true;
  const generation = outlookGeneration;
  try {
    await refreshOutlookJob(generation);
  } catch (error) {
    if (generation === outlookGeneration) {
      outlookPollFailed = true;
      paintOutlookJob();
    }
    throw error;
  } finally {
    outlookPolling = false;
  }
}

async function refreshOutlookJob(generation) {
  const {job, history} = await api("/outlook/job");
  if (generation !== outlookGeneration) return;
  outlookPollFailed = false;
  if (["queued", "running"].includes(job?.status)) outlookJobId = job.id;
  outlookHistory = history;
  latestOutlookJob = job;
  paintOutlookJob();
  if (!job || !["success", "failed"].includes(job.status) || job.id !== outlookJobId) return;
  outlookJobId = undefined;
  if (job.status === "failed") {
    if (job.automatic && job.error === "本次推送需要确认，请重新预览") {
      await requestPushPreview(syncPull, true);
      return;
    }
    if (job.error.startsWith("需要登录 Outlook")) openSync(true);
    toast(job.error + "。请重新连接 Outlook 或重试。", "error",
      el("span", {}, button("连接 Outlook", openSync, "toast-action"),
        button("重试", () => outlookAction(job.kind), "toast-action")), 8000);
    return;
  }
  if (job.kind !== "push") rememberPull(job.ended, false);
  await reload();
  if (generation !== outlookGeneration) return;
  paintOutlookJob();
  if (job.kind === "sync" && await previewAfterPull(job.result)) return;
  const blockedTargets = (job.result.details || []).filter(row => row.change === "blocked" &&
      /不可写|白名单|只读|选择目标/.test(row.explanation || "")).length;
  const conflicts = job.result.conflicts + blockedTargets;
  const summary = (job.kind === "push" && syncPull ? "拉取 " + syncPull.received + " 条 · " : "") +
    outlookSummary(job.result);
  if (job.kind === "push") syncPull = undefined;
  toast((conflicts ? "发现 " + conflicts + " 条冲突 · " : "") + summary, conflicts ? "warning" : "success",
    button(conflicts ? "去处理" : "查看详情", () => outlookDetails(job)), 8000);

}

async function beginOutlookJob(kind, body, preservePull = false) {
  if (outlookStarting || (!outlookPollFailed && outlookBusy())) return;
  outlookStarting = true;
  ++outlookGeneration;
  paintOutlookJob();
  let occupied = false;
  try {
    if (!preservePull) syncPull = undefined;
    const route = kind === "sync" ? "pull?sync=true" : kind;
    latestOutlookJob = await api("/outlook/job/" + route, "POST", body);
    outlookPollFailed = false;
    outlookJobId = latestOutlookJob.id;
  } catch (error) {
    if (error.status !== 409 || error.message !== "正在同步，请稍候") throw error;
    occupied = true;
  } finally {
    outlookStarting = false;
    paintOutlookJob();
  }
  if (occupied) await pollOutlookJob().catch(() => {});
}

async function previewAfterPull(pulled) {
  try {
    const preview = await api("/outlook/preview", "POST");
    if (!preview.rows.some(row => !row.blocked)) return false;
    syncPull = pulled;
    if (preview.safe) {
      await beginOutlookJob("push", {token: preview.token, automatic: true}, true);
    } else {
      openPush(preview, true);
    }
    return true;
  } catch (error) {
    toast(compactPullSummary(pulled) + " · " + error.message, "error");
    return true;
  }
}

async function requestPushPreview(pulled, needsConfirmation = false) {
  dialog("推送差异预览", notice("正在生成预览…"),
    button("取消", () => $("dialog").close()));
  const pending = $("dialog-content").firstElementChild;
  try {
    const preview = await api("/outlook/preview", "POST");
    if (!$("dialog").open || !$("dialog-content").contains(pending)) return;
    syncPull = pulled;
    openPush(preview, needsConfirmation);
  } catch (error) {
    if ($("dialog").open && $("dialog-content").contains(pending)) dialogError(error);
  }
}

function outlookAction(kind) {
  return kind === "push" ? requestPushPreview() :
    beginOutlookJob(kind).catch(error => toast(error.message, "error"));
}

function outlookButton(kind, label) {
  return button(label, () => outlookAction(kind), "outline", {
    disabled: !state.configured || ["queued", "running"].includes(latestOutlookJob?.status)});
}

let outlookTargetDraft;
async function openSync(needsLogin = false) {
  if ($("dialog").open) $("dialog").close();
  await switchView("agent-config");
  selectConfigTab("outlook");
  renderOutlookSettings(needsLogin === true);
}

const outlookTargetKinds = [["event", "日历"], ["todo", "待办列表"], ["contact", "联系人文件夹"]];

function outlookTargetsPayload() {
  const draft = outlookTargetDraft;
  return Object.fromEntries(outlookTargetKinds.map(([kind]) => {
    const raw = draft && typeof draft[kind] === "string" ? draft[kind] : (state?.allow?.[kind] || []).join("\n");
    return [kind, raw.split(/\r?\n/).map(value => value.trim()).filter(Boolean)];
  }));
}

function outlookTargetsDirty() {
  if (!state?.allow) return false;
  const saved = Object.fromEntries(outlookTargetKinds.map(([kind]) => [kind, state.allow[kind] || []]));
  return JSON.stringify(outlookTargetsPayload()) !== JSON.stringify(saved);
}

function renderOutlookSettings(needsLogin = false) {
  const host = $("config-outlook-panel");
  if (!state || host.hidden) return;
  const pending = state.items.filter(pendingForOutlook);
  const labels = {new: "新增", modified: "修改", deleted: "删除", conflict: "冲突"};
  const counts = ["new", "modified", "deleted", "conflict"].map(key =>
    badge(key, labels[key] + " " + pending.filter(item => item.sync_state === key).length));
  const actions = el("div", {class: "toolbar"}, button("连接 Outlook", event => action(event.currentTarget,
    async () => {
      await api("/outlook/login", "POST");
      await reload();
      openSync();
      toast("已连接 Outlook。", "success");
    }, error => toast(error.message, "error")), "outline", {disabled: !state.configured}),
  outlookButton("pull", "拉取"), outlookButton("push", "推送"), outlookButton("sync", "同步"));
  const previousOpen = new Set([...host.querySelectorAll("details[open] > summary")].map(summary => summary.textContent));
  const inputs = outlookTargetKinds.map(([kind, label]) => {
    const input = el("textarea", {rows:2, "aria-label":label + " 写入白名单", placeholder:"留空允许 Outlook 可写入的位置"});
    input.value = outlookTargetDraft?.[kind] ?? state.allow[kind].join("\n");
    input.oninput = () => { outlookTargetDraft ??= Object.fromEntries(outlookTargetKinds.map(([key]) => [key, state.allow[key].join("\n")])); outlookTargetDraft[kind] = input.value; };
    return [kind, input, el("section", {class:"settings-group"}, el("h3", {}, label), syncTargets(kind), field("写入白名单 ID（每行一个）", input))];
  });
  const targets = el("details", {open:previousOpen.has("同步目标与写入权限")}, el("summary", {}, "同步目标与写入权限"),
    el("div", {class:"outlook-targets-body"},
      el("div", {class:"outlook-targets-grid"}, inputs.map(row => row[2])),
      el("small", {class:"settings-note"}, "修改后点击上方「保存」生效；清空即允许 Outlook 可写入的全部位置。")));
  const queue = ["event", "todo", "contact"].map(kind => {
    const rows = pending.filter(item => item.kind === kind);
    if (!rows.length) return null;
    return el("section", {class: "pending-group"},
      el("h3", {}, {event: "日历事件", todo: "待办事项", contact: "联系人"}[kind]),
      rows.map(item => pendingRow(item, {
        before: item.conflict ? item.conflict.remote : item.baseline,
        after: (item.conflict?.previous || item.sync_state) === "deleted" ? null : item,
        label: labels[item.sync_state], moving: Boolean(item.move_target),
      })));
  });
  const history = el("details", {open:previousOpen.has("同步记录与备份")}, el("summary", {}, "同步记录与备份"),
    ...outlookHistory.map(job => button(job.ended.slice(0, 16).replace("T", " ") + " · " +
      (job.kind === "push" ? (job.automatic ? "自动推送 · " : "确认后推送 · ") : "") +
      (job.error || outlookSummary(job.result)), () => outlookDetails(job))),
    state.logs.length ? compact(["时间", "记录"], state.logs.map(row => [row.at.slice(0, 19), row.message])) :
      notice("暂无同步记录。"),
    ...state.backups.map(row => el("p", {}, el("a", {href: "/api/backups/" + row.id, download: true},
      "下载备份 · " + row.at.slice(0, 19).replace("T", " ")))));
  const config = state.config_error || (!state.configured ?
    "请按 README 注册个人 Microsoft 应用，在 config.json 中填入客户端 ID，再连接 Outlook。" :
    (needsLogin === true || !outlookConnected()) ? "请先连接 Outlook。" :
    "默认可写入 Outlook 允许编辑的位置。同步时，无风险变更会直接推送。仅推送始终需要确认。");
  const auto = select(autoPullOptions.map(([value, label]) => [String(value), label]), String(autoPullMinutes()), {"aria-label":"自动拉取间隔"});
  auto.onchange = () => setAutoPullMinutes(Number(auto.value));
  host.replaceChildren(
    el("div", {class:"outlook-top-grid"},
      el("section", {class:"settings-group outlook-connect-card"}, el("h2", {}, "连接与同步"),
        notice(config, state.config_error ? "alert" : "muted"), el("p", {role:"status", id:"config-outlook-status"}), actions,
        el("label", {class:"settings-inline-field"}, el("span", {}, "自动拉取（本机即时生效）"), auto),
        el("small", {class:"settings-note"}, pullNote || "还没有拉取过")),
      el("section", {class:"settings-group outlook-pending-card"}, el("h2", {}, "待同步条目"),
        el("div", {class: "sync-stats"}, counts),
        pending.length ? el("div", {class: "pending-queue"}, queue) : notice("没有待推送的条目。"))),
    el("section", {class:"settings-group outlook-more-card"}, targets, history));
  paintOutlookJob();
}
function previewOperationLabel(row, labels) {
  if (row.operation === "update" && row.after?.kind === "todo" &&
      row.before?.status !== "completed" && row.after.status === "completed") return "标记完成";
  return labels[row.operation];
}
function compactPullSummary(result) {
  const kinds = {event: "日程", todo: "待办", contact: "联系人"};
  const actions = {added: "新增", updated: "更新", deleted: "删除", conflict: "冲突"};
  const changes = Object.entries(result.counts || {}).flatMap(([kind, counts]) =>
    Object.entries(actions).flatMap(([key, label]) => counts[key] ? [kinds[kind] + label + " " + counts[key]] : []));
  return "已拉取 " + result.received + " 条" + (changes.length ? "：" + changes.join("、") : "，无变化");
}

function openPush(preview, needsConfirmation = false) {
  const labels = {create: "新增", update: "修改", delete: "删除", discard: "清理本地删除", move: "移动"};
  const confirm = confirmDelete("删除");
  const allowed = preview.rows.filter(row => !row.blocked).length;
  const submit = button("推送 " + allowed + " 条", event => action(event.currentTarget, async () => {
    await beginOutlookJob("push", {token: preview.token, confirmation: confirm.value}, true);
    $("dialog").close();
  }, dialogError), "primary", {disabled: !allowed || preview.deletes > 10});
  confirm.addEventListener("input", () => submit.disabled = !allowed || confirm.value !== "删除");
  const groups = new Map(["需处理", "新增", "修改", "标记完成", "移动", "删除", "清理本地删除"]
    .map(title => [title, []]));
  const visible = new Set();
  for (const row of preview.rows) {
    const label = previewOperationLabel(row, labels);
    groups.get(row.blocked ? "需处理" : label).push(pendingRow(row.item, {
      before: row.before, after: row.after, label, blocked: row.blocked, moving: row.operation === "move",
    }));
    visible.add(row.item.local_id);
  }
  for (const item of state.items) {
    if (item.sync_state !== "conflict" || visible.has(item.local_id)) continue;
    groups.get("需处理").push(pendingRow(item, {before: item.conflict?.remote, after: item,
      label: "冲突", blocked: "解决冲突后可以重新推送"}));
  }
  const sections = [...groups].filter(([, rows]) => rows.length).map(([title, rows]) => ({title, count: rows.length, rows}));
  dialog("推送差异预览", el("div", {class: "ios-sheet push-sheet"},
    el("div", {class: "push-sheet-summary"},
      syncPull ? el("details", {}, el("summary", {"aria-label": "拉取详情"}, compactPullSummary(syncPull)),
        notice(outlookSummary(syncPull))) : null,
      notice(allowed ? "将推送 " + allowed + " 条到 Outlook，推送前会自动备份" : "本地没有可推送的修改"),
      needsConfirmation ? notice("需要确认 · " + (preview.risks?.join("、") || "本地数据或配置已变化"), "alert") : null,
      preview.categories.length ? notice("将创建主分类 " + preview.categories.join("、")) : null),
    el("div", {class: "ios-sheet-body"}, groupedList(sections)),
    preview.deletes > 10 ? el("div", {class: "push-sheet-summary"}, field("本次含超过 10 条删除，请输入「删除」", confirm)) : null,
    el("footer", {class: "sheet-footer"}, button("返回同步", openSync), el("div", {}, submit))));
}

function openExit() {
  const confirm = button("退出程序", event => action(event.currentTarget, async () => {
    await api("/exit", "POST");
    exited = true;
    document.querySelector(".masthead").hidden = true;
    document.querySelector("main").hidden = true;
    $("toast").hidePopover();
    $("drawer").hidden = $("close-dialog").hidden = true;
    document.title = "工作台已退出";
    dialog("工作台已退出", notice("现在可以关闭此网页。"));
  }, dialogError), "danger");
  dialog("退出工作台",
    notice(typeof tableDrafts !== "undefined" && tableDrafts.size ? "退出会停止本机服务，表格中尚未保存的改动会丢失。" :
      $("drawer").hidden ? "退出会停止本机服务。已保存的修改可在下次打开时继续。" :
        "侧栏中尚未保存的修改会丢失。"),
    el("div", {class: "form-actions"}, button("取消", () => $("dialog").close()), confirm));
}

bindDialogDismiss($("dialog"), $("close-dialog"));
bindDialogDismiss($("item-dialog"), $("close-item-dialog"));
$("item-dialog").addEventListener("close", () => {
  const onClose = itemDialogOnClose;
  itemDialogOnClose = null;
  onClose?.();
});
document.querySelectorAll(".calendar-suggest-entry").forEach(node =>
  node.addEventListener("click", () => openCalendarSuggestions(node)));
document.querySelectorAll("[data-view]").forEach(node => node.addEventListener("click", async () => {
  if (!state || !await switchView(node.dataset.view)) return;
  if (!workbenchViews.has(view)) autoPull(true);
}));
bindNavDrag();
bindWorkbench();
document.querySelectorAll("[data-mode]").forEach(node => node.addEventListener("click", () => {
  if (!state) return;
  calendarMode = node.dataset.mode;
  render();
}));
document.querySelectorAll("[data-calendar-page]").forEach(node => node.addEventListener("click", () => {
  if (!state) return;
  const page = node.dataset.calendarPage;
  if (page === calendarPage) return;
  calendarPage = page;
  render();
  if (calendarPage === "expiries") refreshExpiries().catch(showError);
}));
$("calendar-slot-minutes").addEventListener("change", event => {
  calendarSlotMinutes = Number(event.target.value);
  localStorage.setItem("calendar-slot-minutes", String(calendarSlotMinutes));
  if (state) render();
});
document.querySelectorAll("[data-table-kind]").forEach(node => node.addEventListener("click", () => {
  if (!state) return;
  tableKind = node.dataset.tableKind;
  render();
}));
$("new-todo").addEventListener("click", () => state && openItem(null, state.today, {kind: "todo"}));
$("new-contact").addEventListener("click", () => state && openItem(null, state.today, {kind: "contact"}));
$("exit-app").addEventListener("click", openExit);
bindOutlookMenu();
paintPullNote();
setInterval(() => pollOutlookJob().catch(() => {}), 1000);
$("open-import").addEventListener("click", () => openImport());
$("open-trash").addEventListener("click", () => openTrash());
$("contact-trash").addEventListener("click", () => openTrash("contact"));
$("connect-contacts").addEventListener("click", event => authorizeContacts(event.currentTarget));

async function undoLocalEdit() {
  await api("/undo", "POST");
  await reload();
  toast("已撤销上次本地编辑");
}
$("undo").addEventListener("click", event => action(event.currentTarget, undoLocalEdit));
bindCalendarSelection();
for (const [id, offset] of [["calendar-today", 0], ["calendar-prev", -1], ["calendar-next", 1]]) {
  $(id).addEventListener("click", () => moveCalendar(offset));
}
for (const id of ["filter-calendar", "filter-list", "filter-status", "filter-event", "filter-text",
  "filter-contact-folder", "filter-contact-query"]) {
  $(id).addEventListener($(id).type === "search" ? "input" : "change", () => {
    if (!state) return;
    todoPage = 1;
    render();
  });
}
if (typeof bindTableActions === "function") bindTableActions();
const savedCalendars = readStored("calendar-filter-selection", null);
if (Array.isArray(savedCalendars)) selectedCalendars = new Set(savedCalendars);
for (const [name, title] of [["calendar", "日历"], ["todo", "待办列表"], ["board", "看板筛选"], ["projects", "项目筛选"]]) bindViewSidebar(name, title);
$("calendar-select-all").addEventListener("click", () => selectCalendars(null));
$("calendar-clear-selection").addEventListener("click", () => selectCalendars(new Set()));
$("todo-select-all").addEventListener("click", () => selectTodoLists([]));
$("todo-clear-selection").addEventListener("click", () => selectTodoLists("none"));
bindCalendarCompletions();
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !$("dialog").open && !$("item-dialog").open && !$("confirm-dialog").open) dismissDrawer();
});

// Keyboard saving: Ctrl/Cmd+S anywhere, Ctrl/Cmd+Enter in a text box, Enter in a one-line field of an
// inline editor or a workbench dialog. Each presses the save button marked data-save of the place
// being edited, so the button's own checks and busy state still apply.
const macKeys = /Mac|iPhone|iPad/.test(navigator.platform);
function saveHint(label = "保存") {
  return label + "（" + (macKeys ? "⌘S" : "Ctrl+S") + "）";
}
function usable(node) {
  return node && !node.disabled && !node.hidden && node.offsetParent !== null;
}
function saveTarget(origin) {
  const modal = document.querySelector("dialog[open]#item-dialog") || document.querySelector("dialog[open]#dialog");
  if (modal) return [...modal.querySelectorAll("[data-save]")].filter(usable).pop() || null;
  const form = origin?.closest?.("form");
  const formSave = form && [...form.querySelectorAll("[data-save]")].find(usable);
  if (formSave) return formSave;
  // An inline editor on screen (a hidden page may still hold one in its markup).
  const editor = origin?.closest?.("[data-editor]") || [...document.querySelectorAll("[data-editor]")].find(usable);
  if (editor) return [...editor.querySelectorAll("[data-save]")].filter(usable).pop() || null;
  if (view === "table" && usable($("save-table"))) return $("save-table");
  return null;
}
function pressSave(origin) {
  const target = saveTarget(origin);
  if (!target || busy) return false;
  target.click();
  return true;
}
document.addEventListener("keydown", event => {
  const mod = macKeys ? event.metaKey : event.ctrlKey;
  if (event.isComposing || event.altKey) return;
  if (mod && !event.shiftKey && event.key.toLowerCase() === "s") {
    const target = saveTarget(document.activeElement);
    if (!target) return; // no open dialog/editor owns the shortcut: don't intercept it
    event.preventDefault(); // never the browser's "save page"
    if (!busy) target.click();
    return;
  }
  if (event.key !== "Enter" || event.shiftKey) return;
  const origin = event.target;
  const area = origin.closest?.("[data-editor]") || origin.closest?.("dialog[open]");
  if (!area) return;
  if (origin.matches("textarea")) {
    if (!mod) return;
    event.preventDefault();
    pressSave(origin);
  } else if (!mod && origin.matches('input[type="text"], input:not([type])') && !origin.closest("form") &&
      area.querySelector("[data-save]")) {
    // Forms (the item dialog, add-todo) already submit on Enter.
    if (pressSave(origin)) event.preventDefault();
  }
});
$("save-table").title = saveHint("保存改动");
// Keep the local service alive while a page is open; it exits shortly after the last page closes.
const pageId = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2);
let serviceRetry = 0;
let pageContactPending = false;
let servicePid;
let staticVersion;
let promptedStaticVersion;
function notifyStaticUpdate(nextVersion) {
  if (!nextVersion || promptedStaticVersion === nextVersion) return;
  promptedStaticVersion = nextVersion;
  toast("界面已更新，点击刷新以加载最新功能", "warning",
    button("刷新页面", () => location.reload(), "outline"), 30000);
}
async function pageBeat() {
  if (exited || pageContactPending) return;
  pageContactPending = true;
  clearTimeout(serviceRetry);
  const banner = $("service-reconnect");
  try {
    if (!banner.hidden) {
      const runtime = await fetch("/api/runtime", {signal: AbortSignal.timeout(4000)});
      if (!runtime.ok) throw new Error();
    }
    const response = await fetch("/api/pages/" + pageId + "/beat", {
      method: "POST", signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) throw new Error();
    const runtime = await response.json();
    const restarted = Boolean(servicePid && runtime.pid && servicePid !== runtime.pid);
    const staticChanged = Boolean(staticVersion && runtime.static_version && staticVersion !== runtime.static_version);
    if (!banner.hidden || restarted) {
      await reload();
      await loadWorkbench();
      if (versionBusy === "restart") versionBusy = "";
      await refreshVersion();
      if (versionDialogOpen()) openVersionUpdates();
      banner.hidden = true;
    }
    if (staticChanged) {
      notifyStaticUpdate(runtime.static_version);
    } else if (restarted) {
      toast("工作台已于 " + runtime.started.slice(11, 16) + " 重启，原因：" + runtime.previous_exit);
    }
    if (runtime.pid) servicePid = runtime.pid;
    if (!staticVersion && runtime.static_version) staticVersion = runtime.static_version;
  } catch {
    if (!exited) {
      banner.hidden = false;
      serviceRetry = setTimeout(pageBeat, 5000);
    }
  } finally {
    pageContactPending = false;
  }
}
pageBeat();
setInterval(() => { if ($("service-reconnect").hidden) pageBeat(); }, 15000);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && pageBeat());
window.addEventListener("pagehide", event => {
  if (!event.persisted) navigator.sendBeacon("/api/pages/" + pageId + "/close");
});
for (const event of ["pageshow", "focus", "online"]) window.addEventListener(event, pageBeat);
let versionInfo;
function showVersion(info) {
  versionInfo = info;
  const version = $("brand-version");
  version.hidden = !info.version;
  version.textContent = info.version ? "v" + info.version : "";
  version.title = [info.branch, info.commit].filter(Boolean).join(" · ");
  const badge = $("brand-update");
  const update = info.update;
  badge.hidden = !update?.available && !update?.error;
  badge.textContent = update?.error ? "无法检查更新" : "有更新";
  badge.title = update?.error ?? "";
  badge.toggleAttribute("data-error", Boolean(update?.error));
}

let versionBusy = "";
function openVersionUpdates() {
  const info = versionInfo;
  if (!info) return;
  const update = info.update;
  const checking = versionBusy === "check" || info.checking;
  const busy = Boolean(versionBusy) || checking;
  const ready = !busy && info.can_update && update?.checked_at && !update.error && update.available;
  const summary = checking ? "正在检查远程更新…" :
    !update ? "无法检查当前安装目录。" :
    update.error ? update.error :
    !update.checked_at ? "尚未完成更新检查，请先检查更新。" :
    update.available ? "发现上游提交，可以检查本机更新条件。" :
    update.behind === null ? "未找到可用的上游跟踪分支。" :
    "未发现可安装的上游更新。";
  const localReason = info.blocked_reason === "当前分支已是最新版本" && (checking || !update?.checked_at || update.error)
    ? "等待远程检查结果。" : info.blocked_reason;
  const status = el("p", {role: "status"}, versionBusy === "update" ? "正在拉取更新并同步必要依赖…" :
    versionBusy === "restart" ? "更新完成，正在重启工作台…" :
    ready ? "确认后将更新并重启工作台。" : localReason || "请先完成远程检查。");
  const check = button(checking ? "正在检查…" : update?.error ? "重新检查" : "检查更新", async () => {
    if (versionBusy) return;
    versionBusy = "check";
    openVersionUpdates();
    try {
      showVersion(await api("/version/check", "POST"));
    } catch (error) {
      showVersion({...info, update: {error: "检查失败，请重新检查。"}});
    } finally {
      versionBusy = "";
      if (versionDialogOpen()) openVersionUpdates();
    }
  }, "outline", {disabled: busy || !update});
  const install = button("更新工作台", async () => {
    if (versionBusy || !ready) return;
    if (!await askConfirm({title: "更新工作台", message: "将快进拉取上游代码，必要时同步依赖并重启工作台。", confirmLabel: "确认更新"})) return;
    if (versionBusy) return;
    versionBusy = "update";
    openVersionUpdates();
    try {
      const result = await api("/version/update", "POST");
      showVersion(result);
      versionBusy = result.restart_scheduled ? "restart" : "";
      if (versionDialogOpen()) {
        openVersionUpdates();
        if (result.restart_needed) $("dialog-content").querySelector('[role="status"]').textContent = "更新完成，请手动重启工作台。";
      }
      if (result.restart_scheduled) setTimeout(pageBeat, 1000);
    } catch (error) {
      versionBusy = "";
      try { showVersion(await api("/version")); } catch {}
      if (versionDialogOpen()) {
        openVersionUpdates();
        $("dialog-content").querySelector('[role="status"]').textContent = error.message;
      }
    }
  }, "primary", {disabled: !ready});
  const details = el("details", {}, el("summary", {}, "高级选项"));
  if (update?.error_detail) details.append(el("pre", {class: "version-commands"}, update.error_detail));
  if (info.directory) {
    const commands = "Set-Location -LiteralPath '" + info.directory.replaceAll("'", "''") + "'\ngit fetch --tags origin\nif ($LASTEXITCODE -ne 0) { return }\ngit merge --ff-only \"@{u}\"\nif ($LASTEXITCODE -ne 0) { return }\nuv sync --locked\nif ($LASTEXITCODE -ne 0) { return }\n.\\start-workbench.ps1 -Restart";
    details.append(el("pre", {class: "version-commands"}, commands),
      button("复制命令", () => navigator.clipboard.writeText(commands).then(() => toast("已复制命令")), "outline"));
  }
  dialog("工作台 " + $("brand-version").textContent,
    el("div", {id: "version-dialog-state", "data-no-dirty-check": ""},
      el("p", {}, [info.branch, info.commit].filter(Boolean).join(" · ")),
      el("p", {}, summary),
      el("p", {}, [update?.latest_tag && "远程最新版本 " + update.latest_tag,
        update?.checked_at && !update.error && update.behind !== null && "落后 " + update.behind + " 个提交"].filter(Boolean).join(" · ")),
      status, el("div", {class: "actions"}, install, check), details));
}

function versionDialogOpen() {
  return $("dialog").open && Boolean($("version-dialog-state"));
}

$("brand-version").addEventListener("click", openVersionUpdates);
$("brand-update").addEventListener("click", openVersionUpdates);
function refreshVersion() {
  return api("/version").then(info => {
    if (versionBusy) return;
    const wasChecking = versionInfo?.checking;
    showVersion(info);
    if (versionDialogOpen() && wasChecking !== info.checking) openVersionUpdates();
  }).catch(() => {});
}
refreshVersion();
setInterval(refreshVersion, 60000);
reload().then(() => { autoPull(true); return loadWorkbench(); }).catch(error => toast(error.message, "error"));
