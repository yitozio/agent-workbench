from datetime import date, datetime
import re

from core.models import CHINA
from workbench.tasks import list_tasks


def workload_date(value):
    if not value:
        return None
    try:
        timestamp = datetime.fromisoformat(value)
    except ValueError:
        return None
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=CHINA)
    return timestamp.astimezone(CHINA)


def task_completion(task):
    if task["status"] != "done":
        return None
    if completed := workload_date(task.get("completed")):
        return completed
    for line in reversed(task["sections"]["审核意见"].splitlines()):
        match = re.match(r"- (\S+)\s*[（(][^）)\n]*→\s*已完成[）)]", line)
        if match and (timestamp := workload_date(match[1])):
            return timestamp
    return workload_date(task.get("updated"))


def workload_range(start, end):
    bounds = date.fromisoformat(start), date.fromisoformat(end)
    if any(day.isoformat() != raw for day, raw in zip(bounds, (start, end))):
        raise ValueError("日期格式应为 YYYY-MM-DD")
    if not 0 <= (bounds[1] - bounds[0]).days < 400:
        raise ValueError("日期范围须为 1 至 400 天")
    return bounds


def workload_entries(start, end, now, projects, todos, items, catalog, *, years=None, years_by_kind=None):
    rows = []

    def add(kind, timestamp, identifier, title, **fields):
        if timestamp:
            if years is not None:
                years.add(timestamp.year)
            if years_by_kind is not None:
                years_by_kind.setdefault(kind, set()).add(timestamp.year)
        if timestamp and start <= timestamp.date() <= end:
            rows.append(dict(kind=kind, date=timestamp.date().isoformat(), time=timestamp.isoformat(),
                             id=identifier, title=title, project_id=None))
            rows[-1].update(fields)

    containers = {
        (kind, entry["id"]): entry.get("name", "")
        for kind, key in (("event", "calendars"), ("todo", "todo_lists"))
        for entry in catalog.get(key, [])
    }
    for project in projects:
        for task in list_tasks(project):
            add("task", task_completion(task), task["id"], task["title"],
                project_id=project["id"], project_name=project["name"])
    for todo in todos:
        timestamp = workload_date(todo["done_at"] or todo.get("updated_at"))
        add("todo", timestamp, todo["id"], todo["title"],
            project_id=todo["project_id"], project_name=todo["project_name"])
    for item in items:
        kind = item["kind"]
        sync = item["sync_state"]
        if sync == "deleted" or (sync == "conflict" and (item.get("conflict") or {}).get("previous") == "deleted"):
            continue
        if kind == "event":
            timestamp = workload_date(item["start_at"])
            if not timestamp or timestamp > now:
                continue
        elif kind == "todo" and item["status"] == "completed":
            timestamp = workload_date(item.get("completed_date"))
        else:
            continue
        container = item.get("container_id") or ""
        add(kind, timestamp, item["local_id"], item["title"],
            container_id=container, container_name=containers.get((kind, container), "未指定"))
    return sorted(rows, key=lambda item: item["time"])