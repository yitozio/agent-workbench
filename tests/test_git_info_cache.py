from workbench import projects


def test_cached_git_info_reuses_result_within_ttl(monkeypatch):
    calls = []
    monkeypatch.setattr(projects, "git_info", lambda path: calls.append(path) or {"branch": "dev"})
    projects._git_info_cache.clear()
    now = [100.0]
    clock = lambda: now[0]
    assert projects.cached_git_info("x", ttl=5, clock=clock) == {"branch": "dev"}
    now[0] = 104.0
    projects.cached_git_info("x", ttl=5, clock=clock)
    assert calls == ["x"]
    now[0] = 106.0
    projects.cached_git_info("x", ttl=5, clock=clock)
    assert calls == ["x", "x"]


def test_git_infos_returns_every_path(monkeypatch):
    monkeypatch.setattr(projects, "git_info", lambda path: {"path": path})
    projects._git_info_cache.clear()
    result = projects.git_infos(["a", "b", "a"])
    assert result == {"a": {"path": "a"}, "b": {"path": "b"}}


def test_details_uses_cached_git_info_and_supports_refresh(tmp_path, monkeypatch):
    proj_dir = tmp_path / "demo"
    proj_dir.mkdir()
    calls = []
    monkeypatch.setattr(projects, "git_info", lambda path: calls.append(str(path)) or {"branch": f"b{len(calls)}"})
    projects._git_info_cache.clear()
    proj = {"id": "p1", "name": "demo", "path": str(proj_dir), "missing": False}
    first = projects.details(proj)
    second = projects.details(proj)
    refreshed = projects.details(proj, refresh=True)
    assert first["git"] == {"branch": "b1"}
    assert second["git"] == {"branch": "b1"}
    assert refreshed["git"] == {"branch": "b2"}
    assert len(calls) == 2


def test_read_task_cache_hits_and_invalidates_on_change(tmp_path, monkeypatch):
    from workbench import tasks

    tasks._TASK_CACHE.clear()
    task_file = tmp_path / "T261214-01.md"
    task_file.write_text("---\nid: T261214-01\ntitle: 初版\nstatus: draft\n---\n", encoding="utf-8")
    parse_calls = []
    orig_parse = tasks.parse

    def counted_parse(text):
        parse_calls.append(len(text))
        return orig_parse(text)

    monkeypatch.setattr(tasks, "parse", counted_parse)
    assert tasks.read_task(task_file)["title"] == "初版"
    assert tasks.read_task(task_file)["title"] == "初版"
    assert len(parse_calls) == 1
    task_file.write_text("---\nid: T261214-01\ntitle: 修改后标题\nstatus: draft\n---\n", encoding="utf-8")
    assert tasks.read_task(task_file)["title"] == "修改后标题"
    assert len(parse_calls) == 2


def test_projects_endpoint_lightweight_mode_skips_scan_and_git(tmp_path, monkeypatch):
    import json
    from fastapi.testclient import TestClient
    from web.app import create_app

    sources = tmp_path / "sources"
    (sources / "alpha").mkdir(parents=True)
    (tmp_path / "config.json").write_text(json.dumps({"project_sources": [{"path": str(sources), "label": "s"}]}), encoding="utf-8")
    app = create_app(home=tmp_path)
    client = TestClient(app)
    assert client.get("/api/projects").status_code == 200

    git_calls = []
    monkeypatch.setattr("web.app.git_infos", lambda paths: git_calls.append(list(paths)) or {})
    scan_calls = []
    orig_scan = app.state if hasattr(app, "state") else None
    from workbench.projects import Registry
    monkeypatch.setattr(Registry, "scan", lambda self: scan_calls.append(1))
    res = client.get("/api/projects?activity=false&git=false&scan=false")
    assert res.status_code == 200
    assert git_calls == [] and scan_calls == []
    assert res.json()["projects"][0]["git"] is None


