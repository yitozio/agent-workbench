"""Project registry, todos and read-only status collection for the agent workbench."""

import hashlib
import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import threading
import time
from difflib import SequenceMatcher
from uuid import uuid4
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from html import unescape
from pathlib import Path

from core.models import CHINA
from .folder import (format_todos, read_note, read_schedule, read_todos,
                     write_note, write_schedule, write_todos)
from .progress import headline, read_progress, read_text
from .logs import logger
from .tasks import list_tasks, project_agent_lock

# No built-in folders: each user adds their own from 「来源目录」 (saved as project_sources in config.json).
DEFAULT_SOURCES = []
STATES = {"active": "活动", "dormant": "休眠", "archived": "存档"}
# Built-in states keep their meaning (活动 drives 今天 and the board default, new folders start as
# 休眠, 存档 is left out of Agent tasks); they can be renamed and recoloured but not removed.
DEFAULT_STATES = [
    {"key": "active", "label": "活动", "color": "#22c55e", "builtin": True},
    {"key": "dormant", "label": "休眠", "color": "#9ca3af", "builtin": True},
    {"key": "archived", "label": "存档", "color": "#6366f1", "builtin": True},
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
CREATE TABLE IF NOT EXISTS task_order (
    project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT NOT NULL,
    position INTEGER NOT NULL, PRIMARY KEY (project_id, task_id)
);
CREATE TABLE IF NOT EXISTS task_display_order (
    project_id TEXT NOT NULL, task_id TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY (project_id, task_id)
);
CREATE TABLE IF NOT EXISTS agents (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL, tool TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '[]'
);
"""
GIT_TIMEOUT = 8
LAYOUT_SORTS = ("auto", "manual")
LAYOUT_GROUPS = ("none", "source")
BAD_NAME_CHARS = set('<>:"/\\|?*')
NAME_PREFIX = re.compile(r"^(\d{4,8})(?=[_\-\s.])")
# Auto relink pairs only a candidate with at least this score that leads the runner-up by RELINK_LEAD.
RELINK_CONFIDENT = 50
RELINK_LEAD = 30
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


_WIN_RESERVED_NAMES = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})
_WIN_INVALID_CHARS = set('<>:"/\\|?*')


def validate_subproject_name(raw_name):
    if not isinstance(raw_name, str) or not raw_name:
        raise ValueError("请填写子项目名称")
    if raw_name.startswith("."):
        raise ValueError("子项目名称不能以「.」开头")
    if raw_name.endswith((" ", ".")):
        raise ValueError("子项目名称不能以空格或「.」结尾")
    if ".." in raw_name or "/" in raw_name or "\\" in raw_name:
        raise ValueError("子项目名称不能包含路径分隔符或「..」")
    if any(ord(ch) < 32 or ch in _WIN_INVALID_CHARS for ch in raw_name):
        raise ValueError('子项目名称不能包含控制字符或 <>:"/\\|?*')
    stem = raw_name.split(".", 1)[0].upper()
    if stem in _WIN_RESERVED_NAMES:
        raise ValueError(f"「{raw_name}」是系统保留名称，请换一个")
    return raw_name


def _clean_source_color(value):
    if value is None:
        return ""
    text = str(value).strip().lower()
    if not text:
        return ""
    if not STATE_COLOR.match(text):
        raise ValueError(f"来源背景色必须是 #rrggbb 格式：{value}")
    return text


def sources_from(raw):
    if raw is None:
        return DEFAULT_SOURCES
    if not isinstance(raw, list) or any(
        not isinstance(entry, dict) or not isinstance(entry.get("path"), str) or not entry["path"]
        for entry in raw
    ):
        raise ValueError("project_sources 必须是含 path 的对象数组")
    return [{"path": entry["path"], "label": entry.get("label") or Path(entry["path"]).name or entry["path"]}
            for entry in raw]


class Registry:
    def __init__(self, path, sources, config_path=None):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.sources = sources
        self.config_path = Path(config_path) if config_path else None
        self.states = states_from(self.config().get("project_states"))
        self.extra_paths = self.config().get("project_extra_paths", [])
        # Why a project's .workbench files could not be read on the last sync, by project id.
        self.sync_errors = {}
        # Serialises read-modify-write of the per-project files in .workbench/.
        self.files = threading.RLock()
        self._scan_lock = threading.Lock()
        self._last_scan = 0.0
        with self.transaction() as db:
            db.executescript(SCHEMA)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(projects)")}
            for column in ("state_changed", "discovery_dismissed"):
                if column not in columns:
                    db.execute(f"ALTER TABLE projects ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0")
            if "folder_synced" not in columns:
                # 0 until the project's database-only note and todos were written into its folder.
                db.execute("ALTER TABLE projects ADD COLUMN folder_synced INTEGER NOT NULL DEFAULT 0")
            for column in ("start", "end"):
                if column not in columns:
                    db.execute(f"ALTER TABLE projects ADD COLUMN {column} TEXT")
            if "git_root" not in columns:
                # First commit of the project's repository ("-" when not a repository), remembered so a
                # folder renamed outside the workbench can still be recognised after the old path is gone.
                db.execute("ALTER TABLE projects ADD COLUMN git_root TEXT NOT NULL DEFAULT ''")
        self.relink_undo = {}

    @contextmanager
    def transaction(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def ordered_tasks(self, project):
        with self.transaction() as db:
            rank = self._task_order(db, project["id"])
        return self._ordered_tasks(project, rank)

    def _task_order(self, db, project_id):
        return {row["task_id"]: row["position"] for row in db.execute(
            "SELECT task_id, position FROM task_order WHERE project_id=?", (project_id,)
        )}

    def _ordered_tasks(self, project, rank):
        tasks = sorted(list_tasks(project), key=lambda task: (rank.get(task["id"], float("inf")), task["id"]))
        pending = {task["id"]: task for task in tasks}
        remaining = {task["id"]: {dep["id"] for dep in task["dependencies"] if dep["id"] in pending}
                     for task in tasks}
        result = []
        while pending:
            identifier = next((key for key in pending if not remaining[key]), None)
            if identifier is None:
                # Preserve all tasks in legacy cyclic dependency data.
                result.extend(pending.values())
                break
            result.append(pending.pop(identifier))
            for key in pending:
                remaining[key].discard(identifier)
        return result

    def move_tasks(self, project, identifiers, target, after):
        with self.transaction() as db:
            db.execute("BEGIN IMMEDIATE")
            tasks = self._ordered_tasks(project, self._task_order(db, project["id"]))
            by_id = {task["id"]: task for task in tasks}
            moving = set(identifiers)
            if not moving or target in moving or target not in by_id or moving - by_id.keys():
                raise ValueError("任务已变化，请刷新后重试")
            anchor = by_id[target]
            if any(by_id[key]["archived"] != anchor["archived"] for key in moving):
                raise ValueError("已归档任务不能与未归档任务混排")
            ids = [task["id"] for task in tasks if task["id"] not in moving]
            index = ids.index(target) + int(after)
            ids[index:index] = [task["id"] for task in tasks if task["id"] in moving]
            self._save_task_order(db, project["id"], ids, by_id)
        return [by_id[identifier] for identifier in ids]

    @staticmethod
    def _save_task_order(db, project_id, ids, by_id):
        rank = {identifier: index for index, identifier in enumerate(ids)}
        for identifier in ids:
            for dep in by_id[identifier]["dependencies"]:
                if dep["id"] in rank and rank[identifier] <= rank[dep["id"]]:
                    raise ValueError(f"{identifier} 依赖 {dep['id']}，必须排在它之后")
        db.executemany(
            "INSERT INTO task_order(project_id, task_id, position) VALUES (?, ?, ?) "
            "ON CONFLICT(project_id, task_id) DO UPDATE SET position=excluded.position",
            [(project_id, identifier, index) for index, identifier in enumerate(ids)],
        )

    def task_display_order(self):
        with self.transaction() as db:
            return [(row["project_id"], row["task_id"]) for row in db.execute(
                "SELECT project_id, task_id FROM task_display_order ORDER BY position, project_id, task_id"
            )]

    def save_task_display_order(self, references):
        grouped = {}
        if len(references) < 2 or len(set(references)) != len(references):
            raise ValueError("任务已变化，请刷新后重试")
        for project_id, task_id in references:
            grouped.setdefault(project_id, []).append(task_id)
        statuses = set()
        with self.transaction() as db:
            db.execute("BEGIN IMMEDIATE")
            for project_id, order in grouped.items():
                project = self.project(db, project_id)
                tasks = self._ordered_tasks(project, self._task_order(db, project_id))
                by_id = {task["id"]: task for task in tasks}
                chosen = set(order)
                if chosen - by_id.keys():
                    raise ValueError("任务已变化，请刷新后重试")
                statuses.update((by_id[key]["status"], by_id[key]["archived"]) for key in chosen)
                replacement = iter(order)
                ids = [next(replacement) if key in chosen else key for key in by_id]
                self._save_task_order(db, project_id, ids, by_id)
            if len(statuses) != 1:
                raise ValueError("只能在同一状态内排序")
            old = [(row["project_id"], row["task_id"]) for row in db.execute(
                "SELECT project_id, task_id FROM task_display_order ORDER BY position, project_id, task_id"
            )]
            chosen = set(references)
            recorded = set(old)
            old.extend(ref for ref in references if ref not in recorded)
            replacement = iter(references)
            order = [next(replacement) if ref in chosen else ref for ref in old]
            db.executemany(
                "INSERT INTO task_display_order(project_id, task_id, position) VALUES (?, ?, ?) "
                "ON CONFLICT(project_id, task_id) DO UPDATE SET position=excluded.position",
                [(project_id, task_id, index) for index, (project_id, task_id) in enumerate(order)],
            )
        return order

    SCAN_THROTTLE_SECONDS = 30.0

    def scan(self, *, force=True, clock=time.monotonic):
        """Register new first-level folders as dormant and flag registered ones that vanished."""
        with self._scan_lock:
            if not force and self._last_scan and clock() - self._last_scan < self.SCAN_THROTTLE_SECONDS:
                return []
            with self.files:
                result = self._scan()
            self._last_scan = clock()
            return result

    def _scan(self):
        found = {}
        for source in self.sources:
            root = Path(source["path"])
            try:
                entries = sorted(root.iterdir(), key=lambda entry: entry.name.lower())
            except OSError:
                continue
            for entry in entries:
                try:
                    if entry.name.startswith(".") or not entry.is_dir():
                        continue
                except OSError as error:
                    logger.warning("扫描来源目录时跳过 %s：%s", entry, error)
                    continue
                found[project_id(entry)] = (str(entry), entry.name, source["label"])
        individual = {project_id(path) for path in self.extra_paths}
        for raw in self.extra_paths:
            entry = Path(raw)
            if entry.is_dir():
                found.setdefault(project_id(entry), (str(entry), entry.name, "独立项目"))
        scanned_labels = {source["label"] for source in self.sources if Path(source["path"]).is_dir()}
        discovered = []
        with self.transaction() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("UPDATE projects SET source = '独立项目' WHERE source = '单独登记'")
            known = {row["id"]: row for row in db.execute("SELECT id, source, path FROM projects")}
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
                # A source folder that is itself gone (renamed or moved) leaves its projects missing too.
                if identifier not in found and (row["source"] in scanned_labels or identifier in individual
                                                or not os.path.isdir(row["path"])):
                    db.execute("UPDATE projects SET missing = 1 WHERE id = ?", (identifier,))
        self.sync()
        return discovered

    def new_project_notices(self):
        return [{"id": project["id"], "name": project["name"]} for project in self.projects("dormant")
                if project["is_new"] and not project["missing"]]

    def dismiss_discoveries(self, ids):
        with self.transaction() as db:
            db.executemany("UPDATE projects SET discovery_dismissed = 1 WHERE id = ?", [(key,) for key in ids])

    def activate_discoveries(self, ids):
        with self.transaction() as db:
            db.execute("BEGIN IMMEDIATE")
            eligible = set()
            for key in ids:
                project = self.project(db, key)
                if (project["status"] == "dormant" and not project["state_changed"]
                        and not project["discovery_dismissed"] and not project["missing"]):
                    eligible.add(key)
            db.executemany("UPDATE projects SET status = 'active', state_changed = 1, discovery_dismissed = 1 WHERE id = ?",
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
            text = json.dumps(raw, ensure_ascii=False, indent=2) + "\n"
            temporary = self.config_path.with_name(self.config_path.name + ".tmp")
            try:
                temporary.write_text(text, encoding="utf-8")
                os.replace(temporary, self.config_path)
            except PermissionError as error:
                # Another program holds config.json open without delete sharing, so it cannot be
                # replaced; writing into the open file still works in that case.
                logger.warning("无法替换 %s（%s），改为直接写入", self.config_path, error)
                try:
                    with open(self.config_path, "r+", encoding="utf-8", newline="") as handle:
                        handle.write(text)
                        handle.truncate()
                except OSError as inner:
                    raise ValueError(f"config.json 被其他程序占用，无法保存：{inner.strerror or inner}。"
                                     "请关闭打开它的程序后重试") from inner
                temporary.unlink(missing_ok=True)
            except OSError as error:
                raise ValueError(f"无法写入 config.json：{error.strerror or error}") from error

    def file_manager(self):
        with self.files:
            saved = self.config().get("file_manager") or {}
            if not isinstance(saved, dict) or any(
                not isinstance(saved.get(field, ""), str) for field in ("path", "args")
            ):
                raise ValueError("文件管理器配置格式有误，请检查 config.json 中的 file_manager")
            return {field: saved.get(field, "") for field in ("path", "args")}

    def project_order_defaults(self, *, restore=False):
        with self.files:
            if not restore:
                self.write_config("default_project_order", {
                    "sources": [entry["path"] for entry in self.sources],
                    "states": self.state_keys(),
                })
                return
            saved = self.config().get("default_project_order") or {}

            def ordered(entries, keys, field):
                ranks = {key: index for index, key in enumerate(keys)}
                return sorted(entries, key=lambda entry: ranks.get(entry[field], len(ranks)))

            sources = sorted(self.sources, key=lambda source: (source["path"].casefold(), source["label"].casefold()))
            source_order = ordered(self.sources if "sources" in saved else sources, saved.get("sources", []), "path")
            state_order = ordered(self.states, saved.get("states", [state["key"] for state in DEFAULT_STATES]), "key")
            self.set_sources(source_order)
            self.set_states(state_order)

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
            return [dict(with_note(row), is_new=not row["state_changed"] and not row["discovery_dismissed"]
                         and row["status"] == "dormant" and row["first_seen"] >= cutoff, sync_error=self.sync_errors.get(row["id"]))
                    for row in rows if self.in_sources(row["path"])]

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
                    db.execute("UPDATE projects SET status = ?, state_changed = 1, discovery_dismissed = 1 WHERE id = ?",
                               (status, identifier))
                if note is not None:
                    self.sync_project(db, identifier)
                    project = self.project(db, identifier)
                    if project["missing"]:
                        raise ValueError("项目目录不存在，备注无法写入目录")
                    write_note(project["path"], note.strip())
                    # Mirror kept so the note still shows if the folder later goes missing.
                    db.execute("UPDATE projects SET note = ? WHERE id = ?", (note.strip(), identifier))
        return self.projects()

    def set_schedule(self, identifier, start, end):
        with self.files, self.transaction() as db:
            project = self.project(db, identifier)
            if project["missing"]:
                raise ValueError("项目目录不存在，无法保存项目日期")
            schedule = write_schedule(project["path"], start, end)
            db.execute("UPDATE projects SET start = :start, end = :end WHERE id = :id",
                       dict(schedule, id=identifier))
        return schedule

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
            raise ValueError("目标必须是来源目录下的一级项目文件夹，或已添加为独立项目的路径")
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
                self._migrate(db, old_id, new_id, new, source)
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

    @staticmethod
    def _migrate(db, old_id, new_id, new, source, *, merge=False):
        """Point the registration of ``old_id`` at folder ``new`` (id ``new_id``) inside ``db``'s transaction.

        Without ``merge`` a stale record for ``new_id`` is dropped (callers checked it holds nothing).
        With ``merge`` the record keeps the old project's state, note and first-seen time, and the todos
        of a record already registered for the new folder are moved over before that record is deleted.
        """
        if new_id != old_id:
            if merge:
                db.execute("UPDATE project_todos SET project_id = ? WHERE project_id = ?", (old_id, new_id))
            db.execute("DELETE FROM projects WHERE id = ?", (new_id,))
            db.execute("UPDATE projects SET id = ? WHERE id = ?", (new_id, old_id))
            db.execute("UPDATE project_todos SET project_id = ? WHERE project_id = ?", (new_id, old_id))
            for row in db.execute("SELECT id, scope FROM agents").fetchall():
                scope = json.loads(row["scope"])
                if old_id in scope:
                    scope = sorted({new_id if entry == old_id else entry for entry in scope})
                    db.execute("UPDATE agents SET scope = ? WHERE id = ?", (json.dumps(scope), row["id"]))
        db.execute("UPDATE projects SET path = ?, name = ?, source = ?, missing = 0 WHERE id = ?",
                   (str(new), Path(new).name, source or "独立项目", new_id))
        if merge:
            # Folder files win on the next sync; until then the database copies are written into
            # the folder only where the folder has none.
            db.execute("UPDATE projects SET folder_synced = 0, git_root = '' WHERE id = ?", (new_id,))

    # ---- Folders renamed, moved or deleted outside the workbench -------------------------------

    def _missing_project(self, db, identifier):
        # Not self.project(): after a source moved, its old projects are no longer under any source.
        row = db.execute("SELECT * FROM projects WHERE id = ?", (identifier,)).fetchone()
        if row is None:
            raise KeyError("找不到项目")
        project = dict(row)
        if not project["missing"] and Path(project["path"]).is_dir():
            raise ValueError(f"「{project['name']}」的目录仍然存在，不需要重新关联")
        return project

    def _relink_target(self, db, identifier, new_path):
        raw = str(new_path or "").strip().strip('"')
        if not raw:
            raise ValueError("请填写新目录的完整路径")
        new = Path(os.path.abspath(raw))
        if not Path(raw).is_absolute():
            raise ValueError(f"请填写完整路径：{raw}")
        if not new.is_dir():
            raise ValueError(f"目录不存在或无法访问：{new}")
        if new.name.startswith("."):
            raise ValueError("以句点开头的文件夹不会被工作台扫描")
        if self._source_label(new) is None and project_id(new) not in {project_id(p) for p in self.extra_paths}:
            raise ValueError("新目录必须是来源目录下的一级文件夹，或已添加为独立项目的路径")
        new_id = project_id(new)
        if new_id == identifier:
            raise ValueError("新目录就是原来的目录")
        target = db.execute("SELECT * FROM projects WHERE id = ?", (new_id,)).fetchone()
        if target is not None and not target["missing"] and target["state_changed"]:
            raise ValueError(f"「{target['name']}」已是单独管理过状态的项目，不能合并；"
                             "如确实是同一个项目，请先在它上面「移除登记」不需要的那一条")
        return new, new_id

    def _snapshot(self, db, ids):
        marks = ",".join("?" * len(ids))
        return {
            "projects": [dict(row) for row in db.execute(f"SELECT * FROM projects WHERE id IN ({marks})", ids)],
            "todos": [dict(row) for row in db.execute(
                f"SELECT * FROM project_todos WHERE project_id IN ({marks})", ids)],
            "agents": [dict(row) for row in db.execute("SELECT id, scope FROM agents")],
            "ids": list(ids), "extra_paths": list(self.extra_paths), "layout": self.layout()["order"],
        }

    def relink(self, identifier, new_path):
        """Attach a project whose folder is gone to the folder it now lives in (nothing on disk moves)."""
        return self.relink_many([{"id": identifier, "path": new_path}])

    def relink_many(self, pairs):
        """Relink several missing projects in one transaction; returns the projects and an undo token."""
        if not pairs:
            raise ValueError("没有要重新关联的项目")
        with self.files:
            plans, targets = [], set()
            with self.transaction() as db:
                for pair in pairs:
                    project = self._missing_project(db, pair["id"])
                    new, new_id = self._relink_target(db, pair["id"], pair["path"])
                    if new_id in targets:
                        raise ValueError(f"「{new.name}」被选给了多个项目，请分开处理")
                    targets.add(new_id)
                    plans.append((project, new, new_id))
                snapshot = self._snapshot(db, sorted({key for project, _, new_id in plans
                                                      for key in (project["id"], new_id)}))
            with self.transaction() as db:
                db.execute("BEGIN IMMEDIATE")
                for project, new, new_id in plans:
                    self._migrate(db, project["id"], new_id, new, self._source_label(new), merge=True)
            moved = {os.path.normcase(project["path"]): str(new) for project, new, _ in plans}
            ids = {project["id"]: new_id for project, _, new_id in plans}
            if any(project_id(entry) in ids for entry in self.extra_paths):
                paths = []
                for entry in self.extra_paths:
                    replacement = moved.get(os.path.normcase(entry), entry)
                    if all(project_id(replacement) != project_id(path) for path in paths):
                        paths.append(replacement)
                self.write_config("project_extra_paths", paths)
                self.extra_paths = paths
            layout = self.layout()["order"]
            if any(os.path.normcase(entry) in moved for entry in layout):
                self.save_layout(order=[moved.get(os.path.normcase(entry), entry) for entry in layout])
            token = uuid4().hex
            self.relink_undo = {token: snapshot}  # only the latest relink can be undone
            self.sync(set(ids.values()))
            with self.transaction() as db:
                projects = [self.project(db, new_id) for new_id in ids.values()]
        for project, new, _ in plans:
            logger.info("重新关联项目：%s → %s", project["path"], new)
        return {"projects": projects, "undo": token}

    def undo_relink(self, token):
        """Restore the registry as it was before the latest relink (folder files are left as they are)."""
        with self.files:
            snapshot = self.relink_undo.pop(token, None)
            if snapshot is None:
                raise ValueError("只能撤销最近一次重新关联，或工作台重启后已无法撤销")
            ids = snapshot["ids"]
            moved = {project_id(row["path"]) for row in snapshot["projects"]}
            with self.transaction() as db:
                db.execute("BEGIN IMMEDIATE")
                current = [row["id"] for row in db.execute("SELECT id, path FROM projects")
                           if row["id"] in ids or project_id(row["path"]) in moved]
                every = sorted(set(ids) | set(current))
                more = ",".join("?" * len(every))
                db.execute(f"DELETE FROM project_todos WHERE project_id IN ({more})", every)
                db.execute(f"DELETE FROM projects WHERE id IN ({more})", every)
                for row in snapshot["projects"]:
                    db.execute(f"INSERT INTO projects ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                               list(row.values()))
                for row in snapshot["todos"]:
                    db.execute(f"INSERT INTO project_todos ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                               list(row.values()))
                db.executemany("UPDATE agents SET scope = ? WHERE id = ?",
                               [(row["scope"], row["id"]) for row in snapshot["agents"]])
            if snapshot["extra_paths"] != self.extra_paths:
                self.write_config("project_extra_paths", snapshot["extra_paths"])
                self.extra_paths = snapshot["extra_paths"]
            self.save_layout(order=snapshot["layout"])
        return {"ids": ids}

    def relink_candidates(self, identifier, limit=5):
        """Folders that may be where a missing project went, best first, each with the reasons."""
        with self.transaction() as db:
            old = self._missing_project(db, identifier)
            titles = [row["title"] for row in db.execute(
                "SELECT title FROM project_todos WHERE project_id = ?", (identifier,))]
            pool = [dict(row) for row in db.execute(
                "SELECT * FROM projects WHERE missing = 0 AND state_changed = 0 AND id != ?", (identifier,))]
        cutoff = (datetime.now(CHINA) - timedelta(days=7)).isoformat(timespec="seconds")
        found = []
        for row in pool:
            path = Path(row["path"])
            if not self.in_sources(path) or not path.is_dir():
                continue
            score, reasons = self._match(old, titles, path, row.get("git_root") or "")
            if score > 0:
                found.append({"id": row["id"], "name": row["name"], "path": str(path), "source": row["source"],
                              "is_new": row["status"] == "dormant" and row["first_seen"] >= cutoff,
                              "score": score, "reasons": reasons})
        found.sort(key=lambda entry: (-entry["score"], entry["name"]))
        return found[:limit]

    def _match(self, old, titles, path, git_root=""):
        score, reasons = 0, []
        old_name, name = old["name"], path.name
        old_prefix, prefix = NAME_PREFIX.match(old_name), NAME_PREFIX.match(name)
        if old_name.lower() == name.lower():
            score += 60
            reasons.append("文件夹名称相同（可能移到了另一个来源目录）")
        else:
            if old_prefix and prefix and old_prefix.group(1) == prefix.group(1):
                score += 50
                reasons.append(f"开头编号相同（{prefix.group(1)}_）")
            strip = lambda text: NAME_PREFIX.sub("", text).strip(" _-.").lower()
            ratio = SequenceMatcher(None, strip(old_name), strip(name)).ratio()
            if ratio >= 0.5:
                score += round(ratio * 30)
                reasons.append(f"去掉编号后名称相似度 {ratio:.0%}")
        if old.get("git_root") not in (None, "", "-"):
            root = git_root if git_root else root_commit(path)
            if root == old["git_root"]:
                score += 60
                reasons.append(f"git 首个提交相同（{root[:7]}）")
        note = read_note(path)
        if old.get("note") and note and note.strip() == old["note"].strip():
            score += 40
            reasons.append(".workbench/note.md 与保存的备注一致")
        items = read_todos(path)
        if titles and items:
            same = len(set(titles) & {item["title"] for item in items})
            if same == len(set(titles)) == len({item["title"] for item in items}):
                score += 40
                reasons.append(f".workbench/todos.md 与保存的待办一致（{same} 条）")
            elif same * 2 >= len(set(titles)):
                score += 20
                reasons.append(f"有 {same} 条待办与保存的相同")
        tasks = path / ".workbench" / "tasks"
        if tasks.is_dir():
            count = len(list(tasks.glob("*.md")))
            if count:
                score += 15
                reasons.append(f"目录中有 Agent 任务（.workbench/tasks，{count} 个）")
        return score, reasons

    def auto_relink_plan(self, ids):
        """Pair missing projects with a clearly leading candidate; the rest are listed for manual handling."""
        pairs, manual, wanted = [], [], {}
        for identifier in ids:
            with self.transaction() as db:
                project = self.project(db, identifier)
            if not project["missing"]:
                continue
            candidates = self.relink_candidates(identifier)
            best = candidates[0] if candidates else None
            runner = candidates[1]["score"] if len(candidates) > 1 else 0
            if best and best["score"] >= RELINK_CONFIDENT and best["score"] - runner >= RELINK_LEAD:
                pairs.append({"id": identifier, "name": project["name"], "old_path": project["path"],
                              "target": best})
                wanted.setdefault(best["id"], []).append(identifier)
            else:
                manual.append({"id": identifier, "name": project["name"], "old_path": project["path"],
                               "reason": "没有找到可能的新目录" if not best else "候选不够明确，请逐个确认",
                               "candidates": candidates})
        for pair in [pair for pair in pairs if len(wanted[pair["target"]["id"]]) > 1]:
            pairs.remove(pair)
            manual.append({"id": pair["id"], "name": pair["name"], "old_path": pair["old_path"],
                           "reason": "同一个目录同时像多个项目，请逐个确认", "candidates": [pair["target"]]})
        return {"pairs": pairs, "manual": manual}

    def open_todos_markdown(self, identifier):
        with self.transaction() as db:
            project = self.project(db, identifier)
            items = [dict(row) for row in db.execute(
                "SELECT * FROM project_todos WHERE project_id = ? ORDER BY id", (identifier,))]
        return project, format_todos(items) if items else ""

    def unregister(self, identifier):
        """Forget a project whose folder is gone: its record, todos and agent scope entries. Disk is untouched."""
        with self.files:
            with self.transaction() as db:
                db.execute("BEGIN IMMEDIATE")
                project = self._missing_project(db, identifier)
                todos = db.execute("SELECT COUNT(*) FROM project_todos WHERE project_id = ?",
                                   (identifier,)).fetchone()[0]
                db.execute("DELETE FROM project_todos WHERE project_id = ?", (identifier,))
                db.execute("DELETE FROM projects WHERE id = ?", (identifier,))
                for row in db.execute("SELECT id, scope FROM agents").fetchall():
                    scope = json.loads(row["scope"])
                    if identifier in scope:
                        db.execute("UPDATE agents SET scope = ? WHERE id = ?",
                                   (json.dumps([entry for entry in scope if entry != identifier]), row["id"]))
            if any(project_id(entry) == identifier for entry in self.extra_paths):
                paths = [entry for entry in self.extra_paths if project_id(entry) != identifier]
                self.write_config("project_extra_paths", paths)
                self.extra_paths = paths
        logger.info("移除项目登记：%s（%s 条待办）", project["path"], todos)
        return {"id": identifier, "name": project["name"], "todos": todos}

    # ---- Source folders renamed or moved -------------------------------------------------------

    def missing_sources(self):
        return [source["path"] for source in self.sources if not Path(source["path"]).is_dir()]

    def source_candidates(self, path, limit=5):
        """Folders next to a vanished source (in its old parent) holding many of its projects' names."""
        old = Path(path)
        with self.transaction() as db:
            names = {row["name"].lower() for row in db.execute("SELECT path, name FROM projects")
                     if os.path.normcase(str(Path(row["path"]).parent)) == os.path.normcase(str(old))}
        parent = old.parent
        if not names or not parent.is_dir() or parent == old:
            return []
        configured = {os.path.normcase(str(Path(source["path"]))) for source in self.sources}
        found = []
        try:
            folders = [entry for entry in parent.iterdir() if entry.is_dir() and not entry.name.startswith(".")]
        except OSError:
            return []
        for folder in folders:
            if os.path.normcase(str(folder)) in configured:
                continue
            try:
                children = {entry.name.lower() for entry in folder.iterdir() if entry.is_dir()}
            except OSError:
                continue
            same = len(names & children)
            if same:
                found.append({"path": str(folder), "matches": same, "total": len(names)})
        found.sort(key=lambda entry: (-entry["matches"], entry["path"]))
        return found[:limit]

    def relocate_source(self, path, new_path):
        """Point a source at its new location and relink its projects found there under the same name."""
        key = os.path.normcase(str(Path(path)))
        index = next((at for at, source in enumerate(self.sources)
                      if os.path.normcase(str(Path(source["path"]))) == key), None)
        if index is None:
            raise KeyError("找不到这个来源目录")
        raw = str(new_path or "").strip().strip('"')
        if not raw or not Path(raw).is_absolute():
            raise ValueError("请填写新位置的完整路径")
        new = Path(os.path.abspath(raw))
        old = Path(self.sources[index]["path"])
        with self.transaction() as db:
            olds = [dict(row) for row in db.execute("SELECT id, path, name FROM projects")
                    if os.path.normcase(str(Path(row["path"]).parent)) == key]
        sources = [dict(source) for source in self.sources]
        sources[index]["path"] = str(new)
        self.set_sources(sources)  # validates the new path and scans it
        pairs = [{"id": row["id"], "path": str(new / row["name"])} for row in olds
                 if (new / row["name"]).is_dir() and project_id(new / row["name"]) != row["id"]]
        relinked = self.relink_many(pairs) if pairs else {"projects": [], "undo": None}
        unmatched = [row["name"] for row in olds if not (new / row["name"]).is_dir()]
        logger.info("来源目录 %s 改到 %s，重新关联 %s 个项目", old, new, len(pairs))
        return {"sources": self.sources, "relinked": len(pairs), "unmatched": unmatched}

    def sync(self, ids=None):
        """Mirror every reachable project's .workbench files into the database."""
        with self.files, self.transaction() as db:
            rows = db.execute("SELECT id, path FROM projects WHERE missing = 0").fetchall()
            for row in rows:
                if (ids is None or row["id"] in ids) and self.in_sources(row["path"]):
                    try:
                        self.sync_project(db, row["id"])
                    except Exception as error:
                        # One unreadable project must not fail the request that scanned it.
                        logger.warning("读取项目 %s 的 .workbench 文件失败，已跳过：%s: %s",
                                       row["path"], type(error).__name__, error, exc_info=True)
                        self.sync_errors[row["id"]] = f"读取 .workbench 文件失败：{error}"
                    else:
                        self.sync_errors.pop(row["id"], None)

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
            schedule = read_schedule(path)
            if any(project[key] != value for key, value in schedule.items()):
                db.execute("UPDATE projects SET start = :start, end = :end WHERE id = :id",
                           dict(schedule, id=identifier))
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
            if not project.get("git_root"):
                db.execute("UPDATE projects SET git_root = ? WHERE id = ?", (root_commit(path) or "-", identifier))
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

    def move_todo(self, identifier, source_id, target_id, transform_notes, discard_copies):
        """Move one stable todo ID. Reverse completed writes if any later step fails."""
        if source_id == target_id:
            raise ValueError("请选择其他项目")
        written = []
        with self.files:
            try:
                with self.transaction() as db:
                    source, target = self.project(db, source_id), self.project(db, target_id)
                    if target["status"] != "active" or target["missing"]:
                        raise ValueError("目标项目须为可访问的活动项目")
                    if Path(source["path"]).resolve() == Path(target["path"]).resolve():
                        raise ValueError("源和目标指向同一目录")
                    current = self.todo(db, identifier)
                    if current["project_id"] == target_id:
                        return current
                    if current["project_id"] != source_id:
                        raise ValueError("待办所属项目已变化，请刷新重试")
                    source_items = self.sync_project(db, source_id)
                    target_items = self.sync_project(db, target_id)
                    if source_items is None or target_items is None:
                        raise ValueError("无法读取源或目标待办")
                    item = next((item for item in source_items if item["id"] == identifier), None)
                    if item is None:
                        raise ValueError("源待办不存在")
                    moved = {**item, "notes": transform_notes(item["notes"], source, target)}
                    write_todos(target["path"], [*target_items, moved])
                    written.append((target["path"], target_items))
                    if moved not in (read_todos(target["path"]) or []):
                        raise ValueError("目标待办写入核对失败")
                    write_todos(source["path"], [row for row in source_items if row["id"] != identifier])
                    written.append((source["path"], source_items))
                    self.sync_project(db, source_id)
                    self.sync_project(db, target_id)
                    saved = self.todo(db, identifier)
                    if saved["project_id"] != target_id:
                        raise ValueError("目标待办归属核对失败")
                return saved
            except Exception:
                for path, items in reversed(written):
                    try:
                        write_todos(path, items)
                    except (OSError, ValueError) as error:
                        raise ValueError(f"移动未完成，恢复待办文件失败：{path}。请核对源和目标。") from error
                discard_copies()
                raise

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


def root_commit(path):
    """Hash of the repository's first commit, or None for a folder that is not a git repository."""
    if not (Path(path) / ".git").exists():
        return None
    output = git(path, "rev-list", "--max-parents=0", "HEAD")
    roots = sorted((output or "").split())
    return roots[0] if roots else None


def _local_branches(path: Path):
    """Read local branch names from .git refs/heads and packed-refs without spawning git."""
    dot_git = path / ".git"
    if dot_git.is_dir():
        git_dir = common_dir = dot_git
    elif dot_git.is_file():
        try:
            line = dot_git.read_text(encoding="utf-8", errors="replace").splitlines()[0].strip()
        except (OSError, IndexError):
            return None
        if not line.lower().startswith("gitdir:"):
            return None
        raw = line[7:].strip()
        git_dir = Path(raw) if Path(raw).is_absolute() else (path / raw).resolve()
        common_file = git_dir / "commondir"
        if common_file.is_file():
            try:
                rel = common_file.read_text(encoding="utf-8", errors="replace").strip()
                common_dir = (git_dir / rel).resolve()
            except OSError:
                common_dir = git_dir
        else:
            common_dir = git_dir
    else:
        return None
    branches = set()
    heads_dir = common_dir / "refs" / "heads"
    if heads_dir.is_dir():
        try:
            for entry in heads_dir.rglob("*"):
                if entry.is_file():
                    branches.add(entry.relative_to(heads_dir).as_posix())
        except OSError:
            return None
    packed = common_dir / "packed-refs"
    if packed.is_file():
        try:
            for raw_line in packed.read_text(encoding="utf-8", errors="replace").splitlines():
                line = raw_line.strip()
                if not line or line.startswith(("#", "^")):
                    continue
                parts = line.split(None, 1)
                if len(parts) == 2 and parts[1].startswith("refs/heads/"):
                    branches.add(parts[1][len("refs/heads/"):])
        except OSError:
            return None
    return branches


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
    branches = _local_branches(path)
    if branches is None:
        branches = set((git(path, "for-each-ref", "--format=%(refname:short)", "refs/heads") or "").splitlines())
    return {"branch": branch, "missing_branches": [name for name in ("main", "dev") if name not in branches], "changes": len(lines) - 1 if lines else 0, "ahead": ahead,
            "behind": behind, "last_commit_at": commit_at, "last_commit": subject}


GIT_INFO_TTL = 60.0
_git_info_cache = {}
_git_info_lock = threading.Lock()
_git_refreshing = set()
_git_refresh_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="git-refresh")


