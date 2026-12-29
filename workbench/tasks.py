"""Agent tasks handed over through Markdown files in each project's ``.workbench/tasks`` folder.

The planner (A) writes drafts, the person approves them in the workbench, the executor (B)
picks approved ones, works under the global agent rules and sets them to review.
"""

import json
import os
import re
import subprocess
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path

from core.models import CHINA
from workbench.progress import progress_untracked
from workbench.review import after_review_switch
from workbench.task_history import (
    HISTORY_SECTION, LEADING_STAMP, ROUND_SECTION, TRANSITION, date_order, note_parts, attach_feedback_to_rounds, operation_line, round_history,
    round_snapshot, sync_round_snapshot_feedback, timeline,
)

TASK_DIR = Path(".workbench") / "tasks"
TASK_ID = re.compile(r"^T\d{6}-\d{2,3}$")
STATUSES = {
    "todo": "待规划", "planning": "规划中", "draft": "待确认", "approved": "待执行", "queued": "已派发", "in-progress": "执行中",
    "blocked": "阻塞", "review": "待审核", "done": "已完成", "closed": "已放弃",
}
# Status changes the person may make from the workbench; agents edit the files themselves.
TRANSITIONS = {
    "approve": ({"todo", "draft", "blocked"}, "approved"),
    "withdraw": ({"approved"}, "draft"),
    "plan": ({"todo"}, "planning"),
    "unplan": ({"planning"}, "todo"),
    "dispatch": ({"approved", "blocked"}, "queued"),
    "redispatch": ({"in-progress"}, "queued"),
    "halt": ({"in-progress"}, "approved"),
    "undispatch": ({"queued"}, "approved"),
    "accept": ({"review"}, "done"),
    "mark_review": ({"blocked"}, "review"),
    "mark_done": ({"blocked"}, "done"),
    "reject": ({"review", "blocked", "draft"}, "todo"),
    "unreject": ({"todo"}, None),
    "close": ({"todo", "planning", "draft", "approved", "queued", "in-progress", "blocked"}, "closed"),
    "reopen": ({"done", "closed"}, "draft"),
}
EDITABLE = {"todo", "draft", "blocked"}
FEEDBACK_EDITABLE = EDITABLE | {"planning"}
EDIT_SECTIONS = {"goal": "目标", "criteria": "完成标准", "notes": "说明"}
FIELDS = ("id", "title", "status", "planner", "author", "executor", "depends", "created", "updated", "archived", "dispatched", "completed", "returned_from", "source_todo", "review_base", "review_conflict", "review_group", "dispatch_identity_at", "dispatch_identity_stage", "dispatch_agent", "dispatch_model", "dispatch_effort")
FINISHED = {"done", "closed"}
DEPENDENCY_SATISFIED = FINISHED | {"review"}
DEPENDENCY_EDITABLE = {"todo", "draft", "approved", "queued", "blocked"}
SECTIONS = ("目标", "完成标准", "说明", "执行总结", "阻塞", "执行记录", "审核意见")
TEMPLATE = """---
id: {id}
title: {title}
status: {status}
planner: {planner}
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
    return datetime.now(CHINA).isoformat(timespec="microseconds")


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
    # `planner` is the canonical field; older cards stored the same value as `author`.
    if not meta.get("planner") and meta.get("author"):
        meta["planner"] = meta["author"]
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
    from workbench.review_flow import default_settings  # Delayed because project loading imports tasks.
    try:
        return default_settings(project).merge_branch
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
        # Executors sometimes end the sentence with 。 or add a note after it (「。完整提交 …」).
        r"交付：仓库 (.+?)，分支 (\S+)，提交 ([0-9a-fA-F]{7,40})，基于 (\S+?)@([0-9a-fA-F]{7,40})(?:[。.，,；;\s].*)?",
        lines[-1].strip(),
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
    bare = not re.search(r"[\\/]", value) and "." in value
    if Path(value).is_absolute() or _windows_absolute(value):
        candidates.append(Path(value))
    else:
        relative = Path(value.replace("\\", "/"))
        if ".." in relative.parts:
            raise ValueError("只能打开项目目录内的文件")
        folders = []
        if base and (Path(base).is_absolute() or _windows_absolute(base)):
            folder = Path(base)
            folders.append(folder.parent if folder.is_file() else folder)
        if task:
            if task.get("review_checkout"):
                folders.append(Path(task["review_checkout"]["directory"]))
            if task.get("review_delivery"):
                folders.append(Path(task["review_delivery"]["repository"]))
            folders.append(root / ".worktrees" / task["id"])
        folders.append(root)
        if bare:
            # A preceding explicit directory is authoritative when the file exists there.
            contexts = [Path(base)] if base and (Path(base).is_absolute() or _windows_absolute(base)) else [
                folder / base.replace("\\", "/") for folder in folders if base
            ]
            for context in contexts:
                context = context.resolve()
                if context.is_file():
                    context = context.parent
                match = (context / relative).resolve()
                if _inside(root, match) and match.is_file():
                    return match
            # Search each delivery scope independently. Never silently pick among duplicates.
            for folder in dict.fromkeys(folders):
                folder = folder.resolve()
                if not _inside(root, folder) or not folder.is_dir():
                    continue
                matches = set()
                for directory, dirs, files in os.walk(folder):
                    dirs[:] = [name for name in dirs if not name.startswith(".") and name != "node_modules"]
                    for name in files:
                        if os.path.normcase(name) == os.path.normcase(value):
                            match = (Path(directory) / name).resolve()
                            if _inside(root, match) and match.is_file():
                                matches.add(match)
                    if len(matches) > 1:
                        raise ValueError("文件名有歧义，请使用明确路径：" + "；".join(map(str, sorted(matches))))
                if matches:
                    return next(iter(matches))
            raise ValueError(f"找不到 {value}")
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


_TASK_CACHE = {}
_TASK_CACHE_LOCK = threading.Lock()
_TASK_CACHE_LIMIT = 4096


def _copy_task(task):
    return {
        **task,
        "sections": dict(task["sections"]),
        "feedback_entries": [dict(entry) for entry in task["feedback_entries"]],
        "rounds": [
            {
                **item,
                "request_entry": dict(item["request_entry"]) if item.get("request_entry") else None,
                "feedback_entries": [dict(entry) for entry in item.get("feedback_entries", ())],
            }
            for item in task["rounds"]
        ],
        "timeline": {group: [dict(entry) for entry in entries] for group, entries in task["timeline"].items()},
    }


def user_content_permissions(meta, sections, rounds, feedback):
    archived = meta.get("archived", "").lower() in ("yes", "true", "1")
    status = meta.get("status", "draft")
    enabled = not archived and status not in FINISHED
    transitions = [match for line in sections.get(HISTORY_SECTION, "").splitlines()
                   if (match := TRANSITION.fullmatch(line))]
    registered = {date_order(match[1]) for match in transitions if match[2] == "register"}
    confirmed = {date_order(match[1]) for match in transitions if match[2] == "deliver"}
    deliveries = [at for at in confirmed if at is not None]
    uncertain = []
    for match in transitions:
        at = date_order(match[1])
        if at is None or match[2] not in {"plan", "dispatch", "redispatch"}:
            continue
        if at in registered and at not in confirmed:
            continue
        if at in confirmed:
            deliveries.append(at)
        else:
            uncertain.append(at)
    dispatched = date_order(meta.get("dispatched", ""))
    if dispatched is not None and dispatched not in registered and dispatched not in confirmed:
        uncertain.append(dispatched)
    # External agents can claim or complete a registered dispatch by editing the card.
    # Once there is evidence of that work, the registration is no longer reversible.
    for at in registered:
        if at is None:
            continue
        later = [match for match in transitions if date_order(match[1]) is not None
                 and date_order(match[1]) > at]
        if later and later[0][3] in {"draft", "in-progress", "review", "blocked", "done"}:
            deliveries.append(at)
        elif not later and status in {"draft", "in-progress", "review", "blocked", "done"}:
            deliveries.append(at)
    last_delivery = max(deliveries, default=None)
    last_uncertain = max(uncertain, default=None)
    cutoff = max(deliveries + uncertain, default=None)
    created = date_order(meta.get("created", ""))
    notes = note_parts(sections.get("说明", ""))
    # A user-created card can be approved, scheduled, registered or closed before
    # any handoff. Planning output and external-agent claims remain evidence.
    pristine = (len(rounds) == 1 and not meta.get("returned_from")
        and not sections.get("执行记录") and not sections.get("执行总结")
        and not notes.get("规划回应") and not meta.get("executor")
        and (status in {"todo", "approved", "closed"}
             or (status == "draft" and meta.get("planner", "") == "我")
             or (status in {"queued", "planning"} and bool(registered))))
    legacy_unknown = cutoff is None and not registered and not pristine

    def readonly_reason(at):
        if at is not None and last_delivery is not None and at <= last_delivery:
            return "该版本已有 AI 交付记录"
        if at is None or (last_uncertain is not None and at <= last_uncertain) or legacy_unknown:
            return "历史交付情况无法确认"
        return "历史交付情况无法确认"

    latest_return = rounds[0].get("request_entry") if len(rounds) > 1 else None
    # A known return entry or newly recorded supplement supplies its own creation evidence.
    for entry in feedback:
        match = LEADING_STAMP.match(entry["prefix"])
        at = date_order(match[1]) if match else None
        entry["editable"] = bool(at is not None and
            (cutoff is None or at > cutoff) and
            (not legacy_unknown or entry is latest_return or bool(match and "." in match[1])))
        entry["readonly_reason"] = "" if entry["editable"] else readonly_reason(at)
    first = rounds[-1] if rounds else None
    if first is not None:
        first["request_editable"] = bool(pristine and cutoff is None and created is not None)
        first["request_readonly_reason"] = "" if first["request_editable"] else readonly_reason(created)
    return enabled


def read_task(path):
    key = str(path)
    try:
        st = path.stat()
    except OSError:
        with _TASK_CACHE_LOCK:
            _TASK_CACHE.pop(key, None)
        return None
    stamp_key = (st.st_mtime_ns, st.st_size, st.st_ino, st.st_ctime_ns)
    with _TASK_CACHE_LOCK:
        hit = _TASK_CACHE.get(key)
        if hit and hit[0] == stamp_key:
            return _copy_task(hit[1])
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return None
    meta, sections = parse(text)
    identifier = meta.get("id") or path.stem
    if not TASK_ID.match(identifier) or identifier != path.stem:
        return None
    status = meta.get("status", "draft")
    if status == "reviewing":
        status = "review"
    feedback = FEEDBACK_SECTION.search(text)
    fb_items = [
        {"id": entry_id, "prefix": match["prefix"][2:], "text": re.sub(r"\n  ", "\n", match["body"])}
        for entry_id, match in feedback_entries(feedback["body"] if feedback else "")
    ]
    parsed_rounds = attach_feedback_to_rounds(round_history(meta, sections), fb_items)
    feedback_allowed = user_content_permissions(meta, sections, parsed_rounds, fb_items)
    planner = meta.get("planner", "")
    parsed = {
        **{key: meta.get(key, "") for key in FIELDS}, "id": identifier,
        "planner": planner, "author": planner,
        "status": status if status in STATUSES else "draft",
        "archived": meta.get("archived", "").lower() in ("yes", "true", "1"),
        "editable": status in EDITABLE - {"todo"},
        "content_version": sha256(text.encode()).hexdigest(),
        "feedback_editable": feedback_allowed,
        "feedback_unparsed": FEEDBACK_ENTRY.sub("", feedback["body"]).strip() if feedback else "",
        "feedback_entries": fb_items,
        "timeline": timeline(meta, sections, STATUSES),
        "rounds": parsed_rounds,
        "review_delivery": parse_review_delivery(sections.get("执行记录", "")),
        "review_checkout": parse_review_checkout(sections.get("执行记录", "")),
        **parse_review_conflict(meta.get("review_conflict", "")),
        "raw_status": status, "file": key, "sections": {**{sec: value for sec, value in sections.items() if sec in SECTIONS},
                     **dict.fromkeys((sec for sec in SECTIONS if sec not in sections), "")},
        "modified": datetime.fromtimestamp(st.st_mtime, CHINA).isoformat(timespec="seconds"),
    }
    with _TASK_CACHE_LOCK:
        if len(_TASK_CACHE) >= _TASK_CACHE_LIMIT:
            _TASK_CACHE.clear()
        _TASK_CACHE[key] = (stamp_key, parsed)
    return _copy_task(parsed)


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
    # Atomic replacement can retain a same-size, same-timestamp cache key on Windows.
    with _TASK_CACHE_LOCK:
        _TASK_CACHE.pop(str(path), None)


def create_task(project, title, *, goal="", criteria="", notes="", planner="我", author=None, depends="", status="draft",
                transform_fields=None, source_todo=None):
    if status not in ("todo", "draft"):
        raise ValueError("新任务只能是待规划或待确认")
    title = one_line(title)
    if not title:
        raise ValueError("请填写任务标题")
    if author is not None and planner == "我":
        planner = author
    path_root = Path(project["path"])
    if not path_root.is_dir():
        raise ValueError("项目目录不存在或无法访问")
    folder = task_dir(path_root)
    folder.mkdir(parents=True, exist_ok=True)
    identifier = next_id(path_root)
    fields = {"goal": goal.strip(), "criteria": criteria.strip(), "notes": notes.strip()}
    if transform_fields is not None:
        fields = transform_fields(identifier, fields)
    text = TEMPLATE.format(id=identifier, title=title, status=status, planner=one_line(planner), depends=one_line(depends),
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


def merge_tasks(project, identifiers, title, *, close_sources=False):
    source_ids = set(identifiers)
    if len(source_ids) < 2 or len(source_ids) != len(identifiers):
        raise ValueError("请选择至少两条不同的任务")
    tasks = {task["id"]: task for task in list_tasks(project)}
    sources = [tasks.get(identifier) for identifier in identifiers]
    if any(not task or task["archived"] or task["status"] not in {"todo", "draft"} for task in sources):
        raise ValueError("只能合并同一项目中未归档的待规划或待确认任务")

    dependencies = dict.fromkeys(dep for task in sources for dep in dependency_ids(task["depends"])
                                 if dep not in source_ids)
    goal = "合并以下任务，重新梳理要求后规划：\n\n" + "\n".join(
        f"- {task['id']} · {task['title']}" for task in sources
    )
    notes = []
    for task in sources:
        fields = [f"### {task['id']} {task['title']}", f"来源：{task['id']}"]
        for section in EDIT_SECTIONS.values():
            content = task["sections"][section]
            if content:
                fields.append(f"#### {section}\n\n{content}")
        notes.append("\n\n".join(fields))

    originals = {Path(task["file"]): Path(task["file"]).read_bytes() for task in sources} if close_sources else {}
    merged = create_task(project, title, goal=goal, notes="\n\n".join(notes),
                         depends=", ".join(dependencies), status="todo")
    closed = []
    try:
        for identifier, path in zip(identifiers, originals):
            change_status(project, identifier, "close")
            closed.append(path)
    except Exception:
        for path in closed:
            path.write_bytes(originals[path])
        Path(merged["file"]).unlink()
        raise
    return {**merged, "project_id": project["id"], "project_name": project["name"], "project_path": project["path"]}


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
    if task["archived"] == archived:
        return task
    now = stamp()
    text = set_field(text, "archived", "yes" if archived else "")
    text = set_field(text, "updated", now)
    previous, status = (task["status"], "archived") if archived else ("archived", task["status"])
    text = append_section(text, HISTORY_SECTION, operation_line(now, "archive" if archived else "unarchive", previous, status))
    write_atomic(path, text)
    return read_task(path)


def project_agent_lock(project, tasks=None):
    root = Path(project["path"])
    if project.get("missing") or (root / ".git").exists() or not root.is_dir():
        return None
    if tasks is None:
        tasks = list_tasks({"id": "", "name": root.name, **project})
    active = next((task for task in tasks if task["status"] == "in-progress"), None)
    path = root / ".workbench" / "agent.lock"
    if path.exists() or path.is_symlink():
        try:
            if path.is_symlink():
                raise ValueError("锁文件不能是符号链接")
            data = json.loads(path.read_text(encoding="utf-8"))
            owner = data["task_id"]
            if not TASK_ID.fullmatch(owner):
                raise ValueError("任务编号格式错误")
            started = datetime.fromisoformat(data["started_at"])
            if started.tzinfo is None:
                started = started.replace(tzinfo=CHINA)
            stale = (datetime.now(CHINA) - started > timedelta(hours=12) and
                     not any(task["id"] == owner and task["status"] == "in-progress" for task in tasks))
            return {"task_id": owner, "executor": str(data["executor"]), "started_at": started.isoformat(),
                    "stale": stale, "active_task": active["id"] if active else "", "file": True}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return {"task_id": "", "executor": "", "started_at": "", "stale": False,
                    "active_task": active["id"] if active else "", "file": True, "error": "无法读取锁文件"}
    if active:
        return {"task_id": active["id"], "executor": active["executor"], "started_at": active["updated"],
                "stale": False, "active_task": active["id"], "file": False}
    return None


def clear_stale_agent_lock(project, task_id, started_at):
    lock = project_agent_lock(project)
    if not lock or not lock["stale"] or (lock["task_id"], lock["started_at"]) != (task_id, started_at):
        raise ValueError("锁仍有效或状态已变化，请重新查看项目")
    (Path(project["path"]) / ".workbench" / "agent.lock").unlink()


def change_status(project, identifier, action, feedback="", *, schedule_review=None, handoff=True):
    if action in ("archive", "unarchive"):
        return set_archived(project, identifier, action == "archive")
    if action not in TRANSITIONS:
        raise ValueError("未知的任务操作")
    allowed, target = TRANSITIONS[action]
    path = task_path(project, identifier)
    task = read_task(path)
    if task["status"] not in allowed:
        raise ValueError(f"任务当前为「{STATUSES[task['status']]}」，不能执行这个操作")
    if action in {"dispatch", "redispatch"}:
        lock = project_agent_lock(project)
        if lock and ((lock["file"] and not lock["stale"]) or
                     (lock["active_task"] and lock["active_task"] != identifier)):
            raise ValueError("该项目不是 git 仓库，同一时间只能执行一个任务")
    if action == "unreject":
        target = task["returned_from"]
        if task["archived"] or target not in {"draft", "review"}:
            raise ValueError("此任务没有可撤销的退回记录")
        feedback = "撤销退回"
    text = path.read_text(encoding="utf-8-sig")
    event = {"accept": "accept", "reject": "reject"}.get(action)
    if action == "reject" and task["status"] != "review":
        event = None
    # 审核 is only a status: it tells the person which deliveries they have not looked at yet.
    # The code is already on the integration branch, so no Git and no delivery-record check here.
    warning, message = "", ""
    if event:
        for field in ("review_base", "review_group", "review_conflict"):
            if task[field]:
                text = set_field(text, field, "")
    text = set_field(text, "status", target)
    returned_from = ""
    if action == "reject" and task["status"] in {"draft", "review"}:
        returned_from = "draft" if task["status"] == "draft" else "review"
    if returned_from or task["returned_from"]:
        text = set_field(text, "returned_from", returned_from)
    now = stamp()
    text = set_field(text, "updated", now)
    if target == "done" or task["status"] == "done":
        text = set_field(text, "completed", now if target == "done" else "")
    if action in {"plan", "unplan", "dispatch", "undispatch", "redispatch"}:
        text = set_field(text, "dispatched", now if action in {"plan", "dispatch", "redispatch"} else "")
        if task.get("dispatch_identity_at"):
            text = set_field(text, "dispatch_identity_at", "")
    if task["status"] == "in-progress":
        outcome = {"redispatch": "已重新派发", "halt": "已退回待执行", "close": "已放弃"}[action]
        executor = task["executor"] or "未填写"
        text = append_section(text, "执行记录", f"- {now} 用户中止执行（原执行者：{executor}），{outcome}")
    if target not in FINISHED:
        text = set_field(text, "archived", "")
    if task["status"] == "blocked" and target != "blocked":
        text, removed = re.subn(r"(?m)^## 阻塞[ \t]*\n(?:(?!^## ).*\n?)*", "", text, count=1)
        if removed and (block := task["sections"]["阻塞"]):
            operation = {"approve": "重新批准", "reject": "退回", "close": "放弃",
                         "dispatch": "标为已派发", "mark_review": "标为待审核",
                         "mark_done": "标为已完成"}[action]
            original = "\n".join(f"  {line}" if line else "" for line in block.splitlines())
            text = append_section(text, "执行记录", f"- {now} 已解除阻塞（{operation}），原阻塞说明：\n{original}")
    feedback = feedback.strip()
    if action == "reject" and task["status"] == "review" and not feedback:
        feedback = "退回重新规划"
    if feedback:
        entry = f"- {now}（{STATUSES[task['status']]} → {STATUSES[target]}）：{feedback_body(feedback)}"
        text = append_section(text, "审核意见", entry)
    if action == "reject":
        text = append_section(text, ROUND_SECTION, round_snapshot(now, feedback, task["sections"]))
    elif action == "unreject" and len(task["rounds"]) > 1:
        text = append_section(text, ROUND_SECTION, "- 撤销最近退回")
    text = append_section(text, HISTORY_SECTION, operation_line(now, action, task["status"], target))
    if action in {"plan", "dispatch", "redispatch"}:
        text = append_section(text, HISTORY_SECTION, operation_line(now, "deliver" if handoff else "register", target, target))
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


def record_task_delivery(path):
    """Record repeat handoffs without changing scheduling or the task status."""
    text = path.read_text(encoding="utf-8-sig")
    meta, _ = parse(text)
    now = stamp()
    text = append_section(text, HISTORY_SECTION, operation_line(now, "deliver", meta["status"], meta["status"]))
    if meta.get("dispatch_identity_at"):
        text = set_field(text, "dispatch_identity_at", "")
    write_atomic(path, set_field(text, "updated", now))
    return read_task(path)


def require_feedback_editable(task):
    if not task or not task["feedback_editable"]:
        raise ValueError("任务已结束或归档，不能编辑审核意见")


def edit_feedback(project, identifier, entry_id, body, version=None):
    path = task_path(project, identifier)
    task = read_task(path)
    if not task or entry_id is None:
        require_feedback_editable(task)
    if version is not None and version != task["content_version"]:
        raise ValueError("内容或派发状态已变化，请刷新后重试")
    if entry_id == "request":
        if re.search(r"(?m)^## |^### (?:用户原话|规划回应)[ \t]*$", body):
            raise ValueError("需求正文不能包含任务卡的章节标题，请使用三级或更低级标题")
        if version != task["content_version"] or not task["rounds"][-1].get("request_editable"):
            raise ValueError("内容或派发状态已变化，请刷新后重试")
        raw = path.read_text(encoding="utf-8-sig")
        notes = task["sections"]["说明"]
        if re.search(r"(?m)^### 用户原话[ \t]*$", notes):
            notes = re.sub(r"(?ms)(^### 用户原话[ \t]*\n).*?(?=^### 规划回应|\Z)",
                           lambda m: m[1] + "\n" + body.strip() + "\n\n", notes, count=1)
        else:
            notes = body.strip()
        write_atomic(path, set_field(replace_section(raw, "说明", notes), "updated", stamp()))
        return read_task(path)
    if entry_id is not None and not any(entry["id"] == entry_id and entry["editable"] for entry in task["feedback_entries"]):
        raise ValueError("审核意见已交付或发生变化，请刷新后重试")
    # Keep the original BOM and line endings outside the edited entry and metadata field.
    raw = path.read_bytes().decode("utf-8")
    newline = "\r\n" if "\r\n" in raw else "\n"
    raw = migrate_planner_field(raw)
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
        stamp_match = LEADING_STAMP.match(match["prefix"])
        entry_stamp = stamp_match[1] if stamp_match else ""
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
    if entry_id is not None and entry_stamp:
        request_round = next((round_ for round_ in task["rounds"]
                              if (round_.get("request_entry") or {}).get("id") == entry_id), None)
        raw = sync_round_snapshot_feedback(raw, request_round["time"] if request_round else entry_stamp,
                                           body.strip(), newline)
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
    if task["status"] not in EDITABLE - {"todo"}:
        raise ValueError(f"任务当前为「{STATUSES[task['status']]}」，只有待确认或阻塞的任务可以编辑")
    return path


def edit_task(project, identifier, *, title, goal="", criteria="", notes="", depends=""):
    path = editable_task_path(project, identifier)
    title = one_line(title)
    if not title:
        raise ValueError("请填写任务标题")
    text = path.read_text(encoding="utf-8-sig")
    _, sections = parse(text)
    if notes.strip() != sections.get("说明", ""):
        old = note_parts(sections.get("说明", ""))
        new = note_parts(notes)
        if any(old.get(key, "") != new.get(key, "") for key in ("用户原话", "说明")):
            raise ValueError("请在对应用户气泡内编辑需求说明")
    for key, value in (("title", title), ("depends", one_line(depends)), ("updated", stamp())):
        text = set_field(text, key, value)
    for key, value in (("goal", goal), ("criteria", criteria), ("notes", notes)):
        section = EDIT_SECTIONS[key]
        if value.strip() != sections.get(section, ""):
            text = replace_section(text, section, value.strip())
    write_atomic(path, text)
    return read_task(path)


def remove_task_dependencies(project, identifier, identifiers):
    path = task_path(project, identifier)
    text = path.read_bytes().decode("utf-8")
    meta, _ = parse(text.lstrip("\ufeff"))
    status = meta.get("status", "draft")
    if status == "reviewing":
        status = "review"
    if status not in DEPENDENCY_EDITABLE:
        raise ValueError(f"任务当前为「{STATUSES.get(status, status)}」，不能解除依赖")
    current = dependency_ids(meta.get("depends", ""))
    selected = set(identifiers)
    if not selected or not selected.issubset(current):
        raise ValueError("请选择仍存在的依赖")
    remaining = ", ".join(dep for dep in current if dep not in selected)
    text = migrate_planner_field(text)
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


def migrate_planner_field(text):
    """Rename a legacy frontmatter `author:` line to `planner:` without losing its value."""
    end = text.find("\n---", 3)
    if end == -1:
        return text
    head, tail = text[:end], text[end:]
    match = re.search(r"(?m)^author:[^\r\n]*(?:\r?\n)?", head)
    if not match:
        return text
    if re.search(r"(?m)^planner:", head):
        head = head[:match.start()] + head[match.end():]
    else:
        head = head[:match.start()] + match.group(0).replace("author:", "planner:", 1) + head[match.end():]
    return head + tail


def set_field(text, key, value):
    if key == "author":
        key = "planner"
    text = migrate_planner_field(text)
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

PROMPT_PRECEDENCE_RULE = (
    "本条提示词是工作台当前最新要求；本对话中先前粘贴的旧版工作台提示词仅供历史参考，"
    "如有冲突，以本条最新提示词为准。"
)

PLANNER_RULES = """仅在所列项目内读写 .workbench/tasks/ 任务卡（图片 ![](assets/…) 相对于任务目录），不修改项目代码、不维护进度、不提交 Git，不批量删除。"""

EXECUTOR_RULES = """仅在所列项目内工作，遵守全局 Agent 规则并维护进度，不批量删除；只改 status、executor、updated 和「执行总结」「执行记录」「阻塞」，保留「审核意见」。"""

REPORT_RULES = (
    "各项目新写或修订报告时（含退回重派），主标题应直接说明报告对象与主题或待解决的问题，"
    "标题后第一部分必须是独立的「结论」章节，逐问直接给出判断、依据与限制；目录、背景、方法及过程放在结论之后。"
    "正文每段及解释性列表每项以完整的主旨句开头，再展开证据与细节。保留项目专有的证据及格式要求。"
    "仅在任务要求生成或修订报告时适用，普通任务无需额外生成报告。"
)

GIT_COMMIT_RULE = "- 提交信息不得包含 Co-Authored-By、Claude-Session、Generated with 等 AI 署名行，footer 只写 Agent: 标识。"

FORMAT = """任务文件格式（文件名为 <编号>.md，编号形如 T{day}-01，同一天依次递增，先查看目录中已有编号）：
---
id: T{day}-01
title: 一句话标题
status: draft
planner: {planner}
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


