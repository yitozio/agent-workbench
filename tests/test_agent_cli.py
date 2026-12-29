import json
import shutil
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient

from web.app import create_app
from workbench import agent_cli


def test_probe_status_and_timeout(tmp_path, monkeypatch):
    folder = tmp_path / "CLI with spaces"
    folder.mkdir()
    executable = folder / ("agent.exe" if sys.platform == "win32" else "agent")
    # Keep a real executable at the configured path; use a script to control its responses.
    shutil.copy2(sys.executable, executable)
    agent = agent_cli.Agent(id="claude", name="Claude Code", executable=str(executable))
    mode = folder / "mode"
    script = folder / "fake.py"
    script.write_text(
        "import json, pathlib, sys, time\n"
        "mode = pathlib.Path(__file__).with_name('mode').read_text()\n"
        "if mode == 'timeout': time.sleep(30)\n"
        "if '--help' in sys.argv:\n"
        "    print('--print --model --effort')\n"
        "elif mode == 'unknown':\n"
        "    print('secret-output')\n"
        "else:\n"
        "    print(json.dumps(dict(loggedIn=mode == 'in', token='secret-output')))\n"
        "    sys.exit(0 if mode == 'in' else 1)\n",
        encoding="utf-8",
    )
    run = agent_cli.read_command

    def fake(argv, cwd, timeout):
        assert argv[0] == str(executable)
        return run([sys.executable, str(script), *argv[1:]], cwd, timeout)

    monkeypatch.setattr(agent_cli, "read_command", fake)
    for value, state in [("in", "available"), ("out", "signed_out"), ("unknown", "unknown"),
                         ("timeout", "timeout"), ("in", "available")]:
        mode.write_text(value, encoding="utf-8")
        result = agent_cli.probe(agent, folder, timeout=0.8)
        assert result["state"] == state
        assert "secret-output" not in json.dumps(result)
        assert result["noninteractive"] == (state != "timeout")
    executable.unlink()
    assert agent_cli.probe(agent, folder)["state"] == "missing"


def test_probe_timeout_reaps_process(tmp_path):
    script = "import os, pathlib, time; pathlib.Path('pid').write_text(str(os.getpid())); time.sleep(30)"
    with pytest.raises(subprocess.TimeoutExpired):
        agent_cli.read_command([sys._base_executable, "-c", script], tmp_path, timeout=1)
    pid = (tmp_path / "pid").read_text()
    if sys.platform == "win32":
        import ctypes

        kernel = ctypes.windll.kernel32
        handle = kernel.OpenProcess(0x100000, False, int(pid))
        if handle:
            try:
                assert kernel.WaitForSingleObject(handle, 0) == 0
            finally:
                kernel.CloseHandle(handle)
    else:
        import os

        with pytest.raises(ProcessLookupError):
            os.kill(int(pid), 0)


def test_settings_persist_and_reject_invalid_input(tmp_path):
    endpoint = "/api/settings/agent-cli"
    home = tmp_path
    (home / "config.json").write_text('{"unrelated_token": "sensitive-value"}', encoding="utf-8")
    payload = {
        "agents": [{"id": "custom-test", "name": "My CLI", "executable": "not-installed"}],
        "planning": {"agent": "claude", "model": "sonnet", "effort": "low"},
        "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
    }
    payload["planning_alternatives"] = [
        {"agent": "codex", "model": "gpt-5.4", "effort": "medium"},
        {"agent": "antigravity", "model": "gemini", "effort": "low"},
    ]
    payload["execution_alternatives"] = [
        {"agent": "claude", "model": "haiku", "effort": "high"},
    ]
    with TestClient(create_app(home=home)) as client:
        assert client.put(endpoint, json=payload).status_code == 200
        for invalid in (
            {**payload, "token": "sensitive-value"},
            {**payload, "execution": {"agent": "custom-test", "effort": "high"}},
            {**payload, "agents": [{"id": "custom-bad", "name": "Bad", "executable": "codex --help"}]},
        ):
            response = client.put(endpoint, json=invalid)
            assert response.status_code == 422
            assert "sensitive-value" not in response.text
    with TestClient(create_app(home=home)) as client:
        response = client.get(endpoint)
        assert "sensitive-value" not in response.text
        saved = response.json()
        assert saved["planning"] == {**payload["planning"], "permission": "turbo"}
        assert saved["execution"] == {**payload["execution"], "permission": "turbo"}
        assert saved["planning_alternatives"] == [{**item, "permission": "turbo"} for item in payload["planning_alternatives"]]
        assert saved["execution_alternatives"] == [{**item, "permission": "turbo"} for item in payload["execution_alternatives"]]
        assert "custom-test" in saved["missing"]
        assert {item["id"] for item in saved["agents"]} == {*agent_cli.BUILTINS, "custom-test"}
        assert all(item["enabled"] is False and item["probe"]["state"] == "off" for item in saved["agents"])
    assert json.loads((home / "config.json").read_text(encoding="utf-8"))["unrelated_token"] == "sensitive-value"


