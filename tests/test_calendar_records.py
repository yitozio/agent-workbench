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

def test_schedule_open_todos_without_changing_todo_status(calendar_client):
    client, _ = calendar_client
    todos = [client.post("/api/items", json={"kind": "todo", "title": title, "due_date": "2026-12-09"}).json()
             for title in ("安排测试一", "安排测试二")]
    keys = ["todo:" + todo["local_id"] for todo in todos]
    ops = [{"mode": "schedule", "sources": [key]} for key in keys]
    drafts = client.post("/api/calendar-records/defaults", json={"operations": ops}).json()["defaults"]
    assert drafts[0]["start_at"].startswith("2026-12-09T")
    assert drafts[0]["end_at"] == drafts[1]["start_at"]
    result = operation(client, *ops)
    assert result.is_success
    records = result.json()["records"]
    assert all(records[key]["method"] == "scheduled" for key in keys)
    event_id = records[keys[0]]["event_id"]
    items = {item["local_id"]: item for item in client.get("/api/state").json()["items"]}
    assert items[event_id]["title"] == "安排测试一"
    assert items[todos[0]["local_id"]]["status"] == "notStarted"
    assert items[todos[0]["local_id"]]["due_date"] == "2026-12-09"
    assert operation(client, *ops).status_code == 400
    assert client.patch("/api/items/" + todos[0]["local_id"], json={"status": "completed"}).is_success
    suggestions = client.get("/api/calendar-records/suggestions").json()
    assert keys[0] not in str(suggestions["groups"])
    assert client.post("/api/calendar-records/remove", json={"source": keys[0]}).is_success
    assert keys[0] not in client.get("/api/calendar-records").json()["records"]
    assert any(item["local_id"] == event_id for item in client.get("/api/state").json()["items"])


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


def test_scheduled_items_sync_in_both_directions_and_undo(calendar_client):
    client, keys = calendar_client
    key = keys[0]
    response = operation(client, {"mode": "schedule", "sources": [key]})
    assert response.is_success, response.text
    start = client.get("/api/state").json()["calendar_records"][key]["start_at"]
    event_id = client.get("/api/state").json()["calendar_records"][key]["event_id"]
    todo_id = key.removeprefix("todo:")
    assert client.patch(f"/api/items/{todo_id}", json={"title": "待办更新", "notes": "新备注"}).is_success
    items = {item["local_id"]: item for item in client.get("/api/state").json()["items"]}
    assert (items[event_id]["title"], items[event_id]["notes"], items[event_id]["start_at"]) == ("待办更新", "新备注", start)
    assert client.patch(f"/api/items/{event_id}", json={"title": "日程更新"}).is_success
    items = {item["local_id"]: item for item in client.get("/api/state").json()["items"]}
    assert items[todo_id]["title"] == "日程更新"
    assert client.post("/api/undo").is_success
    items = {item["local_id"]: item for item in client.get("/api/state").json()["items"]}
    assert items[todo_id]["title"] == items[event_id]["title"] == "待办更新"
