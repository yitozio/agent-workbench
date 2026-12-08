"""Read the application version and check its own Git origin for updates."""

import logging
import os
import re
import subprocess
import tomllib
from datetime import datetime
from pathlib import Path
from threading import Event, Lock, Thread

from core.models import CHINA

LOG = logging.getLogger(__name__)
CHECK_INTERVAL = 6 * 60 * 60
SEMVER = re.compile(
    r"v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?"
)


def semver(value):
    match = SEMVER.fullmatch(value or "")
    if not match:
        return None
    major, minor, patch, prerelease = match.groups()
    parts = tuple((0, int(part)) if part.isdigit() else (1, part)
                  for part in prerelease.split(".")) if prerelease else ()
    return int(major), int(minor), int(patch), not prerelease, parts


class VersionCheck:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.update = None
        self._lock = Lock()
        self._stop = Event()
        try:
            with (self.root / "pyproject.toml").open("rb") as stream:
                self.version = tomllib.load(stream).get("project", {}).get("version")
        except (OSError, ValueError):
            self.version = None

    def git(self, *args, timeout=5, check=True):
        return subprocess.run(
            ["git", "-C", str(self.root), *args], capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout, check=check,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "Never"},
        )

    def info(self):
        base = {"version": self.version, "update": None}
        if not (self.root / ".git").exists():
            return base
        try:
            commit = self.git("rev-parse", "--short", "HEAD").stdout.strip()
            branch = self.git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return base
        return {**base, "branch": branch, "commit": commit, "directory": str(self.root),
                "update": self.update or self.result()}

    @staticmethod
    def result(**values):
        return {"checked_at": None, "behind": 0, "latest_tag": None,
                "available": False, "error": None, **values}

    def check(self):
        with self._lock:
            info = self.info()
            if "commit" not in info:
                return info
            checked_at = datetime.now(CHINA).isoformat(timespec="seconds")
            try:
                self.git("fetch", "--quiet", "--tags", "origin", timeout=20)
                # Local tags may be unpublished, so compare against origin's advertised tags.
                remote = self.git("ls-remote", "--tags", "--refs", "origin", "v*", timeout=20)
                tags = [line.split("refs/tags/", 1)[1] for line in remote.stdout.splitlines()
                        if "refs/tags/" in line]
                latest_tag = max((tag for tag in tags if semver(tag)), key=semver, default=None)
                upstream = self.git("rev-parse", "--verify", "@{u}", check=False)
                behind = int(self.git("rev-list", "--count", "HEAD..@{u}").stdout) if upstream.returncode == 0 else 0
                current = semver(self.version)
                newer_tag = bool(latest_tag and current and semver(latest_tag) > current)
                self.update = self.result(checked_at=checked_at, behind=behind, latest_tag=latest_tag,
                                          available=behind > 0 or newer_tag)
            except (OSError, subprocess.SubprocessError, ValueError) as error:
                if isinstance(error, subprocess.TimeoutExpired):
                    message = "连接 Git origin 超时"
                elif isinstance(error, subprocess.CalledProcessError):
                    detail = (error.stderr or "").strip().splitlines()
                    message = re.sub(r"(https?://)[^/@\s]+@", r"\1", detail[0]) if detail else "Git 检查失败"
                else:
                    message = str(error)
                self.update = self.result(checked_at=checked_at, error=message)
                LOG.warning("检查工作台版本失败：%s", message)
            return {**info, "update": self.update}

    def start(self):
        def run():
            while not self._stop.is_set():
                self.check()
                self._stop.wait(CHECK_INTERVAL)

        self._stop.clear()
        Thread(target=run, name="workbench-version-check", daemon=True).start()

    def stop(self):
        self._stop.set()