def test_manual_switch_lifecycle_concurrency_and_gates(tmp_path, monkeypatch):
    import threading

    home = tmp_path / "home"
    home.mkdir()
    project_dir = tmp_path / "projects" / "demo"
    project_dir.mkdir(parents=True)
    (home / "config.json").write_text(
        json.dumps({
            "project_sources": [{"path": str(project_dir.parent), "label": "demo"}],
            "agent_cli": {
                "agents": [
                    {"id": "codex", "name": "Codex", "executable": "codex"},
                    {"id": "claude", "name": "Claude Code", "executable": "claude"},
                ],
                "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
                "execution": {"agent": "claude", "model": "sonnet", "effort": "low"},
            },
        }),
        encoding="utf-8",
    )

    calls = []
    probe_gate = threading.Event()
    probe_entered = threading.Event()
    fail_codex = {"value": False}

    def fake_probe(agent, cwd, timeout=3):
        calls.append(("probe", agent.id))
        if agent.id == "claude":
            probe_entered.set()
            probe_gate.wait(timeout=2)
        if agent.id == "codex" and fail_codex["value"]:
            return {"id": agent.id, "found": False, "authentication": "unknown", "noninteractive": False,
                    "model": False, "efforts": [], "state": "missing", "reason": "找不到 CLI"}
        return {"id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
                "model": True, "efforts": list(agent_cli.EFFORTS.get(agent.id, ())),
                "state": "available", "reason": "已登录，支持非交互入口"}

    monkeypatch.setattr(agent_cli, "probe", fake_probe)
    monkeypatch.setattr("workbench.agent_usage.codex_limits", lambda *args: calls.append(("quota", "codex")) or {
        "rateLimitsByLimitId": {"codex": {"primary": {"usedPercent": 10, "windowDurationMins": 300}}}
    })
    monkeypatch.setattr("workbench.agent_usage.resolve", lambda agent: "codex.exe" if agent.id == "codex" else None)

    with TestClient(create_app(home=home)) as client:
        # 1. Initial load: all dispatch switches off, paths and stages preserved.
        initial = client.get("/api/settings/agent-cli").json()
        assert all(item["enabled"] is False and item["probe"]["state"] == "off" for item in initial["agents"])
        assert initial["planning"]["agent"] == "codex"
        assert not any(kind == "probe" for kind, _ in calls)

        # 2. Batch probe & quota refresh & dispatch while off: no dispatch probes, dispatch rejected, card untouched.
        batch = client.post("/api/settings/agent-cli/probe").json()
        assert all(item["state"] == "off" for item in batch["agents"])
        client.post("/api/agent-stats/refresh-quota")
        assert not any(kind == "probe" for kind, _ in calls)

        project = client.get("/api/projects").json()["projects"][0]
        task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "门禁测试", "status": "todo"}).json()
        card_before = (project_dir / ".workbench" / "tasks" / f"{task['id']}.md").read_bytes()
        assert client.post("/api/agent-dispatch/preview", json={
            "project_id": project["id"], "stage": "planning", "tasks": [task["id"]], "agent": "codex",
        }).status_code == 400
        assert client.post("/api/agent-dispatch", json={
            "project_id": project["id"], "stage": "planning", "tasks": [task["id"]], "agent": "codex", "accept_directory": True,
        }).status_code == 400
        assert (project_dir / ".workbench" / "tasks" / f"{task['id']}.md").read_bytes() == card_before
        assert not any(kind == "probe" for kind, _ in calls)

        # 3. Failure -> recovery on codex.
        fail_codex["value"] = True
        r_fail = client.post("/api/settings/agent-cli/codex/enable").json()["agent"]
        assert r_fail["enabled"] is True and r_fail["state"] == "missing"
        fail_codex["value"] = False
        r_ok = client.post("/api/settings/agent-cli/codex/enable").json()["agent"]
        assert r_ok["enabled"] is True and r_ok["state"] == "available"

        # 4. Refresh (GET) preserves codex enabled; saving settings does not toggle switches.
        refreshed = client.get("/api/settings/agent-cli").json()
        codex_item = next(a for a in refreshed["agents"] if a["id"] == "codex")
        assert codex_item["enabled"] is True and codex_item["probe"]["state"] == "available"
        saved = client.put("/api/settings/agent-cli", json={
            "agents": [{"id": a["id"], "name": a["name"], "executable": a["executable"]} for a in refreshed["agents"]],
            "planning": refreshed["planning"],
            "execution": refreshed["execution"],
        }).json()
        assert next(a for a in saved["agents"] if a["id"] == "codex")["enabled"] is True
        assert next(a for a in saved["agents"] if a["id"] == "claude")["enabled"] is False

        # 5. Late probe response after manual disable must NOT re-enable claude.
        result_holder = {}
        t = threading.Thread(target=lambda: result_holder.update(
            client.post("/api/settings/agent-cli/claude/enable").json()
        ))
        t.start()
        assert probe_entered.wait(timeout=2)
        dis = client.post("/api/settings/agent-cli/claude/disable").json()["agent"]
        assert dis["enabled"] is False and dis["state"] == "off"
        probe_gate.set()
        t.join(timeout=2)
        assert result_holder["agent"]["enabled"] is False and result_holder["agent"]["state"] == "off"
        after = client.get("/api/settings/agent-cli").json()
        assert next(a for a in after["agents"] if a["id"] == "claude")["enabled"] is False
        # Disabling claude did not affect codex.
        assert next(a for a in after["agents"] if a["id"] == "codex")["enabled"] is True

    # 6. Server restart resets dispatch switches without a probe.
    probes_before_restart = [item for item in calls if item[0] == "probe"]
    with TestClient(create_app(home=home)) as restarted_client:
        restarted = restarted_client.get("/api/settings/agent-cli").json()
        assert all(item["enabled"] is False and item["probe"]["state"] == "off" for item in restarted["agents"])
        assert [item for item in calls if item[0] == "probe"] == probes_before_restart


