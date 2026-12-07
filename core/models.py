import hashlib
import json
from datetime import date, datetime, time, timedelta, timezone

CHINA = timezone(timedelta(hours=8))
UNTITLED = "（无标题）"
CONTAINERS = {"event": "calendars", "todo": "todo_lists", "contact": "contact_folders"}
CONTAINER_LABELS = {"event": "日历", "todo": "待办列表", "contact": "联系人文件夹"}
CONTACT_FIELDS = {
    "given_name": "givenName", "surname": "surname", "company_name": "companyName",
    "job_title": "jobTitle", "department": "department", "mobile_phone": "mobilePhone",
    "business_phones": "businessPhones", "home_phones": "homePhones", "emails": "emailAddresses",
}
CONTACT_LISTS = {"business_phones", "home_phones", "emails"}
FIELDS = (
    "kind", "container_id", "container_name", "title", "start_at", "end_at",
    "all_day", "due_date", "location", "notes", "categories", "status", "contact", "importance", "completed_date",
)
EDITABLE = set(FIELDS) - {"kind", "container_name", "completed_date"}
CONTACT_EDITABLE = {"title", "notes", "container_id", "contact"}


def today():
    return datetime.now(CHINA).date()


def dump(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def iso(value):
    return value.isoformat(timespec="seconds")


def local_datetime(value):
    result = datetime.fromisoformat(value)
    return result.astimezone(CHINA).replace(tzinfo=None) if result.tzinfo else result


def fingerprint(item):
    values = [item[key] for key in (
        "kind", "due_date", "start_at", "end_at", "title", "container_id",
    )]
    return hashlib.sha256(dump(values).encode()).hexdigest()


def container_for(kind, identifier, metadata):
    options = metadata.get(CONTAINERS[kind], [])
    label = CONTAINER_LABELS[kind]
    if identifier:
        match = next((option for option in options if option["id"] == identifier), None)
        if not match:
            raise ValueError(f"找不到选择的{label}")
        return match
    return next((option for option in options if option["default"]), {
        "id": "", "name": f"默认{label}",
    })


def contact_values(values, *, clean=False):
    result = {}
    for key in CONTACT_FIELDS:
        if key == "emails":
            result[key] = [
                {"address": entry["address"].strip() if clean else entry["address"],
                 "name": (entry.get("name") or "").strip() if clean else entry.get("name") or ""}
                for entry in values.get(key) or [] if (entry.get("address") or "").strip()
            ]
        elif key in CONTACT_LISTS:
            result[key] = [entry.strip() if clean else entry
                           for entry in values.get(key) or [] if entry and entry.strip()]
        else:
            value = values.get(key) or ""
            result[key] = value.strip() if clean else value
    return result


def normalize(values, metadata):
    kind = values.get("kind", "event")
    if kind not in CONTAINERS:
        raise ValueError("类型应为事件、待办或联系人")
    title = (values.get("title") or "").strip()
    if not title:
        raise ValueError("请填写显示名称" if kind == "contact" else "请填写标题")
    container = container_for(kind, values.get("container_id"), metadata)
    categories = values.get("categories") or []
    if not isinstance(categories, list) or any(not isinstance(c, str) for c in categories):
        raise ValueError("分类应为名称列表")
    item = dict(
        kind=kind, title=title, container_id=container["id"], container_name=container["name"],
        notes=values.get("notes") or "", categories=list(dict.fromkeys(
            c.strip() for c in categories if c.strip()
        )),
        start_at=None, end_at=None, all_day=False, due_date=None, location="", status=None, contact=None,
        importance=None, completed_date=None,
    )
    if kind == "event":
        if not values.get("start_at") or not values.get("end_at"):
            raise ValueError("请填写事件起止日期和时间")
        start = local_datetime(values["start_at"])
        end = local_datetime(values["end_at"])
        all_day = bool(values.get("all_day"))
        if all_day:
            start = datetime.combine(start.date(), time.min)
            end = datetime.combine(end.date(), time.min)
        if end <= start:
            raise ValueError("结束必须晚于开始")
        item.update(start_at=iso(start), end_at=iso(end), all_day=all_day,
                    location=values.get("location") or "")
    elif kind == "todo":
        status = values.get("status") or "notStarted"
        if status not in ("notStarted", "completed"):
            raise ValueError("待办状态应为未完成或已完成")
        due = values.get("due_date")
        importance = values.get("importance")
        if importance not in (None, "low", "normal", "high"):
            raise ValueError("待办重要性无效")
        completed_date = None
        if status == "completed":
            completed_date = values.get("completed_date")
            if not completed_date and (not values.get("local_id") or values.get("status") != values.get("_old_status")):
                completed_date = today().isoformat()
        item.update(due_date=date.fromisoformat(due).isoformat() if due else None, status=status,
                    importance=importance, completed_date=completed_date)
    else:
        item.update(contact=contact_values(values.get("contact") or {}, clean=True), categories=[])
    return item


def shift(item, days=0, minutes=0):
    if item["kind"] == "todo":
        due = item["due_date"]
        return {"due_date": (date.fromisoformat(due) + timedelta(days=days)).isoformat()} if due else {}
    if minutes and item["all_day"]:
        return {}
    delta = timedelta(days=days, minutes=minutes)
    return {key: iso(local_datetime(item[key]) + delta) for key in ("start_at", "end_at")}


def event_times(day, value):
    day = date.fromisoformat(day) if isinstance(day, str) else day
    if not value:
        start = datetime.combine(day, time.min)
        return {"start_at": iso(start), "end_at": iso(start + timedelta(days=1)), "all_day": True}
    import re
    parts = re.split(r"\s*[-–—~～－至]\s*", value.strip())
    if len(parts) > 2:
        raise ValueError("时间格式应为 0110-0330、01:10-03:30 或单个开始时间")
    times = []
    for part in parts:
        if not re.fullmatch(r"(?:\d{2}:?\d{2}(?::\d{2})?|\d:\d{2}(?::\d{2})?)", part):
            raise ValueError("时间格式应为 HHMM 或 HH:MM")
        formatted = f"{int(part.split(':')[0]):02d}:{part.split(':', 1)[1]}" if ":" in part else f"{part[:2]}:{part[2:]}"
        times.append(datetime.combine(day, time.fromisoformat(formatted)))
    start = times[0]
    end = times[1] if len(times) == 2 else start + timedelta(hours=1)
    if end < start:
        end += timedelta(days=1)
    return {"start_at": iso(start), "end_at": iso(end), "all_day": False}
