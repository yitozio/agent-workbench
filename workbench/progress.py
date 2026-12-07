"""Read-only parsing of PROGRESS.md files written to the global agent rules."""

import re
from pathlib import Path

MAX_BYTES = 256 * 1024
STATUSES = ("in-progress", "handed-off", "blocked", "done")


def read_text(path):
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_BYTES)
    except OSError:
        return None
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def sections(text):
    title, current, result = "", None, {}
    for line in text.splitlines():
        if line.startswith("# ") and not title:
            title = line[2:].strip()
        elif line.startswith("## "):
            current = line[3:].strip()
            result[current] = []
        elif current is not None:
            result[current].append(line)
    return title, {key: "\n".join(lines).strip() for key, lines in result.items()}


def bullets(text):
    items, current = [], None
    for line in text.splitlines():
        match = re.match(r"^\s*(?:[-*+]|\d+[.)])\s+(.*)$", line)
        if match and not line.startswith("  "):
            current = match.group(1).strip()
            items.append(current)
        elif match and current is not None:
            items[-1] += "；" + match.group(1).strip()
        elif line.strip() and items:
            items[-1] += " " + line.strip()
    if not items and text.strip():
        items = [line.strip() for line in text.splitlines() if line.strip()]
    return items


def section(found, *names):
    lowered = {key.lower(): value for key, value in found.items()}
    for name in names:
        if name.lower() in lowered:
            return lowered[name.lower()]
    return ""


def parse_task(text):
    title, found = sections(text)
    status_text = section(found, "Status", "状态")
    status, owner = "", ""
    for line in status_text.splitlines():
        line = line.strip()
        if line.lower().startswith("owner"):
            owner = line.split(":", 1)[-1].strip()
        elif not status and line:
            status = line
    handoff = bullets(section(found, "Handoff Log", "交接记录"))
    task = title[len("Task:"):].strip() if title.lower().startswith("task:") else title
    return {
        "task": task,
        "status": status,
        "owner": owner,
        "goal": section(found, "Goal", "目标"),
        "remaining": bullets(section(found, "Remaining", "剩余")),
        "next_step": section(found, "Exact Next Step", "下一步"),
        "blockers": bullets(section(found, "Risks / Blockers", "风险")),
        "last_handoff": handoff[-1] if handoff else "",
    }


def parse_index(text):
    rows = []
    for line in text.splitlines():
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if not line.lstrip().startswith("|") or len(cells) < 2:
            continue
        if cells[0].lower() == "task" or set("".join(cells)) <= set("-: "):
            continue
        keys = ("task", "status", "owner", "branch", "scope", "file")
        rows.append(dict(zip(keys, cells + [""] * (len(keys) - len(cells)))))
    return rows


def safe_child(root, relative):
    relative = relative.strip().strip("`")
    if not relative:
        return None
    candidate = (root / relative).resolve()
    try:
        candidate.relative_to(root.resolve())
    except ValueError:
        return None
    return candidate


def read_progress(root):
    """Summarise PROGRESS.md (single task or index) and progress/*.md under ``root``."""
    root = Path(root)
    main = root / "PROGRESS.md"
    text = read_text(main) if main.is_file() else None
    tasks, files = [], []
    if text is not None:
        files.append("PROGRESS.md")
        title, _ = sections(text)
        index = parse_index(text) if title.lower().startswith("progress index") else []
        if index:
            for row in index:
                detail = {}
                path = safe_child(root, row.get("file", ""))
                if path and path.is_file():
                    detail = parse_task(read_text(path) or "")
                    files.append(path.relative_to(root.resolve()).as_posix())
                tasks.append({**detail, **{key: value for key, value in row.items() if value},
                              "status": row.get("status") or detail.get("status", "")})
        else:
            tasks.append(parse_task(text))
    folder = root / "progress"
    if folder.is_dir():
        listed = set(files)
        for path in sorted(folder.glob("*.md")):
            name = "progress/" + path.name
            if name not in listed:
                files.append(name)
                tasks.append(parse_task(read_text(path) or ""))
    return {"files": files, "tasks": tasks}


def headline(progress):
    """Pick the task a board card should feature: the first unfinished one, else the last."""
    tasks = progress["tasks"]
    if not tasks:
        return None
    open_tasks = [task for task in tasks if task.get("status", "").split()[0:1] != ["done"]]
    return (open_tasks or tasks)[0 if open_tasks else -1]
