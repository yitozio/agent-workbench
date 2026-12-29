"""Local project settings and background work for review checkout changes."""
from base64 import b64encode
from hashlib import sha256
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import webbrowser
from pathlib import Path
from threading import Event, Lock, Thread
from time import monotonic
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field

from workbench.projects import open_folder

log = logging.getLogger(__name__)

# Pass the helper as source so it can finish after the server exits or after a
# checkout that does not contain this module. Settings are passed as JSON data.
RESTART_HELPER = """
from hashlib import sha256
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

command, cwd, timeout, ready_url, targets = json.loads(sys.argv[1])
result = subprocess.run(command, cwd=cwd, timeout=timeout)
if result.returncode:
    raise SystemExit(result.returncode)
if ready_url:
    deadline = time.monotonic() + timeout
    while True:
        try:
            with urllib.request.urlopen(ready_url, timeout=2) as response:
                if response.status == 200:
                    break
        except (OSError, urllib.error.URLError):
            pass
        if time.monotonic() >= deadline:
            raise RuntimeError("Workbench readiness check timed out")
        time.sleep(0.5)
for is_path, target in targets:
    if is_path:
        os.startfile(target)
    elif not webbrowser.open(target):
        raise RuntimeError("Could not open " + target)
"""


def console_text(data):
    """Decode command output line by line: UTF-8 first, else the Windows console code page.

    PowerShell and cmd on Chinese Windows write GBK (code page 936) when piped, while the
    Python restart helper writes UTF-8, so one restart log can hold both."""
    encodings = ["utf-8"]
    if os.name == "nt":
        import ctypes
        kernel32 = ctypes.windll.kernel32
        encodings += [f"cp{kernel32.GetOEMCP()}", f"cp{kernel32.GetACP()}"]
    lines = []
    for line in (data or b"").splitlines():
        for encoding in encodings:
            try:
                lines.append(line.decode(encoding))
                break
            except (UnicodeDecodeError, LookupError):
                continue
        else:
            lines.append(line.decode("utf-8", errors="replace"))
    return "\n".join(lines)


BRANCH_NAME = re.compile(r"\w[\w./-]*", re.UNICODE)
SCRIPT_EXTENSIONS = {".ps1", ".bat", ".cmd"}
BATCH_SAFE = re.compile(r'[\w .:\\/=-]+', re.UNICODE)


class ReviewSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    command: list[str] = Field(default_factory=list)
    cwd: str = "."
    timeout: int = Field(default=60, ge=1, le=600)
    ready_url: str = ""
    stop_url: str = ""
    open: list[str] = Field(default_factory=list)
    # 审核通过后合并到：empty keeps merging into the delivery's base branch.
    merge_branch: str = ""
    # 发布到：with a staging branch such as feat in merge_branch, 「发布到 dev」 fast-forwards this branch to it.
    release_branch: str = ""


def project_path(root, value):
    relative = Path(value)
    path = (root / relative).resolve()
    if relative.is_absolute() or relative.drive or not path.is_relative_to(root):
        raise ValueError(f"必须使用项目内的相对路径：{value}")
    return path


def http_url(value):
    parsed = urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError(f"只允许 HTTP 或 HTTPS 网址：{value}")
    _ = parsed.port
    return value


def open_target(root, value):
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", value):
        return http_url(value)
    return project_path(root, value)


def windows_shell(executable):
    if os.name != "nt":
        return executable
    system = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
    return str(system / ("WindowsPowerShell/v1.0/powershell.exe" if executable == "powershell.exe" else "cmd.exe"))


