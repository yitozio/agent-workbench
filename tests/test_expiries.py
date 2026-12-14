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
        calc_mode="standard", remind_days=7, repeat="none", notes="",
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
