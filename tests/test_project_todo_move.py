import base64
import json
from pathlib import Path

from fastapi.testclient import TestClient

from web.app import create_app
from workbench import projects
from workbench.folder import read_todos

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB3szAAAAAElFTkSuQmCC")


def fixture(tmp_path):
    root = tmp_path / "projects"
    for name in ("源项目", "目标项目"):
        (root / name).mkdir(parents=True)
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"project_sources": [{"path": str(root), "label": "测试"}]}), encoding="utf-8")
    client = TestClient(create_app(home=home))
    found = client.get("/api/projects").json()["projects"]
    for entry in found:
        client.post("/api/projects", json={"ids": [entry["id"]], "status": "active"}).raise_for_status()
    return client, *[{**next(entry for entry in found if entry["name"] == name), "folder": root / name}
                     for name in ("源项目", "目标项目")]


def add(client, project, title, notes=""):
    return client.post(f"/api/projects/{project['id']}/todos", json={"title": title, "notes": notes}).json()


def move(client, source, target, *items):
    response = client.post("/api/project-todos/move", json={"target_id": target["id"],
        "items": [{"id": item["id"], "source_id": source["id"]} for item in items]})
    response.raise_for_status()
    return response.json()


def test_move_preserves_metadata_copies_shared_images_and_retries(tmp_path):
    client, source, target = fixture(tmp_path)
    first = add(client, source, "带图待办")
    second = add(client, source, "保留共享引用")
    third = add(client, source, "第二条")
    relative = f"todo-assets/{first['id']}/图片.png"
    other = f"todo-assets/{first['id']}/另外.png"
    for name in (relative, other):
        file = source["folder"] / ".workbench" / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(PNG)
    collision = target["folder"] / ".workbench" / relative
    collision.parent.mkdir(parents=True)
    collision.write_bytes(b"existing")
    notes = f"![甲]({relative})\n![重复]({relative})\n![乙]({other})\n![外链](https://example.invalid/pic.png)"
    endpoint = f"/api/project-todos/{first['id']}"
    completed = client.patch(endpoint, json={"status": "done", "notes": notes}).json()
    client.patch(f"/api/project-todos/{second['id']}", json={"notes": notes}).raise_for_status()
    client.patch("/api/project-todos/{}".format(third["id"]), json={"notes": notes}).raise_for_status()
    result = move(client, source, target, first, third)
    assert not result["failures"], result
    moved = result["moved"][0]
    assert moved["id"] == first["id"] and moved["done_at"] == completed["done_at"]
    assert moved["created_at"] == completed["created_at"] and moved["status"] == "done"
    assert moved["notes"].splitlines()[0].split("(")[1] == moved["notes"].splitlines()[1].split("(")[1]
    assert "https://example.invalid/pic.png" in moved["notes"]
    assert collision.read_bytes() == b"existing"
    for line in moved["notes"].splitlines()[:3]:
        reference = line.split("(", 1)[1].rstrip(")")
        assert client.get("/api/project-todos/image", params={"project_id": target["id"], "path": reference}).content == PNG
    assert len(move(client, source, target, first, third)["moved"]) == 2
    assert len(read_todos(target["folder"])) == 2
    assert read_todos(source["folder"])[0]["notes"] == notes
    converted = client.post(f"/api/projects/{target['id']}/tasks", json={"title": "转任务", "from_todo": third["id"], "notes": result["moved"][1]["notes"]})
    assert converted.status_code == 200
    relative_task_image = converted.json()["sections"]["说明"].splitlines()[0].split("(", 1)[1].rstrip(")")
    assert client.get("/api/tasks/image", params={"project_id": target["id"], "path": relative_task_image}).content == PNG


def test_move_rejects_invalid_images_and_restores_target_after_source_write_error(tmp_path, monkeypatch):
    client, source, target = fixture(tmp_path)
    missing = add(client, source, "缺图", "![图](todo-assets/1/missing.png)")
    traversal = add(client, source, "越界", "![图](todo-assets/1/../private.png)")
    valid = add(client, source, "可重试")
    result = move(client, source, target, missing, traversal)
    assert not result["moved"] and {row["id"] for row in result["failures"]} == {missing["id"], traversal["id"]}
    original = projects.write_todos

    def source_write_error(folder, rows):
        if Path(folder) == source["folder"]:
            raise PermissionError("模拟源目录只读")
        original(folder, rows)

    def target_write_error(folder, rows):
        if Path(folder) == target["folder"]:
            raise PermissionError("模拟目标目录只读")
        original(folder, rows)

    monkeypatch.setattr(projects, "write_todos", target_write_error)
    rejected = move(client, source, target, valid)
    assert not rejected["moved"] and "目标目录只读" in rejected["failures"][0]["error"]
    assert any(row["id"] == valid["id"] for row in read_todos(source["folder"]))
    monkeypatch.setattr(projects, "write_todos", source_write_error)
    result = move(client, source, target, valid)
    assert not result["moved"] and "只读" in result["failures"][0]["error"]
    assert read_todos(target["folder"]) in (None, [])
    assert {row["id"] for row in read_todos(source["folder"])} == {missing["id"], traversal["id"], valid["id"]}
    monkeypatch.setattr(projects, "write_todos", original)
    assert len(move(client, source, target, valid)["moved"]) == 1
