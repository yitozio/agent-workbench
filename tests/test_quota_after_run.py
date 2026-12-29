"""Tests for automatic quota refresh after CLI runs and external GUI task transitions."""
import json
from time import monotonic, sleep

from fastapi.testclient import TestClient

from web.app import create_app
from workbench import agent_cli, agent_usage


def _seed_project_with_task(tmp_path, home, task_id, status, author="Antigravity", executor="Codex"):
    src = tmp_path / "repos"
    proj = src / "demo-app"
    tasks_dir = proj / ".workbench" / "tasks"
    tasks_dir.mkdir(parents=True, exist_ok=True)
    task_file = tasks_dir / f"{task_id}.md"
    task_file.write_text(
        "\n".join([
            "---",
            f"id: {task_id}",
            "title: Test quota refresh",
            f"status: {status}",
            f"author: {author}",
            f"executor: {executor}",
            "depends:",
            "created: 2026-12-26T00:00+08:00",
            "updated: 2026-12-26T00:00+08:00",
            "---",
            "",
            "## 目标",
            "test",
        ]),
        encoding="utf-8",
    )
    return src, task_file


def _set_task_status(task_file, new_status):
    text = task_file.read_text(encoding="utf-8")
    for old in ("todo", "planning", "draft", "approved", "queued", "in-progress", "review", "done"):
        text = text.replace(f"status: {old}", f"status: {new_status}")
    task_file.write_text(text, encoding="utf-8")