def _refresh_git_info(key, path, clock):
    try:
        info = git_info(path)
        with _git_info_lock:
            _git_info_cache[key] = (clock(), info)
    finally:
        with _git_info_lock:
            _git_refreshing.discard(key)


def invalidate_git_info(path):
    """Drop the cached git_info entry for a project path."""
    with _git_info_lock:
        _git_info_cache.pop(str(path), None)


def cached_git_info(path, *, ttl=GIT_INFO_TTL, clock=time.monotonic, refresh=False, stale_ok=False):
    """git_info with an in-memory cache and optional stale-while-revalidate background refresh."""
    key = str(path)
    if not refresh:
        now_ = clock()
        with _git_info_lock:
            hit = _git_info_cache.get(key)
            if hit and now_ - hit[0] < ttl:
                return hit[1]
            if hit and stale_ok:
                if key not in _git_refreshing:
                    _git_refreshing.add(key)
                    _git_refresh_pool.submit(_refresh_git_info, key, path, clock)
                return hit[1]
    info = git_info(path)
    with _git_info_lock:
        _git_info_cache[key] = (clock(), info)
    return info


def git_infos(paths, *, workers=8, stale_ok=True):
    """cached_git_info for many paths, computed in parallel; returns {path: info}."""
    paths = list(dict.fromkeys(str(path) for path in paths))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return dict(zip(paths, pool.map(lambda p: cached_git_info(p, stale_ok=stale_ok), paths)))


