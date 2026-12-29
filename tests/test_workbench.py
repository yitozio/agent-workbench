import sqlite3
import json
import os
import re
import subprocess
from pathlib import Path
import pytest

from fastapi.testclient import TestClient

from web.app import create_app
from workbench.progress import read_progress
from workbench.projects import Registry
from workbench.tasks import set_field

TASK = """# Task: build-ui

## Goal

做出可用的界面。

## Status

in-progress
Owner: codex

## Remaining

- 写页面
- 加测试
  - 覆盖边界

## Risks / Blockers

- 需要用户确认配色

## Exact Next Step

修改 `web/app.js` 的 render。

## Handoff Log

- 2026-11-25 codex：开始
- 2026-11-26 codex：额度不足
"""

INDEX = """# Progress Index

| Task | Status | Owner | Branch | Scope | File |
|------|--------|-------|--------|-------|------|
| old-task | done | codex | agent/old-task | src/ | progress/old-task.md |
| new-task | blocked | claude-code | agent/new-task | web/ | progress/new-task.md |
| escape | in-progress | x | agent/x | x | ../outside.md |
"""


def snapshot(root):
    # Files only (folder mtimes move when .workbench/ appears); .workbench/ is the workbench's own.
    return sorted((str(path.relative_to(root)), path.stat().st_mtime_ns, path.stat().st_size)
                  for path in root.rglob("*")
                  if ".git" not in path.parts and ".workbench" not in path.parts and path.is_file())


def make_sources(tmp_path):
    repos = tmp_path / "repos"
    work = tmp_path / "work"
    (repos / "alpha").mkdir(parents=True)
    (repos / "alpha" / "PROGRESS.md").write_text(TASK, encoding="utf-8")
    beta = repos / "beta"
    (beta / "progress").mkdir(parents=True)
    (beta / "PROGRESS.md").write_text(INDEX, encoding="utf-8")
    (beta / "progress" / "old-task.md").write_text(TASK.replace("in-progress", "done"), encoding="utf-8")
    (beta / "progress" / "new-task.md").write_text(TASK.replace("build-ui", "new-task"), encoding="utf-8")
    (tmp_path / "outside.md").write_text(TASK, encoding="utf-8")
    (repos / ".hidden").mkdir()
    (repos / "notes.txt").write_text("not a project", encoding="utf-8")
    (work / "240101_论文").mkdir(parents=True)
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", str(repos / "alpha")]
    subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
    subprocess.run([*git, "add", "PROGRESS.md"], check=True)
    subprocess.run([*git, "commit", "-q", "-m", "init"], check=True)
    (repos / "alpha" / "draft.txt").write_text("未提交", encoding="utf-8")
    app_root = tmp_path / "app"
    app_root.mkdir()
    (app_root / "config.json").write_text(json.dumps({"project_sources": [
        {"path": str(repos), "label": "代码仓库"}, {"path": str(work), "label": "论文"},
    ]}), encoding="utf-8")
    return app_root, repos, work


def test_progress_parsing_task_and_index(tmp_path):
    _, repos, _ = make_sources(tmp_path)
    alpha = read_progress(repos / "alpha")
    task = alpha["tasks"][0]
    assert task["task"] == "build-ui" and task["status"] == "in-progress" and task["owner"] == "codex"
    assert task["remaining"] == ["写页面", "加测试；覆盖边界"]
    assert task["next_step"].startswith("修改") and task["last_handoff"].endswith("额度不足")
    assert task["blockers"] == ["需要用户确认配色"]

    beta = read_progress(repos / "beta")
    assert [row["task"] for row in beta["tasks"]] == ["old-task", "new-task", "escape"]
    assert beta["tasks"][1]["status"] == "blocked" and beta["tasks"][1]["goal"] == "做出可用的界面。"
    assert "goal" not in beta["tasks"][2]  # index rows cannot read files outside the project
    assert beta["files"] == ["PROGRESS.md", "progress/old-task.md", "progress/new-task.md"]


def test_registry_board_and_todos_are_read_only(tmp_path):
    app_root, repos, work = make_sources(tmp_path)
    before = snapshot(repos), snapshot(work)
    client = TestClient(create_app(home=app_root))

    projects = client.get("/api/projects").json()["projects"]
    assert sorted((p["name"], p["source"], p["status"]) for p in projects) == [
        ("240101_论文", "论文", "dormant"), ("alpha", "代码仓库", "dormant"), ("beta", "代码仓库", "dormant")]
    ids = {p["name"]: p["id"] for p in projects}
    assert client.get("/api/board").json()["projects"] == []

    changed = client.post("/api/projects", json={"ids": [ids["alpha"], ids["beta"]], "status": "active"})
    assert changed.is_success
    assert client.post("/api/projects", json={"ids": [ids["alpha"]], "note": " 重点 "}).is_success
    assert client.post("/api/projects", json={"ids": [ids["alpha"]], "status": "deleted"}).status_code == 400
    assert client.post("/api/projects", json={"ids": ["nope"], "status": "active"}).status_code == 404

    todo = client.post(f"/api/projects/{ids['alpha']}/todos", json={"title": " 修复登录 "}).json()
    assert todo["title"] == "修复登录" and todo["status"] == "open"
    assert client.post(f"/api/projects/{ids['alpha']}/todos", json={"title": "  "}).status_code == 400
    second = client.post(f"/api/projects/{ids['beta']}/todos", json={"title": "整理"}).json()
    done = client.patch(f"/api/project-todos/{second['id']}", json={"status": "done"}).json()
    assert done["status"] == "done" and done["done_at"]

    cards = {card["name"]: card for card in client.get("/api/board").json()["projects"]}
    assert set(cards) == {"alpha", "beta"}
    alpha = cards["alpha"]
    assert alpha["note"] == "重点" and alpha["featured"]["task"] == "build-ui"
    assert alpha["git"]["branch"] == "main" and alpha["git"]["changes"] == 1
    assert alpha["git"]["last_commit"] == "init"
    assert [t["title"] for t in alpha["todos"]] == ["修复登录"]
    assert cards["beta"]["git"] is None and cards["beta"]["featured"]["task"] == "new-task"

    open_todos = client.get("/api/project-todos?status=open").json()["todos"]
    assert [(t["title"], t["project_name"]) for t in open_todos] == [("修复登录", "alpha")]
    assert client.delete(f"/api/project-todos/{todo['id']}").json() == {"ok": True}
    assert client.delete(f"/api/project-todos/{todo['id']}").status_code == 404

    (work / "240101_论文").rename(work / "240101_论文_改名")
    client.post("/api/projects/rescan")
    names = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    assert names["240101_论文"]["missing"] == 1 and names["240101_论文_改名"]["missing"] == 0
    (work / "240101_论文_改名").rename(work / "240101_论文")
    note = repos / "alpha" / ".workbench" / "note.md"
    assert note.read_text(encoding="utf-8") == "重点\n"
    assert "- [x] 整理 <!-- id:" in (repos / "beta" / ".workbench" / "todos.md").read_text(encoding="utf-8")
    assert snapshot(repos) == before[0] and snapshot(work) == before[1]
    assert not any(name.endswith(".lock") for name in os.listdir(repos / "alpha" / ".git"))


@pytest.mark.parametrize("name,source,expected", [
    ("README.md", "# 项目\n\n首段含 **加粗** 和 [链接](https://example.org)。\n续行\n\n第二段", "首段含 加粗 和 链接。 续行"),
    ("README.md", "# 项目\n\n## 使用\n", ""),
    ("readme.md", "# 项目\n\n[![Build](badge.svg)](build)\n<!--注释-->\n> 引用\n可显示的段落", "可显示的段落"),
    (None, "", ""),
    ("Readme", "# 项目\n\n" + "长" * 130, "长" * 130),
])
def test_board_readme_description(tmp_path, name, source, expected):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    if name:
        (repos / "alpha" / name).write_text(source, encoding="utf-8")
    alpha = next(row for row in client.get("/api/projects").json()["projects"] if row["name"] == "alpha")
    assert client.post("/api/projects", json={"ids": [alpha["id"]], "status": "active", "note": "项目备注"}).is_success
    card = client.get("/api/board").json()["projects"][0]
    assert card["description"] == expected[:120]
    assert card["description_full"] == expected


def test_done_todos_stay_on_board_and_can_reopen_with_notes(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    alpha = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    assert client.post("/api/projects", json={"ids": [alpha], "status": "active"}).is_success
    todo = client.post(f"/api/projects/{alpha}/todos", json={"title": "自己写周报"}).json()

    done = client.patch(f"/api/project-todos/{todo['id']}", json={"status": "done"}).json()
    assert done["status"] == "done" and done["done_at"]
    card = client.get("/api/board").json()["projects"][0]
    assert [(t["title"], t["status"]) for t in card["todos"]] == [("自己写周报", "done")]

    edited = client.patch(f"/api/project-todos/{todo['id']}", json={"title": "写周报", "notes": " 加上数据 "}).json()
    assert edited["title"] == "写周报" and edited["notes"] == "加上数据" and edited["status"] == "done"
    reopened = client.patch(f"/api/project-todos/{todo['id']}", json={"status": "open"}).json()
    assert reopened["status"] == "open" and reopened["done_at"] is None and reopened["notes"] == "加上数据"


def test_invalid_project_sources_reported(tmp_path):
    (tmp_path / "config.json").write_text(json.dumps({"project_sources": [{"label": "x"}]}), encoding="utf-8")
    try:
        create_app(home=tmp_path)
    except ValueError as error:
        assert "project_sources" in str(error)
    else:
        raise AssertionError("expected ValueError")


def test_page_watch_exits_after_last_page_closes():
    from web.app import PageWatch

    now = [0.0]
    exits = []
    watch = PageWatch(lambda: exits.append(now[0]), clock=lambda: now[0])
    assert not watch.check()  # nothing opened yet: never exit on its own
    watch.beat("a")
    watch.beat("b")
    watch.close("a")
    now[0] = 30
    assert not watch.check()
    watch.close("b")  # e.g. a refresh: close then a new page beats within the grace period
    now[0] = 31
    assert not watch.check()
    now[0] = 50
    assert not watch.check()
    watch.beat("c")
    now[0] = 50
    assert not watch.check() and not exits
    watch.close("c")
    now[0] = 649
    assert not watch.check()
    now[0] = 650
    assert watch.check() and exits == [650]
    assert not watch.check() and exits == [650]


def test_page_watch_reports_silent_pages_without_exiting(caplog):
    import logging
    from web.app import PageWatch

    now = [0.0]
    exits = []
    watch = PageWatch(lambda: exits.append(True), clock=lambda: now[0])
    watch.beat("frozen")
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        now[0] = 181
        assert not watch.check()
        now[0] = 600
        assert not watch.check()
    assert not exits
    console = [r.getMessage() for r in caplog.records if r.name == "uvicorn.error"]
    assert sum("网页 frozen 暂无心跳，继续运行" in message for message in console) == 1


def test_auto_exit_disabled_still_allows_explicit_exit(tmp_path, caplog):
    import logging
    import re

    exits = []
    (tmp_path / "config.json").write_text('{"auto_exit": false}', encoding="utf-8")
    client = TestClient(create_app(home=tmp_path, on_exit=lambda: exits.append(True)))
    assert client.post("/api/pages/tab/beat").json()["auto_exit"] is False
    assert client.post("/api/pages/tab/close").json() == {"ok": True}
    assert not exits
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        assert client.post("/api/exit").json() == {"ok": True}
    assert exits == [True]
    assert re.search(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} 用户点击退出", caplog.text)


def test_open_folder_commands(tmp_path):
    import pytest
    from workbench.projects import open_folder

    calls = []
    run = lambda command, **_: calls.append(command)
    open_folder(tmp_path, "code", run=run, which=lambda _: r"C:\bin\code.cmd")
    open_folder(tmp_path, "explorer", run=run)
    assert calls == [[r"C:\bin\code.cmd", str(tmp_path)], ["explorer.exe", str(tmp_path)]]
    with pytest.raises(ValueError, match="VS Code"):
        open_folder(tmp_path, "code", run=run, which=lambda _: None)
    with pytest.raises(ValueError, match="目录不存在"):
        open_folder(tmp_path / "gone", "explorer", run=run)


def test_open_code_normalizes_path_and_environment(tmp_path, monkeypatch):
    from workbench.projects import open_folder

    venv = tmp_path / ".venv"
    bin_dir = tmp_path / "git"
    nested = tmp_path / "nested"
    nested.mkdir()
    dirty = {"VIRTUAL_ENV": str(venv), "UV_RUN_RECURSION_DEPTH": "1",
             "PYTHONHOME": "x", "PYTHONPATH": "x", "PYTHONIOENCODING": "utf-8",
             "GIT_DIR": "wrong", "GIT_WORK_TREE": "wrong"}
    for key, value in dirty.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setenv("PATH", os.pathsep.join([str(venv / "Scripts"), str(bin_dir)]))
    calls = []
    open_folder(nested / "..", "code", which=lambda _: "code",
                run=lambda command, **options: calls.append((command, options)))
    command, options = calls[0]
    assert command == ["code", str(tmp_path.resolve())]
    assert not dirty.keys() & options["env"].keys()
    assert options["env"]["PATH"] == str(bin_dir)


def test_open_review_checkout(tmp_path, monkeypatch):
    import subprocess

    from workbench.tasks import executor_prompt, parse_review_checkout

    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    alpha = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "验收测试"}).json()
    ref = {"project_id": alpha, "task_id": task["id"]}
    path = repos / "alpha" / ".workbench" / "tasks" / f"{task['id']}.md"
    text = path.read_text(encoding="utf-8").replace("status: draft", "status: review")
    directory = repos / "alpha"
    outside = repos / "beta"
    for repo in (directory, outside):
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
    def record(location):
        return f"交付：仓库 {location}，分支 agent/{task['id']}，提交 0123abc，基于 main@0123abc"
    def write(record_text):
        path.write_text(text.replace("## 执行记录", "## 执行记录\n\n- " + record_text), encoding="utf-8")
    assert parse_review_checkout("验收：分支 short") is None
    opened = []
    monkeypatch.setattr("web.app.open_folder", lambda path, app: opened.append((path, app)))
    write("验收：分支 one，提交 0123abc，目录 " + str(directory) + "，原分支 main")
    assert client.post("/api/tasks/open-review", json=ref).status_code == 400  # legacy worktree record
    write(record(outside))
    assert client.post("/api/tasks/open-review", json=ref).status_code == 400
    assert opened == []
    write(record(directory))
    assert client.post("/api/tasks/open-review", json=ref).status_code == 200
    assert opened == [(directory.resolve(), "code")]
    prompt = executor_prompt([])
    assert "merge --ff-only" in prompt
    assert "交付：仓库 <项目主目录>，分支 agent/<任务编号>" in prompt


def test_open_task_path_resolution(tmp_path, monkeypatch):
    from workbench.tasks import executor_prompt

    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    alpha = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "路径测试"}).json()
    root = repos / "alpha"
    worktree = root / ".worktrees" / task["id"]
    (worktree / "docs").mkdir(parents=True)
    (worktree / "docs" / "思路.md").write_text("x", encoding="utf-8")
    (root / "docs").mkdir(exist_ok=True)
    (root / "docs" / "根.md").write_text("x", encoding="utf-8")
    (root / "docs" / "merged.md").write_text("x", encoding="utf-8")
    (root / "run.ps1").write_text("x", encoding="utf-8")
    opened = []
    monkeypatch.setattr("web.app.open_path", lambda path, **_: opened.append(Path(path)) or "file")

    def post(path, base=""):
        return client.post("/api/tasks/open-path", json={"project_id": alpha, "task_id": task["id"],
                                                         "path": path, "base": base})

    # A folder written earlier on the same line is tried first.
    assert post("docs/思路.md", str(worktree)).status_code == 200
    assert opened[-1] == (worktree / "docs" / "思路.md").resolve()
    # Without a prefix, the task's worktree comes before the project root ...
    assert post("docs/思路.md").status_code == 200
    assert opened[-1] == (worktree / "docs" / "思路.md").resolve()
    # ... and files only in the root are found there; absolute paths work as written.
    assert post("docs\\根.md").json()["path"] == str((root / "docs" / "根.md").resolve())
    assert post(str(root / "docs")).status_code == 200 and opened[-1] == (root / "docs").resolve()
    # A finished task's worktree is gone: fall back to the same path under the project root.
    gone = root / ".worktrees" / "T261201-01" / "docs" / "merged.md"
    assert post(str(gone)).status_code == 200 and opened[-1] == (root / "docs" / "merged.md").resolve()
    assert post("docs/merged.md", str(root / ".worktrees" / "T261201-01")).status_code == 200
    # Outside the project, missing files and parent references are refused.
    outside = repos / "beta"
    reply = post(str(outside))
    assert reply.status_code == 400 and reply.json()["detail"] == "只能打开项目目录内的文件"
    assert post("../beta/README.md").json()["detail"] == "只能打开项目目录内的文件"
    reply = post("docs/没有.md")
    assert reply.status_code == 400 and reply.json()["detail"] == "找不到 docs/没有.md"
    count = len(opened)
    assert post("docs/思路.md", str(outside)).status_code == 200 and len(opened) == count + 1
    assert "用反引号包起来" in executor_prompt([])


