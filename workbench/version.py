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
    def __init__(self, root, active_cli_runs=lambda: False, restart=None):
        self.root = Path(root).resolve()
        self.update = None
        self.checking = False
        self._lock = Lock()
        self._stop = Event()
        self.active_cli_runs = active_cli_runs
        self.restart = restart
        self.refresh_version()

    def refresh_version(self):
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
        base = {"version": self.version, "update": None, "can_update": False,
                "blocked_reason": "当前目录不是可用的 Git 仓库"}
        if not (self.root / ".git").exists():
            return base
        try:
            commit = self.git("rev-parse", "--short", "HEAD").stdout.strip()
            branch = self.git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return base
        reason = self.blocked_reason()
        result = self.update or self.result()
        available = bool(result["checked_at"] and result["available"] and not result["error"])
        return {**base, "can_update": not reason and available and not self.checking,
                "blocked_reason": reason, "branch": branch, "commit": commit, "directory": str(self.root),
                "checking": self.checking, "update": result}

    @staticmethod
    def result(**values):
        return {"checked_at": None, "behind": 0, "latest_tag": None,
                "available": False, "error": None, **values}

    def check(self):
        with self._lock:
            self.checking = True
            try:
                self._check_locked()
            finally:
                self.checking = False
            return self.info()

    def _check_locked(self):
        info = self.info()
        if "commit" not in info:
            return
        checked_at = datetime.now(CHINA).isoformat(timespec="seconds")
        try:
            self.git("fetch", "--quiet", "--prune", "--tags", "origin", timeout=20)
            # Local tags may be unpublished, so compare against origin's advertised tags.
            remote = self.git("ls-remote", "--tags", "--refs", "origin", "v*", timeout=20)
            tags = [line.split("refs/tags/", 1)[1] for line in remote.stdout.splitlines()
                    if "refs/tags/" in line]
            latest_tag = max((tag for tag in tags if semver(tag)), key=semver, default=None)
            upstream = self.git("rev-parse", "--verify", "@{u}", check=False)
            behind = int(self.git("rev-list", "--count", "HEAD..@{u}").stdout) if upstream.returncode == 0 else None
            self.update = self.result(checked_at=checked_at, behind=behind, latest_tag=latest_tag,
                                      available=bool(behind))
        except (OSError, subprocess.SubprocessError, ValueError) as error:
            if isinstance(error, subprocess.TimeoutExpired):
                message = "连接 Git origin 超时"
            elif isinstance(error, subprocess.CalledProcessError):
                detail = (error.stderr or "").strip().splitlines()
                message = re.sub(r"(https?://)[^/@\s]+@", r"\1", detail[0]) if detail else "Git 检查失败"
            else:
                message = str(error)
            self.update = self.result(checked_at=checked_at, error="连接远程仓库失败，请检查网络后重新检查。", error_detail=message)
            LOG.warning("检查工作台版本失败：%s", message)

    def blocked_reason(self):
        try:
            if self.active_cli_runs():
                return "存在运行中的 CLI 任务，请等待任务结束"
            if self.git("status", "--porcelain", "--untracked-files=no").stdout.strip():
                return "存在已跟踪文件的未提交修改"
            branch = self.git("symbolic-ref", "--quiet", "--short", "HEAD", check=False)
            if branch.returncode:
                return "当前处于分离头指针状态"
            remote = self.git("config", "--get", f"branch.{branch.stdout.strip()}.remote", check=False)
            if remote.stdout.strip() != "origin":
                return "当前分支没有 origin 上游跟踪分支"
            if self.git("rev-parse", "--verify", "@{u}", check=False).returncode:
                return "当前分支没有可用的上游跟踪分支"
            if self.git("merge-base", "--is-ancestor", "HEAD", "@{u}", check=False).returncode:
                return "当前分支无法安全快进到上游"
            if self.git("rev-list", "--count", "HEAD..@{u}").stdout.strip() != "0":
                return None
            return "当前分支已是最新版本"
        except (OSError, subprocess.SubprocessError):
            return "无法确认 Git 仓库状态"
        except Exception:
            return "无法确认 CLI 任务状态"

    def apply_update(self):
        if not self._lock.acquire(blocking=False):
            raise ValueError("正在检查或更新版本，请稍后重试")
        try:
            if "commit" not in self.info():
                raise ValueError("当前目录不是可用的 Git 仓库")
            reason = self.blocked_reason()
            if reason and reason not in ("当前分支已是最新版本", "当前分支无法安全快进到上游", "当前分支没有可用的上游跟踪分支"):
                raise ValueError(reason)
            self.git("fetch", "--prune", "--tags", "origin", timeout=60)
            reason = self.blocked_reason()
            if reason == "当前分支已是最新版本":
                self.update = self.result(checked_at=datetime.now(CHINA).isoformat(timespec="seconds"),
                                          latest_tag=(self.update or {}).get("latest_tag"))
                return {**self.info(), "updated": False, "restart_needed": False}
            if reason:
                raise ValueError(reason)
            changed = self.git("diff", "--name-only", "HEAD", "@{u}", "--",
                               "pyproject.toml", "uv.lock").stdout.strip()
            self.git("merge", "--ff-only", "@{u}", timeout=60)
            self.refresh_version()
            self.update = self.result(checked_at=datetime.now(CHINA).isoformat(timespec="seconds"),
                                      latest_tag=(self.update or {}).get("latest_tag"))
            if changed:
                try:
                    subprocess.run(["uv", "sync", "--locked"], cwd=self.root, check=True,
                                   capture_output=True, text=True, encoding="utf-8", errors="replace",
                                   timeout=300, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                except (OSError, subprocess.SubprocessError) as error:
                    raise ValueError(f"代码已快进，但依赖同步失败，请手动运行 uv sync --locked 后重启：{self.error_message(error)}") from error
            scheduled = bool(os.name == "nt" and self.restart and
                             (self.root / "start-workbench.ps1").is_file())
            if scheduled:
                try:
                    self.restart()
                except OSError as error:
                    raise ValueError(f"代码已更新，但自动重启失败，请手动重启：{error}") from error
            return {**self.info(), "updated": True, "restart_needed": not scheduled,
                    "restart_scheduled": scheduled}
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError("Git 更新失败：" + self.error_message(error)) from error
        finally:
            self._lock.release()

    @staticmethod
    def error_message(error):
        detail = (getattr(error, "stderr", None) or str(error)).strip()
        return re.sub(r"(https?://)[^/@\s]+@", r"\1", detail)

    def start(self):
        def run():
            while not self._stop.is_set():
                self.check()
                self._stop.wait(CHECK_INTERVAL)

        self._stop.clear()
        Thread(target=run, name="workbench-version-check", daemon=True).start()

    def stop(self):
        self._stop.set()
