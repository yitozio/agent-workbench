"""Local CLI dispatch and persistent run metadata."""
import json
import os
import re
import sqlite3
import subprocess
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from threading import Event, RLock, Thread
from uuid import uuid4

from workbench.agent_cli import antigravity_connection_error, normalize_antigravity_model, resolve, command_prefix, stop_process, Agent, Stage, AttachedProcess, process_identity
from workbench.tasks import task_dir, read_task, reconcile_cli_cards, _needs_cli_review, STATUSES

SESSION_ID = re.compile(r"^[a-zA-Z0-9_-]{1,100}$")


def is_quota_or_rate_limit_error(text):
    return bool(re.search(
        r"\b(?:quota exceeded|insufficient_quota|rate limit(?:ed| exceeded| reached)?|"
        r"too many requests|usage limit|out of credits|billing hard limit|resource_exhausted)\b"
        r"|\b(?:http(?: status)?|status(?: code)?|error(?: code)?)[ :]+429\b|^429\b",
        text, re.I))


def is_exhausted_quota_error(text):
    return bool(re.search(r"\b(?:quota exceeded|insufficient_quota|usage limit(?: reached| exceeded)?|out of credits|billing hard limit)\b", text, re.I))


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_CODEX_TRACE_LINE = re.compile(
    r"^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\s+)?"
    r"(?:(?:ERROR|WARN|WARNING|INFO|DEBUG|TRACE)\s+)?"
    r"(codex_[a-z0-9_]+(?:::[a-z0-9_]+)+)\s*:\s*(.+)$",
    re.I,
)


def downgrade_codex_stderr_noise(agent_id, raw):
    """Rewrite known harmless Codex internal stderr diagnostics into a soft [debug] line."""
    if agent_id != "codex" or not raw:
        return None
    text = _ANSI_ESCAPE.sub("", str(raw)).strip()
    match = _CODEX_TRACE_LINE.match(text)
    if not match:
        return None
    module, message = match.group(1), match.group(2).strip()
    base, _, sub = module.partition("::")
    low = message.casefold()
    if base == "codex_models_manager" and sub == "manager":
        if any(blocked in low for blocked in (
                "unauthorized", "forbidden", "authentication", "auth failed", "invalid api key",
                "api key", "credential", "401", "403", "invalid model")):
            return None
        if "refresh available models" not in low or not any(
                marker in low for marker in ("timed out", "timeout", "failed", "error", "unavailable")):
            return None
    elif base == "codex_memories_write":
        if "phase 2" not in low or "no changes" not in low:
            return None
    else:
        return None
    return f"[debug] {base}: {message}（无害内部日志）"


def _unquote_arg_value(val):
    if not isinstance(val, str):
        return ""
    text = val.strip()
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        try:
            decoded = json.loads(text)
            if isinstance(decoded, str):
                text = decoded.strip()
        except ValueError:
            text = text[1:-1].strip()
    return text.replace("\r", " ").replace("\n", " ").strip()


def _summarize_tool_target(payload):
    if not isinstance(payload, dict):
        return ""
    for key in ("Path", "path", "file_path", "CommandLine", "command", "Target", "query", "url"):
        val = _unquote_arg_value(payload.get(key))
        if val:
            return val
    return ""


def _collapse_snippet(text, limit=180):
    compact = " ".join(str(text or "").split())
    if len(compact) <= limit:
        return compact
    return compact[:limit].rstrip() + "…"


def antigravity_transcript_roots():
    home = Path.home()
    return [
        home / ".gemini" / "antigravity-cli" / "brain",
        home / ".gemini" / "antigravity" / "brain",
    ]


def find_antigravity_transcript(session_id, roots=None):
    if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        return None
    for root in (roots if roots is not None else antigravity_transcript_roots()):
        if not root:
            continue
        candidate = Path(root) / session_id / ".system_generated" / "logs" / "transcript.jsonl"
        try:
            if candidate.is_file():
                return candidate
        except OSError:
            continue
    return None


def format_transcript_step(step):
    """Format a single Antigravity transcript.jsonl step into concise log lines."""
    if not isinstance(step, dict):
        return []
    stype = step.get("type")
    if stype == "USER_INPUT":
        return []
    lines = []
    if stype == "PLANNER_RESPONSE":
        thinking = step.get("thinking")
        if isinstance(thinking, str) and thinking.strip():
            lines.append(f"[thinking] {_collapse_snippet(thinking, 220)}")
        tool_calls = step.get("tool_calls")
        if isinstance(tool_calls, list):
            for call in tool_calls:
                if not isinstance(call, dict):
                    continue
                name = str(call.get("name") or "tool").strip()
                target = _summarize_tool_target(call.get("args") or call.get("input") or call.get("parameters"))
                lines.append(f"[tool] {name}" + (f" · {target}" if target else ""))
        content = step.get("content")
        if isinstance(content, str) and content.strip():
            lines.append(f"[reply] {_collapse_snippet(content, 240)}")
        return lines
    if stype == "GENERIC":
        exit_code = step.get("exit_code")
        err = step.get("error")
        raw_content = str(step.get("content") or "")
        body_lines = [
            ln.strip() for ln in raw_content.splitlines()
            if ln.strip() and not ln.startswith(("Created At:", "Completed At:"))
        ]
        summary = _collapse_snippet(body_lines[0], 140) if body_lines else ""
        if exit_code is not None and exit_code != 0:
            err_line = next(
                (ln for ln in body_lines if any(k in ln.lower() for k in ("error", "fail", "exception", "cannot", "denied", "not found"))),
                body_lines[0] if body_lines else "",
            )
            detail = _collapse_snippet(err_line or err or "", 160)
            lines.append(f"[tool_result] exit={exit_code}" + (f" · {detail}" if detail else ""))
            return lines
        if isinstance(err, str) and err.strip():
            lines.append(f"[tool_result] error · {_collapse_snippet(err, 160)}")
            return lines
        if summary:
            lines.append(f"[tool_result] {summary}")
        return lines
    if stype == "ERROR_MESSAGE":
        err = step.get("error")
        if isinstance(err, str) and err.strip():
            lines.append(f"[error] {_collapse_snippet(err, 220)}")
        return lines
    return []


def _extract_content_text(content):
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict):
                btype = block.get("type")
                if btype == "text" and block.get("text"):
                    parts.append(str(block["text"]).strip())
                elif btype == "thinking" and block.get("thinking"):
                    parts.append(f"[thinking] {str(block['thinking']).strip()[:200]}")
                elif btype == "tool_use":
                    target = _summarize_tool_target(block.get("input"))
                    parts.append(f"[tool] {block.get('name', '')}" + (f" · {target}" if target else ""))
            elif isinstance(block, str) and block.strip():
                parts.append(block.strip())
        return "\n".join(p for p in parts if p)
    return ""


