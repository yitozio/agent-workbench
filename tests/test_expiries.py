import sqlite3
from datetime import date

import pytest
from fastapi.testclient import TestClient

from web.app import create_app
from workbench import expiries


def row(due, remind=7, status="active", repeat="none"):
    return dict(due_date=due, remind_days=remind, status=status, repeat=repeat)


def test_reminder_window_and_overdue():
    today = date(2026, 12, 10)
    assert not expiries.is_reminding(row("2026-12-18"), today)
    assert expiries.is_reminding(row("2026-12-17"), today)
    assert expiries.is_reminding(row("2026-12-10"), today)
    assert not expiries.is_overdue(row("2026-12-10"), today)
    assert expiries.is_overdue(row("2026-12-09"), today)
    assert expiries.is_reminding(row("2026-12-09"), today)
    assert not expiries.is_reminding(row("2026-12-11", remind=0), today)
    assert expiries.is_reminding(row("2026-12-10", remind=0), today)
    assert not expiries.is_reminding(row("2026-12-09", status="done"), today)
    assert not expiries.is_overdue(row("2026-12-09", status="done"), today)
    assert expiries.days_left(row("2026-12-13"), today) == 3


@pytest.mark.parametrize(("due", "repeat", "expected"), [
    ("2026-01-31", "monthly", "2026-02-28"),
    ("2028-01-31", "monthly", "2028-02-29"),
    ("2026-12-15", "monthly", "2027-01-15"),
    ("2026-02-28", "yearly", "2027-02-28"),
    ("2028-02-29", "yearly", "2029-02-28"),
])
def test_next_due(due, repeat, expected):
    assert expiries.next_due(due, repeat) == expected


@pytest.mark.parametrize(("start", "years", "months", "days", "expected"), [
    ("2026-01-31", 0, 1, 0, "2026-02-28"),
    ("2028-01-31", 0, 1, 0, "2028-02-29"),
    ("2028-02-29", 1, 0, 0, "2029-02-28"),
    ("2026-01-31", 0, 1, 5, "2026-03-05"),
    ("2026-12-01", 1, 2, 10, "2028-02-11"),
])
def test_add_duration(start, years, months, days, expected):
    assert expiries.add_duration(start, years, months, days) == expected


def test_clean_rejects_bad_values():
    good = dict(title=" 域名 ", due_date="2026-12-31")
    assert expiries.clean(good) == dict(
        title="域名", start_date=None, due_date="2026-12-31",
        duration_years=0, duration_months=0, duration_days=0,
        calc_mode="standard", remind_days=7, repeat="none", notes="", calendar_id=None,
    )
    computed = expiries.clean(dict(title="证书", start_date="2026-01-31", duration_months=1))
    assert computed["due_date"] == "2026-02-28"
    for bad in (
        dict(good, title=" "),
        dict(good, due_date="2026-02-30"),
        dict(good, start_date="2027-01-01", due_date="2026-12-31"),
        dict(good, duration_months=-1),
        dict(good, duration_days=True),
        dict(good, calc_mode="legal"),
        dict(good, remind_days=-1),
        dict(good, remind_days=True),
        dict(good, repeat="weekly"),
    ):
        with pytest.raises(ValueError):
            expiries.clean(bad)


def test_legacy_migration_and_smooth_upgrade(tmp_path):
    wb_db = tmp_path / "data" / "workbench.sqlite3"
    wb_db.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(wb_db) as conn:
        conn.execute("""
            CREATE TABLE expiries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                due_date TEXT NOT NULL,
                remind_days INTEGER NOT NULL DEFAULT 7,
                repeat TEXT NOT NULL DEFAULT 'none',
                notes TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'active'
            )
        """)
        conn.execute(
            "INSERT INTO expiries (title, due_date, remind_days, repeat, notes, status) VALUES (?, ?, ?, ?, ?, ?)",
            ("旧证书", "2026-05-01", 10, "yearly", "旧备注", "active"),
        )
        conn.commit()

    client = TestClient(create_app(home=tmp_path))
    listed = client.get("/api/expiries").json()["expiries"]
    assert len(listed) == 1
    legacy = listed[0]
    assert legacy["calc_mode"] == "standard"
    assert legacy["period_count"] == 1
    assert legacy["periods"][0]["notes"] == "旧备注"

    renewed = client.post(f"/api/expiries/{legacy['id']}/renew", json={
        "use_prev_due": True,
        "duration_years": 1,
        "renewed_at": "2026-04-28 10:00",
        "notes": "第二期新备注",
    }).json()
    assert renewed["start_date"] == "2026-05-01"
    assert renewed["due_date"] == "2027-05-01"
    assert renewed["period_count"] == 2
    assert [p["period_no"] for p in renewed["periods"]] == [1, 2]
    assert renewed["periods"][0]["notes"] == "旧备注"
    assert renewed["periods"][1]["notes"] == "第二期新备注"
    assert renewed["periods"][1]["renewed_at"] == "2026-04-28 10:00"


