import shutil
import subprocess
from pathlib import Path

import pytest

from workbench.tasks import executor_prompt, planner_prompt

ROOT = Path(__file__).resolve().parents[1]
NO_AI = "提交信息不得包含 Co-Authored-By、Claude-Session、Generated with 等 AI 署名行"


def test_prompts_forbid_ai_attribution():
    assert NO_AI in executor_prompt([])
    assert NO_AI in planner_prompt([], [])


def git(repo, *args, check=True):
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True,
                          encoding="utf-8", check=check)


@pytest.mark.skipif(shutil.which("git") is None, reason="需要 git")
def test_commit_msg_hook_rejects_ai_attribution(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "tester")
    git(repo, "config", "user.email", "tester@example.invalid")
    hooks = repo / ".githooks"
    hooks.mkdir()
    shutil.copy(ROOT / ".githooks" / "commit-msg", hooks / "commit-msg")
    git(repo, "config", "core.hooksPath", ".githooks")
    (repo / "a.txt").write_text("a", encoding="utf-8")
    git(repo, "add", "a.txt")

    bad = [
        "feat: x\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>\n",
        "feat: x\n\nClaude-Session: https://claude.ai/code/session_x\n",
        "feat: x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n",
    ]
    for message in bad:
        result = git(repo, "commit", "-q", "-m", message, check=False)
        assert result.returncode != 0, message
        assert "AI 署名" in result.stderr

    ok = git(repo, "commit", "-q", "-m", "feat: x\n\n做了什么\n\nAgent: Claude\n", check=False)
    assert ok.returncode == 0, ok.stderr
    assert git(repo, "rev-list", "--count", "HEAD").stdout.strip() == "1"