def _has_feedback_or_return(tasks):
    return any(
        task.get("returned_from") or (task.get("sections") or {}).get("审核意见", "").strip()
        for task in tasks
    )


def task_lines(tasks, *, show_dependencies=False, show_feedback=False):
    """Group tasks by project folder for a prompt."""
    groups = []  # consecutive runs keep the order the person chose
    for task in tasks:
        key = (task["project_name"], task["project_path"])
        if not groups or groups[-1][0] != key:
            groups.append((key, []))
        groups[-1][1].append(task)
    blocks = []
    earlier = set()
    for (name, path), items in groups:
        lines = [f"- {name}：{path}\\.workbench\\tasks"]
        for task in items:
            note = ""
            if show_feedback and (task.get("returned_from") or (task.get("sections") or {}).get("审核意见", "").strip()):
                note = "（含审核意见/退回）"
            lines.append(f"  - {task['id']} {task['title']}{note}")
            if show_dependencies and task.get("dependencies"):
                for dep in task["dependencies"]:
                    if (path, dep["id"]) in earlier:
                        lines.append(f"    - 前置依赖 {dep['id']} 在本批次前面，先完成并交付它后继续本项。")
                    else:
                        status = f"（{dep['status']}）" if dep["status"] else ""
                        lines.append(f"    - 依赖当前状态：{dep['id']} {dep['label']}{status}")
            earlier.add((path, task["id"]))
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