def test_local_branches_and_git_info_skip_for_each_ref(tmp_path, monkeypatch):
    # 1. Loose ref + packed-refs in normal repo
    repo = tmp_path / "repo"
    (repo / ".git" / "refs" / "heads").mkdir(parents=True)
    (repo / ".git" / "refs" / "heads" / "dev").write_text("0" * 40 + "\n", encoding="utf-8")
    (repo / ".git" / "packed-refs").write_text("# pack\n" + "1" * 40 + " refs/heads/main\n", encoding="utf-8")
    assert projects._local_branches(repo) == {"dev", "main"}

    # 2. Worktree .git file pointing to commondir
    wt = tmp_path / "wt"
    wt.mkdir()
    wt_git = repo / ".git" / "worktrees" / "wt"
    wt_git.mkdir(parents=True)
    (wt_git / "commondir").write_text("../..\n", encoding="utf-8")
    (wt / ".git").write_text(f"gitdir: {wt_git}\n", encoding="utf-8")
    assert projects._local_branches(wt) == {"dev", "main"}

    calls = []

    def fake_git(path, *args):
        calls.append(args)
        if args[0] == "status":
            return "## dev\n"
        if args[0] == "log":
            return "2026-12-14T10:00:00+08:00\tinit\n"
        raise AssertionError(f"unexpected git call: {args}")

    monkeypatch.setattr(projects, "git", fake_git)
    info = projects.git_info(wt)
    assert info["missing_branches"] == []
    assert len(calls) == 2