def test_expiry_api_and_periods(tmp_path):
    client = TestClient(create_app(home=tmp_path))
    created = client.post("/api/expiries", json={
        "title": "域名续费",
        "start_date": "2026-01-31",
        "duration_months": 1,
        "repeat": "monthly",
        "notes": "首期",
    })
    assert created.status_code == 200
    body = created.json()
    assert body["due_date"] == "2026-02-28"
    assert body["remind_days"] == 7 and body["status"] == "active"
    assert body["period_count"] == 1
    assert body["periods"][0]["notes"] == "首期"

    assert client.post("/api/expiries", json={"title": "", "due_date": "2026-01-31"}).status_code == 400
    edited = client.put(f"/api/expiries/{body['id']}", json={"remind_days": 3})
    assert edited.json()["remind_days"] == 3 and edited.json()["title"] == "域名续费"

    # Backward-compatible /done for repeating items
    stepped = client.post(f"/api/expiries/{body['id']}/done").json()
    assert stepped["due_date"] == "2026-03-28" and stepped["status"] == "active"

    # Explicit renew with custom start_date
    renewed = client.post(f"/api/expiries/{body['id']}/renew", json={
        "use_prev_due": False,
        "start_date": "2026-04-01",
        "duration_months": 2,
        "renewed_at": "2026-03-29 09:30",
        "notes": "第2期续费",
    }).json()
    assert renewed["start_date"] == "2026-04-01"
    assert renewed["due_date"] == "2026-06-01"
    assert renewed["period_count"] == 2
    p1_id = renewed["periods"][0]["id"]
    p2_id = renewed["periods"][1]["id"]

    # Edit first period's note independently
    updated_p1 = client.put(f"/api/expiries/{body['id']}/periods/{p1_id}", json={"notes": "首期补录发票"}).json()
    assert updated_p1["periods"][0]["notes"] == "首期补录发票"
    assert updated_p1["periods"][1]["notes"] == "第2期续费"
    assert updated_p1["notes"] == "第2期续费"

    # Edit latest period's note syncs main item notes
    updated_p2 = client.put(f"/api/expiries/{body['id']}/periods/{p2_id}", json={"notes": "第2期更新"}).json()
    assert updated_p2["notes"] == "第2期更新"

    # Close repeating item explicitly
    closed = client.post(f"/api/expiries/{body['id']}/done?close=1").json()
    assert closed["status"] == "done"
    assert client.post(f"/api/expiries/{body['id']}/renew", json={"due_date": "2026-07-01"}).status_code == 400

    once = client.post("/api/expiries", json={"title": "证件", "due_date": "2026-03-01"}).json()
    assert client.post(f"/api/expiries/{once['id']}/done").json()["status"] == "done"
    assert client.post(f"/api/expiries/{once['id']}/done").status_code == 400

    listed = client.get("/api/expiries").json()
    assert listed["expiries"] == []

    # Delete cleans up periods table too
    assert client.delete(f"/api/expiries/{body['id']}").json() == {"ok": True}
    with sqlite3.connect(tmp_path / "data" / "workbench.sqlite3") as conn:
        count = conn.execute("SELECT COUNT(*) FROM expiry_periods WHERE expiry_id = ?", (body["id"],)).fetchone()[0]
        assert count == 0
    assert client.put("/api/expiries/999", json={"title": "x"}).status_code == 404
    assert client.delete("/api/expiries/999").status_code == 404