def _has_rework(tasks):
    return any(
        task.get("returned_from")
        or task.get("review_delivery")
        or (task.get("sections") or {}).get("审核意见", "").strip()
        or "交付：" in (task.get("sections") or {}).get("执行记录", "")
        for task in tasks
    )


def _probe_git_state(path, target_branch):
    """Read-only git probe using --no-optional-locks; falls back conservatively on error."""
    def run(*args):
        return subprocess.run(
            ["git", "--no-optional-locks", "-C", str(path), *args],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=5, check=False,
        )

    try:
        has_commits = run("rev-parse", "--verify", "HEAD").returncode == 0
        has_target = run("show-ref", "--verify", "--quiet", f"refs/heads/{target_branch}").returncode == 0
        branch_res = run("symbolic-ref", "--short", "-q", "HEAD")
        current_branch = branch_res.stdout.strip() if branch_res.returncode == 0 else ""
        return {"ok": True, "has_commits": has_commits, "has_target": has_target, "current_branch": current_branch}
    except (OSError, subprocess.SubprocessError):
        return {"ok": False, "has_commits": False, "has_target": False, "current_branch": ""}


def planner_prompt(projects, tasks, mode="gui", agent_name=""):
    day = datetime.now(CHINA).strftime("%y%m%d")
    is_cli = mode == "cli"
    planner = one_line(agent_name) if is_cli and one_line(agent_name) else ""
    planner_hint = f"planner 写 {planner}" if planner else "planner 写规划者名称"
    pending = [task for task in tasks if task["status"] in {"todo", "planning"}]
    review = [task for task in tasks if task["status"] in {"draft", "blocked"}]
    has_feedback = _has_feedback_or_return(tasks)
    has_blocked = any(task["status"] == "blocked" for task in tasks)
    sections = []
    if pending:
        sections.append("待规划（todo）或规划中（planning）：\n" + task_lines(pending, show_feedback=True))
    if review:
        sections.append("复核并完善已选任务（draft/blocked）；阻塞任务请先读「阻塞」段落和执行记录。\n"
                        + task_lines(review, show_feedback=True))
    task_paths = {task["project_path"] for task in tasks}
    extra = "\n".join(f"- {project['name']}：{project['path']}" for project in projects
                      if project["path"] not in task_paths)
    if extra:
        sections.append("其他可新建任务的项目：\n" + extra)
    listed = "\n\n".join(sections) or "（目前没有待规划的任务）"

    extra_blocks = []
    if has_feedback:
        extra_blocks.append("- 按审核意见修订；todo/planning 有退回意见时先读执行记录和退回意见，保留现有「执行总结」。")
    if has_blocked and not review:
        extra_blocks.append("- 阻塞任务请先读「阻塞」段落和执行记录，确认前置条件后再改回 draft。")
    feedback_section = ("\n\n退回与阻塞处理：\n" + "\n".join(extra_blocks)) if extra_blocks else ""

    if extra:
        create_rule = "- 用户确认新想法后按下方模板新建 draft，执行总结留空。"
        template_block = "\n\n" + FORMAT.format(day=day, planner=planner or "你的名称", now=stamp())
    else:
        create_rule = f"- 如需拆分或新建任务，先查看目录中已有编号，再按现有任务卡格式与当日（T{day}-xx）递增编号新建 draft，执行总结留空。"
        template_block = ""

    precedence = "" if is_cli else f"\n{PROMPT_PRECEDENCE_RULE}"
    summary_line = (
        "- " + CLI_COMPLETION["planning"] + "汇总各任务编号、状态变更和待确认/阻塞要点。"
        if is_cli else
        "- 汇总各任务编号、标题和待确认事项。"
    )

    action = "\n立即调用工具读取所列第一张任务卡并开始处理，禁止未调用任何工具直接回复结束本轮。" if is_cli and tasks else ""
    return f"""你是 AI Agent 工作台的规划者，只处理下列状态相符的任务。{precedence}

{listed}

步骤与边界：
- 先读任务卡，按范围定向查代码；README.md 与 PROGRESS.md 仅按需查相关章节/头部决策，避免通读历史。无人值守，细节按现状定并在「说明」写「假设：…」；会改变目标的问题写「待确认：…」并附建议。{planner_progress_note(projects, tasks)}
- 只补写目标、完成标准、说明（保留原描述与图片 ![](assets/…)），必要时改 title、depends。完成标准须可自验；尽量拆成独立任务，depends 仅写产出依赖或代码冲突。
- 「说明」用三级标题「用户原话」「规划回应」区分：用户原话逐字保留（含图片）；历史混合说明整体保留，在其后追加/更新「规划回应」。
- 新写或修订的规划回应（任务理解）、目标和完成标准均按事项使用 Markdown 列表，每点以加粗的完整总结句开头，随后用常规文字说明依据、操作或限制。例：`- **保存后保留筛选条件。** 重新打开页面仍显示上次选择。` 字段名不能代替总结句。
- 报告任务的目标和完成标准应体现以下通用要求：{REPORT_RULES}
- 完成设 status: draft，{planner_hint}，更新 updated。{feedback_section}

约束与汇总：
- {PLANNER_RULES}
{create_rule}
{summary_line}{template_block}{action}"""


