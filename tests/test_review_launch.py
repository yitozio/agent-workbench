import subprocess
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest

from workbench import review_launch as launch


@pytest.fixture
def project(tmp_path):
    return {"id": "demo", "path": str(tmp_path)}


def task(text=""):
    return {"id": "T261205-04", "sections": {"执行总结": text}}


@pytest.mark.parametrize("fields", [
    {"command": ["../restart.ps1"]},
    {"command": ["python.exe", "local.ps1"]},
    {"command": ["powershell.exe", "-Command", "local.ps1"]},
    {"command": ["cmd.exe", "/c", "local.cmd", "& whoami"]},
    {"open": ["file:///outside"]},
    {"open": ["mailto:user@example.test"]},
    {"open": ["../outside"]},
    {"cwd": "../outside"},
    {"ready_url": "ftp://example.test"},
])
def test_reject_settings_outside_project(project, fields):
    with pytest.raises(ValueError):
        launch.save_settings(project, launch.ReviewSettings(**fields))


def test_local_settings_and_task_targets(project, tmp_path, monkeypatch):
    source = task("打开：ignored.md\n- 如何验收：说明\n  打开：README.md\n- 打开：https://example.test/\n- 其他：\n打开：ignored.md")
    assert launch.task_open_items(source) == ["README.md", "https://example.test/"]
    for name in ["README.md", "restart.ps1"]:
        (tmp_path / name).touch()
    settings = launch.ReviewSettings(command=["restart.ps1"], open=["https://example.test/project"])
    launch.save_settings(project, settings)
    assert launch.read_settings(project) == settings
    service = launch.ReviewLaunch(tmp_path / "other", "instance", tmp_path / "home" / "data")
    opened, restarted = [], []
    monkeypatch.setattr(launch, "launch_target", opened.append)
    monkeypatch.setattr(service, "run_command", lambda *args: restarted.append(args))
    for event in ("start", "stop", "reject", "accept"):
        service.run(service.prepare(project, source, event))
        assert service.status(project)["phase"] == ("opened" if event == "start" else "done")
    assert opened == ["https://example.test/project", tmp_path / "README.md", "https://example.test/"]
    assert len(restarted) == 4


def test_review_directory_uses_current_file_manager(project, tmp_path, monkeypatch):
    from functools import partial
    from workbench.projects import open_folder

    destination = tmp_path / "review folder"
    destination.mkdir()
    executable = tmp_path / "Manager.exe"
    executable.touch()
    launch.save_settings(project, launch.ReviewSettings(open=[destination.name]))
    config = {"path": "", "args": ""}
    service = launch.ReviewLaunch(tmp_path, "instance", tmp_path / "data", file_manager=lambda: config)
    commands = []
    monkeypatch.setattr(launch, "open_folder", partial(
        open_folder, run=lambda command, **kwargs: commands.append(command),
    ))
    service.run(service.prepare(project, task(""), "start"))
    config.update(path=str(executable), args='--dir "{path}"')
    service.run(service.prepare(project, task(""), "start"))
    assert service.status(project)["phase"] == "opened"
    assert commands == [["explorer.exe", str(destination)], [str(executable), "--dir", str(destination)]]


