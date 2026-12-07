"""Agent tasks handed over through Markdown files in each project's ``.workbench/tasks`` folder.

The planner (A) writes drafts, the person approves them in the workbench, the executor (B)
picks approved ones, works under the global agent rules and sets them to review.
"""

import os
import re
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
from pathlib import Path

from core.models import CHINA
from workbench.progress import progress_untracked
from workbench.review import (MergeConflict, accept_directly, after_review_switch, finish_review, review_repository,
                              start_review)

TASK_DIR = Path(".workbench") / "tasks"
TASK_ID = re.compile(r"^T\d{6}-\d{2,3}$")
STATUSES = {
    "todo": "待规划", "planning": "规划中", "draft": "待确认", "approved": "待执行", "queued": "已派发", "in-progress": "执行中",
    "blocked": "阻塞", "review": "待审核", "reviewing": "正审核", "done": "已完成", "closed": "已放弃",
}
# Status changes the person may make from the workbench; agents edit the files themselves.
TRANSITIONS = {
    "approve": ({"todo", "draft", "blocked"}, "approved"),
    "withdraw": ({"approved"}, "draft"),
    "plan": ({"todo"}, "planning"),
    "unplan": ({"planning"}, "todo"),
    "dispatch": ({"approved"}, "queued"),
    "redispatch": ({"in-progress"}, "queued"),
    "halt": ({"in-progress"}, "approved"),
    "undispatch": ({"queued"}, "approved"),
    "start_review": ({"review"}, "reviewing"),
    "stop_review": ({"reviewing"}, "review"),
    "accept": ({"review", "reviewing"}, "done"),
    "reject": ({"review", "reviewing", "blocked", "draft"}, "todo"),
    "unreject": ({"todo"}, None),
    "close": ({"todo", "planning", "draft", "approved", "queued", "in-progress", "blocked"}, "closed"),
    "reopen": ({"done", "closed"}, "draft"),
}
EDITABLE = {"todo", "draft", "blocked"}
FEEDBACK_EDITABLE = EDITABLE | {"planning"}
EDIT_SECTIONS = {"goal": "目标", "criteria": "完成标准", "notes": "说明"}
FIELDS = ("id", "title", "status", "author", "executor", "depends", "created", "updated", "archived", "dispatched", "completed", "returned_from", "review_base", "review_conflict", "review_group")
FINISHED = {"done", "closed"}
DEPENDENCY_SATISFIED = FINISHED | {"review", "reviewing"}
DEPENDENCY_EDITABLE = {"todo", "draft", "approved", "queued", "blocked"}
SECTIONS = ("目标", "完成标准", "说明", "执行总结", "阻塞", "执行记录", "审核意见")
TEMPLATE = """---
id: {id}
title: {title}
status: {status}
author: {author}
executor:
depends: {depends}
created: {created}
updated: {created}
---

## 目标

{goal}

## 完成标准

{criteria}

## 说明

{notes}

## 执行总结

## 执行记录

## 审核意见
"""


def stamp():
    return datetime.now(CHINA).isoformat(timespec="minutes")


def one_line(text):
    return " ".join(str(text or "").split())


def task_dir(project_path):
    return Path(project_path) / TASK_DIR


def parse(text):
    meta, body = {}, text
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            for line in text[3:end].splitlines():
                key, sep, value = line.partition(":")
                if sep and key.strip() in FIELDS:
                    meta[key.strip()] = value.strip()
            body = text[end + 4:].lstrip("\n")
    sections, current = {}, None
    for line in body.splitlines():
        if line.startswith("## "):
            current = line[3:].strip()
            sections[current] = []
        elif current is not None:
            sections[current].append(line)
    return meta, {key: "\n".join(lines).strip() for key, lines in sections.items()}


def parse_review_checkout(record):
    pattern = r"验收：分支 (\S+)，提交 ([0-9a-fA-F]{7,40})，目录 (.+)，原分支 (\S+)"
    for line in reversed(record.splitlines()):
        match = re.fullmatch(pattern, line.strip().removeprefix("- "))
        if match:
            branch, commit, directory, original_branch = match.groups()
            if Path(directory).is_absolute():
                return {"branch": branch, "commit": commit, "directory": directory,
                        "original_branch": original_branch}
    return None


def parse_review_conflict(value):
    """``review_conflict: <branch>: <file>, <file>`` written when accepting hit a real conflict."""
    branch, sep, files = value.partition(": ")
    if not sep:
        return {"review_conflict_branch": "", "review_conflict_files": []}
    return {"review_conflict_branch": branch.strip(),
            "review_conflict_files": [name.strip() for name in files.split(", ") if name.strip()]}


def merge_target(project):
    """The project's 「审核通过后合并到」 branch, or "" to use the delivery's base branch."""
    from workbench.review_launch import read_settings  # review_launch imports projects, which imports us
    try:
        return read_settings(project).merge_branch
    except (ValueError, OSError):
        return ""


def delivery_lines(record):
    return [line.strip().removeprefix("- ") for line in record.splitlines()
            if line.strip().removeprefix("- ").startswith("交付：")]