def test_expiry_calendar_sync_lifecycle(tmp_path):
    from core import store as core_store

    client = TestClient(create_app(home=tmp_path))
    cal_db = tmp_path / "data" / "calendar.sqlite3"
    s = core_store.Store(cal_db)
    with s.transaction() as db:
        core_store.refresh_metadata(db, {
            "calendars": [
                {"id": "cal-exp", "name": "到期日历", "default": False, "writable": True},
                {"id": "cal-alt", "name": "备用日历", "default": True, "writable": True},
                {"id": "cal-ro", "name": "只读日历", "default": False, "writable": False},
            ],
            "todo_lists": [],
            "contact_folders": [],
        })

    # Pre-existing active expiry before target is set
    pre = client.post("/api/expiries", json={
        "title": "存量证书",
        "due_date": "2026-12-30",
        "notes": "老备注",
    }).json()
    assert pre["event_id"] is None

    # Read-only calendar rejected
    assert client.put("/api/expiries/sync-target", json={"calendar_id": "cal-ro"}).status_code == 400
    assert client.post("/api/expiries", json={"title": "x", "due_date": "2026-12-30", "calendar_id": "cal-ro"}).status_code == 400

    # Set global sync target -> bulk creates event for pre-existing active expiry
    resp = client.put("/api/expiries/sync-target", json={"calendar_id": "cal-exp", "sync_all": True})
    assert resp.status_code == 200
    assert resp.json()["calendar_id"] == "cal-exp"
    assert resp.json()["sync"]["created"] == 1
    assert client.get("/api/expiries/sync-target").json() == {"calendar_id": "cal-exp"}

    pre_after = client.get(f"/api/expiries/{pre['id']}").json()
    assert pre_after["event_id"]
    with s.read() as db:
        ev = core_store.get_item(db, pre_after["event_id"])
    assert ev["title"] == "到期：存量证书"
    assert ev["all_day"] is True
    assert ev["start_at"] == "2026-12-30T00:00:00"
    assert ev["end_at"] == "2026-12-31T00:00:00"
    assert ev["container_id"] == "cal-exp"
    assert ev["sync_state"] == "new"

    # Edit expiry updates linked event
    edited = client.put(f"/api/expiries/{pre['id']}", json={"title": "存量证书V2", "due_date": "2026-12-31"}).json()
    with s.read() as db:
        ev = core_store.get_item(db, edited["event_id"])
    assert ev["title"] == "到期：存量证书V2"
    assert ev["start_at"] == "2026-12-31T00:00:00"

    # Renew deletes old period event and creates a brand-new event for the new due date
    old_event_id = edited["event_id"]
    renewed = client.post(f"/api/expiries/{pre['id']}/renew", json={
        "use_prev_due": True,
        "duration_months": 1,
        "notes": "续期备注",
    }).json()
    assert renewed["event_id"] != old_event_id
    with s.read() as db:
        old_ev = core_store.get_item(db, old_event_id)
        ev = core_store.get_item(db, renewed["event_id"])
    assert old_ev["sync_state"] == "deleted"
    assert ev["sync_state"] == "new"
    assert ev["start_at"] == "2027-01-31T00:00:00"
    assert "续期备注" in ev["notes"]

    # Switching global sync target (cal-exp -> cal-alt) deletes old calendar event and recreates in new calendar
    before_switch_id = renewed["event_id"]
    sw = client.put("/api/expiries/sync-target", json={"calendar_id": "cal-alt", "sync_all": True}).json()
    assert sw["sync"]["replaced"] == 1
    after_sw = client.get(f"/api/expiries/{pre['id']}").json()
    assert after_sw["event_id"] != before_switch_id
    with s.read() as db:
        assert core_store.get_item(db, before_switch_id)["sync_state"] == "deleted"
        new_sw_ev = core_store.get_item(db, after_sw["event_id"])
    assert new_sw_ev["container_id"] == "cal-alt"
    assert new_sw_ev["sync_state"] == "new"

    # Conflict protection: mark linked event conflict -> update does not crash
    with s.transaction() as db:
        ev_cur = core_store.get_item(db, after_sw["event_id"])
        ev_cur["sync_state"] = "conflict"
        core_store.save(db, ev_cur)
    assert client.put(f"/api/expiries/{pre['id']}", json={"notes": "冲突期间改备注"}).status_code == 200
    assert client.post("/api/expiries/sync-all").json()["skipped"] == 1

    # Switch single item to explicit opt-out detaches without deleting event
    detached = client.put(f"/api/expiries/{pre['id']}", json={"calendar_id": ""}).json()
    assert detached["event_id"] is None

    # Create new item with explicit override calendar_id
    other = client.post("/api/expiries", json={
        "title": "指定日历项",
        "due_date": "2027-02-10",
        "calendar_id": "cal-alt",
    }).json()
    assert other["event_id"]
    with s.read() as db:
        ev_other = core_store.get_item(db, other["event_id"])
    assert ev_other["container_id"] == "cal-alt"

    # Turning global target off with delete_old=True deletes active linked events
    global_item = client.post("/api/expiries", json={"title": "全局跟随项", "due_date": "2027-04-01"}).json()
    assert global_item["event_id"]
    off_res = client.put("/api/expiries/sync-target", json={"calendar_id": "", "sync_all": True, "delete_old": True}).json()
    assert off_res["sync"]["deleted"] == 1
    with s.read() as db:
        assert core_store.get_item(db, global_item["event_id"])["sync_state"] == "deleted"

    # Mark done (close=1) deletes linked event
    client.post(f"/api/expiries/{other['id']}/done?close=1")
    with s.read() as db:
        assert core_store.get_item(db, other["event_id"])["sync_state"] == "deleted"

    # Delete expiry deletes linked event (restore target first)
    client.put("/api/expiries/sync-target", json={"calendar_id": "cal-exp", "sync_all": True})
    third = client.post("/api/expiries", json={"title": "待删项", "due_date": "2027-03-01"}).json()
    assert third["event_id"]
    client.delete(f"/api/expiries/{third['id']}")
    with s.read() as db:
        assert core_store.get_item(db, third["event_id"])["sync_state"] == "deleted"


