import json
import os
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from fastapi.testclient import TestClient

from test_workflow import Mailbox
from web.app import create_app
from workbench.folder import read_todos


def test_obsidian_move_picker(tmp_path):
    if not os.environ.get("WORKBENCH_PLAYWRIGHT"):
        pytest.skip("Set WORKBENCH_PLAYWRIGHT to run the browser regression")
    source = tmp_path / "source"
    vault = tmp_path / "independent" / "Notes"
    (vault / ".obsidian").mkdir(parents=True)
    for name in ["Notes", "Origin", "Dormant", "Missing", *[f"Project {i:02}" for i in range(15)]]:
        (source / name).mkdir(parents=True)
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({
        "project_sources": [{"path": str(source), "label": "Source alias"}],
        "project_extra_paths": [str(vault)],
        "write_allowlist": {"todo_lists": ["test-list"]},
    }), encoding="utf-8")
    mailbox = Mailbox()
    mailbox.seed("todo", "test-list", "notes-item", title="整理笔记")
    initial_updates = list(mailbox.updates)
    app = create_app(home=home, connector_factory=lambda: mailbox)
    client = TestClient(app)
    client.post("/api/outlook/pull").raise_for_status()
    projects = client.get("/api/projects").json()["projects"]
    ids = {p["name"]: p["id"] for p in projects if p["source"] == "Source alias"}
    vault_id = next(p["id"] for p in projects if p["path"] == str(vault))
    active = [p["id"] for p in projects if p["id"] != vault_id and p["name"] != "Dormant"]
    client.post("/api/projects", json={"ids": active, "status": "active"}).raise_for_status()
    client.post("/api/projects", json={"ids": [vault_id, ids["Dormant"]], "status": "dormant"}).raise_for_status()
    (source / "Missing").rmdir()
    client.post("/api/projects/rescan").raise_for_status()
    todo = client.post(f"/api/projects/{ids['Origin']}/todos", json={"title": "Project notes"}).json()
    config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.05)
        assert server.started
        port = server.servers[0].sockets[0].getsockname()[1]
        subprocess.run(["node", str(Path(__file__).with_name("obsidian_move_browser.cjs")),
                        f"http://127.0.0.1:{port}", vault_id, ids["Origin"], str(todo["id"])],
                       check=True, env=os.environ.copy())
        assert [row["title"] for row in read_todos(vault)] == ["整理笔记", "Project notes"]
        assert not read_todos(source / "Notes")
        assert not read_todos(source / "Origin")
        state = client.get("/api/state").json()
        moved = next(item for item in state["items"] if item["title"] == "整理笔记")
        assert moved["status"] == "completed" and state["moved"][str(moved["local_id"])] == "Notes"
        assert mailbox.updates == initial_updates
    finally:
        server.should_exit = True
        thread.join(timeout=10)
