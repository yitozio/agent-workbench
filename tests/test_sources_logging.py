"""T261208-09: adding a project source must not fail as a whole, and server errors go to workbench.log."""

import json
import logging
from logging.handlers import RotatingFileHandler

from fastapi.testclient import TestClient

from web.app import create_app, lifecycle_log
from workbench import logs
from workbench.projects import Registry, sources_from


def make_home(tmp_path, sources=()):
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"project_sources": list(sources)}, ensure_ascii=False),
                                      encoding="utf-8")
    return home


def flush_log():
    for handler in logs.logger.handlers:
        handler.flush()


def test_new_source_with_broken_todos_still_registers_other_projects(tmp_path):
    first = tmp_path / "代码 仓库"
    (first / "alpha").mkdir(parents=True)
    home = make_home(tmp_path, [{"path": str(first), "label": "代码仓库"}])
    added = tmp_path / "新 来源"
    (added / "good").mkdir(parents=True)
    broken = added / "broken" / ".workbench"
    broken.mkdir(parents=True)
    # An id too large for SQLite used to raise OverflowError and fail the whole request.
    (broken / "todos.md").write_text("- [ ] 坏的待办 <!-- id:99999999999999999999999 -->\n", encoding="utf-8")
    client = TestClient(create_app(home=home))

    response = client.put("/api/project-sources", json={"sources": [
        {"path": str(first), "label": "代码仓库"}, {"path": f'"{added}\\"', "label": "  "}]})

    assert response.status_code == 200, response.text
    assert response.json()["sources"][-1] == {"path": str(added), "label": "新 来源"}
    projects = {p["name"]: p for p in client.get("/api/projects").json()["projects"]}
    assert {"alpha", "good", "broken"} <= set(projects)
    assert projects["good"]["source"] == "新 来源" and projects["good"]["sync_error"] is None
    assert "读取 .workbench 文件失败" in projects["broken"]["sync_error"]
    flush_log()
    text = logs.log_path(home).read_text(encoding="utf-8")
    assert str(added / "broken") in text and "OverflowError" in text


def test_drive_root_source_gets_a_label(tmp_path, monkeypatch):
    assert sources_from([{"path": "E:\\"}]) == [{"path": "E:\\", "label": "E:\\"}]
    home = make_home(tmp_path)
    registry = Registry(home / "data" / "workbench.sqlite3", [], home / "config.json")
    monkeypatch.setattr(registry, "scan", lambda: [])  # do not walk a real drive
    root = tmp_path.anchor
    assert registry.set_sources([{"path": root, "label": ""}]) == [{"path": root, "label": root}]


def test_config_written_while_another_program_holds_it_open(tmp_path):
    home = make_home(tmp_path)
    registry = Registry(home / "data" / "workbench.sqlite3", [], home / "config.json")
    # Python opens files without delete sharing on Windows, like start-hidden.wsf did, so
    # replacing config.json fails there; the write must still succeed.
    with open(home / "config.json", encoding="utf-8") as held:
        registry.write_config("project_sources", [{"path": "D:\\x", "label": "x"}])
        held.read()
    saved = json.loads((home / "config.json").read_text(encoding="utf-8"))
    assert saved["project_sources"] == [{"path": "D:\\x", "label": "x"}]
    assert not (home / "config.json.tmp").exists()


def test_errors_are_written_to_workbench_log(tmp_path, monkeypatch):
    home = make_home(tmp_path)
    (home / "config.json").write_text(json.dumps({"log_level": "debug"}), encoding="utf-8")
    client = TestClient(create_app(home=home), raise_server_exceptions=False)
    assert logs.logger.level == logging.DEBUG

    missing = tmp_path / "不存在的目录"
    bad = client.put("/api/project-sources", json={"sources": [{"path": str(missing)}]})
    assert bad.status_code == 400 and "目录不存在" in bad.json()["detail"]

    def boom(self, sources):
        raise RuntimeError("模拟的内部错误")

    monkeypatch.setattr(Registry, "set_sources", boom)
    crash = client.put("/api/project-sources", json={"sources": []})
    assert crash.status_code == 500
    assert crash.json()["log"] is True
    assert crash.json()["detail"].startswith("服务器内部错误（HTTP 500），详情见日志")
    lifecycle_log("服务启动（测试）")

    flush_log()
    text = logs.log_path(home).read_text(encoding="utf-8")
    assert "INFO 服务启动（测试）" in text
    assert f"PUT /api/project-sources → 400 目录不存在或无法访问：{missing}" in text
    assert "PUT /api/project-sources → 500 RuntimeError: 模拟的内部错误" in text
    assert "Traceback (most recent call last)" in text and "in boom" in text


def test_log_level_and_rotation_settings(tmp_path):
    assert logs.level_from(None) == "INFO" and logs.level_from("warning") == "WARNING"
    assert logs.level_from("loud") == "INFO"
    path = logs.setup(tmp_path)
    handler = next(h for h in logs.logger.handlers if isinstance(h, RotatingFileHandler))
    assert path == tmp_path / "data" / "workbench.log"
    assert handler.maxBytes == 1024 * 1024 and handler.backupCount == 5 and handler.encoding == "utf-8"
