from datetime import datetime, timedelta, timezone

import pytest

from workbench.dispatch_schedule import ScheduleStore, reset_due


def test_schedule_persists_and_fires_once(tmp_path):
    now = datetime(2026, 12, 26, 9, tzinfo=timezone.utc)
    clock = lambda: now
    path = tmp_path / "schedules.json"
    store = ScheduleStore(path, clock)
    due = reset_due({"reset": now.isoformat()}, 5)
    dispatch = {"project_id": "p", "tasks": ["T1"], "agent": "codex", "stage": "execution"}
    row = store.create(dispatch, due, {})
    with pytest.raises(ValueError, match="预约"):
        store.create(dispatch, due, {})
    store = ScheduleStore(path, clock)
    store.recover()
    calls = []
    store.scan(lambda row: calls.append(row["id"]))
    assert not calls
    now += timedelta(minutes=5)
    store.scan(lambda row: calls.append(row["id"]) or [{"run_id": "r"}])
    store.scan(lambda row: calls.append(row["id"]))
    assert calls == [row["id"]]
    assert store.read()[0]["results"] == [{"run_id": "r"}]


def test_cancel_and_missed_start(tmp_path):
    now = datetime.now(timezone.utc)
    store = ScheduleStore(tmp_path / "schedules.json", lambda: now)
    due = (now + timedelta(minutes=5)).isoformat()
    dispatch = {"project_id": "p", "tasks": ["T1"]}
    row = store.create(dispatch, due, {})
    store.edit(row["id"], cancel=True)
    second = store.create(dispatch, due, {})
    now += timedelta(minutes=6)
    store.recover()
    assert [item["status"] for item in store.read()] == ["cancelled", "missed"]
    store.edit(second["id"], due=(now + timedelta(minutes=1)).isoformat())
    assert store.read()[1]["status"] == "pending"

def test_quota_recovery_requires_confirmed_exhaustion(tmp_path):
    from workbench.dispatch_schedule import quota_recovery_due
    from workbench.agent_dispatch import is_exhausted_quota_error
    from workbench.agent_cli import Agent
    assert not Agent(id="codex", name="Codex").quota_auto_resume
    assert is_exhausted_quota_error("usage limit reached")
    assert not is_exhausted_quota_error("HTTP 429")
    now = datetime.now(timezone.utc)
    windows = [{"remaining": 0, "reset": (now + timedelta(hours=h)).isoformat()} for h in [1, 5]]
    assert datetime.fromisoformat(quota_recovery_due({"status": "ready", "windows": windows}, 5)) == now + timedelta(hours=5, minutes=5)
    with pytest.raises(ValueError):
        quota_recovery_due({"status": "expired", "windows": windows}, 5)
    store = ScheduleStore(tmp_path / "schedules.json")
    dispatch = {"project_id": "p", "agent": "codex", "tasks": ["T1"]}
    due = (now + timedelta(hours=1)).isoformat()
    store.create(dispatch, due, {}, source="quota", previous_run="r1")
    store.create({**dispatch, "tasks": ["T2"]}, due, {})
    store.cancel_auto(set())
    assert [row["status"] for row in store.read()] == ["cancelled", "pending"]
    with pytest.raises(ValueError):
        store.create(dispatch, due, {}, source="quota", previous_run="r1")


def test_scan_timing_actual_and_results(tmp_path):
    from workbench.dispatch_schedule import ScheduleStore, reset_due

    reset = datetime(2026, 12, 27, 9, 0, tzinfo=timezone(timedelta(hours=8)))
    now = [reset]
    store = ScheduleStore(tmp_path / "schedules.json", lambda: now[0])
    due = reset_due({"reset": reset.isoformat()}, 5)
    assert due == (reset + timedelta(minutes=5)).isoformat()
    dispatch = {"project_id": "p", "tasks": ["T1"], "agent": "codex", "stage": "planning"}
    row = store.create(dispatch, due, {"T1": ["todo", "", ""]})
    calls = []
    store.recover()
    now[0] = reset + timedelta(minutes=4, seconds=59)
    store.scan(lambda item: calls.append(item["id"]) or [{"id": "T1", "run_id": "r1"}])
    assert calls == []
    assert store.read()[0]["status"] == "pending"
    now[0] = reset + timedelta(minutes=5)
    store.scan(lambda item: calls.append(item["id"]) or [{"id": "T1", "run_id": "r1"}])
    store.scan(lambda item: calls.append(item["id"]))
    assert calls == [row["id"]]
    saved = store.read()[0]
    assert saved["status"] == "finished"
    assert saved["actual"] == now[0].isoformat()
    assert saved["results"] == [{"id": "T1", "run_id": "r1"}]


def test_cancel_race_and_starting_restart_recovery(tmp_path):
    from workbench.dispatch_schedule import ScheduleStore

    now = [datetime(2026, 12, 27, 9, 0, tzinfo=timezone.utc)]
    path = tmp_path / "schedules.json"
    store = ScheduleStore(path, lambda: now[0])
    due = (now[0] + timedelta(minutes=5)).isoformat()
    dispatch = {"project_id": "p", "tasks": ["T1"], "agent": "codex", "stage": "planning"}
    row = store.create(dispatch, due, {"T1": ["todo", "", ""]})
    rows = store.read()
    rows[0].update(status="starting", actual=now[0].isoformat())
    store.save(rows)
    with pytest.raises(ValueError, match="启动"):
        store.edit(row["id"], cancel=True)
    with pytest.raises(ValueError, match="启动"):
        store.edit(row["id"], due=(now[0] + timedelta(minutes=10)).isoformat())
    restarted = ScheduleStore(path, lambda: now[0])
    restarted.recover()
    assert restarted.read()[0]["status"] == "missed"
    calls = []
    now[0] += timedelta(hours=1)
    restarted.scan(lambda item: calls.append(item["id"]))
    assert calls == []
    restarted.edit(row["id"], due=(now[0] + timedelta(minutes=1)).isoformat())
    assert restarted.read()[0]["status"] == "pending"
    now[0] += timedelta(minutes=1)
    restarted.scan(lambda item: calls.append(item["id"]) or [{"id": "T1", "run_id": "r2"}])
    assert calls == [row["id"]]
    assert restarted.read()[0]["status"] == "finished"


