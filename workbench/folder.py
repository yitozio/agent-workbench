"""Per-project files the workbench keeps inside each project folder (``.workbench/``).

The folder is the source of truth: ``note.md`` holds the project note and ``todos.md`` the project
todos as a Markdown checklist. The optional planning dates live in project.json.
People can edit these files by hand; the database only mirrors them.
"""

import json
import os
import re
from datetime import date
from pathlib import Path

WORKBENCH_DIR = Path(".workbench")
PROJECT_FILE = WORKBENCH_DIR / "project.json"
NOTE_FILE = WORKBENCH_DIR / "note.md"
TODO_FILE = WORKBENCH_DIR / "todos.md"
TASK_PACK_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$")
TASK_PACK_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
TASK_PACK_MAX_NAME = 60
TODO_LINE = re.compile(r"^[-*+] \[([ xX])\][ \t]*(.*?)[ \t]*(?:<!--(.*?)-->)?[ \t]*$")
TODO_HEADER = """# 项目待办

<!-- 由 AI Agent 工作台维护，也可以直接编辑：「- [ ] 」未完成，「- [x] 」已完成，下面缩进两格的行是说明。
     行尾注释里的编号和时间请保留；新增的行不用写注释，工作台会补上。 -->
"""


def ignore_workbench(path):
    """Keep .workbench/ out of `git status` via the repo-local .git/info/exclude (never committed)."""
    if not (Path(path) / ".git").is_dir():
        return
    info = Path(path) / ".git" / "info"
    exclude = info / "exclude"
    try:
        current = exclude.read_text(encoding="utf-8") if exclude.exists() else ""
        if any(line.strip().strip("/") == ".workbench" for line in current.splitlines()):
            return
        info.mkdir(exist_ok=True)
        with exclude.open("a", encoding="utf-8") as handle:
            handle.write(("" if not current or current.endswith("\n") else "\n") + "/.workbench/\n")
    except OSError:
        pass


def write_file(path, relative, text, what):
    """Atomically write (or, for empty text, remove) a file under the project's .workbench folder."""
    if not Path(path).is_dir():
        raise ValueError(f"项目目录不存在或无法访问，{what}无法写入目录")
    target = Path(path) / relative
    try:
        if text:
            ignore_workbench(path)
            target.parent.mkdir(exist_ok=True)
            temporary = target.with_name(target.name + ".tmp")
            temporary.write_text(text, encoding="utf-8")
            os.replace(temporary, target)
        else:
            target.unlink(missing_ok=True)
    except OSError as error:
        raise ValueError(f"{what}写入目录失败：{error.strerror or error}") from error


def read_file(path, relative):
    """The file's text, or None when it does not exist or cannot be read."""
    try:
        return (Path(path) / relative).read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return None


def read_note(path):
    text = read_file(path, NOTE_FILE)
    return None if text is None else text.strip()


def write_note(path, text):
    write_file(path, NOTE_FILE, text.strip() + "\n" if text.strip() else "", "备注")


def parse_todos(text):
    """Checklist items in file order: {id, title, notes, status, created_at, done_at} (id may be None)."""
    items, notes = [], None
    for line in text.splitlines():
        match = TODO_LINE.match(line)
        if match and match.group(2).strip():
            mark, title, meta = match.groups()
            meta = meta or ""
            number = re.search(r"\bid[:：]\s*(\d+)", meta)
            created = re.search(r"创建\s+(\S+)", meta)
            done = re.search(r"完成\s+(\S+)", meta)
            notes = []
            items.append({"id": int(number.group(1)) if number else None, "title": title.strip(), "notes": notes,
                          "status": "open" if mark == " " else "done",
                          "created_at": created.group(1) if created else None,
                          "done_at": done.group(1) if done else None})
        elif notes is not None and (not line.strip() or line.startswith(("  ", "\t"))):
            notes.append(line[2:] if line.startswith("  ") else line.lstrip("\t"))
        elif line.strip():
            notes = None  # any other top-level text ends the previous item's notes
    for item in items:
        item["notes"] = "\n".join(item["notes"]).strip("\n").rstrip()
    return items


def format_todos(items):
    lines = [TODO_HEADER]
    for item in items:
        meta = f"id:{item['id']} · 创建 {item['created_at']}"
        if item["status"] == "done" and item.get("done_at"):
            meta += f" · 完成 {item['done_at']}"
        title = " ".join(item["title"].split())
        lines.append(f"- [{'x' if item['status'] == 'done' else ' '}] {title} <!-- {meta} -->")
        for note in (item.get("notes") or "").splitlines():
            lines.append(("  " + note).rstrip())
    return "\n".join(lines) + "\n"


def read_todos(path):
    text = read_file(path, TODO_FILE)
    return None if text is None else parse_todos(text)


def write_todos(path, items):
    write_file(path, TODO_FILE, format_todos(items) if items else "", "待办")


