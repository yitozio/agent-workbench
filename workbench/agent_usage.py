"""Read and normalize account quota returned by supported local Agent CLIs."""
import json
import os
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Lock, Thread
from time import monotonic

from workbench.agent_cli import read_command, resolve, stop_process

SOURCES = {"codex": "Codex App Server", "antigravity": "Antigravity CLI"}
TTL = timedelta(minutes=10)
LIMIT_ID = re.compile(r"^[ \w.-]{1,80}$")
_HELP_CACHE_LOCK = Lock()
_HELP_CACHE = {}


class UsageUnavailable(Exception):
    def __init__(self, status, reason):
        self.status = status
        self.reason = reason


def timestamp(value):
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value)
        except ValueError:
            return None
        return parsed.astimezone(timezone.utc).isoformat() if parsed.tzinfo else None
    if type(value) in (float, int) and 0 < value < 4102444800:
        return datetime.fromtimestamp(value, timezone.utc).isoformat()
    return None


def codex_limits(executable, cwd, timeout=15):
    """Use only the public initialize, account/read and rateLimits/read requests."""
    options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
    with subprocess.Popen([executable, "app-server", "--listen", "stdio://"], cwd=cwd,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **options) as process:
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
                    raise UsageUnavailable("failed", "额度查询超时") from None
                if response is None:
                    raise UsageUnavailable("failed", "额度查询进程提前退出")
                if response["id"] == identifier:
                    break
            if isinstance(response.get("result"), dict):
                return response["result"]
            error = response.get("error")
            if isinstance(error, dict):
                if error.get("code") == -32601:
                    raise UsageUnavailable("unsupported", "当前 Codex 版本不支持额度接口")
                message = str(error.get("message", "")).casefold()
                if error.get("code") in (401, 403) or any(term in message for term in ("unauthorized", "401", "403")):
                    raise UsageUnavailable("unauthorized", "CLI 登录或权限不足")
            raise UsageUnavailable("failed", "Codex 未返回可读取额度")

        reader = Thread(target=receive, daemon=True)
        reader.start()
        try:
            call("initialize", 1, {"clientInfo": {"name": "agent-workbench", "version": "1"}})
            send("initialized")
            account = call("account/read", 2, {"refreshToken": False}).get("account")
            if not isinstance(account, dict):
                raise UsageUnavailable("unauthorized", "请先登录 Codex")
            if account.get("type") not in {"chatgpt", "chatgptAuthTokens"}:
                raise UsageUnavailable("unsupported", "该认证方式没有 ChatGPT 额度接口")
            return call("account/rateLimits/read", 3)
        finally:
            if process.poll() is None:
                stop_process(process)
            reader.join(timeout=0.25)


def codex_buckets(payload):
    buckets = payload.get("rateLimitsByLimitId")
    if not isinstance(buckets, dict) or not buckets:
        buckets = {"codex": payload.get("rateLimits")}
    rows = []
    for key, value in buckets.items():
        if not isinstance(value, dict) or not LIMIT_ID.fullmatch(key):
            continue
        for window in ("primary", "secondary"):
            data = value.get(window)
            if not isinstance(data, dict):
                continue
            used = data.get("usedPercent")
            if type(used) not in (int, float) or not 0 <= used <= 100:
                continue
            minutes = data.get("windowDurationMins")
            window_minutes = minutes if type(minutes) is int and minutes > 0 else None
            label = f"{key} · {window_minutes} 分钟" if window_minutes else key
            rows.append({"label": label, "remaining": round(100 - used, 1), "unit": "%",
                         "window_minutes": window_minutes, "reset": timestamp(data.get("resetsAt"))})
    return rows


def _antigravity_supports_json_usage(executable, cwd):
    try:
        mtime_ns = os.stat(executable).st_mtime_ns
    except OSError:
        mtime_ns = None
    cache_key = (executable, mtime_ns)
    with _HELP_CACHE_LOCK:
        if cache_key in _HELP_CACHE:
            return _HELP_CACHE[cache_key]
    code, out, err = read_command([executable, "usage", "--help"], cwd, 5)
    supported = code == 0 and "--json" in (out + err)
    with _HELP_CACHE_LOCK:
        _HELP_CACHE[cache_key] = supported
    return supported


