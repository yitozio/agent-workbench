"""Git helpers shared by branch cleanup, the review overview and 「用 VS Code 打开」."""

import logging
import os
import subprocess
from pathlib import Path

log = logging.getLogger(__name__)


def git(repo, *args, mutate=False, check=True):
    command = ["git", "-C", str(repo)]
    if mutate:
        command.append("--no-optional-locks")
    log.info("Review Git in %s: %s", repo, args)
    try:
        result = subprocess.run(command + list(args), capture_output=True, text=True,
                                encoding="utf-8", errors="replace", timeout=60,
                                env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ValueError(f"Git 操作失败：{error}") from error
    if result.returncode:
        message = (result.stderr.strip() or result.stdout.strip())
        log.warning("Review Git exited %s: %s", result.returncode, message)
        if check:
            raise ValueError(message or f"Git 退出码 {result.returncode}")
    return result


def review_repository(project, delivery):
    root = Path(project["path"]).resolve()
    repo = Path(delivery["repository"]).resolve()
    if not repo.is_relative_to(root):
        raise ValueError("交付仓库必须在项目目录内")
    actual = git(repo, "rev-parse", "--show-toplevel").stdout.strip()
    if repo != Path(actual).resolve():
        raise ValueError("交付路径必须是 Git 工作树的根目录")
    common = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.strip()
    directory = git(repo, "rev-parse", "--absolute-git-dir").stdout.strip()
    if Path(common).resolve() != Path(directory).resolve():
        first = git(repo, "worktree", "list", "--porcelain").stdout.splitlines()[0]
        repo = Path(first.removeprefix("worktree ")).resolve()
        if not repo.is_relative_to(root):
            raise ValueError("主工作树必须在项目目录内")
    return repo


def head_branch(repo):
    return git(repo, "branch", "--show-current").stdout.strip() or "detached"


def branch_exists(repo, name):
    return bool(name) and not git(repo, "rev-parse", "--verify", "--quiet",
                                  "refs/heads/" + name, check=False).returncode


def short(repo, commit):
    return git(repo, "rev-parse", "--short", commit).stdout.strip()


def drop_worktree(repo, worktree):
    """Remove a task worktree without --force. Returns (state, git message):

    - "removed": gone.
    - "left": the folder could not be deleted (on Windows usually because a program has it
      open) but holds no uncommitted work; it no longer has the branch checked out, so the
      branch can still be deleted. 「清理已合并分支」 removes the folder later.
    - "dirty": it has uncommitted changes and stays exactly as it is.
    """
    result = git(repo, "worktree", "remove", str(worktree), mutate=True, check=False)
    if not result.returncode:
        return "removed", ""
    message = result.stderr.strip() or result.stdout.strip()
    folder = Path(worktree)
    # Without its .git file the folder is no longer a worktree (git removed that first);
    # git commands run in it would reach the enclosing repository instead.
    if (folder / ".git").exists():
        status = git(folder, "status", "--porcelain", check=False)
        if status.returncode or status.stdout.strip():
            return "dirty", message
        return "dirty", message
    git(repo, "worktree", "prune", mutate=True, check=False)
    return "left", message


def after_review_switch(project, task, event, schedule=None):
    """Schedule side effects after the HTTP response has been sent."""
    if schedule is not None:
        schedule(project, task, event)
