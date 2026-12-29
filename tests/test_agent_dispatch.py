import json
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from web.app import create_app
from workbench import agent_dispatch


def wait_run(client, run_id, result):
    for _ in range(100):
        run = next(row for row in client.get("/api/agent-dispatch/runs").json()["runs"] if row["id"] == run_id)
        if run["result"] == result:
            return run
        if run["result"] != "running":
            pytest.fail(f"unexpected outcome: {run['result']}")
        time.sleep(0.04)
    pytest.fail("CLI did not exit")


@pytest.mark.parametrize(("git_project", "selected"), [
    (False, ""), (True, ""), (False, "claude"), (False, "antigravity"),
])
def test_dispatch_lifecycle(tmp_path, monkeypatch, git_project, selected):
    home = tmp_path / "home"
    home.mkdir()
    directory = tmp_path / "projects" / "项目 测试"
    directory.mkdir(parents=True)
    if git_project:
        subprocess.run(["git", "init", "-q", directory], check=True)
    (home / "config.json").write_text(
        json.dumps({"project_sources": [{"path": str(directory.parent), "label": "fixture"}],
                    "agent_cli": {"planning": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
                                  "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "low"},
                                  "planning_alternatives": [
                                      {"agent": "claude", "model": "sonnet", "effort": "medium"},
                                      {"agent": "antigravity", "model": "gemini", "effort": "low"},
                                  ],
                                  "execution_alternatives": [
                                      {"agent": "claude", "model": "haiku", "effort": "high"},
                                  ]}}),
        encoding="utf-8",
    )
    mode = tmp_path / "mode"
    output = tmp_path / "capture"
    script = tmp_path / "fake_cli.py"
    script.write_text(
        "import json, os, pathlib, sys, time\n"
        "mode = pathlib.Path(sys.argv[1]).read_text()\n"
        "prompt = sys.stdin.buffer.read().decode('utf-8')\n"
        "pathlib.Path(sys.argv[2]).write_text(json.dumps([os.getcwd(), sys.argv[3:], prompt]), encoding='utf-8')\n"
        "if mode in ('transient', 'persistent'):\n"
        "    if mode == 'transient': pathlib.Path(sys.argv[1]).write_text('wait')\n"
        "    print(json.dumps({'event':'result','result':{'status':'ERROR','conversation_id':'','num_turns':0,'error':'Eligibility check failed: EOF'}}))\n"
        "    sys.exit(1)\n"
        "if mode == 'wait': time.sleep(1)\n"
        "if mode == 'failed': sys.exit(3)\n"
        "if mode != 'unknown':\n"
        "    print(json.dumps({'type':'thread.started','thread_id':'fixture-session'}))\n"
        "    print(json.dumps({'type':'result' if '--print' in sys.argv else 'turn.completed','session_id':'fixture-session','event':'result','result':{'status':'SUCCESS','conversation_id':'fixture-session'}}))\n",
        encoding="utf-8",
    )
    command = agent_dispatch.CLIAdapter.command
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: sys._base_executable)
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "check", lambda *args: None)
    monkeypatch.setattr("workbench.agent_cli.probe", lambda agent, cwd, timeout=3: {
        "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
        "model": True, "efforts": ["low", "medium", "high"], "state": "available", "reason": "ok",
    })

    def fake(self, prompt):
        argv, payload = command(self, prompt)
        return [argv[0], str(script), str(mode), str(output), *argv[1:]], payload

    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command", fake)
    agent_id = selected or "codex"
    with TestClient(create_app(home=home)) as client:
        loaded = client.get("/api/settings/agent-cli").json()
        assert [choice["agent"] for choice in loaded["planning_alternatives"]] == ["claude", "antigravity"]
        assert loaded["execution_alternatives"][0]["model"] == "haiku"
        assert client.post(f"/api/settings/agent-cli/{agent_id}/enable").json()["agent"]["enabled"] is True
        project = client.get("/api/projects").json()["projects"][0]
        client.post("/api/projects", json={"ids": [project["id"]], "status": "active"}).raise_for_status()
        endpoint = "/api/projects/" + project["id"]
        task = client.post(endpoint + "/tasks", json={"title": "中文任务 $ &", "status": "todo"}).json()
        request = {"project_id": project["id"], "stage": "planning", "tasks": [task["id"]]}
        if selected:
            request["agent"] = selected
        card = Path(task["file"])
        original = card.read_bytes()
        preview = client.post("/api/agent-dispatch/preview", json=request)
        assert preview.status_code == 200, preview.text
        model, effort = {"codex": ("gpt-5.4", "high"), "claude": ("sonnet", "medium"),
                         "antigravity": ("gemini", "low")}[agent_id]
        assert (preview.json()["model"], preview.json()["effort"]) == (model, effort)
        assert preview.json()["decision"]["mode"] == "directory"
        assert card.read_bytes() == original
        assert not output.exists()
        assert client.post("/api/agent-dispatch", json=request).status_code == 400
        request["accept_directory"] = True
        token = preview.json()["preview_token"]
        assert client.post("/api/agent-dispatch", json={**request, "preview_token": "stale"}).status_code == 400
        assert client.post(f"/api/settings/agent-cli/{agent_id}/disable").status_code == 200
        assert client.post("/api/agent-dispatch", json={**request, "preview_token": token}).status_code == 400
        assert card.read_bytes() == original
        assert not output.exists()
        assert client.post(f"/api/settings/agent-cli/{agent_id}/enable").status_code == 200
        request["preview_token"] = token

        launch = agent_dispatch.CLIAdapter.launch

        def fail_start(*args):
            raise FileNotFoundError

        monkeypatch.setattr(agent_dispatch.CLIAdapter, "launch", fail_start)
        assert client.post("/api/agent-dispatch", json=request).status_code == 400
        assert card.read_bytes() == original
        monkeypatch.setattr(agent_dispatch.CLIAdapter, "launch", launch)

        mode.write_text("failed", encoding="utf-8")
        response = client.post("/api/agent-dispatch", json=request)
        assert response.status_code == 200, response.text
        wait_run(client, response.json()["run_id"], "failed")
        assert b"status: todo" in card.read_bytes()

        if agent_id == "antigravity":
            mode.write_text("persistent", encoding="utf-8")
            exhausted = client.post("/api/agent-dispatch", json=request).json()["run_id"]
            failed_run = wait_run(client, exhausted, "failed")
            assert "无法连接 Google 服务" in failed_run["reason"]
            assert card.read_bytes() == original

        mode.write_text("transient" if agent_id == "antigravity" else "wait", encoding="utf-8")
        run_id = client.post("/api/agent-dispatch", json=request).json()["run_id"]
        board = client.get("/api/board?refresh=true").json()
        current = next(t for p in board["projects"] for t in p["tasks"] if t["id"] == task["id"])
        assert current["dispatch_agent"]
        assert current["dispatch_model"] == model
        assert current["dispatch_effort"] == effort
        assert current["dispatch_identity_at"] == current["dispatched"]
        stats = client.get("/api/agent-stats").json()
        assert any(run["id"] == run_id and run["model"] == model and run["effort"] == effort
                   for a in stats["agents"] for run in a["active_runs"])
        duplicate = client.post("/api/agent-dispatch", json=request)
        assert duplicate.status_code == 400
        completed = wait_run(client, run_id, "completed")
        assert completed["agent"] == agent_id
        assert completed["session"] == "fixture-session"
        assert b"status: planning" in card.read_bytes()
        cwd, args, prompt = json.loads(output.read_text(encoding="utf-8"))
        assert agent_dispatch.canonical(cwd) == agent_dispatch.canonical(directory)
        assert args[args.index("--model") + 1] == model
        if not selected:
            assert args == ["exec", "--json", "--skip-git-repo-check", "-c",
                            'model_reasoning_effort="high"', "--model", "gpt-5.4", "-"]
        else:
            assert args[args.index("--effort") + 1] == effort
            return
        assert task["id"] in prompt and "中文任务 $ &" in prompt and "\n\n" in prompt

        request["preview_token"] = client.post("/api/agent-dispatch/preview", json=request).json()["preview_token"]
        mode.write_text("wait", encoding="utf-8")
        stopped = client.post("/api/agent-dispatch", json=request).json()["run_id"]
        assert client.post("/api/settings/agent-cli/codex/disable").json()["agent"]["enabled"] is False
        assert any(r["id"] == stopped and r["result"] == "running" for r in client.get("/api/agent-dispatch/runs").json()["runs"])
        assert client.post(f"/api/agent-dispatch/runs/{stopped}/stop").status_code == 200
        wait_run(client, stopped, "stopped")
        assert client.post("/api/settings/agent-cli/codex/enable").json()["agent"]["enabled"] is True

        mode.write_text("unknown", encoding="utf-8")
        unknown = client.post("/api/agent-dispatch", json=request).json()["run_id"]
        wait_run(client, unknown, "unknown")
        assert client.post("/api/agent-dispatch", json=request).status_code == 400
        assert client.post(f"/api/agent-dispatch/runs/{unknown}/acknowledge").status_code == 200