@pytest.mark.parametrize("event", ["start", "stop", "accept", "reject"])
def test_self_restart_skipped_when_only_static_changed(project, tmp_path, monkeypatch, event):
    (tmp_path / "start-workbench.ps1").write_text("# ps", encoding="utf-8")
    (tmp_path / "README.md").write_text("# readme", encoding="utf-8")
    static_dir = tmp_path / "web" / "static"
    static_dir.mkdir(parents=True)
    (static_dir / "app.js").write_text("console.log(1);", encoding="utf-8")
    launch.save_settings(project, launch.ReviewSettings(
        command=["start-workbench.ps1", "-Restart"],
        stop_url="http://localhost:28766/api/shutdown",
        ready_url="http://localhost:28766/api/runtime",
        open=["README.md"],
    ))
    service = launch.ReviewLaunch(tmp_path, "instance", tmp_path / "data")
    # Modifying frontend static file must NOT change server fingerprint
    (static_dir / "app.js").write_text("console.log(2);", encoding="utf-8")
    opened, subprocess_calls, requests = [], [], []
    monkeypatch.setattr(launch, "launch_target", opened.append)
    monkeypatch.setattr(launch.subprocess, "run", lambda *args, **kwargs: subprocess_calls.append(args))
    monkeypatch.setattr(launch.subprocess, "Popen", lambda *args, **kwargs: subprocess_calls.append(args))
    monkeypatch.setattr(launch.httpx, "post", lambda *args, **kwargs: requests.append(args))
    monkeypatch.setattr(launch.httpx, "get", lambda *args, **kwargs: requests.append(args))
    url = "https://example.test/task"
    service.run(service.prepare(project, task(f"- 如何验收：\n  打开：{url}"), event))
    status = service.status(project)
    assert status["restart_needed"] is False
    assert "restart_skipped" not in status
    assert status["phase"] == ("opened" if event == "start" else "done")
    assert opened == ([tmp_path / "README.md", url] if event == "start" else [])
    assert subprocess_calls == requests == []


def test_self_restart_triggers_detached_when_py_changed(project, tmp_path, monkeypatch):
    (tmp_path / "start-workbench.ps1").write_text("# ps", encoding="utf-8")
    wb_dir = tmp_path / "workbench"
    wb_dir.mkdir(parents=True)
    py_file = wb_dir / "demo.py"
    py_file.write_text("VALUE = 1\n", encoding="utf-8")
    launch.save_settings(project, launch.ReviewSettings(command=["start-workbench.ps1", "-Restart"]))
    service = launch.ReviewLaunch(tmp_path, "instance", tmp_path / "data")
    # Mutate server Python file so fingerprint changes
    py_file.write_text("VALUE = 22\n", encoding="utf-8")
    popen_calls = []
    monkeypatch.setattr(launch.os, "name", "nt")
    monkeypatch.setattr(launch.subprocess, "run", lambda cmd, **kwargs: popen_calls.append((cmd, kwargs)))
    service.run(service.prepare(project, task(""), "accept"))
    status = service.status(project)
    assert status["restart_needed"] is True
    assert status["auto_restarting"] is True
    assert status["phase"] == "restarting"
    assert len(popen_calls) == 1
    cmd, kwargs = popen_calls[0]
    assert "Win32_Process" in " ".join(cmd)
    assert "-EncodedCommand" in " ".join(cmd)
    assert kwargs["check"] is True


def test_self_restart_defers_when_cli_running(project, tmp_path, monkeypatch):
    (tmp_path / "start-workbench.ps1").write_text("# ps", encoding="utf-8")
    wb_dir = tmp_path / "workbench"
    wb_dir.mkdir(parents=True)
    py_file = wb_dir / "demo.py"
    py_file.write_text("VALUE = 1\n", encoding="utf-8")
    launch.save_settings(project, launch.ReviewSettings(command=["start-workbench.ps1", "-Restart"]))
    service = launch.ReviewLaunch(tmp_path, "instance", tmp_path / "data", active_cli_runs=lambda: True)
    py_file.write_text("VALUE = 999\n", encoding="utf-8")
    popen_calls = []
    monkeypatch.setattr(launch.subprocess, "Popen", lambda *args, **kwargs: popen_calls.append(args))
    service.run(service.prepare(project, task(""), "accept"))
    status = service.status(project)
    assert status["restart_needed"] is True
    assert status["restart_deferred"] is True
    assert popen_calls == []


def test_executor_restart_rule_only_for_workbench(tmp_path):
    from workbench.tasks import executor_prompt

    def project_task(path):
        return {"id": "T261207-16", "project_name": "demo", "project_path": str(path),
                "title": "demo", "status": "queued"}

    root = tmp_path / "workbench"
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    other = tmp_path / "other"
    assert "start-workbench.ps1 -Restart" in executor_prompt([project_task(root)], app_root=root)
    assert "start-workbench.ps1 -Restart" not in executor_prompt([project_task(other)], app_root=root)


