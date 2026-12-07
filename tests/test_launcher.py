from queue import Queue
from threading import Thread
from urllib.parse import urlsplit

import httpx
import pytest

from core.store import Store, get_item
from web.launcher import launch


def test_launcher_opens_ready_page_reuses_server_and_exits(tmp_path):
    home = tmp_path / "home"
    opened = Queue()

    def open_page(url):
        opened.put(url)
        return True

    worker = Thread(target=launch, args=(tmp_path, 0), kwargs={"open_page": open_page, "home": home}, daemon=True)
    worker.start()
    with httpx.Client(timeout=5, trust_env=False) as client:
        url = opened.get(timeout=15)
        port = urlsplit(url).port
        try:
            state = client.get(url + "api/state")
            assert state.is_success and state.json()["can_exit"]
            assert client.get(url).is_success

            launch(tmp_path, port, open_page=open_page, home=home)
            assert opened.get_nowait() == url
            with pytest.raises(RuntimeError, match="端口"):
                launch(tmp_path / "other", port, open_page=open_page, home=home)
            assert opened.empty()

            stored = client.post(url + "api/items", json={"kind": "todo", "title": "退出后保留"}).json()
            cross_site = client.post(url + "api/exit", headers={"Origin": "https://other.example"})
            assert cross_site.status_code == 403
            assert client.get(url + "api/state").is_success
        finally:
            assert client.post(url + "api/exit").json() == {"ok": True}
            worker.join(timeout=10)
    assert not worker.is_alive()

    assert not (tmp_path / "data").exists()
    store = Store(home / "data" / "calendar.sqlite3")
    with store.transaction() as db:
        assert get_item(db, stored["local_id"])["title"] == "退出后保留"


def test_home_resolution(monkeypatch, tmp_path):
    from workbench import home as module

    monkeypatch.setenv("AGENT_WORKBENCH_HOME", str(tmp_path / "custom"))
    assert module.home() == tmp_path / "custom"
    monkeypatch.setenv("AGENT_WORKBENCH_HOME", "  ")
    monkeypatch.setattr(module.Path, "home", classmethod(lambda cls: tmp_path / "user"))
    assert module.home() == tmp_path / "user" / "AgentWorkbench"


def test_previous_homes_are_the_old_defaults(monkeypatch, tmp_path):
    import importlib

    from workbench import home as module

    real = importlib.reload(module).previous_homes  # undo the conftest stand-in
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    monkeypatch.setattr(module.Path, "home", classmethod(lambda cls: tmp_path / "user"))
    assert real() == [tmp_path / "local" / "AgentWorkbench",
                      tmp_path / "user" / ".local" / "share" / "agent-workbench"]
    monkeypatch.delenv("LOCALAPPDATA")
    assert real() == [tmp_path / "user" / ".local" / "share" / "agent-workbench"]


def test_first_run_creates_config_and_data(tmp_path):
    from web.launcher import configured_port, prepare, PORT

    app, home = tmp_path / "app", tmp_path / "home"
    app.mkdir()
    (app / "config.example.json").write_text('{"outlook_client_id": ""}', encoding="utf-8")
    assert prepare(app, home) == []
    assert (home / "data").is_dir()
    assert not (app / "data").exists() and not (app / "config.json").exists()
    assert (home / "config.json").read_text(encoding="utf-8") == '{"outlook_client_id": ""}'
    assert "生成配置" in (home / "data" / "launcher.log").read_text(encoding="utf-8")
    assert configured_port(home) == PORT
    (home / "config.json").write_text('{"port": 28800}', encoding="utf-8")
    prepare(app, home)
    assert configured_port(home) == 28800
    (home / "config.json").write_text('{"port": "x"}', encoding="utf-8")
    with pytest.raises(ValueError):
        configured_port(home)


def test_port_falls_back_to_legacy_config_before_migration(tmp_path):
    from web.launcher import configured_port, PORT

    app, home = tmp_path / "app", tmp_path / "home"
    app.mkdir()
    assert configured_port(home, root=app) == PORT
    (app / "config.json").write_text('{"port": 28801}', encoding="utf-8")
    assert configured_port(home, root=app) == 28801
    home.mkdir()
    (home / "config.json").write_text('{"port": 28802}', encoding="utf-8")
    assert configured_port(home, root=app) == 28802


def legacy_app(tmp_path):
    app = tmp_path / "app"
    data = app / "data"
    (data / "vault-backups" / "2026").mkdir(parents=True)
    (data / "qa-T1").mkdir()
    files = {
        "config.json": '{"outlook_client_id": "", "project_sources": [{"path": "x"}]}',
        "config.example.json": '{"from": "example"}',
        "config.json.bak-1": "old",
        "data/calendar.sqlite3": "cal",
        "data/calendar.sqlite3-wal": "wal",
        "data/workbench.sqlite3": "wb",
        "data/workbench.sqlite3-shm": "shm",
        "data/other.sqlite3": "other",
        "data/board-layout.json": "{}",
        "data/vault-backups/2026/a.md": "backup",
        "data/qa-T1/calendar.sqlite3": "qa",
        "data/codex-launch-1.py": "x",
        "data/launcher.log": "log",
        "data/review-restart.log": "log",
    }
    for name, text in files.items():
        (app / name).write_text(text, encoding="utf-8")
    return app, files