def test_future_validation_and_batch_operations(tmp_path):
    from workbench.dispatch_schedule import ScheduleStore

    now = datetime(2026, 12, 27, 9, 0, tzinfo=timezone.utc)
    store = ScheduleStore(tmp_path / "schedules.json", lambda: now)
    due = (now + timedelta(hours=1)).isoformat()
    dispatch = {"project_id": "p", "tasks": ["T1", "T2"], "agent": "codex", "stage": "planning"}
    with pytest.raises(ValueError, match="晚于当前时间"):
        store.create(dispatch, (now - timedelta(seconds=1)).isoformat(), {})
    with pytest.raises(ValueError, match="时区"):
        store.create(dispatch, now.replace(tzinfo=None).isoformat(), {})
    first = store.create(dispatch, due, {})
    second = store.create({**dispatch, "tasks": ["T3"]}, due, {})
    new_due = (now + timedelta(hours=2)).isoformat()
    with pytest.raises(ValueError, match="晚于当前时间"):
        store.batch([{"id": first["id"]}], due=(now - timedelta(minutes=1)).isoformat())
    with pytest.raises(ValueError, match="一种"):
        store.batch([{"id": second["id"]}], due=new_due, cancel=True)
    updated = store.batch([{"id": first["id"]}, {"id": second["id"]}], due=new_due)
    assert all(item["due"] == new_due and item["status"] == "pending" for item in updated)
    store.batch([{"id": first["id"], "task_id": "T1"}], cancel=True)
    partial = store.edit(first["id"], due=new_due)
    assert partial["dispatch"]["tasks"] == ["T2"]
    assert partial["status"] == "pending"
    store.batch([{"id": first["id"], "task_id": "T2"}], cancel=True)
    assert next(item for item in store.read() if item["id"] == first["id"])["status"] == "cancelled"
    with pytest.raises(ValueError, match="取消"):
        store.batch([{"id": second["id"]}], delete=True)
    with pytest.raises(ValueError, match="取消"):
        store.batch([{"id": first["id"]}, {"id": second["id"]}], delete=True)
    store.batch([{"id": first["id"]}], delete=True)
    assert [item["id"] for item in store.read()] == [second["id"]]
    store.edit(second["id"], cancel=True)
    store.edit(second["id"], delete=True)
    assert store.read() == []
    with pytest.raises(ValueError, match="延迟"):
        from workbench.dispatch_schedule import reset_due
        reset_due({"reset": due}, 0)
    with pytest.raises(ValueError, match="延迟"):
        reset_due({"reset": due}, True)
    with pytest.raises(ValueError, match="无可靠重置时间"):
        reset_due({}, 5)


def _schedule_client(tmp_path, monkeypatch, config):
    import json
    from fastapi.testclient import TestClient
    from web.app import create_app
    from workbench import agent_cli

    home = tmp_path / "home"
    home.mkdir()
    directory = tmp_path / "projects" / "demo"
    directory.mkdir(parents=True)
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(directory.parent), "label": "fixture"}],
        "agent_cli": config,
    }), encoding="utf-8")
    capabilities = {"found": True, "authentication": "signed_in", "noninteractive": True,
                    "model": True, "efforts": ["low", "medium", "high"], "state": "available", "reason": "ok"}
    monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=None: {"id": agent.id, **capabilities})
    client = TestClient(create_app(home=home))
    return client, home, directory


def test_api_schedule_preview_create_batch_and_board(tmp_path, monkeypatch):
    import json
    from pathlib import Path
    from fastapi.testclient import TestClient
    from web.app import create_app

    config = {
        "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
        "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "low"},
        "quota_refresh_mode": "manual",
    }
    client, home, directory = _schedule_client(tmp_path, monkeypatch, config)
    with client as api:
        assert api.post("/api/settings/agent-cli/codex/enable").status_code == 200
        project = next(item for item in api.get("/api/projects").json()["projects"] if item["name"] == "demo")
        assert api.post("/api/projects", json={"ids": [project["id"]], "status": "active"}).status_code == 200
        first = api.post(f"/api/projects/{project['id']}/tasks", json={"title": "任务一", "status": "todo"}).json()
        second = api.post(f"/api/projects/{project['id']}/tasks", json={"title": "任务二", "status": "todo"}).json()
        dispatch = {"project_id": project["id"], "stage": "planning", "agent": "codex", "tasks": [first["id"]]}
        past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
        response = api.post("/api/agent-schedules/preview", json={"dispatch": dispatch, "due": past})
        assert response.status_code == 400 and "晚于当前时间" in response.json()["detail"]
        unavailable = api.post("/api/agent-schedules/preview",
                               json={"dispatch": dispatch, "window": 300, "delay": 5})
        assert unavailable.status_code == 400 and "固定日期时间" in unavailable.json()["detail"]
        due = (datetime.now(timezone.utc) + timedelta(hours=1)).replace(microsecond=0).isoformat()
        dependency = api.post(f"/api/projects/{project['id']}/tasks",
                              json={"title": "前置任务", "status": "todo"}).json()
        blocked = api.post(f"/api/projects/{project['id']}/tasks",
                           json={"title": "依赖任务", "status": "draft", "depends": dependency["id"]}).json()
        assert api.post("/api/tasks/action", json={
            "project_id": project["id"], "task_id": blocked["id"], "action": "approve"}).status_code == 200
        blocked_preview = api.post("/api/agent-schedules/preview", json={
            "dispatch": {"project_id": project["id"], "stage": "execution", "agent": "codex", "tasks": [blocked["id"]]},
            "due": due})
        assert blocked_preview.status_code == 200, blocked_preview.text
        assert blocked_preview.json()["dispatch"]["tasks"] == []
        assert blocked_preview.json()["skipped"] and "等待依赖" in blocked_preview.json()["skipped"][0]["reason"]
        assert api.post("/api/agent-schedules", json={
            "dispatch": {"project_id": project["id"], "stage": "execution", "agent": "codex", "tasks": [blocked["id"]]},
            "due": due}).status_code == 400
        preview = api.post("/api/agent-schedules/preview", json={"dispatch": dispatch, "due": due})
        assert preview.status_code == 200, preview.text
        body = preview.json()
        assert body["dispatch"]["tasks"] == [first["id"]]
        assert body["due"] == due and body["skipped"] == []
        assert body["timezone"].startswith("UTC")
        created = api.post("/api/agent-schedules", json={"dispatch": body["dispatch"], "due": body["due"]})
        assert created.status_code == 200, created.text
        row = created.json()
        board_card = next(card for card in api.get("/api/board").json()["projects"] if card["id"] == project["id"])
        task = next(item for item in board_card["tasks"] if item["id"] == first["id"])
        assert "status: todo" in Path(task["file"]).read_text(encoding="utf-8")
        assert task["schedule"] == {"id": row["id"], "stage": "planning", "agent": "codex", "agent_name": "Codex",
                                    "due": due, "status": "pending", "source": "manual", "model": "gpt-5.4", "effort": "high"}
        assert task["scheduled_at"] == due
        mixed = api.post("/api/agent-schedules/preview",
                         json={"dispatch": {**dispatch, "tasks": [first["id"], second["id"]]}, "due": due}).json()
        assert mixed["dispatch"]["tasks"] == [second["id"]]
        assert mixed["skipped"] == [{"id": first["id"], "reason": "任务已有预约，请先处理原预约"}]
        duplicate = api.post("/api/agent-schedules", json={"dispatch": dispatch, "due": due})
        assert duplicate.status_code == 400 and "任务已有预约" in duplicate.json()["detail"]
        other = api.post("/api/agent-schedules", json={"dispatch": mixed["dispatch"], "due": mixed["due"]}).json()
        listed = api.get("/api/agent-schedules").json()["schedules"]
        assert {item["id"] for item in listed} == {row["id"], other["id"]}
        due2 = (datetime.now(timezone.utc) + timedelta(hours=2)).replace(microsecond=0).isoformat()
        rescheduled = api.post("/api/agent-schedules/batch",
                               json={"items": [{"id": row["id"]}, {"id": other["id"]}], "due": due2})
        assert rescheduled.status_code == 200, rescheduled.text
        assert all(item["due"] == due2 for item in rescheduled.json()["schedules"])
        cancelled = api.post("/api/agent-schedules/batch",
                             json={"items": [{"id": row["id"], "task_id": first["id"]}], "cancel": True})
        assert cancelled.status_code == 200
        assert next(item for item in cancelled.json()["schedules"] if item["id"] == row["id"])["status"] == "cancelled"
        board_card = next(card for card in api.get("/api/board").json()["projects"] if card["id"] == project["id"])
        task = next(item for item in board_card["tasks"] if item["id"] == first["id"])
        assert task["schedule"] is None and task["scheduled_at"] is None
        assert "status: todo" in Path(task["file"]).read_text(encoding="utf-8")
        assert api.post("/api/agent-schedules/batch",
                        json={"items": [{"id": other["id"]}], "delete": True}).status_code == 400
        assert api.post("/api/agent-schedules/batch",
                        json={"items": [{"id": row["id"]}], "delete": True}).status_code == 200
        assert api.patch(f"/api/agent-schedules/{other['id']}", json={"cancel": True}).status_code == 200
        assert api.patch(f"/api/agent-schedules/{other['id']}", json={"delete": True}).status_code == 200
        assert [item["id"] for item in api.get("/api/agent-schedules").json()["schedules"]] == []