GIT_DELIVERY_HEADING = "Git 交付与分支规范"
FILE_DELIVERY_HEADING = "目录锁与备份规范"

EXECUTOR_WORKTREE_RULES = """- 仓库尚无提交时按「阻塞」交接。{bootstrap}
- 保留主目录当前检出；从 {branch} 创建 agent/<任务编号> 分支及 .worktrees/<任务编号> 工作树前，确认依赖已进入 {branch}。不要提交 .workbench/。
- 在 .worktrees/<任务编号> 工作树开发时，读写任务卡（.workbench/tasks/<编号>.md）与保存截图（.workbench/tasks/assets/<编号>/）一律使用项目主目录路径，不得在工作树内新建 .workbench/。
- 交付前 rebase 到最新的 {branch}，解决冲突、压缩成 1 个提交并重验。标题：<emoji> <type>(<scope>): <编号> <标题>；正文写改动。
- {branch} 检出在主目录时，用 git -C "<主目录>" merge --ff-only agent/<任务编号>；若检出在其他工作树，在该工作树执行同样的快进合并；若未在任何工作树检出，在任务工作树用 git fetch . agent/<任务编号>:{branch}。不切换主目录，不用 --force、reset 或 branch -f 移动集成分支；交付只快进本地集成分支，除非任务卡明确要求，否则不要执行 git push。若 {branch} 前进则重做 rebase、压缩和验证；未提交改动挡住快进时保留并在「阻塞」列出文件。
- 审核前确认已快进，单独写一行交付记录：
  交付：仓库 <项目主目录（Git 仓库根目录）>，分支 agent/<任务编号>，提交 <短 hash>，基于 {branch}@<父提交短 hash>
- 交付或任务被放弃、取代时，另行记录分支名和完整 hash（可用 git branch <名> <hash> 恢复），用 git worktree remove（不加 --force）及 git branch -d 清理，不另建备份。已交付但主目录当前检出的分支不包含任务提交时，用单次命令 git -c branch.agent/<任务编号>.remote=. -c branch.agent/<任务编号>.merge=refs/heads/{branch} branch -d agent/<任务编号>，以交付分支核对合并状态。
- 完成交付与清理后写执行总结和交付记录，设 review 等待审核。
- 审核只改任务状态，直接在主目录验收。退回后从最新 {branch} 重建同名分支和工作树，只追加一个新提交和交付记录，沿用快进及清理流程，不 revert 或改写集成历史。"""


