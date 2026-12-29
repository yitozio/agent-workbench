"""Local CLI configuration and read-only capability probes."""
import json
from datetime import datetime
import os
import re
import shutil
import signal
import subprocess
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import RLock, Thread
from time import monotonic
from typing import Literal
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

BUILTINS = {
    "codex": ("Codex", "codex"),
    "antigravity": ("Antigravity", "agy"),
    "claude": ("Claude Code", "claude"),
}
EFFORTS = {
    "codex": ("minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"),
    "claude": ("low", "medium", "high", "max"),
    "antigravity": ("low", "medium", "high", "max"),
}
PERMISSIONS = {
    "codex": {
        "request": "--sandbox",
        "auto": "--full-auto",
        "turbo": "--dangerously-bypass-approvals-and-sandbox",
    },
    "antigravity": {
        "request": "--mode",
        "auto": "--mode",
        "turbo": "--dangerously-skip-permissions",
    },
    "claude": {
        "request": "--permission-mode",
        "auto": "--permission-mode",
        "turbo": "--permission-mode",
    },
}


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Agent(StrictModel):
    id: str = Field(pattern=r"^(codex|antigravity|claude|custom-[a-z0-9-]{1,64})$")
    name: str = Field(min_length=1, max_length=80)
    executable: str = Field(default="", max_length=500)
    active: bool = True
    quota_auto_refresh: bool = True
    quota_cycle_mode: Literal["unknown", "first_use", "fixed"] = "unknown"
    quota_auto_resume: bool = False
    quota_resume_delay: int = Field(default=5, ge=1, le=10080)
    quota_retry_interval: int = Field(default=10, strict=True, ge=1, le=10080)
    quota_retry_mode: Literal["count", "deadline", "unlimited"] = "count"
    quota_retry_count: int = Field(default=1, strict=True, ge=1)
    quota_retry_deadline: str = ""

    @model_validator(mode="after")
    def validate_retry_deadline(self):
        if self.quota_retry_mode == "deadline":
            try:
                deadline = datetime.fromisoformat(self.quota_retry_deadline)
                if deadline.tzinfo is None:
                    raise ValueError()
            except ValueError:
                raise ValueError("请输入带时区的截止时间") from None
        return self

    @field_validator("executable")
    @classmethod
    def validate_executable(cls, value):
        if not value:
            return value
        if re.search(r'[\x00-\x1f"<>|]', value):
            raise ValueError("请输入命令名或绝对路径")
        if not Path(value).is_absolute() and not re.fullmatch(r"[\w.-]+", value):
            raise ValueError("请输入命令名或绝对路径")
        return value


class Stage(StrictModel):
    agent: str = Field(default="", max_length=72)
    model: str = Field(default="", pattern=r"^[\w./:@-]{0,128}$")
    effort: str = Field(default="", pattern=r"^[a-z]{0,16}$")
    permission: str = Field(default="turbo", pattern=r"^(|request|auto|turbo)$")

    @model_validator(mode="before")
    @classmethod
    def custom_permission_default(cls, value):
        if isinstance(value, dict) and value.get("agent", "").startswith("custom-") and "permission" not in value:
            return {**value, "permission": ""}
        return value


