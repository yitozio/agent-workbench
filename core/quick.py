"""Turn free text typed into the quick-capture box into calendar events and todos (local rules, no AI).

Each block separated by a blank line becomes one row with kind, date, time, title,
location and notes. Recognised: absolute and relative dates (今天/明天/后天, 下周三, 12月3日, 2026-12-03),
times and ranges (14:00-15:30, 下午2点半到4点), locations (在…/地点：…/@…), notes (备注：…, （…）)
and todo cues (截止/之前/提交/待办/DDL).
"""

import re
import unicodedata
from datetime import date, timedelta

CN_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
WEEKDAYS = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6, "1": 0, "2": 1, "3": 2, "4": 3,
            "5": 4, "6": 5, "7": 6}
NUM = r"[0-9零〇一二两三四五六七八九十]{1,3}"
TODO_CUES = re.compile(r"截止|之前|以前|前完成|前提交|前交|ddl|deadline|待办|todo|提醒我|记得", re.I)
KIND_PREFIX = re.compile(r"^(日程|待办)\s*[:：]\s*")
ITEM_PREFIX = re.compile(r"^\s*(?:[-*•·]|\d{1,3}[.、)）]|[（(]\d{1,3}[)）])\s*")


def number(text):
    """Arabic or simple Chinese numerals up to 99."""
    if text.isdigit():
        return int(text)
    if "十" in text:
        tens, _, ones = text.partition("十")
        return (CN_DIGITS.get(tens, 1) if tens else 1) * 10 + (CN_DIGITS.get(ones, 0) if ones else 0)
    value = 0
    for char in text:
        value = value * 10 + CN_DIGITS[char]
    return value


def split_entries(text):
    blocks = re.split(r"\n[^\S\n]*\n(?:[^\S\n]*\n)*", text.replace("\r\n", "\n").replace("\r", "\n").strip())
    return [block.splitlines() for block in blocks if block.strip()]


def take(pattern, text, flags=0):
    """First match of pattern and the text with that match blanked out."""
    match = re.search(pattern, text, flags)
    if not match:
        return None, text
    return match, text[:match.start()] + " " + text[match.end():]


def find_date(text, today):
    match, rest = take(r"(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?", text)
    if match:
        return date(int(match[1]), int(match[2]), int(match[3])), rest
    match, rest = take(rf"({NUM})\s*月\s*({NUM})\s*[日号]?", text)
    if not match:
        match, rest = take(r"(?<![\d:：])(\d{1,2})\s*[/.]\s*(\d{1,2})(?![\d:：])", text)
    if match:
        month, day = number(match[1]), number(match[2])
        value = date(today.year, month, day)
        if value < today - timedelta(days=60):  # "1月5日" typed in December means next year
            value = date(today.year + 1, month, day)
        return value, rest
    match, rest = take(r"大后天|后天|明天|明日|今天|今日|今晚|明早|明晚", text)
    if match:
        offset = {"今": 0, "明": 1, "后": 2, "大": 3}[match[0][0]]
        return today + timedelta(days=offset), rest
    match, rest = take(r"(下下|下|这|本)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天1-7])", text)
    if match:
        target = WEEKDAYS[match[2]]
        monday = today - timedelta(days=today.weekday())
        if match[1] == "下":
            return monday + timedelta(days=7 + target), rest
        if match[1] == "下下":
            return monday + timedelta(days=14 + target), rest
        value = monday + timedelta(days=target)
        if not match[1] and value < today:
            value += timedelta(days=7)
        return value, rest
    match, rest = take(rf"({NUM})\s*[日号](?![\d])", text)
    if match:
        day = number(match[1])
        value = date(today.year, today.month, day)
        if value < today:
            month = today.month % 12 + 1
            value = date(today.year + (today.month == 12), month, day)
        return value, rest
    return None, text


def clock(hour, minute, period):
    hour = number(hour)
    if period in ("下午", "晚上", "傍晚", "今晚", "明晚") and hour < 12:
        hour += 12
    elif period == "中午" and hour < 6:
        hour += 12
    elif period in ("凌晨", "早上", "上午", "早晨", "明早") and hour == 12:
        hour = 0
    return f"{hour:02d}:{minute:02d}"


def minutes(text):
    if not text:
        return 0
    if text in ("半",):
        return 30
    if text in ("一刻", "1刻"):
        return 15
    if text in ("三刻", "3刻"):
        return 45
    return number(text.rstrip("分"))


PERIOD = r"(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|今晚|明晚|明早)?"
POINT = rf"({NUM})\s*(?:[:：]\s*(\d{{2}})|\s*[点时]\s*(半|[一三1-3]刻|{NUM}分?)?)"


def find_time(text, period_hint=""):
    pattern = rf"{PERIOD}\s*{POINT}(?:\s*(?:-|–|—|~|～|至|到)\s*{PERIOD}\s*{POINT})?"
    for match in re.finditer(pattern, text):
        # A bare number is not a time: require ":" or 点/时.
        if match[3] is None and "点" not in match[0] and "时" not in match[0]:
            continue
        period = match[1] or period_hint
        start = clock(match[2], int(match[3]) if match[3] else minutes(match[4]), period)
        value = start
        if match[6]:
            end_period = match[5] or period
            end = clock(match[6], int(match[7]) if match[7] else minutes(match[8]), end_period)
            if end <= start and not match[5] and int(start[:2]) < 12:
                end = clock(match[6], int(end[3:]), "下午")
            value = f"{start}-{end}"
        return value, text[:match.start()] + " " + text[match.end():]
    return "", text


