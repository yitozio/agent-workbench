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


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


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

    def check(self, cwd):
        capabilities = probe(self.agent, cwd)
        if capabilities["state"] != "available" or not capabilities["noninteractive"]:
            raise ValueError(capabilities["reason"] + "。可以复制提示词")
        if self.settings.model and not capabilities["model"]:
            raise ValueError("当前 CLI 未确认支持指定模型")
        if self.settings.effort and self.settings.effort not in capabilities["efforts"]:
            raise ValueError("当前 CLI 未确认支持指定思考深度")

    def command(self, prompt):
        executable = resolve(self.agent)
        if not command_prefix(executable):
            raise ValueError("找不到可安全启动的 CLI")
        model, effort = self.settings.model, self.settings.effort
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

    def launch(self, cwd, decision, full, update):
        if decision["mode"] == "register":
            decision["workspace"] = self.register(cwd)
            if not decision["workspace"]:
                raise ValueError("未能确认工作区注册成功")
            return self.open_session(cwd, decision["workspace"], None, full)
        if decision["workspace"] is not None:
            resumed = decision["mode"] == "resume"
            return self.open_session(cwd, decision["workspace"], decision["session"], update if resumed else full)
        argv, payload = self.command(full)
        options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
        process = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.DEVNULL, **options)
        return process, payload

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


class RunStore:
    def __init__(self, file):
        self.file = file
        self.lock = RLock()
        self.processes = {}
        file.parent.mkdir(parents=True, exist_ok=True)
        self.log_dir.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS cli_runs (
                id TEXT PRIMARY KEY, agent TEXT NOT NULL, stage TEXT NOT NULL,
                project TEXT NOT NULL, cwd TEXT NOT NULL, tasks TEXT NOT NULL,
                started TEXT NOT NULL, ended TEXT, result TEXT NOT NULL,
                exit_code INTEGER, workspace TEXT, session TEXT, mode TEXT NOT NULL, reason TEXT NOT NULL
            )""")
            db.execute("UPDATE cli_runs SET result = 'unknown', ended = ? WHERE result = 'running'", (timestamp(),))

    def connect(self):
        db = sqlite3.connect(self.file)
        db.row_factory = sqlite3.Row
        return db

    def check_busy(self, cwd, tasks):
        with closing(self.connect()) as db:
            for run in db.execute("SELECT tasks, result FROM cli_runs WHERE cwd = ? AND result IN ('running','unknown')", (cwd,)):
                if set(tasks).intersection(json.loads(run["tasks"])):
                    raise ValueError("任务仍在运行" if run["result"] == "running"
                                     else "上次发送结果未知，请先在 Agent 核实运行，再在工作台解除锁定")

    def start(self, adapter, agent, stage, project, cwd, tasks, decision, full, update, prepare, rollback):
        with self.lock:
            self.check_busy(cwd, tasks)
            run_id = uuid4().hex
            with closing(self.connect()) as db, db:
                db.execute("""INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started,
                           result, workspace, session, mode, reason) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)""",
                           (run_id, agent, stage, project, cwd, json.dumps(tasks), timestamp(),
                            decision["workspace"], decision["session"], decision["mode"], decision["reason"]))
            try:
                prepare()
                process, payload = adapter.launch(cwd, decision, full, update)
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
            Thread(target=self.watch, args=(run_id, adapter, process, payload, rollback, stopping), daemon=True).start()
            return run_id

    def stop(self, run_id):
        with self.lock:
            entry = self.processes.get(run_id)
            if not entry:
                raise ValueError("该运行已结束或不受当前工作台进程管理")
            process, stopping = entry
            stopping.set()
            stop_process(process)

    def watch(self, run_id, adapter, process, payload, rollback, stopping):
        session = None
        turn = None
        write_error = []

        def send():
            try:
                with process.stdin:
                    process.stdin.write(payload)
            except OSError:
                write_error.append(True)

        sender = Thread(target=send, daemon=True)
        sender.start()
        try:
            with process.stdout:
                for line in process.stdout:
                    try:
                        event = json.loads(line)
                    except (ValueError, UnicodeError):
                        continue
                    if not isinstance(event, dict):
                        continue
                    candidate, outcome = adapter.event(event)
                    if isinstance(candidate, str) and SESSION_ID.fullmatch(candidate):
                        session = candidate
                    if outcome is not None:
                        turn = outcome
            code = process.wait()
            sender.join()
            if stopping.is_set():
                rollback()
                self.finish(run_id, "stopped", code, session)
            elif write_error or (code == 0 and turn is None):
                self.finish(run_id, "unknown", code, session)
            elif code or turn is False:
                rollback()
                self.finish(run_id, "failed", code, session)
            else:
                self.finish(run_id, "completed", code, session)
        except Exception:
            self.finish(run_id, "unknown", session=session)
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
        with closing(self.connect()) as db:
            return [{**dict(row), "tasks": json.loads(row["tasks"])}
                    for row in db.execute("SELECT * FROM cli_runs ORDER BY started DESC, rowid DESC LIMIT 100")]

    def acknowledge(self, run_id):
        with closing(self.connect()) as db, db:
            if not db.execute("UPDATE cli_runs SET result = 'acknowledged' WHERE id = ? AND result = 'unknown'",
                              (run_id,)).rowcount:
                raise ValueError("只有发送结果未知的运行可以解除锁定")
