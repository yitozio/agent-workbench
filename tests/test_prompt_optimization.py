import subprocess
from pathlib import Path

from workbench import tasks


def _git(repo, *args):
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True)


def _make_repo(path, *, commit=True, branch="dev"):
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-q")
    _git(path, "config", "user.name", "tester")
    _git(path, "config", "user.email", "tester@example.invalid")
    if commit:
        (path / "README.md").write_text("demo\n", encoding="utf-8")
        _git(path, "add", "README.md")
        _git(path, "commit", "-q", "-m", "init")
        _git(path, "checkout", "-q", "-B", branch)
    return path


def _task(repo, tid="T261226-01", **extra):
    return {
        "id": tid,
        "title": "示例任务",
        "status": "queued",
        "project_name": repo.name,
        "project_path": str(repo),
        "sections": {},
        **extra,
    }


def test_gui_and_cli_modes_and_agent_name(tmp_path):
    repo = _make_repo(tmp_path / "demo", branch="dev")
    t_plan = _task(repo, status="todo")
    t_exec = _task(repo)

    pg = tasks.planner_prompt([{"name": "demo", "path": str(repo)}], [t_plan], mode="gui")
    pc = tasks.planner_prompt([{"name": "demo", "path": str(repo)}], [t_plan], mode="cli", agent_name="Codex")
    assert tasks.PROMPT_PRECEDENCE_RULE in pg
    assert tasks.PROMPT_PRECEDENCE_RULE not in pc
    assert "planner 写 Codex" in pc
    assert "author 写" not in pc
    template_prompt = tasks.planner_prompt([{"name": "demo", "path": str(repo)}], [], mode="cli", agent_name="Codex")
    assert "planner: Codex" in template_prompt and "author: Codex" not in template_prompt
    assert "逐张完成规划并回读确认" in pc
    assert "避免通读历史" in pg and "按需查相关章节/头部决策" in pg

    eg = tasks.executor_prompt([t_exec], mode="gui")
    ec = tasks.executor_prompt([t_exec], mode="cli", agent_name="Antigravity")
    assert tasks.PROMPT_PRECEDENCE_RULE in eg
    assert tasks.PROMPT_PRECEDENCE_RULE not in ec
    assert "executor 写 Antigravity" in ec
    assert "（执行者：Antigravity）" in ec
    assert "继续下一项" not in eg and "全部处理后简要汇总" not in eg
    assert "继续下一项" not in ec and "检查、认领、建树、提交后勿停" in ec
    assert "勿通读历史" in ec
    for prompt in (eg, ec):
        assert "- 需要你做：<无，或逐条给出明确操作指令；需看文件时先概括要点并指明重点位置>" in prompt

    batch_gui = tasks.executor_prompt([t_exec, _task(repo, "T261226-02")], mode="gui")
    batch_cli = tasks.executor_prompt([t_exec, _task(repo, "T261226-02")], mode="cli", agent_name="Codex")
    assert "继续下一项" in batch_gui and "全部处理后简要汇总" in batch_gui
    assert "继续下一项" in batch_cli and "受阻继续其余项" in batch_cli