def format_stream_event(agent_id, event):
    if not isinstance(event, dict):
        return None
    if agent_id == "codex":
        kind = event.get("type")
        if kind == "thread.started":
            tid = event.get("thread_id") or ""
            return f"[session] {tid}" if tid else "[start]"
        if kind == "turn.started":
            return "[step] 开始执行回合"
        if kind in {"item.started", "item.completed"}:
            item = event.get("item") if isinstance(event.get("item"), dict) else {}
            itype = item.get("type", "item")
            prefix = "start" if kind == "item.started" else itype
            text = item.get("text") or item.get("command") or item.get("message") or item.get("summary")
            if not text and isinstance(item.get("changes"), list):
                text = f"修改 {len(item['changes'])} 个文件"
            if text:
                output = item.get("aggregated_output") if kind == "item.completed" else None
                return f"[{prefix}] {str(text).strip()}" + (f"\n{output}" if output else "")
            if kind == "item.started" and itype:
                return f"[step] {itype}"
        elif kind == "error":
            return f"[error] {str(event.get('message') or event)}"
        elif kind == "turn.failed":
            err = event.get("error") if isinstance(event.get("error"), dict) else {}
            return f"[failed] {str(err.get('message') or event.get('error') or 'turn failed')}"
        elif kind == "turn.completed":
            return "[completed]"
        for key in ("message", "text", "summary", "delta"):
            val = event.get(key)
            if isinstance(val, str) and val.strip():
                return f"[{kind or 'event'}] {val.strip()}"
        return None
    if agent_id == "claude":
        kind = event.get("type")
        if kind == "system":
            if event.get("subtype") == "init" and event.get("session_id"):
                return f"[session] {event['session_id']}"
            msg = event.get("message") or event.get("subtype")
            return f"[system] {str(msg)}" if msg else None
        if kind == "assistant":
            msg = event.get("message") if isinstance(event.get("message"), dict) else {}
            text = _extract_content_text(msg.get("content"))
            return text if text else None
        if kind == "user":
            msg = event.get("message") if isinstance(event.get("message"), dict) else {}
            results = []
            for block in msg.get("content") or []:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    snippet = _extract_content_text(block.get("content")) or ("错误" if block.get("is_error") else "完成")
                    results.append(f"[tool_result] {snippet}")
            return "\n".join(results) or None
        if kind == "result":
            status = "error" if event.get("is_error") else "completed"
            text = event.get("result") or ""
            return f"[{status}] {str(text).strip()}" if text else f"[{status}]"
        for key in ("message", "text", "summary", "delta"):
            val = event.get(key)
            if isinstance(val, str) and val.strip():
                return f"[{kind or 'event'}] {val.strip()}"
        return None
    # antigravity
    ev = event.get("event") or event.get("type") or ""
    if ev == "result" and isinstance(event.get("result"), dict):
        res = event["result"]
        st = res.get("status", "DONE")
        msg = res.get("error") or res.get("text") or res.get("message") or ""
        return f"[{st}] {str(msg).strip()}" if msg else f"[{st}]"
    if ev in {"init", "start", "session", "conversation_started"}:
        cid = event.get("conversation_id") or event.get("session_id") or ""
        return f"[session] {cid}" if cid else f"[{ev}]"
    if ev in {"thinking", "thought", "reasoning"}:
        text = event.get("text") or event.get("thinking") or event.get("content") or ""
        if isinstance(text, str) and text.strip():
            return f"[thinking] {text.strip()}"
    if ev in {"tool_use", "tool_call", "tool", "action"}:
        name = event.get("name") or event.get("tool") or event.get("tool_name") or "tool"
        target = _summarize_tool_target(event.get("input") or event.get("args") or event.get("parameters"))
        return f"[tool] {name}" + (f" · {target}" if target else "")
    if ev in {"tool_result", "observation"}:
        name = event.get("name") or event.get("tool") or ""
        snippet = _extract_content_text(event.get("output") or event.get("content") or event.get("result") or "")
        if not snippet and event.get("error"):
            snippet = f"error: {event['error']}"
        label = f"tool_result {name}".strip()
        return f"[{label}] {snippet}" if snippet else f"[{label}]"
    if ev in {"assistant", "message", "text", "delta", "step", "progress"}:
        msg = event.get("message") if isinstance(event.get("message"), dict) else {}
        text = (
            event.get("text")
            or event.get("delta")
            or _extract_content_text(msg.get("content"))
            or _extract_content_text(event.get("content"))
            or event.get("summary")
        )
        if isinstance(text, str) and text.strip():
            return text.strip()
    if ev == "error":
        return f"[error] {str(event.get('error') or event.get('message') or event)}"
    # Readable fallback for any unmapped non-empty event so progress is never silently dropped
    for key in ("text", "message", "delta", "summary", "status", "step", "title", "error"):
        val = event.get(key)
        if isinstance(val, str) and val.strip():
            return f"[{ev or 'event'}] {val.strip()}"
        if isinstance(val, dict):
            nested = _extract_content_text(val.get("content")) or val.get("text") or val.get("message")
            if isinstance(nested, str) and nested.strip():
                return f"[{ev or 'event'}] {nested.strip()}"
    return None


def canonical(path):
    return os.path.normcase(str(Path(path).resolve()))


def choose_session(adapter, cwd, tasks, stage, full, update):
    workspace = adapter.workspace(cwd)
    state = workspace["state"]
    decision = {"mode": "new", "workspace": workspace.get("id"), "session": None}
    if state in {"unknown", "denied"}:
        return {**decision, "mode": "unverified", "reason": "无法核实 Agent 工作区；需明确确认使用项目目录"}
    if state == "directory":
        return {**decision, "mode": "directory", "reason": "CLI 只提供项目目录启动；工作区注册及会话续用不可用"}
    if state == "missing":
        return {**decision, "mode": "register", "reason": "Agent 确认无关联；确认后先注册目录再创建会话"}
    matches = [
        item for item in adapter.sessions(workspace["id"])
        if item["cwd"] == cwd and item["stage"] == stage and set(item["tasks"]) == set(tasks)
        and item["account"] == workspace["account"] and item["trusted"]
    ]
    if any(item["state"] == "running" for item in matches):
        raise ValueError("这个任务集合的匹配会话仍在运行")
    # UTF-8 bytes are an estimate only. Compare both choices using the same unit.
    new_bytes = len(full.encode("utf-8"))
    update_bytes = len(update.encode("utf-8"))
    eligible = [item for item in matches if item["state"] == "idle" and item["history_bytes"] is not None]
    if eligible:
        best = min(eligible, key=lambda item: item["history_bytes"])
        resume_bytes = best["history_bytes"] + update_bytes
        if resume_bytes < new_bytes:
            return {**decision, "mode": "resume", "session": best["id"],
                    "reason": f"可信空闲会话。预计续用 {resume_bytes} 字节，新建 {new_bytes} 字节"}
        return {**decision, "reason": f"预计新建 {new_bytes} 字节，续用 {resume_bytes} 字节"}
    return {**decision, "reason": "没有可验证且空闲的同任务会话，将在现有工作区新建"}


