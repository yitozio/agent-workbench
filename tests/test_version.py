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
    assert second["behind"] is None and second["latest_tag"] == "v0.10.0" and not second["available"]
    assert git(checkout, "rev-parse", "--short", "HEAD") == current


def test_version_without_git(tmp_path, monkeypatch):
    write_version(tmp_path)
    (tmp_path / ".git").mkdir()

    def missing(*args, **kwargs):
        raise FileNotFoundError("git")

    monkeypatch.setattr(VersionCheck, "git", missing)
    client = TestClient(create_app(tmp_path, home=tmp_path / "home"))
    assert client.get("/api/version").json()["can_update"] is False


def test_apply_update(tmp_path, monkeypatch):
    origin = tmp_path / "origin"
    origin.mkdir()
    git(origin, "init", "-b", "main")
    git(origin, "config", "user.name", "Test")
    git(origin, "config", "user.email", "test@example.invalid")
    write_version(origin)
    git(origin, "add", "pyproject.toml")
    git(origin, "commit", "-m", "initial")
    checkout = tmp_path / "checkout"
    git(tmp_path, "clone", str(origin), str(checkout))
    client = TestClient(create_app(checkout, home=tmp_path / "home"))
    old = git(checkout, "rev-parse", "HEAD")
    (origin / "pyproject.toml").write_text('[project]\nversion = "0.2.0"\n', encoding="utf-8")
    git(origin, "commit", "-am", "update")
    version = VersionCheck(checkout)
    assert version.check()["can_update"]
    (checkout / "pyproject.toml").write_text("dirty", encoding="utf-8")
    assert client.post("/api/version/update").status_code == 409
    assert git(checkout, "rev-parse", "HEAD") == old
    write_version(checkout)
    version.active_cli_runs = lambda: True
    import pytest
    with pytest.raises(ValueError, match="CLI"):
        version.apply_update()
    version.active_cli_runs = lambda: False
    calls = []
    original_run = subprocess.run

    def run(command, *args, **kwargs):
        if command[0] == "uv":
            calls.append(command)
            return subprocess.CompletedProcess(command, 0)
        return original_run(command, *args, **kwargs)

    monkeypatch.setattr(subprocess, "run", run)
    (checkout / "start-workbench.ps1").touch()
    version.restart = lambda: calls.append("restart")
    result = version.apply_update()
    assert result["updated"] and result["version"] == "0.2.0"
    assert calls[0] == ["uv", "sync", "--locked"]
    import os
    if os.name == "nt":
        assert calls[1] == "restart"
    assert not version.apply_update()["updated"]
    git(checkout, "config", "user.name", "Test")
    git(checkout, "config", "user.email", "test@example.invalid")
    git(checkout, "commit", "--allow-empty", "-m", "local")
    git(origin, "commit", "--allow-empty", "-m", "remote")
    head = git(checkout, "rev-parse", "HEAD")
    assert client.post("/api/version/update").status_code == 409
    assert git(checkout, "rev-parse", "HEAD") == head


def test_check_failure_recovers_with_cli_block(tmp_path, monkeypatch):
    import pytest
    origin = tmp_path / "origin"
    origin.mkdir()
    git(origin, "init", "-b", "main")
    git(origin, "config", "user.name", "Test")
    git(origin, "config", "user.email", "test@example.invalid")
    write_version(origin)
    git(origin, "add", "pyproject.toml")
    git(origin, "commit", "-m", "initial")
    checkout = tmp_path / "checkout"
    git(tmp_path, "clone", str(origin), str(checkout))
    git(origin, "commit", "--allow-empty", "-m", "update")
    version = VersionCheck(checkout, active_cli_runs=lambda: True)
    original_git = version.git

    def fail_fetch(*args, **kwargs):
        if args[0] == "fetch":
            assert version.info()["checking"]
            raise subprocess.CalledProcessError(1, args, stderr="TLS handshake failed https://secret@example.invalid")
        return original_git(*args, **kwargs)

    monkeypatch.setattr(version, "git", fail_fetch)
    failed = version.check()
    assert failed["update"]["error"] and not failed["update"]["available"]
    assert "TLS" in failed["update"]["error_detail"]
    assert "secret" not in failed["update"]["error_detail"]
    assert "CLI" in failed["blocked_reason"] and not failed["checking"]
    monkeypatch.setattr(version, "git", original_git)
    recovered = version.check()
    assert recovered["update"]["available"] and not recovered["can_update"]
    version.active_cli_runs = lambda: False
    assert version.check()["can_update"]
    assert version._lock.acquire(blocking=False)
    try:
        with pytest.raises(ValueError):
            version.apply_update()
    finally:
        version._lock.release()
