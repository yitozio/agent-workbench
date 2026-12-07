"""Per-project files the workbench keeps inside each project folder (``.workbench/``).

The folder is the source of truth: ``note.md`` holds the project note and ``todos.md`` the project
todos as a Markdown checklist people can edit by hand. The database only mirrors them.
"""

import os
import re
from pathlib import Path

WORKBENCH_DIR = Path(".workbench")
NOTE_FILE = WORKBENCH_DIR / "note.md"
TODO_FILE = WORKBENCH_DIR / "todos.md"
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
