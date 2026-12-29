"""Tests for CLI run output streaming and external terminal launching."""
import json
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from web.app import create_app
from workbench import agent_cli, agent_dispatch


def test_format_stream_event_and_run_store_output(tmp_path):
    assert agent_dispatch.format_stream_event("codex", {
        "type": "item.completed",
        "item": {"type": "agent_message", "text": "hello codex"},
    }) == "[agent_message] hello codex"
    assert agent_dispatch.format_stream_event("claude", {
        "type": "assistant",
        "message": {"content": [{"type": "text", "text": "hello claude"}, {"type": "tool_use", "name": "Read"}]},
    }) == "hello claude\n[tool] Read"
    assert agent_dispatch.format_stream_event("antigravity", {
        "event": "result",
        "result": {"status": "SUCCESS", "text": "done"},
    }) == "[SUCCESS] done"

    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("run123", "codex", "execution", "demo", str(tmp_path), json.dumps(["T01"]),
             agent_dispatch.timestamp(), "running", "directory", "test"),
        )
    store.append_output("run123", "line one")
    store.append_output("run123", "line two")
    data = store.get_output("run123")
    assert data["id"] == "run123"
    assert data["tasks"] == ["T01"]
    assert "line one" in data["output"] and "line two" in data["output"]
    assert store.get_output("missing") is None


def test_output_and_open_terminal_api(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    proj = tmp_path / "proj"
    proj.mkdir()
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("run-api", "codex", "execution", "proj", str(proj), json.dumps(["T99"]),
             agent_dispatch.timestamp(), "running", "directory", "ok"),
        )
    store.append_output("run-api", "[agent_message] working...")

    launched = []

    def fake_popen(argv, **kwargs):
        launched.append((argv, kwargs))
        return None

    from types import SimpleNamespace
    fake_subprocess = SimpleNamespace(Popen=fake_popen, CREATE_NEW_CONSOLE=0x10)
    monkeypatch.setattr(agent_cli, "subprocess", fake_subprocess)
    monkeypatch.setattr(agent_cli, "resolve", lambda agent: r"C:\bin\codex.exe" if agent.id == "codex" else None)
    monkeypatch.setattr(agent_cli.shutil, "which", lambda name: r"C:\Windows\System32\wt.exe" if name == "wt.exe" else None)
    with TestClient(create_app(home=home)) as client:
        # Output endpoint
        res = client.get("/api/agent-dispatch/runs/run-api/output")
        assert res.status_code == 200
        body = res.json()
        assert body["agent"] == "codex"
        assert "working..." in body["output"]

        assert client.get("/api/agent-dispatch/runs/nope/output").status_code == 404

        # Open terminal endpoint (uses recent run cwd when omitted)
        res = client.post("/api/settings/agent-cli/codex/open-terminal", json={})
        assert res.status_code == 200
        assert res.json()["cwd"] == str(proj)
        assert len(launched) == 1
        assert "codex.exe" in " ".join(launched[0][0])

        # Unknown agent -> 404
        assert client.post("/api/settings/agent-cli/unknown-agent/open-terminal", json={}).status_code == 404

        # Missing executable -> 400
        res_missing = client.post("/api/settings/agent-cli/claude/open-terminal", json={"cwd": str(proj)})
        assert res_missing.status_code == 400
        assert "找不到" in res_missing.json()["detail"]


def test_agy_headless_permission_denied_rolls_back(tmp_path):
    from io import BytesIO
    from types import SimpleNamespace

    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("run-denied", "antigravity", "planning", "proj", str(tmp_path), json.dumps(["T30"]),
             agent_dispatch.timestamp(), "running", "directory", "init"),
        )

    fake_stdout = BytesIO(
        b'agy: no output produced -- a tool required the "write_file" permission that headless mode cannot prompt for, so it was auto-denied.\n'
        b'{"event":"result","result":{"conversation_id":"abc-123","status":"SUCCESS"}}\n'
    )
    (store.log_dir / "run-denied.raw").write_bytes(fake_stdout.getvalue())
    fake_proc = SimpleNamespace(poll=lambda: 0, wait=lambda: 0)
    adapter = agent_dispatch.CLIAdapter(SimpleNamespace(id="antigravity"), SimpleNamespace(model="", effort="", permission="auto"), "planning")
    rolled_back = []
    store.watch("run-denied", adapter, fake_proc, b"{}", lambda: rolled_back.append(True), __import__("threading").Event(), None)

    assert rolled_back == [True]
    row = store.get_output("run-denied")
    assert row["result"] == "failed"
    assert "权限不足" in row["reason"]


