"""Deterministic suggestions for organizing completed work."""
from collections import defaultdict
from datetime import datetime, time, timedelta
from difflib import SequenceMatcher

from core.models import local_datetime
from workbench.calendar_records import defaults, merge_target

DEFAULT_DAYS = 14
TITLE_SIMILARITY = 0.6
TIME_OVERLAP = 0.5


def normalized(text):
    return "".join(char for char in text.casefold() if char.isalnum())


def completion_day(source):
    completed = source.get("completed")
    return local_datetime(completed).date() if completed else None


def score(source, event, draft, day, title_similarity, time_overlap):
    event_start = local_datetime(event["start_at"])
    event_end = local_datetime(event["end_at"])
    morning = datetime.combine(day, time.min)
    if event_end <= morning or event_start >= morning + timedelta(days=1):
        return None
    title = normalized(source.get("task_title", source["title"]))
    event_title = normalized(event["title"])
    common = SequenceMatcher(None, title, event_title, autojunk=False).find_longest_match().size
    similarity = common / min(len(title), len(event_title)) if title and event_title else 0
    matches = []
    if common and similarity >= title_similarity:
        matches.append((similarity, "标题相近"))
    event_text = normalized(event["title"] + "\n" + event["notes"])
    if source["kind"] == "task":
        number, project = normalized(source.get("task_id", "")), normalized(source.get("project_name", ""))
        if number and number in event_text:
            matches.append((1.2, "含任务编号"))
        elif project and project in event_text:
            matches.append((1.0, "含项目名"))
        if not event["all_day"]:
            start, end = (local_datetime(draft[key]) for key in ("start_at", "end_at"))
            intersection = min(end, event_end) - max(start, event_start)
            ratio = intersection / (end - start)
            if ratio > time_overlap:
                matches.append((ratio, "时间重叠"))
    if matches:
        return sum(value for value, _ in matches), "、".join(reason for _, reason in matches)
    return None


def suggestion(mode, entries, reason, **operation):
    keys = [source["source"] for source in entries]
    return dict(id=keys[0], mode=mode, entries=entries, reason=reason,
                operation=dict(mode=mode, sources=keys, **operation) if mode != "skip" else None)


def suggest(sources, events, catalog, records, today, *, days=DEFAULT_DAYS,
            title_similarity=TITLE_SIMILARITY, time_overlap=TIME_OVERLAP):
    cutoff = today - timedelta(days=days - 1)
    groups = {mode: [] for mode in ("merge", "combine", "create", "skip")}
    buckets = defaultdict(list)
    writable = []
    for event in events:
        try:
            merge_target(event, catalog)
        except ValueError:
            continue
        writable.append(event)
    writable.sort(key=lambda event: (event["start_at"], event["local_id"]))

    for source in sorted(sources, key=lambda entry: entry["source"]):
        if source["source"] in records:
            continue
        day = completion_day(source)
        if day is None or not cutoff <= day <= today:
            continue
        if not source.get("task_title", source["title"]).strip():
            groups["skip"].append(suggestion("skip", [source], "事项没有标题"))
            continue
        draft = defaults([source], today)
        best = None
        for event in writable:
            result = score(source, event, draft, day, title_similarity, time_overlap)
            if result and (best is None or result[0] > best[0]):
                best = (*result, event)
        if best is not None:
            _, reason, event = best
            row = suggestion("merge", [source], reason, event_id=event["local_id"])
            groups["merge"].append({**row, "target": {key: event[key] for key in ("title", "start_at")}})
        else:
            buckets[day, source["kind"], source["group"]].append(source)

    for (_, kind, _), entries in buckets.items():
        values = defaults(entries, today)
        if len(entries) > 1:
            reason = "同一天完成，属于同一项目" if kind == "task" else "同一天完成，属于同一待办列表"
            groups["combine"].append(suggestion("combine", entries, reason, values=values))
        else:
            groups["create"].append(suggestion("create", entries, "没有合适的已有日程", values=values))
    return groups
