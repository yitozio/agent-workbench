import json
import sys
from threading import Event, Thread
from time import monotonic, sleep
from contextlib import closing
from datetime import datetime, timedelta, timezone

import pytest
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
        {"label": "codex · 300 分钟", "remaining": 77.5, "unit": "%", "window_minutes": 300, "reset": None},
        {"label": "codex · 10080 分钟", "remaining": 0, "unit": "%", "window_minutes": 10080, "reset": None},
    ]
    assert "fixture-secret" not in json.dumps(value)
    assert cache.view(codex, tmp_path, now=datetime.now(timezone.utc) + timedelta(minutes=11))["status"] == "expired"
    assert cache.view(agy, tmp_path)["status"] == "unauthorized"
    assert cache.view(claude, tmp_path)["status"] == "unsupported"
    monkeypatch.setattr(agent_usage, "codex_limits", lambda *args: {})
    cache.refresh([codex], tmp_path)
    assert cache.view(codex, tmp_path)["status"] == "failed"
    assert cache.view(codex, tmp_path)["windows"] == value["windows"]
    assert cache.view(codex, tmp_path)["updated"] == value["updated"]
    assert cache.view(codex, tmp_path)["stale"] is True


def test_antigravity_json_filters_unknown_bucket_values(tmp_path, monkeypatch):
    data = {"command": {"data": {"groups": [{"buckets": [
        {"id": "5h", "remaining_fraction": 0.52, "reset_time": "2026-12-20T01:02:00Z"},
        {"id": "weekly", "remaining_fraction": None},
        {"id": "invalid", "remaining_fraction": True},
    ]}]}}}
    replies = iter([(0, "--json", ""), (0, json.dumps(data), "")])
    monkeypatch.setattr(agent_usage, "read_command", lambda *args: next(replies))
    assert agent_usage.antigravity_buckets("agy", tmp_path) == [
        {"label": "5h", "remaining": 52, "unit": "%", "window_minutes": None, "reset": "2026-12-20T01:02:00+00:00"},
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
        assert [run["id"] for run in codex["active_runs"]] == ["previous"]
        assert codex["active_runs"][0]["result"] == "unknown"
        add_run(store, "current", "codex", "planning", "/one", ["T02"])
        for result in ("completed", "failed", "stopped"):
            add_run(store, result, "codex", "execution", "/one", ["T03"], result)
        codex = next(agent for agent in client.get("/api/agent-stats").json()["agents"] if agent["id"] == "codex")
        assert {run["id"] for run in codex["active_runs"]} == {"previous", "current"}
        assert codex["planning"] == 1 and codex["execution"] == 0 and codex["unknown"] == 1
        assert "quota" in codex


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
        if argv[0] != "codex.exe":
            return spawn(argv, **options)
        assert argv[1:] == ["app-server", "--listen", "stdio://"]
        return spawn([sys._base_executable, str(script)], **options)

    monkeypatch.setattr(agent_usage.subprocess, "Popen", fake_app_server)
    response = agent_usage.codex_limits("codex.exe", tmp_path)
    assert agent_usage.codex_buckets(response)[0]["remaining"] == 88


def test_agent_stats_keeps_read_only_quota_and_preserves_counts(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(
        json.dumps({
            "agent_cli": {
                "agents": [
                    {"id": "codex", "name": "Codex", "executable": "codex", "active": True},
                    {"id": "antigravity", "name": "Antigravity", "executable": "agy", "active": False},
                    {"id": "claude", "name": "Claude Code", "executable": "claude", "active": True},
                ]
            }
        }),
        encoding="utf-8",
    )
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    add_run(store, "r1", "codex", "execution", "/proj", ["T01"])

    probe_calls = []
    quota_calls = []

    def fake_probe(agent, cwd, timeout=3):
        probe_calls.append(agent.id)
        return {"id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
                "model": True, "efforts": [], "state": "available", "reason": "ok"}

    monkeypatch.setattr(agent_cli, "probe", fake_probe)
    monkeypatch.setattr(agent_usage, "resolve", lambda agent: "codex.exe" if agent.id in {"codex", "antigravity"} else None)
    monkeypatch.setattr(agent_usage, "codex_limits", lambda *args: quota_calls.append("codex") or {
        "rateLimitsByLimitId": {"codex": {
            "secondary": {"usedPercent": 43, "windowDurationMins": 10080},
            "primary": {"usedPercent": 19, "windowDurationMins": 300},
        }}
    })
    monkeypatch.setattr(agent_usage, "antigravity_buckets", lambda *args: quota_calls.append("antigravity") or [
        {"label": "5h", "remaining": 77, "reset_time": None}
    ])

    with TestClient(create_app(home=home)) as client:
        deadline = monotonic() + 3
        while monotonic() < deadline:
            startup = client.get("/api/agent-stats").json()["agents"]
            if next(row for row in startup if row["id"] == "codex")["quota"]["status"] == "ready":
                break
            sleep(0.01)
        codex = next(row for row in startup if row["id"] == "codex")
        assert codex["quota"]["status"] == "ready"
        assert codex["visible"] is True and codex["enabled"] is False
        assert quota_calls == ["codex"]
        assert not probe_calls
        # Enable codex (active+green) and antigravity (inactive+green); leave claude (active+gray) off.
        assert client.post("/api/settings/agent-cli/codex/enable").json()["agent"]["state"] == "available"
        assert client.post("/api/settings/agent-cli/antigravity/enable").json()["agent"]["state"] == "available"

        refreshed = client.post("/api/agent-stats/refresh-quota").json()
        assert quota_calls == ["codex", "codex"]
        by_id = {row["id"]: row for row in refreshed["agents"]}
        assert by_id["codex"]["eligible"] is True
        assert [w["window_minutes"] for w in by_id["codex"]["quota"]["windows"]] == [300, 10080]
        assert by_id["antigravity"]["eligible"] is False and by_id["antigravity"]["quota"]["windows"] == []
        assert by_id["claude"]["eligible"] is False and by_id["claude"]["enabled"] is False

        # Disabling dispatch preserves read-only quota and existing run counts.
        assert client.post("/api/settings/agent-cli/codex/disable").json()["agent"]["enabled"] is False
        after = {row["id"]: row for row in client.get("/api/agent-stats").json()["agents"]}
        assert after["codex"]["eligible"] is False
        assert after["codex"]["quota"]["status"] == "ready"
        assert after["codex"]["unknown"] == 1


def test_antigravity_help_cache_and_real_json_structure(tmp_path, monkeypatch):
    agent_usage._HELP_CACHE.clear()
    exe = tmp_path / "agy.exe"
    exe.write_bytes(b"v1")
    calls = []
    real_payload = {
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "remaining_fraction": 0.94, "reset_time": "2026-12-27T08:34:03Z"},
                            {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "remaining_fraction": 0.78, "reset_time": "2026-12-21T06:18:25Z"},
                        ],
                    },
                    {
                        "name": "Claude and GPT models",
                        "buckets": [
                            {"id": "claude-5h", "name": "Five Hour Limit Remaining", "remaining_fraction": 0, "reset_time": "2026-12-21T06:17:31Z"},
                        ],
                    },
                ]
            },
        },
    }

    def fake_read(argv, cwd, timeout):
        calls.append((argv[1:], timeout))
        if argv[1:] == ["usage", "--help"]:
            return (0, "--json", "")
        return (0, json.dumps(real_payload), "")

    monkeypatch.setattr(agent_usage, "read_command", fake_read)
    rows1 = agent_usage.antigravity_buckets(str(exe), tmp_path)
    rows2 = agent_usage.antigravity_buckets(str(exe), tmp_path)
    assert [r["id"] if "id" in r else r["label"] for r in rows1] == ["gemini-weekly", "gemini-5h", "claude-5h"]
    assert rows1[2]["remaining"] == 0.0
    assert rows1 == rows2
    # --help was cached on second call; --json used 25s timeout
    assert calls == [(["usage", "--help"], 5), (["usage", "--json"], 25), (["usage", "--json"], 25)]