def parse_review_delivery(record):
    lines = delivery_lines(record)
    if not lines:
        return None
    match = re.fullmatch(
        r"交付：仓库 (.+)，分支 (\S+)，提交 ([0-9a-fA-F]{7,40})，基于 (\S+?)@([0-9a-fA-F]{7,40})",
        # The executor prompt's template ends the sentence with 。
        lines[-1].rstrip("。. "),
    )
    if not match:
        return None
    path, branch, commit, base_branch, base_commit = match.groups()
    repository = Path(path)
    if not repository.is_absolute() or ".." in repository.parts:
        return None
    if any(ref.startswith("-") for ref in (branch, base_branch)):
        return None
    return dict(repository=path, branch=branch, commit=commit,
                base_branch=base_branch, base_commit=base_commit)


def _inside(root, path):
    root, path = os.path.normcase(str(root)), os.path.normcase(str(path))
    return path == root or path.startswith(root.rstrip("\\/") + os.sep)


def _windows_absolute(value):
    return bool(re.match(r"^[A-Za-z]:[\\/]", value))


def resolve_task_path(project, task, value, base=""):
    """Resolve a path written in a task's text to an existing file or folder inside the project.

    Absolute paths are used as written. Relative ones are tried under ``base`` (an absolute folder
    written earlier on the same line), the task's review worktree or delivered repository, then the
    project root. A path under ``.worktrees/<id>/`` whose worktree is gone falls back to the same
    relative path under the project root (the task was merged)."""
    value = (value or "").strip().strip("`\"'")
    if not value:
        raise ValueError("路径为空")
    root = Path(project["path"]).resolve()
    candidates = []
    if Path(value).is_absolute() or _windows_absolute(value):
        candidates.append(Path(value))
    else:
        relative = Path(value.replace("\\", "/"))
        if ".." in relative.parts:
            raise ValueError("只能打开项目目录内的文件")
        folders = []
        if base and (Path(base).is_absolute() or _windows_absolute(base)):
            folders.append(Path(base))
        if task:
            if task.get("review_checkout"):
                folders.append(Path(task["review_checkout"]["directory"]))
            if task.get("review_delivery"):
                folders.append(Path(task["review_delivery"]["repository"]))
            folders.append(root / ".worktrees" / task["id"])
        folders.append(root)
        candidates += [folder / relative for folder in folders]
    outside = False
    for candidate in candidates:
        path = candidate.resolve()
        if not _inside(root, path):
            outside = True
            continue
        if not path.exists():
            parts = Path(os.path.relpath(path, root)).parts
            if len(parts) > 2 and parts[0] == ".worktrees" and not (root / parts[0] / parts[1]).exists():
                path = root.joinpath(*parts[2:])
        if path.exists():
            return path
    if outside and len(candidates) == 1:
        raise ValueError("只能打开项目目录内的文件")
    raise ValueError(f"找不到 {value}")


FEEDBACK_SECTION = re.compile(r"(?m)^## 审核意见[ \t]*(?:\r?\n|$)(?P<body>[\s\S]*?)(?=^## |\Z)")
FEEDBACK_ENTRY = re.compile(
    r"(?m)^(?P<prefix>- \d{4}-\d{2}-\d{2}T\S+?（(?:补充|[^）\r\n]+ → [^）\r\n]+)）：)"
    r"(?P<body>[^\r\n]*(?:\r?\n  [^\r\n]*)*)"
)


def feedback_entries(body):
    for index, match in enumerate(FEEDBACK_ENTRY.finditer(body)):
        raw = match[0].replace("\r\n", "\n")
        identifier = f"{index}-{sha256(raw.encode()).hexdigest()}"
        yield identifier, match


def feedback_body(text, newline="\n"):
    return (newline + "  ").join(text.strip().splitlines())


def read_task(path):
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return None
    meta, sections = parse(text)
    identifier = meta.get("id") or path.stem
    if not TASK_ID.match(identifier) or identifier != path.stem:
        return None
    status = meta.get("status", "draft")
    feedback = FEEDBACK_SECTION.search(text)
    return {
        **{key: meta.get(key, "") for key in FIELDS}, "id": identifier,
        "status": status if status in STATUSES else "draft",
        "archived": meta.get("archived", "").lower() in ("yes", "true", "1"),
        "editable": (status if status in STATUSES else "draft") in EDITABLE,
        "feedback_editable": status in FEEDBACK_EDITABLE and meta.get("archived", "").lower() not in ("yes", "true", "1"),
        "feedback_unparsed": FEEDBACK_ENTRY.sub("", feedback["body"]).strip() if feedback else "",
        "feedback_entries": [
            {"id": key, "prefix": match["prefix"][2:], "text": re.sub(r"\n  ", "\n", match["body"])}
            for key, match in feedback_entries(feedback["body"] if feedback else "")
        ],
        "review_delivery": parse_review_delivery(sections.get("执行记录", "")),
        "review_checkout": parse_review_checkout(sections.get("执行记录", "")),
        **parse_review_conflict(meta.get("review_conflict", "")),
        "raw_status": status, "file": str(path), "sections": {**{key: value for key, value in sections.items() if key in SECTIONS},
                     **dict.fromkeys((key for key in SECTIONS if key not in sections), "")},
        "modified": datetime.fromtimestamp(path.stat().st_mtime, CHINA).isoformat(timespec="seconds"),
    }