def test_empty_settings_and_task_executable(project, tmp_path, monkeypatch):
    service = launch.ReviewLaunch(tmp_path / "other", "instance", tmp_path / "home" / "data")
    monkeypatch.setattr(launch, "launch_target", lambda _: pytest.fail("Unexpected open"))
    service.run(service.prepare(project, task(), "start"))
    assert service.status(project)["phase"] == "done"
    (tmp_path / "launch.cmd").touch()
    service.run(service.prepare(project, task("- 如何验收：\n  打开：launch.cmd"), "start"))
    assert service.status(project)["phase"] == "failed"


@pytest.mark.parametrize("failed_with", ["timeout", "exit"])
def test_command_failure_reports_output_and_allows_retry(project, tmp_path, monkeypatch, failed_with):
    output = "\n".join(f"line {index}" for index in range(30)).encode()

    def fail(*args, **kwargs):
        if failed_with == "timeout":
            raise subprocess.TimeoutExpired(args[0], kwargs["timeout"], output=output)
        return SimpleNamespace(returncode=42, stdout=output)

    launch.save_settings(project, launch.ReviewSettings(command=["restart.ps1"]))
    monkeypatch.setattr(launch.subprocess, "run", fail)
    service = launch.ReviewLaunch(tmp_path / "other", "instance", tmp_path / "home" / "data")
    service.run(service.prepare(project, task(), "stop"))
    status = service.status(project)
    assert status["phase"] == "failed"
    assert ("超时" if failed_with == "timeout" else "退出码 42") in status["error"]
    assert status["error"].endswith("line 29")
    assert "line 9\n" not in status["error"]
    assert service.retry(project)["status"]["phase"] == "queued"


def test_new_event_cancels_older_wait(project, tmp_path, monkeypatch):
    launch.save_settings(project, launch.ReviewSettings(ready_url="http://localhost/", open=["README.md"]))
    requested = Event()

    def get(*args, **kwargs):
        if requested.is_set():
            return SimpleNamespace(status_code=200)
        requested.set()
        return SimpleNamespace(status_code=503)

    monkeypatch.setattr(launch.httpx, "get", get)
    monkeypatch.setattr(launch, "launch_target", lambda _: pytest.fail("Cancelled event opened an item"))
    service = launch.ReviewLaunch(tmp_path / "other", "instance", tmp_path / "home" / "data")
    previous = service.prepare(project, task(), "start")
    with ThreadPoolExecutor(max_workers=2) as threads:
        first = threads.submit(service.run, previous)
        assert requested.wait(3)
        second = threads.submit(service.run, service.prepare(project, task(), "stop"))
        first.result(timeout=3)
        second.result(timeout=3)
    assert previous["cancel"].is_set()
    assert service.status(project)["phase"] == "done"
    assert service.status(project)["event"] == "stop"


def test_settings_cannot_come_from_review_branch(project, tmp_path):
    def git(*args):
        subprocess.run(["git", "-C", str(tmp_path), *args], check=True, capture_output=True)

    git("init", "-b", "main")
    location = tmp_path / ".workbench" / "review.json"
    location.parent.mkdir()
    location.write_text('{"command":["start-workbench.ps1"]}')
    git("add", ".workbench/review.json")
    with pytest.raises(ValueError, match="未跟踪"):
        launch.read_settings(project)