def command_args(root, values):
    if not values:
        return []
    executable, *arguments = values
    alias = executable.casefold()
    if alias in {"powershell", "powershell.exe"}:
        options = []
        while arguments and arguments[0].lower() in {"-noprofile", "-noninteractive", "-executionpolicy"}:
            option = arguments.pop(0)
            options.append(option)
            if option.lower() == "-executionpolicy":
                if not arguments or arguments[0].lower() not in {"bypass", "remotesigned", "allsigned", "restricted", "default"}:
                    raise ValueError("无效的 PowerShell 执行策略")
                options.append(arguments.pop(0))
        if len(arguments) < 2 or arguments.pop(0).lower() != "-file":
            raise ValueError("PowerShell 必须使用 -File 加项目内的 .ps1")
        script = project_path(root, arguments.pop(0))
        if script.suffix.lower() != ".ps1":
            raise ValueError("PowerShell 只支持 .ps1 脚本")
        return [windows_shell("powershell.exe"), *options, "-File", str(script), *arguments]
    if alias in {"cmd", "cmd.exe"}:
        if len(arguments) < 2 or arguments.pop(0).lower() != "/c":
            raise ValueError("cmd 必须使用 /c 加项目内的批处理脚本")
        executable = arguments.pop(0)
    script = project_path(root, executable)
    suffix = script.suffix.lower()
    if suffix not in SCRIPT_EXTENSIONS:
        raise ValueError("重启命令必须是项目内的 .ps1、.bat 或 .cmd")
    if suffix == ".ps1" and alias not in {"cmd", "cmd.exe"}:
        return [windows_shell("powershell.exe"), "-NoProfile", "-File", str(script), *arguments]
    if suffix not in {".bat", ".cmd"} or not all(BATCH_SAFE.fullmatch(arg) for arg in [str(script), *arguments]):
        raise ValueError("批处理只接受 .bat/.cmd 和普通路径或参数")
    return [windows_shell("cmd.exe"), "/d", "/v:off", "/c", "call", str(script), *arguments]


def config_path(root):
    path = root / ".workbench" / "review.json"
    if path.resolve() != path:
        raise ValueError("审核设置不能通过符号链接保存或读取")
    if (root / ".git").exists():
        tracked = subprocess.run(["git", "-C", str(root), "ls-files", "--", ".workbench/review.json"],
                                 capture_output=True, check=True, timeout=5)
        if tracked.stdout:
            raise ValueError("审核设置必须保存在 Git 未跟踪的 .workbench/review.json 中")
    return path


def validate(root, settings):
    for branch in (settings.merge_branch, settings.release_branch):
        if branch and (not BRANCH_NAME.fullmatch(branch) or ".." in branch or branch.endswith((".", "/", ".lock"))
                       or "//" in branch):
            raise ValueError(f"无效的分支名：{branch}")
    if settings.release_branch and settings.release_branch == settings.merge_branch:
        raise ValueError("「发布到」不能和「审核通过后合并到」是同一个分支")
    command_args(root, settings.command)
    project_path(root, settings.cwd)
    for url in (settings.ready_url, settings.stop_url):
        if url:
            http_url(url)
    for value in settings.open:
        open_target(root, value)
    return settings


def read_settings(project):
    root = Path(project["path"]).resolve()
    path = config_path(root)
    if not path.exists():
        return ReviewSettings()
    return validate(root, ReviewSettings.model_validate_json(path.read_text(encoding="utf-8-sig")))


def save_settings(project, settings):
    root = Path(project["path"]).resolve()
    validate(root, settings)
    path = config_path(root)
    path.parent.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, encoding="utf-8", delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(settings.model_dump_json(indent=2) + "\n")
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return settings


def task_open_items(task):
    summary = task["sections"].get("执行总结", "")
    open_items = []
    acceptance = False
    for line in summary.splitlines():
        value = re.sub(r"^\s*[-*]\s+", "", line.strip())
        if value.startswith("如何验收："):
            acceptance = True
            value = value.removeprefix("如何验收：").strip()
        elif re.match(r"^\s*[-*]\s+[^：]+：", line) and not value.startswith("打开："):
            acceptance = False
        if acceptance and value.startswith("打开："):
            target = value.removeprefix("打开：").strip()
            if target:
                open_items.append(target)
    return open_items


def launch_target(target, *, file_manager=None):
    if isinstance(target, str):
        if not webbrowser.open(target):
            raise ValueError(f"无法打开网址：{target}")
    elif target.is_dir():
        open_folder(target, "explorer", file_manager=file_manager)
    elif target.is_file():
        os.startfile(target)
    else:
        raise ValueError(f"找不到打开项：{target}")


def server_code_fingerprint(app_root):
    """Hash server-side files (excluding web/static/ and docs) to detect whether a restart is needed."""
    root = Path(app_root).resolve()
    digest = sha256()
    files = []
    for folder in ("core", "connectors", "workbench"):
        base = root / folder
        if base.is_dir():
            for path in base.rglob("*.py"):
                if "__pycache__" not in path.parts:
                    files.append(path)
    web_dir = root / "web"
    if web_dir.is_dir():
        files.extend(path for path in web_dir.glob("*.py") if path.is_file())
    for name in ("pyproject.toml", "uv.lock", "start-workbench.ps1"):
        candidate = root / name
        if candidate.is_file():
            files.append(candidate)
    for path in sorted(set(files), key=lambda item: str(item.relative_to(root))):
        rel = str(path.relative_to(root)).replace("\\", "/")
        try:
            stat = path.stat()
        except OSError:
            continue
        digest.update(f"{rel}:{stat.st_size}:{stat.st_mtime_ns}\n".encode("utf-8"))
    return digest.hexdigest()


