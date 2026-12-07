import json
from datetime import date

from fastapi.testclient import TestClient

from core.quick import parse_text
from web.app import create_app

SUNDAY = date(2026, 11, 29)


def rows(text, kind="event"):
    return [(r["kind"], r["date"], r["time"], r["title"], r["location"], r["notes"]) for r in parse_text(text, SUNDAY, kind)]


def test_parse_dates_times_places_and_notes():
    assert rows("""明天下午2点半到4点 项目评审 在3楼会议室
1. 12月3日 14:00 和王老师讨论论文（带上打印稿）
- 下周三前提交基金申请书
周五 9:30 组会 @A栋201 备注：准备PPT
12/5 晚上7点 吃饭 地点：海底捞
后天上午十点 去医院复查
2027-01-05 年会""") == [
        ("event", "2026-11-30", "14:30-16:00", "项目评审", "3楼会议室", ""),
        ("event", "2026-12-03", "14:00", "和王老师讨论论文", "", "带上打印稿"),
        ("todo", "2026-12-02", "", "提交基金申请书", "", ""),
        ("event", "2026-12-04", "09:30", "组会", "A栋201", "准备PPT"),
        ("event", "2026-12-05", "19:00", "吃饭", "海底捞", ""),
        ("event", "2026-12-01", "10:00", "去医院复查", "", ""),
        ("event", "2027-01-05", "", "年会", "", ""),
    ]


def test_parse_defaults_and_todo_page():
    parsed = parse_text("买牛奶\n1月5日 交材料", SUNDAY, "todo")
    assert parsed[0]["kind"] == "todo" and parsed[0]["date"] == "2026-11-29" and parsed[0]["hint"]
    assert parsed[1]["date"] == "2027-01-05" and parsed[1]["time"] == ""


def test_quick_api_previews_and_adds(tmp_path):
    (tmp_path / "config.json").write_text(json.dumps({"project_sources": []}), encoding="utf-8")
    client = TestClient(create_app(home=tmp_path))
    preview = client.post("/api/quick/parse", json={"text": "明天 15:00 开会 在B201\n周五前 交报告", "kind": "event"}).json()
    assert [row["kind"] for row in preview["rows"]] == ["event", "todo"]
    assert [check["status"] for check in preview["checks"]] == ["new", "new"]
    assert client.post("/api/quick/parse", json={"text": "  \n "}).status_code == 400

    edited = preview["rows"]
    edited[0]["title"] = "项目会"
    bad = {**edited[0], "time": "25点"}
    checks = client.post("/api/quick/check", json={"rows": [*edited, bad]}).json()["checks"]
    assert [check["status"] for check in checks] == ["new", "new", "error"]

    result = client.post("/api/quick/commit", json={"rows": edited}).json()
    assert result["created"] == 2
    titles = {item["title"]: item for item in client.get("/api/state").json()["items"]}
    assert titles["项目会"]["location"] == "B201" and titles["交报告"]["kind"] == "todo"
    again = client.post("/api/quick/commit", json={"rows": edited}).json()
    assert again["created"] == 0 and {check["status"] for check in again["checks"]} == {"duplicate"}


def test_move_outlook_todos_to_project(tmp_path):
    repos = tmp_path / "repos"
    (repos / "alpha").mkdir(parents=True)
    (tmp_path / "config.json").write_text(json.dumps({"project_sources": [{"path": str(repos), "label": "代码"}]}),
                                          encoding="utf-8")
    client = TestClient(create_app(home=tmp_path))
    client.post("/api/quick/commit", json={"rows": [
        {"kind": "todo", "date": "2026-12-02", "title": "交报告", "notes": "附表"},
        {"kind": "event", "date": "2026-12-02", "time": "10:00", "title": "开会"},
    ]})
    items = {item["title"]: item for item in client.get("/api/state").json()["items"]}
    alpha = client.get("/api/projects").json()["projects"][0]["id"]
    assert client.post("/api/items/move-to-project", json={
        "ids": [items["开会"]["local_id"]], "project_id": alpha}).status_code == 400  # events stay
    result = client.post("/api/items/move-to-project", json={"ids": [items["交报告"]["local_id"]], "project_id": alpha}).json()
    assert result == {"moved": 1, "project_name": "alpha"}
    text = (repos / "alpha" / ".workbench" / "todos.md").read_text(encoding="utf-8")
    assert "- [ ] 交报告" in text and "附表" in text and "原截止 2026-12-02" in text
    state = client.get("/api/state").json()
    moved = next(item for item in state["items"] if item["local_id"] == items["交报告"]["local_id"])
    assert moved["status"] == "completed" and moved["sync_state"] == "new"
    assert moved["notes"].startswith("附表\n已移到项目「alpha」（")
    assert state["moved"] == {moved["local_id"]: "alpha"}
    assert client.post("/api/items/move-to-project", json={
        "ids": [moved["local_id"]], "project_id": alpha}).json()["moved"] == 0
    assert client.post("/api/undo").is_success
    state = client.get("/api/state").json()
    restored = next(item for item in state["items"] if item["local_id"] == moved["local_id"])
    assert restored["status"] == "notStarted" and restored["notes"] == "附表"
    assert state["moved"] == {}
