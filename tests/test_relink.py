"""T261208-06: projects whose folder was renamed or moved outside the workbench, and moved sources."""

import json
import os
import subprocess

from fastapi.testclient import TestClient

from web.app import create_app


def git(path, *args):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", str(path), *args],
                   check=True, capture_output=True)


def setup_home(tmp_path):
    first, second = tmp_path / "代码", tmp_path / "论文"
    old = first / "260618_旧名"
    (old / ".workbench" / "tasks").mkdir(parents=True)
    (old / ".workbench" / "tasks" / "T260618-01.md").write_text("---\nid: T260618-01\nstatus: todo\n---\n", encoding="utf-8")
    git(old, "init", "-q", "-b", "main")
    (old / "a.txt").write_text("a", encoding="utf-8")
    git(old, "add", "a.txt")
    git(old, "commit", "-q", "-m", "init")
    (first / "260618_别的项目").mkdir()
    (first / "250101_无关").mkdir()
    (second / "其他").mkdir(parents=True)
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"project_sources": [
        {"path": str(first), "label": "代码"}, {"path": str(second), "label": "论文"}]}, ensure_ascii=False),
        encoding="utf-8")
    client = TestClient(create_app(home=home))
    ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
    pid = ids["260618_旧名"]
    client.post("/api/projects", json={"ids": [pid], "status": "active", "note": "保留的备注"})
    client.post(f"/api/projects/{pid}/todos", json={"title": "迁过去的待办"})
    from web import app as web_app  # noqa: F401
    import sqlite3
    db = sqlite3.connect(home / "data" / "workbench.sqlite3")
    with db:
        db.execute("INSERT INTO agents (name, role, tool, scope) VALUES ('a', 'executor', 'claude', ?)",
                   (json.dumps([pid]),))
    db.close()
    return client, home, first, second, old, pid


def projects(client):
    return {p["name"]: p for p in client.get("/api/projects").json()["projects"]}


def test_renamed_folder_is_found_and_relinked(tmp_path):
    client, home, first, _, old, pid = setup_home(tmp_path)
    new = first / "260618_新名"
    os.rename(old, new)
    client.post("/api/projects/rescan")
    rows = projects(client)
    assert rows["260618_旧名"]["missing"] and rows["260618_新名"]["is_new"]
    new_id = rows["260618_新名"]["id"]

    candidates = client.get(f"/api/projects/{pid}/relink-candidates").json()["candidates"]
    assert candidates[0]["path"] == str(new)
    reasons = " ".join(candidates[0]["reasons"])
    assert "开头编号相同（260618_）" in reasons and "git 首个提交相同" in reasons
    assert ".workbench/note.md 与保存的备注一致" in reasons and "Agent 任务" in reasons
    assert len(candidates) <= 5 and all(c["reasons"] for c in candidates)

    result = client.post(f"/api/projects/{pid}/relink", json={"path": str(new)}).json()
    assert result["projects"][0]["id"] == new_id and result["undo"]
    rows = projects(client)
    assert "260618_旧名" not in rows
    project = rows["260618_新名"]
    assert project["status"] == "active" and project["note"] == "保留的备注" and not project["missing"]
    todos = client.get("/api/project-todos?status=open").json()["todos"]
    assert [t["title"] for t in todos if t["project_id"] == new_id] == ["迁过去的待办"]
    import sqlite3
    db = sqlite3.connect(home / "data" / "workbench.sqlite3")
    assert json.loads(db.execute("SELECT scope FROM agents").fetchone()[0]) == [new_id]
    assert db.execute("SELECT COUNT(*) FROM projects WHERE id IN (?, ?)", (pid, new_id)).fetchone()[0] == 1
    db.close()

    client.post("/api/project-relink/undo", json={"token": result["undo"]})
    rows = projects(client)
    assert rows["260618_旧名"]["missing"] and rows["260618_旧名"]["status"] == "active"
    assert client.post("/api/project-relink/undo", json={"token": result["undo"]}).status_code == 400


def test_moved_to_other_source_and_batch_plan(tmp_path):
    client, _, first, second, old, pid = setup_home(tmp_path)
    os.rename(old, second / old.name)
    client.post("/api/projects/rescan")
    by_id = {p["id"]: p for p in client.get("/api/projects").json()["projects"]}
    assert by_id[pid]["missing"]
    plan = client.post("/api/project-relink/plan", json={"ids": [pid]}).json()
    assert [pair["target"]["path"] for pair in plan["pairs"]] == [str(second / old.name)]
    assert "文件夹名称相同" in plan["pairs"][0]["target"]["reasons"][0]
    applied = client.post("/api/project-relink/apply", json={"pairs": [
        {"id": pid, "path": str(second / old.name)}]}).json()
    assert applied["projects"][0]["source"] == "论文" and applied["projects"][0]["status"] == "active"


def test_locate_rejects_bad_paths_and_unregister_keeps_files(tmp_path):
    client, _, first, _, old, pid = setup_home(tmp_path)
    moved = tmp_path / "别处" / old.name
    moved.parent.mkdir()
    os.rename(old, moved)
    projects(client)
    url = f"/api/projects/{pid}/relink"
    assert "不存在" in client.post(url, json={"path": str(tmp_path / "nope")}).json()["detail"]
    outside = client.post(url, json={"path": str(moved)})
    assert outside.status_code == 400 and "来源目录" in outside.json()["detail"]
    assert client.post(url, json={"path": "relative"}).status_code == 400

    exported = client.get(f"/api/projects/{pid}/todos.md")
    assert exported.status_code == 200 and "迁过去的待办" in exported.text
    removed = client.post(f"/api/projects/{pid}/unregister").json()
    assert removed["todos"] == 1
    assert "260618_旧名" not in projects(client)
    assert (moved / "a.txt").exists() and (moved / ".workbench" / "tasks" / "T260618-01.md").exists()
    other = projects(client)["260618_别的项目"]["id"]
    assert client.post(f"/api/projects/{other}/unregister").status_code == 400


def test_moved_source_is_relocated_with_its_projects(tmp_path):
    client, home, first, _, old, pid = setup_home(tmp_path)
    renamed = tmp_path / "代码仓库"
    os.rename(first, renamed)
    client.post("/api/projects/rescan")
    data = client.get("/api/projects").json()
    assert data["missing_sources"] == [str(first)]
    assert {p["name"]: p for p in data["projects"]}["260618_旧名"]["missing"]
    candidates = client.get("/api/project-sources/candidates", params={"path": str(first)}).json()["candidates"]
    assert candidates[0]["path"] == str(renamed) and candidates[0]["matches"] == 3

    result = client.post("/api/project-sources/relocate", json={"path": str(first), "new_path": str(renamed)}).json()
    assert result["relinked"] == 3 and result["unmatched"] == []
    assert result["sources"][0] == {"path": str(renamed), "label": "代码"}
    rows = projects(client)
    assert rows["260618_旧名"]["status"] == "active" and rows["260618_旧名"]["note"] == "保留的备注"
    assert not any(p["missing"] for p in rows.values())
    assert client.get("/api/projects").json()["missing_sources"] == []