def antigravity_buckets(executable, cwd, timeout=18):
    if not _antigravity_supports_json_usage(executable, cwd):
        raise UsageUnavailable("unsupported", "当前 Antigravity 版本未提供 JSON 额度查询")
    code, out, err = read_command([executable, "usage", "--json"], cwd, timeout)
    message = (out + err).casefold()
    if code and any(word in message for word in ("not logged in", "unauthorized", "sign in", "login required")):
        raise UsageUnavailable("unauthorized", "请先登录 Antigravity")
    if code:
        raise UsageUnavailable("failed", "Antigravity 额度查询失败")
    payload = json.loads(out)
    command = payload.get("command", {})
    if not isinstance(command, dict) or not isinstance(command.get("data"), dict):
        return []
    rows = []
    groups = command["data"].get("groups")
    if not isinstance(groups, list):
        return rows
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("buckets"), list):
            continue
        for item in group["buckets"]:
            if not isinstance(item, dict):
                continue
            key, fraction = item.get("id"), item.get("remaining_fraction")
            if isinstance(key, str) and LIMIT_ID.fullmatch(key) and type(fraction) in (int, float) and 0 <= fraction <= 1:
                minutes = item.get("window_minutes")
                window_minutes = minutes if type(minutes) is int and minutes > 0 else None
                rows.append({"label": key, "remaining": round(fraction * 100, 1), "unit": "%",
                             "window_minutes": window_minutes, "reset": timestamp(item.get("reset_time"))})
    return rows


def quota_status(agent, cwd, *, refresh=False):
    info = {"source": SOURCES.get(agent.id), "windows": [], "updated": None}
    if not info["source"]:
        return {**info, "status": "unsupported", "reason": "此 CLI 没有可用的额度适配器"}
    executable = resolve(agent)
    if not executable or (os.name == "nt" and Path(executable).suffix.lower() != ".exe"):
        return {**info, "status": "missing", "reason": "未发现可查询额度的 CLI"}
    if not refresh:
        return {**info, "status": "pending", "reason": "尚未查询额度"}
    info["updated"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    try:
        rows = codex_buckets(codex_limits(executable, cwd)) if agent.id == "codex" else antigravity_buckets(executable, cwd)
        if not rows:
            raise UsageUnavailable("failed", "CLI 未返回可识别的额度字段")
        return {**info, "status": "ready", "reason": "", "windows": rows}
    except UsageUnavailable as error:
        return {**info, "status": error.status, "reason": error.reason}
    except subprocess.TimeoutExpired:
        return {**info, "status": "failed", "reason": "额度查询超时"}
    except (OSError, ValueError, AttributeError):
        return {**info, "status": "failed", "reason": "无法读取 CLI 额度响应"}


class QuotaCache:
    def __init__(self):
        self.values = {}
        self.refresh_lock = Lock()
        self.values_lock = Lock()

    @staticmethod
    def key(agent):
        return agent.id, agent.executable, resolve(agent)

    def view(self, agent, cwd, *, now=None):
        with self.values_lock:
            value = self.values.get(self.key(agent))
        if value is None:
            return quota_status(agent, cwd)
        if value["status"] != "ready":
            return value
        now = now or datetime.now(timezone.utc)
        if now - datetime.fromisoformat(value["updated"]) >= TTL:
            return {**value, "status": "expired", "windows": [], "reason": "额度快照已过期，请刷新"}
        windows = [row for row in value["windows"] if not row["reset"] or datetime.fromisoformat(row["reset"]) > now]
        if not windows:
            return {**value, "status": "expired", "windows": [], "reason": "额度窗口已重置，请刷新"}
        return {**value, "windows": windows}

    def refresh(self, agents, cwd):
        if not self.refresh_lock.acquire(blocking=False):
            raise UsageUnavailable("busy", "正在查询额度")
        try:
            agent_list = list(agents)
            if len(agent_list) <= 1:
                values = {self.key(agent): quota_status(agent, cwd, refresh=True) for agent in agent_list}
            else:
                with ThreadPoolExecutor(max_workers=min(len(agent_list), 4)) as pool:
                    futures = [(agent, pool.submit(quota_status, agent, cwd, refresh=True)) for agent in agent_list]
                    values = {self.key(agent): future.result() for agent, future in futures}
            with self.values_lock:
                self.values = values
        finally:
            self.refresh_lock.release()