def test_api_schedule_window_preview_refreshes_expired_snapshot(tmp_path, monkeypatch):
    import time
    from fastapi.testclient import TestClient
    from web.app import create_app
    from workbench import agent_usage

    config = {
        "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
        "quota_refresh_mode": "interval",
        "quota_refresh_interval_minutes": 1,
    }
    now = datetime.now(timezone.utc).replace(microsecond=0)
    reset_old = (now + timedelta(hours=1)).isoformat()
    reset_new = (now + timedelta(hours=3)).isoformat()
    state = {"fresh": False}
    calls = []

    def fake_quota_status(agent, cwd, *, refresh=False):
        calls.append(refresh)
        if not refresh:
            return {"source": "fixture", "status": "pending", "reason": "", "updated": None, "windows": []}
        updated = (now + timedelta(minutes=5)).isoformat() if state["fresh"] else (now - timedelta(minutes=5)).isoformat()
        return {"source": "fixture", "status": "ready", "reason": "", "updated": updated,
                "windows": [{"label": "5h", "remaining": 100, "unit": "%", "window_minutes": 300,
                             "reset": reset_new if state["fresh"] else reset_old},
                            {"label": "1w", "remaining": 80, "unit": "%", "window_minutes": 10080,
                             "reset": (now + timedelta(days=7)).isoformat()}]}

    monkeypatch.setattr(agent_usage, "quota_status", fake_quota_status)
    client, home, directory = _schedule_client(tmp_path, monkeypatch, config)
    with client:
        assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
        quota_cache = client.app.state.agent_quotas
        for _ in range(80):
            if quota_cache.values:
                break
            time.sleep(0.05)
        assert quota_cache.values, "startup quota refresh did not seed cache"
        state["fresh"] = True
        calls.clear()
        project = next(item for item in client.get("/api/projects").json()["projects"] if item["name"] == "demo")
        task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "窗口任务", "status": "todo"}).json()
        dispatch = {"project_id": project["id"], "stage": "planning", "agent": "codex", "tasks": [task["id"]]}
        preview = client.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "window": 300, "delay": 5, "reset": reset_old})
        assert preview.status_code == 200, preview.text
        body = preview.json()
        assert body["window"]["reset"] == reset_new
        assert body["due"] == (datetime.fromisoformat(reset_new) + timedelta(minutes=5)).isoformat()
        assert body["quota"]["status"] == "ready"
        assert len(body["quota"]["windows"]) == 2
        assert calls, "expired quota snapshot should trigger refresh"
        created = client.post("/api/agent-schedules", json={
            "dispatch": body["dispatch"], "due": body["due"], "window": 300, "delay": 5, "reset": reset_new})
        assert created.status_code == 200, created.text
        assert created.json()["due"] == body["due"]


def test_scheduled_dispatch_fires_from_server_loop(tmp_path, monkeypatch):
    import json
    import sys
    import time
    from workbench import agent_dispatch

    config = {
        "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
        "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "low"},
        "quota_refresh_mode": "manual",
    }
    marker = tmp_path / "cli-ran.txt"
    script = tmp_path / "fake_cli.py"
    script.write_text(
        "import json, pathlib, sys\n"
        "pathlib.Path(sys.argv[1]).write_text('ran', encoding='utf-8')\n"
        "for card in pathlib.Path('.workbench/tasks').glob('*.md'):\n"
        "    card.write_bytes(card.read_bytes().replace(b'status: planning', b'status: draft'))\n"
        "print(json.dumps({'type':'thread.started','thread_id':'fixture-session'}))\n"
        "print(json.dumps({'type':'result' if '--print' in sys.argv else 'turn.completed',"
        "'session_id':'fixture-session','event':'result',"
        "'result':{'status':'SUCCESS','conversation_id':'fixture-session'}}))\n",
        encoding="utf-8",
    )

    def fake_command(self, prompt):
        return [sys.executable, str(script), str(marker)], b""

    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command", fake_command)
    client, home, directory = _schedule_client(tmp_path, monkeypatch, config)
    with client:
        assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
        project = next(item for item in client.get("/api/projects").json()["projects"] if item["name"] == "demo")
        task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "到点任务", "status": "todo"}).json()
        dispatch = {"project_id": project["id"], "stage": "planning", "agent": "codex", "tasks": [task["id"]]}
        due = (datetime.now(timezone.utc) + timedelta(seconds=2)).isoformat()
        preview = client.post("/api/agent-schedules/preview", json={"dispatch": dispatch, "due": due})
        assert preview.status_code == 200, preview.text
        body = preview.json()
        created = client.post("/api/agent-schedules", json={"dispatch": body["dispatch"], "due": body["due"]})
        assert created.status_code == 200, created.text
        row_id = created.json()["id"]
        deadline = time.time() + 12
        row = created.json()
        while time.time() < deadline:
            row = next(item for item in client.get("/api/agent-schedules").json()["schedules"] if item["id"] == row_id)
            if row["status"] in {"finished", "failed"}:
                break
            time.sleep(0.15)
        assert row["status"] == "finished", row
        assert row["actual"]
        assert row["results"] and row["results"][0]["id"] == task["id"]
        run_id = row["results"][0]["run_id"]
        for _ in range(60):
            if marker.exists():
                break
            time.sleep(0.1)
        assert marker.exists(), "the scheduled CLI was not launched"
        run = None
        for _ in range(100):
            runs = client.get("/api/agent-dispatch/runs").json()["runs"]
            run = next((item for item in runs if item["id"] == run_id), None)
            if run and run["result"] != "running":
                break
            time.sleep(0.05)
        assert run and run["result"] == "completed", run
        assert run["effort"] == "high"
        from workbench.tasks import read_task
        saved = read_task(directory / ".workbench" / "tasks" / (task["id"] + ".md"))
        assert saved["dispatch_effort"] == run["effort"]