def test_parallel_refresh_isolates_slow_or_timeout_agent(tmp_path, monkeypatch):
    import subprocess
    import time

    codex = agent_cli.Agent(id="codex", name="Codex")
    agy = agent_cli.Agent(id="antigravity", name="Antigravity")
    monkeypatch.setattr(agent_usage, "resolve", lambda agent: sys._base_executable)

    def slow_codex(executable, cwd):
        time.sleep(0.25)
        return {"rateLimitsByLimitId": {"codex": {"primary": {"usedPercent": 20, "windowDurationMins": 300}}}}

    def timeout_agy(executable, cwd):
        time.sleep(0.25)
        raise subprocess.TimeoutExpired([executable, "usage", "--json"], 18)

    monkeypatch.setattr(agent_usage, "codex_limits", slow_codex)
    monkeypatch.setattr(agent_usage, "antigravity_buckets", timeout_agy)

    cache = agent_usage.QuotaCache()
    t0 = time.monotonic()
    cache.refresh([codex, agy], tmp_path)
    elapsed = time.monotonic() - t0
    assert elapsed < 0.45
    assert cache.view(codex, tmp_path)["status"] == "ready"
    assert cache.view(agy, tmp_path)["status"] == "failed"
    assert "超时" in cache.view(agy, tmp_path)["reason"]