def test_active_status_roundtrip_and_independence(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(
        json.dumps({
            "agent_cli": {
                "agents": [
                    {"id": "codex", "name": "Codex", "executable": "C:\\bin\\codex.exe"},
                    {"id": "custom-one", "name": "Custom One", "executable": "my-cli"},
                ],
                "planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
                "execution": {"agent": "custom-one", "model": "", "effort": ""},
            }
        }),
        encoding="utf-8",
    )
    calls = []
    monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=3: calls.append(agent.id) or {
        "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
        "model": True, "efforts": [], "state": "available", "reason": "ok",
    })

    with TestClient(create_app(home=home)) as client:
        # Legacy config without active defaults to True and preserves paths/stages.
        initial = client.get("/api/settings/agent-cli").json()
        assert all(item["active"] is True for item in initial["agents"])
        assert next(a for a in initial["agents"] if a["id"] == "codex")["executable"] == "C:\\bin\\codex.exe"
        assert initial["planning"]["model"] == "gpt-5.4"

        # Enable codex, then mark codex and custom-one inactive without affecting enabled switch.
        assert client.post("/api/settings/agent-cli/codex/enable").json()["agent"]["enabled"] is True
        updated_agents = [
            {"id": a["id"], "name": a["name"], "executable": a["executable"],
             "active": False if a["id"] in {"codex", "custom-one"} else True}
            for a in initial["agents"]
        ]
        saved = client.put("/api/settings/agent-cli", json={
            "agents": updated_agents, "planning": initial["planning"], "execution": initial["execution"],
        }).json()
        assert next(a for a in saved["agents"] if a["id"] == "codex")["enabled"] is True
        assert next(a for a in saved["agents"] if a["id"] == "codex")["active"] is False
        assert next(a for a in saved["agents"] if a["id"] == "custom-one")["active"] is False

        # Stats endpoint exposes stable agent ID + active status for quota filtering.
        stats = {row["id"]: row for row in client.get("/api/agent-stats").json()["agents"]}
        assert stats["codex"]["active"] is False
        assert stats["antigravity"]["active"] is True
        assert stats["custom-one"]["active"] is False

        # Restoring claude/custom-one to active does not enable CLI or launch probe.
        calls_before = len(calls)
        restored = client.put("/api/settings/agent-cli", json={
            "agents": [{**a, "active": True} for a in updated_agents],
            "planning": initial["planning"], "execution": initial["execution"],
        }).json()
        assert next(a for a in restored["agents"] if a["id"] == "custom-one")["enabled"] is False
        assert len(calls) == calls_before

        # Persist inactive state across reload/restart.
        assert client.put("/api/settings/agent-cli", json={
            "agents": updated_agents, "planning": initial["planning"], "execution": initial["execution"],
        }).status_code == 200

    with TestClient(create_app(home=home)) as client2:
        reloaded = client2.get("/api/settings/agent-cli").json()
        by_id = {a["id"]: a for a in reloaded["agents"]}
        assert by_id["codex"]["active"] is False and by_id["codex"]["enabled"] is False
        assert by_id["custom-one"]["active"] is False
        assert by_id["antigravity"]["active"] is True