def test_scheduled_due_skips_changed_task_and_records_reason(tmp_path, monkeypatch):
    import time
    from pathlib import Path
    from workbench import agent_dispatch

    config = {
        "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
        "quota_refresh_mode": "manual",
    }
    launched = tmp_path / "should-not-run.txt"
    script = tmp_path / "fake_cli.py"
    script.write_text(
        "import pathlib, sys\npathlib.Path(sys.argv[1]).write_text('ran', encoding='utf-8')\n",
        encoding="utf-8",
    )

    def fake_command(self, prompt):
        return [sys.executable, str(script), str(launched)], b""

    import sys
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command", fake_command)
    client, home, directory = _schedule_client(tmp_path, monkeypatch, config)
    with client:
        assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
        project = next(item for item in client.get("/api/projects").json()["projects"] if item["name"] == "demo")
        task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "已变化任务", "status": "todo"}).json()
        dispatch = {"project_id": project["id"], "stage": "planning", "agent": "codex", "tasks": [task["id"]]}
        due = (datetime.now(timezone.utc) + timedelta(seconds=2)).isoformat()
        preview = client.post("/api/agent-schedules/preview", json={"dispatch": dispatch, "due": due})
        assert preview.status_code == 200, preview.text
        body = preview.json()
        created = client.post("/api/agent-schedules", json={"dispatch": body["dispatch"], "due": body["due"]})
        assert created.status_code == 200, created.text
        row_id = created.json()["id"]
        card = Path(task["file"])
        card.write_text(card.read_text(encoding="utf-8").replace("status: todo", "status: planning", 1), encoding="utf-8")
        deadline = time.time() + 10
        row = created.json()
        while time.time() < deadline:
            row = next(item for item in client.get("/api/agent-schedules").json()["schedules"] if item["id"] == row_id)
            if row["status"] in {"finished", "failed"}:
                break
            time.sleep(0.15)
        assert row["status"] == "finished", row
        assert row["results"] == [{"id": task["id"], "reason": "任务状态或派发记录已变化"}]
        assert row["actual"]
        assert not launched.exists()


def test_regroup_atomic(tmp_path):
    now = datetime.now(timezone.utc)
    store = ScheduleStore(tmp_path / "schedule.json", lambda: now)
    due = (now + timedelta(hours=1)).isoformat()
    dispatch = {"project_id": "p", "stage": "planning", "agent": "codex", "tasks": ["A", "B", "C"]}
    first = store.create(dispatch, due, {key: [] for key in dispatch["tasks"]})
    second = store.create(dict(dispatch, tasks=["D"]), due, {"D": []})
    split = store.regroup([{"id": first["id"], "task_id": "C"}], due=due)
    assert split["dispatch"]["tasks"] == ["C"]
    before = store.read()
    def reject(rows, target):
        raise ValueError("dependency")
    with pytest.raises(ValueError, match="dependency"):
        store.regroup([{"id": first["id"]}], destination=second["id"], validate=reject)
    assert store.read() == before
    moved = store.regroup([{"id": first["id"]}], destination=second["id"])
    assert moved["dispatch"]["tasks"] == ["D", "A", "B"]
    assert store.read()[0]["status"] == "cancelled"


def test_replace_selected_reservation_atomically(tmp_path):
    now = datetime.now(timezone.utc)
    store = ScheduleStore(tmp_path / "schedule.json", clock=lambda: now)
    due = (now + timedelta(hours=1)).isoformat()
    dispatch = dict(project_id="demo", stage="execution", agent="codex", tasks=["A", "B"])
    original = store.create(dispatch, due, {"A": [], "B": []})
    def reject(*args):
        raise ValueError("invalid")
    with pytest.raises(ValueError, match="invalid"):
        store.create({**dispatch, "tasks": ["B", "C"]}, due, {"B": [], "C": []},
                     replace=[original["id"]], validate=reject)
    assert store.read() == [original]
    replacement = store.create({**dispatch, "tasks": ["B", "C"]}, due, {"B": [], "C": []},
                               replace=[original["id"]])
    assert store.read()[0]["dispatch"]["tasks"] == ["A"]
    assert replacement["dispatch"]["tasks"] == ["B", "C"]


def test_cycle_start_window_validation_and_result():
    from workbench.dispatch_schedule import cycle_start, check_cycle_window, cycle_result

    target = "2026-12-27T09:00:00+08:00"
    assert cycle_start(target, 300) == "2026-12-27T04:00:00+08:00"
    assert cycle_start("2026-12-27T02:00:00+08:00", 300) == "2026-12-26T21:00:00+08:00"
    for bad in (0, -5, True, "300", None):
        with pytest.raises(ValueError, match="周期"):
            cycle_start(target, bad)
    with pytest.raises(ValueError, match="时区"):
        cycle_start("2026-12-27T09:00:00", 300)

    window = {"label": "5h", "window_minutes": 300, "remaining": 100, "reset": None}
    quota = {"status": "ready", "windows": [window]}
    assert check_cycle_window(quota, "first_use", 300, target) == window
    with pytest.raises(ValueError, match="固定周期"):
        check_cycle_window(quota, "fixed", 300, target)
    with pytest.raises(ValueError, match="尚未核实"):
        check_cycle_window(quota, "unknown", 300, target)
    with pytest.raises(ValueError, match="无法核实"):
        check_cycle_window({"status": "expired", "reason": "快照过期", "windows": []}, "first_use", 300, target)
    with pytest.raises(ValueError, match="不存在"):
        check_cycle_window(quota, "first_use", 600, target)
    with pytest.raises(ValueError, match="周期已启动"):
        check_cycle_window({"status": "ready", "windows": [{**window, "remaining": 72}]}, "first_use", 300, target)
    active = {**window, "reset": "2026-12-27T09:30:00+08:00"}
    with pytest.raises(ValueError) as error:
        check_cycle_window({"status": "ready", "windows": [active]}, "first_use", 300, target)
    assert "已有活跃周期" in str(error.value)
    assert "2026-12-27T09:30:00+08:00" in str(error.value)
    assert "+30.0 分钟" in str(error.value)

    cycle = {"target": target, "minutes": 300}
    assert cycle_result({"status": "ready", "windows": [{**window, "reset": None}]}, cycle)["status"] == "unverified"
    assert cycle_result({"status": "failed", "windows": [{**window, "reset": target}]}, cycle)["status"] == "unverified"
    matched = cycle_result({"status": "ready", "windows": [{**window, "reset": "2026-12-27T09:00:30+08:00"}]}, cycle)
    assert matched["status"] == "matched" and matched["actual_reset"] == "2026-12-27T09:00:30+08:00"
    deviated = cycle_result({"status": "ready", "windows": [{**window, "reset": "2026-12-27T09:05:00+08:00"}]}, cycle)
    assert deviated["status"] == "deviated" and deviated["deviation_seconds"] == 300