def test_refresh_locks_are_per_agent_and_allow_parallel_queries(tmp_path, monkeypatch):
    codex = agent_cli.Agent(id="codex", name="Codex")
    agy = agent_cli.Agent(id="antigravity", name="Antigravity")
    monkeypatch.setattr(agent_usage, "resolve", lambda agent: sys._base_executable)
    entered, release = Event(), Event()

    def slow_codex(executable, cwd):
        entered.set()
        assert release.wait(5)
        return {"rateLimitsByLimitId": {"codex": {"primary": {"usedPercent": 20, "windowDurationMins": 300}}}}

    def fast_agy(executable, cwd):
        return [{"label": "5h", "remaining": 77, "unit": "%", "window_minutes": 300, "reset": None}]

    monkeypatch.setattr(agent_usage, "codex_limits", slow_codex)
    monkeypatch.setattr(agent_usage, "antigravity_buckets", fast_agy)
    cache = agent_usage.QuotaCache()
    worker = Thread(target=cache.refresh, args=([codex], tmp_path), daemon=True)
    worker.start()
    try:
        assert entered.wait(3)
        # The same agent cannot be refreshed twice at once.
        with pytest.raises(agent_usage.UsageUnavailable) as busy:
            cache.refresh([codex], tmp_path)
        assert busy.value.status == "busy"
        # A different agent refreshes independently while codex is still querying.
        started = monotonic()
        cache.refresh([agy], tmp_path)
        assert monotonic() - started < 1.0
        assert cache.view(agy, tmp_path)["status"] == "ready"
        assert cache.view(codex, tmp_path)["status"] == "loading"
    finally:
        release.set()
        worker.join(timeout=3)
    assert cache.view(codex, tmp_path)["status"] == "ready"


def test_startup_quota_is_nonblocking_and_shares_lock_with_manual_retry(tmp_path, monkeypatch):
    entered, release = Event(), Event()
    calls = []

    def read_quota(agent, cwd, *, refresh=False):
        if not refresh:
            return {"status": "pending", "reason": "", "windows": []}
        if agent.id == "codex":
            calls.append(agent.id)
            if len(calls) == 1:
                entered.set()
                assert release.wait(5)
        return {"status": "failed", "reason": "额度查询超时", "source": None,
                "updated": None, "windows": []}

    def codex(client):
        return next(row for row in client.get("/api/agent-stats").json()["agents"] if row["id"] == "codex")

    monkeypatch.setattr(agent_usage, "quota_status", read_quota)
    monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=3:
                        {"id": agent.id, "state": "timeout", "reason": "连接超时"})
    with TestClient(create_app(home=tmp_path)) as client:
        try:
            assert entered.wait(3)
            assert codex(client)["quota"]["status"] == "loading"
            assert client.post("/api/agent-stats/refresh-quota?agent_id=codex").status_code == 409
        finally:
            release.set()
        deadline = monotonic() + 3
        while monotonic() < deadline and codex(client)["quota"]["status"] != "failed":
            sleep(0.01)
        assert codex(client)["quota"]["reason"] == "额度查询超时"
        assert codex(client)["retry"] == "quota"
        assert calls == ["codex"]
        assert client.post("/api/agent-stats/refresh-quota?agent_id=codex").status_code == 200
        assert calls == ["codex", "codex"]
        client.post("/api/settings/agent-cli/codex/enable")
        assert codex(client)["quota"]["reason"] == "连接超时"
        assert codex(client)["retry"] == "connection"


