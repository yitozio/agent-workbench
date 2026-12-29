import json
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from web.app import create_app
from workbench import agent_cli, agent_dispatch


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
        "if mode == 'deliver':\n"
        "    for card in pathlib.Path('.workbench/tasks').glob('*.md'):\n"
        "        card.write_bytes(card.read_bytes().replace(b'status: planning', b'status: draft'))\n"
        "if mode != 'unknown':\n"
        "    print(json.dumps({'type':'thread.started','thread_id':'fixture-session'}))\n"
        "    print(json.dumps({'type':'result' if '--print' in sys.argv else 'turn.completed','session_id':'fixture-session','event':'result','result':{'status':'SUCCESS','conversation_id':'fixture-session'}}))\n",
        encoding="utf-8",
    )
    command = agent_dispatch.CLIAdapter.command
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: sys._base_executable)
    probe_calls = []
    capabilities = {"found": True, "authentication": "signed_in", "noninteractive": True,
                    "model": True, "efforts": ["low", "medium", "high"], "state": "available", "reason": "ok"}

    def fake_probe(agent, cwd, timeout=None):
        probe_calls.append(agent.id)
        return {"id": agent.id, **capabilities}

    monkeypatch.setattr(agent_cli, "probe", fake_probe)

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
        assert client.post("/api/agent-dispatch/preview", json=request).status_code == 200
        assert client.post("/api/agent-dispatch", json=request).status_code == 400
        assert probe_calls == [agent_id]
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
        incomplete = wait_run(client, run_id, "failed")
        assert task["id"] in incomplete["reason"]
        assert incomplete["agent"] == agent_id
        assert incomplete["session"] == "fixture-session"
        assert b"status: todo" in card.read_bytes()
        mode.write_text("deliver", encoding="utf-8")
        request["preview_token"] = client.post("/api/agent-dispatch/preview", json=request).json()["preview_token"]
        delivered = client.post("/api/agent-dispatch", json=request).json()["run_id"]
        wait_run(client, delivered, "completed")
        assert b"status: draft" in card.read_bytes()
        card.write_bytes(original)
        assert probe_calls == [agent_id, agent_id]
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
        closed = client.post("/api/settings/agent-cli/codex/disable").json()
        assert closed["agent"]["enabled"] is False
        assert closed["stopped_runs"] == 1
        wait_run(client, stopped, "stopped")
        assert client.post("/api/settings/agent-cli/codex/enable").json()["agent"]["enabled"] is True

        request["preview_token"] = client.post("/api/agent-dispatch/preview", json=request).json()["preview_token"]
        mode.write_text("unknown", encoding="utf-8")
        unknown = client.post("/api/agent-dispatch", json=request).json()["run_id"]
        wait_run(client, unknown, "unknown")
        assert client.post("/api/agent-dispatch", json=request).status_code == 400
        assert client.post(f"/api/agent-dispatch/runs/{unknown}/acknowledge").status_code == 200


@pytest.mark.parametrize(("override", "message"), [
    ({"state": "timeout", "reason": "探测超时"}, "探测超时"),
    ({"noninteractive": False}, "未确认支持非交互派发"),
    ({"model": False}, "未确认支持指定模型"),
    ({"efforts": ["low"]}, "未确认支持指定思考深度"),
])
def test_execution_rejects_incompatible_cached_probe(tmp_path, monkeypatch, override, message):
    home = tmp_path / "home"
    home.mkdir()
    project_dir = tmp_path / "projects" / "demo"
    project_dir.mkdir(parents=True)
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(project_dir.parent), "label": "fixture"}],
        "agent_cli": {"execution": {"agent": "codex", "model": "gpt-5.4", "effort": "high"}},
    }), encoding="utf-8")
    calls = []

    def probe(agent, cwd, timeout=None):
        calls.append(agent.id)
        return {"state": "available", "noninteractive": True, "model": True, "efforts": ["high"], **override}

    monkeypatch.setattr(agent_cli, "probe", probe)
    with TestClient(create_app(home=home)) as client:
        project_id = client.get("/api/projects").json()["projects"][0]["id"]
        task = client.post(f"/api/projects/{project_id}/tasks", json={"title": "Fixture"}).raise_for_status().json()
        client.post("/api/tasks/action", json={
            "project_id": project_id, "task_id": task["id"], "action": "approve",
        }).raise_for_status()
        body = {"project_id": project_id, "stage": "execution", "tasks": [task["id"]], "accept_directory": True}
        client.post("/api/settings/agent-cli/codex/enable").raise_for_status()
        original = Path(task["file"]).read_bytes()
        for endpoint in ("/api/agent-dispatch/preview", "/api/agent-dispatch"):
            response = client.post(endpoint, json=body)
            assert response.status_code == 400
            assert message in response.json()["detail"]
        assert calls == ["codex"]
        assert Path(task["file"]).read_bytes() == original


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


@pytest.mark.parametrize("agent_id,permission,expected", [
    ("codex", "request", ["-s", "read-only"]),
    ("codex", "auto", ["--full-auto"]),
    ("codex", "turbo", ["--dangerously-bypass-approvals-and-sandbox"]),
    ("claude", "request", ["--permission-mode", "default"]),
    ("claude", "auto", ["--permission-mode", "acceptEdits"]),
    ("claude", "turbo", ["--permission-mode", "bypassPermissions"]),
    ("antigravity", "request", ["--mode", "plan"]),
    ("antigravity", "auto", ["--mode", "auto"]),
    ("antigravity", "turbo", ["--dangerously-skip-permissions"]),
])
def test_cli_adapter_permission_flag_mapping(monkeypatch, agent_id, permission, expected):
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: f"C:/bin/{agent.id}.exe")
    agent = agent_cli.Agent(id=agent_id, name=agent_id)
    stage = agent_cli.Stage(agent=agent_id, permission=permission)
    adapter = agent_dispatch.CLIAdapter(agent, stage, "execution")
    argv, _payload = adapter.command("hello")
    for token in expected:
        assert token in argv, f"Expected {token} in {argv}"