def test_workspace_selection_and_cost():
    class Adapter:
        state = "existing"
        history_bytes = 100

        def workspace(self, cwd):
            return {"state": self.state, "id": "workspace-1", "account": "account-1"}

        def sessions(self, workspace_id):
            assert workspace_id == "workspace-1"
            return [dict(cwd="/项目", stage="planning", tasks=["T1"], account="account-1",
                         trusted=True, id="session-1", state="idle", history_bytes=self.history_bytes)]

    adapter = Adapter()
    def choose(cwd="/项目", stage="planning"):
        return agent_dispatch.choose_session(adapter, cwd, ["T1"], stage, "完整" * 200, "本轮新增要求")
    assert choose()["mode"] == "resume"
    assert choose("/镜像/项目")["mode"] == "new"
    assert choose(stage="execution")["mode"] == "new"
    adapter.history_bytes = 6000
    assert choose()["mode"] == "new"
    adapter.state = "denied"
    assert choose()["mode"] == "unverified"
    adapter.state = "missing"
    assert choose()["mode"] == "register"


def test_adapter_registers_before_opening_and_passes_increment_only(monkeypatch):
    adapter = object.__new__(agent_dispatch.CLIAdapter)
    calls = []
    monkeypatch.setattr(adapter, "register", lambda cwd: calls.append(("register", cwd)) or "workspace", raising=False)
    monkeypatch.setattr(adapter, "open_session", lambda *args: calls.append(("open", *args)), raising=False)
    adapter.launch("/项目", {"mode": "register", "workspace": None}, "全文", "增量")
    adapter.launch("/项目", {"mode": "new", "workspace": "workspace", "session": None}, "全文", "增量")
    adapter.launch("/项目", {"mode": "resume", "workspace": "workspace", "session": "trusted"}, "全文", "增量")
    assert calls == [
        ("register", "/项目"), ("open", "/项目", "workspace", None, "全文"),
        ("open", "/项目", "workspace", None, "全文"), ("open", "/项目", "workspace", "trusted", "增量"),
    ]