def test_quota_cache_view_ttl_none_keeps_snapshot_until_reset(tmp_path, monkeypatch):
    codex = agent_cli.Agent(id="codex", name="Codex")
    future_reset = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    monkeypatch.setattr(agent_usage, "resolve", lambda agent: sys._base_executable)
    monkeypatch.setattr(agent_usage, "codex_limits", lambda *args: {
        "rateLimitsByLimitId": {"codex": {
            "primary": {"usedPercent": 20, "windowDurationMins": 300, "resetsAt": future_reset},
        }}
    })
    cache = agent_usage.QuotaCache()
    cache.refresh([codex], tmp_path)
    later = datetime.now(timezone.utc) + timedelta(minutes=30)
    assert cache.view(codex, tmp_path, now=later)["status"] == "expired"
    assert cache.view(codex, tmp_path, now=later, ttl=None)["status"] == "ready"
    past_reset = datetime.now(timezone.utc) + timedelta(hours=3)
    assert cache.view(codex, tmp_path, now=past_reset, ttl=None)["status"] == "expired"


def test_manual_mode_skips_startup_and_enable_auto_refresh(tmp_path, monkeypatch):
    (tmp_path / "config.json").write_text(
        json.dumps({"agent_cli": {"quota_refresh_mode": "manual", "quota_refresh_interval_minutes": 10}}),
        encoding="utf-8",
    )
    calls = []

    def read_quota(agent, cwd, *, refresh=False):
        if refresh:
            calls.append(agent.id)
            return {
                "status": "ready", "reason": "", "source": "Codex App Server",
                "updated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "windows": [{"label": "5h", "remaining": 80.0, "unit": "%", "window_minutes": 300, "reset": None}],
            }
        return {"status": "pending", "reason": "尚未查询额度", "source": "Codex App Server",
                "updated": None, "windows": []}

    monkeypatch.setattr(agent_usage, "quota_status", read_quota)
    monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=3: {
        "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
        "model": True, "efforts": [], "state": "available", "reason": "ok",
    })
    with TestClient(create_app(home=tmp_path)) as client:
        sleep(0.05)
        assert calls == []
        stats = client.get("/api/agent-stats").json()
        assert stats["quota_refresh_mode"] == "manual"
        assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
        sleep(0.05)
        assert calls == []
        assert client.post("/api/agent-stats/refresh-quota?agent_id=codex").status_code == 200
        assert calls == ["codex"]


def test_run_store_on_finish_triggers_async_callback(tmp_path):
    done = Event()
    seen = []

    class FakeAdapter:
        agent = agent_cli.Agent(id="codex", name="Codex")
        stage = "planning"

        def event(self, value):
            return "sess-1", value.get("type") == "turn.completed"

        def transient_launch_failure(self, value):
            return False

    class FakeProcess:
        def __init__(self):
            import io
            self.stdin = io.BytesIO()
            self.stdout = io.BytesIO(b'{"type":"turn.completed","thread_id":"sess-1"}\n')

        def wait(self):
            return 0

    store = agent_dispatch.RunStore(
        tmp_path / "runs.sqlite3",
        on_finish=lambda agent_id, stage, result: (seen.append((agent_id, stage, result)), done.set()),
    )
    add_run(store, "r1", "codex", "planning", str(tmp_path), ["T01"])
    process = FakeProcess()
    (store.log_dir / "r1.raw").write_bytes(process.stdout.getvalue())
    process.poll = lambda: 0
    store.watch("r1", FakeAdapter(), process, None, lambda: None, Event(), lambda: None)
    assert done.wait(3)
    assert seen == [("codex", "planning", "completed")]