def test_cli_adapter_permission_fallback():
    agent = agent_cli.Agent(id="codex", name="Codex")
    adapter = agent_dispatch.CLIAdapter(agent, agent_cli.Stage(agent="codex"), "execution")
    assert adapter.permission == "turbo"
    adapter.check({"state": "available", "noninteractive": True, "permissions": ["request", "auto"]})
    assert adapter.permission == "auto"
    adapter.check({"state": "available", "noninteractive": True, "permissions": []})
    assert adapter.permission == ""


@pytest.mark.parametrize("agent_id,flag", [
    ("codex", "--dangerously-bypass-approvals-and-sandbox"),
    ("claude", "bypassPermissions"),
    ("antigravity", "--dangerously-skip-permissions"),
])
def test_default_and_legacy_empty_permission(monkeypatch, agent_id, flag):
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: f"C:/bin/{agent.id}.exe")
    agent = agent_cli.Agent(id=agent_id, name=agent_id)
    for option in (agent_cli.Stage(agent=agent_id), agent_cli.Stage(agent=agent_id, permission="")):
        argv, _ = agent_dispatch.CLIAdapter(agent, option, "execution").command("hello")
        assert flag in argv


def test_reconcile_mixed_execution(tmp_path):
    from workbench.tasks import reconcile_cli_cards, read_task

    project = {"path": str(tmp_path)}
    cards = {}
    for n, status in enumerate(["queued", "in-progress", "review", "done", "blocked", "queued"], 1):
        path = tmp_path / f"T261226-{n:02}.md"
        path.write_text(f"---\nid: {path.stem}\nstatus: {status}\ndispatched: now\n---\n\n## 审核意见\n保留\n", encoding="utf8")
        cards[path] = "old" if n == 6 else "now"
    tree = tmp_path / ".worktrees" / "T261226-02"
    tree.mkdir(parents=True)
    (tree / "work").write_bytes(b"partial")
    issue = reconcile_cli_cards(project, "execution", cards)
    assert "T261226-01" in issue and ".worktrees/T261226-02" in issue
    assert (tree / "work").read_bytes() == b"partial"
    assert [read_task(p)["status"] for p in cards] == ["approved", "blocked", "review", "done", "blocked", "queued"]
    assert all("保留" in p.read_text(encoding="utf8") for p in cards)
    assert not reconcile_cli_cards(project, "execution", {p: "now" for p in list(cards)[2:5]})


@pytest.mark.parametrize(("action", "expected"), [
    ("unplan", "todo"), ("undispatch", "approved"), ("halt", "approved"),
    ("redispatch", "queued"), ("close", "closed"), ("early", "approved"),
    ("stop-planning", "todo"), ("stop-execution", "approved"),
])
def test_task_action_stops_batch_or_detects_early_exit(tmp_path, monkeypatch, action, expected):
    from workbench.tasks import read_task

    home = tmp_path / "home"
    home.mkdir()
    root = tmp_path / "projects" / "demo"
    root.mkdir(parents=True)
    stage = "planning" if action in ("unplan", "stop-planning") else "execution"
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(root.parent), "label": "fixture"}],
        "agent_cli": {stage: {"agent": "codex", "model": "gpt-5.4", "effort": "high"}},
    }), encoding="utf8")
    monkeypatch.setattr(agent_cli, "probe", lambda *a, **kw: {
        "state": "available", "noninteractive": True, "model": True, "efforts": ["high"]})
    processes = []
    launch = agent_dispatch.CLIAdapter.launch

    def record(self, *args):
        process, payload = launch(self, *args)
        processes.append(process)
        return process, payload

    monkeypatch.setattr(agent_dispatch.CLIAdapter, "launch", record)
    script = """import sys, time, pathlib
sys.stdin.read()
for _ in range(200):
    if pathlib.Path("release").exists():
        break
    time.sleep(0.02)
print('{"type":"turn.completed"}')
""" if action == "early" else "import time; time.sleep(30)"
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command", lambda *a: ([sys._base_executable, "-c", script], b""))
    with TestClient(create_app(home=home)) as client:
        project = client.get("/api/projects").json()["projects"][0]["id"]
        client.post("/api/settings/agent-cli/codex/enable").raise_for_status()
        cards = []
        for n in range(3):
            task = client.post(f"/api/projects/{project}/tasks", json={"title": f"Mock {n}", "status": "todo"}).raise_for_status().json()
            if stage == "execution":
                client.post("/api/tasks/action", json={"project_id": project, "task_id": task["id"], "action": "approve"}).raise_for_status()
            cards.append(Path(task["file"]))
        first, pending, delivered = cards
        run = client.post("/api/agent-dispatch", json={
            "project_id": project, "stage": stage, "tasks": [p.stem for p in cards], "accept_directory": True,
        }).raise_for_status().json()["run_id"]
        done = "draft" if stage == "planning" else "review"
        delivered.write_bytes(delivered.read_bytes().replace(b"status: planning", b"status: draft").replace(b"status: queued", b"status: review"))
        lock = root / ".workbench" / "agent.lock"
        if action in ("halt", "redispatch", "early"):
            first.write_bytes(first.read_bytes().replace(b"status: queued", b"status: in-progress"))
            lock.write_text(json.dumps({"task_id": first.stem, "executor": "Codex", "started_at": "2026-12-26T11:00+08:00"}))
        if action == "early":
            (root / "release").touch()
            result = wait_run(client, run, "failed")
            assert result["exit_code"] == 0 and first.stem in result["reason"] and pending.stem in result["reason"]
        else:
            if action.startswith("stop-"):
                result = client.post(f"/api/agent-dispatch/runs/{run}/stop")
            else:
                result = client.post("/api/tasks/action", json={"project_id": project, "task_id": first.stem, "action": action})
            assert result.status_code == 200, result.text
            row = wait_run(client, run, "stopped")
            assert row["ended"] and (action.startswith("stop-") or first.stem in row["reason"])
            output = client.get(f"/api/agent-dispatch/runs/{run}/output").json()["output"]
            assert output.splitlines()[-1].startswith("[stopped]")
            assert "[stopped]" in (home / "data" / "cli-runs" / f"{run}.log").read_text(encoding="utf8")
        assert processes[0].poll() is not None
        assert not lock.exists()
        assert read_task(first)["status"] == expected
        assert read_task(pending)["status"] == ("todo" if stage == "planning" else "approved")
        assert read_task(delivered)["status"] == done