def test_list_models_adapters_gates_and_late_cancellation(tmp_path, monkeypatch):
    import threading
    from workbench import agent_dispatch

    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(agent_cli, "resolve", lambda agent: "cli.exe" if agent.id in {"codex", "antigravity"} else None)
    monkeypatch.setattr(agent_cli, "probe", lambda agent, cwd, timeout=3: {
        "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
        "model": True, "efforts": list(agent_cli.EFFORTS.get(agent.id, ())), "state": "available", "reason": "ok",
    })

    # 1. Antigravity model parsing
    monkeypatch.setattr(agent_cli, "read_command", lambda argv, cwd, timeout: (
        0, "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n", ""
    ))
    agy_res = agent_cli.list_models(agent_cli.Agent(id="antigravity", name="Antigravity"), home)
    assert agy_res["status"] == "ok" and agy_res["source"] == "Antigravity CLI (agy models)"
    assert [m["id"] for m in agy_res["models"]] == ["gemini-4-neon-high", "claude-sonnet-5-5-medium"]

    # 2. Claude uses configuration and aliases, custom remains unsupported
    monkeypatch.setattr(agent_cli.Path, "home", lambda: home)
    for key in list(agent_cli.os.environ):
        if key.startswith("ANTHROPIC_") or key == "CLAUDE_CODE_SUBAGENT_MODEL":
            monkeypatch.delenv(key)
    (home / ".claude").mkdir()
    (home / ".claude/settings.json").write_text(json.dumps({"model": "test-model"}))
    assert agent_cli.list_models(agent_cli.Agent(id="claude", name="Claude Code"), home)["status"] == "ok"
    assert agent_cli.list_models(agent_cli.Agent(id="custom-x", name="Custom"), home)["status"] == "unsupported"

    # 3. Codex app-server mocked + timeout + signed_out + gate + late disable
    gate = threading.Event()
    entered = threading.Event()
    mode = {"value": "ok"}

    def fake_codex_models(executable, cwd, timeout):
        if mode["value"] == "slow":
            entered.set()
            gate.wait(timeout=2)
        if mode["value"] == "timeout":
            raise subprocess.TimeoutExpired([executable], timeout)
        if mode["value"] == "signed_out":
            return {"status": "signed_out", "models": [], "source": "Codex App Server (model/list)", "reason": "需要先在 CLI 登录"}
        return {
            "status": "ok",
            "models": [{"id": "gpt-6.3-astra", "label": "GPT-6.3-Astra", "default": True}],
            "source": "Codex App Server (model/list)",
            "reason": "",
        }

    monkeypatch.setattr(agent_cli, "_codex_models", fake_codex_models)

    with TestClient(create_app(home=home)) as client:
        # Closed CLI rejects /models
        assert client.post("/api/settings/agent-cli/codex/models").status_code == 400

        assert client.post("/api/settings/agent-cli/claude/enable").status_code == 200
        claude = client.post("/api/settings/agent-cli/claude/models").json()
        assert claude["status"] == "ok"
        assert [m["id"] for m in claude["models"]] == ["test-model", "sonnet", "opus", "haiku"]

        # Enable codex and query models
        assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
        ok = client.post("/api/settings/agent-cli/codex/models").json()
        assert ok["status"] == "ok" and ok["models"][0]["id"] == "gpt-6.3-astra" and ok["models"][0]["default"] is True

        mode["value"] = "timeout"
        assert client.post("/api/settings/agent-cli/codex/models").json()["status"] == "timeout"

        mode["value"] = "signed_out"
        assert client.post("/api/settings/agent-cli/codex/models").json()["status"] == "signed_out"

        # Late response after disable is cancelled
        mode["value"] = "slow"
        holder = {}
        t = threading.Thread(target=lambda: holder.update(client.post("/api/settings/agent-cli/codex/models").json()))
        t.start()
        assert entered.wait(timeout=2)
        assert client.post("/api/settings/agent-cli/codex/disable").status_code == 200
        gate.set()
        t.join(timeout=2)
        assert holder["status"] == "cancelled"

    # 4. CLIAdapter passes --model when set and omits when empty
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: "codex.exe")
    argv_empty, _ = agent_dispatch.CLIAdapter(
        agent_cli.Agent(id="codex", name="Codex"), agent_cli.Stage(agent="codex", model="", effort=""), "planning"
    ).command("hi")
    assert "--model" not in argv_empty
    argv_set, _ = agent_dispatch.CLIAdapter(
        agent_cli.Agent(id="codex", name="Codex"), agent_cli.Stage(agent="codex", model="gpt-6.3-astra", effort=""), "planning"
    ).command("hi")
    assert "--model" in argv_set and "gpt-6.3-astra" in argv_set

