import subprocess

from fastapi.testclient import TestClient

from web.app import create_app
from workbench.version import VersionCheck


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], text=True).strip()


def write_version(path):
    (path / "pyproject.toml").write_text('[project]\nversion = "0.1.0"\n', encoding="utf-8")


def test_update_reports_upstream_and_remote_tags(tmp_path):
    origin = tmp_path / "origin"
    publisher = tmp_path / "publisher"
    checkout = tmp_path / "checkout"
    origin.mkdir()
    publisher.mkdir()
    git(origin, "init", "--bare", "-b", "main")
    git(publisher, "init", "-b", "main")
    git(publisher, "config", "user.name", "Test")
    git(publisher, "config", "user.email", "test@example.invalid")
    write_version(publisher)
    git(publisher, "add", "pyproject.toml")
    git(publisher, "commit", "-m", "initial")
    git(publisher, "push", str(origin), "main")
    git(tmp_path, "clone", str(origin), str(checkout))
    current = git(checkout, "rev-parse", "--short", "HEAD")
    git(publisher, "commit", "--allow-empty", "-m", "update")
    git(publisher, "push", str(origin), "main")

    client = TestClient(create_app(checkout, home=tmp_path / "home"))
    info = client.get("/api/version").json()
    assert (info["version"], info["branch"], info["commit"]) == ("0.1.0", "main", current)
    first = client.post("/api/version/check").json()["update"]
    assert first["checked_at"] and first["behind"] == 1 and first["available"]
    assert first["latest_tag"] is None and first["error"] is None

    git(checkout, "switch", "-c", "dev")
    git(checkout, "tag", "v9.0.0")
    git(publisher, "tag", "v0.2.0")
    git(publisher, "tag", "v0.10.0")
    git(publisher, "tag", "v0.10.0-rc.1")
    git(publisher, "push", str(origin), "--tags")
    second = client.post("/api/version/check").json()["update"]
    assert second["behind"] == 0 and second["latest_tag"] == "v0.10.0" and second["available"]
    assert git(checkout, "rev-parse", "--short", "HEAD") == current


def test_version_without_git(tmp_path, monkeypatch):
    write_version(tmp_path)
    (tmp_path / ".git").mkdir()

    def missing(*args, **kwargs):
        raise FileNotFoundError("git")

    monkeypatch.setattr(VersionCheck, "git", missing)
    client = TestClient(create_app(tmp_path, home=tmp_path / "home"))
    assert client.get("/api/version").json() == {"version": "0.1.0", "update": None}
