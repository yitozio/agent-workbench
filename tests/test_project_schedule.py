import json

import pytest
from fastapi.testclient import TestClient

from web.app import create_app
from workbench.logs import log_path
from workbench.folder import PROJECT_FILE, read_schedule, write_schedule


def test_schedule_file_round_trip(tmp_path):
    empty = {"start": None, "end": None}
    assert read_schedule(tmp_path) == empty
    assert write_schedule(tmp_path, "2028-02-29", None) == {"start": "2028-02-29", "end": None}
    assert read_schedule(tmp_path) == {"start": "2028-02-29", "end": None}
    (tmp_path / PROJECT_FILE).write_text('{"other": true}', encoding="utf-8")
    assert write_schedule(tmp_path, None, "2028-03-01") == {"start": None, "end": "2028-03-01"}
    assert write_schedule(tmp_path, "", None) == empty
    assert json.loads((tmp_path / PROJECT_FILE).read_text(encoding="utf-8")) == dict(empty, other=True)


@pytest.mark.parametrize(("start", "end"), [
    ("2027-02-29", None), ("20261201", None), (None, "2026-12-01T00:00:00"),
    ("2026-12-03", "2026-12-02"), (32, None),
])
def test_invalid_dates_leave_file_intact(tmp_path, start, end):
    write_schedule(tmp_path, "2026-12-01", "2026-12-02")
    before = (tmp_path / PROJECT_FILE).read_bytes()
    with pytest.raises(ValueError):
        write_schedule(tmp_path, start, end)
    assert (tmp_path / PROJECT_FILE).read_bytes() == before


def test_schedule_api_and_folder_refresh(tmp_path):
    source = tmp_path / "projects"
    project = source / "Alpha"
    other = source / "Beta"
    project.mkdir(parents=True)
    other.mkdir()
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"project_sources": [
        {"path": str(source), "label": "Fixture"},
    ]}), encoding="utf-8")
    client = TestClient(create_app(home=home))

    def projects():
        response = client.get("/api/projects?activity=false")
        assert response.status_code == 200
        return {row["name"]: row for row in response.json()["projects"]}

    def dates(row):
        return {key: row[key] for key in ("start", "end")}

    row = projects()["Alpha"]
    assert dates(row) == {"start": None, "end": None}
    url = f"/api/projects/{row['id']}/schedule"
    planned = {"start": "2026-12-01", "end": "2026-12-09"}
    response = client.put(url, json=planned)
    assert response.status_code == 200 and response.json() == planned
    assert read_schedule(project) == planned
    assert dates(projects()["Alpha"]) == planned
    for bad in (dict(planned, end="2026-11-30"), dict(planned, start="2026-02-30")):
        assert client.put(url, json=bad).status_code == 400
        assert read_schedule(project) == planned

    (project / PROJECT_FILE).write_text('{"end":"2027-01-05"}', encoding="utf-8")
    assert dates(projects()["Alpha"]) == {"start": None, "end": "2027-01-05"}
    assert client.put(url, json={}).json() == {"start": None, "end": None}

    (project / PROJECT_FILE).write_bytes(b"\xff")
    write_schedule(other, "2027-02-01", None)
    rows = projects()
    assert rows["Alpha"]["sync_error"]
    log = log_path(home).read_text(encoding="utf-8")
    assert str(project) in log and "UnicodeDecodeError" in log
    assert dates(rows["Beta"]) == {"start": "2027-02-01", "end": None}