EXECUTOR_FILE_RULES = """- 认领前在项目目录以独占新建方式（例如 Python open(path, "x")）创建 .workbench/agent.lock，内容为 JSON，包含 task_id、executor、started_at（带时区的 ISO 时间）。锁已存在时跳过，保留 queued，在执行记录写明占用者。
- 每个原文件第一次修改或删除前，按相同相对路径备份到 .workbench/backups/<任务编号>/。新文件只记录路径。写入前复读，检测到变化时先理解并合并对方内容。
- 完成或阻塞后核对锁归自己，再删除该锁文件。执行记录列出新增、修改、删除及恢复方法；恢复原文件时从备份目录复制回相对路径。
- 交付：目录 <项目路径>，修改 N 个文件，备份 .workbench/backups/<编号>/。审核只修改任务状态。"""


def _classify_executor_projects(tasks):
    targets = {}
    plain = set()
    for task in tasks:
        key = task.get("project_name", ""), task.get("project_path", "")
        if key[1] and not (Path(key[1]) / ".git").exists():
            plain.add(key)
        elif key not in targets:
            targets[key] = (merge_target({"path": key[1]}) if key[1] else "") or "dev"
    return targets, plain


def _executor_git_delivery_block(targets, *, tasks=()):
    names = set(targets.values()) or {"dev"}
    branch = next(iter(names)) if len(names) == 1 else "集成分支"
    preview = not tasks

    states = {key: _probe_git_state(key[1], target) for key, target in targets.items()} if targets else {}
    need_bootstrap = preview or any(
        not (s["ok"] and s["has_commits"] and s["has_target"]) for s in states.values()
    )
    all_on_target = bool(targets) and not need_bootstrap and all(
        states[key]["current_branch"] == target for key, target in targets.items()
    )
    need_rework = preview or _has_rework(tasks)

    lines = [GIT_DELIVERY_HEADING + "："]
    if targets:
        lines.append("Git 项目：" + "；".join(f"{name}（{path}）" for name, path in targets) + "。")
    if len(names) > 1:
        lines.append("- 各项目的集成分支：" + "；".join(
            f"{name}（{path}）为 {target}" for (name, path), target in targets.items()
        ) + "。")
    lines.append(GIT_COMMIT_RULE)

    if need_bootstrap:
        bootstrap = ""
        if "dev" in names:
            prefix = "集成分支为 dev 的项目，" if len(names) > 1 else ""
            bootstrap = (
                f"{prefix}尚无本地 dev 时，先用 git branch dev <基线> 创建。"
                "基线优先取本地 main、其次 master；两者均缺失时使用当前分支的有效 HEAD。"
                "若主目录处于分离头指针（detached HEAD）且没有可用的主分支，按「阻塞」交接。"
            )
        if names - {"dev"}:
            bootstrap += "显式配置的其他集成分支不存在时，按「阻塞」交接。"
        lines.append(f"- 仓库尚无提交时按「阻塞」交接。{bootstrap}")

    from_ref = "从集成分支创建" if branch == "集成分支" else f"从 {branch} 创建"
    lines.append(f"- 保留主目录检出；{from_ref} agent/<任务编号> 分支及 .worktrees/<任务编号> 工作树（依赖须已入 {branch}）。不提交 .workbench/，不得在工作树内新建 .workbench/。")
    lines.append(f"- 交付前 rebase 到最新 {branch}，压缩为 1 个提交并重验；标题 <emoji> <type>(<scope>): <编号> <标题>。")

    if all_on_target:
        lines.append(
            f'- 快进：git -C "<主目录>" merge --ff-only agent/<任务编号>（不切主目录、不用 --force/reset/branch -f；'
            f'除非任务卡明确要求，否则不要执行 git push）。{branch} 前进则重做 rebase；有未提交改动挡快进则保留并写阻塞。'
        )
    else:
        lines.append(
            f'- {branch} 在主目录时用 git -C "<主目录>" merge --ff-only agent/<任务编号>；在其他工作树则在该工作树快进；'
            f'未检出则在任务工作树用 git fetch . agent/<任务编号>:{branch}。'
            f'不切主目录、不用 --force/reset/branch -f；除非任务卡明确要求，否则不要执行 git push。'
            f'{branch} 前进则重做 rebase/验证；未提交改动挡快进则保留并在「阻塞」列出。'
        )

    lines.append(f"- 交付记录（确认已快进，单独一行）：\n交付：仓库 <项目主目录>，分支 agent/<任务编号>，提交 <短 hash>，基于 {branch}@<父提交短 hash>")

    if all_on_target:
        lines.append("- 清理：记分支名与完整 hash，用 git worktree remove（不加 --force）及 git branch -d，不另建备份。")
    else:
        lines.append(
            f"- 交付或放弃时记分支名与完整 hash，用 git worktree remove（不加 --force）及 git branch -d 清理，不另建备份。"
            f"主目录分支不含任务提交时用 git -c branch.agent/<任务编号>.remote=. -c branch.agent/<任务编号>.merge=refs/heads/{branch} branch -d agent/<任务编号>。"
        )

    if need_rework:
        lines.append(f"- 审核只改状态，在主目录验收。退回后从最新 {branch} 重建同名分支和工作树，追加新提交和交付记录，不 revert。")

    return "\n".join(lines)