def test_cli_reconcile_preserves_dirty_or_ahead_tree(tmp_path):
    from workbench.tasks import reconcile_cli_cards, read_task

    def git(path, *args):
        subprocess.run(["git", "-C", str(path), "-c", "user.name=Test",
                        "-c", "user.email=test@example.invalid", *args], check=True)

    git(tmp_path, "init", "-q", "-b", "dev")
    git(tmp_path, "commit", "--allow-empty", "-qm", "baseline")
    task = "T261226-01"
    tree = tmp_path / ".worktrees" / task
    git(tmp_path, "worktree", "add", "-b", f"agent/{task}", str(tree), "dev")
    card = tmp_path / f"{task}.md"

    def reconcile():
        card.write_text(f"---\nid: {task}\nstatus: in-progress\ndispatched: now\n---\n\n## 执行记录\n", encoding="utf8")
        reason = reconcile_cli_cards({"path": str(tmp_path)}, "execution", {card: "now"})
        assert f".worktrees/{task}" in reason
        return read_task(card)["status"]

    assert reconcile() == "approved"
    (tree / "partial").write_bytes(b"partial")
    assert reconcile() == "blocked"
    assert "CLI 进程已退出" in card.read_text(encoding="utf8").split("## 执行记录")[0]
    git(tree, "add", "partial")
    git(tree, "commit", "-qm", "partial")
    assert reconcile() == "blocked"
    assert (tree / "partial").read_bytes() == b"partial"


def test_execution_batch_dependencies(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    directory = tmp_path / "projects" / "demo"
    directory.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", directory], check=True)
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(directory.parent), "label": "fixture"}],
    }), encoding="utf8")
    monkeypatch.setattr(agent_cli, "probe", lambda *args, **kwargs: {
        "state": "available", "noninteractive": True, "model": True,
        "efforts": ["low", "medium", "high", "xhigh"],
    })
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: sys._base_executable)
    captured = []

    def fake_start(self, adapter, agent, stage, project, cwd, ids, decision, full, update, prepare, rollback, verify, fallback=None, *, retry_launch=True):
        captured.append((ids, full, update))
        prepare()
        return "fixture"

    monkeypatch.setattr(agent_dispatch.RunStore, "start", fake_start)
    with TestClient(create_app(home=home)) as client:
        project = client.get("/api/projects").json()["projects"][0]["id"]
        client.post("/api/settings/agent-cli/codex/enable").raise_for_status()

        def create(title, depends=""):
            task = client.post(f"/api/projects/{project}/tasks", json={
                "title": title, "depends": depends,
            }).raise_for_status().json()
            client.post("/api/tasks/action", json={
                "project_id": project, "task_id": task["id"], "action": "approve",
            }).raise_for_status()
            return task

        a = create("A")
        b = create("B", a["id"])
        c = create("C", b["id"])
        external = create("external", a["id"] + ", T000000-99")
        expected = [a["id"], b["id"], c["id"]]
        body = {"project_id": project, "stage": "execution", "agent": "codex",
                "tasks": expected[::-1], "accept_directory": True}
        for ids in ([b["id"]], [external["id"]]):
            response = client.post("/api/agent-dispatch/preview", json={**body, "tasks": ids})
            assert response.status_code == 400
            assert "等待依赖" in response.json()["detail"]
        draft = client.post(f"/api/projects/{project}/tasks", json={"title": "待确认"}).raise_for_status().json()
        mixed_status = client.post("/api/agent-dispatch/preview", json={**body, "tasks": [a["id"], draft["id"], "T000000-99"]}).raise_for_status().json()
        assert mixed_status["accepted_tasks"] == [a["id"]]
        assert "待确认，暂不能执行" in mixed_status["skipped"][0]["reason"]
        assert "任务不存在" in mixed_status["skipped"][1]["reason"]
        assert client.post("/api/agent-dispatch/preview", json={**body, "stage": "planning", "tasks": [draft["id"]]}).status_code == 200
        mixed = client.post("/api/agent-dispatch/preview", json={**body, "tasks": [a["id"], external["id"]]}).raise_for_status().json()
        assert mixed["accepted_tasks"] == [a["id"]]
        assert mixed["skipped"][0]["id"] == external["id"]
        assert "请先完成" in mixed["skipped"][0]["reason"]
        for ids in (expected[:2], expected[:2][::-1], expected[::-1]):
            preview = client.post("/api/agent-dispatch/preview", json={**body, "tasks": ids}).raise_for_status().json()
            assert [task["id"] for task in preview["tasks"]] == expected[:len(ids)]
        result = client.post("/api/agent-dispatch", json=body).raise_for_status().json()
        assert result["tasks"] == expected
        ids, full, update = captured[0]
        assert ids == expected
        assert [full.index(id) for id in expected] == sorted(full.index(id) for id in expected)
        assert [update.index(id) for id in expected] == sorted(update.index(id) for id in expected)
        result = client.post("/api/prompts/executor", json={
            "tasks": [{"project_id": project, "task_id": id} for id in expected[::-1]],
        }).raise_for_status().json()
        assert [task["id"] for task in result["tasks"]] == expected
        path = Path(a["file"])
        path.write_text(path.read_text(encoding="utf8").replace("depends: ", f"depends: {b['id']}"), encoding="utf8")
        response = client.post("/api/agent-dispatch/preview", json=body)
        assert response.status_code == 400
        assert "循环依赖" in response.json()["detail"]

