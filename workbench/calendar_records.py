"""Associate completed work and scheduled todos with local calendar events."""
import re
from datetime import date, datetime, time, timedelta

from core.models import CHINA, container_for, iso, local_datetime
from core.store import edit, editable, get_item, metadata, new_item, record_undo, set_setting, setting

TABLE = "workbench.calendar_records"
SCHEMA = f"""
CREATE TABLE IF NOT EXISTS {TABLE} (
    source TEXT PRIMARY KEY, event_id TEXT, method TEXT NOT NULL, written_at TEXT NOT NULL
)
"""


def todo_source(item):
    return dict(source=f"todo:{item['local_id']}", title=item["title"], kind="todo",
                group=item["container_id"], label=item["container_name"], completed=item["completed_date"])


def task_source(task):
    sections = task.get("sections", {})
    title = f"{task['project_name']}：{task['title']}"
    summary = next(iter(sections.get("执行总结", "").splitlines()), "").strip("- ")
    note = f"✓ 完成：{task['project_name']} {task['id']} {task['title']}"
    return dict(source=f"task:{task['project_id']}/{task['id']}", title=title, kind="task",
                group=task["project_id"], label=f"{task['project_name']} {task['id']}",
                task_title=task["title"], task_id=task["id"], project_name=task["project_name"],
                completed=task.get("completed"), history=sections.get("执行记录", ""),
                note=note, details=f"{note} · {summary}" if summary else note)


def defaults(sources, day):
    blocks = []
    for source in sources:
        completed = source.get("completed")
        if source["kind"] == "todo" or not completed:
            start = datetime.combine(date.fromisoformat(completed[:10]) if completed else day, time.min)
            blocks.append((start, start + timedelta(days=1), True))
            continue
        end = local_datetime(completed)
        times = [local_datetime(ts) for ts in re.findall(
            r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d)?(?:[+-]\d\d:\d\d|Z)?",
            source.get("history", ""))]
        start = min((ts for ts in times if ts.date() == end.date() and ts < end),
                    default=end - timedelta(minutes=30))
        blocks.append((start, end, False))
    start = min(block[0] for block in blocks)
    end = max(block[1] for block in blocks)
    all_day = any(block[2] for block in blocks) or (len(blocks) > 1 and start.date() != end.date())
    if all_day:
        start = datetime.combine(start.date(), time.min)
        end = start + timedelta(days=1)
    titles = [source["title"] for source in sources]
    title = titles[0] if len(titles) == 1 else f"完成：{'、'.join(titles[:2])} 等 {len(titles)} 项"
    return dict(title=title, start_at=iso(start), end_at=iso(end), all_day=all_day,
                notes="\n".join(source.get("details") or note_line(source) for source in sources))


def note_line(source):
    return source.get("note") or f"✓ 完成：{source['title']}（待办）"


