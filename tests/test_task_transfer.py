from pathlib import Path
from test_project_todo_move import fixture, PNG


def test_task_transfer(tmp_path, monkeypatch):
    client, source, target = fixture(tmp_path)
    def create(project, title, depends=""):
        response = client.post(f"/api/projects/{project['id']}/tasks", json={"title": title, "depends": depends})
        response.raise_for_status()
        return response.json()
    anchor = create(target, "anchor")
    collision = create(source, "collision")
    first = create(source, "first")
    second = create(source, "second", first["id"])
    path = Path(first["file"])
    original = path.read_bytes()
    relative = f"assets/{first['id']}/image.png"
    image = path.parent / relative
    image.parent.mkdir(parents=True)
    image.write_bytes(PNG)
    path.write_bytes(original + f"\n![image]({relative})\n".encode())
    endpoint = f"/api/projects/{source['id']}/task-transfer"
    def move(ids, **extra):
        return client.post(endpoint, json={"ids": ids, "target_id": target["id"], "target": anchor["id"], "after": True, **extra})
    response = move([collision["id"]])
    assert response.status_code == 200, response.text
    new_id = response.json()["id_mapping"][collision["id"]]
    assert new_id not in {anchor["id"], first["id"], second["id"]}
    assert not Path(collision["file"]).exists()
    assert Path(anchor["file"]).exists()
    response = move([first["id"]])
    assert response.status_code == 400
    assert "跨项目依赖" in response.json()["detail"]
    old_unlink = Path.unlink
    def fail_unlink(self, *args, **kwargs):
        if self == Path(second["file"]):
            raise PermissionError("simulated write failure")
        return old_unlink(self, *args, **kwargs)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", fail_unlink)
        assert move([second["id"], first["id"]]).status_code == 400
    assert path.exists() and Path(second["file"]).exists()
    assert image.read_bytes() == PNG
    response = move([second["id"], first["id"]])
    assert response.status_code == 200, response.text
    tasks = response.json()["tasks"]
    assert [t["id"] for t in tasks] == [anchor["id"], first["id"], second["id"], new_id]
    assert not path.exists() and not Path(second["file"]).exists()
    assert tasks[2]["depends"] == first["id"]
    moved = Path(tasks[1]["file"]).read_text(encoding="utf-8")
    ref = moved.split("![image](")[1].split(")")[0]
    assert client.get("/api/tasks/image", params={"project_id": target["id"], "path": ref}).content == PNG
    assert move([first["id"], second["id"]]).status_code == 400

def test_transfer_empty_and_before(tmp_path):
    client, source, target = fixture(tmp_path)
    def create(title):
        return client.post(f"/api/projects/{source['id']}/tasks", json={"title": title}).json()
    first, second, active = [create(name) for name in ("first", "second", "active")]
    path = Path(active["file"])
    path.write_text(path.read_text(encoding="utf-8").replace("status: draft", "status: in-progress"), encoding="utf-8")
    endpoint = f"/api/projects/{source['id']}/task-transfer"
    def move(task, **extra):
        return client.post(endpoint, json={"ids": [task["id"]], "target_id": target["id"], **extra})
    assert move(active).status_code == 400
    assert move(first).status_code == 200
    result = move(second, target=first["id"], after=False)
    assert result.status_code == 200
    assert [task["id"] for task in result.json()["tasks"]] == [second["id"], first["id"]]


def test_transfer_returned_approved_with_historical_delivery(tmp_path):
    client, source, target = fixture(tmp_path)
    task = client.post(f"/api/projects/{source['id']}/tasks", json={"title": "returned"}).json()
    path = Path(task["file"])
    record = f"交付：仓库 {source['path']}，分支 agent/{task['id']}，提交 9138106，基于 dev@f6065ed"
    content = path.read_text(encoding="utf-8")
    content = content.replace("status: draft", "status: review")
    content = content.replace("## 执行记录", "## 执行记录\n\n" + record)
    path.write_text(content, encoding="utf-8")
    endpoint = f"/api/projects/{source['id']}/task-transfer"
    payload = {"ids": [task["id"]], "target_id": target["id"]}
    refused = client.post(endpoint, json=payload)
    assert refused.status_code == 400
    assert "Git 审核交付" in refused.json()["detail"]
    content = content.replace("status: review", "status: approved")
    path.write_text(content, encoding="utf-8")
    result = client.post(endpoint, json=payload)
    assert result.status_code == 200, result.text
    moved = result.json()["tasks"][0]
    assert moved["status"] == "approved"
    assert moved["review_delivery"]["commit"] == "9138106"
    assert Path(moved["file"]).read_text(encoding="utf-8") == content
    assert not path.exists()

def test_transfer_pack_remaps_conflicting_dependencies(tmp_path, monkeypatch):
    client, source, target = fixture(tmp_path)
    def create(project, title, depends=""):
        return client.post(f"/api/projects/{project['id']}/tasks",
                           json={"title": title, "depends": depends}).json()
    anchor = create(target, "original")
    first = create(source, "first")
    second = create(source, "second", first["id"])
    original = Path(anchor["file"]).read_bytes()
    pack = {"id": "pack-group", "name": "group", "color": "#112233", "tasks": [first["id"], second["id"]]}
    response = client.put(f"/api/projects/{source['id']}/task-packs", json={"task_packs": [pack]})
    assert response.status_code == 200, response.text
    endpoint = f"/api/projects/{source['id']}/task-transfer"
    payload = {"ids": pack["tasks"], "target_id": target["id"]}
    old_open = Path.open
    def occupied(self, mode="r", *args, **kwargs):
        if mode == "xb" and self.suffix == ".md":
            raise FileExistsError("simulated concurrent claim")
        return old_open(self, mode, *args, **kwargs)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "open", occupied)
        assert client.post(endpoint, json=payload).status_code == 400
    assert Path(first["file"]).exists() and Path(second["file"]).exists()
    result = client.post(endpoint, json=payload)
    assert result.status_code == 200, result.text
    mapping = result.json()["id_mapping"]
    assert mapping[first["id"]] not in {first["id"], second["id"]}
    assert mapping[second["id"]] == second["id"]
    tasks = result.json()["tasks"]
    assert [task["id"] for task in tasks] == [anchor["id"], mapping[first["id"]], second["id"]]
    assert tasks[2]["depends"] == mapping[first["id"]]
    assert Path(anchor["file"]).read_bytes() == original
    assert not Path(first["file"]).exists() and not Path(second["file"]).exists()
    packs = client.get(f"/api/projects/{target['id']}").json()["task_packs"]
    assert packs[0]["tasks"] == [mapping[first["id"]], second["id"]]
    assert client.get(f"/api/projects/{source['id']}").json()["task_packs"] == []
    assert client.post(endpoint, json=payload).status_code == 400