def test_agent_quota_cycle_mode_default_and_catalog():
    from workbench.agent_cli import Agent, Settings
    assert Agent(id="codex", name="Codex").quota_cycle_mode == "unknown"
    settings = Settings.model_validate({"agents": [{"id": "codex", "name": "Codex", "quota_cycle_mode": "first_use"}],
                                        "planning": {"agent": "codex"}})
    assert next(a for a in settings.catalog() if a.id == "codex").quota_cycle_mode == "first_use"
    assert next(a for a in settings.catalog() if a.id == "claude").quota_cycle_mode == "unknown"
    with pytest.raises(Exception):
        Agent(id="codex", name="Codex", quota_cycle_mode="invalid")


def _cycle_api_client(tmp_path, monkeypatch, quota_state, config=None):
    import json
    from fastapi.testclient import TestClient
    from web.app import create_app
    from workbench import agent_usage

    cfg = config or {
        "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
        "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "low"},
        "quota_refresh_mode": "manual",
        "agents": [{"id": "codex", "name": "Codex", "quota_cycle_mode": "first_use"}],
    }
    client, home, directory = _schedule_client(tmp_path, monkeypatch, cfg)

    def view(*args, **kwargs):
        windows = [{
            "label": "5h", "remaining": quota_state.get("remaining", 100), "unit": "%",
            "window_minutes": 300, "reset": quota_state.get("reset"),
        }]
        return {"source": "fixture", "status": quota_state.get("status", "ready"),
                "reason": quota_state.get("reason", ""),
                "updated": quota_state.get("updated"),
                "windows": quota_state.get("windows", windows)}
    monkeypatch.setattr(agent_usage.QuotaCache, "view", view)
    return client, home, directory


def test_api_cycle_preview_create_and_explanations(tmp_path, monkeypatch):
    from pathlib import Path

    now = datetime.now(timezone.utc).replace(microsecond=0)
    quota_state = {"status": "ready", "remaining": 100, "reset": None,
                   "updated": now.isoformat()}
    client, home, directory = _cycle_api_client(tmp_path, monkeypatch, quota_state)
    with client:
        assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
        settings = client.get("/api/settings/agent-cli").json()
        assert next(a for a in settings["agents"] if a["id"] == "codex")["quota_cycle_mode"] == "first_use"
        project = next(item for item in client.get("/api/projects").json()["projects"] if item["name"] == "demo")
        assert client.post("/api/projects", json={"ids": [project["id"]], "status": "active"}).status_code == 200
        task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "倒推规划", "status": "todo"}).json()
        draft = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "草稿", "status": "draft"}).json()
        dispatch = {"project_id": project["id"], "stage": "planning", "agent": "codex", "tasks": [task["id"]]}
        target = (now + timedelta(minutes=305)).replace(second=0)
        target_iso = target.isoformat()

        preview = client.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "target_reset": target_iso, "cycle_minutes": 300})
        assert preview.status_code == 200, preview.text
        body = preview.json()
        assert body["due"] == (target - timedelta(minutes=300)).isoformat()
        assert body["dispatch"]["tasks"] == [task["id"]]
        cycle = body["cycle"]
        assert cycle["target"] == target_iso and cycle["minutes"] == 300
        assert cycle["label"] == "5h" and cycle["mechanism"] == "first_use"
        assert "首次调用启动" in cycle["source"]
        assert body["timezone"].startswith("UTC") and body["quota"]["status"] == "ready"
        assert "status: todo" in Path(task["file"]).read_text(encoding="utf-8")

        past_target = (now - timedelta(minutes=5)).isoformat()
        response = client.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "target_reset": past_target, "cycle_minutes": 300})
        assert response.status_code == 400 and "目标重置时间" in response.json()["detail"]
        elapsed = client.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "target_reset": (now + timedelta(minutes=2)).isoformat(), "cycle_minutes": 300})
        assert elapsed.status_code == 400
        assert "倒推启动时间已过" in elapsed.json()["detail"] and "重选" in elapsed.json()["detail"]
        invalid_period = client.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "target_reset": target_iso, "cycle_minutes": 0})
        assert invalid_period.status_code == 400 and "周期" in invalid_period.json()["detail"]
        execution = client.post("/api/agent-schedules/preview", json={
            "dispatch": {**dispatch, "stage": "execution"}, "target_reset": target_iso, "cycle_minutes": 300})
        assert execution.status_code == 200 and execution.json()["dispatch"]["tasks"] == []
        approved = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "已批准倒推", "status": "draft"}).json()
        assert client.post("/api/tasks/action", json={"project_id": project["id"], "task_id": approved["id"], "action": "approve"}).status_code == 200
        execution_dispatch = {**dispatch, "stage": "execution", "tasks": [approved["id"], task["id"]]}
        execution = client.post("/api/agent-schedules/preview", json={
            "dispatch": execution_dispatch, "target_reset": target_iso, "cycle_minutes": 300})
        assert execution.status_code == 200, execution.text
        assert execution.json()["dispatch"]["tasks"] == [approved["id"]]
        assert execution.json()["skipped"][0]["id"] == task["id"]
        saved_execution = client.post("/api/agent-schedules", json={
            "dispatch": execution.json()["dispatch"], "target_reset": target_iso, "cycle_minutes": 300})
        assert saved_execution.status_code == 200, saved_execution.text
        assert saved_execution.json()["dispatch"]["stage"] == "execution"
        assert client.patch(f"/api/agent-schedules/{saved_execution.json()['id']}", json={"cancel": True}).status_code == 200
        multiple = client.post("/api/agent-schedules/preview", json={
            "dispatch": {**dispatch, "tasks": [task["id"], draft["id"]]}, "target_reset": target_iso, "cycle_minutes": 300})
        assert multiple.status_code == 200
        assert multiple.json()["dispatch"]["tasks"] == [task["id"]]
        assert multiple.json()["skipped"][0]["id"] == draft["id"]
        not_todo = client.post("/api/agent-schedules/preview", json={
            "dispatch": {**dispatch, "tasks": [draft["id"]]}, "target_reset": target_iso, "cycle_minutes": 300})
        assert not_todo.status_code == 200, not_todo.text
        assert not_todo.json()["dispatch"]["tasks"] == []
        assert not_todo.json()["skipped"][0]["reason"].startswith("倒推首次调用仅支持待规划任务")
        not_todo_create = client.post("/api/agent-schedules", json={
            "dispatch": {**dispatch, "tasks": [draft["id"]]}, "target_reset": target_iso, "cycle_minutes": 300})
        assert not_todo_create.status_code == 400 and "倒推首次调用仅支持待规划任务" in not_todo_create.json()["detail"]

        quota_state["reset"] = (target + timedelta(minutes=30)).isoformat()
        quota_state["remaining"] = 70
        active = client.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "target_reset": target_iso, "cycle_minutes": 300})
        assert active.status_code == 200
        assert active.json()["prediction"]["conflicts"][0]["id"] == "proposed"
        assert active.json()["prediction"]["windows"][0]["end"] == quota_state["reset"]
        quota_state["reset"] = None
        quota_state["remaining"] = 100

        created = client.post("/api/agent-schedules", json={
            "dispatch": body["dispatch"], "target_reset": target_iso, "cycle_minutes": 300})
        assert created.status_code == 200, created.text
        row = created.json()
        assert row["source"] == "cycle"
        assert row["due"] == body["due"]
        assert row["cycle"]["target"] == target_iso and row["cycle"]["minutes"] == 300
        assert row["cycle"]["mechanism"] == "first_use"
        assert "status: todo" in Path(task["file"]).read_text(encoding="utf-8")
        duplicate = client.post("/api/agent-schedules", json={
            "dispatch": body["dispatch"], "target_reset": target_iso, "cycle_minutes": 300})
        assert duplicate.status_code == 400 and "任务已有预约" in duplicate.json()["detail"]
        new_target = (now + timedelta(minutes=400)).replace(second=0)
        rescheduled = client.patch(f"/api/agent-schedules/{row['id']}", json={"due": new_target.isoformat()})
        assert rescheduled.status_code == 200, rescheduled.text
        assert rescheduled.json()["due"] == (new_target - timedelta(minutes=300)).isoformat()
        assert rescheduled.json()["cycle"]["target"] == new_target.isoformat()
        assert client.patch(f"/api/agent-schedules/{row['id']}", json={"cancel": True}).json()["status"] == "cancelled"
        assert client.patch(f"/api/agent-schedules/{row['id']}", json={"delete": True}).status_code == 200

        # Fixed and unknown mechanisms refuse back-calculation; ordinary scheduling stays available.
        base = client.get("/api/settings/agent-cli").json()
        payload = {key: base[key] for key in (
            "planning", "execution", "planning_alternatives", "execution_alternatives",
            "auto_fallback_on_quota", "quota_refresh_mode", "quota_refresh_interval_minutes")}
        for mode, expected in (("fixed", "固定周期"), ("unknown", "尚未核实")):
            payload["agents"] = [{"id": "codex", "name": "Codex", "quota_cycle_mode": mode}]
            saved = client.put("/api/settings/agent-cli", json=payload)
            assert saved.status_code == 200, saved.text
            refused = client.post("/api/agent-schedules/preview", json={
                "dispatch": dispatch, "target_reset": target_iso, "cycle_minutes": 300})
            assert refused.status_code == 400 and expected in refused.json()["detail"]
            ordinary = client.post("/api/agent-schedules/preview", json={
                "dispatch": dispatch, "due": (now + timedelta(minutes=30)).isoformat()})
            assert ordinary.status_code == 200 and ordinary.json()["cycle"] is None