def test_bare_task_path_resolution(tmp_path, monkeypatch):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    alpha = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "bare paths"}).json()
    root = repos / "alpha"
    delivery = root / "delivery"
    delivery.mkdir()
    csv = delivery / "audit.csv"
    csv.write_text("result,PASS", encoding="utf-8")
    (delivery / "audit.py").touch()
    opened = []
    monkeypatch.setattr("web.app.open_path", lambda path, **_: opened.append(path) or "file")

    def resolve(name, base="", route="resolve-path"):
        return client.post(f"/api/tasks/{route}", json={"project_id": alpha, "task_id": task["id"],
                                                      "path": name, "base": base})

    assert resolve("audit.csv").json()["path"] == str(csv.resolve())
    (root / "audit.csv").touch()
    assert resolve("audit.csv").status_code == 400
    assert resolve("audit.csv", "delivery").json()["path"] == str(csv.resolve())
    assert resolve("audit.csv", "delivery", "open-path").json()["path"] == str(csv.resolve())
    assert opened == [csv.resolve()]
    assert opened[0].read_text(encoding="utf-8") == "result,PASS"
    assert resolve("audit.py").json()["path"] == str((delivery / "audit.py").resolve())
    assert resolve("missing.csv").status_code == 400
    assert resolve("../beta/audit.csv").status_code == 400


def test_open_path_selects_runnable_files(tmp_path):
    from workbench.projects import open_path

    runs, starts = [], []
    script, document = tmp_path / "start.ps1", tmp_path / "说明.md"
    script.write_text("x", encoding="utf-8")
    document.write_text("x", encoding="utf-8")
    run = lambda command, **options: runs.append(command)
    assert open_path(script, run=run, start=starts.append) == "selected"
    assert runs == [["explorer.exe", "/select,", str(script)]] and starts == []
    assert open_path(document, run=run, start=starts.append) == "file"
    assert starts == [str(document)]
    assert open_path(tmp_path, run=run, start=starts.append) == "folder"
    assert runs[-1] == ["explorer.exe", str(tmp_path)]
    with pytest.raises(ValueError, match="找不到"):
        open_path(tmp_path / "missing.txt", run=run, start=starts.append)


def test_file_manager_settings_update_open_routes_without_restart(tmp_path, monkeypatch):
    from functools import partial
    from workbench.projects import open_folder, open_path

    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(item for item in client.get("/api/projects").json()["projects"] if item["name"] == "alpha")
    project_url = f"/api/projects/{project['id']}"
    created = client.post(project_url + "/tasks", json={"title": "打开目录测试"}).json()
    destination = repos / "alpha" / "A & B"
    destination.mkdir()
    script = destination / "launch.ps1"
    script.touch()
    executable = tmp_path / "File Manager.exe"
    executable.touch()

    calls = []
    def run(command, **options):
        assert not options.get("shell")
        calls.append(command)

    monkeypatch.setattr("web.app.open_folder", partial(open_folder, run=run))
    monkeypatch.setattr("web.app.open_path", partial(open_path, run=run, start=lambda _: pytest.fail("Script started")))
    monkeypatch.setattr("web.app.file_manager_candidates", lambda: [{"name": "OneCommander", "path": str(executable)}])
    settings = "/api/settings/file-manager"
    assert client.get(settings).json() == {"path": "", "args": "", "candidates": [
        {"name": "OneCommander", "path": str(executable)}]}
    assert client.post(project_url + "/open", json={"app": "explorer"}).is_success
    assert calls.pop() == ["explorer.exe", str(repos / "alpha")]

    for invalid in ("manager.exe", str(tmp_path / "missing.exe"), str(tmp_path), str(script)):
        response = client.put(settings, json={"path": invalid})
        assert response.status_code == 400 and "文件管理器" in response.json()["detail"]
    assert client.put(settings, json={"path": str(executable), "args": '"oops'}).status_code == 400
    assert client.put(settings, json={"path": str(executable)}, headers={"Origin": "https://example.test"}).status_code == 403

    template = r'--profile "C:\My Profiles\one" --folder="{path}"'
    assert client.put(settings, json={"path": f'"{executable}"', "args": template}).is_success
    assert client.get(settings).json()["args"] == template
    config = json.loads((app_root / "config.json").read_text(encoding="utf-8"))
    assert config["file_manager"] == {"path": str(executable), "args": template}
    assert config["project_sources"]

    assert client.post(project_url + "/open", json={"app": "explorer"}).is_success
    assert client.post("/api/logs/open").is_success
    response = client.post("/api/tasks/open-path", json={
        "project_id": project["id"], "task_id": created["id"], "path": str(script),
    })
    assert response.is_success and response.json()["opened"] == "folder"
    assert all(command[:3] == [str(executable), "--profile", r"C:\My Profiles\one"] for command in calls)
    assert calls[0][3] == f"--folder={repos / 'alpha'}"
    assert calls[-1][3] == f"--folder={destination}"

    assert client.put(settings, json={"path": str(executable)}).is_success
    assert client.post(project_url + "/open", json={"app": "explorer"}).is_success
    assert calls[-1] == [str(executable), str(repos / "alpha")]
    executable.unlink()
    response = client.post("/api/logs/open")
    assert response.status_code == 400 and "重新配置" in response.json()["detail"]
    assert client.put(settings, json={"path": "", "args": template}).json()["args"] == ""
    assert client.post(project_url + "/open", json={"app": "explorer"}).is_success
    assert calls[-1] == ["explorer.exe", str(repos / "alpha")]


def test_agent_task_handoff_through_files(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    alpha = ids["alpha"]

    planner = client.post("/api/agents", json={"name": "规划 A", "role": "planner", "tool": "claude",
                                                "scope": [alpha]}).json()
    executor = client.post("/api/agents", json={"name": "执行 B", "role": "executor", "tool": "codex"}).json()
    assert client.post("/api/agents", json={"name": "规划 A", "role": "planner", "tool": "codex"}).status_code == 400
    assert planner["scope"] == [alpha] and executor["scope"] == []

    # Prompts are role-free: whichever AI the person pastes them into plays the part.
    prompt = client.post("/api/prompts/planner", json={"project_ids": [alpha]}).json()["prompt"]
    assert str(repos / "alpha") in prompt and "设 status: draft" in prompt and "planner 写规划者名称" in prompt
    assert "author 写" not in prompt
    assert "规划 A" not in prompt
    assert "![](assets/…)" in prompt

    todo = client.post(f"/api/projects/{alpha}/todos", json={"title": "整理目录"}).json()
    task = client.post(f"/api/projects/{alpha}/tasks", json={
        "title": "整理目录", "goal": "目录清晰", "criteria": "测试通过", "from_todo": todo["id"]}).json()
    assert task["status"] == "todo" and task["sections"]["目标"] == "目录清晰"
    assert client.get("/api/project-todos").json()["todos"] == []
    second = client.post(f"/api/projects/{alpha}/tasks", json={"title": "写文档"}).json()
    assert task["id"].endswith("-01") and second["id"].endswith("-02")
    assert (repos / "alpha" / ".workbench" / "tasks" / f"{task['id']}.md").is_file()

    ref = {"project_id": alpha, "task_id": task["id"]}
    early = client.post("/api/prompts/executor", json={"agent_id": executor["id"], "tasks": [ref]})
    assert early.status_code == 400 and "待执行" in early.json()["detail"]
    assert client.post("/api/tasks/action", json={**ref, "action": "accept"}).status_code == 400
    approved = client.post("/api/tasks/action", json={**ref, "action": "approve"}).json()
    assert approved["status"] == "approved"
    dispatch = client.post("/api/prompts/executor", json={"agent_id": executor["id"], "tasks": [ref]}).json()
    prompt = dispatch["prompt"]
    assert dispatch["dispatched_count"] == 1 and "queued 任务" in prompt
    assert "![](assets/" in prompt
    assert dispatch["tasks"][0]["status"] == "queued" and dispatch["tasks"][0]["dispatched"].endswith("+08:00")
    repeated = client.post("/api/prompts/executor", json={"tasks": [ref]}).json()
    assert repeated["dispatched_count"] == 0 and repeated["tasks"][0]["dispatched"] == dispatch["tasks"][0]["dispatched"]
    assert client.post("/api/tasks/action", json={**ref, "action": "withdraw"}).status_code == 400
    assert client.post("/api/tasks/action", json={**ref, "action": "dispatch"}).status_code == 400
    withdrawn = client.post("/api/tasks/action", json={**ref, "action": "undispatch"}).json()
    assert withdrawn["status"] == "approved" and not withdrawn["dispatched"]
    invalid = client.post("/api/prompts/executor", json={"tasks": [ref, {"project_id": alpha, "task_id": second["id"]}]})
    assert invalid.status_code == 400
    assert client.post("/api/tasks/action", json={**ref, "action": "dispatch"}).json()["status"] == "queued"
    assert task["id"] in prompt and str(repos / "alpha" / ".workbench" / "tasks") in prompt and "review" in prompt

    # The executor edits the file in its own app; the workbench only reads it back.
    path = repos / "alpha" / ".workbench" / "tasks" / f"{task['id']}.md"
    path.write_text(path.read_text(encoding="utf-8").replace("status: queued", "status: review"), encoding="utf-8")
    rejected = client.post("/api/tasks/action", json={**ref, "action": "reject", "feedback": "缺少测试\n请补充"}).json()
    assert rejected["status"] == "todo" and "缺少测试\n  请补充" in rejected["sections"]["审核意见"]
    planning = client.post("/api/prompts/planner", json={"project_ids": [alpha]}).json()
    assert [row["id"] for row in planning["tasks"]] == [task["id"]]
    assert "缺少测试\n  请补充" in planning["tasks"][0]["sections"]["审核意见"]
    assert task["id"] in planning["prompt"] and "先读执行记录和退回意见" in planning["prompt"]
    assert "## 执行记录" in path.read_text(encoding="utf-8")
    assert client.post("/api/tasks/action", json={**ref, "action": "unplan"}).status_code == 200
    client.post("/api/tasks/action", json={**ref, "action": "approve"})
    path.write_text(path.read_text(encoding="utf-8").replace("status: approved", "status: review"), encoding="utf-8")
    assert client.post("/api/tasks/action", json={**ref, "action": "accept"}).json()["status"] == "done"

    listed = client.get("/api/tasks").json()["tasks"]
    assert [(t["id"], t["status"]) for t in listed] == [(task["id"], "done"), (second["id"], "draft")]
    assert client.post("/api/tasks/action", json={"project_id": alpha, "task_id": "../x", "action": "approve"}).status_code == 400
    client.post("/api/projects", json={"ids": [alpha], "status": "active"})
    card = client.get("/api/board").json()["projects"][0]
    assert [t["id"] for t in card["tasks"]] == [task["id"], second["id"]]
    assert client.delete(f"/api/agents/{planner['id']}").json() == {"ok": True}


def test_report_rules_across_projects_and_redispatch(tmp_path):
    from workbench.tasks import executor_prompt, planner_prompt, REPORT_RULES

    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    projects = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    for name, title in [("alpha", "编写测量报告"), ("beta", "修订分析报告"), ("beta", "整理目录")]:
        project = projects[name]
        task = client.post(f"/api/projects/{project['id']}/tasks", json={
            "title": title, "notes": "原始要求 ![](assets/example.png)",
        }).json()
        ref = {"project_id": project["id"], "task_id": task["id"]}
        path = Path(task["file"])
        original = path.read_text(encoding="utf-8")
        for returned in (False, True):
            planning = client.post("/api/prompts/planner", json={"project_ids": [project["id"]]}).json()
            assert REPORT_RULES in planning["prompt"]
            path.write_text(path.read_text(encoding="utf-8").replace("status: planning", "status: draft"), encoding="utf-8")
            assert client.post("/api/tasks/action", json={**ref, "action": "approve"}).is_success
            dispatch = client.post("/api/prompts/executor", json={"tasks": [ref]}).json()
            assert REPORT_RULES in dispatch["prompt"]
            assert task["id"] in dispatch["prompt"]
            assert REPORT_RULES in executor_prompt(dispatch["tasks"], mode="cli")
            assert REPORT_RULES in planner_prompt([project], dispatch["tasks"], mode="cli")
            assert "普通任务无需额外生成报告" in dispatch["prompt"]
            current = path.read_text(encoding="utf-8")
            assert "原始要求 ![](assets/example.png)" in current
            if returned:
                assert "补充限制与证据" in current
            else:
                path.write_text(current.replace("status: queued", "status: review"), encoding="utf-8")
                assert client.post("/api/tasks/action", json={**ref, "action": "reject", "feedback": "补充限制与证据"}).is_success
        assert "原始要求 ![](assets/example.png)" in original


def test_planner_prompt_can_be_limited_to_selected_tasks(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    projects = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}

    def create(project, title, status="todo"):
        project_id = projects[project]
        body = client.post(f"/api/projects/{project_id}/tasks", json={"title": title, "status": status}).json()
        return {"project_id": project_id, "task_id": body["id"]}

    first = create("alpha", "选中甲")
    second = create("beta", "选中乙")
    create("alpha", "未选中任务")
    draft = create("beta", "未批准的草稿", "draft")

    project_only = client.post("/api/prompts/planner", json={"tasks": [], "project_ids": [projects["alpha"]]})
    assert project_only.status_code == 200
    assert project_only.json()["tasks"] == []
    assert "alpha" in project_only.json()["prompt"]
    assert "选中甲" not in project_only.json()["prompt"]

    result = client.post("/api/prompts/planner", json={"tasks": [second, first, first]})
    assert result.status_code == 200
    body = result.json()
    assert body["planning_count"] == 2
    assert all(t["status"] == "planning" and t["dispatched"] and not t["editable"] for t in body["tasks"])
    assert [(t["id"], t["title"]) for t in body["tasks"]] == [(second["task_id"], "选中乙"), (first["task_id"], "选中甲")]
    assert "只处理下列状态相符的任务" in body["prompt"]
    assert "选中甲" in body["prompt"] and "选中乙" in body["prompt"] and "未选中任务" not in body["prompt"]

    blocked = create("alpha", "阻塞复核", "draft")
    blocked_path = next(Path(t["file"]) for t in client.get("/api/tasks").json()["tasks"] if t["id"] == blocked["task_id"] and t["project_id"] == blocked["project_id"])
    blocked_path.write_text(blocked_path.read_text(encoding="utf-8").replace("status: draft", "status: blocked"), encoding="utf-8")
    mixed = client.post("/api/prompts/planner", json={"tasks": [first, draft, blocked]})
    assert mixed.status_code == 200
    assert "复核并完善" in mixed.json()["prompt"] and "待规划（todo）" in mixed.json()["prompt"]
    assert [t["status"] for t in mixed.json()["tasks"]] == ["planning", "blocked", "draft"]
    assert mixed.json()["planning_count"] == 0
    assert mixed.json()["tasks"][0]["dispatched"] == body["tasks"][1]["dispatched"]
    assert "选中甲" in mixed.json()["prompt"]
    assert client.post("/api/tasks/edit", json={**first, "title": "不能直接编辑"}).status_code == 400
    withdrawn = client.post("/api/tasks/action", json={**first, "action": "unplan"}).json()
    assert withdrawn["status"] == "todo" and not withdrawn["dispatched"]
    assert client.post("/api/tasks/action", json={**second, "action": "close"}).json()["status"] == "closed"
    assert client.post("/api/tasks/action", json={**draft, "action": "approve"}).status_code == 200
    invalid = client.post("/api/prompts/planner", json={"tasks": [first, draft]})
    assert invalid.status_code == 400 and draft["task_id"] in invalid.json()["detail"]
    assert client.post("/api/prompts/planner", json={"tasks": []}).status_code == 400


def test_planning_restores_task_file_when_prompt_generation_fails(tmp_path, monkeypatch):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    tasks = [client.post(f"/api/projects/{project['id']}/tasks", json={"title": title, "status": "todo"}).json()
             for title in ("甲", "乙")]
    originals = {Path(task["file"]): Path(task["file"]).read_bytes() for task in tasks}

    def fail(projects, entries, **kwargs):
        assert all(entry["status"] == "planning" for entry in entries)
        raise ValueError("生成失败")

    monkeypatch.setattr("web.app.planner_prompt", fail)
    response = client.post("/api/prompts/planner", json={
        "tasks": [{"project_id": project["id"], "task_id": task["id"]} for task in tasks]})
    assert response.status_code == 400 and response.json()["detail"] == "生成失败"
    assert all(path.read_bytes() == original for path, original in originals.items())


@pytest.mark.parametrize("close_sources", [False, True])
def test_merge_tasks_keeps_source_requirements(tmp_path, close_sources):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}["alpha"]
    url = f"/api/projects/{project}/tasks"
    first = client.post(url, json={"title": "第一项", "goal": "原目标一", "depends": "T000000-01",
                                  "status": "todo"}).json()
    second = client.post(url, json={"title": "第二项", "criteria": "原标准二",
                                   "depends": first["id"] + ", T000000-01 T000000-02"}).json()
    third = client.post(url, json={"title": "第三项", "notes": "原说明三",
                                  "depends": second["id"] + "、T000000-02"}).json()
    outside = client.post(url, json={"title": "其它任务", "depends": first["id"]}).json()
    sources = [first, second, third]
    record = Path(first["file"])
    record.write_text(record.read_text(encoding="utf-8").replace("## 执行记录", "## 执行记录\n\n保密旧记录"),
                      encoding="utf-8")
    response = client.post("/api/tasks/merge", json={"project_id": project, "title": "重新规划",
                           "task_ids": [source["id"] for source in sources], "close_sources": close_sources})
    assert response.status_code == 200, response.text
    merged = response.json()
    assert merged["title"] == "重新规划" and merged["status"] == "todo"
    assert merged["depends"] == "T000000-01, T000000-02"
    for source, content in zip(sources, ("原目标一", "原标准二", "原说明三"), strict=True):
        assert f"- {source['id']} · {source['title']}" in merged["sections"]["目标"]
        assert f"### {source['id']} {source['title']}" in merged["sections"]["说明"]
        assert content in merged["sections"]["说明"]
    assert "保密旧记录" not in str(merged["sections"])
    tasks = {task["id"]: task for task in client.get("/api/tasks", params={"project": project}).json()["tasks"]}
    assert len(tasks) == 5
    assert tasks[outside["id"]]["depends"] == first["id"]
    for source in sources:
        assert tasks[source["id"]]["status"] == ("closed" if close_sources else source["status"])