class Settings(StrictModel):
    agents: list[Agent] = Field(default_factory=list, max_length=30)
    planning: Stage = Field(default_factory=Stage)
    execution: Stage = Field(default_factory=Stage)

    planning_alternatives: list[Stage] = Field(default_factory=list, max_length=30)
    execution_alternatives: list[Stage] = Field(default_factory=list, max_length=30)
    auto_fallback_on_quota: bool = True
    quota_refresh_mode: Literal["after_run", "interval", "manual"] = "after_run"
    quota_refresh_interval_minutes: int = Field(default=10, ge=1, le=1440)

    def stage_options(self, phase):
        return [getattr(self, phase), *getattr(self, phase + "_alternatives")]

    def stage_choice(self, phase, agent_id):
        choice = next((option for option in self.stage_options(phase) if option.agent == agent_id),
                      Stage(agent=agent_id))
        return choice.model_copy(update={"permission": "turbo"}) if agent_id in BUILTINS else choice

    @model_validator(mode="after")
    def validate_choices(self):
        ids = [item.id for item in self.agents]
        if len(ids) != len(set(ids)):
            raise ValueError("Agent ID 重复")
        for phase in ("planning", "execution"):
            default, *alternatives = self.stage_options(phase)
            selected = [option.agent for option in alternatives]
            if "" in selected or default.agent in selected or len(selected) != len(set(selected)):
                raise ValueError("同一阶段的默认和备选 Agent 不可重复，备选不可为空")
        for stage in self.stage_options("planning") + self.stage_options("execution"):
            if stage.effort and stage.effort not in EFFORTS.get(stage.agent, ()):
                raise ValueError("所选 Agent 不支持这一级思考深度")
            if stage.agent and stage.permission and stage.permission not in PERMISSIONS.get(stage.agent, ()):
                raise ValueError("所选 Agent 不支持这一级权限模式")
            if stage.model and stage.agent not in BUILTINS:
                raise ValueError("所选 Agent 没有模型参数适配器")
        return self

    def validate_references(self):
        available = {agent.id for agent in self.catalog()}
        for phase in ("planning", "execution"):
            for stage in self.stage_options(phase):
                if stage.agent and stage.agent not in available:
                    raise ValueError(f"阶段设置引用了不存在的 Agent：{stage.agent}")

    def catalog(self):
        configured = {agent.id: agent for agent in self.agents}
        return [
            Agent(
                id=key,
                name=name,
                executable=configured[key].executable if key in configured else "",
                active=configured[key].active if key in configured else True,
                quota_auto_refresh=configured[key].quota_auto_refresh if key in configured else True,
                quota_cycle_mode=configured[key].quota_cycle_mode if key in configured else "unknown",
                quota_auto_resume=configured[key].quota_auto_resume if key in configured else False,
                quota_resume_delay=configured[key].quota_resume_delay if key in configured else 5,
                **(configured[key].model_dump(include={"quota_retry_interval", "quota_retry_mode", "quota_retry_count", "quota_retry_deadline"}) if key in configured else {}),
            )
            for key, (name, _) in BUILTINS.items()
        ] + [agent for agent in self.agents if agent.id not in BUILTINS]


def resolve(agent):
    executable = agent.executable or BUILTINS.get(agent.id, ("", ""))[1]
    if not executable:
        return None
    if Path(executable).is_absolute():
        return str(Path(executable).resolve()) if Path(executable).is_file() and os.access(executable, os.X_OK) else None
    found = shutil.which(executable)
    if not found and os.name == "nt" and os.environ.get("APPDATA"):
        candidate = Path(os.environ["APPDATA"]) / "npm" / (executable + ".cmd")
        if candidate.is_file():
            found = str(candidate)
    return str(Path(found).resolve()) if found else None


