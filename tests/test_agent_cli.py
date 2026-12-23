import json
import shutil
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient

from web.app import create_app
from workbench import agent_cli


def test_probe_status_and_timeout(tmp_path, monkeypatch):
    folder = tmp_path / "CLI with spaces"
    folder.mkdir()
    executable = folder / ("agent.exe" if sys.platform == "win32" else "agent")
    # Keep a real executable at the configured path; use a script to control its responses.
    shutil.copy2(sys.executable, executable)
    agent = agent_cli.Agent(id="claude", name="Claude Code", executable=str(executable))
    mode = folder / "mode"
    script = folder / "fake.py"
    script.write_text(
        "import json, pathlib, sys, time\n"
        "mode = pathlib.Path(__file__).with_name('mode').read_text()\n"
        "if mode == 'timeout': time.sleep(30)\n"
        "if '--help' in sys.argv:\n"
        "    print('--print --model --effort')\n"
        "elif mode == 'unknown':\n"
        "    print('secret-output')\n"
        "else:\n"
        "    print(json.dumps(dict(loggedIn=mode == 'in', token='secret-output')))\n"
        "    sys.exit(0 if mode == 'in' else 1)\n",
        encoding="utf-8",
    )
    run = agent_cli.read_command

    def fake(argv, cwd, timeout):
        assert argv[0] == str(executable)
        return run([sys.executable, str(script), *argv[1:]], cwd, timeout)

    monkeypatch.setattr(agent_cli, "read_command", fake)
    for value, state in [("in", "available"), ("out", "signed_out"), ("unknown", "unknown"),
                         ("timeout", "timeout"), ("in", "available")]:
        mode.write_text(value, encoding="utf-8")
        result = agent_cli.probe(agent, folder, timeout=0.8)
        assert result["state"] == state
        assert "secret-output" not in json.dumps(result)
        assert result["noninteractive"] == (state != "timeout")
    executable.unlink()
    assert agent_cli.probe(agent, folder)["state"] == "missing"


def test_probe_timeout_reaps_process(tmp_path):
    script = "import os, pathlib, time; pathlib.Path('pid').write_text(str(os.getpid())); time.sleep(30)"
    with pytest.raises(subprocess.TimeoutExpired):
        agent_cli.read_command([sys._base_executable, "-c", script], tmp_path, timeout=1)
    pid = (tmp_path / "pid").read_text()
    if sys.platform == "win32":
        import ctypes

        kernel = ctypes.windll.kernel32
        handle = kernel.OpenProcess(0x100000, False, int(pid))
        if handle:
            try:
                assert kernel.WaitForSingleObject(handle, 0) == 0
            finally:
                kernel.CloseHandle(handle)
    else:
        import os

        with pytest.raises(ProcessLookupError):
            os.kill(int(pid), 0)


def test_settings_persist_and_reject_invalid_input(tmp_path):
    endpoint = "/api/settings/agent-cli"
    home = tmp_path
    (home / "config.json").write_text('{"unrelated_token": "sensitive-value"}', encoding="utf-8")
    payload = {
        "agents": [{"id": "custom-test", "name": "My CLI", "executable": "not-installed"}],
        "planning": {"agent": "claude", "model": "sonnet", "effort": "low"},
        "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "high"},
    }
    with TestClient(create_app(home=home)) as client:
        assert client.put(endpoint, json=payload).status_code == 200
        for invalid in (
            {**payload, "token": "sensitive-value"},
            {**payload, "execution": {"agent": "custom-test", "effort": "high"}},
            {**payload, "agents": [{"id": "custom-bad", "name": "Bad", "executable": "codex --help"}]},
        ):
            response = client.put(endpoint, json=invalid)
            assert response.status_code == 422
            assert "sensitive-value" not in response.text
    with TestClient(create_app(home=home)) as client:
        response = client.get(endpoint)
        assert "sensitive-value" not in response.text
        saved = response.json()
        assert saved["planning"] == payload["planning"]
        assert saved["execution"] == payload["execution"]
        assert "custom-test" in saved["missing"]
        assert {item["id"] for item in saved["agents"]} == {*agent_cli.BUILTINS, "custom-test"}
    assert json.loads((home / "config.json").read_text(encoding="utf-8"))["unrelated_token"] == "sensitive-value"