def test_last_activity_reuses_git_infos_without_git_calls(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    monkeypatch.setattr(projects, "git", lambda *a: (_ for _ in ()).throw(AssertionError("should not call git")))
    projects._modified_at_cache.clear()
    proj = {"id": "p1", "name": "repo", "path": str(repo), "missing": False}
    res = projects.with_activity([proj], {str(repo): {"last_commit_at": "2026-12-14T12:00:00+08:00"}})
    assert res[0]["last_activity"] >= "2026-12-14T12:00:00"


def test_cached_git_info_stale_while_revalidate(monkeypatch):
    import time as py_time

    calls = []
    monkeypatch.setattr(projects, "git_info", lambda path: calls.append(path) or {"n": len(calls)})
    projects._git_info_cache.clear()
    projects._git_refreshing.clear()
    now = [100.0]
    clock = lambda: now[0]
    assert projects.cached_git_info("swr", ttl=60, clock=clock, stale_ok=True) == {"n": 1}
    now[0] = 200.0
    # Stale hit returns old value immediately and triggers background refresh
    assert projects.cached_git_info("swr", ttl=60, clock=clock, stale_ok=True) == {"n": 1}
    deadline = py_time.monotonic() + 2.0
    while (len(calls) < 2 or "swr" in projects._git_refreshing) and py_time.monotonic() < deadline:
        py_time.sleep(0.02)
    assert len(calls) == 2
    assert projects.cached_git_info("swr", ttl=60, clock=clock, stale_ok=True) == {"n": 2}


def test_registry_scan_throttle_and_force(tmp_path):
    sources = tmp_path / "sources"
    (sources / "p1").mkdir(parents=True)
    reg = projects.Registry(tmp_path / "wb.sqlite3", [{"path": str(sources), "label": "s"}],
                            config_path=tmp_path / "config.json")
    now = [100.0]
    clock = lambda: now[0]
    reg.scan(force=True, clock=clock)
    (sources / "p2").mkdir()
    assert reg.scan(force=False, clock=clock) == []  # throttled within 30s
    assert len(reg.projects()) == 1
    discovered = reg.scan(force=True, clock=clock)  # forced scan picks up p2
    assert len(discovered) == 1 and len(reg.projects()) == 2


def test_read_progress_and_readme_caches_invalidate_on_change(tmp_path, monkeypatch):
    from workbench import progress

    progress._PROGRESS_CACHE.clear()
    projects.readme_paragraph.cache_clear()
    root = tmp_path / "proj"
    root.mkdir()
    (root / "PROGRESS.md").write_text("# Task: demo\n\n## Status\n\nin-progress\n", encoding="utf-8")
    (root / "README.md").write_text("# Demo\n\n第一版简介。\n", encoding="utf-8")
    parse_calls = []
    orig_parse_task = progress.parse_task
    monkeypatch.setattr(progress, "parse_task", lambda txt: parse_calls.append(1) or orig_parse_task(txt))

    assert progress.read_progress(root)["tasks"][0]["status"] == "in-progress"
    assert progress.read_progress(root)["tasks"][0]["status"] == "in-progress"
    assert len(parse_calls) == 1
    (root / "PROGRESS.md").write_text("# Task: demo\n\n## Status\n\ndone\n", encoding="utf-8")
    assert progress.read_progress(root)["tasks"][0]["status"] == "done"
    assert len(parse_calls) == 2

    assert projects.readme_description(root) == "第一版简介。"
    (root / "README.md").write_text("# Demo\n\n更新后简介。\n", encoding="utf-8")
    assert projects.readme_description(root) == "更新后简介。"


def test_git_setup_invalidates_cache_and_verifies(tmp_path):
    import json
    import subprocess
    from fastapi.testclient import TestClient
    from web.app import create_app

    sources = tmp_path / "sources"
    nongit = sources / "nongit-demo"
    nongit.mkdir(parents=True)
    (nongit / "README.md").write_text("hello\n", encoding="utf-8")

    nodev = sources / "nodev-demo"
    nodev.mkdir(parents=True)
    (nodev / "a.txt").write_text("a\n", encoding="utf-8")
    subprocess.run(["git", "init", "-b", "main"], cwd=nodev, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Tester"], cwd=nodev, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=nodev, check=True, capture_output=True)
    subprocess.run(["git", "add", "."], cwd=nodev, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=nodev, check=True, capture_output=True)

    (tmp_path / "config.json").write_text(json.dumps({"project_sources": [{"path": str(sources), "label": "s"}]}), encoding="utf-8")
    projects._git_info_cache.clear()
    client = TestClient(create_app(home=tmp_path))

    # Warm caches before git-setup
    initial = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    assert initial["nongit-demo"]["git"] is None
    assert initial["nodev-demo"]["git"]["missing_branches"] == ["dev"]

    # Activate both so they appear on /api/board too
    for name in ("nongit-demo", "nodev-demo"):
        client.post(f"/api/projects/{initial[name]['id']}/status", json={"status": "active"})

    # 1. Direct POST initialize without token
    r1 = client.post(f"/api/projects/{initial['nongit-demo']['id']}/git-setup", json={"initialize": True})
    assert r1.status_code == 200, r1.text
    b1 = r1.json()
    assert b1["verified"] is True
    assert b1["git"]["branch"] == "dev"
    assert b1["git"]["missing_branches"] == []

    # 2. Direct POST add missing dev without token
    r2 = client.post(f"/api/projects/{initial['nodev-demo']['id']}/git-setup", json={"initialize": False})
    assert r2.status_code == 200, r2.text
    b2 = r2.json()
    assert b2["verified"] is True
    assert b2["git"]["missing_branches"] == []

    # Immediate GET /api/projects & /api/board reflect fresh git state (not stale 60s cache)
    after_projects = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    assert after_projects["nongit-demo"]["git"]["branch"] == "dev"
    assert after_projects["nongit-demo"]["git"]["missing_branches"] == []
    assert after_projects["nodev-demo"]["git"]["missing_branches"] == []

    board = {p["name"]: p for p in client.get("/api/board").json()["projects"]}
    if board:
        for name in ("nongit-demo", "nodev-demo"):
            if name in board:
                assert board[name]["git"]["missing_branches"] == []
