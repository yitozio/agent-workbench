from datetime import date, datetime
import json

import pytest
from fastapi.testclient import TestClient

from core.models import CHINA
from web.app import create_app
from workbench.tasks import change_status, create_task, set_field, task_path
from workbench.workload import task_completion, workload_entries, workload_range


def test_completion_sources():
    task = {"status": "done", "completed": "2026-11-02", "updated": "2026-11-04",
            "sections": {"审核意见": "- 2026-11-01（待审核 → 已完成）：通过\n"
                                 "- 2026-11-03（待审核 → 已完成）：通过"}}
    assert task_completion(task).day == 2
    task["completed"] = ""
    assert task_completion(task).day == 3
    task["sections"]["审核意见"] = ""
    assert task_completion(task).day == 4
    task["status"] = "closed"
    assert task_completion(task) is None


def test_completion_transition(tmp_path):
    project = {"path": str(tmp_path), "id": "test", "name": "Test"}
    created = create_task(project, "完成时间")
    path = task_path(project, created["id"])
    path.write_text(set_field(path.read_text(encoding="utf-8"), "status", "review"), encoding="utf-8")
    accepted = change_status(project, created["id"], "accept")
    assert accepted["completed"] == accepted["updated"]
    assert change_status(project, created["id"], "reopen")["completed"] == ""


def test_only_started_non_deleted_items():
    now = datetime(2026, 12, 4, 12, tzinfo=CHINA)
    event = {"kind": "event", "title": "过去", "start_at": "2026-12-04T11:00", "end_at": "2026-12-06",
             "sync_state": "synced", "local_id": "valid"}
    items = [event, dict(event, start_at="2026-12-04T13:00"), dict(event, sync_state="deleted"),
             dict(event, sync_state="conflict", conflict={"previous": "deleted"})]
    rows = workload_entries(now.date(), now.date(), now, [], [], items, {})
    assert [(row["id"], row["date"]) for row in rows] == [("valid", "2026-12-04")]


@pytest.mark.parametrize("start,end", [("20260101", "2026-01-01"),
                                      ("2026-01-01", "2027-12-04"),
                                      ("2026-01-02", "2026-01-01")])
def test_api_rejects_invalid_range(tmp_path, start, end):
    (tmp_path / "config.json").write_text('{"project_sources":[]}', encoding="utf-8")
    with TestClient(create_app(home=tmp_path)) as client:
        assert client.get("/api/workload", params={"start": start, "end": end}).status_code == 422
    with pytest.raises(ValueError):
        workload_range(start, end)
    assert workload_range("2026-01-01", "2026-01-01") == (date(2026, 1, 1),) * 2


def test_api_includes_years_outside_range(tmp_path):
    source = tmp_path / "projects"
    project = source / "demo"
    project.mkdir(parents=True)
    (project / "README.md").write_text("# demo", encoding="utf-8")
    (tmp_path / "config.json").write_text(
        json.dumps({"project_sources": [{"path": str(source), "label": "Example"}]}), encoding="utf-8"
    )
    info = {"path": str(project), "id": "demo", "name": "demo"}
    task = create_task(info, "旧任务")
    path = task_path(info, task["id"])
    content = set_field(path.read_text(encoding="utf-8"), "status", "done")
    path.write_text(set_field(content, "completed", "2024-03-02"), encoding="utf-8")
    with TestClient(create_app(home=tmp_path)) as client:
        client.get("/api/projects")
        response = client.get("/api/workload", params={"start": "2026-01-01", "end": "2026-12-31"})
        assert response.json() == {"entries": [], "years": [2024], "years_by_kind": {"task": [2024]}}


def test_years_by_kind_separates_task_and_old_event_years(tmp_path):
    from datetime import date, datetime
    from core.models import CHINA
    from workbench.workload import workload_entries

    source = tmp_path / "projects"
    project = source / "demo"
    project.mkdir(parents=True)
    info = {"path": str(project), "id": "demo", "name": "demo"}
    task = create_task(info, "今年任务")
    path = task_path(info, task["id"])
    content = set_field(path.read_text(encoding="utf-8"), "status", "done")
    path.write_text(set_field(content, "completed", "2026-06-15"), encoding="utf-8")

    items = [{
        "kind": "event",
        "sync_state": "synced",
        "start_at": "1904-01-01T00:00:00+08:00",
        "local_id": "bday-1",
        "title": "远古生日",
        "container_id": "cal-1",
    }]
    years = set()
    years_by_kind = {}
    workload_entries(
        date(2026, 1, 1), date(2026, 12, 31), datetime(2026, 12, 25, tzinfo=CHINA),
        [info], [], items, {"calendars": [{"id": "cal-1", "name": "生日"}]},
        years=years, years_by_kind=years_by_kind,
    )
    assert sorted(years) == [1904, 2026]
    assert sorted(years_by_kind["task"]) == [2026]
    assert sorted(years_by_kind["event"]) == [1904]