def test_detached_run_recovery(tmp_path, monkeypatch):
    from workbench.tasks import task_dir

    home = tmp_path / "home"
    root = tmp_path / "project"
    cards = task_dir(root)
    cards.mkdir(parents=True)
    card = cards / "T261226-99.md"
    script = """import pathlib, sys, time
sys.stdin.buffer.read()
print('{"type":"thread.started","thread_id":"restart-session"}', flush=True)
while not pathlib.Path("release").exists():
    time.sleep(0.05)
card = pathlib.Path(".workbench/tasks/T261226-99.md")
card.write_bytes(card.read_bytes().replace(b"status: queued", b"status: review"))
print('{"type":"turn.completed"}', flush=True)
"""
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command",
                        lambda *_: ([sys._base_executable, "-u", "-c", script], b"test prompt"))
    adapter = agent_dispatch.CLIAdapter(agent_cli.Agent(id="codex", name="Codex"), agent_cli.Stage(), "execution")
    for action in ("live", "exited", "stop"):
        release = root / "release"
        release.unlink(missing_ok=True)
        card.write_text("---\nid: T261226-99\nstatus: queued\ndispatched: now\n---\n", encoding="utf8")
        store = agent_dispatch.RunStore(home / f"{action}.sqlite3")
        assert not store.has_running()
        run_id = store.start(adapter, "codex", "execution", "project", str(root), [card.stem],
                             {"workspace": None, "session": None, "mode": "directory", "reason": ""},
                             "", "", lambda: None, lambda: None)
        process = store.processes[run_id][0]
        try:
            for _ in range(100):
                if store.get_output(run_id)["session"] == "restart-session":
                    break
                time.sleep(0.05)
            assert store.get_output(run_id)["session"] == "restart-session"
            assert store.has_running()
            assert store.get_output(run_id)["pid"] == process.pid
            store.close()
            assert process.poll() is None
            if action == "exited":
                release.touch()
                process.wait(timeout=5)
            recovered = agent_dispatch.RunStore(store.file)
            try:
                if action != "exited":
                    assert recovered.has_running()
                if action == "stop":
                    recovered.stop(run_id)
                elif action == "live":
                    release.touch()
                for _ in range(100):
                    row = recovered.get_output(run_id)
                    if row["result"] != "running":
                        break
                    time.sleep(0.05)
                assert row["result"] == ("stopped" if action == "stop" else "completed"), row
                assert row["output"].count("[session] restart-session") == 1
                assert not recovered.has_running()
                assert process.wait(timeout=5) is not None
                assert recovered.delete_runs([run_id])["deleted"] == [run_id]
                assert all(not (store.log_dir / f"{run_id}{suffix}").exists()
                           for suffix in (".in", ".raw", ".log"))
            finally:
                recovered.close()
        finally:
            if process.poll() is None:
                agent_cli.stop_process(process)
            store.close()
def test_active_cli_restart_guard_uses_run_database(tmp_path, monkeypatch):
    from web import app as web_app

    callbacks = []
    original = web_app.ReviewLaunch

    def capture(*args, **kwargs):
        callbacks.append(kwargs["active_cli_runs"])
        return original(*args, **kwargs)

    monkeypatch.setattr(web_app, "ReviewLaunch", capture)
    application = create_app(home=tmp_path)
    with TestClient(application):
        guard = callbacks[0]
        assert not guard()
        store = agent_dispatch.RunStore(tmp_path / "data" / "agent-cli.sqlite3")
        with store.connect() as db, db:
            db.execute("""INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
                          VALUES ('active', 'codex', 'execution', 'demo', ?, '[]', ?, 'running', 'directory', '')""",
                       (str(tmp_path), agent_dispatch.timestamp()))
        assert guard()
        store.finish("active", "completed")
        assert not guard()


def test_quota_error_classification():
    from workbench.agent_dispatch import is_quota_or_rate_limit_error
    for message in ("HTTP 429", "insufficient_quota", "usage limit reached", "RESOURCE_EXHAUSTED"):
        assert is_quota_or_rate_limit_error(message)
    for message in ("test line 429", "permission denied", "connection reset"):
        assert not is_quota_or_rate_limit_error(message)

def test_close_agent_stops_all_reattached_runs(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command",
                        lambda *_: ([sys._base_executable, "-u", "-c",
                                     "import time; time.sleep(60)"], b""))
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"agent_cli": {"quota_refresh_mode": "manual"}}),
                                      encoding="utf8")
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    processes = []
    run_ids = []
    try:
        for index, identifier in enumerate(("codex", "codex", "claude")):
            root = tmp_path / str(index)
            root.mkdir()
            adapter = agent_dispatch.CLIAdapter(agent_cli.Agent(id=identifier, name=identifier),
                                                agent_cli.Stage(), "execution")
            run = store.start(adapter, identifier, "execution", str(index), str(root), ["T01"],
                              {"workspace": None, "session": None, "mode": "directory", "reason": ""},
                              "", "", lambda: None, lambda: None)
            run_ids.append(run)
            processes.append(store.processes[run][0])
        store.close()
        with TestClient(create_app(home=home)) as client:
            stats = {row["id"]: row for row in client.get("/api/agent-stats").json()["agents"]}
            assert stats["codex"]["enabled"] is True
            assert stats["codex"]["state"] == "available"
            settings = {row["id"]: row for row in client.get("/api/settings/agent-cli").json()["agents"]}
            assert settings["codex"]["enabled"] is True
            response = client.post("/api/settings/agent-cli/codex/disable")
            assert response.status_code == 200, response.text
            assert response.json()["stopped_runs"] == 2
            for run in run_ids[:2]:
                assert store.get_output(run)["result"] == "stopped"
            assert processes[2].poll() is None
            assert store.get_output(run_ids[2])["result"] == "running"
            assert client.post("/api/settings/agent-cli/claude/disable").json()["stopped_runs"] == 1
    finally:
        for process in processes:
            if process.poll() is None:
                agent_cli.stop_process(process)
        store.close()