def list_tasks(project):
    folder = task_dir(project["path"])
    if not folder.is_dir():
        return []
    tasks = []
    for path in sorted(folder.glob("T*.md")):
        task = read_task(path)
        if task:
            tasks.append({**task, "project_id": project["id"], "project_name": project["name"],
                          "project_path": project["path"]})
    by_id = {task["id"]: task for task in tasks}
    return [with_dependencies(task, by_id) for task in tasks]


def dependency_ids(text):
    return list(dict.fromkeys(token for token in re.split(r"[,，、\s]+", text) if token))


def with_dependencies(task, by_id):
    dependencies = []
    for identifier in dependency_ids(task["depends"]):
        target = by_id.get(identifier)
        status = target["status"] if target else None
        satisfied = status in DEPENDENCY_SATISFIED
        returned = bool(target and not satisfied and "（待审核 → 待规划）" in target["sections"]["审核意见"])
        dependencies.append({
            "id": identifier, "title": target["title"] if target else None, "status": status,
            "label": STATUSES[status] if target else "依赖不存在", "satisfied": satisfied, "returned": returned,
        })
    return {**task, "dependencies": dependencies, "waiting_on": [dep["id"] for dep in dependencies if not dep["satisfied"]]}


def next_id(project_path):
    day = datetime.now(CHINA).strftime("%y%m%d")
    folder = task_dir(project_path)
    used = [int(path.stem.split("-")[1]) for location in (folder, folder / ".trash")
            for path in location.glob(f"T{day}-*.md") if TASK_ID.fullmatch(path.stem)]
    return f"T{day}-{max(used, default=0) + 1:02d}"


def write_atomic(path, text):
    temporary = path.with_suffix(".md.tmp")
    temporary.write_text(text, encoding="utf-8", newline="\n")
    os.replace(temporary, path)


