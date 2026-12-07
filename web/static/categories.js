"use strict";

const outlookColors = [
  ["none", "无颜色", "#e7ebf1"],
  ["preset0", "红色", "#e74856"], ["preset1", "橙色", "#ff8c00"],
  ["preset2", "棕色", "#a16b45"], ["preset3", "黄色", "#ffca28"],
  ["preset4", "绿色", "#65a30d"], ["preset5", "青绿色", "#14a89c"],
  ["preset6", "橄榄绿", "#8b973b"], ["preset7", "蓝色", "#3580df"],
  ["preset8", "紫色", "#8561c5"], ["preset9", "莓红色", "#ce527e"],
  ["preset10", "钢蓝色", "#798ca7"], ["preset11", "深钢蓝色", "#485b72"],
  ["preset12", "灰色", "#9ca3af"], ["preset13", "深灰色", "#626873"],
  ["preset14", "黑色", "#25252b"], ["preset15", "深红色", "#a4152c"],
  ["preset16", "深橙色", "#bb4d00"], ["preset17", "深棕色", "#78462f"],
  ["preset18", "深黄色", "#a56800"], ["preset19", "深绿色", "#377121"],
  ["preset20", "深青绿色", "#067267"], ["preset21", "深橄榄绿", "#58631b"],
  ["preset22", "深蓝色", "#174ca4"], ["preset23", "深紫色", "#54318e"],
  ["preset24", "深莓红色", "#9b285f"],
];

const categoryColorLabels = Object.fromEntries(outlookColors.map(([id, label]) => [id, label]));
const categorySwatches = Object.fromEntries(outlookColors.map(([id, , hex]) => [id, hex]));
const categoryActions = {create: "新建", rename: "改名并迁移", color: "改色", delete: "删除"};

function categoryColor(value) {
  const color = (value || "none").toLowerCase();
  return categoryColorLabels[color] ? color : "none";
}

function chooseCategoryColor(value, label) {
  return select(outlookColors.map(([id, name]) => [id, name]), value, {"aria-label": label});
}

function openCategories() {
  const body = el("tbody");
  const batchColor = chooseCategoryColor("preset0", "批量颜色");
  const colorSelected = button("给所选改色", () => {
    for (const row of entries) if (row.checked.checked && !row.deleted) row.setColor(batchColor.value);
  });
  const deleteSelected = button("删除所选", () => {
    for (const row of [...entries]) if (row.checked.checked) toggleDelete(row, true);
  });
  const submit = el("button", {type: "submit", class: "primary"}, "预览分类改动");
  const entries = [];
  const form = el("form", {class: "stack"}, notice("主分类适用于整个 Outlook 账户。改名会创建新分类，并将可写的日程和待办加入迁移队列。旧分类可单独删除。"),
    el("div", {class: "category-toolbar"}, button("新增分类", () => addRow().name.focus()),
      batchColor, colorSelected, deleteSelected),
    el("div", {class: "preview-scroll"}, el("table", {class: "compact category-table"},
      el("thead", {}, el("tr", {}, ["选择", "名称", "颜色", "操作"].map(title => el("th", {scope: "col"}, title)))),
      body)),
    el("div", {class: "form-actions"}, submit));

  function updateSelection() {
    const picked = entries.filter(row => row.checked.checked && !row.deleted);
    colorSelected.disabled = deleteSelected.disabled = !picked.length;
  }

  function toggleDelete(row, deleted) {
    if (!row.before) {
      entries.splice(entries.indexOf(row), 1);
      row.element.remove();
    } else {
      row.deleted = deleted;
      row.element.classList.toggle("category-deleted", deleted);
      row.name.disabled = row.color.disabled = deleted;
      row.checked.checked = false;
      row.toggle.textContent = deleted ? "撤销删除" : "删除";
    }
    updateSelection();
  }

  function addRow(before) {
    const name = input("text", before?.name, {required: true, "aria-label": "分类名称"});
    const color = chooseCategoryColor(before ? categoryColor(before.color) : "preset0", "分类颜色");
    const checked = input("checkbox", "", {"aria-label": "选择分类"});
    checked.addEventListener("change", updateSelection);
    const swatch = el("span", {class: "category-swatch", "aria-hidden": "true"});
    const row = {before, name, color, checked, deleted: false,
      setColor(value) {
        color.value = value;
        swatch.style.backgroundColor = categorySwatches[value];
      },
    };
    const toggle = button(before ? "删除" : "移除", () => toggleDelete(row, !row.deleted));
    row.toggle = toggle;
    row.element = el("tr", {}, el("td", {}, checked), el("td", {}, name),
      el("td", {}, el("div", {class: "category-color"}, swatch, color)), el("td", {}, toggle));
    color.addEventListener("change", () => row.setColor(color.value));
    row.setColor(color.value);
    entries.push(row);
    body.append(row.element);
    return row;
  }

  function changes() {
    return entries.flatMap(row => {
      const id = row.before?.id;
      const name = row.name.value.trim();
      const color = row.color.value;
      if (!id) return [{operation: "create", name, color}];
      if (row.deleted) return [{operation: "delete", id}];
      if (name !== row.before.name) return [{operation: "rename", id, name, color}];
      if (color !== categoryColor(row.before.color)) return [{operation: "color", id, color}];
      return [];
    });
  }

  function showEditor() {
    submit.disabled = false;
    dialog("分类管理", form);
    dialogChanges.set($("dialog"), () => changes().length > 0);
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    action(submit, async () => {
      const preview = await api("/outlook/categories/preview", "POST", {changes: changes()});
      previewCategories(preview, showEditor);
    }, dialogError);
  });
  state.catalog.categories.filter(entry => entry.id).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
    .forEach(addRow);
  updateSelection();
  showEditor();
}