def test_idle_cli_retry_once(tmp_path, monkeypatch):
    from workbench.tasks import task_dir, reconcile_cli_cards

    for scenario in ("deliver", "idle", "tool", "advanced"):
        root = tmp_path / scenario
        cards = task_dir(root)
        cards.mkdir(parents=True)
        card = cards / "T261226-99.md"
        card.write_text("---\nid: T261226-99\nstatus: queued\ndispatched: now\n---\n", encoding="utf8")
        launches = []

        def command(*_):
            launches.append(1)
            events = []
            if scenario == "tool":
                events.append({"type": "item.started", "item": {"type": "command_execution"}})
            advance = scenario == "advanced" or (scenario == "deliver" and len(launches) == 2)
            events.append({"type": "turn.completed"})
            script = "from pathlib import Path\n"
            if advance:
                script += f"p=Path({str(card)!r}); p.write_bytes(p.read_bytes().replace(b'status: queued', b'status: review'))\n"
            script += "\n".join(f"print({json.dumps(event)!r})" for event in events)
            return [sys._base_executable, "-u", "-c", script], b""

        monkeypatch.setattr(agent_dispatch.CLIAdapter, "command", command)
        adapter = agent_dispatch.CLIAdapter(agent_cli.Agent(id="codex", name="Codex"), agent_cli.Stage(), "execution")
        store = agent_dispatch.RunStore(root / "runs.sqlite3")
        try:
            def verify():
                return reconcile_cli_cards({"path": str(root)}, "execution", {card: "now"})

            run_id = store.start(adapter, "codex", "execution", "demo", str(root), [card.stem],
                                 {"workspace": None, "session": None, "mode": "directory", "reason": ""},
                                 "", "", lambda: None, verify, verify)
            for _ in range(200):
                row = store.get_output(run_id)
                if row["result"] != "running":
                    break
                time.sleep(0.05)
            assert row["result"] == ("completed" if scenario in {"deliver", "advanced"} else "failed"), row
            expected_retries = int(scenario in {"deliver", "idle"})
            assert len(launches) == 1 + expected_retries
            assert row["output"].count("[retry]") == expected_retries
            assert ("status: review" if scenario in {"deliver", "advanced"} else "status: approved") in card.read_text(encoding="utf8")
        finally:
            store.close()


def wait_store_result(store, run_id, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        row = store.get_output(run_id)
        if row["result"] != "running":
            return row
        time.sleep(0.05)
    pytest.fail("CLI did not exit")


def test_run_records_dispatched_model_and_effort(tmp_path, monkeypatch):
    script = "import sys\nsys.stdin.buffer.read()\nprint('{\"type\":\"turn.completed\"}')\n"
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command",
                        lambda self, prompt: ([sys._base_executable, "-u", "-c", script], b""))
    root = tmp_path / "project"
    root.mkdir()
    store = agent_dispatch.RunStore(tmp_path / "data" / "agent-cli.sqlite3")
    decision = {"workspace": None, "session": None, "mode": "directory", "reason": ""}
    try:
        configured = agent_dispatch.CLIAdapter(
            agent_cli.Agent(id="codex", name="Codex"),
            agent_cli.Stage(agent="codex", model="gpt-5.4", effort="high"), "execution")
        run_id = store.start(configured, "codex", "execution", "demo", str(root), ["T261226-01"],
                             decision, "", "", lambda: None, lambda: None)
        row = wait_store_result(store, run_id)
        assert row["result"] == "completed"
        assert (row["model"], row["effort"]) == ("gpt-5.4", "high")
        assert row["output"].splitlines()[0].endswith("· 模型 gpt-5.4 · 强度 high")
        recent = next(item for item in store.recent() if item["id"] == run_id)
        assert (recent["model"], recent["effort"]) == ("gpt-5.4", "high")

        default = agent_dispatch.CLIAdapter(
            agent_cli.Agent(id="codex", name="Codex"), agent_cli.Stage(agent="codex"), "execution")
        default_id = store.start(default, "codex", "execution", "demo", str(root), ["T261226-02"],
                                 decision, "", "", lambda: None, lambda: None)
        row2 = wait_store_result(store, default_id)
        assert row2["result"] == "completed"
        assert (row2["model"], row2["effort"]) == ("", "")
        assert "模型 " not in row2["output"].splitlines()[0]
        assert "强度 " not in row2["output"].splitlines()[0]
    finally:
        store.close()


def test_run_records_normalized_antigravity_model(tmp_path, monkeypatch):
    captured = []
    script = ("import sys\nsys.stdin.buffer.read()\n"
              "print('{\"event\":\"result\",\"result\":{\"conversation_id\":\"agy-session\",\"status\":\"SUCCESS\"}}')\n")
    original = agent_dispatch.CLIAdapter.command
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: sys._base_executable)

    def fake_command(self, prompt):
        argv, _payload = original(self, prompt)
        captured.append(argv)
        return [sys._base_executable, "-u", "-c", script], b""

    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command", fake_command)
    root = tmp_path / "project"
    root.mkdir()
    store = agent_dispatch.RunStore(tmp_path / "data" / "agent-cli.sqlite3")
    try:
        adapter = agent_dispatch.CLIAdapter(
            agent_cli.Agent(id="antigravity", name="Antigravity"),
            agent_cli.Stage(agent="antigravity", model="gemini-helium-medium", effort=""), "execution")
        run_id = store.start(adapter, "antigravity", "execution", "demo", str(root), ["T261226-03"],
                             {"workspace": None, "session": None, "mode": "directory", "reason": ""},
                             "", "", lambda: None, lambda: None)
        row = wait_store_result(store, run_id)
        assert row["result"] == "completed"
        assert (row["model"], row["effort"]) == ("gemini-helium", "medium")
        assert captured[0][captured[0].index("--model") + 1] == "gemini-helium"
        assert captured[0][captured[0].index("--effort") + 1] == "medium"
        assert "模型 gemini-helium · 强度 medium" in row["output"].splitlines()[0]
    finally:
        store.close()