def _cycle_scheduler_fixture(tmp_path, monkeypatch, quota_state, script):
    import json
    import sys
    from web.app import create_app
    from workbench import agent_cli, agent_dispatch, agent_usage

    original_init = ScheduleStore.__init__
    monkeypatch.setattr(ScheduleStore, "__init__", lambda self, path, clock=None:
                        original_init(self, path, lambda: clock_time["now"]))
    clock_time = {"now": datetime.now(timezone.utc).replace(microsecond=0)}
    home = tmp_path / "home"
    home.mkdir()
    directory = tmp_path / "projects" / "demo"
    directory.mkdir(parents=True)
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(directory.parent), "label": "fixture"}],
        "agent_cli": {
            "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
            "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "low"},
            "quota_refresh_mode": "manual",
            "agents": [{"id": "codex", "name": "Codex", "quota_cycle_mode": "first_use"}],
        },
    }), encoding="utf-8")
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: sys._base_executable)
    monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=None: {
        "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
        "model": True, "efforts": ["low", "medium", "high"], "permissions": ["turbo"],
        "state": "available", "reason": "ok"})

    def view(*args, **kwargs):
        windows = [{"label": "5h", "remaining": quota_state.get("remaining", 100), "unit": "%",
                    "window_minutes": 300, "reset": quota_state.get("reset")}]
        return {"source": "fixture", "status": quota_state.get("status", "ready"),
                "reason": quota_state.get("reason", ""), "updated": quota_state.get("updated"),
                "windows": windows}
    monkeypatch.setattr(agent_usage.QuotaCache, "view", view)
    monkeypatch.setattr(agent_usage.QuotaCache, "refresh", lambda *args, **kwargs: None)
    script_path = tmp_path / "fake_cli.py"
    script_path.write_text(script, encoding="utf-8")
    command_files = {"script": str(script_path)}
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command", lambda self, prompt: (
        [sys._base_executable, command_files["script"]], b""))
    client = create_app(home=home, connector_factory=lambda: None)
    return client, home, directory, clock_time, command_files


@pytest.mark.parametrize("stage", ["planning", "execution"])
def test_cycle_scheduler_normal_due_runs_once_and_verifies_score(tmp_path, monkeypatch, stage):
    import json
    import time
    from fastapi.testclient import TestClient

    calls = tmp_path / "calls.txt"
    quota_state = {"status": "ready", "remaining": 100, "reset": None}
    script = f'''import json, pathlib, sys
path = pathlib.Path({str(calls)!r})
path.write_text((path.read_text() if path.exists() else '') + 'x')
for card in pathlib.Path('.workbench/tasks').glob('*.md'):
    card.write_bytes(card.read_bytes().replace(b'status: planning', b'status: draft'))
print(json.dumps({{'type':'thread.started','thread_id':'fixture'}}))
print(json.dumps({{'type':'turn.completed','session_id':'fixture'}}))
'''
    client, home, directory, clock_time, command_files = _cycle_scheduler_fixture(
        tmp_path, monkeypatch, quota_state, script)
    target = clock_time["now"] + timedelta(minutes=305)
    quota_state["updated"] = target.isoformat()

    def update_quota_after_call():
        if calls.exists() and calls.read_text() == "x":
            quota_state["remaining"] = 99
            quota_state["reset"] = target.isoformat()

    with TestClient(client) as api:
        assert api.post("/api/settings/agent-cli/codex/enable").status_code == 200
        project = next(item for item in api.get("/api/projects").json()["projects"] if item["name"] == "demo")
        assert api.post("/api/projects", json={"ids": [project["id"]], "status": "active"}).status_code == 200
        task = api.post(f"/api/projects/{project['id']}/tasks", json={"title": "正常倒推", "status": "todo" if stage == "planning" else "draft"}).json()
        if stage == "execution":
            assert api.post("/api/tasks/action", json={"project_id": project["id"], "task_id": task["id"], "action": "approve"}).status_code == 200
        dispatch = {"project_id": project["id"], "stage": stage, "agent": "codex", "tasks": [task["id"]]}
        preview = api.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "target_reset": target.isoformat(), "cycle_minutes": 300})
        assert preview.status_code == 200, preview.text
        body = preview.json()
        created = api.post("/api/agent-schedules", json={
            "dispatch": body["dispatch"], "target_reset": body["cycle"]["target"], "cycle_minutes": 300})
        assert created.status_code == 200, created.text
        row_id = created.json()["id"]
        from pathlib import Path
        card = Path(task["file"])
        assert (b"status: todo" if stage == "planning" else b"status: approved") in card.read_bytes()
        assert not calls.exists()
        update_quota_after_call()
        clock_time["now"] += timedelta(minutes=5)
        deadline = time.monotonic() + 10
        row = created.json()
        while time.monotonic() < deadline:
            row = next(r for r in api.get("/api/agent-schedules").json()["schedules"] if r["id"] == row_id)
            if row["status"] == "finished" and row.get("cycle_result"):
                break
            update_quota_after_call()
            time.sleep(0.1)
        assert row["status"] == "finished", {"status": row["status"], "results": row["results"], "cycle_result": row.get("cycle_result")}
        assert row["cycle_result"]["status"] == "matched", {"status": row["status"], "results": row["results"], "cycle_result": row.get("cycle_result")}
        assert row["cycle_result"]["actual_reset"] == target.isoformat()
        assert row["quota_after"]["windows"][0]["reset"] == target.isoformat()
        assert row["results"] and row["results"][0]["run_id"]
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and (not calls.exists() or calls.read_text() != "x"):
            time.sleep(0.05)
        assert calls.read_text() == "x"
        time.sleep(1.2)
        assert calls.read_text() == "x"
        row = next(r for r in api.get("/api/agent-schedules").json()["schedules"] if r["id"] == row_id)
        assert row["status"] == "finished" and row["cycle_result"]["status"] == "matched"