def test_merge_tasks_rejects_invalid_sources(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    projects = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    alpha = projects["alpha"]
    url = f"/api/projects/{alpha}/tasks"
    first = client.post(url, json={"title": "第一项"}).json()["id"]
    second = client.post(url, json={"title": "第二项"}).json()["id"]
    other_url = f"/api/projects/{projects['beta']}/tasks"
    for _ in range(3):
        other = client.post(other_url, json={"title": "另一项目"}).json()["id"]
    client.post("/api/tasks/action", json={"project_id": alpha, "task_id": second, "action": "approve"})
    for ids in ([first], [first, first], [first, second], [first, other]):
        response = client.post("/api/tasks/merge", json={"project_id": alpha, "task_ids": ids, "title": "重新规划"})
        assert response.status_code == 400, response.text
    assert len(client.get("/api/tasks", params={"project": alpha}).json()["tasks"]) == 2


def test_draft_tasks_can_be_edited_and_closed(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    alpha = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}["alpha"]
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "旧标题", "goal": "旧目标", "notes": "保留"}).json()
    ref = {"project_id": alpha, "task_id": task["id"]}

    edited = client.post("/api/tasks/edit", json={**ref, "title": " 新标题 ", "goal": "第一行\n第二行",
                                                  "criteria": "测试通过", "depends": "T000000-01", "notes": "保留"}).json()
    assert edited["title"] == "新标题" and edited["status"] == "draft" and edited["depends"] == "T000000-01"
    assert edited["sections"]["目标"] == "第一行\n第二行" and edited["sections"]["完成标准"] == "测试通过"
    assert edited["sections"]["说明"] == "保留" and "## 执行记录" in open(edited["file"], encoding="utf-8").read()
    assert edited["editable"] is True

    rejected = client.post("/api/tasks/action", json={**ref, "action": "reject"}).json()
    assert rejected["status"] == "todo" and rejected["sections"]["审核意见"] == ""
    approved = client.post("/api/tasks/action", json={**ref, "action": "approve"}).json()
    assert approved["editable"] is False
    locked = client.post("/api/tasks/edit", json={**ref, "title": "再改"})
    assert locked.status_code == 400 and "待执行" in locked.json()["detail"]
    assert client.post("/api/tasks/action", json={**ref, "action": "dispatch"}).json()["status"] == "queued"
    closed = client.post("/api/tasks/action", json={**ref, "action": "close"}).json()
    assert closed["status"] == "closed"
    assert client.post("/api/tasks/action", json={**ref, "action": "approve"}).status_code == 400
    reopened = client.post("/api/tasks/action", json={**ref, "action": "reopen", "feedback": "还要做"}).json()
    assert reopened["status"] == "draft" and "还要做" in reopened["sections"]["审核意见"]