def _executor_delivery_rules(targets, plain, *, preview=False, tasks=()):
    sections = []
    if plain:
        label = "非 git 项目：" if targets else "目录项目："
        sections.append(FILE_DELIVERY_HEADING + "：\n" + label +
                        "；".join(f"{name}（{path}）" for name, path in sorted(plain)) + "。\n" +
                        EXECUTOR_FILE_RULES)
    if targets or preview:
        sections.append(_executor_git_delivery_block(targets, tasks=tasks))
    return "\n".join(sections)


def executor_worktree_rules(tasks):
    """Return the delivery rules for the listed projects or the default preview."""
    targets, plain = _classify_executor_projects(tasks)
    return _executor_delivery_rules(targets, plain, preview=not tasks, tasks=tasks)


CLI_COMPLETION = {
    "planning": "逐张完成规划并回读确认 draft 或 blocked 后再汇报，不能只检查现状就结束。",
    "execution": (
        "检查、认领、建树、提交后勿停。重派核对并复用原分支和工作树，保留改动。"
        "逐项验证交付，受阻继续其余项。回读确认 review/done 或真实阻塞 blocked 后再汇报。"
    ),
}


def _needs_cli_review(root, identifier):
    """A dirty, ahead or unreadable checkout needs inspection before reuse."""
    tree = root / ".worktrees" / identifier

    def git(path, *args):
        return subprocess.run(["git", "--no-optional-locks", "-C", str(path), *args],
                              capture_output=True, timeout=4, check=True).stdout.strip()

    try:
        if tree.exists():
            return (not (tree / ".git").exists() or bool(git(tree, "status", "--porcelain"))
                    or bool(git(tree, "rev-list", "-1", "dev..HEAD")))
        if (root / ".git").exists():
            ref = f"refs/heads/agent/{identifier}"
            if git(root, "branch", "--list", f"agent/{identifier}"):
                return bool(git(root, "rev-list", "-1", f"dev..{ref}"))
        return False
    except (OSError, subprocess.SubprocessError):
        return True