@pytest.mark.skipif(launch.os.name != "nt", reason="Windows launcher")
def test_detached_restart_helper_survives_parent(tmp_path):
    import os
    import sys
    from time import monotonic, sleep

    # The fake launcher records completion after the process that dispatched it
    # has exited. It uses the same detached helper and file-backed output as the app.
    marker = tmp_path / "new-runtime"
    code = """
import os
import sys
from pathlib import Path
from threading import Thread
from time import sleep
from workbench.review_launch import ReviewLaunch, ReviewSettings

root, marker = map(Path, sys.argv[1:])
launcher = ReviewLaunch(root, "previous", root / "data")
replacement = [sys.executable, "-c",
               "from pathlib import Path; from time import sleep; import sys; "
               "sleep(1.5); Path(sys.argv[1]).write_text('replacement')", str(marker)]
thread = Thread(target=launcher.restart_workbench,
                args=(replacement, root, ReviewSettings(timeout=10), []), daemon=True)
thread.start()
while not (root / "data" / "review-restart.log").exists():
    sleep(0.01)
sleep(0.4)
os._exit(0)
"""
    subprocess.run([sys.executable, "-c", code, str(tmp_path), str(marker)],
                   check=True, timeout=10, env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    deadline = monotonic() + 10
    while not marker.exists() and monotonic() < deadline:
        sleep(0.05)
    assert marker.read_text() == "replacement"



def test_legacy_review_state_and_removed_actions(tmp_path, monkeypatch):
    # Legacy cards stay intact on disk and are normalized on each read.
    import json

    from fastapi.testclient import TestClient

    from web.app import create_app

    source = tmp_path / "source"
    repo = source / "demo"
    repo.mkdir(parents=True)

    def git(*args):
        return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()

    git("init", "-b", "main")
    git("config", "user.email", "review@example.test")
    git("config", "user.name", "Review Test")
    (repo / "README.md").write_text("main", encoding="utf-8")
    git("add", "README.md")
    git("commit", "-m", "base")
    base = git("rev-parse", "--short", "HEAD")
    git("switch", "-c", "agent/T261205-04")
    (repo / "README.md").write_text("task", encoding="utf-8")
    git("commit", "-am", "change")
    tip = git("rev-parse", "--short", "HEAD")
    git("switch", "main")
    git("merge", "--ff-only", tip)
    tasks = repo / ".workbench" / "tasks"
    tasks.mkdir(parents=True)
    (tasks / "T261205-04.md").write_text(
        "---\nid: T261205-04\ntitle: Restart\nstatus: reviewing\n---\n\n## 执行总结\n\n"
        "- 如何验收：查看说明\n  打开：README.md\n\n## 执行记录\n\n"
        f"- 交付：仓库 {repo}，分支 agent/T261205-04，提交 {tip}，基于 main@{base}\n",
        encoding="utf-8")
    app_root = tmp_path / "app"
    app_root.mkdir()
    (app_root / "config.json").write_text(json.dumps({"project_sources": [{"path": str(source)}]}))
    opened = []
    monkeypatch.setattr(launch, "launch_target", opened.append)

    first = TestClient(create_app(home=app_root))
    project = next(p for p in first.get("/api/projects").json()["projects"] if p["name"] == "demo")
    first.post("/api/projects", json={"ids": [project["id"]], "status": "active"})
    settings = {"open": ["http://127.0.0.1:28766/"], "ready_url": ""}
    assert first.put(f"/api/projects/{project['id']}/review-settings", json=settings).is_success
    for action in ("start_review", "stop_review"):
        response = first.post("/api/tasks/action", json={
            "project_id": project["id"], "task_id": "T261205-04", "action": action})
        assert response.status_code == 422
    assert not opened
    assert "status: reviewing" in (tasks / "T261205-04.md").read_text(encoding="utf-8")

    second = TestClient(create_app(home=app_root))
    assert second.get("/api/runtime").json()["instance"] != first.get("/api/runtime").json()["instance"]
    task = next(t for t in second.get("/api/tasks", params={"project": project["id"]}).json()["tasks"]
                if t["id"] == "T261205-04")
    assert task["status"] == "review"
    assert git("rev-parse", "--short", "HEAD") == tip
    assert git("branch", "--show-current") == "main"
    assert second.get(f"/api/projects/{project['id']}/review-settings").json()["open"] == settings["open"]
    assert second.get(f"/api/projects/{project['id']}/review-launch").json()["job"] is None


@pytest.mark.skipif(launch.os.name != "nt", reason="console code pages are Windows-only")
def test_console_text_decodes_utf8_and_console_code_page_lines():
    oem = f"cp{__import__('ctypes').windll.kernel32.GetOEMCP()}"
    native = "找不到位置参数".encode(oem, errors="replace")
    data = "Traceback：失败".encode() + b"\r\n" + native + b"\r\n"
    text = launch.console_text(data)
    assert text.splitlines()[0] == "Traceback：失败"
    assert text.splitlines()[1] == native.decode(oem)
    assert "�" not in text or oem not in {"cp936", "cp950", "cp932"}


def test_console_text_handles_empty_output():
    assert launch.console_text(None) == ""
    assert launch.console_text(b"ok\n") == "ok"