def test_todo_to_planner_to_executor_summaries(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    planner = client.post("/api/agents", json={"name": "A", "role": "planner", "tool": "claude"}).json()
    executor = client.post("/api/agents", json={"name": "B", "role": "executor", "tool": "codex"}).json()
    assert client.post("/api/prompts/planner", json={"agent_id": planner["id"]}).status_code == 400

    converted = []
    for name, title in (("alpha", "加导出"), ("beta", "修首页")):
        todo = client.post(f"/api/projects/{ids[name]}/todos", json={"title": title}).json()
        converted.append(client.post(f"/api/projects/{ids[name]}/tasks", json={"title": title, "from_todo": todo["id"]}).json())
    assert [task["status"] for task in converted] == ["todo", "todo"]

    result = client.post("/api/prompts/planner", json={"agent_id": planner["id"]}).json()
    prompt = result["prompt"]
    assert [task["id"] for task in result["tasks"]] == [task["id"] for task in converted]
    for name in ("alpha", "beta"):
        assert str(repos / name / ".workbench" / "tasks") in prompt
    assert "加导出" in prompt and "修首页" in prompt and "待规划（todo）或规划中（planning）" in prompt
    assert ".worktrees" not in prompt and "git worktree remove" not in prompt

    # The planner fills in the first task in its own app.
    path = repos / "alpha" / ".workbench" / "tasks" / f"{converted[0]['id']}.md"
    path.write_text(path.read_text(encoding="utf-8").replace("status: planning", "status: draft"), encoding="utf-8")
    ref = {"project_id": ids["alpha"], "task_id": converted[0]["id"]}
    client.post("/api/tasks/action", json={**ref, "action": "approve"})
    assert client.post("/api/tasks/action", json={"project_id": ids["beta"], "task_id": converted[1]["id"],
                                                 "action": "unplan"}).status_code == 200
    edited = client.post("/api/tasks/edit", json={"project_id": ids["beta"], "task_id": converted[1]["id"],
                                                  "title": "修首页标题"})
    assert edited.status_code == 400

    result = client.post("/api/prompts/executor", json={}).json()
    assert "执行 B" not in result["prompt"] and "executor 写你的名称" in result["prompt"]
    assert ".worktrees" in result["prompt"] and "交付：仓库" in result["prompt"]
    assert [task["id"] for task in result["tasks"]] == [converted[0]["id"]]
    assert str(repos / "alpha" / ".workbench" / "tasks") in result["prompt"]
    assert str(repos / "beta") not in result["prompt"]


def test_task_to_todo_keeps_sections_and_trashes_task(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    api = f"/api/projects/{project}/tasks"
    task = client.post(api, json={"title": "整理", "status": "todo", "goal": "归拢物品",
                                 "criteria": "能找到", "notes": "- 收纳盒"}).json()
    folder = repos / "alpha" / ".workbench" / "tasks"
    original = (folder / f"{task['id']}.md").read_bytes()
    response = client.post("/api/tasks/to-todo", json={"project_id": project, "task_id": task["id"]})
    assert response.status_code == 200
    todo = response.json()
    assert (todo["title"], todo["status"], todo["project_id"]) == ("整理", "open", project)
    assert todo["notes"] == "## 目标\n\n归拢物品\n\n## 完成标准\n\n能找到\n\n## 说明\n\n- 收纳盒"
    assert not (folder / f"{task['id']}.md").exists()
    assert (folder / ".trash" / f"{task['id']}.md").read_bytes() == original
    assert client.get(f"/api/tasks?project={project}").json()["tasks"] == []

    new_task = client.post(api, json={"title": todo["title"], "notes": todo["notes"], "from_todo": todo["id"]}).json()
    assert new_task["id"] != task["id"]
    assert new_task["sections"]["目标"] == "归拢物品"
    assert new_task["sections"]["完成标准"] == "能找到"
    assert new_task["sections"]["说明"] == "- 收纳盒"
    assert client.post("/api/tasks/to-todo", json={"project_id": project, "task_id": task["id"]}).status_code == 404


@pytest.mark.parametrize(("status", "record"), [("draft", ""), ("todo", "执行记录"), ("todo", "审核意见")])
def test_task_to_todo_rejects_ineligible_tasks(tmp_path, status, record):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{project}/tasks", json={"title": "应保留", "status": status}).json()
    file = repos / "alpha" / ".workbench" / "tasks" / f"{task['id']}.md"
    if record:
        text = file.read_text(encoding="utf-8")
        file.write_text(text.replace(f"## {record}\n", f"## {record}\n\n已经记录\n"), encoding="utf-8")

    response = client.post("/api/tasks/to-todo", json={"project_id": project, "task_id": task["id"]})
    assert response.status_code == 400
    assert (record or "待规划") in response.json()["detail"]
    assert file.exists() and not (file.parent / ".trash").exists()
    assert client.get("/api/project-todos").json()["todos"] == []


def test_done_todo_cannot_be_promoted(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p["id"] for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    todo = client.post(f"/api/projects/{project}/todos", json={"title": "已做完"}).json()
    assert client.patch(f"/api/project-todos/{todo['id']}", json={"status": "done"}).is_success
    response = client.post(f"/api/projects/{project}/tasks", json={"title": "已做完", "from_todo": todo["id"]})
    assert response.status_code == 400
    assert client.get(f"/api/tasks?project={project}").json()["tasks"] == []
    assert client.get("/api/project-todos?status=done").json()["todos"][0]["id"] == todo["id"]


def test_finished_tasks_can_be_archived(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    alpha = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}["alpha"]
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "归档我", "goal": "x"}).json()
    ref = {"project_id": alpha, "task_id": task["id"]}
    assert task["archived"] is False
    assert client.post("/api/tasks/action", json={**ref, "action": "archive"}).status_code == 400
    client.post("/api/tasks/action", json={**ref, "action": "close"})
    archived = client.post("/api/tasks/action", json={**ref, "action": "archive"}).json()
    assert archived["archived"] is True and archived["status"] == "closed"
    restored = client.post("/api/tasks/action", json={**ref, "action": "unarchive"}).json()
    assert restored["archived"] is False and restored["status"] == "closed"
    client.post("/api/tasks/action", json={**ref, "action": "archive"})
    reopened = client.post("/api/tasks/action", json={**ref, "action": "reopen", "feedback": "再做"}).json()
    assert reopened["status"] == "draft" and reopened["archived"] is False


def test_rename_project_moves_folder_todos_and_agent_scope(tmp_path):
    app_root, repos, work = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    alpha = ids["alpha"]
    client.post("/api/projects", json={"ids": [alpha], "status": "active", "note": "重点"})
    todo = client.post(f"/api/projects/{alpha}/todos", json={"title": "修复"}).json()
    agent = client.post("/api/agents", json={"name": "执行", "role": "executor", "tool": "codex",
                                             "scope": [alpha, ids["beta"]]}).json()

    url = f"/api/projects/{alpha}/rename"
    for bad, message in (("beta", "已存在"), ("a/b", "不能包含"), ("con", "保留"), ("x.", "结尾"), ("alpha", "相同")):
        response = client.post(url, json={"name": bad, "dry_run": True})
        assert response.status_code == 400 and message in response.json()["detail"], bad
    plan = client.post(url, json={"name": "gamma", "dry_run": True}).json()
    assert plan["new_path"] == str(repos / "gamma") and plan["git"]["branch"] == "main"
    assert (repos / "alpha").is_dir()  # dry run touches nothing

    result = client.post(url, json={"name": " gamma "}).json()
    new_id = result["project"]["id"]
    assert not (repos / "alpha").exists() and (repos / "gamma" / "PROGRESS.md").is_file()
    assert result["project"]["name"] == "gamma" and result["project"]["note"] == "重点"
    assert result["project"]["status"] == "active" and new_id != alpha
    assert client.get(f"/api/project-todos?status=open").json()["todos"][0]["project_id"] == new_id
    assert new_id in next(a for a in client.get("/api/agents").json()["agents"] if a["id"] == agent["id"])["scope"]
    names = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    assert "alpha" not in names and names["gamma"]["id"] == new_id and todo["id"]
    assert client.post(url, json={"name": "delta"}).status_code == 404

    # Case-only renames work on case-insensitive disks too.
    assert client.post(f"/api/projects/{new_id}/rename", json={"name": "Gamma"}).is_success
    assert (repos / "Gamma").is_dir() and "Gamma" in os.listdir(repos)


def test_rename_refuses_busy_folder_and_own_root(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    registry = Registry(app_root / "data" / "w.sqlite3", [{"path": str(repos), "label": "代码仓库"}])
    registry.scan()
    beta = next(p for p in registry.projects() if p["name"] == "beta")

    def busy(*_):
        raise PermissionError(32, "in use")
    with pytest.raises(ValueError, match="占用"):
        registry.rename(beta["id"], "beta2", move=busy)
    assert (repos / "beta").is_dir() and registry.projects()[1]["name"] == "beta"
    with pytest.raises(ValueError, match="工作台程序"):
        registry.rename(beta["id"], "beta2", protected=[repos / "beta" / "web"])


def test_note_lives_in_project_folder(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    registry = Registry(app_root / "data" / "w.sqlite3", [{"path": str(repos), "label": "代码仓库"}])
    registry.scan()
    beta = next(p for p in registry.projects() if p["name"] == "beta")
    # An older database-only note moves into the folder on the next scan.
    with registry.transaction() as db:
        db.execute("UPDATE projects SET note = '旧备注', folder_synced = 0 WHERE id = ?", (beta["id"],))
    registry.scan()
    note = repos / "beta" / ".workbench" / "note.md"
    assert note.read_text(encoding="utf-8") == "旧备注\n"
    # Editing the file directly is what the workbench shows.
    note.write_text("在目录里改的\n", encoding="utf-8")
    assert next(p for p in registry.projects() if p["id"] == beta["id"])["note"] == "在目录里改的"
    registry.update([beta["id"]], note="  新备注 ")
    assert note.read_text(encoding="utf-8") == "新备注\n"
    registry.update([beta["id"]], note="")
    assert not note.exists()
    registry.scan()
    assert not note.exists() and next(p for p in registry.projects() if p["id"] == beta["id"])["note"] == ""


def test_todos_live_in_project_folder(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    beta = ids["beta"]
    first = client.post(f"/api/projects/{beta}/todos", json={"title": "写报告", "notes": "第一行\n\n- 子项"}).json()
    file = repos / "beta" / ".workbench" / "todos.md"
    text = file.read_text(encoding="utf-8")
    assert f"- [ ] 写报告 <!-- id:{first['id']} · 创建 " in text and "  第一行\n\n  - 子项" in text

    # Hand edits: tick the first item, add a new one without metadata, add notes.
    text = text.replace("- [ ] 写报告", "- [x] 写报告") + "- [ ] 手写的待办\n  手写说明\n"
    file.write_text(text, encoding="utf-8")
    todos = client.get(f"/api/projects/{beta}").json()["todos"]
    by_title = {todo["title"]: todo for todo in todos}
    assert by_title["写报告"]["status"] == "done" and by_title["写报告"]["done_at"]
    assert by_title["写报告"]["notes"] == "第一行\n\n- 子项"
    hand = by_title["手写的待办"]
    assert hand["notes"] == "手写说明" and hand["id"] > first["id"]
    assert f"id:{hand['id']}" in file.read_text(encoding="utf-8")  # id written back

    assert client.patch(f"/api/project-todos/{hand['id']}", json={"title": "改过的"}).json()["title"] == "改过的"
    assert "- [ ] 改过的 <!--" in file.read_text(encoding="utf-8")
    assert client.delete(f"/api/project-todos/{first['id']}").json() == {"ok": True}
    assert "写报告" not in file.read_text(encoding="utf-8")
    assert client.patch(f"/api/project-todos/{first['id']}", json={"title": "x"}).status_code == 404

    # Deleting the file in the folder removes the todos; the folder wins.
    file.unlink()
    assert client.get(f"/api/projects/{beta}").json()["todos"] == []
    assert client.get("/api/project-todos").json()["todos"] == []

    # A copied line with another project's id gets a fresh id instead of stealing it.
    alpha = ids["alpha"]
    other = client.post(f"/api/projects/{alpha}/todos", json={"title": "甲"}).json()
    copied = (repos / "alpha" / ".workbench" / "todos.md").read_text(encoding="utf-8").replace("甲", "乙")
    file.write_text(copied, encoding="utf-8")
    titles = {todo["title"]: todo for todo in client.get("/api/project-todos").json()["todos"]}
    assert titles["甲"]["id"] == other["id"] and titles["乙"]["id"] != other["id"]
    assert titles["乙"]["project_id"] == beta


def test_database_todos_move_into_folder_once(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    registry = Registry(app_root / "data" / "w.sqlite3", [{"path": str(repos), "label": "代码仓库"}])
    registry.scan()
    beta = next(p for p in registry.projects() if p["name"] == "beta")["id"]
    with registry.transaction() as db:
        db.execute("UPDATE projects SET folder_synced = 0 WHERE id = ?", (beta,))
        db.execute("INSERT INTO project_todos (id, project_id, title, notes, status, created_at, done_at)"
                   " VALUES (7, ?, '旧待办', '说明', 'done', '2026-11-01T10:00:00+08:00', '2026-11-02T10:00:00+08:00')",
                   (beta,))
    todos = registry.todos(beta)
    assert [(t["id"], t["title"], t["notes"], t["status"]) for t in todos] == [(7, "旧待办", "说明", "done")]
    text = (repos / "beta" / ".workbench" / "todos.md").read_text(encoding="utf-8")
    assert "- [x] 旧待办 <!-- id:7 · 创建 2026-11-01T10:00:00+08:00 · 完成 2026-11-02T10:00:00+08:00 -->" in text
    exclude = repos / "alpha" / ".git" / "info" / "exclude"
    registry.add_todo(next(p for p in registry.projects() if p["name"] == "alpha")["id"], "新")
    assert "/.workbench/" in exclude.read_text(encoding="utf-8")


def test_board_layout_saved_as_file_and_follows_rename(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    assert client.get("/api/board/layout").json() == {
        "sort": "auto", "group": "none", "order": [], "group_order": [],
        "custom_groups": [], "project_groups": {},
    }
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    order = [str(repos / "beta"), str(repos / "alpha"), str(repos / "beta")]
    saved = client.put("/api/board/layout", json={"sort": "manual", "order": order}).json()
    assert saved == {
        "sort": "manual", "group": "none", "order": order[:2], "group_order": [],
        "custom_groups": [], "project_groups": {},
    }
    groups = [str(tmp_path / "work"), str(repos)]
    assert client.put("/api/board/layout", json={"group_order": groups}).json()["group_order"] == groups
    assert client.put("/api/board/layout", json={"group": "source"}).json()["order"] == order[:2]
    assert client.put("/api/board/layout", json={"group": "path"}).status_code == 422
    assert json.loads((app_root / "data" / "board-layout.json").read_text(encoding="utf-8"))["group"] == "source"
    client.post(f"/api/projects/{ids['alpha']}/rename", json={"name": "alpha2"})
    assert client.get("/api/board/layout").json()["order"] == [str(repos / "beta"), str(repos / "alpha2")]


def test_project_sources_order_survives_restart(tmp_path):
    app_root, repos, work = make_sources(tmp_path)
    sources = [{"path": str(work), "label": "论文"}, {"path": str(repos), "label": "代码仓库"}]
    client = TestClient(create_app(home=app_root))
    assert client.put("/api/project-sources", json={"sources": sources}).json()["sources"] == sources
    restarted = TestClient(create_app(home=app_root))
    assert restarted.get("/api/projects").json()["sources"] == sources


def test_project_sources_can_be_added_renamed_and_removed(tmp_path):
    app_root, repos, work = make_sources(tmp_path)
    extra = tmp_path / "extra"
    (extra / "zeta").mkdir(parents=True)
    client = TestClient(create_app(home=app_root))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    client.post("/api/projects", json={"ids": [ids["240101_论文"]], "status": "active", "note": "保留"})

    url = "/api/project-sources"
    base = [{"path": str(repos), "label": "代码仓库"}, {"path": str(work), "label": "论文"}]
    assert client.put(url, json={"sources": [*base, {"path": str(tmp_path / "nope")}]}).status_code == 400
    assert client.put(url, json={"sources": [*base, {"path": str(extra), "label": "论文"}]}).status_code == 400
    assert client.put(url, json={"sources": [*base, {"path": "relative"}]}).status_code == 400
    sources = client.put(url, json={"sources": [*base, {"path": str(extra)}]}).json()["sources"]
    assert sources[-1] == {"path": str(extra), "label": "extra"}
    config = json.loads((app_root / "config.json").read_text(encoding="utf-8"))
    assert config["project_sources"][-1]["label"] == "extra"
    names = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    assert names["zeta"]["source"] == "extra"

    renamed = [base[0], {"path": str(work), "label": "论文库"}, {"path": str(extra), "label": "其他"}]
    client.put(url, json={"sources": renamed})
    names = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    assert names["240101_论文"]["source"] == "论文库" and names["zeta"]["source"] == "其他"

    # Removing a source hides its projects but deletes nothing; adding it back restores them.
    client.put(url, json={"sources": [base[0], renamed[2]]})
    names = {p["name"] for p in client.get("/api/projects").json()["projects"]}
    assert "240101_论文" not in names and (work / "240101_论文").is_dir()
    client.put(url, json={"sources": renamed})
    back = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}["240101_论文"]
    assert back["status"] == "active" and back["note"] == "保留"


def test_create_source_project_validates_and_registers(tmp_path):
    app_root, repos, work = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    url = "/api/sources/projects"

    # Success creates directory on disk and registers as active immediately
    res = client.post(url, json={"source_path": str(repos), "name": "gamma"})
    assert res.status_code == 200, res.text
    created = res.json()
    assert created["name"] == "gamma"
    assert created["status"] == "active"
    assert (repos / "gamma").is_dir()
    board_names = {p["name"] for p in client.get("/api/board").json()["projects"]}
    assert "gamma" in board_names

    # Duplicate rejected with 409
    assert client.post(url, json={"source_path": str(repos), "name": "gamma"}).status_code == 409
    assert client.post(url, json={"source_path": str(repos), "name": "alpha"}).status_code == 409

    # Invalid names / traversal rejected with 400
    for bad in ("", ".hidden", "../escape", "a/b", "a\\b", "bad:name", "CON", "end.", "end "):
        assert client.post(url, json={"source_path": str(repos), "name": bad}).status_code == 400, bad

    # Unregistered source rejected with 400
    assert client.post(url, json={"source_path": str(tmp_path / "unknown"), "name": "ok"}).status_code == 400


def test_source_colors_and_custom_groups(tmp_path):
    app_root, repos, work = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))

    # Reject invalid source color
    assert client.put("/api/project-sources", json={
        "sources": [{"path": str(repos), "label": "代码", "color": "not-a-color"}],
    }).status_code == 400

    # Save valid source colors
    saved_sources = client.put("/api/project-sources", json={
        "sources": [
            {"path": str(repos), "label": "代码", "color": "#2266CC"},
            {"path": str(work), "label": "论文"},
        ],
    }).json()["sources"]
    assert saved_sources[0]["color"] == "#2266cc"
    assert "color" not in saved_sources[1]

    # Save custom groups & project mappings
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    layout = client.put("/api/board/layout", json={
        "group": "custom",
        "custom_groups": [{"id": "g1", "name": "核心研发", "color": "#34a875"}],
        "project_groups": {ids["alpha"]: "g1", ids["beta"]: "missing-group"},
    }).json()
    assert layout["group"] == "custom"
    assert layout["custom_groups"] == [{"id": "g1", "name": "核心研发", "color": "#34a875"}]
    # Invalid group reference automatically dropped
    assert layout["project_groups"] == {ids["alpha"]: "g1"}

    # Deleting a custom group returns its projects to ungrouped
    after_del = client.put("/api/board/layout", json={"custom_groups": []}).json()
    assert after_del["custom_groups"] == []
    assert after_del["project_groups"] == {}


def test_project_states_are_configurable(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    states = client.get("/api/project-states").json()["states"]
    assert [s["key"] for s in states] == ["active", "dormant", "archived"] and all(s["builtin"] for s in states)
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}

    url = "/api/project-states"
    base = [{"key": s["key"], "label": s["label"], "color": s["color"]} for s in states]
    assert client.put(url, json={"states": base[:2]}).status_code == 400  # built-ins stay
    assert client.put(url, json={"states": [*base, {"label": "活动", "color": "#123456"}]}).status_code == 400
    assert client.put(url, json={"states": [*base, {"label": "等待", "color": "red"}]}).status_code == 400
    renamed = [{**base[0], "label": "进行中", "color": "#FF0000"}, {"label": "等待反馈", "color": "#ff9500"}, *base[1:]]
    states = client.put(url, json={"states": renamed}).json()["states"]
    assert [(s["key"], s["label"], s["color"]) for s in states][:2] == [("active", "进行中", "#ff0000"), ("s1", "等待反馈", "#ff9500")]
    assert json.loads((app_root / "config.json").read_text(encoding="utf-8"))["project_states"][1]["key"] == "s1"

    assert client.post("/api/projects", json={"ids": [ids["alpha"]], "status": "s1"}).is_success
    assert client.get("/api/board?status=s1").json()["projects"][0]["name"] == "alpha"
    assert client.get("/api/board?status=nope").status_code == 400

    # Removing a custom state moves its projects to the chosen state.
    kept = [renamed[0], *base[1:]]
    client.put(url, json={"states": kept, "move_to": "archived"})
    alpha = next(p for p in client.get("/api/projects").json()["projects"] if p["id"] == ids["alpha"])
    assert alpha["status"] == "archived"
    assert client.post("/api/projects", json={"ids": [ids["alpha"]], "status": "s1"}).status_code == 400


def test_status_color_presets_and_overrides(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    data = client.get("/api/settings/status-colors").json()
    assert data["preset_id"] == "apple-soft" and data["configured"] is False
    assert [preset["id"] for preset in data["presets"]] == [
        "classic", "apple-soft", "semantic-vivid", "muted-morandi", "warm-cool"]
    task_keys = {"todo", "planning", "draft", "approved", "queued", "in-progress",
                 "blocked", "review", "done", "closed", "archived", "project-todo"}
    for preset in data["presets"]:
        assert set(preset["project_states"]) == {"active", "dormant", "archived"}
        assert set(preset["task_statuses"]) == task_keys
        for color in [*preset["project_states"].values(), *preset["task_statuses"].values()]:
            assert re.fullmatch(r"#[0-9a-f]{6}", color)
    apple = next(preset for preset in data["presets"] if preset["id"] == "apple-soft")
    assert data["effective_task_statuses"] == apple["task_statuses"]
    assert data["project_colors"] == apple["project_states"]
    states = client.get("/api/project-states").json()["states"]
    assert {state["key"]: state["color"] for state in states} == apple["project_states"]

    custom = [*[{"key": state["key"], "label": state["label"], "color": state["color"]} for state in states],
              {"label": "等待反馈", "color": "#287744"}]
    states = client.put("/api/project-states", json={"states": custom}).json()["states"]
    custom_state = next(state for state in states if state["label"] == "等待反馈")
    order = [state["key"] for state in states]

    url = "/api/settings/status-colors"
    assert client.put(url, json={"preset_id": "nope"}).status_code == 400
    assert client.put(url, json={"preset_id": "classic", "task_colors": {"draft": "red"}}).status_code == 400
    assert client.put(url, json={"preset_id": "classic", "task_colors": {"nope": "#112233"}}).status_code == 400
    assert client.put(url, json={"preset_id": "classic", "project_colors": {"active": "#12345"}}).status_code == 400
    assert client.put(url, json={"preset_id": "classic",
                                 "project_colors": {custom_state["key"]: "#112233"}}).status_code == 400

    classic = next(preset for preset in data["presets"] if preset["id"] == "classic")
    result = client.put(url, json={
        "preset_id": "classic", "task_colors": {"draft": "#123456"},
        "project_colors": {"active": "#111111", "dormant": "#222222", "archived": "#333333"},
    }).json()
    assert result["preset_id"] == "classic" and result["configured"] is True
    assert result["effective_task_statuses"]["draft"] == "#123456"
    assert result["effective_task_statuses"]["todo"] == classic["task_statuses"]["todo"]
    states = client.get("/api/project-states").json()["states"]
    by_key = {state["key"]: state for state in states}
    assert [by_key[key]["color"] for key in ("active", "dormant", "archived")] == ["#111111", "#222222", "#333333"]
    assert by_key[custom_state["key"]]["label"] == "等待反馈"
    assert by_key[custom_state["key"]]["color"] == "#287744"
    assert [state["key"] for state in states] == order
    saved = json.loads((app_root / "config.json").read_text(encoding="utf-8"))
    assert saved["status_colors"] == {"preset_id": "classic", "task_colors": {"draft": "#123456"}}
    assert [state["key"] for state in saved["project_states"]] == order

    # Applying a preset with no explicit project colours recolours built-ins only.
    result = client.put(url, json={"preset_id": "semantic-vivid"}).json()
    vivid = next(preset for preset in data["presets"] if preset["id"] == "semantic-vivid")
    assert result["project_colors"] == vivid["project_states"]
    assert result["task_colors"] == {}
    states = client.get("/api/project-states").json()["states"]
    by_key = {state["key"]: state for state in states}
    assert by_key["active"]["color"] == vivid["project_states"]["active"]
    assert by_key[custom_state["key"]]["color"] == "#287744"
    assert [state["key"] for state in states] == order


def test_status_presets_and_saved_overrides_have_no_red_or_rose(tmp_path):
    import colorsys
    from workbench.projects import LEGACY_RED_STATUS_COLORS, STATUS_PRESETS

    banned = {"#e8608f", "#d946ef", "#ec4899", "#e11d48", "#f43f5e",
              "#ff3b30", "#ef4444", "#dc2626", "#bf6360",
              "#d4647a", "#b91c1c", "#be185d"}

    def is_red_or_rose(value):
        r, g, b = (int(value[i:i + 2], 16) / 255 for i in (1, 3, 5))
        hue, _lightness, saturation = colorsys.rgb_to_hls(r, g, b)
        degrees = hue * 360
        return saturation > 0.15 and (degrees < 20 or degrees >= 320)

    for preset in STATUS_PRESETS:
        for color in [*preset["project_states"].values(), *preset["task_statuses"].values()]:
            assert color.lower() not in banned, (preset["id"], color)
            assert not is_red_or_rose(color), (preset["id"], color)
    for colors in LEGACY_RED_STATUS_COLORS.values():
        assert colors <= banned

    app_root, _, _ = make_sources(tmp_path)
    config_path = app_root / "config.json"
    config = json.loads(config_path.read_text(encoding="utf-8"))
    config["status_colors"] = {"preset_id": "apple-soft", "task_colors": {
        "review": "#e8608f", "blocked": "#ff3b30", "draft": "#123456"}}
    config_path.write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
    client = TestClient(create_app(home=app_root))
    data = client.get("/api/settings/status-colors").json()
    apple = next(preset for preset in STATUS_PRESETS if preset["id"] == "apple-soft")
    assert data["task_colors"] == {"review": apple["task_statuses"]["review"],
                                   "blocked": apple["task_statuses"]["blocked"],
                                   "draft": "#123456"}
    assert data["effective_task_statuses"]["review"] == apple["task_statuses"]["review"]
    assert data["effective_task_statuses"]["blocked"] == apple["task_statuses"]["blocked"]
    assert data["effective_task_statuses"]["draft"] == "#123456"

    data = client.put("/api/settings/status-colors", json={
        "preset_id": "warm-cool",
        "task_colors": {"review": "#ec4899", "blocked": "#dc2626", "approved": "#0e7490"},
    }).json()
    warm = next(preset for preset in STATUS_PRESETS if preset["id"] == "warm-cool")
    assert data["effective_task_statuses"]["review"] == warm["task_statuses"]["review"]
    assert data["effective_task_statuses"]["blocked"] == warm["task_statuses"]["blocked"]
    assert data["effective_task_statuses"]["approved"] == "#0e7490"


def test_project_task_order_persists_and_respects_dependencies(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    root = f"/api/projects/{project['id']}"
    tasks_url = "/api/tasks?project=" + project["id"]

    def create(title, depends=""):
        response = client.post(root + "/tasks", json={"title": title, "depends": depends, "goal": "测试"})
        assert response.status_code == 200, response.text
        return response.json()

    def move(task, target, after=False):
        return client.put(root + "/task-order", json={"ids": [task], "target": target, "after": after})

    def ordered():
        return [task["id"] for task in client.get(tasks_url).json()["tasks"]]

    first = create("前置")
    second = create("后置", first["id"])
    third = create("独立")
    assert move(third["id"], first["id"]).status_code == 200
    assert ordered() == [third["id"], first["id"], second["id"]]
    assert move(second["id"], first["id"]).status_code == 400
    assert move(first["id"], second["id"], True).status_code == 400
    fourth = create("新增")
    assert ordered() == [third["id"], first["id"], second["id"], fourth["id"]]
    # Cross-status sorting within the same project (unarchived) is allowed and persists.
    assert client.post("/api/tasks/action", json={"project_id": project["id"], "task_id": fourth["id"], "action": "approve"}).status_code == 200
    assert move(fourth["id"], first["id"]).status_code == 200
    assert ordered() == [third["id"], fourth["id"], first["id"], second["id"]]
    # Cross-status dependency validation still rejects moving dependent before dependency.
    assert move(second["id"], fourth["id"]).status_code == 400
    # Archived tasks cannot be mixed with unarchived tasks.
    fifth = create("归档")
    assert client.post("/api/tasks/action", json={"project_id": project["id"], "task_id": fifth["id"], "action": "close"}).status_code == 200
    assert client.post("/api/tasks/action", json={"project_id": project["id"], "task_id": fifth["id"], "action": "archive"}).status_code == 200
    assert move(fifth["id"], first["id"]).status_code == 400
    third_file = Path(third["file"])
    original = third_file.read_text(encoding="utf-8")
    third_file.write_text(original.replace("depends:", "depends: " + second["id"]), encoding="utf-8")
    assert ordered() == [fourth["id"], first["id"], second["id"], third["id"], fifth["id"]]
    third_file.unlink()
    assert ordered() == [fourth["id"], first["id"], second["id"], fifth["id"]]


def test_project_task_order_ignores_satisfied_dependencies(tmp_path):
    from pathlib import Path

    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    root = f"/api/projects/{project['id']}"
    tasks_url = "/api/tasks?project=" + project["id"]

    def create(title, depends=""):
        response = client.post(root + "/tasks", json={"title": title, "depends": depends, "goal": "测试"})
        assert response.status_code == 200, response.text
        return response.json()

    def move(task, target, after=False):
        return client.put(root + "/task-order", json={"ids": [task], "target": target, "after": after})

    def ordered():
        return [task["id"] for task in client.get(tasks_url).json()["tasks"]]

    finished = create("已完成前置")
    waiting = create("依赖已完成前置", finished["id"])
    response = move(waiting["id"], finished["id"], after=False)
    assert response.status_code == 400
    assert "依赖" in response.json()["detail"]

    path = Path(finished["file"])
    path.write_text(path.read_text(encoding="utf-8").replace("status: draft", "status: review"), encoding="utf-8")
    assert client.post("/api/tasks/action", json={
        "project_id": project["id"], "task_id": finished["id"], "action": "accept",
    }).json()["status"] == "done"
    assert move(waiting["id"], finished["id"], after=False).status_code == 200
    assert ordered()[-2:] == [waiting["id"], finished["id"]]

    active = create("未完成前置")
    blocked_task = create("依赖未完成前置", active["id"])
    response = move(blocked_task["id"], active["id"], after=False)
    assert response.status_code == 400
    assert "依赖" in response.json()["detail"]
    assert move(blocked_task["id"], active["id"], after=True).status_code == 200
    assert ordered()[-2:] == [active["id"], blocked_task["id"]]


def test_project_task_packs_persist_validate_and_filter(tmp_path):
    from pathlib import Path

    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    projects = client.get("/api/projects").json()["projects"]
    alpha = next(p for p in projects if p["name"] == "alpha")
    beta = next(p for p in projects if p["name"] == "beta")
    root = f"/api/projects/{alpha['id']}"
    project_file = repos / "alpha" / ".workbench" / "project.json"

    def create(title):
        response = client.post(root + "/tasks", json={"title": title, "goal": "任务包测试"})
        assert response.status_code == 200, response.text
        return response.json()

    def put(packs):
        return client.put(root + "/task-packs", json={"task_packs": packs})

    first, second, third = create("任务 A"), create("任务 B"), create("任务 C")
    beta_tasks = repos / "beta" / ".workbench" / "tasks"
    beta_tasks.mkdir(parents=True, exist_ok=True)
    other_id = "T261226-99"
    (beta_tasks / f"{other_id}.md").write_text(
        f"---\nid: {other_id}\ntitle: 其他项目\nstatus: draft\n---\n\n## 目标\n\nx\n", encoding="utf-8")

    # Old project.json without task_packs remains compatible.
    project_file.parent.mkdir(parents=True, exist_ok=True)
    project_file.write_text(json.dumps({"start": "2026-12-01", "end": "2026-12-31"}), encoding="utf-8")
    assert client.get(root).json()["task_packs"] == []

    packs = [{"id": "pack-core", "name": "核心包", "color": "#4F83F1", "tasks": [first["id"], second["id"]]}]
    response = put(packs)
    assert response.status_code == 200, response.text
    expected = [{"id": "pack-core", "name": "核心包", "color": "#4f83f1", "tasks": [first["id"], second["id"]]}]
    assert response.json()["task_packs"] == expected
    saved = json.loads(project_file.read_text(encoding="utf-8"))
    assert saved["task_packs"] == expected
    assert saved["start"] == "2026-12-01" and saved["end"] == "2026-12-31"
    assert client.get(root).json()["task_packs"] == expected
    card = next(card for card in client.get("/api/board?status=" + alpha["status"]).json()["projects"]
                if card["id"] == alpha["id"])
    assert card["task_packs"] == expected

    before = project_file.read_bytes()
    invalid = [
        [{"id": "bad id!", "name": "包", "color": "#112233", "tasks": [first["id"]]}],
        [{"id": "pack-ok", "name": " ", "color": "#112233", "tasks": [first["id"]]}],
        [{"id": "pack-ok", "name": "包", "color": "blue", "tasks": [first["id"]]}],
        [{"id": "pack-ok", "name": "包", "color": "#112233", "tasks": []}],
        [{"id": "pack-ok", "name": "包", "color": "#112233", "tasks": [first["id"], first["id"]]}],
        [{"id": "pack-ok", "name": "包", "color": "#112233", "tasks": ["T000000-99"]}],
        [{"id": "pack-ok", "name": "包", "color": "#112233", "tasks": [other_id]}],
        [
            {"id": "pack-one", "name": "一", "color": "#112233", "tasks": [first["id"]]},
            {"id": "pack-two", "name": "二", "color": "#445566", "tasks": [first["id"], third["id"]]},
        ],
        [
            {"id": "pack-same", "name": "一", "color": "#112233", "tasks": [first["id"]]},
            {"id": "pack-same", "name": "二", "color": "#445566", "tasks": [second["id"]]},
        ],
    ]
    for entries in invalid:
        response = put(entries)
        assert response.status_code == 400, (entries, response.text)
        assert response.json()["detail"]
        assert project_file.read_bytes() == before

    # Reading filters archived and missing task ids; packs left empty disappear.
    archived = create("已归档")
    assert client.post("/api/tasks/action", json={
        "project_id": alpha["id"], "task_id": archived["id"], "action": "close",
    }).status_code == 200
    assert client.post("/api/tasks/action", json={
        "project_id": alpha["id"], "task_id": archived["id"], "action": "archive",
    }).status_code == 200
    saved = json.loads(project_file.read_text(encoding="utf-8"))
    saved["task_packs"] = [{
        "id": "pack-read", "name": "旧包", "color": "#112233",
        "tasks": [third["id"], archived["id"], "T000000-99"],
    }]
    project_file.write_text(json.dumps(saved, ensure_ascii=False), encoding="utf-8")
    assert client.get(root).json()["task_packs"] == [{"id": "pack-read", "name": "旧包", "color": "#112233",
                                                      "tasks": [third["id"]]}]
    saved["task_packs"] = [{"id": "pack-gone", "name": "空包", "color": "#112233", "tasks": [archived["id"]]}]
    project_file.write_text(json.dumps(saved, ensure_ascii=False), encoding="utf-8")
    assert client.get(root).json()["task_packs"] == []
    stale = create("将删除")
    assert put([{"id": "pack-stale", "name": "失效包", "color": "#112233", "tasks": [stale["id"]]}]).status_code == 200
    Path(stale["file"]).unlink()
    assert client.get(root).json()["task_packs"] == []

    assert put([{"id": "pack-clear", "name": "可解散", "color": "#112233", "tasks": [first["id"]]}]).status_code == 200
    assert put([]).json()["task_packs"] == []
    saved = json.loads(project_file.read_text(encoding="utf-8"))
    assert "task_packs" not in saved
    assert saved["start"] == "2026-12-01" and saved["end"] == "2026-12-31"
    assert client.get(root).json()["task_packs"] == []


def test_task_dependencies_and_prompt(tmp_path):
    from pathlib import Path
    from workbench.tasks import dependency_ids, with_dependencies

    assert dependency_ids("T261130-01, T261130-02，T261130-03 T261130-01、T261130-04") == [
        "T261130-01", "T261130-02", "T261130-03", "T261130-04",
    ]
    for status in ("todo", "draft", "approved", "queued", "in-progress", "blocked", "review", "done", "closed"):
        before = {"status": status, "title": "前置", "sections": {"审核意见": ""}}
        result = with_dependencies({"depends": "T261130-01"}, {"T261130-01": before})
        assert result["dependencies"][0]["satisfied"] == (status in {"review", "done", "closed"})

    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    prefix = f"/api/projects/{project['id']}/tasks"
    first = client.post(prefix, json={"title": "前置任务"}).json()
    missing = "T000000-99"
    second = client.post(prefix, json={"title": "后置任务", "depends": f"{first['id']}, {missing}"}).json()
    ref = {"project_id": project["id"], "task_id": second["id"]}

    def listed():
        for task in client.get("/api/tasks").json()["tasks"]:
            if task["id"] == second["id"]:
                return task

    assert listed()["waiting_on"] == [first["id"], missing]
    assert listed()["dependencies"][1]["label"] == "依赖不存在"
    assert client.post("/api/tasks/action", json={**ref, "action": "approve"}).status_code == 200
    prompt = client.post("/api/prompts/executor", json={"tasks": [ref]}).json()
    assert "review/done/closed" in prompt["prompt"]
    assert f"{first['id']} 待确认（draft）" in prompt["prompt"]
    assert f"{missing} 依赖不存在" in prompt["prompt"]
    assert "尽量拆成独立任务" in client.post(
        "/api/prompts/planner", json={"project_ids": [project["id"]]}
    ).json()["prompt"]

    path = Path(first["file"])
    path.write_text(path.read_text(encoding="utf-8").replace("status: draft", "status: review"), encoding="utf-8")
    assert listed()["waiting_on"] == [missing]
    assert client.post("/api/tasks/action", json={**ref, "task_id": first["id"], "action": "reject"}).status_code == 200
    assert listed()["dependencies"][0]["returned"]


@pytest.mark.parametrize("status", ["todo", "draft", "approved", "queued", "blocked", "review", "in-progress", "done", "closed"])
def test_remove_task_dependency_only_changes_allowed_fields(tmp_path, status):
    import re
    from pathlib import Path

    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{project['id']}/tasks", json={
        "title": "依赖", "depends": "T000000-01、T000000-02", "goal": "保留原文",
    }).json()
    path = Path(task["file"])
    original = path.read_text(encoding="utf-8").replace("status: draft", "status: " + status)
    original = "\ufeff" + original.replace("\n", "\r\n")
    path.write_bytes(original.encode())
    response = client.post("/api/tasks/dependencies/remove", json={
        "project_id": project["id"], "task_id": task["id"], "dependencies": ["T000000-01"],
    })
    if status in {"todo", "draft", "approved", "queued", "blocked"}:
        assert response.status_code == 200
        assert response.json()["depends"] == "T000000-02"
        strip = lambda text: re.sub(r"(?m)^(depends|updated):[^\r\n]*", "", text)
        assert strip(path.read_bytes().decode()) == strip(original)
    else:
        assert response.status_code == 400
        assert path.read_bytes().decode() == original


def test_task_image_upload_and_read(tmp_path, monkeypatch):
    from datetime import datetime

    class FixedDatetime(datetime):
        @classmethod
        def now(cls):
            return cls(2026, 12, 1, 10, 30)

    monkeypatch.setattr("web.app.datetime", FixedDatetime)
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    alpha = ids["alpha"]
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "截图"}).json()
    ref = {"project_id": alpha, "task_id": task["id"]}
    png = b"\x89PNG\r\n\x1a\nimage"

    def upload(data=png, **fields):
        return client.post("/api/tasks/image", data={**ref, **fields},
                           files={"image": ("misleading.exe", data, "application/octet-stream")})

    first, second = upload(), upload()
    assert first.is_success and second.is_success
    relative = first.json()["path"]
    assert relative == f"assets/{task['id']}/20261201-103000.png"
    assert second.json()["path"].endswith("-1.png")
    assert (repos / "alpha" / ".workbench" / "tasks" / relative).read_bytes() == png
    read = client.get("/api/tasks/image", params={"project_id": alpha, "path": relative})
    assert read.content == png and read.headers["content-type"] == "image/png"
    assert client.get("/api/tasks/image", params={"project_id": ids["beta"], "path": relative}).status_code == 404
    assert client.get("/api/tasks/image", params={"project_id": alpha, "path": "assets/../config.json"}).status_code == 400
    assert upload(b"<svg>").status_code == 400
    assert upload(png + b"x" * (10 * 1024 * 1024)).status_code == 413
    assert upload(project_id="invalid").status_code == 404
    assert upload(task_id="../elsewhere").status_code == 400
    assert upload(task_id="T261201-999").status_code == 404
    assert client.post("/api/tasks/action", json={**ref, "action": "approve"}).is_success
    assert upload().status_code == 400



@pytest.mark.parametrize(("action", "initial", "final", "count"), [
    ("reject", "review", "todo", 1),
    ("reopen", "done", "draft", 1),
    ("reject", "review", "todo", 2),
])
def test_task_feedback_image_paths(tmp_path, action, initial, final, count):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    project_id = project["id"]
    directory = repos / "alpha" / ".workbench" / "tasks"
    image = b"\x89PNG\r\n\x1a\nimage"
    uploads = []
    for index in range(count):
        task = client.post(f"/api/projects/{project_id}/tasks", json={"title": f"截图 {index}"}).json()
        ref = {"project_id": project_id, "task_id": task["id"]}
        task_file = directory / f"{task['id']}.md"
        text = set_field(task_file.read_text(encoding="utf-8"), "status", initial)
        task_file.write_text(text, encoding="utf-8")
        files = {"image": ("feedback.png", image, "image/png")}
        other_action = "reopen" if action == "reject" else "reject"
        assert client.post("/api/tasks/image", data={**ref, "feedback_action": other_action},
                           files=files).status_code == 400
        assert client.post("/api/tasks/image", data=ref, files=files).status_code == 400
        upload = client.post("/api/tasks/image", data={**ref, "feedback_action": action}, files=files)
        assert upload.is_success, upload.text
        path = upload.json()["path"]
        assert path.startswith(f"assets/{task['id']}/")
        assert (directory / path).read_bytes() == image
        uploads.append((ref, path, task_file))

    for ref, path, task_file in uploads:
        reference = f"![图片]({path})"
        result = client.post("/api/tasks/action", json={**ref, "action": action,
                                                        "feedback": f"截图见下\n{reference}\n请核对"})
        assert result.is_success, result.text
        assert result.json()["status"] == final
        feedback = result.json()["sections"]["审核意见"]
        assert len(feedback.splitlines()) == 3
        assert feedback.endswith(f"截图见下\n  {reference}\n  请核对")
        assert reference in task_file.read_text(encoding="utf-8")
        assert all(other == path or other not in feedback for _, other, _ in uploads)
        assert client.get("/api/tasks/image", params={"project_id": project_id, "path": path}).content == image


def test_task_image_custom_names(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    alpha = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}["alpha"]
    task = client.post(f"/api/projects/{alpha}/tasks", json={"title": "自定义截图"}).json()
    folder = repos / "alpha" / ".workbench" / "tasks" / "assets" / task["id"]
    folder.mkdir(parents=True)
    png, jpg = b"\x89PNG\r\n\x1a\nimage", b"\xff\xd8\xffimage"
    (folder / "board.png").write_bytes(png)
    (folder / "看板-1.JPG").write_bytes(jpg)
    (folder / "readme_top.v2.jpeg").write_bytes(jpg)

    def read(name):
        return client.get("/api/tasks/image", params={"project_id": alpha, "path": f"assets/{task['id']}/{name}"})

    board = read("board.png")
    assert board.content == png and board.headers["content-type"] == "image/png"
    upper = read("看板-1.JPG")
    assert upper.content == jpg and upper.headers["content-type"] == "image/jpeg"
    assert read("readme_top.v2.jpeg").headers["content-type"] == "image/jpeg"
    assert read("missing.png").status_code == 404
    for name in ["../x.png", "sub/x.png", ".x.png", "x.svg", "a b.png", "x" * 97 + ".png"]:
        assert read(name).status_code == 400, name

    todo = client.post(f"/api/projects/{alpha}/todos", json={"title": "待办截图"}).json()
    todo_folder = repos / "alpha" / ".workbench" / "todo-assets" / str(todo["id"])
    todo_folder.mkdir(parents=True)
    (todo_folder / "执行-截图.png").write_bytes(png)
    long_name = "x" * 97 + ".png"
    notes = f"![截图](todo-assets/{todo['id']}/执行-截图.png) ![长](todo-assets/{todo['id']}/{long_name})"
    assert client.patch(f"/api/project-todos/{todo['id']}", json={"notes": notes}).is_success
    converted = client.post(f"/api/projects/{alpha}/tasks",
                            json={"title": todo["title"], "from_todo": todo["id"], "notes": notes})
    assert converted.is_success, converted.text
    body = converted.json()["sections"]["说明"]
    copied = re.search(r"\]\((assets/[^)]+)\)", body)[1]
    assert copied.startswith(f"assets/{converted.json()['id']}/")
    assert client.get("/api/tasks/image", params={"project_id": alpha, "path": copied}).content == png
    assert f"todo-assets/{todo['id']}/{long_name}" in body

def test_project_todo_image_upload_and_conversion(tmp_path, monkeypatch):
    from datetime import datetime

    class FixedDatetime(datetime):
        @classmethod
        def now(cls):
            return cls(2026, 12, 1, 10, 30)

    monkeypatch.setattr("web.app.datetime", FixedDatetime)
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    alpha, beta = ids["alpha"], ids["beta"]
    todo = client.post(f"/api/projects/{alpha}/todos", json={"title": "待办截图"}).json()
    ref = {"project_id": alpha, "todo_id": todo["id"]}
    png = b"\x89PNG\r\n\x1a\nimage"
    endpoint = "/api/project-todos/image"

    def upload(data=png, **fields):
        return client.post(endpoint, data={**ref, **fields},
                           files={"image": ("untrusted.exe", data, "application/octet-stream")})

    first = upload()
    assert first.is_success, first.text
    relative = first.json()["path"]
    assert relative == f"todo-assets/{todo['id']}/20261201-103000.png"
    assert upload().json()["path"].endswith("-1.png")
    assert (repos / "alpha" / ".workbench" / relative).read_bytes() == png
    read = client.get(endpoint, params={"project_id": alpha, "path": relative})
    assert read.content == png and read.headers["content-type"] == "image/png"
    assert client.get(endpoint, params={"project_id": beta, "path": relative}).status_code == 404
    assert client.get(endpoint, params={"project_id": alpha, "path": "todo-assets/../todo.md"}).status_code == 400
    assert upload(b"<svg>").status_code == 400
    assert upload(png + b"x" * (10 * 1024 * 1024)).status_code == 413
    assert upload(project_id=beta).status_code == 404
    assert upload(todo_id=99999).status_code == 404

    notes = f"![截图]({relative})"
    saved = client.patch(f"/api/project-todos/{todo['id']}", json={"notes": notes})
    assert saved.is_success, saved.text
    converted = client.post(f"/api/projects/{alpha}/tasks",
                            json={"title": todo["title"], "from_todo": todo["id"], "notes": notes})
    assert converted.is_success, converted.text
    task = converted.json()
    task_path = f"assets/{task['id']}/20261201-103000.png"
    assert task["sections"]["说明"] == f"![截图]({task_path})"
    assert client.get("/api/tasks/image", params={"project_id": alpha, "path": task_path}).content == png
    assert client.get(endpoint, params={"project_id": alpha, "path": relative}).content == png

    back = client.post("/api/tasks/to-todo", json={"project_id": alpha, "task_id": task["id"]})
    assert back.is_success, back.text
    restored = back.json()
    new_path = re.search(r"\]\((todo-assets/[^)]+)\)", restored["notes"])[1]
    assert new_path != relative
    assert new_path.startswith(f"todo-assets/{restored['id']}/")
    assert client.get(endpoint, params={"project_id": alpha, "path": new_path}).content == png


def test_project_discovery_notice_and_activation(tmp_path):
    import json
    from fastapi.testclient import TestClient
    from web.app import create_app

    source = tmp_path / "repos"
    source.mkdir()
    (source / "startup").mkdir()
    (tmp_path / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(source), "label": "tests"}],
    }), encoding="utf-8")
    with TestClient(create_app(home=tmp_path)) as client:
        path = "/api/projects"
        startup, = client.get(path + "/discoveries").json()["projects"]
        assert startup["name"] == "startup"
        assert client.post(path + "/discoveries/dismiss", json=[startup["id"]]).is_success
        assert client.get(path + "/discoveries").json()["projects"] == []
        (source / "fresh").mkdir()
        new, = client.post(path + "/rescan").json()["discovered"]
        assert new["name"] == "fresh" and new["status"] == "dormant"
        assert client.post(path + "/rescan").json()["discovered"] == []
        rows = client.get(path + "?activity=false").json()["projects"]
        assert {row["name"]: row["is_new"] for row in rows} == {"startup": False, "fresh": True}
        assert client.post(path + "/discoveries/activate", json=[new["id"]]).json() == {
            "activated": [new["id"]]}
        assert client.get(path + "/discoveries").json()["projects"] == []
        rows = client.get(path + "?activity=false").json()["projects"]
        assert next(row for row in rows if row["id"] == new["id"])["status"] == "active"