def test_legacy_rows_and_api_return_model_and_effort(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    now = agent_dispatch.timestamp()
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("legacy-done", "codex", "execution", "demo", str(tmp_path), json.dumps(["T261226-01"]),
             now, "completed", "directory", ""),
        )
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("legacy-active", "codex", "planning", "demo", str(tmp_path), json.dumps(["T261226-02"]),
             now, "running", "directory", ""),
        )
    store.append_output("legacy-done", "historical line")
    try:
        active = next(item for item in store.active_runs() if item["id"] == "legacy-active")
        assert active["model"] is None and active["effort"] is None
        legacy = store.get_output("legacy-done")
        assert legacy["model"] is None and legacy["effort"] is None
        with TestClient(create_app(home=home)) as client:
            runs = {row["id"]: row for row in client.get("/api/agent-dispatch/runs").json()["runs"]}
            assert runs["legacy-done"]["model"] is None and runs["legacy-done"]["effort"] is None
            output = client.get("/api/agent-dispatch/runs/legacy-done/output").json()
            assert output["model"] is None and output["effort"] is None
            assert "historical line" in output["output"]
    finally:
        store.close()


def test_runs_api_returns_live_task_statuses(tmp_path):
    from workbench.tasks import STATUSES, task_dir

    home = tmp_path / "home"
    home.mkdir()
    project = tmp_path / "project"
    cards = task_dir(project)
    cards.mkdir(parents=True)

    def write_card(task_id, status):
        (cards / f"{task_id}.md").write_text(
            f"---\nid: {task_id}\ntitle: Fixture {task_id}\nstatus: {status}\n---\n\n## 目标\n\n验收\n",
            encoding="utf8",
        )

    write_card("T261226-01", "in-progress")
    write_card("T261226-02", "review")
    write_card("T261226-03", "draft")
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    now = agent_dispatch.timestamp()
    with store.connect() as db, db:
        for run_id, ids in (("single", ["T261226-01"]),
                            ("batch", ["T261226-01", "T261226-02", "T261226-03"]),
                            ("missing", ["T261226-99"])):
            db.execute(
                """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (run_id, "codex", "execution", "demo", str(project), json.dumps(ids),
                 now, "completed", "directory", ""),
            )
    try:
        with TestClient(create_app(home=home)) as client:
            runs = {row["id"]: row for row in client.get("/api/agent-dispatch/runs").json()["runs"]}
            expected_batch = [
                {"id": "T261226-01", "status": "in-progress", "label": STATUSES["in-progress"]},
                {"id": "T261226-02", "status": "review", "label": STATUSES["review"]},
                {"id": "T261226-03", "status": "draft", "label": STATUSES["draft"]},
            ]
            assert runs["single"]["task_statuses"] == [expected_batch[0]]
            assert runs["batch"]["task_statuses"] == expected_batch
            assert runs["missing"]["task_statuses"] == [
                {"id": "T261226-99", "status": "missing", "label": "任务卡缺失"}]
            output = client.get("/api/agent-dispatch/runs/batch/output").json()
            assert output["task_statuses"] == expected_batch
            card = cards / "T261226-01.md"
            card.write_text(card.read_text(encoding="utf8").replace("status: in-progress", "status: review"),
                            encoding="utf8")
            live = {row["id"]: row for row in client.get("/api/agent-dispatch/runs").json()["runs"]}
            assert live["single"]["task_statuses"] == [
                {"id": "T261226-01", "status": "review", "label": STATUSES["review"]}]
            assert live["batch"]["task_statuses"][0]["status"] == "review"
            single_output = client.get("/api/agent-dispatch/runs/single/output").json()
            assert single_output["task_statuses"][0]["status"] == "review"
    finally:
        store.close()


def test_stale_running_rows_converge_to_unknown(tmp_path):
    import os

    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3", reattach=False)
    now = agent_dispatch.timestamp()
    rows = (("reused", os.getpid(), "stale-identity"), ("dead", 2**30 - 1, "dead-identity"))
    with store.connect() as db, db:
        for run_id, pid, identity in rows:
            db.execute(
                """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason, pid, identity)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (run_id, "codex", "execution", "demo", str(tmp_path), "[]", now,
                 "running", "directory", "", pid, identity),
            )
    try:
        recent = {row["id"]: row for row in store.recent()}
        assert recent["reused"]["result"] == "unknown"
        assert recent["dead"]["result"] == "unknown"
        assert "进程" in recent["reused"]["reason"]
        assert "进程" in recent["dead"]["reason"]
        with store.connect() as db, db:
            db.execute(
                """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason, pid, identity)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                ("dead2", "codex", "execution", "demo", str(tmp_path), "[]", now,
                 "running", "directory", "", 2**30 - 1, "dead-identity-2"),
            )
        output = store.get_output("dead2")
        assert output["result"] == "unknown"
        assert "进程" in output["reason"]
        assert not store.has_running()
    finally:
        store.close()


def _write_busy_card(project, task_id, status):
    from workbench.tasks import task_dir

    cards = task_dir(project)
    cards.mkdir(parents=True, exist_ok=True)
    (cards / f"{task_id}.md").write_text(
        f"---\nid: {task_id}\ntitle: Fixture {task_id}\nstatus: {status}\n---\n\n## 目标\n\n验收\n",
        encoding="utf8",
    )


def test_check_busy_releases_tasks_that_left_the_batch_stage(tmp_path):
    project = tmp_path / "project"
    statuses = {
        "T261226-01": "todo",
        "T261226-02": "review",
        "T261226-03": "in-progress",
        "T261226-04": "draft",
        "T261226-05": "planning",
        "T261226-06": "approved",
        "T261226-07": "todo",
    }
    for task_id, status in statuses.items():
        _write_busy_card(project, task_id, status)
    store = agent_dispatch.RunStore(tmp_path / "runs" / "agent-cli.sqlite3", reattach=False)
    cwd = agent_dispatch.canonical(project)
    now = agent_dispatch.timestamp()
    rows = (
        ("exec-batch", "execution", "running", ["T261226-01", "T261226-02", "T261226-03"]),
        ("plan-batch", "planning", "running", ["T261226-04", "T261226-05", "T261226-06"]),
        ("unknown-run", "execution", "unknown", ["T261226-07"]),
    )
    try:
        with store.connect() as db, db:
            for run_id, stage, result, ids in rows:
                db.execute(
                    """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (run_id, "codex", stage, "demo", cwd, json.dumps(ids),
                     now, result, "directory", ""),
                )
        # Finished or returned execution tasks no longer block a new round.
        store.check_busy(cwd, ["T261226-01"])
        store.check_busy(cwd, ["T261226-02"])
        with pytest.raises(ValueError, match="任务仍在运行"):
            store.check_busy(cwd, ["T261226-03"])
        # Drafted/approved planning tasks are no longer locked by the old planning run.
        store.check_busy(cwd, ["T261226-04"])
        with pytest.raises(ValueError, match="任务仍在运行"):
            store.check_busy(cwd, ["T261226-05"])
        store.check_busy(cwd, ["T261226-06"])
        # Unknown send results keep the strict lock regardless of the card status.
        with pytest.raises(ValueError, match="解除锁定"):
            store.check_busy(cwd, ["T261226-07"])
        # Explicit statuses (a snapshot from the caller) take precedence over disk reads.
        store.check_busy(cwd, ["T261226-03"], {"T261226-03": "review"})
    finally:
        store.close()