def test_cycle_scheduler_active_cycle_skips_without_dispatch(tmp_path, monkeypatch):
    import time
    from pathlib import Path
    from fastapi.testclient import TestClient

    calls = tmp_path / "calls.txt"
    quota_state = {"status": "ready", "remaining": 100, "reset": None}
    script = f'''import pathlib
pathlib.Path({str(calls)!r}).write_text('ran')
'''
    client, home, directory, clock_time, command_files = _cycle_scheduler_fixture(
        tmp_path, monkeypatch, quota_state, script)
    target = clock_time["now"] + timedelta(minutes=305)
    with TestClient(client) as api:
        assert api.post("/api/settings/agent-cli/codex/enable").status_code == 200
        project = next(item for item in api.get("/api/projects").json()["projects"] if item["name"] == "demo")
        assert api.post("/api/projects", json={"ids": [project["id"]], "status": "active"}).status_code == 200
        task = api.post(f"/api/projects/{project['id']}/tasks",
                        json={"title": "其他调用已启动周期", "status": "todo"}).json()
        dispatch = {"project_id": project["id"], "stage": "planning", "agent": "codex", "tasks": [task["id"]]}
        preview = api.post("/api/agent-schedules/preview", json={
            "dispatch": dispatch, "target_reset": target.isoformat(), "cycle_minutes": 300})
        assert preview.status_code == 200, preview.text
        created = api.post("/api/agent-schedules", json={
            "dispatch": preview.json()["dispatch"], "target_reset": preview.json()["cycle"]["target"],
            "cycle_minutes": 300})
        assert created.status_code == 200, created.text
        row_id = created.json()["id"]
        # Another call starts the cycle between scheduling and the back-calculated start time.
        quota_state["reset"] = (target + timedelta(minutes=30)).isoformat()
        quota_state["remaining"] = 60
        clock_time["now"] += timedelta(minutes=5)
        deadline = time.monotonic() + 10
        row = created.json()
        while time.monotonic() < deadline:
            row = next(r for r in api.get("/api/agent-schedules").json()["schedules"] if r["id"] == row_id)
            if row["status"] in {"finished", "failed"}:
                break
            time.sleep(0.1)
        assert row["status"] == "failed", row
        assert "已有活跃周期" in row["results"][0]["reason"]
        assert not calls.exists()
        assert "status: todo" in Path(task["file"]).read_text(encoding="utf-8")


def test_cycle_scheduler_revoked_task_and_cancel_skip_without_dispatch(tmp_path, monkeypatch):
    import time
    from pathlib import Path
    from fastapi.testclient import TestClient

    calls = tmp_path / "calls.txt"
    quota_state = {"status": "ready", "remaining": 100, "reset": None}
    script = f'''import pathlib
pathlib.Path({str(calls)!r}).write_text('ran')
'''
    client, home, directory, clock_time, command_files = _cycle_scheduler_fixture(
        tmp_path, monkeypatch, quota_state, script)
    target = clock_time["now"] + timedelta(minutes=305)
    with TestClient(client) as api:
        assert api.post("/api/settings/agent-cli/codex/enable").status_code == 200
        project = next(item for item in api.get("/api/projects").json()["projects"] if item["name"] == "demo")
        assert api.post("/api/projects", json={"ids": [project["id"]], "status": "active"}).status_code == 200
        create = lambda title: api.post(f"/api/projects/{project['id']}/tasks",
                                        json={"title": title, "status": "todo"}).json()
        changed_task, cancelled_task = create("任务已撤销"), create("预约已取消")

        def schedule(task):
            dispatch = {"project_id": project["id"], "stage": "planning", "agent": "codex", "tasks": [task["id"]]}
            preview = api.post("/api/agent-schedules/preview", json={
                "dispatch": dispatch, "target_reset": target.isoformat(), "cycle_minutes": 300})
            assert preview.status_code == 200, preview.text
            response = api.post("/api/agent-schedules", json={
                "dispatch": preview.json()["dispatch"], "target_reset": preview.json()["cycle"]["target"],
                "cycle_minutes": 300})
            assert response.status_code == 200, response.text
            return response.json()["id"]

        changed_id = schedule(changed_task)
        target += timedelta(minutes=300)
        cancelled_id = schedule(cancelled_task)
        changed_card = Path(changed_task["file"])
        changed_card.write_text(changed_card.read_text(encoding="utf-8").replace("status: todo", "status: draft", 1),
                                encoding="utf-8")
        assert api.patch(f"/api/agent-schedules/{cancelled_id}", json={"cancel": True}).status_code == 200
        clock_time["now"] += timedelta(minutes=5)
        deadline = time.monotonic() + 10
        rows = {}
        while time.monotonic() < deadline:
            rows = {r["id"]: r for r in api.get("/api/agent-schedules").json()["schedules"]}
            if rows[changed_id]["status"] == "finished":
                break
            time.sleep(0.1)
        assert rows[changed_id]["status"] == "finished", rows[changed_id]
        assert rows[changed_id]["results"][0]["reason"] == "任务状态或派发记录已变化"
        assert rows[cancelled_id]["status"] == "cancelled"
        assert not calls.exists()
        assert "status: draft" in changed_card.read_text(encoding="utf-8")


def test_cycle_remode_and_append(tmp_path):
    from workbench.dispatch_schedule import cycle_start, cycle_result
    now = datetime.now(timezone.utc)
    store = ScheduleStore(tmp_path / "schedule.json", lambda: now)
    target = (now + timedelta(hours=6)).isoformat()
    dispatch = {"project_id": "p", "stage": "planning", "agent": "codex", "tasks": ["A"]}
    row = store.create(dispatch, cycle_start(target, 300), {"A": []}, source="cycle", cycle={"target": target, "minutes": 300})
    with pytest.raises(ValueError):
        store.regroup([{"id": row["id"], "task_id": "A"}], due=target)
    appended = store.regroup([], destination=row["id"], append=["B"], snapshots={"B": []})
    assert appended["dispatch"]["tasks"] == ["A", "B"]
    assert appended["cycle"]["target"] == target
    store.batch([row["id"]], due=target, mode="fixed")
    saved = store.read()[0]
    assert saved["due"] == target and saved["cycle"] is None and saved["source"] == "manual"
    for seconds in [-61, -60, 60, 61]:
        reset = (datetime.fromisoformat(target) + timedelta(seconds=seconds)).isoformat()
        result = cycle_result({"status": "ready", "windows": [{"window_minutes": 300, "reset": reset}]}, {"target": target, "minutes": 300})
        assert result["deviation_seconds"] == seconds
        assert result["status"] == ("matched" if abs(seconds) <= 60 else "deviated")