@pytest.mark.parametrize("registered_destination", [False, True])
def test_relocate_project_preserves_registry_data(tmp_path, registered_destination):
    app_root, repos, work = make_sources(tmp_path)
    old = repos / "beta"
    new = tmp_path / "new-beta" if registered_destination else work / "new-beta"
    config = app_root / "config.json"
    raw = json.loads(config.read_text(encoding="utf-8"))
    raw["project_extra_paths"] = [str(old)] + ([str(new)] if registered_destination else [])
    config.write_text(json.dumps(raw), encoding="utf-8")
    app = create_app(home=app_root)
    client = TestClient(app)
    projects = client.get("/api/projects").json()["projects"]
    old_id = next(project["id"] for project in projects if project["path"] == str(old))
    client.post("/api/projects", json={"ids": [old_id], "status": "active", "note": "Keep me"})
    client.post(f"/api/projects/{old_id}/todos", json={"title": "Keep this too"})
    client.post("/api/agents", json={"name": "执行", "role": "executor", "tool": "codex",
                                      "scope": [old_id]})
    registry = Registry(app_root / "data" / "workbench.sqlite3", raw["project_sources"], config)
    registry.save_layout(sort="manual", order=[str(old)])
    result = registry.relocate(old_id, new)
    migrated = result["project"]
    assert new.is_dir() and not old.exists()
    assert migrated["id"] != old_id and migrated["path"] == str(new)
    assert migrated["note"] == "Keep me" and migrated["status"] == "active"
    assert migrated["source"] == ("独立项目" if registered_destination else raw["project_sources"][1]["label"])
    assert registry.todos(migrated["id"])[0]["title"] == "Keep this too"
    assert registry.agents()[0]["scope"] == [migrated["id"]]
    assert registry.layout()["order"] == [str(new)]
    assert registry.config()["project_extra_paths"] == ([str(new)] if registered_destination else [])
    registry.scan()
    assert all(project["id"] != old_id for project in registry.projects())


