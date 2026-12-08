"use strict";

function groupedList(sections) {
  return el("div", {class: "ios-groups"}, sections.map(({title, count, controls, rows}) =>
    el("section", {class: "ios-group"},
      el("header", {class: "ios-group-head"}, el("h3", {}, title),
        el("span", {class: "ios-row-sub"}, count + " 条"), controls),
      el("div", {class: "ios-group-body"}, rows))));
}

function groupedRow({leading, title, sub, trail, actions, onExpand, details, className = ""}) {
  const target = onExpand ? button([trail, el("span", {"aria-hidden": "true"}, "›")], onExpand,
    "ios-row-trail", {"aria-expanded": "false"}) : el("div", {class: "ios-row-trail"}, trail);
  return el("article", {class: "ios-row " + className},
    el("div", {class: "ios-row-main"}, leading,
      el("div", {class: "ios-row-copy"}, title, sub ? el("small", {class: "ios-row-sub"}, sub) : null),
      el("div", {class: "ios-row-actions"}, actions), target), details);
}