def test_dispatch_preview_allows_returned_task_but_blocks_running_one(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    directory = tmp_path / "projects" / "demo"
    directory.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", directory], check=True)
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(directory.parent), "label": "fixture"}],
    }), encoding="utf8")
    monkeypatch.setattr(agent_cli, "probe", lambda *args, **kwargs: {
        "state": "available", "noninteractive": True, "model": True,
        "efforts": ["low", "medium", "high", "xhigh"],
    })
    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: sys._base_executable)
    _write_busy_card(directory, "T261226-01", "todo")
    _write_busy_card(directory, "T261226-02", "in-progress")
    started = []

    def fake_start(self, adapter, agent, stage, project, cwd, ids, decision, full, update, prepare, rollback, verify, fallback=None, *, retry_launch=True):
        prepare()
        started.append((stage, ids))
        return "fixture"

    monkeypatch.setattr(agent_dispatch.RunStore, "start", fake_start)
    with TestClient(create_app(home=home)) as client:
        client.post("/api/settings/agent-cli/codex/enable").raise_for_status()
        store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3", reattach=False)
        with store.connect() as db, db:
            db.execute(
                """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                ("exec-batch", "codex", "execution", "demo", agent_dispatch.canonical(directory),
                 json.dumps(["T261226-01", "T261226-02"]), agent_dispatch.timestamp(),
                 "running", "directory", ""),
            )
        store.close()
        project = client.get("/api/projects").json()["projects"][0]
        for stage in ("planning", "execution"):
            body = {"project_id": project["id"], "stage": stage, "agent": "codex", "tasks": ["T261226-02"]}
            preview = client.post("/api/agent-dispatch/preview", json=body)
            assert preview.status_code == 400
            assert "任务仍在运行" in preview.json()["detail"]
            dispatch = client.post("/api/agent-dispatch", json={**body, "accept_directory": True})
            assert dispatch.status_code == 400
            assert "任务仍在运行" in dispatch.json()["detail"]
        body = {"project_id": project["id"], "stage": "planning", "agent": "codex",
                "tasks": ["T261226-01"], "accept_directory": True}
        preview = client.post("/api/agent-dispatch/preview", json=body)
        assert preview.status_code == 200, preview.text
        body["preview_token"] = preview.json()["preview_token"]
        result = client.post("/api/agent-dispatch", json=body)
        assert result.status_code == 200, result.text
        assert started == [("planning", ["T261226-01"])]


def test_agent_stats_exposes_task_items_and_consistent_active_counts(tmp_path, monkeypatch):
    from workbench.tasks import task_dir

    # Keep the inserted pid-less rows "running" instead of letting resume() settle them to unknown.
    monkeypatch.setattr(agent_dispatch.RunStore, "resume", lambda self: None)

    home = tmp_path / "home"
    home.mkdir()
    project = tmp_path / "project"
    cards = task_dir(project)
    cards.mkdir(parents=True)
    t1, t2, t3 = "T261230-01", "T261230-02", "T261230-03"
    for task_id, title, status in ((t1, "任务一", "in-progress"), (t2, "任务二", "queued"),
                                   (t3, "任务三", "in-progress")):
        (cards / f"{task_id}.md").write_text(
            f"---\nid: {task_id}\ntitle: {title}\nstatus: {status}\n---\n\n## 目标\n\n验收\n",
            encoding="utf8",
        )
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    now = agent_dispatch.timestamp()
    with store.connect() as db, db:
        for run_id, ids in (("batch", [t1, t2]), ("single", [t3])):
            db.execute(
                """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (run_id, "codex", "execution", "demo", str(project), json.dumps(ids),
                 now, "running", "directory", ""),
            )
    try:
        with TestClient(create_app(home=home)) as client:
            codex = next(agent for agent in client.get("/api/agent-stats").json()["agents"]
                         if agent["id"] == "codex")
            assert codex["execution"] == 3
            assert codex["active_task_total"] == 3
            assert codex["task_status_counts"] == {"in-progress": 2, "queued": 1}
            assert codex["process_count"] == 2
            runs = {run["id"]: run for run in codex["active_runs"]}
            assert {key: [(item["id"], item["status"]) for item in run["task_items"]]
                    for key, run in runs.items()} == {
                "batch": [(t1, "in-progress"), (t2, "queued")],
                "single": [(t3, "in-progress")],
            }
            assert runs["batch"]["task_items"][0] == {"id": t1, "title": "任务一", "status": "in-progress"}
            assert runs["batch"]["task_items"][1]["title"] == "任务二"
            # task_statuses keeps its original shape for existing callers.
            assert runs["batch"]["task_statuses"][1]["label"] == agent_dispatch.STATUSES["queued"]

            card = cards / f"{t2}.md"
            card.write_text(card.read_text(encoding="utf8").replace("status: queued", "status: in-progress"),
                            encoding="utf8")
            codex = next(agent for agent in client.get("/api/agent-stats").json()["agents"]
                         if agent["id"] == "codex")
            assert codex["task_status_counts"] == {"in-progress": 3}
            runs = {run["id"]: run for run in codex["active_runs"]}
            assert runs["batch"]["task_items"][1]["status"] == "in-progress"
    finally:
        store.close()