def test_git_state_conditional_pruning_and_fallback(tmp_path, monkeypatch):
    on_dev = _make_repo(tmp_path / "on-dev", branch="dev")
    on_main = _make_repo(tmp_path / "on-main", branch="main")
    _git(on_main, "branch", "dev")  # dev exists, main is checked out
    no_dev = _make_repo(tmp_path / "no-dev", branch="main")

    # Standard first-round task on dev: bootstrap, off-branch, rework all omitted.
    p_dev = tasks.executor_prompt([_task(on_dev)], mode="cli", agent_name="Antigravity")
    assert "仓库尚无提交时" not in p_dev
    assert "git branch dev <基线>" not in p_dev
    assert "detached HEAD" not in p_dev
    assert "git fetch ." not in p_dev
    assert "-c branch.agent/" not in p_dev
    assert "退回后从最新" not in p_dev

    # Keep the delivery budget plus 300 characters for summary examples and
    # 180 for the report requirements shared across all projects (T261228-24).
    p_dev_gui = tasks.executor_prompt([_task(on_dev)], mode="gui")
    budget = int(3093 * 0.75) + 300 + 180
    assert len(p_dev) <= budget, f"cli prompt too long: {len(p_dev)}"
    assert len(p_dev_gui) <= budget, f"gui prompt too long: {len(p_dev_gui)}"

    # Main directory not on dev: include off-branch ff-only & cleanup commands.
    p_main = tasks.executor_prompt([_task(on_main)], mode="gui")
    assert "git fetch . agent/<任务编号>:dev" in p_main
    assert "-c branch.agent/" in p_main
    assert "git branch dev <基线>" not in p_main

    # Missing dev branch: include bootstrap rules.
    p_nodev = tasks.executor_prompt([_task(no_dev)], mode="gui")
    assert "仓库尚无提交时" in p_nodev
    assert "git branch dev <基线>" in p_nodev
    assert "detached HEAD" in p_nodev

    # Returned / rework task injects rework rule.
    rework = _task(on_dev, returned_from="review")
    assert "退回后从最新 dev" in tasks.executor_prompt([rework], mode="gui")
    with_fb = _task(on_dev, sections={"审核意见": "- 请修正"})
    assert "退回后从最新 dev" in tasks.executor_prompt([with_fb], mode="gui")
    with_deliv = _task(on_dev, review_delivery={"branch": "agent/T261226-01"})
    assert "退回后从最新 dev" in tasks.executor_prompt([with_deliv], mode="gui")

    # Preview empty list includes full rules conservatively.
    preview = tasks.executor_prompt([])
    assert "git branch dev <基线>" in preview
    assert "git fetch . agent/<任务编号>:dev" in preview
    assert "退回后从最新 dev" in preview

    # Probe failure falls back conservatively.
    def broken(*args, **kwargs):
        raise OSError("git unavailable")

    monkeypatch.setattr(tasks.subprocess, "run", broken)
    fallback = tasks.executor_prompt([_task(on_dev)], mode="gui")
    assert "git branch dev <基线>" in fallback
    assert "git fetch . agent/<任务编号>:dev" in fallback

    # Delivery parser compatibility.
    line = f"交付：仓库 {on_dev}，分支 agent/T261226-01，提交 abc1234，基于 dev@1234567"
    parsed = tasks.parse_review_delivery(line)
    assert parsed is not None and parsed["base_branch"] == "dev" and parsed["commit"] == "abc1234"


def test_cli_dispatch_passes_cli_mode_and_agent_name(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from tests.test_workbench import make_sources
    from web.app import create_app
    from workbench import agent_cli

    app_root, repos, _ = make_sources(tmp_path)
    _make_repo(repos / "alpha", branch="dev")
    app = create_app(home=app_root)
    client = TestClient(app)
    alpha = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "透传测试", "status": "todo"}).json()

    # GUI copy endpoint uses mode="gui".
    gui_prompt = client.post("/api/prompts/planner", json={"tasks": [{"project_id": alpha, "task_id": task["id"]}]}).json()["prompt"]
    assert tasks.PROMPT_PRECEDENCE_RULE in gui_prompt

    # Reset task back to todo so CLI dispatch preview can run.
    task_file = Path(task["file"])
    task_file.write_text(task_file.read_text(encoding="utf-8").replace("status: planning", "status: todo"), encoding="utf-8")

    # Capture calls to planner_prompt made by CLI dispatch preview.
    captured = []
    real_planner = tasks.planner_prompt

    def spy_planner(*args, **kwargs):
        captured.append(kwargs)
        return real_planner(*args, **kwargs)

    monkeypatch.setattr("web.app.planner_prompt", spy_planner)
    monkeypatch.setattr(agent_cli, "probe", lambda agent, home=None, timeout=3: {
        "id": agent.id, "found": True, "authentication": "signed_in", "noninteractive": True,
        "model": True, "efforts": ["low", "medium", "high"], "state": "available", "reason": "ok",
    })
    assert client.post("/api/settings/agent-cli/codex/enable").status_code == 200
    resp = client.post("/api/agent-dispatch/preview", json={
        "project_id": alpha, "stage": "planning", "agent": "codex", "tasks": [task["id"]],
    })
    assert resp.status_code == 200, resp.text
    assert captured and captured[-1].get("mode") == "cli" and captured[-1].get("agent_name") == "Codex"
