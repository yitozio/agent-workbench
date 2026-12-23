"""Local CLI configuration and read-only capability probes."""
import json
import os
import re
import shutil
import signal
import subprocess
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

BUILTINS = {
    "codex": ("Codex", "codex"),
    "antigravity": ("Antigravity", "agy"),
    "claude": ("Claude Code", "claude"),
}
EFFORTS = {
    "codex": ("minimal", "low", "medium", "high", "xhigh"),
    "claude": ("low", "medium", "high", "max"),
    "antigravity": ("low", "medium", "high", "max"),
}


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Agent(StrictModel):
    id: str = Field(pattern=r"^(codex|antigravity|claude|custom-[a-z0-9-]{1,64})$")
    name: str = Field(min_length=1, max_length=80)
    executable: str = Field(default="", max_length=500)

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


class Settings(StrictModel):
    agents: list[Agent] = Field(default_factory=list, max_length=30)
    planning: Stage = Field(default_factory=Stage)
    execution: Stage = Field(default_factory=Stage)

    @model_validator(mode="after")
    def validate_choices(self):
        ids = [item.id for item in self.agents]
        if len(ids) != len(set(ids)):
            raise ValueError("Agent ID 重复")
        for stage in (self.planning, self.execution):
            if stage.effort and stage.effort not in EFFORTS.get(stage.agent, ()):
                raise ValueError("所选 Agent 不支持这一级思考深度")
            if stage.model and stage.agent not in BUILTINS:
                raise ValueError("所选 Agent 没有模型参数适配器")
        return self

    def catalog(self):
        configured = {agent.id: agent for agent in self.agents}
        return [
            Agent(id=key, name=name, executable=configured[key].executable if key in configured else "")
            for key, (name, _) in BUILTINS.items()
        ] + [agent for agent in self.agents if agent.id not in BUILTINS]


def resolve(agent):
    executable = agent.executable or BUILTINS.get(agent.id, ("", ""))[1]
    if not executable:
        return None
    if Path(executable).is_absolute():
        return str(Path(executable).resolve()) if Path(executable).is_file() and os.access(executable, os.X_OK) else None
    found = shutil.which(executable)
    return str(Path(found).resolve()) if found else None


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


def read_command(argv, cwd, timeout):
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    with subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, **options) as process:
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            stop_process(process)
            raise
    return process.returncode, stdout.decode("utf-8", "replace"), stderr.decode("utf-8", "replace")


def probe(agent, cwd, timeout=3):
    executable = resolve(agent)
    result = dict(id=agent.id, found=bool(executable), authentication="unknown",
                  noninteractive=False, model=False, efforts=[], state="missing", reason="找不到 CLI")
    if not executable:
        return result
    result.update(state="unknown", reason="发现程序，尚未验证派发能力")
    if os.name == "nt" and Path(executable).suffix.lower() != ".exe":
        return {**result, "reason": "请指定原生 .exe，批处理入口无法安全传递提示词"}
    if agent.id not in BUILTINS:
        return {**result, "reason": "已发现自定义程序，暂无认证或非交互适配器"}
    try:
        help_args = ["exec", "--help"] if agent.id == "codex" else ["--help"]
        code, out, err = read_command([executable, *help_args], cwd, timeout)
        help_text = out + err
        print_flag = "Usage:" if agent.id == "codex" else "--print"
        if code or print_flag not in help_text:
            return result
        effort_supported = {
            "codex": "--config",
            "claude": "--effort",
            "antigravity": "--effort",
        }[agent.id] in help_text
        result.update(noninteractive=True, model="--model" in help_text,
                      efforts=EFFORTS[agent.id] if effort_supported else [],
                      reason="支持非交互入口，认证状态未知")
        if agent.id == "antigravity":
            # Older releases may have a login command without a status flag.
            code, out, err = read_command([executable, "login", "--help"], cwd, timeout)
            if code or "--status" not in out + err:
                return result
        auth_args = {
            "codex": ["login", "status"],
            "claude": ["auth", "status"],
            "antigravity": ["login", "--status"],
        }[agent.id]
        code, out, err = read_command([executable, *auth_args], cwd, timeout)
        auth = "unknown"
        if agent.id == "codex":
            message = (out + err).casefold()
            if code == 0 and "logged in" in message:
                auth = "signed_in"
            elif "not logged in" in message:
                auth = "signed_out"
        elif agent.id == "antigravity":
            auth = {0: "signed_in", 1: "signed_out"}.get(code, "unknown")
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
