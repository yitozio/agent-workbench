"""Local CLI configuration and read-only capability probes."""
import json
import os
import re
import shutil
import signal
import subprocess
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import RLock, Thread
from time import monotonic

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


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Agent(StrictModel):
    id: str = Field(pattern=r"^(codex|antigravity|claude|custom-[a-z0-9-]{1,64})$")
    name: str = Field(min_length=1, max_length=80)
    executable: str = Field(default="", max_length=500)
    active: bool = True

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

    planning_alternatives: list[Stage] = Field(default_factory=list, max_length=30)
    execution_alternatives: list[Stage] = Field(default_factory=list, max_length=30)

    def stage_options(self, phase):
        return [getattr(self, phase), *getattr(self, phase + "_alternatives")]

    def stage_choice(self, phase, agent_id):
        return next((option for option in self.stage_options(phase) if option.agent == agent_id),
                    Stage(agent=agent_id))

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


MODEL_ID = re.compile(r"^[\w./:@-]{1,128}$")


def _codex_models(executable, cwd, timeout):
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    with subprocess.Popen(
        [executable, "app-server", "--listen", "stdio://"],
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


def _antigravity_models(executable, cwd, timeout):
    code, out, err = read_command([executable, "models"], cwd, timeout)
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
        label = parts[1].strip() if len(parts) > 1 and parts[1].strip() else mid
        models.append({"id": mid, "label": label, "default": False})
    return {
        "status": "ok" if models else "empty",
        "models": models,
        "source": "Antigravity CLI (agy models)",
        "reason": "" if models else "未检测到可用模型，可选择 CLI 默认或手动输入",
    }


def list_models(agent, cwd, timeout=15):
    base = {"id": agent.id, "models": [], "source": None}
    if agent.id not in BUILTINS:
        return {**base, "status": "unsupported", "reason": "当前自定义 Agent 不支持模型参数"}
    if agent.id == "claude":
        return {**base, "status": "unsupported", "reason": "Claude Code CLI 暂未提供只读模型枚举命令，可选择 CLI 默认或手动输入"}
    executable = resolve(agent)
    if not executable:
        return {**base, "status": "missing", "reason": "找不到 CLI"}
    if os.name == "nt" and Path(executable).suffix.lower() != ".exe":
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

    def enable(self, agent, cwd, timeout=3):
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

    def probe_enabled(self, agents, cwd, timeout=3):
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