def project_schedule(start=None, end=None):
    values = {}
    for key, value, label in (("start", start, "开始"), ("end", end, "结束")):
        if value is None or value == "":
            values[key] = None
            continue
        try:
            if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
                raise ValueError()
        except ValueError:
            raise ValueError(f"{label}日期须为有效的 YYYY-MM-DD") from None
        values[key] = value
    if values["start"] and values["end"] and values["end"] < values["start"]:
        raise ValueError("结束日期不能早于开始日期")
    return values


def read_project_file(path):
    try:
        text = (Path(path) / PROJECT_FILE).read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {}
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("project.json 须为 JSON 对象")
    return data


def read_schedule(path):
    data = read_project_file(path)
    return project_schedule(data.get("start"), data.get("end"))


def write_schedule(path, start, end):
    schedule = project_schedule(start, end)
    data = read_project_file(path)
    data.update(schedule)
    write_file(path, PROJECT_FILE, json.dumps(data, ensure_ascii=False, indent=2) + "\n", "项目日期")
    return schedule


def validate_task_packs(raw, valid_ids):
    """Validate manual task packs; task ids must exist, be unarchived and belong to one pack."""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError("task_packs 须为数组")
    if len(raw) > 100:
        raise ValueError("任务包数量过多")
    valid = set(valid_ids)
    packs, seen_ids, assigned = [], set(), {}
    for entry in raw:
        if not isinstance(entry, dict):
            raise ValueError("任务包格式无效")
        identifier = entry.get("id")
        if not isinstance(identifier, str) or not TASK_PACK_ID.fullmatch(identifier):
            raise ValueError("任务包 id 无效：仅支持 1–48 位字母、数字、_ 或 -")
        if identifier in seen_ids:
            raise ValueError(f"任务包 id 重复：{identifier}")
        name = " ".join(str(entry.get("name") or "").split())
        if not name:
            raise ValueError("请填写任务包名称")
        if len(name) > TASK_PACK_MAX_NAME:
            raise ValueError(f"任务包名称不能超过 {TASK_PACK_MAX_NAME} 个字符")
        color = str(entry.get("color") or "").strip()
        if not TASK_PACK_COLOR.fullmatch(color):
            raise ValueError("任务包颜色须为 #RRGGBB 格式")
        tasks = entry.get("tasks")
        if not isinstance(tasks, list) or not tasks:
            raise ValueError("任务包须包含至少一个任务")
        clean_tasks = []
        for task_id in tasks:
            if not isinstance(task_id, str) or not task_id:
                raise ValueError("任务包任务编号无效")
            if task_id in clean_tasks:
                raise ValueError(f"任务 {task_id} 在任务包中重复")
            if task_id not in valid:
                raise ValueError(f"任务 {task_id} 不存在、已归档或不属于该项目")
            if task_id in assigned:
                raise ValueError(f"任务 {task_id} 已属于任务包「{assigned[task_id]}」，每条任务最多归属一个任务包")
            clean_tasks.append(task_id)
            assigned[task_id] = name
        seen_ids.add(identifier)
        packs.append({"id": identifier, "name": name, "color": color.lower(), "tasks": clean_tasks})
    return packs


def read_task_packs(path, valid_ids=None):
    """Manual task packs from project.json; malformed entries are ignored.
    When ``valid_ids`` is given, task ids that no longer exist or are archived are filtered out."""
    try:
        raw = read_project_file(path).get("task_packs")
    except (OSError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    valid = None if valid_ids is None else set(valid_ids)
    packs, seen_ids, used = [], set(), set()
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        identifier = entry.get("id")
        name = " ".join(str(entry.get("name") or "").split())
        color = str(entry.get("color") or "").strip().lower()
        tasks = entry.get("tasks")
        if (not isinstance(identifier, str) or not TASK_PACK_ID.fullmatch(identifier)
                or identifier in seen_ids or not name or len(name) > TASK_PACK_MAX_NAME
                or not TASK_PACK_COLOR.fullmatch(color) or not isinstance(tasks, list)):
            continue
        clean_tasks = []
        for task_id in tasks:
            if (not isinstance(task_id, str) or not task_id or task_id in clean_tasks or task_id in used
                    or (valid is not None and task_id not in valid)):
                continue
            clean_tasks.append(task_id)
            used.add(task_id)
        if not clean_tasks:
            continue
        seen_ids.add(identifier)
        packs.append({"id": identifier, "name": name, "color": color, "tasks": clean_tasks})
    return packs


def write_task_packs(path, raw, valid_ids):
    packs = validate_task_packs(raw, valid_ids)
    data = read_project_file(path)
    if packs:
        data["task_packs"] = packs
    else:
        data.pop("task_packs", None)
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n" if data else ""
    write_file(path, PROJECT_FILE, text, "任务包")
    return packs
