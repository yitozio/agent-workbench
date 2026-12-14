"use strict";

let openMultiFilter = null;

function filterIncludes(filter, key) {
  return filter !== "none" && (!filter.length || filter.includes(key));
}

function normalizeMultiFilter(selection, keys) {
  if (selection === "none") return selection;
  const active = Array.isArray(selection) ? [...new Set(selection)].filter(value => keys.includes(value)) : [];
  return active.length === keys.length ? [] : active;
}

function changeFilterSelection(previous, keys, value, checked) {
  if (value === "") return checked ? [] : "none";
  const next = new Set(previous === "none" ? [] : previous.length ? previous : keys);
  if (checked) next.add(value);
  else next.delete(value);
  return !next.size ? "none" : next.size === keys.length ? [] : [...next];
}

function positionMultiFilter(toggle, panel) {
  const gap = 4;
  const margin = 8;
  const {clientWidth: width, clientHeight: height} = document.documentElement;
  const anchor = toggle.getBoundingClientRect();
  panel.style.maxHeight = "";
  if (!panel.matches(":popover-open")) panel.showPopover();
  const natural = panel.getBoundingClientRect();
  const top = Math.max(margin, anchor.top);
  const bottom = Math.min(height - margin, anchor.bottom);
  const below = height - bottom - gap - margin;
  const above = top - gap - margin;
  const upwards = below < natural.height && above > below;
  panel.style.maxHeight = Math.max(0, Math.min(height * 0.55, upwards ? above : below)) + "px";
  const menuWidth = panel.getBoundingClientRect().width;
  const alignEnd = toggle.parentElement.dataset.align === "end" ||
    anchor.left > width / 2 || anchor.left + menuWidth > width - margin;
  const left = alignEnd ? anchor.right - menuWidth : anchor.left;
  panel.style.left = Math.max(margin, Math.min(left, width - margin - menuWidth)) + "px";
  panel.style.top = (upwards ? top - gap - panel.offsetHeight : bottom + gap) + "px";
}

function expandedMultiFilter() {
  return document.querySelector('.project-filter button[aria-expanded="true"]');
}

function closeMultiFilter(restoreFocus = false) {
  const toggle = expandedMultiFilter();
  openMultiFilter = null;
  if (!toggle) return;
  toggle.nextElementSibling.hidePopover();
  toggle.setAttribute("aria-expanded", "false");
  if (restoreFocus) toggle.focus({preventScroll: true});
}

document.addEventListener("pointerdown", event => {
  if (openMultiFilter && !expandedMultiFilter()?.parentElement.contains(event.target)) closeMultiFilter();
}, true);
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || !openMultiFilter || document.querySelector("dialog[open], .context-menu")) return;
  closeMultiFilter(true);
  event.stopImmediatePropagation();
});
window.addEventListener("resize", () => closeMultiFilter());
let multiFilterFrame = 0;
document.addEventListener("scroll", event => {
  if (!openMultiFilter || multiFilterFrame || event.target.closest?.(".project-filter-panel")) return;
  multiFilterFrame = requestAnimationFrame(() => {
    multiFilterFrame = 0;
    const toggle = expandedMultiFilter();
    if (!toggle) return;
    const rect = toggle.getBoundingClientRect();
    if (!rect.width || rect.bottom <= 0 || rect.top >= document.documentElement.clientHeight) {
      closeMultiFilter();
      return;
    }
    positionMultiFilter(toggle, toggle.nextElementSibling);
  });
}, true);

function filterDot(dot) {
  if (!dot) return null;
  if (typeof dot === "object") {
    return el("i", {class: "dot", style: "--state: " + dot.color, "aria-hidden": "true"});
  }
  const color = dot.startsWith("task-") ? "task-filter-dot " + dot : "state-" + dot;
  return el("i", {class: "dot " + color, "aria-hidden": "true"});
}

function selectedFilterDots(selection, entries) {
  if (selection === "none" || !selection.length) return [];
  return entries.filter(([value, , dot]) => dot && selection.includes(value))
    .slice(0, 3).map(([, , dot]) => dot);
}

function multiFilter(filters, key, label, entries, redraw, onOpen) {
  const keys = entries.map(entry => entry[0]);
  filters[key] = normalizeMultiFilter(filters[key], keys);
  const open = openMultiFilter?.filters === filters && openMultiFilter.key === key;
  const panel = el("div", {class:"project-filter-panel", popover:"manual", role:"group", "aria-label":label});
  const toggle = button("", () => {
    const opening = !panel.matches(":popover-open");
    closeMultiFilter();
    if (opening) {
      onOpen?.();
      openMultiFilter = {filters, key};
      toggle.setAttribute("aria-expanded", "true");
      positionMultiFilter(toggle, panel);
    }
  }, "outline", {"aria-expanded":String(open)});
  const options = [["", "全部"], ...entries];
  const inputs = options.map(([value, name, dot, count], index) => {
    const box = input("checkbox");
    box.dataset.filterOption = String(index);
    box.addEventListener("change", () => {
      filters[key] = changeFilterSelection(filters[key], keys, value, box.checked);
      const focused = document.activeElement === box;
      const scrollTop = panel.scrollTop;
      update();
      redraw();
      const current = expandedMultiFilter();
      if (!current) return;
      const nextPanel = current.nextElementSibling;
      positionMultiFilter(current, nextPanel);
      nextPanel.scrollTop = scrollTop;
      if (focused) (nextPanel.querySelector('[data-filter-option="' + index + '"]') || current)
        .focus({preventScroll: true});
    });
    panel.append(el("label", {}, box, filterDot(dot),
      el("span", {}, name), count === undefined ? null :
        el("span", {class: "project-filter-count"}, " " + count)));
    return box;
  });
  function update() {
    const selection = filters[key];
    const summary = selection === "none" ? "无" : !selection.length ? "全部" :
      selection.length === 1 ? entries.find(([value]) => value === selection[0])[1] : selection.length + " 项";
    const dots = selectedFilterDots(selection, entries);
    toggle.replaceChildren(
      ...(dots.length ? [el("span", {class: "filter-summary-dots", "aria-hidden": "true"}, dots.map(filterDot))] : []),
      label + "：" + summary);
    options.forEach(([value], i) => inputs[i].checked = filterIncludes(selection, value));
  }
  update();
  if (open) queueMicrotask(() => {
    if (toggle.isConnected && toggle.getAttribute("aria-expanded") === "true" &&
        !panel.matches(":popover-open")) positionMultiFilter(toggle, panel);
  });
  return el("div", {class:"project-filter"}, toggle, panel);
}
