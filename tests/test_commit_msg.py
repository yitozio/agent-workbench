import os
import shutil
import subprocess
from pathlib import Path

import pytest

from workbench.tasks import executor_prompt, planner_prompt

ROOT = Path(__file__).resolve().parents[1]
NO_AI = "提交信息不得包含 Co-Authored-By、Claude-Session、Generated with 等 AI 署名行，footer 只写 Agent: 标识。"


def test_prompts_forbid_ai_attribution():
    assert NO_AI in executor_prompt([])
    assert NO_AI not in planner_prompt([], [])


@pytest.mark.skipif(shutil.which("git") is None, reason="需要 git")
def test_git_commit_rules_without_identity_checks(tmp_path):
    def task(root):
        return dict(id="T261211-01", title="示例", project_name=root.name, project_path=str(root))

    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q")
    plain = tmp_path / "plain"
    plain.mkdir()
    plain_prompt = executor_prompt([task(plain)])
    for forbidden in ("基于提交 <hash>", NO_AI, "git worktree", "git push"):
        assert forbidden not in plain_prompt
    assert "agent.lock" in plain_prompt
    assert "按项目规则保存已完成的部分" in plain_prompt

    git_prompt = executor_prompt([task(repo)])
    assert "除非任务卡明确要求，否则不要执行 git push" in git_prompt
    assert "不得在工作树内新建 .workbench/" in git_prompt
    assert "分离头指针（detached HEAD）" in git_prompt
    assert "基于提交 <hash>>" in git_prompt
    assert "（Git 项目）" not in git_prompt
    assert "agent.lock" not in git_prompt

    mixed_prompt = executor_prompt([task(repo), task(plain)])
    assert "Git 项目提交已完成部分、非 git 项目保存已完成部分" in mixed_prompt
    assert "agent.lock" in mixed_prompt

    for prompt in (executor_prompt([]), git_prompt, mixed_prompt, plain_prompt):
        for rule in ("GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT", "操作者已授权的人类姓名",
                     "GitHub 账户已关联的邮箱", "身份缺失、属于 Agent 或无法确认",
                     "提交与身份规范", "按身份及项目规则"):
            assert rule not in prompt
    assert NO_AI in git_prompt
    assert NO_AI in mixed_prompt


def git(repo, *args, check=True, env=None):
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True,
                          encoding="utf-8", check=check, env=env)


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


@pytest.mark.skipif(shutil.which("git") is None, reason="需要 git")
def test_git_effective_identity_in_clean_repo(tmp_path):
    env = {key: value for key, value in os.environ.items()
           if not key.upper().startswith("GIT_") and key.upper() != "EMAIL"}
    env.update(GIT_CONFIG_GLOBAL=str(tmp_path / "empty-config"), GIT_CONFIG_NOSYSTEM="1")
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q", env=env)
    git(repo, "config", "user.useConfigOnly", "true", env=env)
    identities = ("GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT")
    for identity in identities:
        assert git(repo, "var", identity, env=env, check=False).returncode != 0

    git(repo, "config", "user.name", "Human Tester", env=env)
    git(repo, "config", "user.email", "human@example.invalid", env=env)
    approved = "Human Tester <human@example.invalid>"
    for identity in identities:
        assert git(repo, "var", identity, env=env).stdout.startswith(approved + " ")

    override = dict(env, GIT_AUTHOR_NAME="Agent", GIT_AUTHOR_EMAIL="agent@example.invalid",
                    GIT_COMMITTER_NAME="Agent", GIT_COMMITTER_EMAIL="agent@example.invalid")
    for identity in identities:
        assert git(repo, "var", identity, env=override).stdout.startswith("Agent <agent@example.invalid> ")

    message = "test: identity\n\nAgent: Codex"
    git(repo, "commit", "--allow-empty", "-m", message, env=env)
    result = git(repo, "show", "-s", "--format=%an <%ae>%n%cn <%ce>%n%B", env=env)
    assert result.stdout.strip() == f"{approved}\n{approved}\n{message}"
