"""Expiry reminders: things with a validity period (subscriptions, certificates) tracked in the workbench database."""
import calendar
import re
from datetime import date, datetime, timedelta

TABLE = "workbench.expiries"
PERIODS_TABLE = "workbench.expiry_periods"
SCHEMA = f"""
CREATE TABLE IF NOT EXISTS {TABLE} (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
    start_date TEXT, due_date TEXT NOT NULL,
    duration_years INTEGER NOT NULL DEFAULT 0,
    duration_months INTEGER NOT NULL DEFAULT 0,
    duration_days INTEGER NOT NULL DEFAULT 0,
    calc_mode TEXT NOT NULL DEFAULT 'standard',
    remind_days INTEGER NOT NULL DEFAULT 7, repeat TEXT NOT NULL DEFAULT 'none',
    notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
    calendar_id TEXT,
    event_id TEXT
)
"""
PERIODS_SCHEMA = f"""
CREATE TABLE IF NOT EXISTS {PERIODS_TABLE} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    expiry_id INTEGER NOT NULL,
    period_no INTEGER NOT NULL,
    start_date TEXT,
    due_date TEXT NOT NULL,
    duration_years INTEGER NOT NULL DEFAULT 0,
    duration_months INTEGER NOT NULL DEFAULT 0,
    duration_days INTEGER NOT NULL DEFAULT 0,
    renewed_at TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (expiry_id) REFERENCES expiries(id) ON DELETE CASCADE
)
"""
MIGRATIONS = (
    ("start_date", "TEXT"),
    ("duration_years", "INTEGER NOT NULL DEFAULT 0"),
    ("duration_months", "INTEGER NOT NULL DEFAULT 0"),
    ("duration_days", "INTEGER NOT NULL DEFAULT 0"),
    ("calc_mode", "TEXT NOT NULL DEFAULT 'standard'"),
    ("calendar_id", "TEXT"),
    ("event_id", "TEXT"),
)
SYNC_TARGET_KEY = "expiry_sync_calendar_id"
REPEATS = {"none": 0, "monthly": 1, "yearly": 12}
CALC_MODES = ("standard",)
FIELDS = (
    "title", "start_date", "due_date",
    "duration_years", "duration_months", "duration_days",
    "calc_mode", "remind_days", "repeat", "notes", "calendar_id",
)


def ensure_schema(db):
    """Create expiry tables and idempotently add new columns to legacy databases."""
    db.execute(SCHEMA)
    existing = {row["name"] for row in db.execute("PRAGMA workbench.table_info(expiries)").fetchall()}
    for column, definition in MIGRATIONS:
        if column not in existing:
            db.execute(f"ALTER TABLE {TABLE} ADD COLUMN {column} {definition}")
    db.execute(PERIODS_SCHEMA)
    db.execute(f"CREATE INDEX IF NOT EXISTS workbench.idx_expiry_periods_expiry_id ON expiry_periods(expiry_id, period_no)")


DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
DATE_RANGE_ERROR = "日期超出支持范围（0001-01-01 至 9999-12-31）"


def parse_day(text, label="到期日"):
    """Parse a strict four-digit Gregorian date (0001-01-01 through 9999-12-31)."""
    raw = "" if text is None else str(text).strip()
    match = DATE_RE.fullmatch(raw)
    if not match:
        raise ValueError(f"{label}必须是 0001 至 9999 年的有效 YYYY-MM-DD 日期")
    year, month, day = (int(part) for part in match.groups())
    try:
        return date(year, month, day)
    except ValueError:
        raise ValueError(f"{label}必须是 0001 至 9999 年的有效 YYYY-MM-DD 日期") from None


def parse_optional_day(value, label="开始日期"):
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    return parse_day(text, label).isoformat()


def parse_non_neg_int(value, label, *, maximum=1000):
    if value is None or value == "":
        return 0
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= maximum:
        raise ValueError(f"{label}必须是 0 到 {maximum} 的整数")
    return value