def reconcile_cli_cards(project, stage, dispatches, *, stopped_task=None, quota_reason=None):
    """Caller holds TASK_CHANGES. Keep edits, completed cards and newer dispatches intact."""
    planning = stage == "planning"
    expected = {"draft", "blocked"} if planning else {"review", "done", "blocked"}
    recover = {"planning": "todo"} if planning else {"queued": "approved", "in-progress": "approved"}
    root = Path(project["path"])
    issues = []
    released = {stopped_task} if stopped_task else set()
    for path, dispatched in dispatches.items():
        try:
            text = path.read_text(encoding="utf-8-sig")
            meta, _ = parse(text)
            status = meta.get("status")
            if meta.get("id") != path.stem or not status:
                issues.append(f"{path.stem} 卡片格式异常")
                continue
            if status in expected:
                released.add(path.stem)
                continue
            detail = f"{path.stem} 未交付（{status}）"
            if (status in recover and meta.get("dispatched", "") == dispatched
                    and meta.get("archived", "").lower() not in {"yes", "true", "1"}):
                target = recover[status]
                now = stamp()
                if status == "in-progress" and not stopped_task and (quota_reason or _needs_cli_review(root, path.stem)):
                    target = "blocked"
                detail += f"，已转为 {target}"
                if (root / ".worktrees" / path.stem).is_dir():
                    detail += f"，保留 .worktrees/{path.stem} 供重派接续"
                updated = set_field(text, "status", target)
                updated = set_field(updated, "updated", now)
                updated = set_field(updated, "dispatched", "")
                updated = append_section(updated, HISTORY_SECTION, operation_line(
                    now, "unplan" if planning else "halt" if status == "in-progress" else "undispatch", status, target))
                if target == "blocked":
                    if "## 阻塞" not in updated.splitlines() and "\n## 执行记录\n" in updated:
                        updated = updated.replace("\n## 执行记录\n", "\n## 阻塞\n\n## 执行记录\n", 1)
                    updated = append_section(updated, "阻塞", (
                        f"- 时间：{now}（执行者：{meta.get('executor') or 'CLI'}）\n"
                        f"- 原因：{quota_reason or 'CLI 进程已退出但未完成交付'}。{detail}。\n"
                        "- 需要你做：检查运行日志及分支改动，确认能否接续。\n"
                        "- 完成后：重新批准并派发，保留原工作树接续验证。"))
                if not planning:
                    updated = append_section(updated, "执行记录", f"- {now} CLI 已退出，{detail}。重派前核对已有进度。")
                if path.read_text(encoding="utf-8-sig") != text:
                    issues.append(f"{path.stem} 核查期间有修改，保留现场")
                    continue
                write_atomic(path, updated)
                released.add(path.stem)
            issues.append(detail)
        except (OSError, ValueError) as exc:
            issues.append(f"{path.stem} 无法核查或恢复（{type(exc).__name__}）")
    lock_path = root / ".workbench" / "agent.lock"
    if released and lock_path.is_file() and not lock_path.is_symlink():
        try:
            original = lock_path.read_bytes()
            lock = project_agent_lock(project, tasks=[])
            if lock and lock["task_id"] in released and lock_path.read_bytes() == original:
                lock_path.unlink()
        except OSError:
            issues.append("未能清理本批次任务锁，请核对 agent.lock")
    return "；".join(issues)