@pytest.mark.parametrize(("start", "years", "months", "days"), [
    ("2028-02-29", 1, 0, 0),
    ("2024-01-31", 0, 1, 0),
    ("9999-12-31", 0, 0, 0),
])
def test_add_duration_in_range(start, years, months, days):
    assert expiries.add_duration(start, years, months, days)


@pytest.mark.parametrize(("start", "years", "months", "days"), [
    ("9999-12-31", 1, 0, 0),
    ("9999-12-01", 0, 1, 0),
    ("9999-12-31", 0, 0, 1),
    ("202707-07-07", 0, 0, 0),
    ("2026-02-29", 0, 0, 0),
])
def test_add_duration_rejects_overflow_and_invalid_dates(start, years, months, days):
    with pytest.raises(ValueError):
        expiries.add_duration(start, years, months, days)


@pytest.mark.parametrize("bad_date", [
    "202707-07-07", "10000-01-01", "0000-01-01", "2026-02-29", "2026-04-31",
    "2026-13-01", "2026-00-10", "2026-12-00", "2026-12-31T00:00", "20261231", "",
])
def test_date_validation_rejects_six_digit_and_invalid_dates(bad_date):
    with pytest.raises(ValueError):
        expiries.clean(dict(title="样例", due_date=bad_date))
    assert expiries.clean(dict(title="闰日", due_date="2028-02-29"))["due_date"] == "2028-02-29"
    assert expiries.clean(dict(title="边界", due_date="9999-12-31"))["due_date"] == "9999-12-31"
    assert expiries.clean(dict(title="最早", due_date="0001-01-01"))["due_date"] == "0001-01-01"


def test_date_api_rejects_invalid_and_overflow(tmp_path):
    client = TestClient(create_app(home=tmp_path))
    for payload in (
        {"title": "六位年", "due_date": "202707-07-07"},
        {"title": "越界年", "due_date": "10000-01-01"},
        {"title": "无效日", "due_date": "2026-02-30"},
        {"title": "无截止", "start_date": "2026-01-01", "duration_years": 0},
        {"title": "倒置", "start_date": "2026-12-31", "due_date": "2026-01-01"},
        {"title": "可空开始坏值", "start_date": "202707-01-01", "due_date": "2026-12-31"},
        {"title": "推算溢出", "start_date": "9999-12-31", "duration_years": 1},
    ):
        resp = client.post("/api/expiries", json=payload)
        assert resp.status_code == 400, (payload, resp.text)
    # Explicit due date still rejects a duration that would overflow when recomputed.
    resp = client.post("/api/expiries", json={
        "title": "溢出区间", "start_date": "9999-12-31", "due_date": "9999-12-31", "duration_years": 1,
    })
    assert resp.status_code == 400
    ok = client.post("/api/expiries", json={"title": "闰日", "start_date": "2028-02-29", "duration_years": 1})
    assert ok.status_code == 200 and ok.json()["due_date"] == "2029-02-28"