def test_explicit_probe_uses_longer_timeout_for_antigravity(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_cli, "resolve", lambda agent: "fixture.exe")
    calls = []

    def read_command(argv, cwd, timeout):
        calls.append((argv[1:], timeout))
        return 0, "Usage: --print --model --effort --status logged in", ""

    monkeypatch.setattr(agent_cli, "read_command", read_command)
    agents = {agent.id: agent for agent in agent_cli.Settings().catalog()}
    runtime = agent_cli.CLIRuntimeState()
    assert runtime.enable(agents["antigravity"], tmp_path)["state"] == "available"
    assert calls == [(["--help"], 9), (["login", "--help"], 9), (["login", "--status"], 25)]
    calls.clear()
    assert runtime.enable(agents["codex"], tmp_path)["state"] == "available"
    assert calls == [(["exec", "--help"], 3), (["login", "status"], 3)]

def test_antigravity_retries_transient_login_failure(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_cli, "resolve", lambda agent: "agy.exe")
    statuses = iter([(1, "", "Eligibility check failed: EOF"), (0, "Signed in", "")])
    checks = []

    def read_command(argv, cwd, timeout):
        if argv[-1] == "--help":
            return 0, "--print --status", ""
        checks.append(timeout)
        return next(statuses)

    monkeypatch.setattr(agent_cli, "read_command", read_command)
    agent = agent_cli.Agent(id="antigravity", name="Antigravity")
    result = agent_cli.probe(agent, tmp_path)
    assert result["state"] == "available"
    assert checks == [25, 25]