class CLIAdapter:
    def __init__(self, agent, settings, stage):
        self.agent = agent
        self.settings = settings
        self.stage = stage
        self.permission = getattr(settings, "permission", "") or "turbo"

    def workspace(self, cwd):
        # All three documented headless entry points accept a working directory.
        # They do not expose a common local project registry or verified account identity.
        return {"state": "directory"}

    def check(self, capabilities):
        if capabilities.get("state") != "available":
            raise ValueError((capabilities.get("reason") or "尚未检测") + "。可以复制提示词")
        if not capabilities.get("noninteractive"):
            raise ValueError("当前 CLI 未确认支持非交互派发。可以复制提示词")
        if self.settings.model and not capabilities.get("model"):
            raise ValueError("当前 CLI 未确认支持指定模型")
        if self.settings.effort and self.settings.effort not in capabilities.get("efforts", ()):
            raise ValueError("当前 CLI 未确认支持指定思考深度")
        supported = capabilities.get("permissions", ())
        if self.permission not in supported:
            order = ("turbo", "auto", "request")
            candidates = order[order.index(self.permission):] if self.permission in order else order
            self.permission = next((mode for mode in candidates if mode in supported), "")

    def effective_model_effort(self):
        model = getattr(self.settings, "model", "") or ""
        effort = getattr(self.settings, "effort", "") or ""
        if model and self.agent.id == "antigravity":
            model, effort = normalize_antigravity_model(model, effort)
        return model, effort

    def command(self, prompt):
        executable = resolve(self.agent)
        if not command_prefix(executable):
            raise ValueError("找不到可安全启动的 CLI")
        model, effort = self.effective_model_effort()
        permission = self.permission
        if self.agent.id == "codex":
            options = ["exec", "--json", "--skip-git-repo-check"]
            if permission == "request":
                options += ["-s", "read-only"]
            elif permission == "auto":
                options += ["--full-auto"]
            elif permission == "turbo":
                options += ["--dangerously-bypass-approvals-and-sandbox"]
            if effort:
                options += ["-c", "model_reasoning_effort=" + json.dumps(effort)]
        elif self.agent.id == "claude":
            mode = {"request": "default", "auto": "acceptEdits", "turbo": "bypassPermissions"}.get(permission, "default")
            options = ["--print", "--output-format", "stream-json", "--verbose"]
            if permission:
                options += ["--permission-mode", mode]
        elif self.agent.id == "antigravity":
            options = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"]
            if permission == "request":
                options += ["--mode", "plan"]
            elif permission == "auto":
                options += ["--mode", "auto"]
            elif permission == "turbo":
                options += ["--dangerously-skip-permissions"]
            prompt = json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n"
        else:
            raise ValueError("自定义 CLI 暂无非交互适配器，可以复制提示词")
        if model:
            options += ["--model", model]
        if effort and self.agent.id != "codex":
            options += ["--effort", effort]
        if self.agent.id == "codex":
            options += ["-"]
        return [*command_prefix(executable), *options], prompt.encode("utf-8")

    def launch(self, cwd, decision, full, update, output_base=None):
        if decision["mode"] == "register":
            decision["workspace"] = self.register(cwd)
            if not decision["workspace"]:
                raise ValueError("未能确认工作区注册成功")
            return self.open_session(cwd, decision["workspace"], None, full)
        if decision["workspace"] is not None:
            resumed = decision["mode"] == "resume"
            return self.open_session(cwd, decision["workspace"], decision["session"], update if resumed else full)
        argv, payload = self.command(full)
        options = {"creationflags": subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
        input_path = output_base.with_suffix(".in")
        input_path.write_bytes(payload)
        with input_path.open("rb") as source, output_base.with_suffix(".raw").open("wb") as output:
            process = subprocess.Popen(argv, cwd=cwd, stdin=source, stdout=output,
                                       stderr=subprocess.STDOUT, close_fds=True, **options)
        return process, None

    def event(self, value):
        if self.agent.id == "codex":
            kind = value.get("type")
            return value.get("thread_id"), True if kind == "turn.completed" else False if kind == "turn.failed" else None
        if self.agent.id == "claude":
            result = value.get("type") == "result"
            return value.get("session_id"), not value.get("is_error") if result else None
        result = value.get("result")
        if value.get("event") == "result" and isinstance(result, dict):
            return result.get("conversation_id"), result.get("status") == "SUCCESS"
        return value.get("conversation_id"), None

    def transient_launch_failure(self, value):
        if self.agent.id != "antigravity" or value.get("event") != "result":
            return False
        result = value.get("result")
        if not isinstance(result, dict) or result.get("status") != "ERROR":
            return False
        error = result.get("error")
        return (not result.get("conversation_id") and result.get("num_turns") == 0
                and isinstance(error, str) and "eligibility check failed" in error.casefold()
                and antigravity_connection_error(error))


def run_task_items(cwd, tasks):
    """Read live id, title and board status for the task cards linked to a CLI run."""
    entries = []
    base = task_dir(cwd) if cwd else None
    for raw_id in tasks or []:
        task_id = str(raw_id)
        card = None
        if base is not None and task_id:
            try:
                card = read_task(base / f"{task_id}.md")
            except (OSError, ValueError):
                card = None
        if card is None:
            entries.append({"id": task_id, "title": "", "status": "missing", "label": "任务卡缺失"})
        else:
            status = card.get("status") or "draft"
            entries.append({"id": task_id, "title": card.get("title") or "", "status": status,
                            "label": STATUSES.get(status, status)})
    return entries


def run_task_statuses(cwd, tasks):
    """Read current board statuses for the task cards linked to a CLI run."""
    return [{"id": item["id"], "status": item["status"], "label": item["label"]}
            for item in run_task_items(cwd, tasks)]


class RunStore:
    MAX_OUTPUT_LINES = 5000
    MAX_OUTPUT_BYTES = 2_000_000

    def __init__(self, file, *, on_finish=None, on_quota=None, task_lock=None, transcript_roots=None, transcript_poll_interval=0.5, reattach=True):
        self.file = file
        self.on_finish = on_finish
        self.on_quota = on_quota
        self.quota_runs = set()
        self.transcript_roots = transcript_roots
        self.transcript_poll_interval = transcript_poll_interval
        self.lock = RLock()
        self.task_lock = task_lock or RLock()
        self.processes = {}
        self.task_checks = {}
        self.task_stops = set()
        self.shutdown = Event()
        self.watchers = {}
        self.outputs = {}
        self.last_output_at = {}
        self._repeat_state = {}
        self._truncated = {}
        self._denied_runs = set()
        self._last_errors = {}
        self.log_dir = file.parent / "cli-runs"
        file.parent.mkdir(parents=True, exist_ok=True)
        self.log_dir.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db, db:
            # Polling readers must not prevent watcher commits during CLI retries.
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""CREATE TABLE IF NOT EXISTS cli_runs (
                id TEXT PRIMARY KEY, agent TEXT NOT NULL, stage TEXT NOT NULL,
                project TEXT NOT NULL, cwd TEXT NOT NULL, tasks TEXT NOT NULL,
                started TEXT NOT NULL, ended TEXT, result TEXT NOT NULL,
                exit_code INTEGER, workspace TEXT, session TEXT, mode TEXT NOT NULL, reason TEXT NOT NULL,
                model TEXT, effort TEXT
            )""")
            columns = {row["name"] for row in db.execute("PRAGMA table_info(cli_runs)")}
            for name, kind in (("pid", "INTEGER"), ("identity", "TEXT"), ("dispatches", "TEXT"),
                               ("raw_offset", "INTEGER DEFAULT 0"), ("transcript_offset", "INTEGER DEFAULT 0"),
                               ("model", "TEXT"), ("effort", "TEXT"), ("usage_generation", "INTEGER DEFAULT 0")):
                if name not in columns:
                    db.execute(f"ALTER TABLE cli_runs ADD COLUMN {name} {kind}")
            token_usage.ensure_schema(db)
        if reattach:
            self.resume()

    def _run_record(self, row):
        record = {**dict(row), "tasks": json.loads(row["tasks"])}
        items = run_task_items(record.get("cwd"), record["tasks"])
        record["task_statuses"] = [
            {"id": item["id"], "status": item["status"], "label": item["label"]} for item in items]
        record["task_items"] = [
            {"id": item["id"], "title": item["title"], "status": item["status"]} for item in items]
        record["last_output_at"] = self.last_output_timestamp(record["id"], record.get("started"))
        return record

    def last_output_timestamp(self, run_id, started=None):
        """Last stream output time: in-memory write time first, then .raw/.log mtime, then started."""
        with self.lock:
            memory = self.last_output_at.get(run_id)
        if memory:
            return memory
        latest = None
        for suffix in (".raw", ".log"):
            try:
                mtime = (self.log_dir / f"{run_id}{suffix}").stat().st_mtime
            except OSError:
                continue
            latest = mtime if latest is None else max(latest, mtime)
        if latest is not None:
            return datetime.fromtimestamp(latest, timezone.utc).isoformat(timespec="seconds")
        return started or None

    def converge_stale_running(self):
        """Mark unmanaged running rows as unknown once their CLI process is gone."""
        with closing(self.connect()) as db:
            rows = db.execute("SELECT id, pid, identity FROM cli_runs WHERE result = 'running'").fetchall()
        for row in rows:
            run_id = row["id"]
            if run_id in self.processes or run_id in self.watchers:
                continue
            pid = row["pid"]
            if pid is None:
                continue
            current = process_identity(pid)
            identity = row["identity"] or ""
            if current is not None and (not identity or current == identity):
                continue
            self.finish(run_id, "unknown", reason="CLI 进程已退出或不在运行，结果未确认（已自动收敛）")

    def has_running(self):
        self.converge_stale_running()
        with closing(self.connect()) as db:
            return db.execute("SELECT 1 FROM cli_runs WHERE result = 'running' LIMIT 1").fetchone() is not None

    def close(self):
        self.shutdown.set()
        for thread in list(self.watchers.values()):
            thread.join(timeout=2)

    def resume(self):
        with closing(self.connect()) as db:
            rows = db.execute("SELECT * FROM cli_runs WHERE result = 'running'").fetchall()
        for row in rows:
            run_id = row["id"]
            if run_id in self.processes:
                continue
            if row["pid"] is None or not (self.log_dir / f"{run_id}.raw").is_file():
                self.finish(run_id, "unknown", reason="旧版运行缺少可续接的进程和日志记录")
                continue
            log = self.log_dir / f"{run_id}.log"
            if log.is_file():
                try:
                    lines = log.read_text(encoding="utf8", errors="replace").splitlines()
                except OSError:
                    lines = []
                if len(lines) > self.MAX_OUTPUT_LINES:
                    lines = lines[-self.MAX_OUTPUT_LINES:]
                    self._truncated[run_id] = self._truncation_notice(lines=True)
                self.outputs[run_id] = lines
                state = self._restore_repeat_state(log)
                if state:
                    self._repeat_state[run_id] = state
            adapter = CLIAdapter(Agent(id=row["agent"], name=row["agent"]), Stage(), row["stage"])
            process = AttachedProcess(row["pid"], row["identity"])
            project = {"path": row["cwd"]}
            dispatches = {task_dir(row["cwd"]) / f"{task}.md": stamp
                          for task, stamp in json.loads(row["dispatches"] or "{}").items()}

            def verify(*, exclude=None, project=project, stage=row["stage"], dispatches=dispatches):
                return reconcile_cli_cards(project, stage, {p: t for p, t in dispatches.items() if p.stem != exclude},
                                           stopped_task=exclude)

            stopping = Event()
            self.processes[run_id] = (process, stopping)
            self.task_checks[run_id] = verify
            self.start_watcher(run_id, adapter, process, None, lambda: None, stopping, None, verify)

    def start_watcher(self, run_id, *args):
        thread = Thread(target=self.watch, args=(run_id, *args), daemon=True)
        self.watchers[run_id] = thread
        thread.start()

    def persist_process(self, run_id, process):
        with closing(self.connect()) as db, db:
            db.execute("UPDATE cli_runs SET pid = ?, identity = ?, raw_offset = 0, transcript_offset = 0, usage_generation = usage_generation + 1 WHERE id = ?",
                       (process.pid, process_identity(process.pid), run_id))

    def _truncation_notice(self, *, lines=False):
        if lines:
            return f"[truncated] 早期日志已超出保留上限，仅保留最近 {self.MAX_OUTPUT_LINES} 行"
        return (f"[truncated] 早期日志已超出保留上限，仅保留最近内容"
                f"（上限 {self.MAX_OUTPUT_LINES} 行 / {self.MAX_OUTPUT_BYTES} 字节）")

    @staticmethod
    def _split_collapsed_line(line):
        match = re.match(r"^(.*) ×(\d+)$", line)
        if match and match.group(1) and int(match.group(2)) >= 2:
            return match.group(1), int(match.group(2))
        return line, 1

    def _restore_repeat_state(self, log_file):
        try:
            data = log_file.read_bytes()
        except OSError:
            return None
        if not data:
            return None
        if data.endswith(b"\n"):
            data = data[:-1]
        offset = data.rfind(b"\n") + 1
        last = data[offset:].decode("utf-8", "replace")
        raw, count = self._split_collapsed_line(last)
        if not raw:
            return None
        return {"last": raw, "count": count, "offset": offset}

    @staticmethod
    def _rewrite_log_last_line(log_file, state, rendered):
        payload = (rendered + "\n").encode("utf-8", "replace")
        try:
            with log_file.open("r+b") as fh:
                fh.seek(state["offset"])
                fh.write(payload)
                fh.truncate(state["offset"] + len(payload))
        except OSError:
            pass

    def _trim_output_log(self, run_id, log_file, buf):
        try:
            size = log_file.stat().st_size
        except OSError:
            return
        if size <= self.MAX_OUTPUT_BYTES:
            return
        try:
            with log_file.open("rb") as fh:
                fh.seek(-self.MAX_OUTPUT_BYTES - 1, os.SEEK_END)
                if fh.read(1) != b"\n":
                    fh.readline()
                    if fh.tell() == size:
                        fh.seek(-self.MAX_OUTPUT_BYTES, os.SEEK_END)
                        recent = fh.read().decode("utf-8", "ignore").encode("utf-8")
                    else:
                        recent = fh.read()
                else:
                    recent = fh.read()
        except OSError:
            return
        notice = self._truncation_notice()
        payload = (notice + "\n").encode("utf-8") + recent
        try:
            log_file.write_bytes(payload)
        except OSError:
            return
        self._truncated[run_id] = notice
        state = self._repeat_state.get(run_id)
        if state:
            trimmed = payload[:-1] if payload.endswith(b"\n") else payload
            state["offset"] = trimmed.rfind(b"\n") + 1
        total = sum(len(item.encode("utf-8", "replace")) + 1 for item in buf)
        while len(buf) > 1 and total > self.MAX_OUTPUT_BYTES:
            total -= len(buf[0].encode("utf-8", "replace")) + 1
            del buf[0]

    def append_output(self, run_id, line):
        if not run_id or not line:
            return
        text = str(line).rstrip("\r\n")
        if not text:
            return
        with self.lock:
            if run_id in self.task_stops:
                return
            for output_line in text.replace("\r\n", "\n").split("\n"):
                self._append_output_line(run_id, output_line)

    def _append_output_line(self, run_id, text):
        with self.lock:
            encoded = text.encode("utf-8", "replace")
            if len(encoded) + 1 > self.MAX_OUTPUT_BYTES:
                notice = self._truncation_notice()
                self._truncated[run_id] = notice
                if len(notice.encode("utf-8")) + 1 <= self.MAX_OUTPUT_BYTES:
                    self._append_output_line(run_id, notice)
                text = encoded[-max(1, self.MAX_OUTPUT_BYTES - 1):].decode("utf-8", "ignore")
            buf = self.outputs.setdefault(run_id, [])
            log_file = self.log_dir / f"{run_id}.log"
            state = self._repeat_state.get(run_id)
            if state is None and log_file.is_file():
                state = self._restore_repeat_state(log_file)
                if state:
                    self._repeat_state[run_id] = state
            if text and state and state["last"] == text:
                state["count"] += 1
                rendered = f"{text} ×{state['count']}"
                if buf:
                    buf[-1] = rendered
                self._rewrite_log_last_line(log_file, state, rendered)
            else:
                try:
                    offset = log_file.stat().st_size
                except OSError:
                    offset = 0
                self._repeat_state[run_id] = {"last": text, "count": 1, "offset": offset}
                buf.append(text)
                if len(buf) > self.MAX_OUTPUT_LINES:
                    del buf[:len(buf) - self.MAX_OUTPUT_LINES]
                    self._truncated[run_id] = self._truncation_notice(lines=True)
                try:
                    with log_file.open("a", encoding="utf-8", errors="replace") as fh:
                        fh.write(text + "\n")
                except OSError:
                    pass
            self.last_output_at[run_id] = timestamp()
            self._trim_output_log(run_id, log_file, buf)

    def get_output(self, run_id):
        self.converge_stale_running()
        with closing(self.connect()) as db:
            row = db.execute("SELECT * FROM cli_runs WHERE id = ?", (run_id,)).fetchone()
        if not row:
            return None
        info = self._run_record(row)
        with self.lock:
            buf = self.outputs.get(run_id)
            if buf:
                output = "\n".join(buf)
            else:
                log_file = self.log_dir / f"{run_id}.log"
                if log_file.is_file():
                    try:
                        output = log_file.read_text(encoding="utf-8", errors="replace")
                    except OSError:
                        output = ""
                else:
                    output = ""
            notice = self._truncated.get(run_id)
            if notice and output and not output.startswith("[truncated]"):
                output = notice + "\n" + output
        return {**info, "output": output}

    def connect(self):
        db = sqlite3.connect(self.file)
        db.row_factory = sqlite3.Row
        return db

    def check_busy(self, cwd, tasks, statuses=None):
        """Block only tasks a live run still owns according to their current disk status.

        An execution run locks its tasks while they are queued/in-progress; once a task has
        moved on (review/done, or returned to todo for replanning) it no longer blocks a new
        dispatch. A planning run only locks tasks still in planning. Unknown send results keep
        the strict lock until the user verifies and unlocks them.
        """
        if statuses is None:
            statuses = {}
            for task in tasks:
                card = read_task(task_dir(cwd) / f"{task}.md") or {}
                statuses[task] = card.get("status", "")
        stages = {"planning": {"planning"}, "execution": {"queued", "in-progress"}}
        with closing(self.connect()) as db:
            for run in db.execute("SELECT tasks, result, stage FROM cli_runs WHERE cwd = ? AND result IN ('running','unknown')",
                                  (cwd,)):
                run_tasks = set(json.loads(run["tasks"]))
                if not set(tasks).intersection(run_tasks):
                    continue
                if run["result"] == "unknown":
                    raise ValueError("上次发送结果未知，请先在 Agent 核实运行，再在工作台解除锁定")
                active = stages.get(run["stage"])
                if active is None or any(task in run_tasks and statuses.get(task) in active for task in tasks):
                    raise ValueError("任务仍在运行")

    def start(self, adapter, agent, stage, project, cwd, tasks, decision, full, update, prepare, rollback, verify=None, fallback=None, *, retry_launch=True):
        with self.lock:
            self.check_busy(cwd, tasks)
            run_id = uuid4().hex
            effective = getattr(adapter, "effective_model_effort", None)
            model, effort = effective() if callable(effective) else ("", "")
            model, effort = model or "", effort or ""
            with closing(self.connect()) as db, db:
                db.execute("""INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started,
                           result, workspace, session, mode, reason, model, effort)
                           VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?)""",
                           (run_id, agent, stage, project, cwd, json.dumps(tasks), timestamp(),
                            decision["workspace"], decision["session"], decision["mode"], decision["reason"],
                            model, effort))
            stage_label = "规划" if stage == "planning" else "执行"
            launch_parts = []
            if model:
                launch_parts.append(f"模型 {model}")
            if effort:
                launch_parts.append(f"强度 {effort}")
            launch_suffix = "".join(f" · {part}" for part in launch_parts)
            self.append_output(run_id, f"[start] {agent} · {stage_label} · {cwd} · 任务 {', '.join(tasks)}{launch_suffix}")
            def launch():
                process, payload = adapter.launch(cwd, decision, full, update, self.log_dir / run_id)
                self.persist_process(run_id, process)
                return process, payload

            try:
                prepare()
                dispatches = {task: (read_task(task_dir(cwd) / f"{task}.md") or {}).get("dispatched", "")
                              for task in tasks}
                with closing(self.connect()) as db, db:
                    db.execute("UPDATE cli_runs SET dispatches = ? WHERE id = ?", (json.dumps(dispatches), run_id))
                process, payload = launch()
            except (OSError, ValueError) as error:
                self.finish(run_id, "failed", reason="未能启动 CLI，请检查配置后重试")
                rollback()
                raise ValueError("未能启动 CLI。请检查配置后重试") from error
            except Exception:
                self.finish(run_id, "unknown")
                raise
            if decision["mode"] == "register":
                with closing(self.connect()) as db, db:
                    db.execute("UPDATE cli_runs SET workspace = ? WHERE id = ?", (decision["workspace"], run_id))
            stopping = Event()
            self.processes[run_id] = (process, stopping)
            self.task_checks[run_id] = verify
            self.start_watcher(run_id, adapter, process, payload, rollback, stopping, launch if retry_launch else None, verify, fallback)
            return run_id

    def stop_for_agent(self, agent_id, *, reason="用户在工作台关闭 Agent"):
        count = 0
        with self.task_lock:
            for row in self.active_runs():
                if row["agent"] != agent_id or row["result"] != "running":
                    continue
                run_id = row["id"]
                self.stop(run_id)
                check = self.task_checks.get(run_id)
                detail = check() if check else ""
                with self.lock:
                    if detail:
                        self.append_output(run_id, "[batch] " + detail)
                    self.append_output(run_id, "[stopped] " + reason)
                    self.task_stops.add(run_id)
                    self.finish(run_id, "stopped", self.processes[run_id][0].returncode, reason=reason)
                count += 1
        return count

    def stop_for_task(self, cwd, task_id, *, reason="用户在工作台中止任务"):
        # Serialize with watch and the caller's card transition. Never wait for
        # the watcher here: it needs the same task lock to finish.
        with self.task_lock:
            with closing(self.connect()) as db:
                rows = db.execute("SELECT id, tasks FROM cli_runs WHERE cwd = ? AND result = 'running'",
                                  (canonical(cwd),)).fetchall()
            for row in rows:
                if task_id not in json.loads(row["tasks"]):
                    continue
                run_id = row["id"]
                self.stop(run_id)
                check = self.task_checks.get(run_id)
                detail = check(exclude=task_id) if check else ""
                message = f"{reason}（{task_id}），已中止 CLI 进程"
                with self.lock:
                    if detail:
                        self.append_output(run_id, "[batch] " + detail)
                    self.append_output(run_id, "[stopped] " + message)
                    self.task_stops.add(run_id)
                    self.finish(run_id, "stopped", self.processes[run_id][0].returncode, reason=message)
                return True
            return False

    def stop(self, run_id):
        with self.task_lock, self.lock:
            entry = self.processes.get(run_id)
            if not entry:
                raise ValueError("该运行已结束或不受当前工作台进程管理")
            process, stopping = entry
            if stopping.is_set():
                raise ValueError("该运行正在中止")
            if process.poll() is not None:
                raise ValueError("该进程已退出，正在核对实际运行结果")
            if isinstance(process, AttachedProcess):
                process.kill()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired as exc:
                    raise ValueError("无法停止 CLI 进程，请检查系统权限") from exc
            else:
                stop_process(process)
            stopping.set()
            stop_process(process)

    def raw_lines(self, run_id, process):
        with (self.log_dir / f"{run_id}.raw").open("rb") as source:
            while not self.shutdown.is_set():
                offset = source.tell()
                line = source.readline()
                running = process.poll() is None
                if not running and (not line or not line.endswith(b"\n")):
                    # A final write can race our EOF read.
                    source.seek(offset)
                    line = source.readline()
                if line and (line.endswith(b"\n") or not running):
                    position = source.tell()
                    yield line, position
                    with closing(self.connect()) as db, db:
                        db.execute("UPDATE cli_runs SET raw_offset = MAX(raw_offset, ?) WHERE id = ?", (position, run_id))
                    continue
                if not running:
                    break
                source.seek(offset)
                self.shutdown.wait(0.05)

    def observe(self, adapter, process, payload, run_id=None):
        session = None
        turn = None
        tool_used = False
        logged_sessions = set()
        tail_stop = Event()
        tail_thread = None
        with closing(self.connect()) as db:
            checkpoint = db.execute("SELECT raw_offset, transcript_offset, usage_generation FROM cli_runs WHERE id = ?", (run_id,)).fetchone()
        raw_offset = checkpoint["raw_offset"] if checkpoint else 0
        tail_offset = [checkpoint["transcript_offset"] if checkpoint else 0]
        replaying = False

        def emit(line):
            if not replaying:
                self.append_output(run_id, line)
        seen_steps = set()
        restored_steps = False

        def drain_transcript(final=False):
            nonlocal restored_steps, tool_used
            if not run_id or not session or adapter.agent.id != "antigravity":
                return
            path = find_antigravity_transcript(session, self.transcript_roots)
            if not path:
                return
            try:
                with path.open("rb") as fh:
                    if not restored_steps:
                        # Rebuild the deduplication set from the previously consumed transcript.
                        for line in fh.read(tail_offset[0]).splitlines():
                            try:
                                prior = json.loads(line)
                            except ValueError:
                                continue
                            if isinstance(prior, dict) and prior.get("step_index") is not None:
                                seen_steps.add(prior["step_index"])
                            if isinstance(prior, dict) and prior.get("tool_calls"):
                                tool_used = True
                        restored_steps = True
                    fh.seek(tail_offset[0])
                    chunk = fh.read()
            except OSError:
                return
            if not chunk:
                return
            lines = chunk.splitlines(keepends=True)
            consumed = 0
            for raw_line in lines:
                if not raw_line.endswith(b"\n") and not final:
                    break
                try:
                    step = json.loads(raw_line.decode("utf-8", "replace"))
                except ValueError:
                    if not raw_line.endswith(b"\n"):
                        break
                    consumed += len(raw_line)
                    continue
                consumed += len(raw_line)
                if not isinstance(step, dict):
                    continue
                idx = step.get("step_index")
                if idx is not None:
                    if idx in seen_steps:
                        continue
                    seen_steps.add(idx)
                if step.get("tool_calls"):
                    tool_used = True
                for formatted_line in format_transcript_step(step):
                    self.append_output(run_id, formatted_line)
            tail_offset[0] += consumed
            with closing(self.connect()) as db, db:
                db.execute("UPDATE cli_runs SET transcript_offset = ? WHERE id = ?", (tail_offset[0], run_id))

        def ensure_tailer():
            nonlocal tail_thread
            if tail_thread is not None or not run_id or adapter.agent.id != "antigravity":
                return

            def loop():
                drain_transcript(final=False)
                while not tail_stop.wait(self.transcript_poll_interval):
                    drain_transcript(final=False)

            tail_thread = Thread(target=loop, name=f"agy-transcript-{run_id[:8]}", daemon=True)
            tail_thread.start()

        def log_session_once(sid):
            if run_id and sid and sid not in logged_sessions:
                logged_sessions.add(sid)
                emit(f"[session] {sid}")

        def quota_error(message):
            if run_id and is_exhausted_quota_error(message):
                emit("[quota-exhausted] " + message[:240])
            if run_id and is_quota_or_rate_limit_error(message) and run_id not in self.quota_runs:
                self.quota_runs.add(run_id)
                emit(f"[quota] {adapter.agent.name} 额度不足或已限流")
                if self.on_quota:
                    Thread(target=self.on_quota, args=(adapter.agent.id,), daemon=True).start()

        retryable = False
        permission_denied = False
        last_error = ""
        try:
            for line, position in self.raw_lines(run_id, process):
                replaying = position <= raw_offset
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeError):
                    raw = line.decode("utf-8", "replace").strip() if isinstance(line, (bytes, bytearray)) else str(line).strip()
                    if raw:
                        soft_line = downgrade_codex_stderr_noise(adapter.agent.id, raw)
                        if soft_line:
                            if run_id:
                                emit(soft_line)
                            continue
                        low = raw.casefold()
                        if "auto-denied" in low and ("permission" in low or "no output produced" in low):
                            permission_denied = True
                        if low.startswith(("error:", "[error]", "fatal:")):
                            last_error = raw[:240]
                            quota_error(raw)
                        elif re.match(r"^(?:429\b|HTTP\s+429\b|you.ve hit your usage limit)", raw, re.I):
                            quota_error(raw)
                        if run_id:
                            emit(raw)
                    continue
                if not isinstance(event, dict):
                    continue
                if run_id and checkpoint and adapter.agent.id == "codex" and event.get("type") == "turn.completed":
                    try:
                        with closing(self.connect()) as db, db:
                            token_usage.record(db, run_id, checkpoint["usage_generation"],
                                               position, adapter.agent.id, event)
                    except Exception:
                        import logging
                        logging.getLogger("agent_workbench").exception("Token usage write failed")
                kind = event.get("event") or event.get("type")
                item = event.get("item") or {}
                message = event.get("message") or {}
                if isinstance(message, dict):
                    blocks = message.get("content") or []
                else:
                    blocks = []
                if (kind in {"tool_use", "tool_call", "tool", "action", "tool_result"}
                        or (isinstance(item, dict) and item.get("type") in {
                            "command_execution", "file_change", "mcp_tool_call", "web_search", "collab_tool_call"})
                        or any(isinstance(block, dict) and block.get("type") in {"tool_use", "tool_result"}
                               for block in blocks)):
                    tool_used = True
                candidate, outcome = adapter.event(event)
                if event.get("type") in {"error", "turn.failed"} or outcome is False:
                    quota_error(json.dumps(event.get("error") or event.get("result") or event.get("message") or event.get("errors") or event, ensure_ascii=False))
                formatted = format_stream_event(adapter.agent.id, event)
                if formatted:
                    if formatted.startswith("[session] "):
                        sid_part = formatted[len("[session] "):].strip()
                        if sid_part and SESSION_ID.fullmatch(sid_part):
                            log_session_once(sid_part)
                        elif run_id:
                            emit(formatted)
                    else:
                        if run_id:
                            emit(formatted)
                        low_fmt = formatted.casefold()
                        if low_fmt.startswith(("[error]", "[failed]")):
                            last_error = formatted[:240]
                if isinstance(candidate, str) and SESSION_ID.fullmatch(candidate) and candidate != session:
                    session = candidate
                    if run_id:
                        try:
                            with closing(self.connect()) as db, db:
                                db.execute("UPDATE cli_runs SET session = ? WHERE id = ?", (session, run_id))
                        except sqlite3.Error:
                            pass
                        log_session_once(session)
                        ensure_tailer()
                if outcome is not None:
                    turn = outcome
                    retryable = adapter.transient_launch_failure(event)
        finally:
            tail_stop.set()
            if tail_thread is not None:
                tail_thread.join(timeout=1.5)
            if not self.shutdown.is_set():
                drain_transcript(final=True)
        if self.shutdown.is_set():
            return session, turn, None, False, False, tool_used
        code = process.wait()
        if permission_denied:
            turn = False
            if run_id:
                with self.lock:
                    self._denied_runs.add(run_id)
        if last_error and run_id:
            with self.lock:
                self._last_errors[run_id] = last_error
        return session, turn, code, False, retryable and session is None, tool_used

    def watch(self, run_id, adapter, process, payload, rollback, stopping, launch, verify=None, fallback=None):
        session = None
        final_result = "unknown"
        try:
            session, turn, code, write_error, retryable, tool_used = self.observe(adapter, process, payload, run_id=run_id)
            if self.shutdown.is_set():
                return
            def idle_exit():
                if code != 0 or turn is not True or tool_used or run_id in self.quota_runs:
                    return False
                row = self.get_output(run_id)
                dispatches = json.loads(row.get("dispatches") or "{}")
                cards = [read_task(task_dir(row["cwd"]) / f"{task}.md") or {} for task in row["tasks"]]
                return bool(cards) and all(
                    card.get("status") in {"queued", "planning"}
                    and card.get("dispatched", "") == dispatches.get(task)
                    for task, card in zip(row["tasks"], cards))

            restarted = False
            with self.task_lock:
                idle = idle_exit()
            if launch is not None and (retryable or idle) and not stopping.wait(0.5) and not self.shutdown.is_set():
                with self.task_lock, self.lock:
                    if not stopping.is_set() and (retryable or idle_exit()):
                        if idle:
                            self.append_output(run_id, "[retry] 检测到 CLI 未调用任何工具即退出，自动重试（1/1）")
                        try:
                            process, payload = launch()
                        except (OSError, ValueError):
                            pass
                        else:
                            self.processes[run_id] = (process, stopping)
                            restarted = True
                if restarted:
                    session, turn, code, write_error, retryable, tool_used = self.observe(adapter, process, payload, run_id=run_id)
                    if self.shutdown.is_set():
                        return

            with self.task_lock:
                if run_id in self.task_stops:
                    final_result = "stopped"
                    return

                def check_delivery():
                    issue = verify() if verify else ""
                    if issue:
                        self.append_output(run_id, f"[error] CLI 已退出：{issue}")
                    return issue

                if stopping.is_set():
                    rollback()
                    issue = verify() if verify else ""
                    if issue:
                        self.append_output(run_id, "[batch] " + issue)
                    final_result = "stopped"
                    reason = "用户在工作台中止 CLI 进程"
                    if issue:
                        reason += "；" + issue
                    self.append_output(run_id, "[stopped] " + reason)
                    self.finish(run_id, final_result, code, session, reason=reason)
                elif run_id in self.quota_runs and (code or turn is not True):
                    reason = f"{adapter.agent.name} 额度不足或已限流"
                    row = self.get_output(run_id)
                    safe = []
                    dispatches = json.loads(row.get("dispatches") or "{}")
                    for task in row["tasks"]:
                        card = read_task(task_dir(row["cwd"]) / f"{task}.md") or {}
                        if card.get("status") == "in-progress" and card.get("dispatched") == dispatches.get(task) and card.get("executor", "").casefold() == adapter.agent.name.casefold():
                            self.append_output(run_id, "[quota-owned] " + task)
                        if card.get("status") in {"planning", "queued"} and card.get("dispatched") == dispatches.get(task) and not _needs_cli_review(Path(row["cwd"]), task):
                            safe.append(task)
                    issue = reconcile_cli_cards({"path": row["cwd"]}, adapter.stage,
                        {task_dir(row["cwd"]) / f"{task}.md": stamp for task, stamp in dispatches.items()},
                        quota_reason=reason)
                    final_result = "failed"
                    self.finish(run_id, final_result, code, session, reason="；".join(filter(None, (reason, issue))))
                    if fallback:
                        Thread(target=fallback, args=(run_id, safe), daemon=True).start()
                elif retryable:
                    rollback()
                    final_result = "failed"
                    self.finish(run_id, final_result, code, session, reason="Antigravity 无法连接 Google 服务，会话未开始")
                elif code or turn is False:
                    rollback()
                    final_result = "failed"
                    with self.lock:
                        denied = run_id in self._denied_runs
                        self._denied_runs.discard(run_id)
                        last_err = self._last_errors.pop(run_id, "")
                    if denied:
                        reason = "CLI 无头模式权限不足（操作被自动拒绝），任务状态已恢复。请检查 CLI 支持的非交互权限或配置 permissions.allow"
                    elif last_err:
                        reason = f"CLI 运行失败（任务状态已恢复）：{last_err}"
                    else:
                        reason = "CLI 运行失败，任务状态已恢复"
                    reason = "；".join(filter(None, (reason, check_delivery())))
                    self.finish(run_id, final_result, code, session, reason=reason)
                elif code is None and verify is not None:
                    row = self.get_output(run_id)
                    completed_states = {"draft", "blocked"} if adapter.stage == "planning" else {"review", "done", "blocked"}
                    has_delivery = any((read_task(task_dir(row["cwd"]) / f"{task}.md") or {}).get("status") in completed_states
                                       for task in row["tasks"])
                    reason = check_delivery()
                    final_result = "failed" if reason and (turn is not None or has_delivery) else "unknown" if reason else "completed"
                    self.finish(run_id, final_result, code, session, reason=reason or None)
                elif write_error or turn is None:
                    with self.lock:
                        self._last_errors.pop(run_id, None)
                    final_result = "unknown"
                    self.finish(run_id, final_result, code, session, reason=check_delivery() or None)
                else:
                    with self.lock:
                        self._last_errors.pop(run_id, None)
                    idle = idle_exit()
                    reason = check_delivery()
                    if idle and not reason:
                        rollback()
                        reason = "CLI 未调用任何工具且任务未推进"
                    final_result = "failed" if reason else "completed"
                    self.finish(run_id, final_result, code, session, reason=reason or None)
        except Exception:
            import logging
            logging.getLogger(__name__).exception("Dispatch watcher failed for %s", run_id)
            with self.task_lock:
                if run_id in self.task_stops:
                    final_result = "stopped"
                else:
                    final_result = "unknown"
                    self.finish(run_id, final_result, session=session)
        finally:
            with self.lock:
                self.processes.pop(run_id, None)
                self.task_checks.pop(run_id, None)
                self.task_stops.discard(run_id)
                self._denied_runs.discard(run_id)
                self._last_errors.pop(run_id, None)
                self.watchers.pop(run_id, None)
                self.quota_runs.discard(run_id)
            if self.on_finish is not None and not self.shutdown.is_set():
                callback = self.on_finish
                agent_id = adapter.agent.id
                stage = adapter.stage
                def notify():
                    try:
                        callback(agent_id, stage, final_result)
                    except Exception:
                        pass
                Thread(target=notify, name=f"cli-run-finish-{agent_id}", daemon=True).start()

    def finish(self, run_id, result, code=None, session=None, *, reason=None):
        with closing(self.connect()) as db, db:
            db.execute("UPDATE cli_runs SET ended = ?, result = ?, exit_code = ?, session = COALESCE(?, session), reason = COALESCE(?, reason) WHERE id = ?",
                       (timestamp(), result, code, session, reason, run_id))

    def counts(self):
        unique = {}
        with closing(self.connect()) as db:
            for row in db.execute("SELECT agent, stage, cwd, tasks, result FROM cli_runs WHERE result IN ('running','unknown')"):
                stage = row["stage"] if row["result"] == "running" else "unknown"
                keys = unique.setdefault(row["agent"], {}).setdefault(stage, set())
                keys.update((row["cwd"], task) for task in json.loads(row["tasks"]))
        return {agent: {stage: len(keys) for stage, keys in stages.items()} for agent, stages in unique.items()}

    def active_runs(self):
        self.converge_stale_running()
        with closing(self.connect()) as db:
            return [self._run_record(row) for row in db.execute(
                "SELECT id, agent, stage, project, cwd, tasks, started, result, session, reason, model, effort, dispatches "
                "FROM cli_runs WHERE result IN ('running','unknown') ORDER BY started DESC, rowid DESC"
            )]

    def recent(self):
        self.converge_stale_running()
        with closing(self.connect()) as db:
            return [self._run_record(row)
                    for row in db.execute("SELECT * FROM cli_runs WHERE result IN ('running','unknown') OR id IN (SELECT id FROM cli_runs ORDER BY started DESC, rowid DESC LIMIT 100) ORDER BY started DESC, rowid DESC")]

    def delete_runs(self, run_ids, *, logs_only=False):
        ids = [str(rid).strip() for rid in run_ids if str(rid).strip()]
        if not ids:
            return {"deleted": [], "skipped_running": [], "logs_only": logs_only}
        deleted = []
        skipped_running = []
        with self.lock, closing(self.connect()) as db, db:
            placeholders = ",".join("?" for _ in ids)
            rows = db.execute(f"SELECT id, result FROM cli_runs WHERE id IN ({placeholders})", ids).fetchall()
            for row in rows:
                rid = row["id"]
                if row["result"] == "running":
                    skipped_running.append(rid)
                    continue
                self.outputs.pop(rid, None)
                self.last_output_at.pop(rid, None)
                self._repeat_state.pop(rid, None)
                self._truncated.pop(rid, None)
                for suffix in (".log", ".in", ".raw"):
                    try:
                        (self.log_dir / f"{rid}{suffix}").unlink(missing_ok=True)
                    except OSError:
                        pass
                if not logs_only:
                    db.execute("DELETE FROM cli_runs WHERE id = ?", (rid,))
                deleted.append(rid)
        return {"deleted": deleted, "skipped_running": skipped_running, "logs_only": logs_only}

    def acknowledge(self, run_id):
        with closing(self.connect()) as db, db:
            if not db.execute("UPDATE cli_runs SET result = 'acknowledged' WHERE id = ? AND result = 'unknown'",
                              (run_id,)).rowcount:
                raise ValueError("只有发送结果未知的运行可以解除锁定")