def create_task(project, title, *, goal="", criteria="", notes="", author="我", depends="", status="draft",
                transform_fields=None):
    if status not in ("todo", "draft"):
        raise ValueError("新任务只能是待规划或待确认")
    title = one_line(title)
    if not title:
        raise ValueError("请填写任务标题")
    path_root = Path(project["path"])
    if not path_root.is_dir():
        raise ValueError("项目目录不存在或无法访问")
    folder = task_dir(path_root)
    folder.mkdir(parents=True, exist_ok=True)
    identifier = next_id(path_root)
    fields = {"goal": goal.strip(), "criteria": criteria.strip(), "notes": notes.strip()}
    if transform_fields is not None:
        fields = transform_fields(identifier, fields)
    text = TEMPLATE.format(id=identifier, title=title, status=status, author=one_line(author), depends=one_line(depends),
                           created=stamp(), **fields)
    path = folder / f"{identifier}.md"
    with open(path, "x", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    return read_task(path)


def task_path(project, identifier):
    if not TASK_ID.match(identifier or ""):
        raise ValueError("任务编号无效")
    path = task_dir(project["path"]) / f"{identifier}.md"
    if not path.is_file():
        raise KeyError("找不到任务文件")
    return path


@contextmanager
def move_task_to_todo(project, identifier):
    """Move a convertible task out of the task list and restore it if creating its todo fails."""
    path = task_path(project, identifier)
    task = read_task(path)
    if not task or task["status"] != "todo" or task["archived"]:
        raise ValueError("只有未存档的待规划任务可以转回待办")
    if any(task["sections"][section] for section in ("执行总结", "执行记录", "审核意见")):
        raise ValueError("已有执行总结、执行记录或审核意见的任务不能转回待办")
    if not task["title"].strip():
        raise ValueError("任务缺少标题，无法转回待办")

    notes = "\n\n".join(f"## {section}\n\n{task['sections'][section]}"
                       for section in EDIT_SECTIONS.values() if task["sections"][section])
    trash = path.parent / ".trash"
    target = trash / path.name
    try:
        trash.mkdir(exist_ok=True)
        if target.exists():
            raise ValueError("已存在同编号的回收任务，请先检查 .trash")
        path.rename(target)
    except OSError as error:
        raise ValueError(f"移动任务文件失败：{error.strerror or error}") from error
    try:
        yield task["title"], notes
    except Exception:
        if not path.exists():
            target.rename(path)
        raise


def task_fields_from_todo(notes, *, restore_sections):
    """Recover sections written by move_task_to_todo; keep ordinary Markdown under 说明."""
    notes = notes.strip()
    sections = list(re.finditer(r"(?m)^## (目标|完成标准|说明)\n\n", notes))
    keys = list(EDIT_SECTIONS)
    order = list(EDIT_SECTIONS.values())
    indexes = [order.index(match[1]) for match in sections]
    if restore_sections and sections and sections[0].start() == 0 and indexes == sorted(set(indexes)):
        boundaries = [match.start() for match in sections[1:]] + [len(notes)]
        fields = {key: notes[match.end():end].strip()
                  for match, end, key in zip(sections, boundaries, (keys[index] for index in indexes))}
    else:
        fields = {"notes": notes}
    return {key: re.sub(r"(?m)^##(?=\s+\S)", "###", value) for key, value in fields.items()}


def set_archived(project, identifier, archived):
    path = task_path(project, identifier)
    task = read_task(path)
    if archived and task["status"] not in FINISHED:
        raise ValueError("只有已完成或已放弃的任务可以存档")
    text = path.read_text(encoding="utf-8-sig")
    text = set_field(text, "archived", "yes" if archived else "")
    write_atomic(path, text)
    return read_task(path)


def change_status(project, identifier, action, feedback="", *, schedule_review=None):
    if action in ("archive", "unarchive"):
        return set_archived(project, identifier, action == "archive")
    if action not in TRANSITIONS:
        raise ValueError("未知的任务操作")
    allowed, target = TRANSITIONS[action]
    path = task_path(project, identifier)
    task = read_task(path)
    if task["status"] not in allowed:
        raise ValueError(f"任务当前为「{STATUSES[task['status']]}」，不能执行这个操作")
    if action == "unreject":
        target = task["returned_from"]
        if task["archived"] or target not in {"draft", "review"}:
            raise ValueError("此任务没有可撤销的退回记录")
        feedback = "撤销退回"
    if task["review_group"] and task["status"] == "reviewing" and action in {"accept", "stop_review", "reject"}:
        from workbench.review_group import finish_group  # review_group imports this module
        return finish_group(project, task, action, feedback, schedule_review)
    text = path.read_text(encoding="utf-8-sig")
    event, warning, message = None, "", ""
    started = {"conflict": None}
    if action == "accept" and task["status"] == "review" and not task["review_delivery"]             and delivery_lines(task["sections"]["执行记录"]):
        raise ValueError("交付记录格式无效，无法直接审核通过，请先开始审核或修正交付记录")
    if action == "start_review" and not task["review_delivery"]:
        # Tasks without a delivery (older or non-code tasks) are reviewed in place:
        # no checkout, but the project's review settings still restart and open.
        if delivery_lines(task["sections"]["执行记录"]):
            warning = "交付记录格式无效，未切换代码"
        event = "start"
    elif action == "start_review":
        repo = review_repository(project, task["review_delivery"])
        for other in list_tasks(project):
            delivery = other["review_delivery"]
            if (other["status"] == "reviewing" and delivery and other["review_base"]
                    and Path(delivery["repository"]).resolve() == repo):
                if other["review_group"]:
                    raise ValueError(f"{other['review_group']} 正在组合审核（含 {other['id']}），请先结束当前审核")
                raise ValueError(f"{other['id']} 正在审核，先结束或完成它")
        started = start_review(repo, task["review_delivery"], merge_target(project))
        text = set_field(text, "review_base", started["original"])
        for record in started["records"]:
            text = append_section(text, "执行记录", "- " + record)
        if started["records"]:
            message = started["records"][0]
        if started["conflict"]:
            conflict = started["conflict"]
            warning = f"{conflict}；先按原交付审核，审核通过前需要退回解决冲突"
        event = "start"
    elif action == "accept" and task["status"] == "review" and task["review_delivery"]:
        # 直接审核通过: merge without checking the delivery out first.
        repo = review_repository(project, task["review_delivery"])
        for other in list_tasks(project):
            delivery = other["review_delivery"]
            if (other["status"] == "reviewing" and delivery and other["review_base"]
                    and Path(delivery["repository"]).resolve() == repo):
                raise ValueError(f"{other['id']} 正在审核，主目录在它的审核提交上，先结束或完成它")
        try:
            records, warning, merged = accept_directly(project, repo, task, merge_target(project))
        except MergeConflict as conflict:
            text = set_field(text, "review_conflict", f"{conflict.branch}: " + ", ".join(conflict.files))
            text = set_field(text, "updated", stamp())
            write_atomic(path, text)
            saved = read_task(path)
            saved["review_warning"] = str(conflict)
            return saved
        for record in records:
            text = append_section(text, "执行记录", "- " + record)
        message = f"已直接合并到 {merged['branch']}，提交 {merged['commit']}"
        event = action
    elif task["status"] == "reviewing" and not (task["review_delivery"] and task["review_base"]):
        event = "stop" if action == "stop_review" else action
    elif task["status"] == "reviewing":
        repo = review_repository(project, task["review_delivery"])
        try:
            records, warning, merged = finish_review(project, repo, task, action, merge_target(project))
        except MergeConflict as conflict:
            # Stay in review; the card offers 「退回解决冲突」 with the file list.
            text = set_field(text, "review_conflict", f"{conflict.branch}: " + ", ".join(conflict.files))
            text = set_field(text, "updated", stamp())
            write_atomic(path, text)
            saved = read_task(path)
            saved["review_warning"] = str(conflict)
            return saved
        for record in records:
            text = append_section(text, "执行记录", "- " + record)
        if merged:
            by_id = {other["id"]: other for other in list_tasks(project)}
            pending = [identifier for identifier in dependency_ids(task["depends"])
                       if by_id.get(identifier, {}).get("status") not in FINISHED]
            message = f"已合并到 {merged['branch']}，提交 {merged['commit']}"
            if pending:
                message += "，已一并带入 " + "、".join(pending) + " 的改动"
        text = set_field(text, "review_base", "")
        event = "stop" if action == "stop_review" else action
    text = set_field(text, "status", target)
    start_conflict = action == "start_review" and task["review_delivery"] and started["conflict"]
    if start_conflict:
        text = set_field(text, "review_conflict", f"{start_conflict.branch}: " + ", ".join(start_conflict.files))
    elif task["review_conflict"]:
        text = set_field(text, "review_conflict", "")
    returned_from = ""
    if action == "reject" and task["status"] in {"draft", "review", "reviewing"}:
        returned_from = "draft" if task["status"] == "draft" else "review"
    if returned_from or task["returned_from"]:
        text = set_field(text, "returned_from", returned_from)
    now = stamp()
    text = set_field(text, "updated", now)
    if target == "done" or task["status"] == "done":
        text = set_field(text, "completed", now if target == "done" else "")
    if action in {"plan", "unplan", "dispatch", "undispatch", "redispatch"}:
        text = set_field(text, "dispatched", now if action in {"plan", "dispatch", "redispatch"} else "")
    if task["status"] == "in-progress":
        outcome = {"redispatch": "已重新派发", "halt": "已退回待执行", "close": "已放弃"}[action]
        executor = task["executor"] or "未填写"
        text = append_section(text, "执行记录", f"- {now} 用户中止执行（原执行者：{executor}），{outcome}")
    if target not in FINISHED:
        text = set_field(text, "archived", "")
    if task["status"] == "blocked" and target != "blocked":
        text, removed = re.subn(r"(?m)^## 阻塞[ \t]*\n(?:(?!^## ).*\n?)*", "", text, count=1)
        if removed and (block := task["sections"]["阻塞"]):
            operation = {"approve": "重新批准", "reject": "退回", "close": "放弃"}[action]
            original = "\n".join(f"  {line}" if line else "" for line in block.splitlines())
            text = append_section(text, "执行记录", f"- {now} 已解除阻塞（{operation}），原阻塞说明：\n{original}")
    feedback = feedback.strip()
    if action == "reject" and task["status"] in {"review", "reviewing"} and not feedback:
        feedback = "退回重新规划"
    if feedback:
        entry = f"- {stamp()}（{STATUSES[task['status']]} → {STATUSES[target]}）：{feedback_body(feedback)}"
        text = append_section(text, "审核意见", entry)
    write_atomic(path, text)
    saved = read_task(path)
    if event:
        if schedule_review is None:
            after_review_switch(project, saved, event)
        else:
            after_review_switch(project, saved, event, schedule_review)
    if warning:
        saved["review_warning"] = warning
    if message:
        saved["review_message"] = message
    return saved


def require_feedback_editable(task):
    if not task or not task["feedback_editable"]:
        raise ValueError("只有未归档且处于待规划、规划中、待确认或阻塞的任务可以编辑审核意见")


def edit_feedback(project, identifier, entry_id, body):
    path = task_path(project, identifier)
    require_feedback_editable(read_task(path))
    # Keep the original BOM and line endings outside the edited entry and metadata field.
    raw = path.read_bytes().decode("utf-8")
    newline = "\r\n" if "\r\n" in raw else "\n"
    section = FEEDBACK_SECTION.search(raw)
    content = section["body"] if section else ""
    replacement = feedback_body(body, newline)
    if entry_id is None:
        if not replacement:
            raise ValueError("请填写补充审核意见")
        entry = f"- {stamp()}（补充）：{replacement}{newline}"
        if section:
            offset = len(content.rstrip("\r\n"))
            if offset:
                content = content[:offset] + newline + entry + content[offset + len(newline):]
            else:
                content = newline + entry + content[len(newline):]
        else:
            raw += ("" if raw.endswith(newline) else newline) + newline + "## 审核意见" + newline * 2 + entry
    else:
        match = dict(feedback_entries(content)).get(entry_id)
        if match is None:
            raise ValueError("审核意见已变更，请刷新后重试")
        start, end = match.span()
        if replacement:
            content = content[:start] + match["prefix"] + replacement + content[end:]
        else:
            if content.startswith(newline, end):
                end += len(newline)
            content = content[:start] + content[end:]
    if section:
        start, end = section.span("body")
        raw = raw[:start] + content + raw[end:]
    head, marker, tail = raw.partition(newline + "---")
    # The first delimiter starts at offset zero; partition finds the closing delimiter.
    head, updated = re.subn(r"(?m)^updated:[^\r\n]*", lambda _: f"updated: {stamp()}", head, count=1)
    if not updated:
        head += newline + f"updated: {stamp()}"
    write_atomic(path, head + marker + tail)
    return read_task(path)


def editable_task_path(project, identifier):
    path = task_path(project, identifier)
    task = read_task(path)
    if task["status"] not in EDITABLE:
        raise ValueError(f"任务当前为「{STATUSES[task['status']]}」，只有待规划、待确认或阻塞的任务可以编辑")
    return path


def edit_task(project, identifier, *, title, goal="", criteria="", notes="", depends=""):
    path = editable_task_path(project, identifier)
    title = one_line(title)
    if not title:
        raise ValueError("请填写任务标题")
    text = path.read_text(encoding="utf-8-sig")
    for key, value in (("title", title), ("depends", one_line(depends)), ("updated", stamp())):
        text = set_field(text, key, value)
    for key, value in (("goal", goal), ("criteria", criteria), ("notes", notes)):
        text = replace_section(text, EDIT_SECTIONS[key], value.strip())
    write_atomic(path, text)
    return read_task(path)


def remove_task_dependencies(project, identifier, identifiers):
    path = task_path(project, identifier)
    text = path.read_bytes().decode("utf-8")
    meta, _ = parse(text.lstrip("\ufeff"))
    status = meta.get("status", "draft")
    if status not in DEPENDENCY_EDITABLE:
        raise ValueError(f"任务当前为「{STATUSES.get(status, status)}」，不能解除依赖")
    current = dependency_ids(meta.get("depends", ""))
    selected = set(identifiers)
    if not selected or not selected.issubset(current):
        raise ValueError("请选择仍存在的依赖")
    remaining = ", ".join(dep for dep in current if dep not in selected)
    head_end = text.index("\n---", 3)
    head, tail = text[:head_end], text[head_end:]
    for field, value in (("depends", remaining), ("updated", stamp())):
        head, count = re.subn(rf"^{field}:[^\r\n]*", lambda _: f"{field}: {value}", head, count=1, flags=re.MULTILINE)
        if not count:
            newline = "\r\n" if "\r\n" in text else "\n"
            insert_at = len(head.rstrip("\r"))
            head = head[:insert_at] + f"{newline}{field}: {value}" + head[insert_at:]
    write_atomic(path, head + tail)
    by_id = {task["id"]: task for task in list_tasks(project)}
    return by_id[identifier]


def replace_section(text, name, content):
    marker = f"## {name}"
    lines = text.rstrip("\n").split("\n")
    body = [""] + content.split("\n") if content else []
    if marker not in lines:
        return "\n".join(lines + ["", marker, *body]) + "\n"
    start = lines.index(marker)
    end = next((index for index in range(start + 1, len(lines)) if lines[index].startswith("## ")), len(lines))
    merged = lines[:start + 1] + body + ([""] if end < len(lines) else []) + lines[end:]
    return "\n".join(merged) + "\n"


def set_field(text, key, value):
    pattern = re.compile(rf"^{re.escape(key)}:.*$", re.MULTILINE)
    end = text.find("\n---", 3)
    head, tail = text[:end], text[end:]
    if pattern.search(head):
        head = pattern.sub(lambda _: f"{key}: {value}", head, count=1)
    else:
        head += f"\n{key}: {value}"
    return head + tail


def append_section(text, name, entry):
    marker = f"## {name}"
    lines = text.rstrip("\n").split("\n")
    if marker not in lines:
        return "\n".join(lines) + f"\n\n{marker}\n\n{entry}\n"
    start = lines.index(marker)
    end = next((index for index in range(start + 1, len(lines)) if lines[index].startswith("## ")), len(lines))
    block = lines[start + 1:end]
    while block and not block[-1].strip():
        block.pop()
    block = block or [""]
    merged = lines[:start + 1] + block + [entry] + ([""] if end < len(lines) else []) + lines[end:]
    return "\n".join(merged) + "\n"

RULES = """工作规则：
- 遵守 ~/.codex/AGENTS.md 中的全局 Agent 规则：一个任务一个 agent/<task-name> 分支，维护 PROGRESS.md，按规范提交 commit（footer 写 Agent 标识），不批量删除文件。
- 只在列出的项目目录内工作。
- 尽量把任务拆成可以相互独立执行的任务。depends 只填写缺了它就无法开始的任务（需要它产出的接口、数据或文件，或必然修改同一段代码而冲突）；只是相关、或先做更好的，不写 depends，在说明里写一句即可。
- 任务文件位于项目的 .workbench/tasks/ 目录，由 AI Agent 工作台管理。执行者只改 status、executor、updated 字段和「执行总结」「执行记录」「阻塞」段落，不改「审核意见」。不要把 .workbench/ 目录提交到 git。"""

UNATTENDED_RULES = """无人值守执行：
- 执行时默认用户不在旁边。不要中途提问或等待确认，按顺序尽量完成本轮列出的所有任务。
- 遇到不明确的实现细节，按任务目标、项目现有做法和全局规则选择最合理的方案继续，在「执行记录」中用一行「假设：…」写明选择和理由，留待审核。
- 一种方法失败时，先尝试其他可行方法，例如换命令、换工具、查文档或缩小排查范围。
- 先完成可独立完成的部分，在「执行记录」中说明仍未完成的内容。只有核心目标无法完成且符合阻塞条件时，才标为阻塞。"""

FORMAT = """任务文件格式（文件名为 <编号>.md，编号形如 T{day}-01，同一天依次递增，先查看目录中已有编号）：
---
id: T{day}-01
title: 一句话标题
status: draft
author: {author}
executor:
depends: 依赖的任务编号，没有则留空
created: {now}
updated: {now}
---

## 目标

## 完成标准

## 说明

## 执行总结

## 执行记录

## 审核意见
"""


def task_lines(tasks, *, show_dependencies=False):
    """Group tasks by project folder for a prompt."""
    groups = []  # consecutive runs keep the order the person chose
    for task in tasks:
        key = (task["project_name"], task["project_path"])
        if not groups or groups[-1][0] != key:
            groups.append((key, []))
        groups[-1][1].append(task)
    blocks = []
    for (name, path), items in groups:
        lines = [f"- {name}：{path}\\.workbench\\tasks"]
        for task in items:
            lines.append(f"  - {task['id']} {task['title']}")
            if show_dependencies and task.get("dependencies"):
                labels = [f"{dep['id']} {dep['label']}" + (f"（{dep['status']}）" if dep["status"] else "")
                          for dep in task["dependencies"]]
                lines.append("    - 依赖当前状态：" + "、".join(labels))
        blocks.append("\n".join(lines))
    return "\n".join(blocks)


def untracked_progress_projects(tasks, projects=()):
    """(name, path) of listed projects whose PROGRESS.md lives only on the main folder's disk."""
    seen, found = set(), []
    pairs = [(task.get("project_name", ""), task.get("project_path", "")) for task in tasks]
    pairs += [(project.get("name", ""), project.get("path", "")) for project in projects]
    for name, path in pairs:
        if not path or path in seen:
            continue
        seen.add(path)
        if progress_untracked(path):
            found.append((name, path))
    return found


def progress_paths(path):
    root = Path(path)
    return str(root / "PROGRESS.md"), str(root / "progress")


def executor_progress_rules(tasks):
    """Extra rule for projects whose progress files are not in Git; empty when there are none."""
    found = untracked_progress_projects(tasks)
    if not found:
        return ""
    lines = ["- 以下项目的进度文件不纳入 Git，只在项目主目录的磁盘上：在任务工作树里不要新建或提交 PROGRESS.md 和 progress/，"
             "读写一律用主目录的绝对路径；只改自己任务的 progress/<任务编号>.md 和索引中自己的那一行。"]
    for name, path in found:
        index, folder = progress_paths(path)
        lines.append(f"  - {name}：索引 {index}，任务进度 {folder}\\<任务编号>.md")
    return "\n" + "\n".join(lines)


def planner_progress_note(projects, tasks):
    """Point planners at the main folder's progress files for projects that keep them out of Git."""
    found = untracked_progress_projects(tasks, projects)
    if not found:
        return ""
    return "\n" + "\n".join(f"   {name} 的 PROGRESS.md 不纳入 Git，读主目录的 {progress_paths(path)[0]}。"
                            for name, path in found)


def planner_prompt(projects, tasks):
    day = datetime.now(CHINA).strftime("%y%m%d")
    pending = [task for task in tasks if task["status"] in {"todo", "planning"}]
    review = [task for task in tasks if task["status"] in {"draft", "blocked"}]
    listed = task_lines(tasks) if tasks else "（目前没有待规划的任务）"
    if review:
        listed = ("待规划（todo）或规划中（planning）：补全并改为 draft\n" + task_lines(pending) + "\n\n" if pending else "") + (
            "待确认（draft/blocked）：请复核并完善。可改写目标、完成标准、说明和 depends；"
            "有审核意见时按意见改写；阻塞任务请先读「阻塞」段落和执行记录。完成后将状态设为 draft。\n"
            + task_lines(review))
    extra = "\n".join(f"- {project['name']}：{project['path']}" for project in projects
                      if project["path"] not in {task["project_path"] for task in tasks})
    directions = "只处理下面明确列出的、status 为 todo（待规划）或 planning（规划中）的任务文件。"
    if review:
        directions += " 另按复核组说明处理下方明确列出的待确认或阻塞任务。"
    return f"""请帮我在 AI Agent 工作台中规划任务（你在这一轮扮演规划者）。

{directions}
{listed}
{("其他可以新建任务的项目：" + chr(10) + extra + chr(10)) if extra else ""}
{("对每个列出的任务：" if review else "对每个待规划任务：")}
1. 阅读对应项目的代码、README 和 PROGRESS.md，理解现状。不清楚的地方先问我。{planner_progress_note(projects, tasks)}
2. 在同一个任务文件里补全「目标」「完成标准」「说明」，必要时改写 title、填写 depends（依赖的任务编号）。按无人值守执行来写，完成标准须能由执行者自行验证。需要用户事先决定的问题，在规划时问清楚。一件事太大时，可以拆成多个任务文件。
3. 写完把 status 改为 draft（待确认），author 写你自己的名称（例如 Claude、Codex、ChatGPT），更新 updated。
status 为 todo 或 planning 且「审核意见」里有我的退回意见的任务，是被退回重新规划的：先读执行记录和退回意见，按意见改写，写完同样改为 draft。
退回重规划时保留现有「执行总结」；新任务将该段留空。
我也可能直接告诉你新的想法：和我确认后，在对应项目的 .workbench/tasks/ 新建任务文件，status 写 draft。
你只写任务文件，不修改项目中的其他文件，也不执行任务。我会在工作台中确认后交给执行者。
处理完后给我一份简短汇总：每个任务的编号、标题和需要我注意的地方。

{UNATTENDED_RULES}

{RULES}
- 任务文件中的 ![](assets/…) 图片位于同目录的 assets/ 下，需要时可打开查看；规划者也可用同样格式引用图片。

{FORMAT.format(day=day, author='你的名称', now=stamp())}"""


EXECUTOR_WORKTREE_RULES = """- 在项目目录的 .worktrees/<任务编号> 下，从集成分支创建 agent/<任务编号> 分支并完成工作。
- 依赖尚未合并时，基于所依赖的任务分支开发，并在交付记录中填写该分支和基线提交。
- 交付前先把任务分支 rebase 到最新的集成分支（不要 merge，不产生合并提交），解决冲突并重新验证；交付记录里「基于」写 rebase 后的集成分支提交。任务分支上可以有多个提交，审核通过时工作台会压缩成一个提交放到集成分支。
- 交付时保留任务分支和工作树，不合并到集成分支，不切换项目主目录。
- 在执行记录写：交付：仓库 <git 仓库绝对路径>，分支 <任务分支>，提交 <短 hash>，基于 <集成分支>@<短 hash>。"""


def executor_worktree_rules(tasks):
    """EXECUTOR_WORKTREE_RULES with the integration branch named when every listed project has
    the same 「审核通过后合并到」; projects that differ get one line each."""
    targets = {}
    for task in tasks:
        key = task.get("project_name", ""), task.get("project_path", "")
        if key not in targets:
            targets[key] = merge_target({"path": key[1]}) if key[1] else ""
    names = set(targets.values())
    if len(names) == 1 and "" not in names:
        branch = names.pop()
        return (EXECUTOR_WORKTREE_RULES
                .replace("从集成分支创建", f"从 {branch} 创建")
                .replace("最新的集成分支", f"最新的 {branch}")
                .replace("rebase 后的集成分支提交", f"rebase 后的 {branch} 提交")
                .replace("放到集成分支", f"放到 {branch}")
                .replace("不合并到集成分支", f"不合并到 {branch}")
                .replace("基于 <集成分支>@", f"基于 {branch}@"))
    named = [f"{name} 为 {branch}" if branch else f"{name} 未设置，用主目录当前检出的分支"
             for (name, _), branch in targets.items()]
    if not any(targets.values()):
        return EXECUTOR_WORKTREE_RULES
    return EXECUTOR_WORKTREE_RULES + "\n- 各项目的集成分支：" + "；".join(named) + "。"


def executor_prompt(tasks):
    return f"""请帮我执行 AI Agent 工作台中已派发的任务（你在这一轮扮演执行者）。

{UNATTENDED_RULES}

请到下面每个目录查找 status 为 queued（已派发）的任务文件，按列出的顺序逐个执行：
{task_lines(tasks, show_dependencies=True)}

对每个任务：
1. 读取任务文件。只有 status 为 queued 且编号与项目均在本提示词列表中的任务才执行。状态为 approved（待执行）的任务尚未派发给你，请跳过。depends 中的任务状态为 review、reviewing、done 或 closed 时可以开始；否则跳过并在执行记录中写明在等哪个任务。
2. 开始前把 status 改为 in-progress，executor 写你自己的名称（例如 Claude、Codex），更新 updated，保留 dispatched。
3. 进入该项目目录，按目标和完成标准完成工作并验证。
4. 每轮完成后先按以下格式重写整个「执行总结」，只保留本轮结果，再在「执行记录」追加本轮条目。旧任务缺少「执行总结」时，在「说明」后、「阻塞」或「执行记录」前添加这一段。

   ## 执行总结

   - 做了什么：<一到三句，说明改了什么、新增了什么>
   - 效果：<可观察的结果，例如前后对比、数字、截图 ![](assets/<编号>/xxx.png)>
   - 验证：<命令 → 结果，基于提交 <hash>>
   - 未完成 / 风险：<没有就写「无」>
   - 如何验收：<用户在工作台点开始审核后，打开哪里、点什么、应该看到什么>
     需要工作台额外打开网页、目录或常用文档时，在「如何验收」下另起一行「打开：<HTTP/HTTPS 网址或项目内相对路径>」；每行一项。
     验收要看的文件或文件夹写绝对路径，或写相对项目根目录的路径，并用反引号包起来（例如 `docs/说明.md`），工作台会把它显示成可点击打开的链接。

   界面类改动的「效果」至少附一张截图，存放在 .workbench/tasks/assets/<编号>/。
   在「执行记录」写明分支、commit、验证命令和结果、产出位置，按下方规则写入交付记录，再把 status 改为 review。
5. 核心目标无法完成时，只在以下情况把 status 改为 blocked：
   - 需要用户本人操作，例如登录、授权、输入密码或验证码、插拔设备、现场查看实物或点击确认窗口。
   - 缺少本机没有且需要用户提供的账号、密钥、文件或外部信息。
   - 需要执行不可撤销或越权的操作，例如批量删除、修改生产环境、对外发送消息、修改用户全局配置，或遇到全局规则要求先问用户的情况。
   - 存在至少两种合理选择，且选择会改变任务目标本身，而非实现细节。
   除以上情况外不要标为 blocked。需要阻塞时，先按第 4 步格式重写「执行总结」至当前进度，在「未完成 / 风险」中指向阻塞段落。然后在「执行总结」后、「执行记录」前填写：

   ## 阻塞

   - 时间：<当前时间>（执行者：<姓名>）
   - 原因：<一两句话说明阻塞原因>
   - 需要你做：
     1. <具体步骤，写明按钮、文件路径或命令>
   - 完成后：<说明执行者如何继续，例如在工作台点「重新批准」>

   「执行记录」只追加一行「阻塞，见阻塞段落」，然后继续下一个。
6. 会话结束前任务没有完成时，提交已完成的部分，把 status 改为 blocked，在「阻塞」中写「会话额度不足，需要重新批准并派发」，不要停在 in-progress。
全部处理完后，给我一份简短汇总。

{RULES}
- 任务文件中的 ![](assets/…) 图片位于同目录的 assets/ 下，需要时可打开查看；规划者也可用同样格式引用图片。
{executor_worktree_rules(tasks)}{executor_progress_rules(tasks)}"""