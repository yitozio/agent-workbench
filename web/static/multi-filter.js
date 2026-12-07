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

function closeMultiFilter(restoreFocus = false) {
  const open = document.querySelector(".project-filter button[aria-expanded=true]");
  if (open) {
    if (restoreFocus) open.focus({preventScroll: true});
    open.setAttribute("aria-expanded","false");
    open.nextElementSibling.hidden = true;
  }
  openMultiFilter = null;
}

document.addEventListener("pointerdown", event => {
  if (openMultiFilter && !event.target.closest(".project-filter")) closeMultiFilter();
}, true);
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || !openMultiFilter || document.querySelector("dialog[open], .context-menu")) return;
  closeMultiFilter(true);
  event.stopImmediatePropagation();
});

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
  const panel = el("div", {class:"project-filter-panel", hidden:!open, role:"group", "aria-label":label});
  const toggle = button("", () => {
    const opening = panel.hidden;
    closeMultiFilter();
    if (opening) {
      onOpen?.();
      openMultiFilter = {filters, key};
      panel.hidden = false;
      toggle.setAttribute("aria-expanded","true");
    }
  }, "outline", {"aria-expanded":String(open)});
  const options = [["", "全部"], ...entries];
  const inputs = options.map(([value, name, dot, count], index) => {
    const box = input("checkbox");
    box.dataset.filterOption = String(index);
    box.addEventListener("change", () => {
      const previous = filters[key];
      const next = new Set(previous === "none" ? [] : previous.length ? previous : keys);
      if (value === "") filters[key] = box.checked ? [] : "none";
      else {
        if (box.checked) next.add(value);
        else next.delete(value);
        filters[key] = !next.size ? "none" : next.size === keys.length ? [] : [...next];
      }
      update();
      redraw();
    });
    panel.append(el("label", {}, box, filterDot(dot),
      name + (count === undefined ? "" : " " + count)));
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
  return el("div", {class:"project-filter"}, toggle, panel);
}