def add_months(day, months):
    """Shift ``day`` by whole months, clamping to the last day of a shorter month (Jan 31 → Feb 28/29)."""
    index = day.year * 12 + day.month - 1 + months
    year, month = divmod(index, 12)
    month += 1
    if not 1 <= year <= 9999:
        raise ValueError(DATE_RANGE_ERROR)
    return date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def add_duration(start_day, years=0, months=0, days=0):
    """Compute due date from ``start_day`` plus Gregorian years/months (month-end clamped) and days."""
    base = parse_day(start_day, "开始日期") if not isinstance(start_day, date) else start_day
    shifted = add_months(base, years * 12 + months)
    try:
        result = shifted + timedelta(days=days)
    except OverflowError:
        raise ValueError(DATE_RANGE_ERROR) from None
    return result.isoformat()


def next_due(due, repeat):
    return add_months(parse_day(due), REPEATS[repeat]).isoformat()


def _resolve_dates(start_raw, due_raw, years, months, days):
    start_date = parse_optional_day(start_raw, "开始日期")
    if start_date and (years or months or days):
        # Reject durations that would push a computed date outside the supported year range.
        add_duration(start_date, years, months, days)
    due_text = str(due_raw or "").strip() if due_raw is not None else ""
    if not due_text and start_date and (years or months or days):
        due_date = add_duration(start_date, years, months, days)
    else:
        due_date = parse_day(due_raw).isoformat()
    if start_date and parse_day(due_date) < parse_day(start_date, "开始日期"):
        raise ValueError("截止日期不能早于开始日期")
    return start_date, due_date


def clean(values):
    title = str(values.get("title") or "").strip()
    if not title:
        raise ValueError("请填写标题")
    remind = values.get("remind_days", 7)
    if isinstance(remind, bool) or not isinstance(remind, int) or not 0 <= remind <= 365:
        raise ValueError("提前提醒天数必须是 0 到 365 的整数")
    repeat = values.get("repeat") or "none"
    if repeat not in REPEATS:
        raise ValueError("重复周期只能是不重复、每月或每年")
    calc_mode = values.get("calc_mode") or "standard"
    if calc_mode not in CALC_MODES:
        raise ValueError("计算方式暂不支持")
    years = parse_non_neg_int(values.get("duration_years", 0), "年数")
    months = parse_non_neg_int(values.get("duration_months", 0), "月数")
    days = parse_non_neg_int(values.get("duration_days", 0), "天数", maximum=36600)
    start_date, due_date = _resolve_dates(values.get("start_date"), values.get("due_date"), years, months, days)
    raw_calendar = values.get("calendar_id")
    calendar_id = None if raw_calendar is None else str(raw_calendar).strip()
    return dict(
        title=title, start_date=start_date, due_date=due_date,
        duration_years=years, duration_months=months, duration_days=days,
        calc_mode=calc_mode, remind_days=remind, repeat=repeat,
        notes=str(values.get("notes") or "").strip(),
        calendar_id=calendar_id,
    )


def days_left(row, today):
    return (parse_day(row["due_date"]) - today).days


def is_overdue(row, today):
    return row["status"] == "active" and days_left(row, today) < 0


def is_reminding(row, today):
    """True once today is inside the reminder window (due − remind_days ≤ today), including after the due date."""
    return row["status"] == "active" and days_left(row, today) <= row["remind_days"]


def _synthetic_period(row):
    return {
        "id": None,
        "expiry_id": row["id"],
        "period_no": 1,
        "start_date": row.get("start_date"),
        "due_date": row["due_date"],
        "duration_years": row.get("duration_years", 0),
        "duration_months": row.get("duration_months", 0),
        "duration_days": row.get("duration_days", 0),
        "renewed_at": "",
        "notes": row.get("notes", ""),
    }


def _periods_map(db, expiry_ids):
    if not expiry_ids:
        return {}
    placeholders = ",".join("?" for _ in expiry_ids)
    rows = db.execute(
        f"SELECT * FROM {PERIODS_TABLE} WHERE expiry_id IN ({placeholders}) ORDER BY period_no ASC, id ASC",
        list(expiry_ids),
    ).fetchall()
    grouped = {eid: [] for eid in expiry_ids}
    for row in rows:
        grouped[row["expiry_id"]].append(dict(row))
    return grouped


def _attach_periods(row, periods):
    resolved = periods if periods else [_synthetic_period(row)]
    return dict(row, periods=resolved, period_count=len(resolved))