def test_independent_project_and_legacy_source_migration(tmp_path):
    app_root, repos, _work = make_sources(tmp_path)
    solo = tmp_path / "solo-app"
    solo.mkdir()
    config = app_root / "config.json"
    raw = json.loads(config.read_text(encoding="utf-8"))
    registry = Registry(app_root / "data" / "workbench.sqlite3", raw["project_sources"], config)
    registry.scan()

    # Add independent project and verify source label is 「独立项目」
    saved = registry.set_extra_paths([str(solo)])
    assert saved == [str(solo.resolve())]
    solo_row = next(p for p in registry.projects() if p["path"] == str(solo.resolve()))
    assert solo_row["source"] == "独立项目"

    # Duplicate path rejected
    with pytest.raises(ValueError, match="重复"):
        registry.set_extra_paths([str(solo), str(solo)])

    # Simulate legacy 「单独登记」 row in DB and preserve note/status/todo
    registry.update([solo_row["id"]], status="active", note="保留备注")
    registry.add_todo(solo_row["id"], "保留待办")
    with registry.transaction() as db:
        db.execute("UPDATE projects SET source = '单独登记' WHERE id = ?", (solo_row["id"],))
    registry.scan()
    migrated = next(p for p in registry.projects() if p["id"] == solo_row["id"])
    assert migrated["source"] == "独立项目"
    assert migrated["note"] == "保留备注"
    assert migrated["status"] == "active"
    assert registry.todos(solo_row["id"])[0]["title"] == "保留待办"


def test_relocate_rejects_conflicts_and_rolls_back_database_failure(tmp_path):
    app_root, repos, work = make_sources(tmp_path)
    registry = Registry(app_root / "data" / "w.sqlite3",
                        [{"path": str(repos), "label": "repos"}, {"path": str(work), "label": "work"}])
    registry.scan()
    old = repos / "beta"
    project = next(project for project in registry.projects() if project["path"] == str(old))
    before = registry.projects()
    with pytest.raises(ValueError, match="已存在"):
        registry.relocate(project["id"], repos / "alpha")
    assert registry.projects() == before and old.is_dir()

    with registry.transaction() as db:
        db.execute("""CREATE TRIGGER fail_relocation BEFORE UPDATE OF id ON projects
                      BEGIN SELECT RAISE(ABORT, 'relocation rejected'); END""")
    new = work / "new-beta"
    with pytest.raises(sqlite3.IntegrityError, match="relocation rejected"):
        registry.relocate(project["id"], new)
    assert old.is_dir() and not new.exists()
    assert registry.projects() == before