def test_stage_permission_validation_and_probe_detection(tmp_path, monkeypatch):
    # Legacy config without permission field defaults to "turbo"
    legacy = agent_cli.Settings.model_validate({
        "planning": {"agent": "codex", "model": "", "effort": "high"},
        "execution": {"agent": "antigravity"},
    })
    assert legacy.planning.permission == "turbo"
    assert legacy.execution.permission == "turbo"

    # Valid permission modes accepted for builtins
    valid = agent_cli.Settings.model_validate({
        "planning": {"agent": "antigravity", "permission": "request"},
        "execution": {"agent": "codex", "permission": "auto"},
    })
    assert valid.planning.permission == "request"
    assert valid.execution.permission == "auto"

    # Custom agent rejects permission mode
    with pytest.raises(ValueError, match="权限模式"):
        agent_cli.Settings.model_validate({
            "agents": [{"id": "custom-one", "name": "One"}],
            "planning": {"agent": "custom-one", "permission": "turbo"},
        })

    # probe() detects permission flags from --help output
    monkeypatch.setattr(agent_cli, "resolve", lambda agent: "agy.exe")
    monkeypatch.setattr(agent_cli, "read_command", lambda argv, cwd, timeout: (
        0, "--print --status --mode --dangerously-skip-permissions", ""
    ))
    res = agent_cli.probe(agent_cli.Agent(id="antigravity", name="Antigravity"), tmp_path)
    assert set(res["permissions"]) == {"request", "auto", "turbo"}


def test_quota_refresh_settings_defaults_validation_and_persistence(tmp_path):
    endpoint = "/api/settings/agent-cli"
    (tmp_path / "config.json").write_text(json.dumps({"agent_cli": {}}), encoding="utf-8")

    with TestClient(create_app(home=tmp_path)) as client:
        initial = client.get(endpoint).json()
        assert initial["quota_refresh_mode"] == "after_run"
        assert initial["quota_refresh_interval_minutes"] == 10

        for bad in (
            {"quota_refresh_mode": "hourly"},
            {"quota_refresh_mode": "interval", "quota_refresh_interval_minutes": 0},
            {"quota_refresh_mode": "interval", "quota_refresh_interval_minutes": 1441},
            {"quota_refresh_mode": "interval", "quota_refresh_interval_minutes": "abc"},
        ):
            assert client.put(endpoint, json=bad).status_code == 422

        saved = client.put(
            endpoint,
            json={"quota_refresh_mode": "interval", "quota_refresh_interval_minutes": 5},
        )
        assert saved.status_code == 200
        assert saved.json()["quota_refresh_mode"] == "interval"
        assert saved.json()["quota_refresh_interval_minutes"] == 5

    with TestClient(create_app(home=tmp_path)) as client:
        reloaded = client.get(endpoint).json()
        assert reloaded["quota_refresh_mode"] == "interval"
        assert reloaded["quota_refresh_interval_minutes"] == 5
        manual = client.put(
            endpoint,
            json={"quota_refresh_mode": "manual", "quota_refresh_interval_minutes": 1440},
        )
        assert manual.status_code == 200
        assert manual.json()["quota_refresh_mode"] == "manual"
        assert manual.json()["quota_refresh_interval_minutes"] == 1440


