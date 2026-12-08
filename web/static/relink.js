"use strict";

// Projects whose folder was renamed, moved or deleted outside the workbench (「目录不存在」), and
// source folders that moved: find the new folder, relink, locate by hand, or forget the record.
const MISSING_STATE = "missing";
const MISSING_LABEL = "目录不存在";

function projectStateKey(project) {
  return project.missing ? MISSING_STATE : project.status;
}

async function reloadAfterRelink() {
  wb.board = wb.active = null;
  await loadWorkbench();
}

// Status cell of a missing project: the red state, the saved one in grey, and the fix button.
function missingStatus(project, {fix = true} = {}) {
  return el("span", {class: "missing-status", title: project.path},
    el("span", {class: "missing-state"}, el("i", {class: "dot state-missing", "aria-hidden": "true"}), MISSING_LABEL),
    el("small", {class: "missing-was"}, "原：" + (projectStates[project.status] || project.status)),
    fix ? button("修复…", event => {
      event.stopPropagation();
      openRelink(project);
    }, "bar-btn plain missing-fix", {title: "重新关联到改名或移走后的目录，或移除登记"}) : null);
}

function relinkMenuItems(project) {
  return [
    {label: "重新关联…", run: () => openRelink(project)},
    {label: "定位…", run: () => openRelink(project, {locate: true})},
    {label: "移除登记…", run: () => openUnregister(project)},
  ];
}

function relinkDone(result, message) {
  const undo = result.undo ? button("撤销", event => action(event.currentTarget, async () => {
    await api("/project-relink/undo", "POST", {token: result.undo});
    toast("已撤销重新关联", "success", null, 3000);
    await reloadAfterRelink();
  }), "bar-btn plain") : null;
  toast(message, "success", undo, 8000);
}

async function openRelink(project, {locate = false} = {}) {
  await action(null, async () => {
    const {candidates} = await api("/projects/" + encodeURIComponent(project.id) + "/relink-candidates");
    const choice = {path: candidates[0]?.path || ""};
    const path = input("text", "", {placeholder: "粘贴新目录的完整路径，如 D:\\Projects\\260618_新名",
      "aria-label": "新目录路径", class: "relink-path"});
    const pick = value => {
      choice.path = value;
      for (const radio of list.querySelectorAll("input[type=radio]")) radio.checked = radio.value === value;
    };
    path.addEventListener("input", () => {
      if (path.value.trim()) pick("");
      choice.path = path.value.trim();
    });
    const list = el("div", {class: "relink-candidates", role: "radiogroup", "aria-label": "可能的新目录"},
      candidates.length ? candidates.map((candidate, index) => el("label", {class: "relink-candidate"},
        el("input", {type: "radio", name: "relink", value: candidate.path, checked: index === 0 && !locate,
          onchange: () => {
            path.value = "";
            pick(candidate.path);
          }}),
        el("span", {class: "relink-main"},
          el("span", {}, el("strong", {}, candidate.name), " ",
            candidate.is_new ? el("small", {class: "project-new"}, "新") : null),
          el("small", {class: "mac-muted"}, candidate.source + " · 得分 " + candidate.score),
          el("code", {class: "relink-where"}, candidate.path),
          el("ul", {class: "relink-reasons"}, candidate.reasons.map(reason => el("li", {}, reason))))))
        : el("p", {class: "todo-empty"}, "来源目录和单独登记的路径里没有找到像它的目录，可以在下面直接填写新路径。"));
    if (locate) choice.path = "";
    const run = button("重新关联", event => action(event.currentTarget, async () => {
      const target = path.value.trim() || choice.path;
      if (!target) throw new Error("请选择候选目录，或填写新目录的路径");
      const result = await api("/projects/" + encodeURIComponent(project.id) + "/relink", "POST", {path: target});
      $("dialog").close();
      relinkDone(result, "已把「" + project.name + "」关联到 " + result.projects[0].name + "，状态、备注、待办都已迁过去");
      await reloadAfterRelink();
    }, dialogError), "primary");
    dialog(project.name + " · 重新关联",
      el("p", {}, "原目录 ", el("code", {}, project.path), " 已不存在。选择它改名或移走后的目录，状态、备注、待办和 Agent 范围会迁过去；不会移动任何文件。"),
      list,
      el("label", {class: "relink-locate"}, el("span", {}, "定位："), path),
      el("p", {class: "todo-meta"}, "新目录要在某个来源目录下（一级文件夹），或已单独登记。若它已被当成新项目登记，会合并成一个。"),
      el("div", {class: "form-actions"},
        button("移除登记…", () => openUnregister(project), "outline danger"),
        el("span", {class: "spacer"}),
        button("取消", () => $("dialog").close(), "outline"), run));
    if (locate || !candidates.length) path.focus();
  });
}

async function openUnregister(project) {
  await action(null, async () => {
    const {todos} = await api("/project-todos?status=open");
    const open = todos.filter(todo => todo.project_id === project.id);
    const exportLink = el("a", {href: "/api/projects/" + encodeURIComponent(project.id) + "/todos.md",
      download: project.name + "-待办.md", class: "bar-btn"}, "导出到 .md");
    const run = button("移除登记", event => action(event.currentTarget, async () => {
      await api("/projects/" + encodeURIComponent(project.id) + "/unregister", "POST");
      $("dialog").close();
      wb.chosen.delete(project.id);
      toast("已移除「" + project.name + "」的登记，磁盘上的文件没有改动", "success");
      await reloadAfterRelink();
    }, dialogError), "primary danger");
    dialog(project.name + " · 移除登记",
      el("p", {}, "从工作台删除这个项目的记录（状态、数据库里的备注和待办）。不会删除或改动磁盘上的任何文件。"),
      open.length ? [el("h4", {class: "cleanup-heading"}, "还有 " + open.length + " 条未完成待办，移除后不再显示"),
        el("ul", {class: "folder-summary cleanup-list"}, open.map(todo => el("li", {}, todo.title))),
        el("p", {}, exportLink)] : el("p", {class: "todo-meta"}, "没有未完成的待办。"),
      el("div", {class: "form-actions"}, button("取消", () => $("dialog").close(), "outline"), run));
  });
}