def find_location(text):
    match, rest = take(r"(?:地点|地址|位置|会议室)\s*[:：]\s*([^，,。;；\s]+(?:\s[^，,。;；\s]+)?)", text)
    if match:
        return match[1].strip(), rest
    match, rest = take(r"[@＠]\s*([^，,。;；\s]+)", text)
    if match:
        return match[1].strip(), rest
    match, rest = take(r"(?:^|[\s，,])(?:在|于)\s*([^\s，,。;；]{2,20}?)(?=(?:开会|见面|集合|参加|举行|讨论|上课|吃饭|开|见|[\s，,。;；]|$))", text)
    if match:
        return match[1].strip(), rest
    return "", text


def find_notes(text):
    notes = []
    match, text = take(r"(?:备注|说明|注)\s*[:：]\s*(.+)$", text)
    if match:
        notes.append(match[1].strip())
    while True:
        match, rest = take(r"[（(]([^（）()]{1,200})[)）]", text)
        if not match:
            break
        notes.insert(0, match[1].strip())
        text = rest
    return "\n".join(notes), text


def clean_title(text):
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"^[\s，,。:：;；、\-—]+|[\s，,。:：;；、\-—]+$", "", text)
    text = re.sub(r"\s*([，,。;；])\s*(?=[，,。;；])", "", text)
    return text.strip()


def extract_line(line, today):
    notes, text = find_notes(line)
    day, text = find_date(text, today)
    period = next((word for word in ("今晚", "明晚", "明早") if word in line), "")
    hour, text = find_time(text, period)
    location, text = find_location(text)
    # 「周五前 交报告」: a date directly followed by 前 is a deadline.
    todo_cue = TODO_CUES.search(line) or (day is not None and re.match(r"\s*前", text))
    return day, hour, location, notes, text, bool(todo_cue)


def parse_entry(line, today, default_kind):
    return parse_block([line], today, default_kind)


def entry_from_fields(line, today, kind, fields):
    day, hour, location, notes, text, _ = fields
    if kind == "todo":
        hour = ""
        text = re.sub(r"(?:截止(?:日期|时间)?|之前|以前|ddl|deadline|待办(?!\d)|todo(?!\d)|提醒我|记得)[:：]?", " ", text, flags=re.I)
        text = re.sub(r"^\s*前\s*", " ", text)
    title = clean_title(text) or clean_title(line)
    hints = []
    if day is None:
        day = today
        hints.append("没有识别到日期，先按今天")
    return {"kind": kind, "date": day.isoformat(), "time": hour, "title": title, "location": location,
            "notes": notes, "hint": "；".join(hints)}


def parse_block(lines, today, default_kind):
    first = ITEM_PREFIX.sub("", lines[0]).strip() or lines[0].strip()
    prefix = KIND_PREFIX.match(first)
    if prefix:
        first = KIND_PREFIX.sub("", first, count=1)
    fields = extract_line(first, today)
    details = []
    for line in lines[1:]:
        try:
            details.append(extract_line(line.strip(), today))
        except ValueError:
            details.append((None, "", "", "", line, bool(TODO_CUES.search(line))))
    if prefix:
        kind = "todo" if prefix[1] == "待办" else "event"
    elif fields[-1] or any(detail[-1] for detail in details):
        kind = "todo"
    elif fields[1] or any(detail[1] for detail in details):
        kind = "event"
    else:
        kind = default_kind
    row = entry_from_fields(first, today, kind, fields)
    has_date = not row["hint"]
    has_time = bool(fields[1])
    notes = [row["notes"]] if row["notes"] else []
    location_candidates = []
    for line, (day, hour, location, note, rest, _) in zip(lines[1:], details):
        original = line.strip()
        duplicate = ((day is not None and has_date) or (hour and has_time)
                     or (location and row["location"]))
        if day is not None and not has_date:
            row.update(date=day.isoformat(), hint="")
            has_date = True
        if hour and not has_time:
            if row["kind"] == "event":
                row["time"] = hour
            has_time = True
        if location and not row["location"]:
            row["location"] = location

        # An unmarked short line can supply a missing place if the block has a date or time.
        if (not (day or hour or location or note or TODO_CUES.search(original)) and len(original) <= 20
                and not any(char.isdigit() or unicodedata.category(char).startswith("P") for char in original)):
            location_candidates.append(len(notes))
        if duplicate or clean_title(rest):
            notes.append(original)
        elif note:
            notes.append(note)
    if not row["location"] and (has_date or has_time) and location_candidates:
        row["location"] = notes.pop(location_candidates[0])
    row["notes"] = "\n".join(notes)
    return row


def parse_text(text, today, default_kind="event"):
    if default_kind not in ("event", "todo"):
        raise ValueError("未知的类型")
    rows = []
    for lines in split_entries(text):
        try:
            rows.append(parse_block(lines, today, default_kind))
        except ValueError:
            rows.append({"kind": default_kind, "date": today.isoformat(), "time": "", "title": ITEM_PREFIX.sub("", lines[0]).strip(),
                         "location": "", "notes": "\n".join(lines[1:]), "hint": "日期无法识别，先按今天"})
    if len(rows) > 500:
        raise ValueError("一次最多识别 500 条")
    return rows


def as_import_rows(rows):
    """Rows in the shape the CSV import understands, so they share its checks and duplicate detection."""
    table = [["日期", "时间", "标题", "地点", "备注", "类型", "日历"]]
    for row in rows:
        table.append([row.get("date", ""), row.get("time", "") if row.get("kind") == "event" else "",
                      row.get("title", ""), row.get("location", ""), row.get("notes", ""),
                      "待办" if row.get("kind") == "todo" else "事件", row.get("container", "")])
    return table
