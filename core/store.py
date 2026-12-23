import json
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime
from pathlib import Path
from uuid import uuid4

from .models import (
    CHINA, CONTACT_EDITABLE, CONTAINERS, EDITABLE, FIELDS, dump, event_times, fingerprint, normalize, shift,
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
    local_id TEXT PRIMARY KEY, kind TEXT NOT NULL, container_id TEXT NOT NULL,
    container_name TEXT NOT NULL, title TEXT NOT NULL, start_at TEXT, end_at TEXT,
    all_day INTEGER NOT NULL, due_date TEXT, location TEXT NOT NULL, notes TEXT NOT NULL,
    categories TEXT NOT NULL, status TEXT, remote_id TEXT, remote_modified TEXT,
    sync_state TEXT NOT NULL, is_readonly INTEGER NOT NULL DEFAULT 0,
    series_master_id TEXT, fingerprint TEXT NOT NULL, baseline TEXT, conflict TEXT,
    move_target TEXT, sync_error TEXT, contact TEXT, importance TEXT, completed_date TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS item_remote ON items(kind, remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS item_fingerprint ON items(fingerprint, sync_state);
CREATE TABLE IF NOT EXISTS calendars (id TEXT PRIMARY KEY, info TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS todo_lists (id TEXT PRIMARY KEY, info TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS contact_folders (id TEXT PRIMARY KEY, info TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (name TEXT PRIMARY KEY, info TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pending_categories (name TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS cursors (kind TEXT, container_id TEXT, window TEXT, url TEXT,
    PRIMARY KEY(kind, container_id));
CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY, at TEXT NOT NULL, items TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sync_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, action TEXT, message TEXT);
CREATE TABLE IF NOT EXISTS undo_log (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS moved_to_project (local_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
    project_name TEXT NOT NULL, todo_id INTEGER, at TEXT NOT NULL);
"""
JSON_FIELDS = ("categories", "baseline", "conflict", "move_target", "contact")
CATALOG_TABLES = (*CONTAINERS.values(), "categories")
INTERNAL = ("remote_id", "remote_modified", "sync_state", "is_readonly", "series_master_id",
            "baseline", "conflict", "move_target", "sync_error")
COLUMNS = ("local_id", *FIELDS, *INTERNAL, "fingerprint")


def unpack(row):
    if row is None:
        return None
    item = dict(row)
    for key in JSON_FIELDS:
        if item[key] is not None:
            item[key] = json.loads(item[key])
    item["all_day"] = bool(item["all_day"])
    item["is_readonly"] = bool(item["is_readonly"])
    return item


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.transaction() as db:
            db.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)
            columns = {column["name"] for column in db.execute("PRAGMA table_info(items)")}
            for column in ("contact", "importance", "completed_date"):
                if column not in columns:
                    db.execute(f"ALTER TABLE items ADD COLUMN {column} TEXT")

    @contextmanager
    def transaction(self, *, workbench_path=None):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            if workbench_path is not None:
                db.execute("ATTACH DATABASE ? AS workbench", (str(workbench_path),))
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @contextmanager
    def read(self, *, workbench_path=None):
        """A read-only snapshot that does not wait for a writer such as a long Outlook pull."""
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            if workbench_path is not None:
                db.execute("ATTACH DATABASE ? AS workbench", (str(workbench_path),))
            db.execute("BEGIN")  # deferred: takes only a shared lock while reading
            yield db
        finally:
            db.rollback()
            db.close()


def list_items(db):
    return [unpack(row) for row in db.execute("SELECT * FROM items ORDER BY title, local_id")]


def get_item(db, local_id):
    item = unpack(db.execute("SELECT * FROM items WHERE local_id = ?", (local_id,)).fetchone())
    if not item:
        raise ValueError("条目不存在")
    return item


def save(db, item):
    item["fingerprint"] = fingerprint(item)
    values = [dump(item[key]) if key in JSON_FIELDS and item.get(key) is not None else item.get(key)
              for key in COLUMNS]
    params = ", ".join("?" for _ in COLUMNS)
    updates = ", ".join(f"{key}=excluded.{key}" for key in COLUMNS[1:])
    db.execute(f"INSERT INTO items ({', '.join(COLUMNS)}) VALUES ({params}) "
               f"ON CONFLICT(local_id) DO UPDATE SET {updates}", values)
    return item


def remove(db, local_id):
    db.execute("DELETE FROM items WHERE local_id = ?", (local_id,))


def metadata(db):
    result = {}
    for table in CATALOG_TABLES:
        result[table] = [json.loads(row["info"]) for row in db.execute(f"SELECT info FROM {table}")]
    result["pending_categories"] = [row["name"] for row in db.execute("SELECT name FROM pending_categories")]
    return result


def refresh_metadata(db, data):
    for table in CATALOG_TABLES:
        if table not in data:
            continue
        key = "name" if table == "categories" else "id"
        db.execute(f"DELETE FROM {table}")
        db.executemany(f"INSERT INTO {table} VALUES (?, ?)",
                       [(row[key], dump(row)) for row in data[table]])
    db.execute("DELETE FROM pending_categories WHERE name IN (SELECT name FROM categories)")


def setting(db, key):
    row = db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row["value"] if row else None


def set_setting(db, key, value):
    db.execute("INSERT OR REPLACE INTO settings VALUES (?, ?)", (key, value))


def editable(item):
    if item["is_readonly"]:
        raise ValueError("循环日程为只读")
    if item["sync_state"] in ("deleted", "conflict"):
        raise ValueError("请先恢复条目或处理冲突")
    if (item["sync_error"] or "").startswith("创建结果待核对"):
        raise ValueError("请先核对上一次 Outlook 创建的结果")
    if item["move_target"]:
        raise ValueError("此条目已在目标列表创建，请先重试同步以完成移动")


def edited_state(item):
    if not item["remote_id"]:
        return "new"
    fields = (key for key in FIELDS if key != "container_name")
    return "synced" if all(item.get(key) == item["baseline"].get(key) for key in fields) else "modified"


def new_item(db, values, catalog):
    item = normalize(values, catalog)
    item.update({key: None for key in INTERNAL})
    item.update(local_id=str(uuid4()), is_readonly=False, sync_state="new")
    return save(db, item)


def record_undo(db, changes, categories=(), *, moved_to_project=None, calendar_records=None):
    if changes or categories:
        db.execute("INSERT INTO undo_log(data) VALUES (?)", (dump(dict(
            items=changes, categories=list(categories), moved_to_project=moved_to_project or {},
            calendar_records=calendar_records or {},
        )),))


def edit(db, item, updates, catalog):
    is_contact = item["kind"] == "contact"
    if set(updates) - (CONTACT_EDITABLE if is_contact else EDITABLE - {"contact"}):
        raise ValueError("包含不可编辑字段")
    editable(item)
    if is_contact and item["remote_id"] and updates.get("container_id", item["container_id"]) != item["container_id"]:
        raise ValueError("已同步联系人的文件夹请在 Outlook 中更改")
    changed = normalize({**item, **updates, "_old_status": item["status"]}, catalog)
    if is_contact:
        changed["contact"] = {**item["contact"], **{
            key: changed["contact"][key] for key in updates.get("contact") or {}
        }}
        if "title" not in updates:
            changed["title"] = item["title"]
    item.update(changed)
    item.update(sync_state=edited_state(item), sync_error=None)
    return save(db, item)


def complete_outlook_todo(db, item, note, catalog):
    """Keep an Outlook todo and queue its completion with a note about its destination."""
    if item["kind"] != "todo":
        raise ValueError("只有 Outlook 待办可以标记完成")
    notes = item["notes"]
    separator = "\n" if notes and not notes.endswith("\n") else ""
    return edit(db, item, {"status": "completed", "notes": (notes or "") + separator + note}, catalog)


def delete_item(db, item):
    editable(item)
    item.update(sync_state="deleted", sync_error=None)
    save(db, item)


def confirm_deletion(count, confirmation):
    if count > 10 and confirmation != "删除":
        raise ValueError("删除超过 10 条时，请输入「删除」确认")


def bulk(db, ids, action, value, confirmation, *, after_edit=None):
    if not ids or len(ids) != len(set(ids)):
        raise ValueError("请选择要操作的条目")
    if action == "delete":
        confirm_deletion(len(ids), confirmation)
    elif action == "set":
        if set(value) - {"categories", "container_id", "location", "notes", "due_date"}:
            raise ValueError("批量设置包含不支持的字段")
        if "due_date" in value:
            due = value["due_date"]
            if due is not None and due != "":
                try:
                    if date.fromisoformat(due).isoformat() != due:
                        raise ValueError
                except (TypeError, ValueError):
                    raise ValueError("截止日期须为有效的 YYYY-MM-DD 日期") from None
            value = {**value, "due_date": due or None}
    catalog = metadata(db)
    changes = {}
    for identifier in ids:
        item = get_item(db, identifier)
        before = item.copy()
        if action == "delete":
            delete_item(db, item)
            changes[identifier] = before
            continue
        editable(item)
        if item["kind"] == "contact":
            raise ValueError("联系人批量操作仅支持删除")
        elif action == "set":
            field_kinds = {"location": "event", "due_date": "todo"}
            updates = {key: field for key, field in value.items()
                       if field_kinds.get(key, item["kind"]) == item["kind"]}
            if updates:
                edit(db, item, updates, catalog)
        elif action == "days":
            edit(db, item, shift(item, days=int(value)), catalog)
        elif action == "minutes" and item["kind"] == "event" and not item["all_day"]:
            edit(db, item, shift(item, minutes=int(value)), catalog)
        elif action == "time" and item["kind"] == "event":
            edit(db, item, event_times(item["start_at"][:10], value), catalog)
        elif action in ("complete", "reopen") and item["kind"] == "todo":
            edit(db, item, {"status": "completed" if action == "complete" else "notStarted"}, catalog)
        elif action not in ("minutes", "time", "complete", "reopen"):
            raise ValueError("未知批量操作")
        if before != item:
            changes.setdefault(identifier, before)
            if after_edit:
                after_edit(db, item, before, changes, catalog)
    record_undo(db, changes)
    return len(changes)


def restore(db, item):
    if item["sync_state"] != "deleted":
        raise ValueError("该条目不在回收站")
    before = item.copy()
    item["sync_state"] = edited_state(item)
    save(db, item)
    record_undo(db, {item["local_id"]: before})


def revert_pending(db, item):
    identifier = item["local_id"]
    if item["sync_state"] == "new":
        bulk(db, [identifier], "delete", None, "")
    elif item["sync_state"] == "modified":
        editable(item)
        before = item.copy()
        item.update({key: item["baseline"].get(key) for key in FIELDS})
        item.update(sync_state="synced", sync_error=None)
        save(db, item)
        record_undo(db, {identifier: before})
    else:
        raise ValueError("该条目没有可撤销的待推送变更")


def undo(db, *, restore_calendar_records=None):
    row = db.execute("SELECT * FROM undo_log ORDER BY id DESC LIMIT 1").fetchone()
    if row is None:
        raise ValueError("没有可以撤销的操作")
    data = json.loads(row["data"])
    for identifier, before in data["items"].items():
        current = get_item(db, identifier)
        if (current["sync_error"] or "").startswith("创建结果待核对") or current["move_target"]:
            raise ValueError("请先核对上一次 Outlook 写入的结果")
        if current["sync_state"] == "conflict":
            raise ValueError("请先处理冲突，再撤销")
        if before is None:
            remove(db, identifier)
        else:
            for key in FIELDS:
                current[key] = before.get(key)
            current["sync_state"] = "deleted" if before["sync_state"] == "deleted" else edited_state(current)
            current["sync_error"] = None
            save(db, current)
    for identifier, before in data.get("moved_to_project", {}).items():
        if before is None:
            db.execute("DELETE FROM moved_to_project WHERE local_id=?", (identifier,))
        else:
            db.execute("INSERT OR REPLACE INTO moved_to_project VALUES (?, ?, ?, ?, ?)", before)
    if data.get("calendar_records"):
        restore_calendar_records(db, data["calendar_records"])
    db.executemany("DELETE FROM pending_categories WHERE name=?",
                   [(name,) for name in data["categories"]])
    db.execute("DELETE FROM undo_log WHERE id=?", (row["id"],))


def forget_undo(db, identifiers):
    for row in db.execute("SELECT * FROM undo_log").fetchall():
        data = json.loads(row["data"])
        filtered = {key: value for key, value in data["items"].items() if key not in identifiers}
        if len(filtered) == len(data["items"]):
            continue
        moved = {key: value for key, value in data.get("moved_to_project", {}).items() if key in filtered}
        if filtered and not data.get("calendar_records"):
            db.execute("UPDATE undo_log SET data=? WHERE id=?",
                       (dump({**data, "items": filtered, "moved_to_project": moved}), row["id"]))
        else:
            db.execute("DELETE FROM undo_log WHERE id=?", (row["id"],))


def log(db, action, message):
    db.execute("INSERT INTO sync_log(at,action,message) VALUES (?,?,?)",
               (datetime.now(CHINA).isoformat(timespec="seconds"), action, message))


def snapshot(db, items):
    db.execute("INSERT INTO snapshots(at,items) VALUES (?,?)",
               (datetime.now(CHINA).isoformat(timespec="seconds"), dump(items)))
    db.execute("DELETE FROM snapshots WHERE id NOT IN (SELECT id FROM snapshots ORDER BY id DESC LIMIT 20)")
