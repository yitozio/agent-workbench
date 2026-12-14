import csv
import io
import re
from datetime import date, datetime, time

import pandas as pd

from .models import CONTAINER_LABELS, container_for, event_times, fingerprint, normalize
from .store import list_items, metadata, new_item, record_undo

COLUMNS = {
    "date": ("日期", "date", "due_date"),
    "time": ("时间", "time"),
    "title": ("标题", "title", "subject"),
    "location": ("地点", "location"),
    "notes": ("备注", "notes"),
    "container": ("日历", "待办列表", "calendar", "list", "container", "todo_list"),
    "categories": ("分类", "category", "categories"),
    "kind": ("类型", "type", "kind"),
}
HEADERS = {label: key for key, aliases in COLUMNS.items() for label in aliases}


def cell(value):
    if value is None or pd.isna(value):
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def parse_date(value):
    if isinstance(value, (date, datetime)):
        return value.date() if isinstance(value, datetime) else value
    text = cell(value).replace("/", "-")
    if re.fullmatch(r"\d{6}", text):
        text = "20" + text
    if re.fullmatch(r"\d{8}", text):
        text = f"{text[:4]}-{text[4:6]}-{text[6:]}"
    parts = text.split("-")
    if len(parts) == 3 and all(part.isdigit() for part in parts) and len(parts[0]) == 4:
        return date(*map(int, parts))
    raise ValueError("日期格式应为 YYMMDD、YYYYMMDD 或 YYYY-MM-DD")


def source_rows(data, filename):
    if filename.lower().endswith((".xlsx", ".xlsm")):
        frame = pd.read_excel(io.BytesIO(data), engine="openpyxl", header=None, dtype=object,
                              keep_default_na=False)
        return list(frame.itertuples(index=False, name=None))
    if filename and not filename.lower().endswith((".csv", ".tsv", ".txt")):
        raise ValueError("请选择 CSV 或 Excel（.xlsx）文件")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("gb18030")
    dialect = "excel-tab" if "\t" in text.partition("\n")[0] else "excel"
    return list(csv.reader(io.StringIO(text, newline=""), dialect=dialect, strict=True))


def resolve_kind(value):
    match value.casefold():
        case "" | "事件" | "event":
            return "event"
        case "待办" | "todo" | "task" | "to do":
            return "todo"
        case _:
            raise ValueError("类型应为事件或待办")


def prepare(db, rows, *, quick_allow=None):
    catalog = metadata(db)
    categories = {row["name"] for row in catalog["categories"]} | set(catalog["pending_categories"])
    seen = set()
    for item in list_items(db):
        if item["sync_state"] != "deleted":
            resolved = item if item["container_id"] else {
                **item, "container_id": container_for(item["kind"], "", catalog)["id"],
            }
            seen.add(fingerprint(resolved))
        if item["baseline"]:
            seen.add(fingerprint(item["baseline"]))
    headers = list(COLUMNS)
    preview = []
    header_found = False
    for number, values in enumerate(rows, 1):
        raw = [cell(value) for value in values]
        if not any(raw):
            continue
        if not preview and not header_found:
            translated = [HEADERS.get(value.casefold()) for value in raw]
            if "title" in translated and "date" in translated:
                headers = translated
                header_found = True
                continue
        row = dict(zip(headers, values))
        result = dict(row=number, title=cell(row.get("title")), status="error", message="")
        try:
            day = parse_date(row.get("date"))
            kind = resolve_kind(cell(row.get("kind")))
            if not result["title"]:
                raise ValueError("请填写标题")
            name = cell(row.get("container"))
            options = catalog["calendars" if kind == "event" else "todo_lists"]
            matches = [option for option in options if option["name"] == name]
            if quick_allow is not None:
                by_id = [option for option in options if option["id"] == name]
                if by_id:
                    matches = by_id
            if name and len(matches) != 1:
                raise ValueError(f"目标「{name}」重名，请在表格中选择" if matches else
                                 f"找不到「{name}」，请在 Outlook 新建后拉取")
            target_id = matches[0]["id"] if matches else ""
            if quick_allow is not None:
                target = container_for(kind, target_id, catalog)
                allowed = quick_allow[kind]
                if target.get("writable") is False or (allowed and target["id"] not in allowed):
                    raise ValueError(f"该{CONTAINER_LABELS[kind]}不可写入")
            tags = list(dict.fromkeys(tag.strip() for tag in
                                      re.split(r"[,，、;；]", cell(row.get("categories")))
                                      if tag.strip()))
            item = dict(
                kind=kind, container_id=target_id,
                title=result["title"], location=cell(row.get("location")),
                notes=cell(row.get("notes")), categories=tags,
            )
            if kind == "event":
                raw_time = row.get("time")
                formatted = raw_time.strftime("%H:%M:%S") if isinstance(raw_time, time) else cell(raw_time)
                if formatted.isdigit() and len(formatted) in (1, 2, 3):
                    formatted = formatted.zfill(4)
                item.update(event_times(day, formatted))
            else:
                if cell(row.get("time")):
                    raise ValueError("待办仅支持截止日期，时间列应留空")
                item["due_date"] = day.isoformat()
            item = normalize(item, catalog)
            key = fingerprint(item)
            missing = [tag for tag in tags if tag not in categories]
            result.update(item=item, status="duplicate" if key in seen else "new",
                          missing_categories=missing)
            if key in seen:
                result["message"] = "已有相同条目"
            elif missing:
                result["message"] = "需新建分类 " + "、".join(missing)
            seen.add(key)
        except (ValueError, OverflowError) as error:
            result["message"] = str(error)
        preview.append(result)
    return preview


def commit_import(db, preview, create_categories):
    catalog = metadata(db)
    known = {row["name"] for row in catalog["categories"]} | set(catalog["pending_categories"])
    existing = {item["fingerprint"] for item in list_items(db) if item["sync_state"] != "deleted"}
    created = {}
    categories = []
    for row in preview:
        if row["status"] != "new":
            continue
        item = normalize(row["item"], catalog)
        key = fingerprint(item)
        if key in existing:
            continue
        missing = set(item["categories"]) - known
        if missing and not create_categories:
            continue
        for name in sorted(missing):
            db.execute("INSERT INTO pending_categories VALUES (?)", (name,))
            known.add(name)
            categories.append(name)
        saved = new_item(db, item, catalog)
        existing.add(key)
        created[saved["local_id"]] = None
    record_undo(db, created, categories)
    return len(created)