def test_active_run_reports_last_output_at_in_api(tmp_path, monkeypatch):
    import os
    from datetime import datetime, timezone

    home = tmp_path / "home"
    home.mkdir()
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    started = "2026-01-02T03:04:05+00:00"
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("run-live", "codex", "execution", "demo", str(tmp_path), json.dumps(["T01"]),
             started, "running", "directory", ""),
        )
    try:
        run = next(row for row in store.active_runs() if row["id"] == "run-live")
        assert run["last_output_at"] == started  # no output yet: fall back to started
        store.append_output("run-live", "[start] codex")
        updated = store.last_output_timestamp("run-live", started)
        assert updated and updated != started
        run = next(row for row in store.active_runs() if row["id"] == "run-live")
        assert run["last_output_at"] == updated
        # A newer output line advances the in-memory timestamp.
        store.last_output_at["run-live"] = "2026-01-02T03:04:09+00:00"
        assert store.last_output_timestamp("run-live", started) == "2026-01-02T03:04:09+00:00"
        # The in-memory write time wins over the log file mtime while the process is attached.
        log_file = store.log_dir / "run-live.log"
        os.utime(log_file, (1_700_000_000, 1_700_000_000))
        assert store.last_output_timestamp("run-live", started) == "2026-01-02T03:04:09+00:00"
        # After a restart without memory state, the .log/.raw mtime is used.
        restarted = agent_dispatch.RunStore(store.file, reattach=False)
        mtime_iso = datetime.fromtimestamp(1_700_000_000, timezone.utc).isoformat(timespec="seconds")
        assert restarted.last_output_timestamp("run-live", started) == mtime_iso
        raw_file = store.log_dir / "run-live.raw"
        raw_file.write_bytes(b"{}\n")
        os.utime(raw_file, (1_700_000_100, 1_700_000_100))
        raw_iso = datetime.fromtimestamp(1_700_000_100, timezone.utc).isoformat(timespec="seconds")
        assert restarted.last_output_timestamp("run-live", started) == raw_iso

        monkeypatch.setattr(agent_dispatch.RunStore, "resume", lambda self: None)
        with TestClient(create_app(home=home)) as client:
            stats = {row["id"]: row for row in client.get("/api/agent-stats").json()["agents"]}
            codex_runs = {row["id"]: row for row in stats["codex"]["active_runs"]}
            assert codex_runs["run-live"]["last_output_at"] == raw_iso
            runs = {row["id"]: row for row in client.get("/api/agent-dispatch/runs").json()["runs"]}
            assert runs["run-live"]["last_output_at"] == raw_iso
    finally:
        store.close()


def test_stop_one_of_two_same_agent_runs(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_dispatch.CLIAdapter, "command",
                        lambda *a: ([sys._base_executable, "-c", "import time; time.sleep(30)"], b""))
    store = agent_dispatch.RunStore(tmp_path / "runs.sqlite3")
    adapter = agent_dispatch.CLIAdapter(agent_cli.Agent(id="codex", name="Codex"), agent_cli.Stage(), "execution")
    decision = {"workspace": None, "session": None, "mode": "directory", "reason": ""}
    processes = []
    try:
        ids = []
        for name in ("A", "B"):
            root = tmp_path / name
            root.mkdir()
            run_id = store.start(adapter, "codex", "execution", name, str(root), [],
                                 decision, "", "", lambda: None, lambda: None)
            ids.append(run_id)
            processes.append(store.processes[run_id][0])
        store.stop(ids[1])
        assert wait_store_result(store, ids[1])["result"] == "stopped"
        assert processes[1].poll() is not None
        assert processes[0].poll() is None
        assert store.get_output(ids[0])["result"] == "running"
        with pytest.raises(ValueError):
            store.stop(ids[1])
    finally:
        for process in processes:
            if process.poll() is None:
                agent_cli.stop_process(process)
        store.close()

def test_token_usage_replay_and_shared(tmp_path):
    from contextlib import closing
    from workbench import token_usage
    from datetime import datetime, timedelta, timezone
    store = agent_dispatch.RunStore(tmp_path / "tokens.sqlite3")
    now = datetime.now(timezone.utc)
    event = {"type": "turn.completed", "usage": {"input_tokens": 264125,
        "cached_input_tokens": 244496, "cache_write_input_tokens": 0,
        "output_tokens": 3251, "reasoning_output_tokens": 22}}
    with closing(store.connect()) as db, db:
        db.execute("""INSERT INTO cli_runs(id,agent,stage,project,cwd,tasks,started,result,mode,reason)
                   VALUES ('r','codex','execution','p','/p','["a","b"]',?,'completed','directory','')""",
                   (now.isoformat(),))
        for _ in range(2):
            token_usage.record(db, "r", 1, 100, "codex", event)
    reopened = agent_dispatch.RunStore(store.file)
    result = token_usage.query(reopened, (now-timedelta(days=1)).isoformat(),
                               (now+timedelta(days=1)).isoformat(), task="a")
    assert result["total"] == 267376
    assert result["shared"] == result["total"]
    assert result["independent"] == 0
    assert result["runs"][0]["tasks"] == ["a", "b"]