def test_safe_npm_shim(tmp_path):
    import os
    import pytest
    from workbench.agent_cli import command_prefix
    if os.name != "nt":
        pytest.skip("Windows npm shim")
    package = tmp_path / "node_modules" / "pkg"
    package.mkdir(parents=True)
    exe = package / "cli.exe"
    exe.touch()
    script = package / "cli.js"
    script.touch()
    node = tmp_path / "node.exe"
    node.touch()
    shim = tmp_path / "cli.cmd"
    shim.write_text(r'"%dp0%\node_modules\pkg\cli.exe" %*')
    assert command_prefix(str(shim)) == [str(exe)]
    shim.write_text(r'"%dp0%\node_modules\pkg\cli.js" %*')
    assert command_prefix(str(shim)) == [str(node), str(script)]
    shim.write_text('echo malicious\n' + r'"%dp0%\node_modules\pkg\cli.exe" %*')
    assert command_prefix(str(shim)) == []
    shim.write_text(r'"%dp0%\node_modules\pkg\missing.exe" %*')
    assert command_prefix(str(shim)) == []

@pytest.mark.parametrize("mode", ["api", "retry", "503", "timeout", "404", "401", "no-key", "official", "empty"])
def test_claude_models_layers(tmp_path, monkeypatch, mode):
    import io
    from pathlib import Path
    from urllib.error import HTTPError, URLError

    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    for key in list(agent_cli.os.environ):
        if key.startswith("ANTHROPIC_") or key == "CLAUDE_CODE_SUBAGENT_MODEL":
            monkeypatch.delenv(key)
    settings = tmp_path / ".claude"
    settings.mkdir()
    env = {"ANTHROPIC_BASE_URL": "https://example.invalid/anthropic",
           "ANTHROPIC_MODEL": "configured-env"}
    if mode not in ("no-key", "official", "empty"):
        env["ANTHROPIC_AUTH_TOKEN"] = "test-secret"
    if mode == "official":
        env["ANTHROPIC_BASE_URL"] = "https://API.ANTHROPIC.COM"
    (settings / "settings.json").write_text(json.dumps({"model": "configured", "env": env}))
    project = tmp_path / "project"
    (project / ".claude").mkdir(parents=True)
    (project / ".claude/settings.local.json").write_text(json.dumps({
        "model": "project-model", "env": {"ANTHROPIC_MODEL": "project-env"}
    }))
    monkeypatch.setenv("ANTHROPIC_MODEL", "process-env")
    if mode == "empty":
        (settings / "settings.json").write_text(json.dumps({"env": env | {"ANTHROPIC_MODEL": ""}}))
        (project / ".claude/settings.local.json").unlink()
        monkeypatch.delenv("ANTHROPIC_MODEL")
    requests = []

    class Opener:
        def open(self, request, timeout):
            requests.append(request)
            assert request.get_method() == "GET"
            assert request.get_header("Authorization") == "Bearer test-secret"
            assert request.get_header("X-api-key") == "test-secret"
            assert 0 < timeout <= 5
            assert request.get_header("Connection") == "close"
            assert request.get_header("Accept") == "application/json"
            if mode == "retry" and len(requests) == 1:
                raise URLError("test-secret")
            if mode == "503" and len(requests) == 1:
                raise HTTPError(request.full_url, 503, "test-secret", {}, None)
            if mode == "401":
                raise HTTPError(request.full_url, 401, "test-secret", {}, None)
            if mode == "timeout":
                raise TimeoutError("test-secret")
            if mode == "404" or (mode == "api" and request.full_url.endswith("/anthropic/v1/models")):
                raise HTTPError(request.full_url, 404, "test-secret", {}, None)
            return io.BytesIO(json.dumps({"models" if mode == "retry" else "data": [
                {"id": "deepseek-chat"}, {"id": "project-model"}, {"id": "test-secret"},
                {"id": "invalid model"}, {"id": []},
            ]}).encode())

    monkeypatch.setattr(agent_cli, "build_opener", lambda *args: Opener())
    result = agent_cli.list_models(agent_cli.Agent(id="claude", name="Claude Code"), project)
    ids = [model["id"] for model in result["models"]]
    assert "test-secret" not in json.dumps(result)
    if mode in ("api", "retry", "503"):
        assert result["status"] == "ok"
        assert ids == ["project-model", "deepseek-chat"]
        assert result["models"][0]["default"] is True
        assert result["source"] == "example.invalid"
        assert len(requests) == 2
        assert requests[0].full_url == "https://example.invalid/anthropic/v1/models"
        assert requests[1].full_url == (
            "https://example.invalid/v1/models" if mode == "api" else requests[0].full_url
        )
    elif mode == "empty":
        assert result["status"] == "empty" and not ids and not requests
    else:
        assert result["status"] == "ok"
        assert ids == ["project-model", "process-env"] + (
            ["sonnet", "opus", "haiku"] if mode == "official" else []
        )
        expected = {"timeout": "???????", "404": "HTTP 404", "401": "HTTP 401",
                    "no-key": "???", "official": "???"}
        assert expected[mode] in result["reason"]
        assert len(requests) == {"timeout": 6, "404": 2, "401": 1, "no-key": 0, "official": 0}[mode]