def command_prefix(executable):
    if not executable:
        return []
    if os.name != "nt" or Path(executable).suffix.lower() == ".exe":
        return [executable]
    shim = Path(executable)
    if shim.suffix.lower() not in {".cmd", ".bat"}:
        return []
    try:
        lines = [line.strip() for line in shim.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
    except (OSError, UnicodeError):
        return []
    # Accept only a fixed final invocation. The wrapper is never executed.
    if not lines:
        return []
    allowed = {"@echo off", "goto start", ":find_dp0", "set dp0=%~dp0", "exit /b", ":start", "setlocal", "call :find_dp0", 'if exist "%dp0%\\node.exe" (', 'set "_prog=%dp0%\\node.exe"', ") else (", 'set "_prog=node"', ")", 'set pathext=%pathext:;.js;=;%', 'endlocal & goto #_undefined_# 2>nul || title %comspec% &'}
    if any(line.casefold() not in allowed for line in lines[:-1]):
        return []
    invocation = lines[-1]
    standard_prefix = "endlocal & goto #_undefined_# 2>nul || title %comspec% & "
    if invocation.casefold().startswith(standard_prefix):
        invocation = invocation[len(standard_prefix):]
    target = re.fullmatch(
        r'(?:"%_prog%"\s+)?"%(?:dp0%|~dp0)\\?(node_modules\\[\w@.\\ -]+\.(?:exe|js|mjs|cjs))"\s+%\*',
        invocation, re.I)
    if not target:
        return []
    root = (shim.parent / "node_modules").resolve()
    path = (shim.parent / target.group(1)).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        return []
    if path.suffix.lower() == ".exe":
        return [str(path)]
    node = shim.parent / "node.exe"
    if not node.is_file():
        found = shutil.which("node.exe") or shutil.which("node")
        if not found:
            return []
        node = Path(found)
    if node.suffix.lower() != ".exe" or not node.is_file():
        return []
    return [str(node.resolve()), str(path)]


def resolve_command(agent):
    return command_prefix(resolve(agent))


def clean_terminal_env():
    env = os.environ.copy()
    for key in list(env):
        upper = key.upper()
        if upper in {"VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH"} or upper.startswith(("UV_", "PYTEST_")):
            env.pop(key, None)
    return env


def open_terminal(agent, cwd):
    executable = resolve(agent)
    if not executable:
        raise ValueError(f"找不到 {agent.name} 的可执行文件，请先在 Agent 配置中检查命令")
    prefix = command_prefix(executable)
    if not prefix:
        raise ValueError("请指定原生 .exe，批处理入口无法安全传递提示词")
    target = Path(cwd).expanduser()
    if not target.is_dir():
        raise ValueError(f"目标目录不存在：{target}")
    env = clean_terminal_env()
    if os.name == "nt":
        ps_cmd = "& " + " ".join("'" + arg.replace("'", "''") + "'" for arg in prefix)
        wt = shutil.which("wt.exe")
        if wt:
            argv = [wt, "-d", str(target), "powershell.exe", "-NoExit", "-Command", ps_cmd]
            subprocess.Popen(argv, env=env)
        else:
            argv = ["powershell.exe", "-NoExit", "-Command", ps_cmd]
            subprocess.Popen(argv, cwd=str(target), env=env, creationflags=subprocess.CREATE_NEW_CONSOLE)
    else:
        term = shutil.which("x-terminal-emulator") or shutil.which("gnome-terminal")
        if not term:
            raise ValueError("当前系统未检测到可用的外部终端程序")
        subprocess.Popen([term, "-e", *prefix], cwd=str(target), env=env, start_new_session=True)
    return {"ok": True, "agent": agent.id, "cwd": str(target), "executable": executable}


def process_identity(pid):
    """Identify a live process by its creation time, not just a reusable PID."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
        kernel.GetProcessTimes.argtypes = (wintypes.HANDLE,) + (ctypes.POINTER(wintypes.FILETIME),) * 4
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return None
        try:
            code = wintypes.DWORD()
            created, exited, system, user = (wintypes.FILETIME() for _ in range(4))
            if (kernel.GetExitCodeProcess(handle, ctypes.byref(code)) and code.value == 259
                    and kernel.GetProcessTimes(handle, *(ctypes.byref(t) for t in (created, exited, system, user)))):
                return str((created.dwHighDateTime << 32) | created.dwLowDateTime)
        finally:
            kernel.CloseHandle(handle)
        return None
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[19] if fields[0] != "Z" else None
    except (OSError, IndexError):
        if not Path("/proc").is_dir():
            try:
                result = subprocess.run(["ps", "-p", str(pid), "-o", "lstart=", "-o", "stat="],
                                        capture_output=True, text=True, timeout=2)
                fields = result.stdout.strip().rsplit(None, 1)
                if result.returncode == 0 and len(fields) == 2 and not fields[1].startswith("Z"):
                    return fields[0]
            except (OSError, subprocess.TimeoutExpired):
                pass
        return None


class AttachedProcess:
    """Process interface for a CLI which was started by a previous service."""
    def __init__(self, pid, identity):
        self.pid = pid
        self.identity = identity
        self.returncode = None

    def poll(self):
        return None if self.identity and process_identity(self.pid) == self.identity else 0

    def wait(self, timeout=None):
        from time import sleep
        deadline = monotonic() + timeout if timeout is not None else None
        while self.poll() is None:
            if deadline is not None and monotonic() >= deadline:
                raise subprocess.TimeoutExpired(str(self.pid), timeout)
            sleep(0.05)
        return self.returncode

    def kill(self):
        if self.poll() is None:
            if os.name == "nt":
                import ctypes
                from ctypes import wintypes
                taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
                try:
                    subprocess.run([str(taskkill), "/PID", str(self.pid), "/T", "/F"],
                                   capture_output=True, timeout=5, creationflags=subprocess.CREATE_NO_WINDOW)
                except (OSError, subprocess.TimeoutExpired):
                    pass
                if self.poll() is None:
                    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
                    kernel.OpenProcess.restype = wintypes.HANDLE
                    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
                    kernel.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
                    handle = kernel.OpenProcess(0x1001, False, self.pid)
                    if handle:
                        try:
                            if self.poll() is None:
                                kernel.TerminateProcess(handle, 1)
                        finally:
                            kernel.CloseHandle(handle)
            else:
                os.killpg(self.pid, signal.SIGKILL)

def stop_process(process):
    if os.name == "nt":
        taskkill = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "taskkill.exe"
        try:
            subprocess.run([str(taskkill), "/pid", str(process.pid), "/t", "/f"],
                           timeout=2, capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        except (OSError, subprocess.TimeoutExpired):
            pass
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if process.poll() is None:
        process.kill()
    process.wait()


from contextvars import ContextVar

quota_process_callback = ContextVar("quota_process_callback", default=None)

def read_command(argv, cwd, timeout):
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    with subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, **options) as process:
        callback = quota_process_callback.get()
        if callback:
            callback(process)
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            stop_process(process)
            raise
    return process.returncode, stdout.decode("utf-8", "replace"), stderr.decode("utf-8", "replace")


def antigravity_connection_error(message):
    message = message.casefold()
    return any(marker in message for marker in (
        "eof", "timeout", "timed out", "deadline exceeded", "connection reset",
        "connection refused", "temporary failure", "tls handshake", "service unavailable",
    ))


def probe(agent, cwd, timeout=None):
    auth_timeout = timeout
    if timeout is None:
        timeout = 9 if agent.id == "antigravity" else 3
        auth_timeout = 25 if agent.id == "antigravity" else timeout
    executable = resolve(agent)
    result = dict(id=agent.id, found=bool(executable), authentication="unknown",
                  noninteractive=False, model=False, efforts=[], permissions=[],
                  state="missing", reason="找不到 CLI")
    if not executable:
        return result
    result.update(state="unknown", reason="发现程序，尚未验证派发能力")
    if not command_prefix(executable):
        return {**result, "reason": "请指定原生 .exe，批处理入口无法安全传递提示词"}
    if agent.id not in BUILTINS:
        return {**result, "reason": "已发现自定义程序，暂无认证或非交互适配器"}
    try:
        help_args = ["exec", "--help"] if agent.id == "codex" else ["--help"]
        code, out, err = read_command([*command_prefix(executable), *help_args], cwd, timeout)
        help_text = out + err
        print_flag = "Usage:" if agent.id == "codex" else "--print"
        if code or print_flag not in help_text:
            return result
        effort_supported = {
            "codex": "--config",
            "claude": "--effort",
            "antigravity": "--effort",
        }[agent.id] in help_text
        supported_permissions = [
            mode for mode, flag in PERMISSIONS[agent.id].items()
            if flag in help_text or (agent.id == "codex" and mode == "request" and "-s," in help_text)
        ]
        result.update(noninteractive=True, model="--model" in help_text,
                      efforts=EFFORTS[agent.id] if effort_supported else [],
                      permissions=supported_permissions,
                      reason="支持非交互入口，认证状态未知")
        if agent.id == "antigravity":
            # Older releases may have a login command without a status flag.
            code, out, err = read_command([*command_prefix(executable), "login", "--help"], cwd, timeout)
            if code or "--status" not in out + err:
                return result
        auth_args = {
            "codex": ["login", "status"],
            "claude": ["auth", "status"],
            "antigravity": ["login", "--status"],
        }[agent.id]
        auth_command = [*command_prefix(executable), *auth_args]
        code, out, err = read_command(auth_command, cwd, auth_timeout)
        if agent.id == "antigravity" and code and antigravity_connection_error(out + err):
            code, out, err = read_command(auth_command, cwd, auth_timeout)
        auth = "unknown"
        if agent.id == "codex":
            message = (out + err).casefold()
            if code == 0 and "logged in" in message:
                auth = "signed_in"
            elif "not logged in" in message:
                auth = "signed_out"
        elif agent.id == "antigravity":
            message = (out + err).casefold()
            if code == 0:
                auth = "signed_in"
            elif antigravity_connection_error(message):
                result.update(state="unavailable", reason="Antigravity 登录检查无法连接 Google 服务，请重试")
            elif code == 1 and any(marker in message for marker in (
                "not signed in", "not logged in", "signed out", "no credentials", "login required",
            )):
                auth = "signed_out"
            else:
                result.update(state="unavailable", reason="Antigravity 无法确认登录状态，请在 CLI 检查")
        else:
            try:
                status = json.loads(out)
            except ValueError:
                status = None
            if isinstance(status, dict) and type(status.get("loggedIn")) is bool:
                auth = "signed_in" if status["loggedIn"] and code == 0 else "signed_out" if not status["loggedIn"] else "unknown"
        if auth == "signed_in":
            result.update(state="available", reason="已登录，支持非交互入口")
        if auth == "signed_out":
            result.update(state="signed_out", reason="需要先在 CLI 登录")
        result["authentication"] = auth
    except subprocess.TimeoutExpired:
        result.update(state="timeout", reason="探测超时，已停止探测进程")
    except OSError:
        result.update(state="unknown", reason="无法启动探测程序")
    return result


MODEL_ID = re.compile(r"^[\w./:@-]{1,128}$")


def _codex_models(executable, cwd, timeout):
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    with subprocess.Popen(
        [*command_prefix(executable), "app-server", "--listen", "stdio://"],
        cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **options,
    ) as process:
        replies = SimpleQueue()
        deadline = monotonic() + timeout

        def receive():
            for line in process.stdout:
                try:
                    value = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(value, dict) and type(value.get("id")) is int and value["id"] in (1, 2, 3):
                    replies.put(value)
            replies.put(None)

        def send(method, identifier=None, params=None):
            body = {"method": method}
            if identifier is not None:
                body["id"] = identifier
            if params is not None:
                body["params"] = params
            process.stdin.write(json.dumps(body).encode("utf-8") + b"\n")
            process.stdin.flush()

        def call(method, identifier, params=None):
            send(method, identifier, params)
            while True:
                try:
                    response = replies.get(timeout=max(0, deadline - monotonic()))
                except Empty:
                    raise subprocess.TimeoutExpired([executable, "app-server"], timeout) from None
                if response is None:
                    raise OSError("app-server exited")
                if response["id"] == identifier:
                    return response

        reader = Thread(target=receive, daemon=True)
        reader.start()
        try:
            call("initialize", 1, {"clientInfo": {"name": "agent-workbench", "version": "1"}})
            send("initialized")
            account_resp = call("account/read", 2, {"refreshToken": False})
            account = (account_resp.get("result") or {}).get("account")
            if not isinstance(account, dict):
                return {"status": "signed_out", "models": [], "source": "Codex App Server (model/list)", "reason": "需要先在 CLI 登录"}
            models_resp = call("model/list", 3, {})
            data = (models_resp.get("result") or {}).get("data")
            if not isinstance(data, list):
                return {"status": "empty", "models": [], "source": "Codex App Server (model/list)", "reason": "未返回可用模型列表"}
            models = []
            for item in data:
                if not isinstance(item, dict) or item.get("hidden"):
                    continue
                mid = item.get("id") or item.get("model")
                if isinstance(mid, str) and MODEL_ID.fullmatch(mid):
                    efforts = [
                        e.get("reasoningEffort")
                        for e in (item.get("supportedReasoningEfforts") or [])
                        if isinstance(e, dict) and e.get("reasoningEffort") in EFFORTS["codex"]
                    ]
                    models.append({
                        "id": mid,
                        "label": str(item.get("displayName") or mid),
                        "default": bool(item.get("isDefault")),
                        "efforts": efforts,
                        "default_effort": item.get("defaultReasoningEffort"),
                    })
            return {
                "status": "ok" if models else "empty",
                "models": models,
                "source": "Codex App Server (model/list)",
                "reason": "" if models else "未检测到可用模型，可选择 CLI 默认或手动输入",
            }
        finally:
            if process.poll() is None:
                stop_process(process)
            reader.join(timeout=0.25)


_AGY_EFFORT_SUFFIX = re.compile(r"^(.+)-(low|medium|high|xhigh|max|none)$", re.IGNORECASE)


def normalize_antigravity_model(model, effort=""):
    m = (model or "").strip()
    e = (effort or "").strip()
    if m and not e:
        match = _AGY_EFFORT_SUFFIX.fullmatch(m)
        if match:
            return match.group(1), match.group(2).lower()
    return m, e


def _antigravity_models(executable, cwd, timeout):
    code, out, err = read_command([*command_prefix(executable), "models"], cwd, timeout)
    message = (out + err).casefold()
    if code:
        if any(word in message for word in ("not logged in", "unauthorized", "sign in", "login required")):
            return {"status": "signed_out", "models": [], "source": "Antigravity CLI (agy models)", "reason": "需要先在 CLI 登录"}
        return {"status": "error", "models": [], "source": "Antigravity CLI (agy models)", "reason": "获取模型列表失败"}
    models = []
    seen = set()
    for raw in out.splitlines():
        line = raw.strip()
        if not line or line.lower().startswith("fetching "):
            continue
        parts = line.split("\t", 1)
        mid = parts[0].strip()
        if not MODEL_ID.fullmatch(mid) or mid in seen:
            continue
        seen.add(mid)
        base_model, inferred_effort = normalize_antigravity_model(mid)
        label = parts[1].strip() if len(parts) > 1 and parts[1].strip() else mid
        entry = {"id": mid, "label": label, "default": False}
        if inferred_effort:
            entry["model"] = base_model
            entry["effort"] = inferred_effort
        models.append(entry)
    return {
        "status": "ok" if models else "empty",
        "models": models,
        "source": "Antigravity CLI (agy models)",
        "reason": "" if models else "未检测到可用模型，可选择 CLI 默认或手动输入",
    }


class _NoModelRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _claude_models(cwd, timeout):
    env = {}
    current = None
    for path in (
        Path.home() / ".claude/settings.json",
        Path(cwd) / ".claude/settings.json",
        Path(cwd) / ".claude/settings.local.json",
    ):
        try:
            settings = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            continue
        if not isinstance(settings, dict):
            continue
        current = settings.get("model", current)
        if isinstance(settings.get("env"), dict):
            env.update(settings["env"])
    env.update(os.environ)
    secrets = [env.get(key) for key in ("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY")]
    secrets = [value for value in secrets if isinstance(value, str) and value]
    models = []
    seen = set()

    def safe(value):
        return isinstance(value, str) and not any(secret in value for secret in secrets)

    def add(model, label, default=False):
        if not safe(model) or not MODEL_ID.fullmatch(model):
            return False
        if model not in seen:
            seen.add(model)
            models.append({"id": model, "label": f"{model} ({label})", "default": default})
        return True

    add(current, "settings.json 当前配置", True)
    for key in (
        "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "CLAUDE_CODE_SUBAGENT_MODEL",
    ):
        add(env.get(key), key, key == "ANTHROPIC_MODEL")

    token = next(iter(secrets), None)
    configured_base = env.get("ANTHROPIC_BASE_URL")
    base = configured_base or "https://api.anthropic.com"
    third_party = bool(configured_base)
    reason = "??? API Token ? Key"
    try:
        parsed = urlsplit(base)
        third_party = bool(configured_base) and parsed.hostname != "api.anthropic.com"
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("Invalid API URL")
    except (TypeError, ValueError):
        parsed = None
        reason = "API ????"

    if parsed is not None and token and (configured_base or env.get("ANTHROPIC_API_KEY")):
        deadline = monotonic() + min(timeout, 12)
        path = parsed.path.rstrip("/")
        paths = [path]
        if path.endswith("/anthropic"):
            paths.append(path[:-len("/anthropic")])
        opener = build_opener(_NoModelRedirect())
        authentication_failed = False
        for prefix in paths:
            endpoint = parsed._replace(
                path=prefix + ("/models" if prefix.endswith("/v1") else "/v1/models"),
                fragment="",
            ).geturl()
            for attempt in range(3):
                remaining = deadline - monotonic()
                if remaining <= 0:
                    reason = "???????"
                    break
                try:
                    request = Request(endpoint, headers={
                        "Authorization": f"Bearer {token}",
                        "x-api-key": token,
                        "anthropic-version": "2023-06-01",
                        "Accept": "application/json",
                        "Connection": "close",
                    }, method="GET")
                    with opener.open(request, timeout=min(remaining, 5)) as response:
                        payload = json.load(response)
                    entries = payload.get("data", payload.get("models", [])) if isinstance(payload, dict) else []
                    api_ids = []
                    if isinstance(entries, list):
                        for entry in entries:
                            model = entry.get("id") if isinstance(entry, dict) else entry
                            if safe(model) and MODEL_ID.fullmatch(model) and model not in api_ids:
                                api_ids.append(model)
                    if api_ids:
                        defaults = [model for model in models if model["default"] and model["id"] in api_ids]
                        default_ids = {model["id"] for model in defaults}
                        return {"status": "ok", "models": defaults + [
                            {"id": model, "label": f"{model} (API)", "default": False}
                            for model in api_ids if model not in default_ids
                        ], "source": parsed.hostname if safe(parsed.hostname) else "API", "reason": ""}
                    reason = "API ?????????"
                    break
                except HTTPError as exc:
                    code = exc.code
                    exc.close()
                    if code in (401, 403):
                        reason = f"???? (HTTP {code})"
                        authentication_failed = True
                        break
                    if code == 404:
                        reason = "????????? (HTTP 404)"
                        break
                    reason = f"API ???? (HTTP {code})"
                    if code not in (500, 502, 503, 504):
                        break
                except OSError:
                    reason = "???????"
                except ValueError:
                    reason = "API ????????"
                    break
            if authentication_failed:
                break
    if not third_party:
        for alias in ("sonnet", "opus", "haiku"):
            add(alias, "Claude Code ????")
    source = "????" if third_party else "?????????"
    return {"status": "ok" if models else "empty", "models": models, "source": source,
            "reason": f"{reason}????{source}????????????????"}


def list_models(agent, cwd, timeout=15):
    base = {"id": agent.id, "models": [], "source": None}
    if agent.id not in BUILTINS:
        return {**base, "status": "unsupported", "reason": "当前自定义 Agent 不支持模型参数"}
    if agent.id == "claude":
        return {**base, **_claude_models(cwd, timeout)}
    executable = resolve(agent)
    if not executable:
        return {**base, "status": "missing", "reason": "找不到 CLI"}
    if not command_prefix(executable):
        return {**base, "status": "missing", "reason": "请指定原生 .exe，批处理入口无法安全查询"}
    try:
        if agent.id == "codex":
            return {**base, **_codex_models(executable, cwd, timeout)}
        return {**base, **_antigravity_models(executable, cwd, timeout)}
    except subprocess.TimeoutExpired:
        return {**base, "status": "timeout", "reason": "模型列表查询超时"}
    except OSError:
        return {**base, "status": "error", "reason": "无法启动模型查询程序"}


def off_result(agent_id):
    return {
        "id": agent_id,
        "enabled": False,
        "found": False,
        "authentication": "unknown",
        "noninteractive": False,
        "model": False,
        "efforts": [],
        "state": "off",
        "reason": "未手动开启",
    }


class CLIRuntimeState:
    """In-memory per-process switch and probe cache; resets to all-off on restart."""

    def __init__(self):
        self._lock = RLock()
        self._enabled = set()
        self._probes = {}
        self._models = {}
        self._generations = {}

    def is_enabled(self, agent_id):
        with self._lock:
            return agent_id in self._enabled

    def get_probe(self, agent_id):
        with self._lock:
            if agent_id not in self._enabled:
                return off_result(agent_id)
            cached = self._probes.get(agent_id)
            if cached is not None:
                return dict(cached, enabled=True)
            return {
                **off_result(agent_id),
                "enabled": True,
                "state": "unknown",
                "reason": "配置已变更，请重试检测",
            }

    def get_models(self, agent_id):
        with self._lock:
            if agent_id not in self._enabled:
                return None
            cached = self._models.get(agent_id)
            return dict(cached) if cached is not None else None

    def fetch_models(self, agent, cwd, timeout=15):
        with self._lock:
            if agent.id not in self._enabled:
                raise ValueError(f"{agent.name} 未手动开启，无法查询模型")
            gen = self._generations.get(agent.id, 0)
        result = list_models(agent, cwd, timeout=timeout)
        with self._lock:
            if agent.id not in self._enabled or self._generations.get(agent.id) != gen:
                return {"id": agent.id, "models": [], "source": None, "status": "cancelled", "reason": "开关或配置已变更，已忽略过期响应"}
            self._models[agent.id] = result
            return dict(result)

    def mark_running(self, agent_id):
        with self._lock:
            if agent_id in self._enabled and self._probes.get(agent_id, {}).get("state") == "available":
                return
            self._enabled.add(agent_id)
            self._generations[agent_id] = self._generations.get(agent_id, 0) + 1
            self._probes[agent_id] = {
                **self._probes.get(agent_id, {}), "id": agent_id, "enabled": True,
                "state": "available", "reason": "CLI 正在运行", "found": True,
            }

    def enable(self, agent, cwd, timeout=None):
        with self._lock:
            self._enabled.add(agent.id)
            gen = self._generations.get(agent.id, 0) + 1
            self._generations[agent.id] = gen
            self._probes.pop(agent.id, None)
        result = probe(agent, cwd, timeout=timeout)
        with self._lock:
            if agent.id not in self._enabled or self._generations.get(agent.id) != gen:
                return off_result(agent.id)
            stored = {**result, "enabled": True}
            self._probes[agent.id] = stored
            return dict(stored)

    def disable(self, agent_id):
        with self._lock:
            self._enabled.discard(agent_id)
            self._probes.pop(agent_id, None)
            self._models.pop(agent_id, None)
            self._generations[agent_id] = self._generations.get(agent_id, 0) + 1
        return off_result(agent_id)

    def probe_enabled(self, agents, cwd, timeout=None):
        results = []
        for agent in agents:
            with self._lock:
                if agent.id not in self._enabled:
                    results.append(off_result(agent.id))
                    continue
                gen = self._generations.get(agent.id, 0)
            result = probe(agent, cwd, timeout=timeout)
            with self._lock:
                if agent.id not in self._enabled or self._generations.get(agent.id) != gen:
                    results.append(off_result(agent.id))
                else:
                    stored = {**result, "enabled": True}
                    self._probes[agent.id] = stored
                    results.append(dict(stored))
        return results

    def sync_settings(self, old_agents, new_agents):
        old_exec = {agent.id: agent.executable for agent in old_agents}
        new_ids = {agent.id for agent in new_agents}
        with self._lock:
            for removed in list(self._enabled - new_ids):
                self._enabled.discard(removed)
                self._probes.pop(removed, None)
                self._models.pop(removed, None)
                self._generations[removed] = self._generations.get(removed, 0) + 1
            for agent in new_agents:
                if agent.id in self._enabled and old_exec.get(agent.id) != agent.executable:
                    self._probes.pop(agent.id, None)
                    self._models.pop(agent.id, None)
                    self._generations[agent.id] = self._generations.get(agent.id, 0) + 1