async function openAutoRelink(ids, control) {
  await action(control, async () => {
    const plan = await api("/project-relink/plan", "POST", {ids});
    const chosen = new Set(plan.pairs.map(pair => pair.id));
    const rows = plan.pairs.map(pair => el("tr", {},
      el("td", {}, el("input", {type: "checkbox", checked: true, "aria-label": "关联 " + pair.name,
        onchange: event => event.target.checked ? chosen.add(pair.id) : chosen.delete(pair.id)})),
      el("td", {}, el("strong", {}, pair.name), el("br"), el("small", {class: "mac-muted"}, pair.old_path)),
      el("td", {}, "→ ", el("strong", {}, pair.target.name), el("br"), el("small", {class: "mac-muted"}, pair.target.path)),
      el("td", {}, el("small", {}, pair.target.reasons.join("；")))));
    const manual = plan.manual.map(entry => el("li", {}, el("strong", {}, entry.name), " · ", entry.reason, " ",
      button("逐个处理…", () => openRelink(entry), "bar-btn plain")));
    const run = button(plan.pairs.length ? "关联选中的项目" : "没有可自动关联的项目", event => action(event.currentTarget, async () => {
      const pairs = plan.pairs.filter(pair => chosen.has(pair.id)).map(pair => ({id: pair.id, path: pair.target.path}));
      if (!pairs.length) throw new Error("没有勾选任何项目");
      const result = await api("/project-relink/apply", "POST", {pairs});
      $("dialog").close();
      relinkDone(result, "已重新关联 " + pairs.length + " 个项目" + (plan.manual.length ? "，还有 " + plan.manual.length + " 个需要逐个处理" : ""));
      await reloadAfterRelink();
    }, dialogError), "primary", {disabled: !plan.pairs.length});
    dialog("自动重新关联",
      el("p", {}, "只自动配对得分最高且明显领先的候选（例如唯一的同编号目录）。确认前可以取消勾选。"),
      plan.pairs.length ? el("table", {class: "relink-table"},
        el("thead", {}, el("tr", {}, el("th", {}), el("th", {}, "项目"), el("th", {}, "新目录"), el("th", {}, "依据"))),
        el("tbody", {}, rows)) : null,
      manual.length ? [el("h4", {class: "cleanup-heading"}, "需要手动处理（" + manual.length + "）"),
        el("ul", {class: "folder-summary cleanup-list"}, manual)] : null,
      el("div", {class: "form-actions"}, button("取消", () => $("dialog").close(), "outline"), run));
  });
}

function missingBanner(projects) {
  const missing = projects.filter(project => project.missing);
  if (!missing.length) return null;
  return el("div", {class: "missing-banner", role: "status"},
    el("span", {}, "有 " + missing.length + " 个项目的目录不存在，可能在工作台之外被改名、移走或删除。"),
    button("自动重新关联…", event => openAutoRelink(missing.map(project => project.id), event.currentTarget), "bar-btn"),
    button("只看这些", () => {
      wb.statusFilter = [MISSING_STATE];
      renderProjects();
    }, "bar-btn plain"));
}

// A source folder that was renamed or moved: point it at the new place; projects there are relinked.
async function relocateSource(source, control) {
  await action(control, async () => {
    const {candidates} = await api("/project-sources/candidates?path=" + encodeURIComponent(source.path));
    const path = input("text", candidates[0]?.path || "", {placeholder: "来源目录的新位置（完整路径）",
      "aria-label": "来源目录新位置", class: "relink-path"});
    const list = candidates.length ? el("ul", {class: "folder-summary cleanup-list"}, candidates.map(candidate =>
      el("li", {}, button(candidate.path, () => { path.value = candidate.path; }, "bar-btn plain"),
        el("small", {class: "mac-muted"}, " · 含 " + candidate.matches + "/" + candidate.total + " 个同名项目文件夹"))))
      : el("p", {class: "todo-meta"}, "在原来的上级目录里没有找到像它的文件夹，请直接填写新位置。");
    const run = button("改到新位置", event => action(event.currentTarget, async () => {
      const result = await api("/project-sources/relocate", "POST", {path: source.path, new_path: path.value.trim()});
      $("dialog").close();
      wb.sources = result.sources;
      toast("来源「" + source.label + "」已改到新位置，重新关联 " + result.relinked + " 个项目" +
        (result.unmatched.length ? "\n新位置里没有找到：" + result.unmatched.join("、") : ""),
        result.unmatched.length ? "warning" : "success");
      await reloadAfterRelink();
    }, dialogError), "primary");
    dialog(source.label + " · 重新定位来源目录",
      el("p", {}, "原位置 ", el("code", {}, source.path), " 已不存在。改到新位置后别名不变，里面同名的项目会自动重新关联，保留状态、备注和待办。"),
      list, el("label", {class: "relink-locate"}, el("span", {}, "新位置："), path),
      el("div", {class: "form-actions"}, button("取消", () => $("dialog").close(), "outline"), run));
    path.focus();
  });
}