def test_expiry_rename_updates_only_current_item_and_preserves_links(tmp_path):
    from core import store as core_store

    client = TestClient(create_app(home=tmp_path))
    cal_db = tmp_path / "data" / "calendar.sqlite3"
    s = core_store.Store(cal_db)
    with s.transaction() as db:
        core_store.refresh_metadata(db, {
            "calendars": [{"id": "cal-default", "name": "默认同步", "default": True, "writable": True}],
            "todo_lists": [], "contact_folders": [],
        })
    assert client.put("/api/expiries/sync-target",
                      json={"calendar_id": "cal-default", "sync_all": True}).status_code == 200

    # Single period, no start date, follows the default sync calendar.
    single = client.post("/api/expiries", json={"title": "旧名称", "due_date": "2027-02-10", "notes": "保留备注"}).json()
    assert single["start_date"] is None and single["calendar_id"] is None and single["event_id"]
    single_event = single["event_id"]
    renamed = client.put(f"/api/expiries/{single['id']}", json={
        "title": "新名称", "start_date": None, "due_date": "2027-02-10",
        "duration_years": 0, "duration_months": 0, "duration_days": 0,
        "calc_mode": "standard", "remind_days": 7, "repeat": "none", "calendar_id": None, "notes": "保留备注",
    })
    assert renamed.status_code == 200, renamed.text
    body = renamed.json()
    assert body["id"] == single["id"] and body["title"] == "新名称"
    assert body["start_date"] is None and body["calendar_id"] is None
    assert body["period_count"] == 1 and body["notes"] == "保留备注"
    assert body["periods"][0]["notes"] == "保留备注"
    assert body["event_id"] == single_event
    with s.read() as db:
        assert core_store.get_item(db, single_event)["title"] == "到期：新名称"
    assert [item["id"] for item in client.get("/api/expiries").json()["expiries"]] == [single["id"]]

    # Multi-period item keeps its periods and linked event.
    multi = client.post("/api/expiries", json={
        "title": "多期旧名", "start_date": "2026-01-31", "duration_months": 1, "repeat": "monthly", "notes": "一期备注",
    }).json()
    multi = client.post(f"/api/expiries/{multi['id']}/renew", json={
        "use_prev_due": True, "duration_months": 1, "renewed_at": "2026-02-28 09:00", "notes": "二期备注",
    }).json()
    assert multi["period_count"] == 2
    multi_event = multi["event_id"]
    renamed_multi = client.put(f"/api/expiries/{multi['id']}", json={"title": "多期新名"}).json()
    assert renamed_multi["id"] == multi["id"] and renamed_multi["title"] == "多期新名"
    assert renamed_multi["period_count"] == 2
    assert [p["notes"] for p in renamed_multi["periods"]] == ["一期备注", "二期备注"]
    assert renamed_multi["event_id"] == multi_event
    with s.read() as db:
        assert core_store.get_item(db, multi_event)["title"] == "到期：多期新名"

    # Permanently deleted linked calendar event no longer blocks a rename with "条目不存在".
    with s.transaction() as db:
        core_store.remove(db, multi_event)
    fixed = client.put(f"/api/expiries/{multi['id']}", json={"title": "事件丢失后改名"})
    assert fixed.status_code == 200, fixed.text
    repaired = fixed.json()
    assert repaired["id"] == multi["id"] and repaired["title"] == "事件丢失后改名"
    assert repaired["period_count"] == 2 and repaired["event_id"] and repaired["event_id"] != multi_event
    with s.read() as db:
        assert core_store.get_item(db, repaired["event_id"])["title"] == "到期：事件丢失后改名"

    # A truly deleted expiry returns 404 and stays deleted (no new record is created).
    before_ids = [item["id"] for item in client.get("/api/expiries").json()["expiries"]]
    assert client.delete(f"/api/expiries/{single['id']}").status_code == 200
    missing = client.put(f"/api/expiries/{single['id']}", json={"title": "不应重建"})
    assert missing.status_code == 404 and missing.json()["detail"] == "找不到到期事项"
    after_ids = [item["id"] for item in client.get("/api/expiries").json()["expiries"]]
    assert single["id"] not in after_ids
    assert after_ids == [i for i in before_ids if i != single["id"]]


def test_renewal_rejects_invalid_dates_and_overflow(tmp_path):
    client = TestClient(create_app(home=tmp_path))
    item = client.post("/api/expiries", json={"title": "边界项", "due_date": "9999-12-31"}).json()
    for body in (
        {"use_prev_due": True, "duration_years": 1},
        {"use_prev_due": False, "start_date": "2026-12-31", "due_date": "2026-01-01"},
        {"use_prev_due": True, "due_date": "202707-07-07"},
        {"use_prev_due": True, "due_date": "2026-02-30"},
    ):
        resp = client.post(f"/api/expiries/{item['id']}/renew", json=body)
        assert resp.status_code == 400, (body, resp.text)
    assert client.get(f"/api/expiries/{item['id']}").json()["period_count"] == 1

    leap = client.post("/api/expiries", json={"title": "闰日续期", "due_date": "2028-02-29"}).json()
    renewed = client.post(f"/api/expiries/{leap['id']}/renew", json={"use_prev_due": True, "duration_years": 4})
    assert renewed.status_code == 200 and renewed.json()["due_date"] == "2032-02-29"
    renewed = client.post(f"/api/expiries/{leap['id']}/renew", json={"use_prev_due": False,
        "start_date": "2028-02-29", "due_date": "2028-02-29"})
    assert renewed.status_code == 200