class ReviewLaunch:
    def __init__(self, app_root, instance, data_dir, *, file_manager=None, active_cli_runs=None):
        self.app_root = app_root.resolve()
        self.data_dir = Path(data_dir)
        self.instance = instance
        self.file_manager = file_manager
        self.active_cli_runs = active_cli_runs
        self.boot_fingerprint = server_code_fingerprint(self.app_root)
        self.lock = Lock()
        self.jobs = {}
        self.project_locks = {}

    def prepare(self, project, task, event):
        key = project["id"]
        with self.lock:
            previous = self.jobs.get(key)
            if previous:
                previous["cancel"].set()
            job = {"cancel": Event(), "status": {"phase": "queued", "task_id": task["id"],
                                                 "event": event, "instance": self.instance},
                   "task": task, "project": project}
            self.jobs[key] = job
            self.project_locks.setdefault(key, Lock())
            return job

    def status(self, project):
        with self.lock:
            job = self.jobs.get(project["id"])
            return dict(job["status"]) if job else None

    def retry(self, project):
        with self.lock:
            previous = self.jobs.get(project["id"])
            if not previous or previous["status"]["phase"] != "failed":
                raise ValueError("当前没有可重试的审核操作")
        return self.prepare(project, previous["task"], previous["status"]["event"])

    def start(self, job):
        Thread(target=self.run, args=(job,), daemon=True, name="workbench-review-launch").start()

    def run(self, job):
        status, cancelled = job["status"], job["cancel"]
        project = job["project"]
        with self.lock:
            project_lock = self.project_locks[project["id"]]
        with project_lock:
            if cancelled.is_set():
                return
            try:
                self.execute(project, job["task"], status, cancelled)
            except (ValueError, OSError, subprocess.SubprocessError, httpx.HTTPError) as error:
                log.warning("Review launch failed for %s: %s", project["id"], error)
                status.update(phase="failed", error=str(error))

    def execute(self, project, task, status, cancelled):
        settings = read_settings(project)
        root = Path(project["path"]).resolve()
        values = [*settings.open, *task_open_items(task)] if status["event"] == "start" else []
        targets = [open_target(root, value) for value in values]
        for target in targets[len(settings.open):]:
            if isinstance(target, Path) and target.is_file() and target.suffix.lower() not in {
                ".txt", ".md", ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".csv",
            }:
                raise ValueError(f"任务打开项只支持常用文档和图片：{target}")
        command = command_args(root, settings.command)
        self_restart = (
            bool(command) and
            str(self.app_root / "start-workbench.ps1") in command and
            any(arg.casefold() == "-restart" for arg in command)
        )
        if self_restart:
            current_fingerprint = server_code_fingerprint(self.app_root)
            if current_fingerprint == self.boot_fingerprint:
                status["restart_needed"] = False
            elif self.active_cli_runs and self.active_cli_runs():
                status["restart_needed"] = True
                status["restart_deferred"] = True
            elif os.name != "nt" or not (self.app_root / "start-workbench.ps1").is_file():
                status["restart_needed"] = True
                status["restart_manual_hint"] = "检测到服务端更新，请手动重启工作台"
            else:
                status["restart_needed"] = True
                status["auto_restarting"] = True
                status["phase"] = "restarting"
                for target in targets:
                    if cancelled.is_set():
                        return
                    if self.file_manager and isinstance(target, Path) and target.is_dir():
                        launch_target(target, file_manager=self.file_manager())
                    else:
                        launch_target(target)
                self.schedule_self_restart(command, root)
                return
        else:
            self.prepare_environment(root, command, settings, status, cancelled)
        for target in targets:
            if cancelled.is_set():
                return
            if self.file_manager and isinstance(target, Path) and target.is_dir():
                launch_target(target, file_manager=self.file_manager())
            else:
                launch_target(target)
        if not cancelled.is_set():
            status.update(phase="opened" if targets else "done")

    def prepare_environment(self, root, command, settings, status, cancelled):
        cwd = project_path(root, settings.cwd)
        if command or settings.stop_url:
            status.update(phase="restarting")
            if settings.stop_url:
                response = httpx.post(settings.stop_url, timeout=min(settings.timeout, 5), trust_env=False)
                response.raise_for_status()
            if command and not cancelled.is_set():
                self.run_command(command, cwd, settings.timeout)
        if settings.ready_url and not cancelled.is_set():
            status.update(phase="waiting")
            deadline = monotonic() + settings.timeout
            while not cancelled.is_set():
                try:
                    ready = httpx.get(settings.ready_url, timeout=2, trust_env=False).status_code == 200
                except httpx.RequestError:
                    ready = False
                if ready:
                    break
                if monotonic() >= deadline:
                    raise ValueError(f"等待就绪超时：{settings.ready_url}")
                cancelled.wait(0.5)

    def schedule_self_restart(self, command, cwd):
        """Launch start-workbench.ps1 -Restart in a detached process so it survives server exit."""
        script = self.app_root / "start-workbench.ps1"
        log_file = self.data_dir / "review-restart.log"
        log_file.parent.mkdir(parents=True, exist_ok=True)

        def literal(value):
            return "'" + str(value).replace("'", "''") + "'"

        # A WMI-created helper survives the outgoing launcher's process tree.
        # Pass the data home explicitly because WMI does not inherit this environment.
        restart = (
            f"$env:AGENT_WORKBENCH_HOME={literal(self.data_dir.parent)}; "
            f"Start-Sleep -Milliseconds 1500; & {literal(script)} -Restart -DetachedLauncher "
            f"*> {literal(log_file)}"
        )
        encoded = b64encode(restart.encode("utf-16-le")).decode("ascii")
        command_line = (
            f'"{Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"}" '
            f"-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {encoded}"
        )
        launch = (
            "$startup=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly "
            "-Property @{ShowWindow=[uint16]0}; "
            "$result=Invoke-CimMethod -ClassName Win32_Process -MethodName Create "
            f"-Arguments @{{CommandLine={literal(command_line)}; "
            f"CurrentDirectory={literal(self.app_root)}; ProcessStartupInformation=$startup}}; "
            "if ($result.ReturnValue -ne 0) { throw ('Restart launch failed: '+$result.ReturnValue) }"
        )
        log.info("Auto-restarting workbench due to server code change: %s", cwd)
        try:
            subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", launch],
                           cwd=self.app_root, check=True, capture_output=True, text=True,
                           timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except subprocess.SubprocessError as error:
            raise OSError("无法启动重启进程") from error

    def restart_workbench(self, command, cwd, settings, targets):
        # The launcher itself uses Win32_Process.Create for the replacement
        # server. This detached helper also survives the outgoing server.
        payload = json.dumps([command, str(cwd), settings.timeout, settings.ready_url,
                              [(isinstance(target, Path), str(target)) for target in targets]])
        log.info("Restarting workbench from review checkout: %s", cwd)
        log_file = self.data_dir / "review-restart.log"
        log_file.parent.mkdir(parents=True, exist_ok=True)
        with log_file.open("ab") as output:
            offset = output.tell()
            process = subprocess.Popen([sys.executable, "-X", "utf8", "-c", RESTART_HELPER, payload],
                                       cwd=cwd, stdin=subprocess.DEVNULL, stdout=output,
                                       stderr=subprocess.STDOUT,
                                       creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)
        if code := process.wait():
            with log_file.open("rb") as output:
                output.seek(offset)
                tail = "\n".join(console_text(output.read()).splitlines()[-20:])
            raise ValueError(f"重启命令退出码 {code}\n{tail}")

    def run_command(self, command, cwd, timeout):
        log.info("Review restart command in %s: %s", cwd, command)
        try:
            result = subprocess.run(command, cwd=cwd, timeout=timeout, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT)
        except subprocess.TimeoutExpired as error:
            tail = "\n".join(console_text(error.output).splitlines()[-20:])
            raise ValueError(f"重启命令超时（{timeout} 秒）\n{tail}") from error
        output = "\n".join(console_text(result.stdout).splitlines()[-20:])
        if output:
            log.info("Review restart output:\n%s", output)
        if result.returncode:
            raise ValueError(f"重启命令退出码 {result.returncode}\n{output}")