def test_migration_copies_old_data_only(tmp_path):
    from workbench.home import prepare

    app, files = legacy_app(tmp_path)
    before = {name: (app / name).stat().st_mtime_ns for name in files}
    home = tmp_path / "home"
    copied = prepare(app, home)
    names = sorted(path.relative_to(home).as_posix() for path in home.rglob("*") if path.is_file())
    assert names == [
        "config.json", "data/board-layout.json", "data/calendar.sqlite3", "data/calendar.sqlite3-wal",
        "data/launcher.log", "data/vault-backups/2026/a.md", "data/workbench.sqlite3",
        "data/workbench.sqlite3-shm",
    ]
    assert len(copied) == 7
    assert (home / "config.json").read_text(encoding="utf-8") == files["config.json"]
    assert (home / "data" / "vault-backups" / "2026" / "a.md").read_text(encoding="utf-8") == "backup"
    log = (home / "data" / "launcher.log").read_text(encoding="utf-8")
    assert "迁移旧数据" in log and str(app / "data" / "calendar.sqlite3") in log
    # Old files stay exactly as they were.
    assert {name: (app / name).stat().st_mtime_ns for name in files} == before
    assert all((app / name).read_text(encoding="utf-8") == text for name, text in files.items())


def test_migration_never_overwrites_and_runs_once(tmp_path):
    from workbench.home import prepare

    app, _ = legacy_app(tmp_path)
    home = tmp_path / "home"
    (home / "data").mkdir(parents=True)
    (home / "config.json").write_text('{"mine": true}', encoding="utf-8")
    (home / "data" / "board-layout.json").write_text("mine", encoding="utf-8")
    prepare(app, home)
    assert (home / "config.json").read_text(encoding="utf-8") == '{"mine": true}'
    assert (home / "data" / "board-layout.json").read_text(encoding="utf-8") == "mine"
    assert (home / "data" / "calendar.sqlite3").read_text(encoding="utf-8") == "cal"
    # Once a database exists in the data home, the old folder is no longer read.
    (app / "data" / "vault-backups" / "2026" / "b.md").write_text("new", encoding="utf-8")
    (home / "data" / "calendar.sqlite3").write_text("changed", encoding="utf-8")
    assert prepare(app, home) == []
    assert not (home / "data" / "vault-backups" / "2026" / "b.md").exists()
    assert (home / "data" / "calendar.sqlite3").read_text(encoding="utf-8") == "changed"


def test_app_reads_config_and_databases_from_home(tmp_path):
    import json

    from fastapi.testclient import TestClient

    from web.app import create_app

    app, home = tmp_path / "app", tmp_path / "home"
    app.mkdir()
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"project_sources": []}), encoding="utf-8")
    client = TestClient(create_app(app, home=home))
    assert client.get("/api/state").is_success
    assert (home / "data" / "calendar.sqlite3").is_file()
    assert (home / "data" / "workbench.sqlite3").is_file()
    assert not (app / "data").exists()


def test_default_home_comes_from_environment(isolated_data_home):
    from fastapi.testclient import TestClient

    from web.app import create_app

    TestClient(create_app())
    assert (isolated_data_home / "data" / "calendar.sqlite3").is_file()


def test_migration_prefers_previous_data_home(tmp_path, previous_home):
    from web.launcher import configured_port
    from workbench.home import prepare

    app, _ = legacy_app(tmp_path)
    (previous_home / "data" / "vault-backups").mkdir(parents=True)
    (previous_home / "config.json").write_text('{"port": 28803, "from": "previous"}', encoding="utf-8")
    for name in ("calendar.sqlite3", "workbench.sqlite3", "board-layout.json", "launcher.log"):
        (previous_home / "data" / name).write_text("previous " + name, encoding="utf-8")
    (previous_home / "data" / "vault-backups" / "b.md").write_text("b", encoding="utf-8")
    home = tmp_path / "home"
    assert configured_port(home, root=app) == 28803
    copied = prepare(app, home)
    assert {source.parent for source, _ in copied} >= {previous_home, previous_home / "data"}
    assert all(previous_home in source.parents for source, _ in copied)
    assert (home / "config.json").read_text(encoding="utf-8") == '{"port": 28803, "from": "previous"}'
    assert (home / "data" / "calendar.sqlite3").read_text(encoding="utf-8") == "previous calendar.sqlite3"
    assert (home / "data" / "vault-backups" / "b.md").is_file()
    assert "previous launcher.log" not in (home / "data" / "launcher.log").read_text(encoding="utf-8")
    assert (previous_home / "data" / "calendar.sqlite3").read_text(encoding="utf-8") == "previous calendar.sqlite3"


def test_migration_skips_previous_home_without_databases(tmp_path, previous_home):
    from workbench.home import prepare

    app, files = legacy_app(tmp_path)
    previous_home.mkdir(parents=True)
    (previous_home / "config.json").write_text('{"from": "previous"}', encoding="utf-8")
    home = tmp_path / "home"
    prepare(app, home)
    assert (home / "config.json").read_text(encoding="utf-8") == files["config.json"]
    assert (home / "data" / "calendar.sqlite3").read_text(encoding="utf-8") == "cal"

