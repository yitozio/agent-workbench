import sqlite3
from datetime import date

import pytest
from fastapi.testclient import TestClient

from web.app import create_app
from workbench.calendar_records import defaults


def test_completion_defaults():
    day = date(2026, 12, 5)
    todo = {"kind": "todo", "title": "待办"}
    task = {"kind": "task", "title": "任务", "completed": "2026-12-05T13:30+08:00"}
    assert defaults([todo], day)["start_at"] == "2026-12-05T00:00:00"
    assert defaults([{**todo, "completed": "2026-12-01"}], day)["end_at"] == "2026-12-02T00:00:00"
    assert defaults([task], day)["start_at"] == "2026-12-05T13:00:00"
    logged = {**task, "history": "- 2026-12-04T09:00+08:00\n- 2026-12-05T12:00+08:00\n- 2026-12-05T09:00+08:00"}
    assert defaults([logged], day)["start_at"] == "2026-12-05T09:00:00"
    earlier = {**task, "completed": "2026-12-04T13:30+08:00"}
    combined = defaults([task, earlier], day)
    assert combined["all_day"] and combined["end_at"] == "2026-12-05T00:00:00"


@pytest.fixture
def calendar_client(tmp_path):
    (tmp_path / "config.json").write_text('{"project_sources": []}', encoding="utf-8")
    client = TestClient(create_app(home=tmp_path))
    keys = [
        "todo:" + client.post("/api/items", json={"kind": "todo", "title": title, "status": "completed"})
        .json()["local_id"] for title in ("整理资料", "核对数据")
    ]
    return client, keys


def operation(client, *operations):
    return client.post("/api/calendar-records/apply", json={"operations": operations})


def test_write_modes_remove_delete_and_undo(calendar_client):
    client, keys = calendar_client
    created = operation(client, {"mode": "create", "sources": keys[:1]}).json()["records"][keys[0]]
    event_id = created["event_id"]
    assert created["method"] == "created"
    merged = operation(client, {"mode": "merge", "sources": keys[1:], "event_id": event_id}).json()
    assert merged["records"][keys[1]]["method"] == "merged"
    event = next(item for item in client.get("/api/state").json()["items"] if item["local_id"] == event_id)
    assert event["notes"] == "✓ 完成：整理资料（待办）\n✓ 完成：核对数据（待办）"
    assert client.post("/api/undo").is_success
    assert keys[1] not in client.get("/api/calendar-records").json()["records"]
    combined = operation(client, {"mode": "combine", "sources": keys}).json()["records"]
    assert combined[keys[0]]["event_id"] == combined[keys[1]]["event_id"]
    assert combined[keys[0]]["method"] == "combined"
    assert client.post("/api/undo").is_success
    assert client.get("/api/calendar-records").json()["records"] == {keys[0]: created}
    assert client.post("/api/bulk", json={"ids": [event_id], "action": "delete"}).is_success
    assert not client.get("/api/calendar-records").json()["records"]
    assert client.post(f"/api/items/{event_id}/restore").is_success
    assert client.get("/api/calendar-records").json()["records"]
    assert client.post("/api/calendar-records/remove", json={"source": keys[0]}).is_success
    assert not client.get("/api/calendar-records").json()["records"]
    assert any(item["local_id"] == event_id for item in client.get("/api/state").json()["items"])


def test_readonly_merge_rolls_back_batch(calendar_client, tmp_path):
    client, keys = calendar_client
    item = client.post("/api/items", json={"title": "循环日程", "start_at": "2026-12-05T09:00",
                                         "end_at": "2026-12-05T10:00"}).json()
    # Store a simulated Outlook series instance using the same row shape as a pull.
    with sqlite3.connect(tmp_path / "data" / "calendar.sqlite3") as db:
        db.execute("UPDATE items SET is_readonly=1 WHERE local_id=?", (item["local_id"],))
    result = operation(client, {"mode": "create", "sources": keys[:1]},
                       {"mode": "merge", "sources": keys[1:], "event_id": item["local_id"]})
    assert result.status_code == 400 and "只读" in result.json()["detail"]
    assert not client.get("/api/calendar-records").json()["records"]
    assert [row["local_id"] for row in client.get("/api/state").json()["items"] if row["kind"] == "event"] == [item["local_id"]]

def test_suggestions_ignore_restore_and_reject_stale_batch(calendar_client):
    client, keys = calendar_client
    result = client.get("/api/calendar-records/suggestions").json()
    assert result["count"] == 2 and result["groups"]["combine"]
    assert not client.get("/api/calendar-records").json()["records"]
    assert client.post("/api/calendar-records/ignore", json={"source": keys[0]}).is_success
    result = client.get("/api/calendar-records/suggestions").json()
    assert result["count"] == 1 and len(result["ignored"]) == 1
    assert result["ignored"][0]["source"] == keys[0]
    changed = client.post("/api/calendar-records/apply", json={
        "replace_existing": False, "operations": [{"mode": "combine", "sources": keys}],
    })
    assert changed.status_code == 400
    assert client.post("/api/calendar-records/restore-ignored", json={"source": keys[0]}).is_success
    result = client.get("/api/calendar-records/suggestions").json()
    assert result["count"] == 2 and not result["ignored"]
    assert operation(client, result["groups"]["combine"][0]["operation"]).is_success
    assert client.get("/api/calendar-records/suggestions").json()["count"] == 0