MODIFIED_AT_TTL = 20.0
_modified_at_cache = {}
_modified_at_lock = threading.Lock()


def modified_at(path, *, ttl=MODIFIED_AT_TTL, clock=time.monotonic):
    """Latest mtime among the folder and its direct children (cheap, read-only, short TTL)."""
    key = str(path)
    now_ = clock()
    with _modified_at_lock:
        hit = _modified_at_cache.get(key)
        if hit and now_ - hit[0] < ttl:
            return hit[1]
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
        result = ""
    else:
        result = datetime.fromtimestamp(latest, timezone.utc).astimezone(CHINA).isoformat(timespec="seconds")
    with _modified_at_lock:
        _modified_at_cache[key] = (clock(), result)
    return result


def readme_description(root):
    try:
        for name in ("README.md", "readme.md", "README", "readme"):
            readme = root / name
            if readme.is_file():
                info = readme.stat()
                return readme_paragraph(readme, info.st_mtime_ns, info.st_size)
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


def details(project, *, refresh=False, stale_ok=True):
    path = Path(project["path"])
    if project["missing"] or not path.is_dir():
        return {**project, "available": False, "progress": {"files": [], "tasks": []},
                "featured": None, "git": None, "modified_at": "",
                "description": "", "description_full": ""}
    progress = read_progress(path)
    description = readme_description(path)
    return {**project, "available": True, "progress": progress, "featured": headline(progress),
            "git": cached_git_info(path, refresh=refresh, stale_ok=stale_ok), "modified_at": modified_at(path),
            "description": description[:120], "description_full": description}