def test_gui_task_transitions_trigger_quota_refresh_in_after_run_mode(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(
        json.dumps({
            "agent_cli": {
                "agents": [
                    {"id": "codex", "name": "Codex", "executable": "codex", "active": True},
                    {"id": "antigravity", "name": "Antigravity", "executable": "agy", "active": True},
                ],
                "quota_refresh_mode": "after_run",
            }
        }),
        encoding="utf-8",
    )
    src, task_file = _seed_project_with_task(tmp_path, home, "T261226-50", "planning", author="Antigravity", executor="Codex")

    calls = []

    def fake_refresh(self, agents, home_dir, *, only_stale=False, ttl=None):
        calls.append(([a.id for a in agents], only_stale))

    monkeypatch.setattr(agent_usage.QuotaCache, "refresh", fake_refresh)

    with TestClient(create_app(home=home)) as client:
        assert client.put("/api/project-sources", json={"sources": [{"path": str(src), "label": "repos"}]}).status_code == 200
        pids = [p["id"] for p in client.get("/api/projects?activity=false&git=false").json()["projects"]]
        assert client.post("/api/projects", json={"ids": pids, "status": "active"}).status_code == 200

        # Baseline load (should NOT trigger refresh)
        assert client.get("/api/tasks").status_code == 200
        sleep(0.1)
        calls.clear()

        # Simulate GUI planning completion: planning -> draft (author: Antigravity)
        _set_task_status(task_file, "draft")
        assert client.get("/api/tasks").status_code == 200
        deadline = monotonic() + 2
        while monotonic() < deadline and not calls:
            sleep(0.02)
        assert any("antigravity" in ids and stale is False for ids, stale in calls)

        # Simulate GUI execution completion: in-progress -> review (executor: Codex)
        _set_task_status(task_file, "in-progress")
        assert client.get("/api/tasks").status_code == 200
        calls.clear()
        _set_task_status(task_file, "review")
        assert client.get("/api/tasks").status_code == 200
        deadline = monotonic() + 2
        while monotonic() < deadline and not calls:
            sleep(0.02)
        assert any("codex" in ids and stale is False for ids, stale in calls)


def test_gui_task_transitions_do_not_refresh_in_manual_mode(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(
        json.dumps({
            "agent_cli": {
                "agents": [
                    {"id": "antigravity", "name": "Antigravity", "executable": "agy", "active": True},
                ],
                "quota_refresh_mode": "manual",
            }
        }),
        encoding="utf-8",
    )
    src, task_file = _seed_project_with_task(tmp_path, home, "T261226-51", "planning", author="Antigravity")
    calls = []
    monkeypatch.setattr(agent_usage.QuotaCache, "refresh", lambda self, agents, *a, **kw: calls.append([x.id for x in agents]))

    with TestClient(create_app(home=home)) as client:
        client.put("/api/project-sources", json={"sources": [{"path": str(src), "label": "repos"}]})
        pids = [p["id"] for p in client.get("/api/projects?activity=false&git=false").json()["projects"]]
        client.post("/api/projects", json={"ids": pids, "status": "active"})
        client.get("/api/tasks")
        _set_task_status(task_file, "draft")
        client.get("/api/tasks")
        sleep(0.15)
        assert calls == []


def test_busy_lock_retries_instead_of_dropping_refresh(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(
        json.dumps({
            "agent_cli": {
                "agents": [
                    {"id": "antigravity", "name": "Antigravity", "executable": "agy", "active": True},
                ],
                "quota_refresh_mode": "after_run",
            }
        }),
        encoding="utf-8",
    )
    src, task_file = _seed_project_with_task(tmp_path, home, "T261226-52", "planning", author="Antigravity")
    attempts = []

    def flaky_refresh(self, agents, *a, **kw):
        attempts.append(([x.id for x in agents], kw.get("only_stale")))
        if len([x for x in attempts if x[1] is False]) == 1:
            raise agent_usage.UsageUnavailable("busy", "正在查询额度")

    monkeypatch.setattr(agent_usage.QuotaCache, "refresh", flaky_refresh)
    with TestClient(create_app(home=home)) as client:
        client.put("/api/project-sources", json={"sources": [{"path": str(src), "label": "repos"}]})
        pids = [p["id"] for p in client.get("/api/projects?activity=false&git=false").json()["projects"]]
        client.post("/api/projects", json={"ids": pids, "status": "active"})
        client.get("/api/tasks")
        _set_task_status(task_file, "draft")
        client.get("/api/tasks")
        deadline = monotonic() + 3
        while monotonic() < deadline and len([x for x in attempts if x[1] is False]) < 2:
            sleep(0.02)
        assert len([x for x in attempts if x[1] is False]) >= 2


def test_auto_refresh_filters_respect_per_agent_toggle(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({
        "agent_cli": {
            "agents": [
                {"id": "codex", "name": "Codex", "executable": "codex", "active": True},
                {"id": "antigravity", "name": "Antigravity", "executable": "agy", "active": True,
                 "quota_auto_refresh": False},
            ],
            "quota_refresh_mode": "after_run",
        }
    }), encoding="utf-8")
    src, task_file = _seed_project_with_task(tmp_path, home, "T261226-53", "planning",
                                             author="Antigravity", executor="Codex")
    calls = []

    def fake_refresh(self, agents, home_dir, *, only_stale=False, ttl=None):
        calls.append(([a.id for a in agents], only_stale))

    monkeypatch.setattr(agent_usage.QuotaCache, "refresh", fake_refresh)

    with TestClient(create_app(home=home)) as client:
        assert client.put("/api/project-sources",
                          json={"sources": [{"path": str(src), "label": "repos"}]}).status_code == 200
        pids = [project["id"] for project in client.get("/api/projects?activity=false&git=false").json()["projects"]]
        assert client.post("/api/projects", json={"ids": pids, "status": "active"}).status_code == 200
        # Startup stale refresh must skip the disabled agent.
        deadline = monotonic() + 2
        while monotonic() < deadline and not calls:
            sleep(0.02)
        assert calls and all("antigravity" not in ids for ids, _ in calls)
        assert any(ids == ["codex"] and stale is True for ids, stale in calls)

        assert client.get("/api/tasks").status_code == 200
        sleep(0.1)
        calls.clear()

        # GUI planning completion by Antigravity must not auto refresh it.
        _set_task_status(task_file, "draft")
        assert client.get("/api/tasks").status_code == 200
        sleep(0.25)
        assert calls == []

        # GUI execution completion by Codex still auto refreshes.
        _set_task_status(task_file, "in-progress")
        assert client.get("/api/tasks").status_code == 200
        calls.clear()
        _set_task_status(task_file, "review")
        assert client.get("/api/tasks").status_code == 200
        deadline = monotonic() + 2
        while monotonic() < deadline and not calls:
            sleep(0.02)
        assert any(ids == ["codex"] and stale is False for ids, stale in calls)

        calls.clear()
        # Automatic endpoint skips disabled agents.
        assert client.post("/api/agent-stats/refresh-quota?automatic=true").status_code == 200
        assert calls and all("antigravity" not in ids for ids, _ in calls)
        # Manual global and single-agent refresh remain available.
        calls.clear()
        assert client.post("/api/agent-stats/refresh-quota").status_code == 200
        assert any("codex" in ids for ids, _ in calls) and any("antigravity" in ids for ids, _ in calls)
        calls.clear()
        assert client.post("/api/agent-stats/refresh-quota?agent_id=antigravity").status_code == 200
        assert any("antigravity" in ids for ids, _ in calls)
        calls.clear()
        assert client.post("/api/agent-stats/refresh-quota?agent_id=antigravity&automatic=true").status_code == 200
        assert all("antigravity" not in ids for ids, _ in calls)
        # Enabling an agent with auto refresh off must not auto query.
        calls.clear()
        monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=3: {
            "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
            "model": True, "efforts": [], "state": "available", "reason": "ok"})
        assert client.post("/api/settings/agent-cli/antigravity/enable").status_code == 200
        sleep(0.1)
        assert calls == []


def test_cli_run_finish_respects_quota_auto_refresh_toggle(tmp_path, monkeypatch):
    import sys
    from workbench import agent_dispatch

    home = tmp_path / "home"
    home.mkdir()
    directory = tmp_path / "repos" / "demo-app"
    directory.mkdir(parents=True)
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(directory.parent), "label": "repos"}],
        "agent_cli": {
            "agents": [{"id": "codex", "name": "Codex", "executable": "codex", "active": True,
                        "quota_auto_refresh": False}],
            "planning": {"agent": "codex"},
            "quota_refresh_mode": "after_run",
        },
    }), encoding="utf-8")
    script = tmp_path / "fake_cli.py"
    script.write_text(
        "import json, sys\n"
        "sys.stdin.buffer.read()\n"
        "print(json.dumps({'type': 'thread.started', 'thread_id': 's'}))\n"
        "print(json.dumps({'type': 'turn.completed', 'session_id': 's'}))\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: sys._base_executable)
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command",
                        lambda self, prompt: ([sys._base_executable, "-u", str(script)], b""))
    monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=None: {
        "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
        "model": True, "efforts": [], "state": "available", "reason": "ok"})
    calls = []
    monkeypatch.setattr(agent_usage.QuotaCache, "refresh",
                        lambda self, agents, home_dir, *, only_stale=False, ttl=None:
                        calls.append(([a.id for a in agents], only_stale)))

    def run_once(client, project_id, title):
        task = client.post(f"/api/projects/{project_id}/tasks", json={"title": title, "status": "todo"}).json()
        request = {"project_id": project_id, "stage": "planning", "tasks": [task["id"]], "agent": "codex"}
        preview = client.post("/api/agent-dispatch/preview", json=request)
        assert preview.status_code == 200, preview.text
        response = client.post("/api/agent-dispatch", json={
            **request, "accept_directory": True, "preview_token": preview.json()["preview_token"]})
        assert response.status_code == 200, response.text
        run_id = response.json()["run_id"]
        deadline = monotonic() + 8
        while monotonic() < deadline:
            runs = {row["id"]: row for row in client.get("/api/agent-dispatch/runs").json()["runs"]}
            if runs[run_id]["result"] != "running":
                return run_id
            sleep(0.03)
        raise AssertionError("run did not finish")

    with TestClient(create_app(home=home)) as client:
        assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
        project = client.get("/api/projects").json()["projects"][0]
        sleep(0.1)
        calls.clear()

        # Run finish must not auto refresh when the per-agent toggle is off.
        run_once(client, project["id"], "禁用自动刷新运行")
        sleep(0.3)
        assert calls == []

        # Manual refresh is still allowed.
        assert client.post("/api/agent-stats/refresh-quota?agent_id=codex").status_code == 200
        assert calls and calls[-1] == (["codex"], False)

        # Turning the toggle on lets the next run finish auto refresh again.
        assert client.put("/api/settings/agent-cli/codex/quota-auto-refresh",
                          json={"enabled": True}).status_code == 200
        calls.clear()
        run_once(client, project["id"], "启用自动刷新运行")
        deadline = monotonic() + 3
        while monotonic() < deadline and not any(ids == ["codex"] and stale is False for ids, stale in calls):
            sleep(0.03)
        assert any(ids == ["codex"] and stale is False for ids, stale in calls)
