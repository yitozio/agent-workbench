"""Read-only parsing of PROGRESS.md files written to the global agent rules."""

import os
import re
import subprocess
import threading
import time
from pathlib import Path

MAX_BYTES = 256 * 1024
GIT_TIMEOUT = 10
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


_PROGRESS_CACHE = {}
_PROGRESS_LOCK = threading.Lock()
_PROGRESS_LIMIT = 512


def _progress_sig(root: Path):
    folder = root / "progress"
    try:
        sub = tuple((p.name, _stat_sig(p)) for p in sorted(folder.glob("*.md"))) if folder.is_dir() else None
    except OSError:
        sub = None
    return _stat_sig(root / "PROGRESS.md"), sub


def read_progress(root):
    """Summarise PROGRESS.md (single task or index) and progress/*.md under ``root``."""
    root = Path(root)
    key = str(root)
    sig = _progress_sig(root)
    with _PROGRESS_LOCK:
        hit = _PROGRESS_CACHE.get(key)
        if hit and hit[0] == sig:
            return {"files": list(hit[1]["files"]), "tasks": [dict(item) for item in hit[1]["tasks"]]}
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
    result = {"files": files, "tasks": tasks}
    with _PROGRESS_LOCK:
        if len(_PROGRESS_CACHE) >= _PROGRESS_LIMIT:
            _PROGRESS_CACHE.clear()
        _PROGRESS_CACHE[key] = (sig, result)
    return {"files": list(result["files"]), "tasks": [dict(item) for item in result["tasks"]]}


def headline(progress):
    """Pick the task a board card should feature: the first unfinished one, else the last."""
    tasks = progress["tasks"]
    if not tasks:
        return None
    open_tasks = [task for task in tasks if task.get("status", "").split()[0:1] != ["done"]]
    return (open_tasks or tasks)[0 if open_tasks else -1]


def _git(root, *args):
    """Run a read-only Git command in ``root``; None when Git is missing, times out or fails."""
    try:
        return subprocess.run(
            ["git", "--no-optional-locks", "-C", str(root), *args], capture_output=True, timeout=GIT_TIMEOUT,
            encoding="utf-8", errors="replace", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"})
    except (OSError, subprocess.TimeoutExpired):
        return None


_UNTRACKED_CACHE = {}
_UNTRACKED_LOCK = threading.Lock()
_UNTRACKED_TTL = 20.0


def _stat_sig(path: Path):
    try:
        st = path.stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _untracked_sig(root: Path):
    return (
        _stat_sig(root / "PROGRESS.md"),
        _stat_sig(root / ".gitignore"),
        _stat_sig(root / ".git" / "index"),
        _stat_sig(root / ".git" / "info" / "exclude"),
    )


def progress_untracked(root):
    """True when ``root`` is in a Git repository whose PROGRESS.md is kept out of Git.

    That is: Git does not track PROGRESS.md and it either exists on disk or is ignored
    (.gitignore / .git/info/exclude). Non-Git folders, tracked progress files and any Git
    failure give False so prompt generation never breaks."""
    root = Path(root)
    if not root.is_dir():
        return False
    key = str(root)
    sig = _untracked_sig(root)
    now = time.monotonic()
    with _UNTRACKED_LOCK:
        hit = _UNTRACKED_CACHE.get(key)
        if hit and hit[0] == sig and now - hit[1] < _UNTRACKED_TTL:
            return hit[2]
    inside = _git(root, "rev-parse", "--is-inside-work-tree")
    if inside is None:
        return False
    if inside.returncode or inside.stdout.strip() != "true":
        result = False
    else:
        tracked = _git(root, "ls-files", "--", "PROGRESS.md")
        if tracked is None:
            return False
        if tracked.returncode or tracked.stdout.strip():
            result = False
        elif (root / "PROGRESS.md").is_file():
            result = True
        else:
            ignored = _git(root, "check-ignore", "-q", "--", "PROGRESS.md")
            if ignored is None:
                return False
            result = ignored.returncode == 0
    with _UNTRACKED_LOCK:
        _UNTRACKED_CACHE[key] = (sig, time.monotonic(), result)
    return result