def schedule_defaults(db, keys, now=None):
    now = now or datetime.now(CHINA)
    upcoming = now.replace(minute=0, second=0, microsecond=0, tzinfo=None) + timedelta(
        minutes=(now.minute // 30 + 1) * 30)
    result = []
    previous_end = None
    for key in keys:
        if not key.startswith("todo:"):
            raise ValueError("请选择 Outlook 待办")
        item = get_item(db, key.removeprefix("todo:"))
        if item["kind"] != "todo" or item["sync_state"] == "deleted":
            raise ValueError("找不到 Outlook 待办")
        day = date.fromisoformat(item["due_date"]) if item["due_date"] else now.date()
        preferred = datetime.combine(day, upcoming.time())
        start = max(preferred, previous_end) if previous_end else preferred
        previous_end = start + timedelta(hours=1)
        result.append(dict(title=item["title"], notes=item["notes"], all_day=False,
                           start_at=iso(start), end_at=iso(previous_end)))
    return result


def sync_scheduled(db, item, before, changes, catalog):
    if item["kind"] not in ("todo", "event") or item["sync_state"] in ("deleted", "conflict"):
        return
    fields = {key: item[key] for key in ("title", "notes") if before is None or before[key] != item[key]}
    if not fields:
        return
    if item["kind"] == "todo":
        rows = db.execute(f"SELECT event_id FROM {TABLE} WHERE method='scheduled' AND source=?",
                          ("todo:" + item["local_id"],))
        targets = [row["event_id"] for row in rows]
    else:
        rows = db.execute(f"SELECT source FROM {TABLE} WHERE method='scheduled' AND event_id=?",
                          (item["local_id"],))
        targets = [row["source"].removeprefix("todo:") for row in rows]
    for identifier in targets:
        try:
            target = get_item(db, identifier)
            editable(target)
        except ValueError:
            # Keep conflicted, deleted and uncertain Outlook items intact.
            continue
        if all(target[key] == value for key, value in fields.items()):
            continue
        changes.setdefault(identifier, target.copy())
        edit(db, target, fields, catalog)


def align_scheduled(db):
    if setting(db, "scheduled_links_aligned"):
        return
    changes = {}
    catalog = metadata(db)
    rows = db.execute(f"SELECT source FROM {TABLE} WHERE method='scheduled'")
    for row in rows:
        try:
            item = get_item(db, row["source"].removeprefix("todo:"))
        except ValueError:
            continue
        sync_scheduled(db, item, None, changes, catalog)
    record_undo(db, changes)
    set_setting(db, "scheduled_links_aligned", "1")


def records(db):
    return {row["source"]: dict(row) for row in db.execute(f"""
        SELECT r.*, i.title, i.start_at, i.all_day FROM {TABLE} r
        LEFT JOIN items i ON i.local_id = r.event_id AND i.kind = 'event' AND i.sync_state != 'deleted'
        WHERE i.local_id IS NOT NULL OR r.method = 'ignored'
    """)}


def restore_records(db, previous):
    for key, row in previous.items():
        if row is None:
            db.execute(f"DELETE FROM {TABLE} WHERE source = ?", (key,))
        else:
            db.execute(f"INSERT OR REPLACE INTO {TABLE} VALUES (:source, :event_id, :method, :written_at)", row)


def require_calendar(calendar):
    if calendar.get("writable") is False:
        raise ValueError("所选日历为只读")


def merge_target(item, catalog):
    if item["kind"] != "event":
        raise ValueError("请选择已有日程")
    editable(item)
    require_calendar(container_for("event", item["container_id"], catalog))


def apply(db, operations, sources, day, written_at, *, replace_existing=True):
    if not operations:
        raise ValueError("请选择要写入的事项")
    catalog = metadata(db)
    changes, previous, event_ids = {}, {}, set()
    existing = records(db)
    scheduled = iter(schedule_defaults(db, [key for op in operations if op["mode"] == "schedule" for key in op["sources"]]))
    for index, op in enumerate(operations, 1):
        keys = op["sources"]
        try:
            mode = op["mode"]
            minimum = 2 if mode == "combine" else 1
            if len(keys) < minimum or (mode in ("create", "schedule") and len(keys) != 1):
                raise ValueError("所选事项数量与操作方式不符")
            for key in keys:
                if key in previous:
                    raise ValueError("同一事项只能写入一次")
                record = existing.get(key)
                if record and (not replace_existing or record["method"] == "scheduled" or
                               (mode == "schedule" and record["event_id"])):
                    raise ValueError("所选事项已记入或被整理，请刷新后重试")
                if mode != "schedule" and key not in sources:
                    raise ValueError("找不到已完成的事项")
                row = db.execute(f"SELECT * FROM {TABLE} WHERE source = ?", (key,)).fetchone()
                previous[key] = dict(row) if row else None
            entries = [sources[key] for key in keys] if mode != "schedule" else []
            if mode == "merge":
                item = get_item(db, op["event_id"])
                merge_target(item, catalog)
                changes.setdefault(item["local_id"], item.copy())
                notes = "\n".join(filter(None, [item["notes"].rstrip("\n"), *(note_line(entry) for entry in entries)]))
                edit(db, item, {"notes": notes}, catalog)
            else:
                preset = next(scheduled) if mode == "schedule" else defaults(entries, day)
                values = {**preset, **op.get("values", {}), "kind": "event"}
                require_calendar(container_for("event", values.get("container_id"), catalog))
                item = new_item(db, values, catalog)
                changes[item["local_id"]] = None
            event_id = item["local_id"]
            event_ids.add(event_id)
            method = {"create": "created", "merge": "merged", "combine": "combined", "schedule": "scheduled"}[mode]
            db.executemany(f"INSERT OR REPLACE INTO {TABLE} VALUES (?, ?, ?, ?)",
                           [(key, event_id, method, written_at) for key in keys])
        except ValueError as error:
            raise ValueError(f"第 {index} 项：{error}") from error
    record_undo(db, changes, calendar_records=previous)
    return {"changed": len(event_ids), "records": records(db)}