function categoryDescription(row) {
  const color = value => categoryColorLabels[categoryColor(value)];
  switch (row.operation) {
    case "create": return row.after.name + " · " + color(row.after.color);
    case "rename": return row.before.name + " → " + row.after.name + " · " + color(row.after.color);
    case "color": return row.before.name + " · " + color(row.before.color) + " → " + color(row.after.color);
    default: return row.before.name;
  }
}

function categoryImpact(row) {
  if (row.operation === "delete") return "本机有 " + row.references + " 条关联记录";
  if (row.operation !== "rename") return "—";
  const note = row.items.length + " 条可迁移，共 " + row.references + " 条本机关联记录";
  if (!row.items.length) return note;
  return el("details", {}, el("summary", {}, note),
    el("ul", {}, row.items.map(item => el("li", {}, tags[item.kind], " · ", item.title))));
}

function previewCategories(preview, back) {
  const deleting = preview.rows.some(row => row.operation === "delete");
  const confirmation = confirmDelete("删除");
  confirmation.required = deleting;
  const submit = el("button", {type: "submit", class: "primary"}, "推送主分类");
  const form = el("form", {class: "stack"},
    deleting ? notice("删除的是账户的主分类。若要先移除日程或待办上的分类，请返回编辑表格处理。", "alert") : null,
    deleting ? field("请输入「删除」确认", confirmation) : null,
    el("div", {class: "form-actions"}, button("返回编辑", () => { if (!busy) back(); }), submit));
  form.addEventListener("submit", event => {
    event.preventDefault();
    action(submit, async () => {
      const result = await api("/outlook/categories/push", "POST",
        {token: preview.token, confirmation: confirmation.value});
      await reload();
      categoryResults(result.rows);
    }, dialogError);
  });
  dialog("主分类推送预览", el("div", {class: "preview-scroll"},
    compact(["操作", "分类改动", "本机条目"], preview.rows.map(row =>
      [categoryActions[row.operation], categoryDescription(row), categoryImpact(row)]))), form);
  trackDialogChanges($("dialog"), $("dialog-content"), true);
}

function categoryResults(rows) {
  const queued = rows.reduce((sum, row) => sum + row.queued, 0);
  dialog("主分类推送结果", el("div", {class: "preview-scroll"},
    compact(["操作", "分类改动", "结果"], rows.map(row =>
      [categoryActions[row.operation], categoryDescription(row),
        row.error ? notice(row.error, "alert") : row.queued ? "已排队迁移 " + row.queued + " 条" : "已同步"]))),
  queued ? notice("迁移已在本地保存。请在同步面板预览并确认推送日程和待办。") : null,
  el("div", {class: "form-actions"}, button("返回分类管理", openCategories),
    queued ? button("查看待推送条目", openSync, "primary") : null));
}