def executor_prompt(tasks, app_root=None, mode="gui", agent_name=""):
    root = Path(app_root or Path(__file__).resolve().parents[1]).resolve()
    is_cli = mode == "cli"
    executor_name = one_line(agent_name) if is_cli and one_line(agent_name) else ""
    executor_hint = f"executor 写 {executor_name}" if executor_name else "executor 写你的名称"
    blocker_who = executor_name or "<姓名>"
    targets, plain = _classify_executor_projects(tasks)
    has_git = bool(targets) or not tasks
    has_deps = any(task.get("dependencies") or task.get("depends") for task in tasks)
    is_single = len(tasks) == 1

    if has_git and plain:
        verify_template = "<命令 → 结果；Git 项目另写基于提交 <hash>>"
        record_rule = "「执行记录」追加验证、产出及交付记录。"
        incomplete_delivery = "按项目规则处理未完成工作（Git 项目提交已完成部分、非 git 项目保存已完成部分）"
    elif has_git:
        verify_template = "<命令 → 结果，基于提交 <hash>>"
        record_rule = "「执行记录」追加验证、产出及分支/提交/交付记录。"
        incomplete_delivery = "按项目规则提交已完成的部分"
    else:
        verify_template = "<命令 → 结果>"
        record_rule = "「执行记录」追加验证、产出及交付记录。"
        incomplete_delivery = "按项目规则保存已完成的部分"
    restarts = ""
    if any(path and Path(path).resolve() == root for _, path in targets):
        restarts = (
            "\n- 工作台自身改服务端（.py/pyproject.toml/uv.lock/启动脚本）交付后在主目录跑"
            " .\\start-workbench.ps1 -Restart 并记录；仅改 web/static/ 或文档免重启，写「刷新浏览器即可看到」。"
        )

    dep_rule = (
        "1. 读任务卡：同批前置依赖先按序执行并交付；处理本项时确认 depends 为 review/done/closed 且交付可用，否则跳过并记录。"
        if has_deps else
        "1. 读任务卡，确认无阻塞依赖。"
    )
    claim_parts = []
    if has_git:
        claim_parts.append(f"按「{GIT_DELIVERY_HEADING}」创建工作树")
    if plain:
        claim_parts.append(f"按「{FILE_DELIVERY_HEADING}」创建 .workbench/agent.lock")
    claim_hint = "；".join(claim_parts)
    claim_step = (
        "2. 认领（不可跳过）：每处理一项 queued 任务，读完任务卡后、创建工作树或修改任何业务代码之前，"
        "必须先直接改主目录 `.workbench/tasks/<编号>.md` 的 frontmatter："
        f"status 设 in-progress，{executor_hint}，更新 updated，保留 dispatched；"
        "禁止 status 仍为 queued 时跳过认领直接写代码或等到收尾才一起改；"
        f"改完主目录任务卡完成认领后，再{claim_hint}。"
    )

    progress_block = executor_progress_rules([
        task for task in tasks if (task.get("project_name", ""), task.get("project_path", "")) in targets
    ])
    delivery_block = _executor_delivery_rules(targets, plain, preview=not tasks, tasks=tasks) + restarts

    precedence = "" if is_cli else f"\n{PROMPT_PRECEDENCE_RULE}"
    continue_hint = "" if is_single else "，继续下一项"
    if is_cli:
        tail = (
            "\n6. " + CLI_COMPLETION["execution"]
            + "\n立即调用工具读取所列第一张任务卡，并先修改主目录任务卡设 status: in-progress 与 executor 完成认领，"
              "再创建工作树/开始实现；禁止未调用任何工具直接回复结束本轮，也禁止跳过认领直接改代码。"
        )
    else:
        tail = "" if is_single else "\n6. 全部处理后简要汇总。"

    quota_hint = "" if is_cli else f"会话额度将尽时，{incomplete_delivery}，把 status 改为 blocked，写「会话额度不足，需要重新批准并派发」。"

    progress_step = (
        f"3. 按完成标准实现并验证。{progress_block}"
        if progress_block else
        "3. 按完成标准实现并验证；只改本任务 progress/<编号>.md 与索引行，勿通读历史。"
    )

    return f"""你是 AI Agent 工作台执行者，按序处理所列 queued 任务。{precedence}

{task_lines(tasks, show_dependencies=True)}

无人值守执行：
不要中途提问或等待确认；细节按现状定，执行记录写「假设：…」；失败先试其他可行方法，先完成可独立完成的部分。
{EXECUTOR_RULES}

一、认领与隔离环境
{dep_rule}
{claim_step}

二、实现、验证与进度维护
{progress_step}
- 报告通用要求：{REPORT_RULES}

三、交付、清理与服务重启
{delivery_block}

四、总结、记录与阻塞处理
4. 交付后重写整个「执行总结」（缺则置于「说明」后）：
- 各字段下按事项分点，每点首句加粗并独立概括做法或结果，后续补充证据、操作与限制。单项可直接写在字段后，多项用缩进列表，例如：
  - 做了什么：
    - **保存后保留筛选条件。** 记录上次选择。
    - **新增清空筛选按钮。** 点击后恢复默认条件。
- 效果中的截图按操作顺序逐张说明，先写可见效果的总结句及说明，紧接对应图片 Markdown，再写下一项。例如：
  - 效果：
    - **初始页面显示默认条件。** 打开设置可见筛选项。
      ![](assets/<编号>/initial.png)
    - **保存后显示成功提示。** 点击保存即可看到反馈。
      ![](assets/<编号>/saved.png)
## 执行总结
- 做了什么：<简述>
- 效果：<结果；界面附 ![](assets/<编号>/xxx.png)>
- 验证：{verify_template}
- 未完成 / 风险：<无或具体项；阻塞指向阻塞段落>
- 需要你做：<无，或逐条给出明确操作指令；需看文件时先概括要点并指明重点位置>
- 如何验收：<位置/操作/预期；额外项写「打开：<网址或相对路径>」；路径用反引号包起来>
{record_rule}
   必须在该任务的代码快进合并、工作树/分支清理、服务端重启（如需）、进度文档（`PROGRESS.md` / `progress/<编号>.md`）以及任务卡「执行总结」「执行记录」全部写完之后，作为该任务的最后一步才将 `status` 改为 `review`（多任务批次逐项收尾、逐项设 `review`，不得在仍在写文档或未完成清理/重启前提前切为 `review`）。
5. 仅需要用户本人操作、本机没有且需要用户提供的资料、不可撤销或越权操作，或选择会改变任务目标本身时设 blocked（除以上情况外不要标为 blocked）。先更新总结，在「执行记录」前写：
## 阻塞
- 时间：<时间>（执行者：{blocker_who}）
- 原因：<原因>
- 需要你做：<操作>
- 完成后：<恢复步骤>
「执行记录」只追加「阻塞，见阻塞段落」{continue_hint}。{quota_hint}{tail}"""