def test_format_stream_events_intermediate_and_fallback():
    # Antigravity intermediate events & fallback
    assert agent_dispatch.format_stream_event("antigravity", {
        "event": "tool_call", "name": "read_file", "input": {"Path": "D:/repo/a.py"},
    }) == "[tool] read_file · D:/repo/a.py"
    assert agent_dispatch.format_stream_event("antigravity", {
        "event": "thinking", "text": "Checking task card...",
    }) == "[thinking] Checking task card..."
    assert agent_dispatch.format_stream_event("antigravity", {
        "event": "custom_step", "summary": "Scanning files",
    }) == "[custom_step] Scanning files"
    # Codex intermediate events
    assert agent_dispatch.format_stream_event("codex", {
        "type": "thread.started", "thread_id": "thr-1",
    }) == "[session] thr-1"
    assert agent_dispatch.format_stream_event("codex", {
        "type": "item.started", "item": {"type": "command_execution", "command": "pytest -q"},
    }) == "[start] pytest -q"
    # Claude init + tool_result
    assert agent_dispatch.format_stream_event("claude", {
        "type": "system", "subtype": "init", "session_id": "sess-9",
    }) == "[session] sess-9"


def test_delete_runs_skips_running_and_cleans_logs(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    now = agent_dispatch.timestamp()
    with store.connect() as db, db:
        for rid, res in [("r-run", "running"), ("r-done", "completed"), ("r-fail", "failed")]:
            db.execute(
                """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (rid, "antigravity", "planning", "proj", str(tmp_path), json.dumps(["T31"]), now, res, "directory", "test"),
            )
            store.append_output(rid, f"log for {rid}")

    assert (store.log_dir / "r-done.log").is_file()
    with TestClient(create_app(home=home)) as client:
        # create_app() marks prior 'running' rows as 'unknown' on startup; re-mark r-run active for this test.
        with store.connect() as db, db:
            db.execute("UPDATE cli_runs SET result = 'running' WHERE id = 'r-run'")
        res = client.post("/api/agent-dispatch/runs/delete", json={"run_ids": ["r-run", "r-done", "r-fail"]})
        assert res.status_code == 200
        body = res.json()
        assert set(body["deleted"]) == {"r-done", "r-fail"}
        assert body["skipped_running"] == ["r-run"]
        assert not (store.log_dir / "r-done.log").is_file()
        assert (store.log_dir / "r-run.log").is_file()
        remaining = [r["id"] for r in client.get("/api/agent-dispatch/runs").json()["runs"]]
        assert remaining == ["r-run"]
        assert client.post("/api/agent-dispatch/runs/delete", json={"run_ids": []}).status_code == 400


def test_observe_persists_session_immediately(tmp_path):
    from io import BytesIO
    from types import SimpleNamespace

    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("r-sess", "antigravity", "planning", "proj", str(tmp_path), json.dumps(["T31"]),
             agent_dispatch.timestamp(), "running", "directory", "init"),
        )
    seen_during = []

    def lines():
        yield b'{"event":"init","conversation_id":"conv-live-01"}\n'
        # Check DB row while stream is still open!
        with store.connect() as db:
            seen_during.append(db.execute("SELECT session FROM cli_runs WHERE id = 'r-sess'").fetchone()["session"])
        yield b'{"event":"result","result":{"conversation_id":"conv-live-01","status":"SUCCESS"}}\n'

    store.raw_lines = lambda *_: ((line, index) for index, line in enumerate(lines(), 1))
    proc = SimpleNamespace(wait=lambda: 0)
    adapter = agent_dispatch.CLIAdapter(SimpleNamespace(id="antigravity"), SimpleNamespace(model="", effort="", permission="turbo"), "planning")
    store.observe(adapter, proc, b"{}", run_id="r-sess")
    assert seen_during == ["conv-live-01"]
    assert "[session] conv-live-01" in store.get_output("r-sess")["output"]


def test_antigravity_model_normalization_and_command(monkeypatch):
    from types import SimpleNamespace

    assert agent_cli.normalize_antigravity_model("gemini-helium-medium", "") == ("gemini-helium", "medium")
    assert agent_cli.normalize_antigravity_model("gemini-4-neon-high", "") == ("gemini-4-neon", "high")
    assert agent_cli.normalize_antigravity_model("gemini-pro-orchestrator-neon", "") == ("gemini-pro-orchestrator-neon", "")
    assert agent_cli.normalize_antigravity_model("gemini-helium", "low") == ("gemini-helium", "low")

    monkeypatch.setattr(agent_dispatch, "resolve", lambda agent: r"C:\bin\agy.exe")
    adapter = agent_dispatch.CLIAdapter(
        SimpleNamespace(id="antigravity"),
        SimpleNamespace(model="gemini-helium-medium", effort="", permission="turbo"),
        "execution",
    )
    argv, _ = adapter.command("hello")
    assert "--model" in argv and argv[argv.index("--model") + 1] == "gemini-helium"
    assert "--effort" in argv and argv[argv.index("--effort") + 1] == "medium"

    adapter_no_eff = agent_dispatch.CLIAdapter(
        SimpleNamespace(id="antigravity"),
        SimpleNamespace(model="gemini-pro-orchestrator-neon", effort="", permission="turbo"),
        "execution",
    )
    argv2, _ = adapter_no_eff.command("hello")
    assert "--effort" not in argv2


def test_watch_marks_failed_and_records_reason(tmp_path):
    from io import BytesIO
    from types import SimpleNamespace

    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("r-badmodel", "antigravity", "execution", "proj", str(tmp_path), json.dumps(["T33"]),
             agent_dispatch.timestamp(), "running", "directory", "init"),
        )

    fake_stdout = BytesIO(
        b'error: invalid model selection (--model "gemini-helium-medium" --effort "")\n'
        b'{"event":"result","result":{"status":"ERROR","error":"invalid model selection"}}\n'
    )
    (store.log_dir / "r-badmodel.raw").write_bytes(fake_stdout.getvalue())
    fake_proc = SimpleNamespace(poll=lambda: 1, wait=lambda: 1)
    adapter = agent_dispatch.CLIAdapter(SimpleNamespace(id="antigravity"), SimpleNamespace(model="gemini-helium-medium", effort="", permission="turbo"), "execution")
    rolled_back = []
    store.watch("r-badmodel", adapter, fake_proc, b"{}", lambda: rolled_back.append(True), __import__("threading").Event(), None)

    assert rolled_back == [True]
    row = store.get_output("r-badmodel")
    assert row["result"] == "failed"
    assert "invalid model selection" in row["reason"]


def test_observe_deduplicates_session_and_tails_agy_transcript(tmp_path):
    import time
    from io import BytesIO
    from types import SimpleNamespace

    roots = [tmp_path / "brain"]
    conv_id = "conv-tail-01"
    transcript = roots[0] / conv_id / ".system_generated" / "logs" / "transcript.jsonl"
    transcript.parent.mkdir(parents=True, exist_ok=True)

    store = agent_dispatch.RunStore(
        tmp_path / "agent-cli.sqlite3",
        transcript_roots=roots,
        transcript_poll_interval=0.05,
    )
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("r-tail", "antigravity", "execution", "proj", str(tmp_path), json.dumps(["T31"]),
             agent_dispatch.timestamp(), "running", "directory", "init"),
        )

    def lines():
        yield json.dumps({"event": "init", "conversation_id": conv_id}).encode("utf-8") + b"\n"
        # Append USER_INPUT (ignored), PLANNER_RESPONSE (thinking + double-encoded tool args), and GENERIC
        steps = [
            {"step_index": 0, "type": "USER_INPUT", "content": "very long prompt should be ignored"},
            {
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "thinking": "Reading task card first\nChecking requirements",
                "tool_calls": [
                    {"name": "read_file", "args": {"Path": json.dumps(r"D:\repo\T31.md")}},
                ],
            },
            {
                "step_index": 2,
                "type": "GENERIC",
                "exit_code": 0,
                "content": "Created At: 2026-12-26T01:00:00+08:00\nCompleted At: 2026-12-26T01:00:01+08:00\nCommand exited with code 0.\n\nlots of output",
            },
            {
                "step_index": 3,
                "type": "GENERIC",
                "exit_code": 1,
                "content": "Created At: 2026-12-26T01:00:02+08:00\nError: permission denied on file",
            },
        ]
        with transcript.open("a", encoding="utf-8") as fh:
            for s in steps[:2]:
                fh.write(json.dumps(s) + "\n")
        time.sleep(0.15)
        with transcript.open("a", encoding="utf-8") as fh:
            for s in steps[2:]:
                fh.write(json.dumps(s) + "\n")
            # Re-write step 1 to verify deduplication by step_index
            fh.write(json.dumps(steps[1]) + "\n")
        time.sleep(0.15)
        yield json.dumps({"event": "result", "result": {"conversation_id": conv_id, "status": "SUCCESS"}}).encode("utf-8") + b"\n"

    store.raw_lines = lambda *_: ((line, index) for index, line in enumerate(lines(), 1))
    proc = SimpleNamespace(wait=lambda: 0)
    adapter = agent_dispatch.CLIAdapter(
        SimpleNamespace(id="antigravity"),
        SimpleNamespace(model="", effort="", permission="turbo"),
        "execution",
    )
    store.observe(adapter, proc, b"{}", run_id="r-tail")
    out = store.get_output("r-tail")["output"]
    out_lines = out.splitlines()

    # [session] appears exactly once
    assert out_lines.count(f"[session] {conv_id}") == 1
    # USER_INPUT is ignored
    assert "very long prompt should be ignored" not in out
    # PLANNER_RESPONSE thinking and unquoted tool_calls appear exactly once
    assert sum(1 for ln in out_lines if ln.startswith("[thinking] Reading task card first")) == 1
    assert sum(1 for ln in out_lines if ln == r"[tool] read_file · D:\repo\T31.md") == 1
    # GENERIC exit 0 and exit 1 formatted concisely
    assert "[tool_result] Command exited with code 0." in out_lines
    assert "lots of output" not in out
    assert "[tool_result] exit=1 · Error: permission denied on file" in out_lines


def test_observe_downgrades_codex_harmless_stderr_noise(tmp_path):
    from types import SimpleNamespace

    assert agent_dispatch.downgrade_codex_stderr_noise(
        "codex", "ERROR codex_models_manager::manager: failed to refresh available models: request timed out"
    ) == "[debug] codex_models_manager: failed to refresh available models: request timed out（无害内部日志）"
    assert agent_dispatch.downgrade_codex_stderr_noise(
        "codex", "ERROR codex_memories_write::phase2: Phase 2 no changes"
    ) == "[debug] codex_memories_write: Phase 2 no changes（无害内部日志）"
    assert agent_dispatch.downgrade_codex_stderr_noise(
        "codex", "ERROR codex_core::exec: command failed with exit code 1"
    ) is None
    assert agent_dispatch.downgrade_codex_stderr_noise(
        "claude", "ERROR codex_models_manager::manager: failed to refresh available models: request timed out"
    ) is None
    assert agent_dispatch.downgrade_codex_stderr_noise(
        "codex", "ERROR codex_models_manager::manager: failed to refresh available models: 401 Unauthorized"
    ) is None

    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            ("run-cdx", "codex", "execution", "demo", str(tmp_path), json.dumps(["T01"]),
             agent_dispatch.timestamp(), "running", "directory", "test"),
        )
    lines = [
        b'{"type":"thread.started","thread_id":"thr-9"}\n',
        b"ERROR codex_models_manager::manager: failed to refresh available models: request timed out\n",
        b"ERROR codex_memories_write::phase2: Phase 2 no changes\n",
        b"error: permission denied for command\n",
        b'{"type":"item.completed","item":{"type":"agent_message","text":"hello codex"}}\n',
        b'{"type":"item.started","item":{"type":"command_execution","command":"pytest -q"}}\n',
        b'{"type":"item.completed","item":{"type":"command_execution","command":"pytest -q","exit_code":1}}\n',
    ]
    store.raw_lines = lambda *_: ((line, index) for index, line in enumerate(lines, 1))
    proc = SimpleNamespace(wait=lambda: 0, poll=lambda: 0)
    adapter = agent_dispatch.CLIAdapter(
        SimpleNamespace(id="codex"),
        SimpleNamespace(model="", effort="", permission="auto"),
        "execution",
    )
    store.observe(adapter, proc, b"{}", run_id="run-cdx")
    out = store.get_output("run-cdx")["output"]
    out_lines = out.splitlines()

    assert "[debug] codex_models_manager: failed to refresh available models: request timed out（无害内部日志）" in out_lines
    assert "[debug] codex_memories_write: Phase 2 no changes（无害内部日志）" in out_lines
    assert not any("ERROR codex_" in line for line in out_lines)
    assert "error: permission denied for command" in out_lines
    assert "[session] thr-9" in out_lines
    assert "[agent_message] hello codex" in out_lines
    assert "[start] pytest -q" in out_lines
    assert "[command_execution] pytest -q" in out_lines


def _insert_run(store, run_id, result="completed"):
    with store.connect() as db, db:
        db.execute(
            """INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (run_id, "claude", "execution", "demo", str(store.file.parent), json.dumps(["T01"]),
             agent_dispatch.timestamp(), result, "directory", "test"),
        )


def test_append_output_collapses_consecutive_repeats(tmp_path):
    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    _insert_run(store, "r-repeat")
    for _ in range(15):
        store.append_output("r-repeat", "[system] thinking_tokens")
    store.append_output("r-repeat", "[system] thinking_tokens")
    store.append_output("r-repeat", "other line")
    store.append_output("r-repeat", "[system] api_retry")
    store.append_output("r-repeat", "[system] api_retry")
    store.append_output("r-repeat", "[system] thinking_tokens")
    output = store.get_output("r-repeat")["output"]
    expected = [
        "[system] thinking_tokens ×16",
        "other line",
        "[system] api_retry ×2",
        "[system] thinking_tokens",
    ]
    assert output.splitlines() == expected
    assert (store.log_dir / "r-repeat.log").read_text(encoding="utf-8").splitlines() == expected


def test_repeats_do_not_consume_line_limit_and_legacy_log_is_preserved(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_dispatch.RunStore, "MAX_OUTPUT_LINES", 3)
    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    _insert_run(store, "r-limit")
    store.append_output("r-limit", "first")
    for _ in range(100):
        store.append_output("r-limit", "[system] thinking_tokens")
    store.append_output("r-limit", "last")
    output = store.get_output("r-limit")["output"]
    assert output == "first\n[system] thinking_tokens ×100\nlast"
    assert "[truncated]" not in output

    _insert_run(store, "r-legacy")
    (store.log_dir / "r-legacy.log").write_text(
        "[start] old run\n"
        "[system] thinking_tokens\n"
        "[system] thinking_tokens\n"
        "[system] thinking_tokens\n"
        "end\n",
        encoding="utf-8",
    )
    legacy = store.get_output("r-legacy")["output"]
    assert legacy.count("[system] thinking_tokens") == 3
    assert "[truncated]" not in legacy


def test_output_truncation_inserts_notice_for_lines_and_bytes(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_dispatch.RunStore, "MAX_OUTPUT_LINES", 3)
    monkeypatch.setattr(agent_dispatch.RunStore, "MAX_OUTPUT_BYTES", 2_000_000)
    store = agent_dispatch.RunStore(tmp_path / "lines" / "agent-cli.sqlite3")
    _insert_run(store, "r-lines")
    for index in range(5):
        store.append_output("r-lines", f"line {index}")
    lines = store.get_output("r-lines")["output"].splitlines()
    assert lines[0].startswith("[truncated]")
    assert "保留最近 3 行" in lines[0]
    assert lines[1:] == ["line 2", "line 3", "line 4"]

    monkeypatch.setattr(agent_dispatch.RunStore, "MAX_OUTPUT_LINES", 5000)
    monkeypatch.setattr(agent_dispatch.RunStore, "MAX_OUTPUT_BYTES", 200)
    byte_store = agent_dispatch.RunStore(tmp_path / "bytes" / "agent-cli.sqlite3")
    _insert_run(byte_store, "r-bytes")
    for index in range(10):
        byte_store.append_output("r-bytes", f"line {index:02d} " + "x" * 40)
    data = byte_store.get_output("r-bytes")["output"]
    assert data.startswith("[truncated]")
    assert "line 09" in data
    disk = (byte_store.log_dir / "r-bytes.log").read_text(encoding="utf-8")
    assert disk.startswith("[truncated]")
    assert "line 09" in disk
    reloaded = agent_dispatch.RunStore(tmp_path / "bytes" / "agent-cli.sqlite3")
    disk_output = reloaded.get_output("r-bytes")["output"]
    assert disk_output.startswith("[truncated]")
    assert "line 09" in disk_output


def test_render_cli_log_output_collapses_repeats():
    import shutil
    import subprocess

    node = shutil.which("node")
    if not node:
        return
    script = r"""
const fs = require('fs');
const vm = require('vm');
class Box {
  constructor() { this.children = []; }
  replaceChildren(...nodes) { this.children = nodes; }
  set textContent(value) { this.children = [{text: value, attrs: {}}]; }
  get textContent() { return this.children.map(node => node.text).join(''); }
}
const document = {createTextNode: text => ({text, attrs: {}})};
const el = (tag, attrs = {}, ...children) => ({tag, attrs, text: children.join('')});
const ctx = {document, el, console};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const box = new Box();
ctx.renderCLILogOutput(box, [
  '[start] demo',
  '[system] thinking_tokens',
  '[system] thinking_tokens',
  '[system] thinking_tokens',
  'other',
  '[system] api_retry ×4',
  '[debug] noise',
  '[debug] noise',
  '[truncated] 早期日志已超出保留上限'
].join('\n'));
console.log(JSON.stringify(box.children.map(node => ({cls: node.attrs?.class || '', text: node.text}))));
"""
    js = Path(__file__).resolve().parents[1] / "web" / "static" / "agent-dispatch.js"
    result = subprocess.run([node, "-e", script, str(js)], capture_output=True, text=True, encoding="utf-8")
    assert result.returncode == 0, result.stderr
    nodes = json.loads(result.stdout)
    assert [node["text"] for node in nodes] == [
        "[start] demo\n",
        "[system] thinking_tokens ×3\n",
        "other\n",
        "[system] api_retry ×4\n",
        "[debug] noise ×2\n",
        "[truncated] 早期日志已超出保留上限",
    ]
    assert nodes[1]["cls"] == "cli-log-repeat"
    assert nodes[3]["cls"] == "cli-log-repeat"
    assert "cli-log-repeat" in nodes[4]["cls"] and "cli-log-debug" in nodes[4]["cls"]
    assert nodes[5]["cls"] == "cli-log-truncated"


def test_long_cli_events_round_trip(tmp_path):
    home = tmp_path / "home"
    project = tmp_path / "project"
    cards = project / ".workbench" / "tasks"
    cards.mkdir(parents=True)
    (cards / "T261226-01.md").write_text("---\nid: T261226-01\ntitle: First title\nstatus: review\n---\n", encoding="utf-8")
    store = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3")
    with store.connect() as db, db:
        db.execute(
            "INSERT INTO cli_runs (id, agent, stage, project, cwd, tasks, started, result, mode, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("long", "claude", "execution", "project", str(project), json.dumps(["T261226-01", "T261226-02"]),
             agent_dispatch.timestamp(), "completed", "directory", ""),
        )
    result = "a" * 237 + "await something\n" + "\u4e2d\u6587" * 160 + "\nExpected value: END_RESULT"
    command = "echo " + "x" * 500 + " END_COMMAND"
    events = [
        ("claude", {"type": "user", "message": {"content": [
            {"type": "tool_result", "content": result},
            {"type": "tool_result", "content": "SECOND_RESULT"},
        ]}}, ["[tool_result] " + result, "SECOND_RESULT"]),
        ("claude", {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "name": "Bash", "input": {"command": command}},
        ]}}, [command]),
        ("codex", {"type": "item.completed", "item": {"type": "command_execution", "command": command,
            "aggregated_output": result}}, [command, result]),
        ("antigravity", {"event": "tool_result", "output": result}, [result]),
    ]
    expected = []
    for agent, event, fragments in events:
        formatted = agent_dispatch.format_stream_event(agent, event)
        for fragment in fragments:
            assert fragment in formatted
        expected.append(formatted)
        store.append_output("long", formatted)
    output = "\n".join(expected)
    assert store.get_output("long")["output"] == output
    assert (store.log_dir / "long.log").read_text(encoding="utf-8").rstrip("\n") == output
    with TestClient(create_app(home=home)) as client:
        data = client.get("/api/agent-dispatch/runs/long/output").json()
        assert data["output"].rstrip("\n") == output
        assert data["task_items"] == [
            {"id": "T261226-01", "title": "First title", "status": "review"},
            {"id": "T261226-02", "title": "", "status": "missing"},
        ]


def test_oversized_multiline_output_retains_tail_and_notice(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_dispatch.RunStore, "MAX_OUTPUT_BYTES", 512)
    store = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    _insert_run(store, "oversized")
    store.append_output("oversized", "start\n" + "\u4e2d" * 1000 + " END")
    current = store.get_output("oversized")["output"]
    assert current.startswith("[truncated]")
    assert current.endswith(" END")
    reloaded = agent_dispatch.RunStore(tmp_path / "agent-cli.sqlite3")
    stored = reloaded.get_output("oversized")["output"]
    assert stored.startswith("[truncated]")
    assert stored.rstrip().endswith(" END")
    assert "\ufffd" not in stored
