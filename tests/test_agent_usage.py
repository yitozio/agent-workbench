import json
import sys
from contextlib import closing
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from web.app import create_app
from workbench import agent_cli, agent_dispatch, agent_usage


def add_run(store, run_id, agent, stage, path, tasks, result="running"):
    with closing(store.connect()) as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'directory', '')""",
            (run_id, agent, stage, "same-name", path, json.dumps(tasks), agent_dispatch.timestamp(), result),
        )


def test_counts_track_projects_stages_and_restart(tmp_path):
    file = tmp_path / "usage.sqlite3"
    store = agent_dispatch.RunStore(file)
    add_run(store, "r1", "codex", "planning", "/one", ["T01", "T01", "T02"])
    add_run(store, "r2", "codex", "planning", "/one", ["T01"])
    add_run(store, "r3", "codex", "planning", "/two", ["T01"])
    add_run(store, "r4", "claude", "execution", "/one", ["T01"])
    add_run(store, "r5", "claude", "execution", "/two", ["T01"])
    assert store.counts() == {"codex": {"planning": 3}, "claude": {"execution": 2}}
    store.finish("r1", "completed")
    store.finish("r2", "failed")
    store.finish("r4", "stopped")
    assert store.counts() == {"codex": {"planning": 1}, "claude": {"execution": 1}}
    restarted = agent_dispatch.RunStore(file)
    assert restarted.counts() == {"codex": {"unknown": 1}, "claude": {"unknown": 1}}
    restarted.acknowledge("r3")
    assert restarted.counts() == {"claude": {"unknown": 1}}


def test_quota_source_status_and_freshness(tmp_path, monkeypatch):
    codex = agent_cli.Agent(id="codex", name="Codex")
    agy = agent_cli.Agent(id="antigravity", name="Antigravity")
    claude = agent_cli.Agent(id="claude", name="Claude Code")
    monkeypatch.setattr(agent_usage, "resolve", lambda agent: sys._base_executable)

    def limits(executable, cwd):
        return {"rateLimitsByLimitId": {"codex": {
            "primary": {"usedPercent": 22.5, "windowDurationMins": 300},
            "secondary": {"usedPercent": 100, "windowDurationMins": 10080}}},
            "token": "fixture-secret"}

    monkeypatch.setattr(agent_usage, "codex_limits", limits)
    def agy_query(executable, cwd):
        raise agent_usage.UsageUnavailable("unauthorized", "请先登录 Antigravity")

    monkeypatch.setattr(agent_usage, "antigravity_buckets", agy_query)
    cache = agent_usage.QuotaCache()
    assert cache.view(codex, tmp_path)["status"] == "pending"
    cache.refresh([codex, agy, claude], tmp_path)
    value = cache.view(codex, tmp_path)
    assert value["status"] == "ready"
    assert value["source"] == "Codex App Server"
    assert value["updated"]
    assert value["windows"] == [
        {"label": "codex · 300 分钟", "remaining": 77.5, "unit": "%", "reset": None},
        {"label": "codex · 10080 分钟", "remaining": 0, "unit": "%", "reset": None},
    ]
    assert "fixture-secret" not in json.dumps(value)
    assert cache.view(codex, tmp_path, now=datetime.now(timezone.utc) + timedelta(minutes=11))["status"] == "expired"
    assert cache.view(agy, tmp_path)["status"] == "unauthorized"
    assert cache.view(claude, tmp_path)["status"] == "unsupported"
    monkeypatch.setattr(agent_usage, "codex_limits", lambda *args: {})
    cache.refresh([codex], tmp_path)
    assert cache.view(codex, tmp_path)["status"] == "failed"
    assert cache.view(codex, tmp_path)["windows"] == []


def test_antigravity_json_filters_unknown_bucket_values(tmp_path, monkeypatch):
    data = {"command": {"data": {"groups": [{"buckets": [
        {"id": "5h", "remaining_fraction": 0.52, "reset_time": "2026-12-20T01:02:00Z"},
        {"id": "weekly", "remaining_fraction": None},
        {"id": "invalid", "remaining_fraction": True},
    ]}]}}}
    replies = iter([(0, "--json", ""), (0, json.dumps(data), "")])
    monkeypatch.setattr(agent_usage, "read_command", lambda *args: next(replies))
    assert agent_usage.antigravity_buckets("agy", tmp_path) == [
        {"label": "5h", "remaining": 52, "unit": "%", "reset": "2026-12-20T01:02:00+00:00"},
    ]


def test_stats_returns_zero_for_idle_and_unknown_after_service_restart(tmp_path):
    with TestClient(create_app(home=tmp_path)) as client:
        result = client.get("/api/agent-stats").json()
        assert all((agent["planning"], agent["execution"], agent["unknown"]) == (0, 0, 0)
                   for agent in result["agents"])
    store = agent_dispatch.RunStore(tmp_path / "data" / "agent-cli.sqlite3")
    add_run(store, "previous", "codex", "execution", "/one", ["T01"])
    with TestClient(create_app(home=tmp_path)) as client:
        result = client.get("/api/agent-stats").json()
        codex = next(agent for agent in result["agents"] if agent["id"] == "codex")
        assert codex["unknown"] == 1
        assert codex["execution"] == 0


def test_codex_reads_limits_over_stdio(tmp_path, monkeypatch):
    script = tmp_path / "server.py"
    script.write_text(
        "import json, sys\n"
        "for line in sys.stdin:\n"
        "    request = json.loads(line)\n"
        "    method = request['method']\n"
        "    if method == 'initialized': continue\n"
        "    replies = {'initialize': {}, 'account/read': {'account': {'type': 'chatgpt'}},\n"
        "               'account/rateLimits/read': {'rateLimits': {'primary': {'usedPercent': 12}}}}\n"
        "    print(json.dumps({'id': request['id'], 'result': replies[method]}), flush=True)\n",
        encoding="utf-8",
    )
    spawn = agent_usage.subprocess.Popen

    def fake_app_server(argv, **options):
        if argv[0] != "codex":
            return spawn(argv, **options)
        assert argv[1:] == ["app-server", "--listen", "stdio://"]
        return spawn([sys._base_executable, str(script)], **options)

    monkeypatch.setattr(agent_usage.subprocess, "Popen", fake_app_server)
    response = agent_usage.codex_limits("codex", tmp_path)
    assert agent_usage.codex_buckets(response)[0]["remaining"] == 88