def file_manager_arguments(template):
    """Split quoted arguments, preserving Windows path separators."""
    lexer = shlex.shlex(template, posix=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    lexer.escape = ""
    try:
        arguments = list(lexer)
    except ValueError as error:
        raise ValueError("文件管理器启动参数的引号未配对") from error
    if any("\0" in argument for argument in arguments):
        raise ValueError("文件管理器启动参数包含无效字符")
    return arguments


def file_manager_executable(value):
    path = Path(value)
    if not path.is_absolute() or path.suffix.lower() != ".exe" or "\0" in value:
        raise ValueError("请输入文件管理器 .exe 的绝对路径，或清空恢复默认资源管理器")
    if not path.is_file():
        raise ValueError("找不到文件管理器可执行文件，请重新配置路径或清空恢复默认资源管理器")
    return path


def file_manager_candidates():
    paths = [shutil.which("OneCommander.exe")]
    for variable in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        if base := os.environ.get(variable):
            folder = Path(base)
            paths.append(folder / "OneCommander" / "OneCommander.exe")
            if variable == "LOCALAPPDATA":
                paths.append(folder / "Programs" / "OneCommander" / "OneCommander.exe")
    candidates = {}
    for candidate in paths:
        if candidate:
            path = Path(candidate)
            if path.is_absolute() and path.is_file():
                candidates.setdefault(os.path.normcase(str(path)), str(path))
    return [{"name": "OneCommander", "path": path} for path in candidates.values()]


def open_folder(path, app, *, file_manager=None, run=subprocess.Popen, which=shutil.which):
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
    elif file_manager and file_manager.get("path"):
        executable = file_manager_executable(file_manager["path"])
        arguments = file_manager_arguments(file_manager.get("args", ""))
        directory = str(path.resolve())
        if any("{path}" in argument for argument in arguments):
            arguments = [argument.replace("{path}", directory) for argument in arguments]
        else:
            arguments.append(directory)
        try:
            run([str(executable), *arguments], **options)
        except OSError as error:
            raise ValueError(f"无法启动文件管理器：{error.strerror or error}。请检查配置或恢复默认资源管理器") from error
    else:
        run(["explorer.exe", str(path)], **options)


# Files that would run code when opened: show them in Explorer instead of starting them.
RUNNABLE_SUFFIXES = {".exe", ".com", ".bat", ".cmd", ".ps1", ".psm1", ".vbs", ".vbe", ".wsf", ".wsh",
                     ".js", ".jse", ".msi", ".msp", ".lnk", ".scr", ".pif", ".hta", ".cpl", ".reg", ".jar",
                     ".py", ".pyw", ".sh", ".url", ".appref-ms"}


def open_path(path, *, file_manager=None, run=subprocess.Popen, start=None):
    """Open a folder in Explorer, a document with its default program; runnable files are only selected."""
    path = Path(path)
    if path.is_dir():
        return open_folder(path, "explorer", file_manager=file_manager, run=run) or "folder"
    if not path.is_file():
        raise ValueError(f"找不到 {path}")
    options = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0), "close_fds": True}
    if path.suffix.lower() in RUNNABLE_SUFFIXES:
        if file_manager and file_manager.get("path"):
            open_folder(path.parent, "explorer", file_manager=file_manager, run=run)
            return "folder"
        run(["explorer.exe", "/select,", str(path)], **options)
        return "selected"
    (start or os.startfile)(str(path))
    return "file"