def test_schedule_converts_todos_only_on_confirmation(tmp_path, monkeypatch):
    config = {"planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
              "quota_refresh_mode": "manual"}
    client, home, directory = _schedule_client(tmp_path, monkeypatch, config)
    with client as api:
        api.post("/api/settings/agent-cli/codex/enable").raise_for_status()
        project = next(item["id"] for item in api.get("/api/projects").json()["projects"] if item["name"] == "demo")
        todo = api.post(f"/api/projects/{project}/todos", json={"title": "待办", "notes": "原始说明"}).raise_for_status().json()
        due = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        body = {"dispatch": {"project_id": project, "stage": "planning", "agent": "codex",
                             "tasks": [], "todos": [todo["id"]]}, "due": due}
        preview = api.post("/api/agent-schedules/preview", json=body).raise_for_status().json()
        assert preview["todos"] == [{"id": todo["id"], "title": todo["title"]}]
        assert not list(directory.glob(".workbench/tasks/T*.md"))
        row = api.post("/api/agent-schedules", json=body).raise_for_status().json()
        task = row["converted"][0]
        assert row["dispatch"]["tasks"] == [task["id"]]
        assert row["dispatch"]["todos"] == []
        assert task["source_todo"] == str(todo["id"])
        assert task["status"] == "todo"
        assert "原始说明" in task["sections"]["说明"]
        assert api.post("/api/agent-schedules", json=body).status_code == 400
        assert len(list(directory.glob(".workbench/tasks/T*.md"))) == 1


@pytest.mark.parametrize("stage", ["planning", "execution"])
def test_scheduled_bubble_edit_updates_only_matching_snapshot(tmp_path, monkeypatch, stage):
    import hashlib
    config = {stage: {"agent": "codex", "model": "gpt-5.4", "effort": "low"},
              "quota_refresh_mode": "manual"}
    client, home, directory = _schedule_client(tmp_path, monkeypatch, config)
    with client as api:
        api.post("/api/settings/agent-cli/codex/enable").raise_for_status()
        project = next(item for item in api.get("/api/projects").json()["projects"] if item["name"] == "demo")
        api.post("/api/projects", json={"ids": [project["id"]], "status": "active"}).raise_for_status()
        task = api.post(f"/api/projects/{project['id']}/tasks", json={"title": "编辑预约", "notes": "原文", "status": "todo"}).json()
        ref = {"project_id": project["id"], "task_id": task["id"]}
        if stage == "execution":
            task = api.post("/api/tasks/action", json={**ref, "action": "approve"}).json()
        due = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        dispatch = {"project_id": project["id"], "stage": stage, "agent": "codex", "tasks": [task["id"]]}
        response = api.post("/api/agent-schedules", json={"dispatch": dispatch, "due": due})
        response.raise_for_status()
        original = response.json()
        saved = api.put("/api/tasks/feedback", json={**ref, "entry_id": "request", "version": task["content_version"], "text": "最新需求"})
        saved.raise_for_status()
        saved = saved.json()
        row = next(r for r in api.get("/api/agent-schedules").json()["schedules"] if r["id"] == original["id"])
        path = directory / ".workbench" / "tasks" / f"{task['id']}.md"
        assert row["due"] == original["due"] and row["status"] == "pending"
        assert row["snapshots"][task["id"]] == [saved["status"], saved["updated"], saved["dispatched"], hashlib.sha256(path.read_bytes()).hexdigest()]
        assert saved["rounds"][-1]["request"] == "最新需求"
        assert api.put("/api/tasks/feedback", json={**ref, "entry_id": "request", "version": task["content_version"], "text": "过期"}).status_code == 400


def test_predict_reserved_windows():
    from workbench.dispatch_schedule import predict_windows
    now = datetime.fromisoformat("2026-12-27T23:00:00+08:00")
    reset = "2026-12-28T01:50:00+08:00"
    quota = {"status": "ready", "windows": [{"window_minutes": 300, "reset": reset, "remaining": 0}]}
    reservation = {"id": "existing", "status": "pending", "due": "2026-12-28T01:51:00+08:00"}
    for target, conflict in [("04:39", True), ("11:50", True), ("11:51", False)]:
        end = datetime.fromisoformat("2026-12-28T" + target + ":00+08:00")
        proposed = {"id": "proposed", "status": "pending", "due": (end-timedelta(hours=5)).isoformat(),
                    "cycle": {"minutes": 300}}
        result = predict_windows(quota, "first_use", 300, end.isoformat(), [reservation, proposed], now)
        assert bool(result["conflicts"]) == conflict
        assert result["windows"][1]["start"] == reservation["due"]
        assert any(w["source"] == "proposed" for w in result["windows"])


def test_prediction_exact_boundary_and_minute_suggestion():
    from workbench.dispatch_schedule import predict_windows
    now = datetime.fromisoformat("2026-12-28T07:16:00+08:00")
    for minutes in (300, 10080):
        span = timedelta(minutes=minutes)
        due = datetime.fromisoformat("2026-12-28T11:52:00+08:00")
        target = (due + span).isoformat()
        row = dict(id="proposed", status="pending", due=due.isoformat(), cycle={"minutes": minutes})
        for seconds in (0, 1):
            quota = {"status": "ready", "windows": [{"window_minutes": minutes,
                     "reset": (due + timedelta(seconds=seconds)).isoformat(), "remaining": 0}]}
            result = predict_windows(quota, "first_use", minutes, target, [row], now)
            assert bool(result["conflicts"]) == bool(seconds)
            if seconds:
                conflict = result["conflicts"][0]
                assert conflict["next_due"] == (due + timedelta(minutes=1)).isoformat()
                assert conflict["next_target"] == (due + span + timedelta(minutes=1)).isoformat()
                assert conflict["end"] == quota["windows"][0]["reset"]
                retry = dict(row, due=conflict["next_due"])
                assert not predict_windows(quota, "first_use", minutes, conflict["next_target"], [retry], now)["conflicts"]


@pytest.mark.parametrize("mode,expected", [("count", 3), ("deadline", 2), ("unlimited", 5)])
def test_retry_policy_boundaries(mode, expected):
    from workbench.dispatch_schedule import retry_due
    now = datetime(2026, 12, 28, 14, 5, tzinfo=timezone.utc)
    policy = dict(mode=mode, count=3, interval=10, attempt=1,
                  deadline=(now + timedelta(minutes=20)).isoformat())
    attempts = []
    for attempt in range(1, 6):
        policy["attempt"] = attempt
        try:
            retry_due(policy, now, now)
        except ValueError:
            break
        attempts.append(now)
        now += timedelta(minutes=10)
    assert len(attempts) == expected