def test_interval_mode_stats_uses_configured_ttl(tmp_path, monkeypatch):
    (tmp_path / "config.json").write_text(
        json.dumps({"agent_cli": {"quota_refresh_mode": "interval", "quota_refresh_interval_minutes": 2}}),
        encoding="utf-8",
    )
    stale_updated = (datetime.now(timezone.utc) - timedelta(minutes=3)).isoformat(timespec="seconds")

    def read_quota(agent, cwd, *, refresh=False):
        if refresh and agent.id == "codex":
            return {
                "status": "ready", "reason": "", "source": "Codex App Server",
                "updated": stale_updated,
                "windows": [{"label": "5h", "remaining": 90.0, "unit": "%", "window_minutes": 300, "reset": None}],
            }
        return {"status": "pending", "reason": "尚未查询额度", "source": None, "updated": None, "windows": []}

    monkeypatch.setattr(agent_usage, "quota_status", read_quota)
    with TestClient(create_app(home=tmp_path)) as client:
        deadline = monotonic() + 3
        while monotonic() < deadline:
            stats = client.get("/api/agent-stats").json()
            codex = next(row for row in stats["agents"] if row["id"] == "codex")
            if codex["quota"]["status"] == "expired":
                break
            sleep(0.01)
        assert codex["quota"]["status"] == "expired"
        assert client.put(
            "/api/settings/agent-cli",
            json={"quota_refresh_mode": "after_run", "quota_refresh_interval_minutes": 2},
        ).status_code == 200
        stats_after = client.get("/api/agent-stats").json()
        codex_after = next(row for row in stats_after["agents"] if row["id"] == "codex")
        assert codex_after["quota"]["status"] == "ready"

def test_cancel_quota_api_pauses_and_releases_busy(tmp_path, monkeypatch):
    entered, release = Event(), Event()
    def read_quota(agent, cwd, *, refresh=False):
        if refresh and agent.id == "codex":
            entered.set()
            release.wait(5)
        return {"status": "pending", "reason": "", "windows": []}
    monkeypatch.setattr(agent_usage, "quota_status", read_quota)
    with TestClient(create_app(home=tmp_path)) as client:
        try:
            assert entered.wait(3)
            response = client.post("/api/agent-stats/cancel-quota?agent_id=codex")
            assert response.status_code == 200
            row = next(row for row in response.json()["agents"] if row["id"] == "codex")
            assert row["quota"]["paused"] is True
            assert row["quota"]["status"] != "loading"
            assert client.post("/api/agent-stats/refresh-quota?agent_id=codex&automatic=true").status_code == 200
        finally:
            release.set()

def test_quota_history_refresh_and_restart(tmp_path, monkeypatch):
    from workbench.usage_history import QuotaHistory
    history = QuotaHistory(tmp_path / "history.sqlite3")
    cache = agent_usage.QuotaCache(history)
    agent = agent_cli.Agent(id="codex", name="Codex")
    monkeypatch.setattr(agent_usage, "resolve", lambda agent: sys._base_executable)
    monkeypatch.setattr(agent_usage, "codex_limits", lambda *args: {"rateLimits": {
        "primary": {"usedPercent": 21, "windowDurationMins": 300},
        "secondary": {"usedPercent": 40, "windowDurationMins": 10080}}})
    cache.refresh([agent], tmp_path)
    cache.view(agent, tmp_path)
    now = datetime.now(timezone.utc)
    start, end = (now - timedelta(days=1)).isoformat(), (now + timedelta(days=1)).isoformat()
    rows = QuotaHistory(history.path).query(start, end, "codex")["samples"]
    assert len(rows) == 1
    assert [w["remaining"] for w in rows[0]["windows"]] == [79, 60]
    assert history.query(start, end, "antigravity")["samples"] == []
    with pytest.raises(ValueError):
        history.query(end, start)