def last_activity(project, *, git_info_data=None):
    """Newest of the folder's direct-child mtimes and, for git repos, the last commit time."""
    path = Path(project["path"])
    if project["missing"] or not path.is_dir():
        return {**project, "last_activity": ""}
    stamps = [modified_at(path)]
    if git_info_data is not None:
        if git_info_data.get("last_commit_at"):
            stamps.append(git_info_data["last_commit_at"])
    elif (path / ".git").exists():
        stamps.append((git(path, "log", "-1", "--format=%cI") or "").strip())
    stamps = [datetime.fromisoformat(stamp).astimezone(CHINA) for stamp in stamps if stamp]
    return {**project, "last_activity": max(stamps).isoformat(timespec="seconds") if stamps else ""}


def with_activity(projects, git_infos_map=None):
    info_map = git_infos_map or {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(lambda p: last_activity(p, git_info_data=info_map.get(str(p["path"]))), projects))


def board(registry, status="active", task_reader=list_tasks, *, refresh=False):
    projects = registry.projects(status)
    todos = registry.todos()
    by_project = {}
    for todo in todos:
        by_project.setdefault(todo["project_id"], []).append(todo)

    def load_card(project):
        card = details(project, refresh=refresh, stale_ok=not refresh)
        card["todos"] = by_project.get(card["id"], [])
        card["tasks"] = task_reader(card) if card["available"] else []
        card["agent_lock"] = project_agent_lock(card, card["tasks"]) if card["available"] else None
        return card

    with ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(load_card, projects))