def test_edit_task_feedback_preserves_markdown_and_dependency(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    project_id = project["id"]
    create = f"/api/projects/{project_id}/tasks"
    task = client.post(create, json={"title": "改稿", "goal": "目标  \n\n原样保留"}).json()
    ref = {"project_id": project_id, "task_id": task["id"]}
    client.post(create, json={"title": "关联任务", "depends": task["id"]}).raise_for_status()
    path = repos / "alpha" / ".workbench" / "tasks" / f"{task['id']}.md"
    initial = set_field(path.read_text(encoding="utf-8"), "status", "review")
    path.write_text(initial, encoding="utf-8")
    initial_feedback = "第一行\n\n第二段\n- 正文内还有列表"
    rejected = client.post("/api/tasks/action", json={**ref, "action": "reject", "feedback": initial_feedback})
    rejected.raise_for_status()
    entry, = rejected.json()["feedback_entries"]
    assert entry["text"] == initial_feedback
    assert "待审核 → 待规划" in entry["prefix"]
    assert "\n  \n  第二段\n  - 正文内还有列表" in rejected.json()["sections"]["审核意见"]
    image = b"\x89PNG\r\n\x1a\nimage"
    upload = client.post("/api/tasks/image", data={**ref, "feedback_action": "edit"},
                         files={"image": ("feedback.png", image, "image/png")})
    upload.raise_for_status()
    reference = f"![]({upload.json()['path']})"
    content = path.read_text(encoding="utf-8")
    prefix, _, comments = content.partition("## 审核意见")
    tail = "\n\n## 自定义存档\n\n保留尾部  \n\n"
    original = "\ufeff" + set_field(prefix + "## 审核意见" + comments + tail, "updated", "previous")
    path.write_bytes(original.replace("\n", "\r\n").encode("utf-8"))

    url = "/api/tasks/feedback"
    modified_text = f"修改第一行\n\n## 正文标题\n{reference}"
    edited = client.put(url, json={**ref, "entry_id": entry["id"], "text": modified_text})
    edited.raise_for_status()
    edited = edited.json()
    changed, = edited["feedback_entries"]
    assert changed["prefix"] == entry["prefix"] and changed["text"] == modified_text
    assert edited["updated"] != "previous"
    raw = path.read_bytes()
    expected_prefix = "\ufeff" + set_field(prefix, "updated", edited["updated"])
    assert raw.startswith((expected_prefix + "## 审核意见").replace("\n", "\r\n").encode("utf-8"))
    assert raw.endswith(tail.replace("\n", "\r\n").encode("utf-8"))
    tasks = client.get("/api/tasks").json()["tasks"]
    dependent = next(row for row in tasks if row["title"] == "关联任务")
    assert dependent["dependencies"][0]["returned"]
    assert client.put(url, json={**ref, "entry_id": entry["id"], "text": "过期"}).status_code == 400

    client.post("/api/prompts/planner", json={"tasks": [ref]}).raise_for_status()
    assert client.put(url, json={**ref, "entry_id": changed["id"], "text": "已派发"}).status_code == 400
    # A status transition normalizes the card; subsequent bubble edits preserve its bytes.
    post_dispatch = path.read_bytes()
    appended = client.put(url, json={**ref, "text": "补充一行\n补充第二行"})
    appended.raise_for_status()
    origin, supplement = appended.json()["feedback_entries"]
    assert origin == {**changed, "editable": False, "readonly_reason": "该版本已有 AI 交付记录"}
    assert supplement["prefix"].endswith("（补充）：") and supplement["text"] == "补充一行\n补充第二行"
    deleted = client.put(url, json={**ref, "entry_id": supplement["id"], "text": " \n "})
    deleted.raise_for_status()
    assert deleted.json()["feedback_entries"] == [origin]
    assert path.read_bytes().split("## 自定义存档".encode())[1] == post_dispatch.split("## 自定义存档".encode())[1]
    client.post("/api/tasks/action", json={**ref, "action": "close"}).raise_for_status()
    denied = client.put(url, json={**ref, "entry_id": changed["id"], "text": ""})
    assert denied.status_code == 400 and "审核意见" in denied.json()["detail"]
    assert client.post("/api/tasks/image", data={**ref, "feedback_action": "edit"},
                       files={"image": ("feedback.png", image, "image/png")}).status_code == 400


# --- T261206-07: 清理已合并分支 ---

def test_branch_cleanup_deletes_only_merged_branches(tmp_path):
    from workbench.branch_cleanup import plan, run
    from workbench.review_launch import ReviewSettings, save_settings

    root = tmp_path / "project"
    repo = root / "repo"
    repo.mkdir(parents=True)

    def git(*args, cwd=repo):
        return subprocess.check_output(["git", "-C", str(cwd), *args], text=True, encoding="utf-8").strip()

    git("init", "-b", "main")
    git("config", "user.email", "review@example.test")
    git("config", "user.name", "Review Test")
    (repo / "file.txt").write_text("base\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "base")
    git("branch", "dev")
    trees = root / ".worktrees"

    def branch(name, *, worktree=None, change=True, merge=True):
        target = trees / worktree if worktree else None
        if target:
            git("worktree", "add", "-b", name, str(target), "dev")
        else:
            git("branch", name, "dev")
        if change:
            folder = target or repo
            if not target:
                git("switch", name)
            (folder / (name.replace("/", "-") + ".txt")).write_text(name, encoding="utf-8")
            git("add", ".", cwd=folder)
            git("commit", "-m", name, cwd=folder)
            if not target:
                git("switch", "main")
        if merge:
            git("switch", "dev")
            git("merge", "--no-ff", "-m", "merge " + name, name)
            git("switch", "main")

    branch("agent/T261206-71", worktree="T261206-71")
    branch("agent/T261206-72", merge=False)
    branch("agent/T261206-73")
    branch("agent/T261206-74", worktree="T261206-74")
    branch("agent/old-feature")
    branch("public/main", change=False)
    branch("review/261206-2200", change=False)
    git("worktree", "add", "--detach", str(trees / "T261206-75"), "dev")
    (trees / "T261206-74" / "agent-T261206-74.txt").write_text("dirty", encoding="utf-8")
    (trees / "stray").mkdir()
    tasks = root / ".workbench" / "tasks"
    tasks.mkdir(parents=True)
    base = git("rev-parse", "--short", "dev")
    for identifier, status in (("T261206-71", "done"), ("T261206-73", "review"), ("T261206-74", "closed")):
        (tasks / f"{identifier}.md").write_text(
            f"---\nid: {identifier}\ntitle: x\nstatus: {status}\n---\n\n## 执行记录\n\n"
            f"- 交付：仓库 {repo}，分支 agent/{identifier}，提交 {base}，基于 dev@{base}\n", encoding="utf-8")
    git("switch", "dev")
    project = dict(id="project", name="Project", path=str(root))
    save_settings(project, ReviewSettings(merge_branch="dev"))

    preview = plan(project)
    [entry] = preview["repositories"]
    assert entry["integration"] == "dev"
    assert [item["branch"] for item in entry["delete"]] == ["agent/T261206-71", "agent/T261206-74", "agent/old-feature"]
    reasons = {item["branch"]: item["reason"] for item in entry["keep"]}
    assert reasons == {
        "agent/T261206-72": "未合并进 dev", "agent/T261206-73": "任务 T261206-73 状态为待审核",
        "dev": "集成分支", "main": "不是 agent/* 任务分支，不自动清理", "public/main": "不是 agent/* 任务分支，不自动清理",
        "review/261206-2200": "组合审核临时分支",
    }
    assert [Path(item["worktree"]).name for item in entry["detached"]] == ["T261206-75"]
    assert preview["stray"] == [str(trees / "stray")]
    hashes = {name: git("rev-parse", name) for name in ("agent/T261206-71", "agent/T261206-74", "agent/old-feature")}

    result = run(project)
    assert sorted(result["deleted"]) == ["agent/T261206-71", "agent/old-feature"]
    assert [Path(item["worktree"]).name for item in result["kept_worktrees"]] == ["T261206-74"]
    remaining = git("branch", "--format=%(refname:short)").split()
    assert "agent/T261206-74" in remaining and "agent/T261206-72" in remaining and "public/main" in remaining
    assert "agent/T261206-71" not in remaining
    assert not (trees / "T261206-71").exists() and not (trees / "T261206-75").exists()
    assert (trees / "T261206-74").exists() and (trees / "stray").exists()
    backup = Path(result["backup"])
    assert backup.parent == root / ".workbench" and backup.name.startswith("branch-cleanup-")
    assert sorted(backup.read_text(encoding="utf-8").splitlines()) == sorted(f"{name} {value}" for name, value in hashes.items())


# --- T261206-05: 审核通过直接合并、自动处理 PROGRESS.md 冲突、合并后删除任务分支 ---

from workbench.tasks import change_status, read_task  # noqa: E402

def accept_repo(tmp_path, base_branch="main"):
    """A project with a git repo, an integration branch and one delivered task worktree."""
    from workbench.review import git as review_git

    root = tmp_path / "project"
    repo = root / "repo"
    repo.mkdir(parents=True)

    def git(*args, cwd=repo):
        return subprocess.check_output(["git", "-C", str(cwd), *args], text=True, encoding="utf-8").strip()

    git("init", "-b", "main")
    git("config", "user.email", "review@example.test")
    git("config", "user.name", "Review Test")
    (repo / "PROGRESS.md").write_text("| Task |\n|------|\n| base |\n", encoding="utf-8")
    (repo / "code.py").write_text("value = 1\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "base")
    if base_branch != "main":
        git("branch", base_branch)
    base = git("rev-parse", "--short", "HEAD")
    checkout = root / ".worktrees" / "T261206-90"
    git("worktree", "add", "-b", "agent/T261206-90", str(checkout), base_branch)
    tasks = root / ".workbench" / "tasks"
    tasks.mkdir(parents=True)

    def deliver(files, message="task"):
        for name, content in files.items():
            (checkout / name).write_text(content, encoding="utf-8")
        git("add", ".", cwd=checkout)
        git("commit", "-m", message, cwd=checkout)
        tip = git("rev-parse", "--short", "HEAD", cwd=checkout)
        (tasks / "T261206-90.md").write_text(
            "---\nid: T261206-90\ntitle: Accept\nstatus: review\ndepends: T261206-91\n---\n\n## 执行记录\n\n"
            f"- 交付：仓库 {repo}，分支 agent/T261206-90，提交 {tip}，基于 {base_branch}@{base}\n",
            encoding="utf-8")
        (tasks / "T261206-91.md").write_text(
            "---\nid: T261206-91\ntitle: Dependency\nstatus: review\n---\n", encoding="utf-8")
        return tip

    def integrate(files):
        for name, content in files.items():
            (repo / name).write_text(content, encoding="utf-8")
        git("commit", "-am", "integration moved")

    assert review_git(repo, "status").returncode == 0
    return dict(id="project", name="Project", path=str(root)), git, repo, checkout, deliver, integrate


def test_accept_without_conflict_merges_and_deletes_branch(tmp_path):
    """Even with the integration branch moved on, 审核通过 only sets the status."""
    project, git, repo, checkout, deliver, integrate = accept_repo(tmp_path)
    tip = deliver({"code.py": "value = 2\n"})
    integrate({"code.py": "value = 3\n"})
    before = git("rev-parse", "HEAD")
    saved = change_status(project, "T261206-90", "accept")
    assert saved["status"] == "done"
    assert git("rev-parse", "HEAD") == before and git("branch", "--show-current") == "main"
    assert git("rev-parse", "--short", "agent/T261206-90") == tip and checkout.exists()


def test_review_settings_reject_bad_branch_names(tmp_path):
    from workbench.review_launch import ReviewSettings, save_settings

    project, *_ = accept_repo(tmp_path)
    with pytest.raises(ValueError, match="无效的分支名"):
        save_settings(project, ReviewSettings(merge_branch="bad..name"))


def test_integrated_reviews_do_not_change_head(tmp_path, monkeypatch):
    from workbench import review

    project, git, repo, checkout, deliver, _ = accept_repo(tmp_path, base_branch="dev")
    git("switch", "dev")
    tip = deliver({"code.py": "value = 2\n"})
    git("merge", "--ff-only", tip)
    card = Path(project["path"]) / ".workbench/tasks/T261206-90.md"
    text = card.read_text(encoding="utf-8").replace(str(repo), str(checkout))
    card.write_text(text.replace("status: review", "status: review\nreview_group: old\nreview_base: old"), encoding="utf-8")
    original_git = review.git

    def no_switch(repo, *args, **kwargs):
        assert "switch" not in args
        return original_git(repo, *args, **kwargs)

    monkeypatch.setattr(review, "git", no_switch)
    head = git("rev-parse", "HEAD")
    count = git("rev-list", "--count", "HEAD")
    assert change_status(project, "T261206-91", "reject")["status"] == "todo"
    card.write_text(card.read_text(encoding="utf-8").replace("review_group: ", "review_group: old").replace("review_base: ", "review_base: old"), encoding="utf-8")
    done = change_status(project, "T261206-90", "accept")
    assert done["status"] == "done" and not done["review_group"] and not done["review_base"]
    assert git("branch", "--show-current") == "dev" and git("rev-parse", "HEAD") == head
    assert git("rev-list", "--count", "HEAD") == count
    # 审核通过 is only a status: the executor already removed (or will remove) its branch.
    assert git("branch", "--list", "agent/T261206-90") != "" and checkout.exists()


def test_no_project_sources_by_default(tmp_path):
    # A fresh clone has no config.json and no built-in source folders.
    client = TestClient(create_app(home=tmp_path))
    listing = client.get("/api/projects").json()
    assert listing["sources"] == [] and listing["projects"] == []
    assert client.get("/api/board").json()["projects"] == []


# --- T261207-06: 工作树文件夹删不掉时仍删除分支；清理压缩合并的分支和残留文件夹 ---

def test_accept_keeps_branch_when_worktree_has_changes(tmp_path):
    project, git, repo, checkout, deliver, _ = accept_repo(tmp_path)
    deliver({"code.py": "value = 2\n"})
    (checkout / "notes.txt").write_text("not committed", encoding="utf-8")
    change_status(project, "T261206-90", "accept")
    assert git("branch", "--list", "agent/T261206-90") != ""
    assert (checkout / "notes.txt").read_text(encoding="utf-8") == "not committed"


def test_branch_cleanup_handles_squash_merged_branches_and_leftover_folders(tmp_path, monkeypatch):
    from workbench import branch_cleanup
    from workbench.review_launch import ReviewSettings, save_settings

    root = tmp_path / "project"
    repo = root / "repo"
    repo.mkdir(parents=True)

    def git(*args, cwd=repo):
        return subprocess.check_output(["git", "-C", str(cwd), *args], text=True, encoding="utf-8").strip()

    git("init", "-b", "main")
    git("config", "user.email", "review@example.test")
    git("config", "user.name", "Review Test")
    (repo / "file.txt").write_text("base\n", encoding="utf-8")
    git("add", ".")
    git("commit", "-m", "base")
    trees = root / ".worktrees"

    def squash(name, *, same=True, worktree=False):
        """A task branch the workbench squash-merged into main (or a look-alike that differs)."""
        target = trees / name.split("/")[-1]
        if worktree:
            git("worktree", "add", "-b", name, str(target), "main")
            folder = target
        else:
            git("branch", name, "main")
            git("switch", name)
            folder = repo
        (folder / (name.replace("/", "-") + ".txt")).write_text(name, encoding="utf-8")
        git("add", ".", cwd=folder)
        git("commit", "-m", "work " + name, cwd=folder)
        tip = git("rev-parse", "--short", "HEAD", cwd=folder)
        if not worktree:
            git("switch", "main")
        git("merge", "--squash", name)
        if not same:
            (repo / "extra.txt").write_text("not on the branch", encoding="utf-8")
            git("add", "extra.txt")
        git("commit", "-m", f"✨ feat: {name}\n\n任务：x，分支 {name}@{tip}")
        return tip

    squash("agent/T261207-91")
    squash("agent/T261207-92", worktree=True)
    squash("agent/T261207-93", same=False)
    leftover, unknown, live = trees / "T261207-94", trees / "T261207-95", trees / "T261207-96"
    for folder in (leftover, unknown):
        folder.mkdir(parents=True)
        (folder / "code.py").write_text("x", encoding="utf-8")
    (live / ".git").mkdir(parents=True)
    tasks = root / ".workbench" / "tasks"
    tasks.mkdir(parents=True)
    for identifier, status in (("T261207-91", "done"), ("T261207-92", "done"), ("T261207-93", "done"),
                               ("T261207-94", "closed"), ("T261207-95", "review"), ("T261207-96", "done")):
        (tasks / f"{identifier}.md").write_text(
            f"---\nid: {identifier}\ntitle: x\nstatus: {status}\n---\n\n## 执行记录\n\n"
            f"- 交付：仓库 {repo}，分支 agent/{identifier}，提交 0000000，基于 main@0000000\n", encoding="utf-8")
    project = dict(id="project", name="Project", path=str(root))
    save_settings(project, ReviewSettings(merge_branch="main"))

    preview = branch_cleanup.plan(project)
    [entry] = preview["repositories"]
    assert {item["branch"]: bool(item["squashed"]) for item in entry["delete"]} == {
        "agent/T261207-91": True, "agent/T261207-92": True}
    assert {item["branch"]: item["reason"] for item in entry["keep"]}["agent/T261207-93"] == "未合并进 main"
    assert preview["leftovers"] == [str(leftover)]
    assert sorted(preview["stray"]) == sorted([str(unknown), str(live)])

    recycled = []
    monkeypatch.setattr(branch_cleanup, "recycle", lambda path: recycled.append(path) or "")
    result = branch_cleanup.run(project)
    assert sorted(result["deleted"]) == ["agent/T261207-91", "agent/T261207-92"]
    assert result["recycled"] == [str(leftover)] and recycled == [str(leftover)]
    remaining = git("branch", "--format=%(refname:short)").split()
    assert "agent/T261207-93" in remaining and "agent/T261207-91" not in remaining
    assert not (trees / "T261207-92").exists()
    assert unknown.exists() and live.exists()


@pytest.mark.skipif(os.name != "nt", reason="Recycle Bin is Windows only")
def test_recycle_reports_a_folder_it_cannot_move(tmp_path):
    from workbench.branch_cleanup import recycle

    assert recycle(tmp_path / "missing") != ""


def review_flow_repo(root, *, branches=()):
    """A git repository at ``root`` with one commit on main and the given extra branches."""
    root.mkdir(parents=True, exist_ok=True)

    def git(*args, cwd=root):
        return subprocess.check_output(["git", "-C", str(cwd), *args], text=True, encoding="utf-8").strip()

    git("init", "-q", "-b", "main")
    git("config", "user.email", "review@example.test")
    git("config", "user.name", "Review Test")
    (root / "file.txt").write_text("base\n", encoding="utf-8")
    git("add", "file.txt")
    git("commit", "-q", "-m", "base")
    for name in branches:
        git("branch", name)
    return git


def write_flow_task(root, identifier, status):
    tasks = root / ".workbench" / "tasks"
    tasks.mkdir(parents=True, exist_ok=True)
    (tasks / f"{identifier}.md").write_text(
        f"---\nid: {identifier}\ntitle: x\nstatus: {status}\n---\n\n## 执行记录\n", encoding="utf-8")


def test_project_git_setup_initializes_and_ignores_large_files(tmp_path, monkeypatch):
    from workbench.review_flow import git_setup_plan, setup_git
    from workbench.review_launch import read_settings
    from workbench.review import git

    root = tmp_path / "project"
    root.mkdir()
    project = {"path": str(root)}
    monkeypatch.setenv("GIT_AUTHOR_NAME", "Git Setup Test")
    monkeypatch.setenv("GIT_AUTHOR_EMAIL", "git-setup@example.test")
    monkeypatch.setenv("GIT_COMMITTER_NAME", "Git Setup Test")
    monkeypatch.setenv("GIT_COMMITTER_EMAIL", "git-setup@example.test")
    (root / "note.txt").write_text("notes", encoding="utf-8")
    with (root / "large.bin").open("wb") as stream:
        stream.truncate(50_000_001)
    plan = git_setup_plan(project, True)
    assert plan["large"] == ["large.bin"]
    assert setup_git(project, plan)["switched"]
    assert git(root, "branch", "--show-current").stdout.strip() == "dev"
    assert git(root, "rev-list", "--count", "main").stdout.strip() == "1"
    assert "large.bin" not in git(root, "ls-files").stdout
    settings = read_settings(project)
    assert (settings.merge_branch, settings.release_branch) == ("dev", "main")
    with pytest.raises(ValueError, match="已有"):
        git_setup_plan(project, True)


def test_project_git_setup_fills_branches_without_switching_dirty_checkout(tmp_path):
    from workbench.review_flow import git_setup_plan, setup_git

    root = tmp_path / "project"
    git = review_flow_repo(root)
    git("branch", "-m", "master")
    (root / "file.txt").write_text("unsaved", encoding="utf-8")
    project = {"path": str(root)}
    preview = git_setup_plan(project, False)
    assert preview["base"] == "master"
    assert not setup_git(project, preview)["switched"]
    assert git("branch", "--show-current") == "master"
    assert git("rev-parse", "main") == git("rev-parse", "dev") == git("rev-parse", "master")


def test_executor_prompt_names_the_integration_branch(tmp_path):
    from workbench.review_launch import ReviewSettings, save_settings
    from workbench.tasks import executor_prompt

    named, plain = tmp_path / "named", tmp_path / "plain"
    review_flow_repo(named, branches=["feat", "dev"])
    plain.mkdir()
    save_settings(dict(path=str(named)), ReviewSettings(merge_branch="feat", release_branch="dev"))

    def task(folder, identifier):
        return {"id": identifier, "title": "x", "project_name": folder.name, "project_path": str(folder)}

    prompt = executor_prompt([task(named, "T261201-01")])
    assert "从 feat 创建 agent/<任务编号> 分支" in prompt
    assert "rebase 到最新 feat" in prompt
    assert "merge --ff-only" in prompt
    assert "不合并到" not in prompt and "审核通过时工作台会压缩" not in prompt
    assert "基于 feat@<父提交短 hash>" in prompt and "从集成分支创建" not in prompt
    generic = executor_prompt([task(plain, "T261201-02")])
    assert "agent.lock" in generic and ".workbench/backups/" in generic
    assert "worktree" not in generic and "rebase" not in generic
    mixed = executor_prompt([task(named, "T261201-01"), task(plain, "T261201-02")])
    assert "从 feat 创建" in mixed and "非 git 项目：plain" in mixed and "agent.lock" in mixed


def test_prompt_precedence_and_planner_scenarios(tmp_path):
    from workbench.tasks import PROMPT_PRECEDENCE_RULE, planner_prompt

    project = {"name": "sample", "path": str(tmp_path)}
    task = {"id": "T261214-01", "title": "x", "project_name": project["name"],
            "project_path": project["path"], "status": "todo"}
    blocked = {**task, "id": "T261214-02", "status": "blocked", "returned_from": "review"}
    for projects, tasks in [([project], []), ([], [task]), ([], [blocked]), ([], [task, blocked])]:
        prompt = planner_prompt(projects, tasks)
        assert prompt.splitlines()[1] == PROMPT_PRECEDENCE_RULE
        assert prompt.count("先查看目录中已有编号") == 1


def test_executor_delivery_scenarios_default_to_dev(tmp_path):
    from workbench.review_launch import ReviewSettings, save_settings
    from workbench.tasks import (
        FILE_DELIVERY_HEADING, GIT_DELIVERY_HEADING, PROMPT_PRECEDENCE_RULE,
        executor_prompt, executor_worktree_rules, parse_review_delivery,
    )

    def task(folder):
        return {"id": "T261214-01", "title": "x", "project_name": folder.name, "project_path": str(folder)}

    main, master, named, plain = (tmp_path / name for name in ("main-only", "master-only", "named", "plain"))
    review_flow_repo(main)
    review_flow_repo(master)("branch", "-m", "master")
    review_flow_repo(named, branches=["feat"])
    save_settings({"path": str(named)}, ReviewSettings(merge_branch="feat"))
    plain.mkdir()

    for tasks in ([], [task(main)], [task(main), task(master)], [task(named)],
                  [task(main), task(named), task(plain)], [task(plain)]):
        prompt = executor_prompt(tasks)
        rules = executor_worktree_rules(tasks)
        assert prompt.splitlines()[1] == PROMPT_PRECEDENCE_RULE
        assert rules in prompt
        assert prompt.count("遵守全局 Agent 规则") == 1
        assert "未设置，用主目录当前检出的分支" not in prompt
        for heading in (GIT_DELIVERY_HEADING, FILE_DELIVERY_HEADING):
            assert (f"「{heading}」" in prompt) == (f"{heading}：" in rules)
        if not tasks or tasks[0] == task(main) and task(named) not in tasks:
            assert "从 dev 创建 agent/<任务编号>" in rules
            assert "git branch dev <基线>" in rules
            assert "rebase 到最新 dev" in rules and "agent/<任务编号>:dev" in rules
            assert "worktree remove（不加 --force）" in rules and "设 review" not in rules
        if task(named) in tasks and task(main) in tasks:
            assert f"main-only（{main}）为 dev" in rules and f"named（{named}）为 feat" in rules
        if tasks == [task(plain)]:
            assert "git" not in prompt.lower() and "dev" not in prompt

    delivery = f"交付：仓库 {main}，分支 agent/T261214-01，提交 abc1234，基于 dev@1234567"
    assert parse_review_delivery(delivery)["base_branch"] == "dev"


def test_non_git_project_dispatch_and_stale_lock(tmp_path):
    import json
    from datetime import datetime, timedelta
    from core.models import CHINA
    from workbench.tasks import change_status, clear_stale_agent_lock, project_agent_lock

    project = dict(id="demo", name="Demo", path=str(tmp_path))
    write_flow_task(tmp_path, "T261201-01", "in-progress")
    write_flow_task(tmp_path, "T261201-02", "approved")
    with pytest.raises(ValueError, match="同一时间"):
        change_status(project, "T261201-02", "dispatch")
    lock = tmp_path / ".workbench" / "agent.lock"
    started = datetime.now(CHINA) - timedelta(hours=13)
    lock.write_text(json.dumps({"task_id": "T261201-01", "executor": "Test",
                                "started_at": started.isoformat()}), encoding="utf-8")
    status = project_agent_lock(project)
    assert not status["stale"]
    with pytest.raises(ValueError, match="锁仍有效"):
        clear_stale_agent_lock(project, "T261201-01", status["started_at"])
    write_flow_task(tmp_path, "T261201-01", "review")
    assert project_agent_lock(project)["stale"]
    clear_stale_agent_lock(project, "T261201-01", status["started_at"])
    assert not lock.exists()
    assert change_status(project, "T261201-02", "dispatch")["status"] == "queued"


def test_branch_cleanup_lists_finished_tasks_worktrees_off_agent_branches(tmp_path):
    from workbench.branch_cleanup import plan, run

    root = tmp_path / "proj"
    git = review_flow_repo(root, branches=["codex/old", "codex/kept"])
    trees = root / ".worktrees"
    git("worktree", "add", "-q", "--detach", str(trees / "T261201-01"), "main")  # finished, clean
    git("worktree", "add", "-q", "--detach", str(trees / "T261201-02"), "main")  # finished, dirty
    git("worktree", "add", "-q", str(trees / "T261201-03"), "codex/old")  # finished, on codex/*
    git("worktree", "add", "-q", "--detach", str(trees / "T261201-04"), "main")  # still in review
    (trees / "T261201-02" / "file.txt").write_text("dirty\n", encoding="utf-8")
    for identifier, status in (("T261201-01", "done"), ("T261201-02", "closed"), ("T261201-03", "done"),
                               ("T261201-04", "review")):
        write_flow_task(root, identifier, status)
    project = dict(id="proj", name="proj", path=str(root))

    [entry] = plan(project)["repositories"]
    listed = {Path(item["worktree"]).name: item for item in entry["detached"]}
    assert set(listed) == {"T261201-01", "T261201-02", "T261201-03"}
    assert listed["T261201-03"]["reason"] == "任务 T261201-03 已结束，分支 codex/old 保留"
    reasons = {item["branch"]: item["reason"] for item in entry["keep"]}
    assert reasons["codex/kept"] == "不是 agent/* 任务分支，不自动清理"
    assert entry["delete"] == []

    result = run(project)
    assert not (trees / "T261201-01").exists() and not (trees / "T261201-03").exists()
    assert (trees / "T261201-02" / "file.txt").read_text(encoding="utf-8") == "dirty\n"
    assert [Path(item["worktree"]).name for item in result["kept_worktrees"]] == ["T261201-02"]
    assert (trees / "T261201-04").exists()
    assert "codex/old" in git("branch", "--format=%(refname:short)").split()


def test_confirm_discoveries_persists_after_scan_and_reopen(tmp_path):
    source = tmp_path / "source"
    names = ("dismiss", "dismiss-a", "dismiss-b", "activate", "activate-a", "activate-b", "manual", "unseen")
    for name in names:
        (source / name).mkdir(parents=True)
    db_path = tmp_path / "workbench.sqlite3"
    sources = [{"path": str(source), "label": "测试"}]
    registry = Registry(db_path, sources)
    registry.scan()
    ids = {project["name"]: project["id"] for project in registry.new_project_notices()}
    assert set(ids) == set(names)

    registry.dismiss_discoveries([ids["dismiss"]])
    registry.dismiss_discoveries([ids["dismiss-a"], ids["dismiss-b"]])
    assert registry.activate_discoveries([ids["activate"]]) == [ids["activate"]]
    assert set(registry.activate_discoveries([ids["activate-a"], ids["activate-b"]])) == {
        ids["activate-a"], ids["activate-b"]}
    assert registry.activate_discoveries([ids["dismiss"]]) == []
    registry.update([ids["manual"]], status="dormant")

    registry = Registry(db_path, sources)
    registry.scan()
    assert [project["name"] for project in registry.new_project_notices()] == ["unseen"]
    projects = {project["name"]: project for project in registry.projects()}
    for name in set(names) - {"unseen"}:
        assert not projects[name]["is_new"]
        assert projects[name]["discovery_dismissed"]
        assert projects[name]["status"] == ("active" if name.startswith("activate") else "dormant")


def test_project_order_defaults_restore_builtin_then_saved(tmp_path):
    from workbench.projects import DEFAULT_STATES

    first, second = tmp_path / "alpha", tmp_path / "beta"
    first.mkdir()
    second.mkdir()
    sources = [{"path": str(path), "label": path.name} for path in (second, first)]
    config = tmp_path / "config.json"
    config.write_text("{}", encoding="utf-8")
    registry = Registry(tmp_path / "registry.sqlite3", sources, config)
    reversed_states = list(reversed(DEFAULT_STATES))
    registry.set_states(reversed_states)
    registry.project_order_defaults(restore=True)
    assert [entry["label"] for entry in registry.sources] == ["alpha", "beta"]
    assert registry.state_keys() == [entry["key"] for entry in DEFAULT_STATES]

    registry.set_sources(sources)
    registry.set_states(reversed_states)
    registry.project_order_defaults()
    registry.set_sources(list(reversed(sources)))
    registry.set_states(DEFAULT_STATES)
    registry.project_order_defaults(restore=True)
    assert [entry["label"] for entry in registry.sources] == ["beta", "alpha"]
    assert registry.state_keys() == [entry["key"] for entry in reversed_states]


def test_runtime_static_version_and_katex_assets(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    runtime = client.get("/api/runtime")
    assert runtime.status_code == 200
    version = runtime.json().get("static_version")
    assert isinstance(version, str) and len(version) == 12

    beat = client.post("/api/pages/test-page/beat")
    assert beat.status_code == 200
    assert beat.json().get("static_version") == version

    assert client.get("/static/vendor/katex/katex.min.js").status_code == 200
    assert client.get("/static/vendor/katex/katex.min.css").status_code == 200


def test_executor_quota_self_check_only_in_gui():
    from workbench.tasks import executor_prompt

    for phrase in ("会话额度将尽", "会话额度不足"):
        assert phrase in executor_prompt([], mode="gui")
        assert phrase not in executor_prompt([], mode="cli")


def test_cli_prompts_require_first_tool_and_explain_batch_dependency(tmp_path):
    from workbench.tasks import executor_prompt, planner_prompt

    first = {"id": "T01", "title": "first", "project_name": "demo",
             "project_path": str(tmp_path), "status": "queued"}
    second = {**first, "id": "T02", "title": "second",
              "dependencies": [{"id": "T01", "label": "待执行", "status": "approved"}]}
    prompt = executor_prompt([first, second], mode="cli")
    assert "前置依赖 T01 在本批次前面" in prompt
    assert "待执行（approved）" not in prompt
    action = "禁止未调用任何工具直接回复结束本轮。"
    claim_first = (
        "立即调用工具读取所列第一张任务卡，并先修改主目录任务卡设 status: in-progress 与 executor 完成认领，"
        "再创建工作树/开始实现；禁止未调用任何工具直接回复结束本轮，也禁止跳过认领直接改代码。"
    )
    assert prompt.endswith(claim_first)
    assert planner_prompt([], [{**first, "status": "planning"}], mode="cli").endswith(action)
    assert action not in executor_prompt([first, second])


def test_executor_prompt_requires_claim_before_worktree_or_code(tmp_path):
    from workbench.tasks import executor_prompt

    task = {"id": "T261226-61", "title": "fixture", "project_name": "demo",
            "project_path": str(tmp_path), "status": "queued"}
    for mode in ("gui", "cli"):
        for tasks in ([], [task]):
            prompt = executor_prompt(tasks, mode=mode, agent_name="Claude Code")
            claim = prompt.split("一、认领与隔离环境")[1].split("二、实现、验证与进度维护")[0]
            assert "不可跳过" in claim
            assert "每处理一项 queued 任务" in claim
            assert "读完任务卡后、创建工作树或修改任何业务代码之前，必须先直接改主目录" in claim
            assert "`.workbench/tasks/<编号>.md` 的 frontmatter" in claim
            assert "status 设 in-progress" in claim
            assert "更新 updated，保留 dispatched" in claim
            assert "禁止 status 仍为 queued 时跳过认领直接写代码或等到收尾才一起改" in claim
            assert "改完主目录任务卡完成认领后，再" in claim
            assert "创建工作树" in claim or "agent.lock" in claim
            if mode == "cli":
                assert "executor 写 Claude Code" in claim
                assert "并先修改主目录任务卡设 status: in-progress 与 executor 完成认领，再创建工作树/开始实现" in prompt
                assert prompt.rstrip().endswith("也禁止跳过认领直接改代码。")
            else:
                assert "executor 写你的名称" in claim
                assert "也禁止跳过认领直接改代码" not in prompt


def test_executor_prompt_sets_review_only_after_all_wrap_up(tmp_path):
    from workbench.tasks import executor_prompt

    task = {"id": "T261226-43", "title": "fixture", "project_name": "demo",
            "project_path": str(tmp_path), "status": "queued"}
    for tasks in ([], [task]):
        for mode in ("gui", "cli"):
            prompt = executor_prompt(tasks, mode=mode)
            delivery, summary = prompt.split("四、总结、记录与阻塞处理")
            cleanup = delivery.split("三、交付、清理与服务重启")[1]
            assert "设 review" not in cleanup
            assert "设 `review`" not in cleanup
            assert "设 review" not in delivery.split("三、交付、清理与服务重启")[0]
            assert "作为该任务的最后一步" in summary
            assert "才将 `status` 改为 `review`" in summary
            assert "代码快进合并、工作树/分支清理、服务端重启（如需）" in summary
            assert "「执行总结」「执行记录」全部写完之后" in summary
            assert "不得在仍在写文档或未完成清理/重启前提前切为 `review`" in summary


def test_task_planner_field_is_canonical_and_legacy_author_is_compatible(tmp_path):
    from workbench.tasks import change_status, create_task, planner_prompt, read_task

    project = {"id": "demo", "name": "Demo", "path": str(tmp_path)}
    created = create_task(project, "规划者字段", planner="Antigravity")
    card = Path(created["file"])
    text = card.read_text(encoding="utf-8")
    assert "\nplanner: Antigravity\n" in text
    assert "\nauthor:" not in text
    assert created["planner"] == "Antigravity" and created["author"] == "Antigravity"

    # New tasks created through the workbench API and merged tasks also write planner:.
    legacy = tmp_path / ".workbench" / "tasks" / "T261226-97.md"
    legacy.write_text(
        "---\nid: T261226-97\ntitle: 旧卡\nstatus: todo\nauthor: Claude\n"
        "executor:\ndepends:\ncreated: 2026-12-26T00:00+08:00\nupdated: 2026-12-26T00:00+08:00\n---\n\n"
        "## 目标\n\n旧卡\n\n## 完成标准\n\n可验证\n",
        encoding="utf-8",
    )
    old = read_task(legacy)
    assert old["planner"] == "Claude" and old["author"] == "Claude" and old["status"] == "todo"

    # Editing/saving a legacy card migrates author -> planner without losing the value.
    moved = change_status(project, "T261226-97", "plan")
    migrated = legacy.read_text(encoding="utf-8")
    assert "\nplanner: Claude\n" in migrated and "\nauthor:" not in migrated
    assert moved["planner"] == "Claude"

    prompt = planner_prompt([{"name": "Demo", "path": str(tmp_path)}], [])
    assert "planner 写规划者名称" in prompt
    assert "planner: 你的名称" in prompt
    assert "author 写" not in prompt
    cli_prompt = planner_prompt([{"name": "Demo", "path": str(tmp_path)}], [], mode="cli", agent_name="Codex")
    assert "planner 写 Codex" in cli_prompt and "author 写" not in cli_prompt
    assert "planner: Codex" in cli_prompt


def test_user_request_bubble_version_and_delivery(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "需求", "notes": "原文"}).json()
    ref = {"project_id": project["id"], "task_id": task["id"]}
    path = repos / "alpha" / ".workbench" / "tasks" / f"{task['id']}.md"
    path.write_text(set_field(path.read_text(encoding="utf-8"), "status", "todo"), encoding="utf-8")
    task = next(t for t in client.get("/api/tasks").json()["tasks"] if t["id"] == task["id"])
    assert not task["editable"] and task["rounds"][0]["request_editable"]
    url = "/api/tasks/feedback"
    payload = {**ref, "entry_id": "request", "version": task["content_version"], "text": "新需求\n\n![](assets/a.png)\n![](assets/b.png)"}
    saved = client.put(url, json=payload)
    saved.raise_for_status()
    assert saved.json()["rounds"][0]["request"] == payload["text"]
    assert client.put(url, json=payload).status_code == 400
    client.post("/api/prompts/planner", json={"tasks": [ref]}).raise_for_status()
    assert client.put(url, json={**payload, "version": saved.json()["content_version"]}).status_code == 400
    added = client.put(url, json={**ref, "text": "新补充"}).json()
    assert added["feedback_entries"][0]["editable"]
    client.post("/api/prompts/planner", json={"tasks": [ref]}).raise_for_status()
    assert client.put(url, json={**ref, "entry_id": added["feedback_entries"][0]["id"], "text": ""}).status_code == 400


def test_return_bubble_registered_then_withdrawn(tmp_path):
    app_root, repos, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "需求", "notes": "首轮", "status": "todo"}).json()
    ref = {"project_id": project["id"], "task_id": task["id"]}
    path = repos / "alpha" / ".workbench" / "tasks" / f"{task['id']}.md"
    url = "/api/tasks/action"
    client.post("/api/prompts/planner", json={"tasks": [ref]}).raise_for_status()
    path.write_text(set_field(path.read_text(encoding="utf-8"), "status", "draft"), encoding="utf-8")
    returned = client.post(url, json={**ref, "action": "reject", "feedback": "没看懂"}).json()
    assert returned["rounds"][0]["request_entry"]["editable"]
    from workbench.tasks import change_status
    change_status(project, task["id"], "plan", handoff=False)
    withdrawn = client.post(url, json={**ref, "action": "unplan"}).json()
    entry = withdrawn["rounds"][0]["request_entry"]
    assert entry["editable"] and entry["id"] == withdrawn["feedback_entries"][0]["id"]
    assert not withdrawn["rounds"][1]["request_editable"]
    feedback = "/api/tasks/feedback"
    edit = {**ref, "entry_id": entry["id"], "version": withdrawn["content_version"], "text": "修改后"}
    saved = client.put(feedback, json=edit).json()
    assert saved["rounds"][0]["request"] == "修改后"
    deleted = client.put(feedback, json={**edit, "entry_id": saved["rounds"][0]["request_entry"]["id"], "version": saved["content_version"], "text": ""}).json()
    assert not deleted["rounds"][0]["request"] and not deleted["feedback_entries"]
    added = client.put(feedback, json={**ref, "text": "准备交付"}).json()
    entry = added["feedback_entries"][0]
    assert entry["editable"]
    client.post("/api/prompts/planner", json={"tasks": [ref]}).raise_for_status()
    withdrawn = client.post(url, json={**ref, "action": "unplan"}).json()
    assert not withdrawn["feedback_entries"][0]["editable"]
    assert withdrawn["feedback_entries"][0]["readonly_reason"] == "该版本已有 AI 交付记录"
    for text in ("修改", ""):
        assert client.put(feedback, json={**ref, "entry_id": entry["id"], "version": withdrawn["content_version"], "text": text}).status_code == 400

@pytest.mark.parametrize("project_name", ["alpha", "beta"])
def test_existing_unhanded_bubbles_survive_status_and_archive(tmp_path, project_name):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == project_name)
    task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "普通任务", "notes": "原需求", "status": "todo"}).json()
    ref = {"project_id": project["id"], "task_id": task["id"]}
    action = "/api/tasks/action"
    feedback = "/api/tasks/feedback"
    for transition in ("approve", "dispatch", "undispatch", "close", "archive"):
        task = client.post(action, json={**ref, "action": transition}).json()
        assert task.get("rounds") and task["rounds"][-1]["request_editable"], (transition, task)
    assert task["archived"] and task["status"] == "closed"
    saved = client.put(feedback, json={**ref, "entry_id": "request", "version": task["content_version"], "text": "归档后编辑"})
    saved.raise_for_status()
    assert saved.json()["rounds"][-1]["request"] == "归档后编辑"
    assert saved.json()["archived"]
    assert client.put(feedback, json={**ref, "text": "新增"}).status_code == 400
    deleted = client.put(feedback, json={**ref, "entry_id": "request", "version": saved.json()["content_version"], "text": ""})
    deleted.raise_for_status()
    assert deleted.json()["rounds"][-1]["request"] == ""
    assert deleted.json()["archived"] and deleted.json()["status"] == "closed"


def test_unhanded_supplement_on_finished_task(tmp_path):
    app_root, _, _ = make_sources(tmp_path)
    client = TestClient(create_app(home=app_root))
    project = next(p for p in client.get("/api/projects").json()["projects"] if p["name"] == "alpha")
    task = client.post(f"/api/projects/{project['id']}/tasks", json={"title": "普通任务", "notes": "原需求", "status": "todo"}).json()
    ref = {"project_id": project["id"], "task_id": task["id"]}
    client.post("/api/prompts/planner", json={"tasks": [ref]}).raise_for_status()
    added = client.put("/api/tasks/feedback", json={**ref, "text": "交付后的补充"}).json()
    entry = added["feedback_entries"][0]
    assert entry["editable"]
    for transition in ("unplan", "close", "archive"):
        task = client.post("/api/tasks/action", json={**ref, "action": transition}).json()
    assert task["feedback_entries"][0]["editable"] and not task["rounds"][-1]["request_editable"]
    result = client.put("/api/tasks/feedback", json={**ref, "entry_id": entry["id"], "version": task["content_version"], "text": ""})
    result.raise_for_status()
    assert not result.json()["feedback_entries"] and result.json()["archived"]
