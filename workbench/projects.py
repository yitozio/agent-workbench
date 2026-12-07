"""Project registry, todos and read-only status collection for the agent workbench."""

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from html import unescape
from pathlib import Path

from core.models import CHINA
from .folder import read_note, read_todos, write_note, write_todos
from .progress import headline, read_progress, read_text
from .tasks import list_tasks

# No built-in folders: each user adds their own from 「来源目录」 (saved as project_sources in config.json).
DEFAULT_SOURCES = []
STATES = {"active": "活动", "dormant": "休眠", "archived": "存档"}
# Built-in states keep their meaning (活动 drives 今天 and the board default, new folders start as
# 休眠, 存档 is left out of Agent tasks); they can be renamed and recoloured but not removed.
DEFAULT_STATES = [
    {"key": "active", "label": "活动", "color": "#30b158", "builtin": True},
    {"key": "dormant", "label": "休眠", "color": "#8e8e93", "builtin": True},
    {"key": "archived", "label": "存档", "color": "#5856d6", "builtin": True},
]
STATE_KEY = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
STATE_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")
TODO_STATES = ("open", "done")
AGENT_ROLES = {"planner": "规划者", "executor": "执行者"}
AGENT_TOOLS = {"codex": "Codex", "claude": "Claude", "other": "其他"}
SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'dormant', note TEXT NOT NULL DEFAULT '',
    first_seen TEXT NOT NULL, missing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS project_todos (
    id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL, done_at TEXT
);
CREATE INDEX IF NOT EXISTS project_todo_project ON project_todos(project_id, status);
CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL, tool TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '[]'
);
"""
GIT_TIMEOUT = 8
LAYOUT_SORTS = ("auto", "manual")
LAYOUT_GROUPS = ("none", "source")
BAD_NAME_CHARS = set('<>:"/\\|?*')
RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL", *(f"COM{n}" for n in range(1, 10)), *(f"LPT{n}" for n in range(1, 10))}


def now():
    return datetime.now(CHINA).isoformat(timespec="seconds")


def project_id(path):
    return hashlib.sha1(os.path.normcase(str(Path(path))).encode("utf-8")).hexdigest()[:16]


def with_note(row):
    """Folder note wins; the database copy is only used while the folder is unreachable."""
    project = dict(row)
    if not project["missing"] and project.get("folder_synced"):
        note = read_note(project["path"])
        project["note"] = note if note is not None else ""
    return project


def states_from(raw):
    """Configured project states in display order, always including the three built-in ones."""
    defaults = {state["key"]: state for state in DEFAULT_STATES}
    states, seen = [], set()
    for entry in raw if isinstance(raw, list) else []:
        if not isinstance(entry, dict) or not STATE_KEY.match(str(entry.get("key", ""))) or entry["key"] in seen:
            continue
        base = defaults.get(entry["key"], {})
        label = " ".join(str(entry.get("label") or "").split()) or base.get("label") or entry["key"]
        color = entry.get("color") if STATE_COLOR.match(str(entry.get("color", ""))) else base.get("color", "#8e8e93")
        states.append({"key": entry["key"], "label": label, "color": color.lower(), "builtin": entry["key"] in defaults})
        seen.add(entry["key"])
    states.extend(dict(state) for state in DEFAULT_STATES if state["key"] not in seen)
    return states


def sources_from(raw):
    if raw is None:
        return DEFAULT_SOURCES
    if not isinstance(raw, list) or any(
        not isinstance(entry, dict) or not isinstance(entry.get("path"), str) or not entry["path"]
        for entry in raw
    ):
        raise ValueError("project_sources 必须是含 path 的对象数组")
    return [{"path": entry["path"], "label": entry.get("label") or Path(entry["path"]).name} for entry in raw]


class Registry:
    def __init__(self, path, sources, config_path=None):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.sources = sources
        self.config_path = Path(config_path) if config_path else None
        self.states = states_from(self.config().get("project_states"))
        self.extra_paths = self.config().get("project_extra_paths", [])
        # Serialises read-modify-write of the per-project files in .workbench/.
        self.files = threading.RLock()
        with self.transaction() as db:
            db.executescript(SCHEMA)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(projects)")}
            for column in ("state_changed", "discovery_dismissed"):
                if column not in columns:
                    db.execute(f"ALTER TABLE projects ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0")
            if "folder_synced" not in columns:
                # 0 until the project's database-only note and todos were written into its folder.
                db.execute("ALTER TABLE projects ADD COLUMN folder_synced INTEGER NOT NULL DEFAULT 0")

    @contextmanager
    def transaction(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def scan(self):
        """Register new first-level folders as dormant and flag registered ones that vanished."""
        with self.files:
            return self._scan()

    def _scan(self):
        found = {}
        for source in self.sources:
            root = Path(source["path"])
            try:
                entries = sorted(root.iterdir(), key=lambda entry: entry.name.lower())
            except OSError:
                continue
            for entry in entries:
                if entry.name.startswith(".") or not entry.is_dir():
                    continue
                found[project_id(entry)] = (str(entry), entry.name, source["label"])
        individual = {project_id(path) for path in self.extra_paths}
        for raw in self.extra_paths:
            entry = Path(raw)
            if entry.is_dir():
                found.setdefault(project_id(entry), (str(entry), entry.name, "单独登记"))
        scanned_labels = {source["label"] for source in self.sources if Path(source["path"]).is_dir()}
        discovered = []
        with self.transaction() as db:
            db.execute("BEGIN IMMEDIATE")
            known = {row["id"]: row for row in db.execute("SELECT id, source FROM projects")}
            for identifier, (path, name, label) in found.items():
                if identifier in known:
                    db.execute("UPDATE projects SET missing = 0, path = ?, name = ?, source = ? WHERE id = ?",
                               (path, name, label, identifier))
                else:
                    discovered.append({"id": identifier, "name": name,
                                       "status": "active" if identifier in individual else "dormant"})
                    db.execute("INSERT INTO projects (id, path, name, source, first_seen, status) "
                               "VALUES (?, ?, ?, ?, ?, ?)",
                               (identifier, path, name, label, now(), "active" if identifier in individual else "dormant"))
            for identifier, row in known.items():
                if identifier not in found and (row["source"] in scanned_labels or identifier in individual):
                    db.execute("UPDATE projects SET missing = 1 WHERE id = ?", (identifier,))
        self.sync()
        return discovered

    def new_project_notices(self):
        return [{"id": project["id"], "name": project["name"]} for project in self.projects("dormant")
                if project["is_new"] and not project["missing"] and not project["discovery_dismissed"]]

    def dismiss_discoveries(self, ids):
        with self.transaction() as db:
            db.executemany("UPDATE projects SET discovery_dismissed = 1 WHERE id = ?", [(key,) for key in ids])

    def activate_discoveries(self, ids):
        with self.transaction() as db:
            db.execute("BEGIN IMMEDIATE")
            eligible = set()
            for key in ids:
                project = self.project(db, key)
                if project["status"] == "dormant" and not project["state_changed"] and not project["missing"]:
                    eligible.add(key)
            db.executemany("UPDATE projects SET status = 'active', state_changed = 1 WHERE id = ?",
                           [(key,) for key in eligible])
        return sorted(eligible)

    def in_sources(self, path):
        """Whether a project folder sits directly in one of the configured source folders."""
        if project_id(path) in {project_id(extra) for extra in self.extra_paths}:
            return True
        parent = os.path.normcase(str(Path(path).parent))
        return any(parent == os.path.normcase(str(Path(source["path"]))) for source in self.sources)

    def config(self):
        if self.config_path is None or not self.config_path.exists():
            return {}
        try:
            raw = json.loads(self.config_path.read_text(encoding="utf-8-sig"))
        except ValueError as error:
            raise ValueError(f"config.json 格式有误：{error}") from error
        return raw if isinstance(raw, dict) else {}

    def write_config(self, key, value):
        """Set one key of config.json, keeping every other setting as it is."""
        if self.config_path is None:
            raise ValueError("没有可写入的 config.json")
        with self.files:
            raw = self.config()
            raw[key] = value
            temporary = self.config_path.with_name(self.config_path.name + ".tmp")
            temporary.write_text(json.dumps(raw, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(temporary, self.config_path)

    def state_keys(self):
        return [state["key"] for state in self.states]

    def set_states(self, states, *, move_to="dormant"):
        """Replace the state list (saved to config.json). Projects in a removed state move to ``move_to``."""
        keys = {state["key"] for state in self.states}
        clean, labels, used = [], set(), set()
        for entry in states:
            key = str(entry.get("key") or "").strip()
            if key and key not in keys:
                raise ValueError("未知的状态")
            if not key:
                number = 1
                while f"s{number}" in keys | used:
                    number += 1
                key = f"s{number}"
            label = " ".join(str(entry.get("label") or "").split())
            if not label:
                raise ValueError("状态名称不能为空")
            if label in labels:
                raise ValueError(f"状态名称「{label}」重复了")
            color = str(entry.get("color") or "")
            if not STATE_COLOR.match(color):
                raise ValueError("颜色格式应为 #RRGGBB")
            if key in used:
                raise ValueError("状态重复")
            labels.add(label)
            used.add(key)
            clean.append({"key": key, "label": label, "color": color.lower()})
        missing = [state["label"] for state in DEFAULT_STATES if state["key"] not in used]
        if missing:
            raise ValueError("内置状态「" + "、".join(missing) + "」不能删除，可以改名和改颜色")
        removed = keys - used
        if removed and move_to not in used:
            raise ValueError("请选择被删除状态的项目要改成的状态")
        self.write_config("project_states", clean)
        if removed:
            with self.transaction() as db:
                db.executemany("UPDATE projects SET status = ? WHERE status = ?", [(move_to, key) for key in removed])
        self.states = states_from(clean)
        return self.states

    def set_sources(self, sources):
        """Replace the source folders (saved to config.json). Removing one only stops scanning it:
        nothing on disk is touched, and its projects' state comes back if it is added again."""
        if self.config_path is None:
            raise ValueError("没有可写入的 config.json")
        current = {os.path.normcase(str(Path(source["path"]))) for source in self.sources}
        clean, paths, labels = [], set(), set()
        for source in sources:
            raw = str(source.get("path") or "").strip().strip('"')
            if not raw:
                raise ValueError("请填写来源目录的路径")
            path = Path(raw)
            if not path.is_absolute():
                raise ValueError(f"请填写完整路径：{raw}")
            key = os.path.normcase(str(path))
            if key in paths:
                raise ValueError(f"来源目录重复：{path}")
            if key not in current and not path.is_dir():
                raise ValueError(f"目录不存在或无法访问：{path}")
            label = " ".join(str(source.get("label") or "").split()) or path.name or str(path)
            if label in labels:
                raise ValueError(f"别名「{label}」重复了，请换一个")
            paths.add(key)
            labels.add(label)
            clean.append({"path": str(path), "label": label})
        self.write_config("project_sources", clean)
        self.sources = clean
        self.scan()
        return clean

    def set_extra_paths(self, paths):
        clean = []
        ids = set()
        previous = {project_id(path) for path in self.extra_paths}
        for raw in paths:
            path = Path(raw.strip().strip('"'))
            if not path.is_absolute():
                raise ValueError("请填写项目目录的完整路径")
            path = path.resolve()
            identifier = project_id(path)
            if identifier in ids:
                raise ValueError("项目目录重复")
            if identifier not in previous and not path.is_dir():
                raise ValueError("项目目录不存在或无法访问")
            ids.add(identifier)
            clean.append(str(path))
        with self.files:
            self.write_config("project_extra_paths", clean)
            self.extra_paths = clean
            self.scan()
        return clean

    def projects(self, status=None):
        self.sync()
        with self.transaction() as db:
            rows = db.execute(
                "SELECT p.*, (SELECT COUNT(*) FROM project_todos t WHERE t.project_id = p.id"
                " AND t.status = 'open') AS open_todos FROM projects p"
                + (" WHERE p.status = ?" if status else "") + " ORDER BY p.source, lower(p.name)",
                (status,) if status else (),
            )
            cutoff = (datetime.now(CHINA) - timedelta(days=7)).isoformat(timespec="seconds")
            return [dict(with_note(row), is_new=not row["state_changed"] and row["status"] == "dormant"
                         and row["first_seen"] >= cutoff) for row in rows if self.in_sources(row["path"])]

    def project(self, db, identifier):
        row = db.execute("SELECT * FROM projects WHERE id = ?", (identifier,)).fetchone()
        if row is None or not self.in_sources(row["path"]):
            raise KeyError("找不到项目")
        return with_note(row)

    def update(self, ids, *, status=None, note=None):
        if status is not None and status not in self.state_keys():
            raise ValueError("未知的项目状态")
        with self.transaction() as db:
            for identifier in ids:
                self.project(db, identifier)
                if status is not None:
                    db.execute("UPDATE projects SET status = ?, state_changed = 1 WHERE id = ?", (status, identifier))
                if note is not None:
                    self.sync_project(db, identifier)
                    project = self.project(db, identifier)
                    if project["missing"]:
                        raise ValueError("项目目录不存在，备注无法写入目录")
                    write_note(project["path"], note.strip())
                    # Mirror kept so the note still shows if the folder later goes missing.
                    db.execute("UPDATE projects SET note = ? WHERE id = ?", (note.strip(), identifier))
        return self.projects()

    def rename_plan(self, identifier, name, *, protected=()):
        """Check a folder rename and describe it; raises ValueError for anything that would fail."""
        name = name.strip()
        if not name:
            raise ValueError("请填写新名称")
        if any(char in BAD_NAME_CHARS or ord(char) < 32 for char in name) or name in {".", ".."}:
            raise ValueError('名称不能包含 < > : " / \\ | ? * 等字符')
        if name.endswith((".", " ")):
            raise ValueError("名称不能以句点或空格结尾")
        if name.split(".")[0].upper() in RESERVED_NAMES:
            raise ValueError(f"「{name}」是 Windows 保留名称，不能用作文件夹名")
        if name.startswith("."):
            raise ValueError("以句点开头的文件夹不会被工作台扫描，请换个名称")
        old = self._project_folder(identifier)
        if self._source_label(old) is None:
            raise ValueError("只能重命名来源目录下的一级项目文件夹")
        if name == old.name:
            raise ValueError("新名称与原名称相同")
        return self._relocation_plan(identifier, old, old.with_name(name), protected,
                                     allow_case_change=True)

    def _source_label(self, path):
        parent = project_id(path.parent)
        return next((source["label"] for source in reversed(self.sources)
                     if project_id(source["path"]) == parent), None)

    def _project_folder(self, identifier):
        with self.transaction() as db:
            project = self.project(db, identifier)
        old = Path(project["path"])
        if project["missing"] or not old.is_dir():
            raise ValueError("项目目录不存在或无法访问，无法移动")
        return old

    def _relocation_plan(self, identifier, old, new, protected, *, allow_case_change=False):
        for path in protected:
            if Path(path).resolve().is_relative_to(old.resolve()):
                raise ValueError("工作台程序本身位于这个目录中，运行时不能移动它")
        case_only = (allow_case_change and new.name.lower() == old.name.lower()
                     and new.exists() and os.path.samefile(new, old))
        if os.path.lexists(new) and not case_only:
            raise ValueError(f"目标已存在「{new.name}」，请换个路径")
        source = self._source_label(new)
        if source is None and project_id(new) not in {project_id(path) for path in self.extra_paths}:
            raise ValueError("目标必须是来源目录下的一级项目文件夹，或已单独登记的路径")
        if not new.parent.is_dir() or (new.name.startswith(".") and source is not None):
            raise ValueError("目标父目录不存在，或目标名称不会被工作台扫描")
        new_id = project_id(new)
        with self.transaction() as db:
            stale = db.execute("SELECT id, missing FROM projects WHERE id = ?", (new_id,)).fetchone()
            if stale and stale["id"] != identifier:
                todos = db.execute("SELECT COUNT(*) FROM project_todos WHERE project_id = ?", (new_id,)).fetchone()[0]
                if not stale["missing"] or todos:
                    raise ValueError(f"工作台里已有同名项目「{new.name}」的旧记录（含 {todos} 条待办），请换个名称")
        dot_git = old / ".git"
        repo = None
        if dot_git.exists():
            info = git_info(old) or {}
            worktrees = dot_git / "worktrees"
            repo = {**info, "linked_worktree": dot_git.is_file(),
                    "has_worktrees": worktrees.is_dir() and any(worktrees.iterdir())}
        return {"id": identifier, "new_id": new_id, "old_name": old.name, "name": new.name,
                "old_path": str(old), "new_path": str(new), "git": repo,
                "tasks": len(list((old / ".workbench" / "tasks").glob("*.md")))
                if (old / ".workbench" / "tasks").is_dir() else 0}

    def rename(self, identifier, name, *, protected=(), move=os.rename):
        """Rename a project within its existing source."""
        with self.files:
            plan = self.rename_plan(identifier, name, protected=protected)
            return self._move_project(plan, move, keep_registration=True)

    def relocate(self, identifier, new_path, *, protected=(), move=shutil.move):
        """Move a project to a configured destination and preserve its registry data."""
        with self.files:
            old = self._project_folder(identifier)
            new = Path(os.path.abspath(new_path))
            plan = self._relocation_plan(identifier, old, new, protected)
            return self._move_project(plan, move)

    def _move_project(self, plan, move, *, keep_registration=False):
        old, new = Path(plan["old_path"]), Path(plan["new_path"])
        source = self._source_label(new)
        try:
            move(old, new)
        except PermissionError as error:
            raise ValueError("目录正被占用（可能有 VS Code、终端、资源管理器或其他程序打开了其中的文件），"
                             "请关闭后重试") from error
        except OSError as error:
            raise ValueError(f"重命名失败：{error.strerror or error}") from error
        old_id, new_id = plan["id"], plan["new_id"]
        try:
            with self.transaction() as db:
                if new_id != old_id:
                    db.execute("DELETE FROM projects WHERE id = ?", (new_id,))
                    db.execute("UPDATE projects SET id = ? WHERE id = ?", (new_id, old_id))
                    db.execute("UPDATE project_todos SET project_id = ? WHERE project_id = ?", (new_id, old_id))
                    for row in db.execute("SELECT id, scope FROM agents").fetchall():
                        scope = json.loads(row["scope"])
                        if old_id in scope:
                            scope = sorted({new_id if entry == old_id else entry for entry in scope})
                            db.execute("UPDATE agents SET scope = ? WHERE id = ?", (json.dumps(scope), row["id"]))
                db.execute("UPDATE projects SET path = ?, name = ?, source = ?, missing = 0 WHERE id = ?",
                           (str(new), new.name, source or "单独登记", new_id))
        except Exception:
            move(new, old)
            raise
        warnings = []
        if any(project_id(entry) == old_id for entry in self.extra_paths):
            paths = []
            for entry in self.extra_paths:
                if project_id(entry) == old_id:
                    if keep_registration or (source is None and not any(
                        project_id(path) == new_id for path in self.extra_paths
                    )):
                        paths.append(str(new))
                else:
                    paths.append(entry)
            self.write_config("project_extra_paths", paths)
            self.extra_paths = paths
        layout = self.layout()
        key = os.path.normcase(str(old))
        if any(os.path.normcase(entry) == key for entry in layout["order"]):
            self.save_layout(order=[str(new) if os.path.normcase(entry) == key else entry
                                    for entry in layout["order"]])
        repo = plan["git"] or {}
        if (repo.get("linked_worktree") or repo.get("has_worktrees")) and git(new, "worktree", "repair") is None:
            warnings.append("git worktree 链接修复失败，请在新目录运行 git worktree repair")
        with self.transaction() as db:
            project = self.project(db, new_id)
        return {"project": project, "old_id": old_id, "warnings": warnings}

    def sync(self, ids=None):
        """Mirror every reachable project's .workbench files into the database."""
        with self.files, self.transaction() as db:
            rows = db.execute("SELECT id, path FROM projects WHERE missing = 0").fetchall()
            for row in rows:
                if (ids is None or row["id"] in ids) and self.in_sources(row["path"]):
                    self.sync_project(db, row["id"])

    def sync_project(self, db, identifier):
        """Read the project's todos.md into the database (the folder wins) and return its items.

        The first time a project is reached, notes and todos that lived only in the database are
        written into the folder. Items typed by hand get an id and timestamps written back.
        """
        with self.files:
            project = dict(db.execute("SELECT * FROM projects WHERE id = ?", (identifier,)).fetchone() or {})
            if not project:
                raise KeyError("找不到项目")
            path = Path(project["path"])
            if project["missing"] or not path.is_dir():
                return None
            if not project["folder_synced"]:
                old = [dict(row) for row in db.execute(
                    "SELECT * FROM project_todos WHERE project_id = ? ORDER BY id", (identifier,))]
                try:
                    if old and read_todos(path) is None:
                        write_todos(path, old)
                    if project["note"] and read_note(path) is None:
                        write_note(path, project["note"])
                except ValueError:
                    return None
                db.execute("UPDATE projects SET folder_synced = 1 WHERE id = ?", (identifier,))
            items = read_todos(path) or []
            others = {row[0] for row in db.execute(
                "SELECT id FROM project_todos WHERE project_id != ?", (identifier,))}
            highest = db.execute("SELECT COALESCE(MAX(id), 0) FROM project_todos").fetchone()[0]
            highest = max([highest, *(item["id"] or 0 for item in items)])
            seen, changed = set(), False
            for item in items:
                if item["id"] is None or item["id"] in seen or item["id"] in others:
                    highest += 1
                    item["id"] = highest
                    changed = True
                seen.add(item["id"])
                if not item["created_at"]:
                    item["created_at"] = now()
                    changed = True
                if item["status"] == "done" and not item["done_at"]:
                    item["done_at"] = now()
                    changed = True
                elif item["status"] == "open" and item["done_at"]:
                    item["done_at"] = None
                    changed = True
            if changed:
                try:
                    write_todos(path, items)
                except ValueError:
                    pass
            db.execute("DELETE FROM project_todos WHERE project_id = ?", (identifier,))
            db.executemany(
                "INSERT INTO project_todos (id, project_id, title, notes, status, created_at, done_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                [(item["id"], identifier, item["title"], item["notes"], item["status"], item["created_at"],
                  item["done_at"]) for item in items])
            return items

    @property
    def layout_path(self):
        return self.path.parent / "board-layout.json"

    def layout(self):
        """Board ordering kept as a plain JSON file next to the database: sort, group, project paths."""
        try:
            raw = json.loads(self.layout_path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            raw = {}
        if not isinstance(raw, dict):
            raw = {}
        order = raw.get("order")
        groups = raw.get("group_order")
        return {"sort": raw.get("sort") if raw.get("sort") in LAYOUT_SORTS else "auto",
                "group": raw.get("group") if raw.get("group") in LAYOUT_GROUPS else "none",
                "order": [entry for entry in order if isinstance(entry, str)] if isinstance(order, list) else [],
                # Source folder paths in the order the board shows its groups; empty means config order.
                "group_order": [entry for entry in groups if isinstance(entry, str)] if isinstance(groups, list) else []}

    def save_layout(self, *, sort=None, group=None, order=None, group_order=None):
        with self.files:
            layout = self.layout()
            if sort is not None:
                if sort not in LAYOUT_SORTS:
                    raise ValueError("未知的排序方式")
                layout["sort"] = sort
            if group is not None:
                if group not in LAYOUT_GROUPS:
                    raise ValueError("未知的分组方式")
                layout["group"] = group
            if order is not None:
                seen = set()
                layout["order"] = [entry for entry in order if not (entry in seen or seen.add(entry))]
            if group_order is not None:
                seen = set()
                layout["group_order"] = [entry for entry in group_order if not (entry in seen or seen.add(entry))]
            temporary = self.layout_path.with_name(self.layout_path.name + ".tmp")
            temporary.write_text(json.dumps(layout, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.replace(temporary, self.layout_path)
            return layout

    def todos(self, project=None, status=None):
        self.sync(None if project is None else {project})
        clauses, params = [], []
        if project:
            clauses.append("t.project_id = ?")
            params.append(project)
        if status:
            clauses.append("t.status = ?")
            params.append(status)
        where = " WHERE " + " AND ".join(clauses) if clauses else ""
        with self.transaction() as db:
            rows = db.execute(
                "SELECT t.*, p.name AS project_name, p.status AS project_status, p.path AS project_path"
                " FROM project_todos t JOIN projects p ON p.id = t.project_id" + where +
                " ORDER BY t.status = 'done', t.id", params)
            return [dict(row) for row in rows if self.in_sources(row["project_path"])]

    def todo(self, db, identifier):
        row = db.execute("SELECT * FROM project_todos WHERE id = ?", (identifier,)).fetchone()
        if row is None:
            raise KeyError("找不到项目待办")
        return dict(row)

    @contextmanager
    def todo_file(self, project):
        """Yield the project's current todo items; whatever the block leaves in the list is written back."""
        with self.files, self.transaction() as db:
            self.project(db, project)
            items = self.sync_project(db, project)
            if items is None:
                raise ValueError("项目目录不存在或无法访问，待办无法写入目录")
            yield items
            write_todos(self.project(db, project)["path"], items)
            self.sync_project(db, project)

    def owner(self, identifier):
        """The project a todo belongs to, re-reading that project's file first."""
        with self.transaction() as db:
            project = self.todo(db, identifier)["project_id"]
        self.sync({project})
        with self.transaction() as db:
            return self.todo(db, identifier)["project_id"]

    def add_todo(self, project, title, notes="", *, status="open", transform_notes=None):
        title = " ".join(title.split())
        if not title:
            raise ValueError("请填写待办内容")
        with self.todo_file(project) as items, self.transaction() as db:
            highest = db.execute("SELECT COALESCE(MAX(id), 0) FROM project_todos").fetchone()[0]
            identifier = max([highest, *(item["id"] for item in items)]) + 1
            if transform_notes is not None:
                notes = transform_notes(identifier, notes)
            created = now()
            items.append({"id": identifier, "title": title, "notes": notes.strip(), "status": status,
                          "created_at": created, "done_at": created if status == "done" else None})
        with self.transaction() as db:
            return self.todo(db, identifier)

    def edit_todo(self, identifier, *, title=None, notes=None, status=None):
        if title is not None and not title.strip():
            raise ValueError("请填写待办内容")
        if status is not None and status not in TODO_STATES:
            raise ValueError("未知的待办状态")
        with self.todo_file(self.owner(identifier)) as items:
            current = next((item for item in items if item["id"] == identifier), None)
            if current is None:
                raise KeyError("找不到项目待办")
            if title is not None:
                current["title"] = " ".join(title.split())
            if notes is not None:
                current["notes"] = notes.strip()
            if status is not None:
                if status != current["status"]:
                    current["done_at"] = now() if status == "done" else None
                current["status"] = status
        with self.transaction() as db:
            return self.todo(db, identifier)

    def agents(self):
        with self.transaction() as db:
            return [{**dict(row), "scope": json.loads(row["scope"])} for row in db.execute("SELECT * FROM agents ORDER BY role, name")]

    def agent(self, identifier):
        for agent in self.agents():
            if agent["id"] == identifier:
                return agent
        raise KeyError("找不到这个 Agent")

    def save_agent(self, *, name, role, tool, scope, identifier=None):
        name = " ".join(name.split())
        if not name:
            raise ValueError("请填写 Agent 名称")
        if role not in AGENT_ROLES or tool not in AGENT_TOOLS:
            raise ValueError("未知的角色或工具")
        with self.transaction() as db:
            for project in scope:
                self.project(db, project)
            duplicate = db.execute("SELECT id FROM agents WHERE name = ? AND id IS NOT ?", (name, identifier)).fetchone()
            if duplicate:
                raise ValueError("已有同名 Agent")
            values = (name, role, tool, json.dumps(sorted(set(scope))))
            if identifier is None:
                identifier = db.execute("INSERT INTO agents (name, role, tool, scope) VALUES (?, ?, ?, ?)", values).lastrowid
            elif db.execute("UPDATE agents SET name = ?, role = ?, tool = ?, scope = ? WHERE id = ?",
                            (*values, identifier)).rowcount == 0:
                raise KeyError("找不到这个 Agent")
        return self.agent(identifier)

    def delete_agent(self, identifier):
        with self.transaction() as db:
            if db.execute("DELETE FROM agents WHERE id = ?", (identifier,)).rowcount == 0:
                raise KeyError("找不到这个 Agent")

    def delete_todo(self, identifier):
        with self.todo_file(self.owner(identifier)) as items:
            if not any(item["id"] == identifier for item in items):
                raise KeyError("找不到项目待办")
            items[:] = [item for item in items if item["id"] != identifier]

def git(path, *args):
    try:
        result = subprocess.run(
            ["git", "--no-optional-locks", "-C", str(path), *args], capture_output=True,
            timeout=GIT_TIMEOUT, encoding="utf-8", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"},
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout if result.returncode == 0 else None


def git_info(path):
    path = Path(path)
    if not (path / ".git").exists():
        return None
    status = git(path, "status", "--porcelain=v1", "--branch", "--untracked-files=normal")
    if status is None:
        return {"error": "无法读取 git 状态"}
    lines = status.splitlines()
    head = lines[0][3:] if lines and lines[0].startswith("## ") else ""
    branch = head.split("...")[0].replace("No commits yet on ", "")
    ahead = behind = 0
    if "[" in head:
        for part in head[head.index("[") + 1:head.rindex("]")].split(","):
            word, _, count = part.strip().partition(" ")
            if word == "ahead":
                ahead = int(count)
            elif word == "behind":
                behind = int(count)
    last = git(path, "log", "-1", "--format=%cI%x09%s")
    commit_at, _, subject = (last or "").strip().partition("\t")
    return {"branch": branch, "changes": len(lines) - 1 if lines else 0, "ahead": ahead,
            "behind": behind, "last_commit_at": commit_at, "last_commit": subject}


def modified_at(path):
    """Latest mtime among the folder and its direct children (cheap, read-only)."""
    latest = 0.0
    try:
        latest = os.stat(path).st_mtime
        with os.scandir(path) as entries:
            for entry in entries:
                if entry.name == ".git":
                    continue
                try:
                    latest = max(latest, entry.stat(follow_symlinks=False).st_mtime)
                except OSError:
                    continue
    except OSError:
        return ""
    return datetime.fromtimestamp(latest, timezone.utc).astimezone(CHINA).isoformat(timespec="seconds")


def readme_description(root):
    try:
        candidates = {path.name.casefold(): path for path in sorted(root.iterdir())
                      if path.name.casefold() in {"readme", "readme.md"}}
        readme = candidates.get("readme.md") or candidates.get("readme")
        if readme is not None and readme.is_file():
            info = readme.stat()
            return readme_paragraph(readme, info.st_mtime_ns, info.st_size)
    except OSError:
        pass
    return ""


@lru_cache(maxsize=256)
def readme_paragraph(path, mtime_ns, size):
    """Read the first prose paragraph after the README title."""
    content = re.sub(r"<!--.*?(?:-->|$)", "", read_text(path) or "", flags=re.S)
    title_seen, fence, paragraph = False, "", []
    for raw in content.splitlines():
        line = raw.strip()
        fence_start = re.match(r"^(\x60{3,}|~{3,})", line)
        if fence_start and (not fence or fence_start[1].startswith(fence)):
            if paragraph:
                break
            fence = "" if fence else fence_start[1]
            continue
        if fence:
            continue
        if not title_seen:
            title_seen = bool(re.match(r"^#\s+\S", line))
            continue
        line = re.sub(r"\[!\[[^]]*\]\([^)]*\)\](?:\([^)]*\)|\[[^]]*\])", "", line)
        line = re.sub(r"!\[[^]]*\](?:\([^)]*\)|\[[^]]*\])", "", line)
        line = re.sub(r"<(?:img|source)\b[^>]*>", "", line, flags=re.I)
        if not line.strip() or re.match(r"^(?:[>#|]|[-*+]\s|\d+[.)]\s)", line):
            if paragraph:
                break
            continue
        line = re.sub(r"\[([^]]+)\](?:\([^)]*\)|\[[^]]*\])", r"\1", line)
        line = re.sub(r"<[^>]+>", "", line)
        line = re.sub(r"(\*\*|__|~~|\*|_|\x60)(.+?)\1", r"\2", line)
        line = unescape(line).strip()
        if line:
            paragraph.append(line)
    return " ".join(paragraph)


def details(project):
    path = Path(project["path"])
    if project["missing"] or not path.is_dir():
        return {**project, "available": False, "progress": {"files": [], "tasks": []},
                "featured": None, "git": None, "modified_at": "",
                "description": "", "description_full": ""}
    progress = read_progress(path)
    description = readme_description(path)
    return {**project, "available": True, "progress": progress, "featured": headline(progress),
            "git": git_info(path), "modified_at": modified_at(path),
            "description": description[:120], "description_full": description}


def open_folder(path, app, *, run=subprocess.Popen, which=shutil.which):
    """Open a registered project folder in VS Code or Windows Explorer (registry paths only)."""
    path = Path(path)
    if not path.is_dir():
        raise ValueError("目录不存在或无法访问")
    options = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0), "close_fds": True}
    if app == "code":
        virtual_env = os.environ.get("VIRTUAL_ENV")
        environment = {
            key: value for key, value in os.environ.items()
            if key.upper() not in {"VIRTUAL_ENV", "VIRTUAL_ENV_PROMPT", "PYTHONHOME",
                                   "PYTHONPATH", "PYTHONIOENCODING", "PYTHONEXECUTABLE"}
            and not key.upper().startswith(("UV_", "GIT_"))
        }
        if virtual_env and "PATH" in environment:
            root = Path(os.path.normcase(virtual_env)).resolve()
            environment["PATH"] = os.pathsep.join(
                entry for entry in environment["PATH"].split(os.pathsep)
                if not Path(os.path.normcase(entry.strip('"'))).resolve().is_relative_to(root)
            )
        code = which("code")
        if not code:
            raise ValueError("找不到 VS Code 的 code 命令，请在 VS Code 中安装到 PATH")
        run([code, str(path.resolve())], env=environment, **options)
    else:
        run(["explorer.exe", str(path)], **options)


# Files that would run code when opened: show them in Explorer instead of starting them.
RUNNABLE_SUFFIXES = {".exe", ".com", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".wsf", ".wsh",
                     ".js", ".jse", ".msi", ".msp", ".lnk", ".scr", ".pif", ".hta", ".cpl", ".reg", ".jar",
                     ".py", ".pyw", ".sh", ".url", ".appref-ms"}


def open_path(path, *, run=subprocess.Popen, start=None):
    """Open a folder in Explorer, a document with its default program; runnable files are only selected."""
    path = Path(path)
    if path.is_dir():
        return open_folder(path, "explorer", run=run) or "folder"
    if not path.is_file():
        raise ValueError(f"找不到 {path}")
    options = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0), "close_fds": True}
    if path.suffix.lower() in RUNNABLE_SUFFIXES:
        run(["explorer.exe", "/select,", str(path)], **options)
        return "selected"
    (start or os.startfile)(str(path))
    return "file"


def last_activity(project):
    """Newest of the folder's direct-child mtimes and, for git repos, the last commit time."""
    path = Path(project["path"])
    if project["missing"] or not path.is_dir():
        return {**project, "last_activity": ""}
    stamps = [modified_at(path)]
    if (path / ".git").exists():
        stamps.append((git(path, "log", "-1", "--format=%cI") or "").strip())
    stamps = [datetime.fromisoformat(stamp).astimezone(CHINA) for stamp in stamps if stamp]
    return {**project, "last_activity": max(stamps).isoformat(timespec="seconds") if stamps else ""}


def with_activity(projects):
    with ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(last_activity, projects))


def board(registry, status="active"):
    from .release import summary as release_summary  # release → review_launch → projects

    projects = registry.projects(status)
    todos = registry.todos()
    by_project = {}
    for todo in todos:
        by_project.setdefault(todo["project_id"], []).append(todo)
    with ThreadPoolExecutor(max_workers=8) as pool:
        cards = list(pool.map(details, projects))
    for card in cards:
        card["todos"] = by_project.get(card["id"], [])
        card["tasks"] = list_tasks(card) if card["available"] else []
        card["release"] = release_summary(card, card["tasks"]) if card["available"] else None
    return cards