def test_agent_quota_auto_refresh_toggle_persists_and_defaults_on(tmp_path, monkeypatch):
    old_home = tmp_path / "legacy"
    old_home.mkdir()
    (old_home / "config.json").write_text(json.dumps({
        "agent_cli": {
            "agents": [{"id": "codex", "name": "Codex", "executable": "codex", "active": True}],
            "quota_refresh_mode": "manual",
        }
    }), encoding="utf-8")
    with TestClient(create_app(home=old_home)) as legacy:
        settings = legacy.get("/api/settings/agent-cli").json()
        codex = next(item for item in settings["agents"] if item["id"] == "codex")
        assert codex["quota_auto_refresh"] is True
        assert codex["supports_quota"] is True
        claude = next(item for item in settings["agents"] if item["id"] == "claude")
        assert claude["supports_quota"] is False

    with TestClient(create_app(home=tmp_path)) as client:
        settings = client.get("/api/settings/agent-cli").json()
        assert next(item for item in settings["agents"] if item["id"] == "codex")["quota_auto_refresh"] is True
        stats = {row["id"]: row for row in client.get("/api/agent-stats").json()["agents"]}
        assert stats["codex"]["quota_auto_refresh"] is True and stats["codex"]["supports_quota"] is True
        assert stats["claude"]["quota_auto_refresh"] is True and stats["claude"]["supports_quota"] is False

        endpoint = "/api/settings/agent-cli/codex/quota-auto-refresh"
        assert client.put("/api/settings/agent-cli/nope/quota-auto-refresh", json={"enabled": False}).status_code == 404
        assert client.put(endpoint, json={"enabled": "not-a-bool"}).status_code == 422
        response = client.put(endpoint, json={"enabled": False})
        assert response.status_code == 200
        body = response.json()
        assert body["enabled"] is False and body["quota_auto_refresh"] is False
        saved = json.loads((tmp_path / "config.json").read_text(encoding="utf-8"))
        entry = next(item for item in saved["agent_cli"]["agents"] if item["id"] == "codex")
        assert entry["quota_auto_refresh"] is False
        settings = client.get("/api/settings/agent-cli").json()
        assert next(item for item in settings["agents"] if item["id"] == "codex")["quota_auto_refresh"] is False
        assert next(item for item in settings["agents"] if item["id"] == "antigravity")["quota_auto_refresh"] is True
        stats = {row["id"]: row for row in client.get("/api/agent-stats").json()["agents"]}
        assert stats["codex"]["quota_auto_refresh"] is False

        assert client.put(endpoint, json={"enabled": True}).json()["quota_auto_refresh"] is True
        saved = json.loads((tmp_path / "config.json").read_text(encoding="utf-8"))
        assert next(item for item in saved["agent_cli"]["agents"] if item["id"] == "codex")["quota_auto_refresh"] is True