def listing(db, today, *, include_done=False):
    condition = "" if include_done else " WHERE status = 'active'"
    rows = db.execute(f"SELECT * FROM {TABLE}{condition} ORDER BY due_date, id").fetchall()
    items = [dict(row) for row in rows]
    periods_by_id = _periods_map(db, [item["id"] for item in items])
    return [
        dict(_attach_periods(item, periods_by_id.get(item["id"], [])),
             days_left=days_left(item, today), overdue=is_overdue(item, today),
             reminding=is_reminding(item, today))
        for item in items
    ]


def get(db, expiry_id):
    row = db.execute(f"SELECT * FROM {TABLE} WHERE id = ?", (expiry_id,)).fetchone()
    if row is None:
        raise KeyError("找不到到期事项")
    item = dict(row)
    periods = _periods_map(db, [expiry_id]).get(expiry_id, [])
    return _attach_periods(item, periods)


def _insert_period(db, expiry_id, period_no, *, start_date, due_date,
                   duration_years=0, duration_months=0, duration_days=0,
                   renewed_at="", notes=""):
    cursor = db.execute(
        f"""INSERT INTO {PERIODS_TABLE}
            (expiry_id, period_no, start_date, due_date, duration_years, duration_months, duration_days, renewed_at, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (expiry_id, period_no, start_date, due_date, duration_years, duration_months, duration_days, renewed_at, notes),
    )
    return cursor.lastrowid


def _ensure_initial_period(db, row):
    existing = db.execute(
        f"SELECT id, period_no FROM {PERIODS_TABLE} WHERE expiry_id = ? ORDER BY period_no DESC, id DESC",
        (row["id"],),
    ).fetchall()
    if existing:
        return existing[0]["period_no"]
    _insert_period(
        db, row["id"], 1,
        start_date=row.get("start_date"), due_date=row["due_date"],
        duration_years=row.get("duration_years", 0),
        duration_months=row.get("duration_months", 0),
        duration_days=row.get("duration_days", 0),
        renewed_at="", notes=row.get("notes", ""),
    )
    return 1


def create(db, values):
    cleaned = clean(values)
    cols = ", ".join(FIELDS)
    marks = ", ".join("?" for _ in FIELDS)
    cursor = db.execute(f"INSERT INTO {TABLE} ({cols}) VALUES ({marks})", [cleaned[key] for key in FIELDS])
    expiry_id = cursor.lastrowid
    _insert_period(
        db, expiry_id, 1,
        start_date=cleaned["start_date"], due_date=cleaned["due_date"],
        duration_years=cleaned["duration_years"],
        duration_months=cleaned["duration_months"],
        duration_days=cleaned["duration_days"],
        renewed_at="", notes=cleaned["notes"],
    )
    return get(db, expiry_id)


def update(db, expiry_id, values):
    current = get(db, expiry_id)
    cleaned = clean({**current, **values})
    assignments = ", ".join(f"{key} = ?" for key in FIELDS)
    db.execute(f"UPDATE {TABLE} SET {assignments} WHERE id = ?", [*(cleaned[key] for key in FIELDS), expiry_id])
    latest = db.execute(
        f"SELECT id FROM {PERIODS_TABLE} WHERE expiry_id = ? ORDER BY period_no DESC, id DESC LIMIT 1",
        (expiry_id,),
    ).fetchone()
    if latest is not None:
        db.execute(
            f"""UPDATE {PERIODS_TABLE}
                SET start_date = ?, due_date = ?, duration_years = ?, duration_months = ?, duration_days = ?, notes = ?
                WHERE id = ?""",
            (cleaned["start_date"], cleaned["due_date"],
             cleaned["duration_years"], cleaned["duration_months"], cleaned["duration_days"],
             cleaned["notes"], latest["id"]),
        )
    return get(db, expiry_id)


def delete(db, expiry_id):
    get(db, expiry_id)
    db.execute(f"DELETE FROM {PERIODS_TABLE} WHERE expiry_id = ?", (expiry_id,))
    db.execute(f"DELETE FROM {TABLE} WHERE id = ?", (expiry_id,))


def renew(db, expiry_id, values):
    """Confirm renewal: archive legacy period if missing, update active period, and append a new period row."""
    row = get(db, expiry_id)
    if row["status"] != "active":
        raise ValueError("该事项已处理，无法续期")
    latest_no = _ensure_initial_period(db, row)
    use_prev_due = bool(values.get("use_prev_due", True))
    years = parse_non_neg_int(values.get("duration_years", 0), "年数")
    months = parse_non_neg_int(values.get("duration_months", 0), "月数")
    days = parse_non_neg_int(values.get("duration_days", 0), "天数", maximum=36600)
    raw_start = row["due_date"] if use_prev_due else values.get("start_date")
    start_date, due_date = _resolve_dates(raw_start, values.get("due_date"), years, months, days)
    renewed_at = str(values.get("renewed_at") or "").strip() or datetime.now().strftime("%Y-%m-%d %H:%M")
    notes = str(values.get("notes") or "").strip()
    db.execute(
        f"""UPDATE {TABLE}
            SET start_date = ?, due_date = ?, duration_years = ?, duration_months = ?, duration_days = ?, notes = ?
            WHERE id = ?""",
        (start_date, due_date, years, months, days, notes, expiry_id),
    )
    _insert_period(
        db, expiry_id, latest_no + 1,
        start_date=start_date, due_date=due_date,
        duration_years=years, duration_months=months, duration_days=days,
        renewed_at=renewed_at, notes=notes,
    )
    return get(db, expiry_id)


def update_period(db, expiry_id, period_id, values):
    """Update notes for a specific period (materializing period 1 for legacy items if period_id == 0)."""
    row = get(db, expiry_id)
    notes = str(values.get("notes") or "").strip()
    if period_id == 0:
        _ensure_initial_period(db, row)
        target = db.execute(
            f"SELECT id, period_no FROM {PERIODS_TABLE} WHERE expiry_id = ? ORDER BY period_no ASC, id ASC LIMIT 1",
            (expiry_id,),
        ).fetchone()
    else:
        target = db.execute(
            f"SELECT id, period_no FROM {PERIODS_TABLE} WHERE id = ? AND expiry_id = ?",
            (period_id, expiry_id),
        ).fetchone()
    if target is None:
        raise KeyError("找不到该期记录")
    db.execute(f"UPDATE {PERIODS_TABLE} SET notes = ? WHERE id = ?", (notes, target["id"]))
    latest = db.execute(
        f"SELECT id FROM {PERIODS_TABLE} WHERE expiry_id = ? ORDER BY period_no DESC, id DESC LIMIT 1",
        (expiry_id,),
    ).fetchone()
    if latest is not None and latest["id"] == target["id"]:
        db.execute(f"UPDATE {TABLE} SET notes = ? WHERE id = ?", (notes, expiry_id))
    return get(db, expiry_id)


def done(db, expiry_id, *, close=False):
    """Mark handled. If close=True or repeat=='none', mark status='done'; otherwise advance one repeat cycle."""
    row = get(db, expiry_id)
    if row["status"] != "active":
        raise ValueError("该事项已处理")
    if close or row["repeat"] == "none":
        db.execute(f"UPDATE {TABLE} SET status = 'done' WHERE id = ?", (expiry_id,))
    else:
        db.execute(f"UPDATE {TABLE} SET due_date = ? WHERE id = ?", (next_due(row["due_date"], row["repeat"]), expiry_id))
    return get(db, expiry_id)


def _writable_calendar(catalog, calendar_id):
    if not calendar_id:
        return None
    for entry in (catalog or {}).get("calendars", []):
        if entry.get("id") == calendar_id:
            if entry.get("writable") is False:
                return None
            return entry
    return None


def validate_target_calendar(calendar_id, catalog):
    """Validate that a non-empty calendar_id exists in catalog and is writable."""
    if not calendar_id:
        return ""
    if _writable_calendar(catalog, calendar_id) is None:
        raise ValueError("所选日历不存在或为只读")
    return calendar_id


def get_sync_target(db):
    from core import store as core_store
    return core_store.setting(db, SYNC_TARGET_KEY) or ""


def set_sync_target(db, calendar_id, catalog):
    from core import store as core_store
    cleaned = validate_target_calendar(str(calendar_id or "").strip(), catalog)
    core_store.set_setting(db, SYNC_TARGET_KEY, cleaned)
    return cleaned


def _resolve_target_calendar(row, default_calendar_id):
    raw = row.get("calendar_id")
    if raw is None:
        return default_calendar_id or ""
    return str(raw).strip()


def _event_payload(row, calendar_id):
    due = parse_day(row["due_date"])
    start_at = due.isoformat() + "T00:00:00"
    end_at = (due + timedelta(days=1)).isoformat() + "T00:00:00"
    range_line = f"有效期：{row['start_date']} ~ {row['due_date']}" if row.get("start_date") else f"截止日期：{row['due_date']}"
    lines = [range_line, f"提前提醒：{row['remind_days']} 天"]
    note_text = str(row.get("notes") or "").strip()
    if note_text:
        lines.append(f"本期备注：{note_text}")
    return {
        "kind": "event",
        "title": f"到期：{row['title']}",
        "all_day": True,
        "start_at": start_at,
        "end_at": end_at,
        "container_id": calendar_id,
        "notes": "\n".join(lines),
    }


def _find_event(db, event_id):
    """Return the linked calendar item, or None when the link points at a deleted/missing record."""
    from core import store as core_store
    if not event_id:
        return None
    try:
        return core_store.get_item(db, event_id)
    except (ValueError, KeyError):
        return None


def sync_event(db, row, catalog, *, default_calendar_id=None, delete_when_disabled=False):
    """Create, update, replace (on calendar switch), delete, or detach the linked local calendar event."""
    from core import store as core_store
    if row["status"] != "active":
        return "skipped"
    if default_calendar_id is None:
        default_calendar_id = get_sync_target(db)
    target_id = _resolve_target_calendar(row, default_calendar_id)
    event_id = row.get("event_id")
    if not target_id:
        if event_id:
            if delete_when_disabled:
                remove_linked_event(db, row)
                return "deleted"
            db.execute(f"UPDATE {TABLE} SET event_id = NULL WHERE id = ?", (row["id"],))
            return "detached"
        return "skipped"
    if _writable_calendar(catalog, target_id) is None:
        return "skipped"
    payload = _event_payload(row, target_id)
    existing = _find_event(db, event_id)
    if event_id and existing is None:
        # The linked calendar event was permanently deleted: drop the stale link and create a fresh one.
        db.execute(f"UPDATE {TABLE} SET event_id = NULL WHERE id = ?", (row["id"],))
        event_id = None
    if existing and existing.get("sync_state") != "deleted":
        try:
            core_store.editable(existing)
        except ValueError:
            return "skipped"
        if existing.get("container_id") != target_id:
            # Cross-calendar switch: delete old calendar event and recreate in new calendar
            remove_linked_event(db, row)
            created = core_store.new_item(db, payload, catalog)
            db.execute(f"UPDATE {TABLE} SET event_id = ? WHERE id = ?", (created["local_id"], row["id"]))
            return "replaced"
        updates = {key: value for key, value in payload.items() if key != "kind"}
        core_store.edit(db, existing, updates, catalog)
        return "updated"
    created = core_store.new_item(db, payload, catalog)
    db.execute(f"UPDATE {TABLE} SET event_id = ? WHERE id = ?", (created["local_id"], row["id"]))
    return "created"


def remove_linked_event(db, row):
    """Move linked local calendar event to recycle bin when an expiry is deleted or closed."""
    from core import store as core_store
    event_id = row.get("event_id")
    if not event_id:
        return False
    existing = _find_event(db, event_id)
    removed = False
    if existing and existing.get("sync_state") != "deleted":
        try:
            core_store.delete_item(db, existing)
            removed = True
        except ValueError:
            pass
    db.execute(f"UPDATE {TABLE} SET event_id = NULL WHERE id = ?", (row["id"],))
    return removed


def sync_all(db, catalog, *, delete_old=False):
    """Ensure all active expiries have up-to-date linked calendar events."""
    default_id = get_sync_target(db)
    counts = {"created": 0, "updated": 0, "replaced": 0, "deleted": 0, "skipped": 0, "detached": 0}
    rows = db.execute(f"SELECT * FROM {TABLE} WHERE status = 'active' ORDER BY id").fetchall()
    for row in rows:
        outcome = sync_event(db, dict(row), catalog, default_calendar_id=default_id, delete_when_disabled=delete_old)
        counts[outcome] = counts.get(outcome, 0) + 1
    return {**counts, "calendar_id": default_id}
