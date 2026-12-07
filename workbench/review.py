"""Git for 审核通过: a status label that, at most, fast-forwards the integration branch."""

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


def resolve_commit(repo, ref):
    return git(repo, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}").stdout.strip()


def head_branch(repo):
    return git(repo, "branch", "--show-current").stdout.strip() or "detached"


def branch_exists(repo, name):
    return bool(name) and not git(repo, "rev-parse", "--verify", "--quiet",
                                  "refs/heads/" + name, check=False).returncode


def integration_branch(repo, delivery, configured="", fallback=""):
    """Branch an accepted task merges into.

    The project setting wins; otherwise the delivery's base branch, and when that
    no longer exists (renamed or a deleted dependency branch) the branch the
    main checkout was on before the review.
    """
    if configured:
        if not branch_exists(repo, configured):
            raise ValueError(f"审核设置中的「审核通过后合并到」分支 {configured} 不存在")
        return configured
    for name in (delivery["base_branch"], fallback):
        if name != "detached" and branch_exists(repo, name):
            return name
    raise ValueError(f"交付记录基于的分支 {delivery['base_branch']} 不存在，"
                     "请在项目审核设置中填写「审核通过后合并到」")


def short(repo, commit):
    return git(repo, "rev-parse", "--short", commit).stdout.strip()


def branch_worktree(repo, branch):
    """The worktree that has ``branch`` checked out, if any."""
    path = None
    for line in git(repo, "worktree", "list", "--porcelain").stdout.splitlines():
        if line.startswith("worktree "):
            path = Path(line.removeprefix("worktree "))
        elif line == f"branch refs/heads/{branch}" and path is not None:
            return path
    return None


def is_ancestor(repo, ancestor, descendant):
    return not git(repo, "merge-base", "--is-ancestor", ancestor, descendant, check=False).returncode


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


def remove_task_branch(repo, branch, tip):
    """Remove the task's worktree (never forced) and its merged branch (``git branch -d``);
    return (records, warnings). The record keeps the old tip so ``git branch <name> <hash>``
    brings the branch back."""
    records, warnings = [], []
    worktree = branch_worktree(repo, branch)
    if worktree is not None and Path(worktree).resolve() != Path(repo).resolve():
        state, message = drop_worktree(repo, worktree)
        if state == "dirty":
            warnings.append(f"已保留工作树 {worktree}：{message}")
            return records, warnings + [f"已保留分支 {branch}"]
        if state == "left":
            warnings.append(f"工作树文件夹 {worktree} 暂时删不掉（可能被其他程序占用），"
                            f"关闭占用它的程序后用「清理已合并分支」移除：{message}")
    result = git(repo, "branch", "-d", "--", branch, mutate=True, check=False)
    if result.returncode:
        warnings.append(f"已保留分支 {branch}：{result.stderr.strip()}")
    else:
        records.append(f"已删除分支 {branch}（原提交 {short(repo, tip)}，可用 git branch {branch} {short(repo, tip)} 恢复）")
    return records, warnings


def fast_forward(repo, main, commit):
    """Move ``main`` forward to ``commit`` (fast-forward only). Never switches any checkout:
    where ``main`` is checked out it runs ``merge --ff-only`` there, otherwise it moves the ref."""
    old = resolve_commit(repo, "refs/heads/" + main)
    if not is_ancestor(repo, old, commit):
        raise ValueError(f"交付提交 {short(repo, commit)} 不在 {main} 上，{main} 也不能快进到它"
                         f"（{main} 已经前进）：请退回，让执行者 rebase 到最新的 {main} 并快进后重新交付")
    worktree = branch_worktree(repo, main)
    if worktree is None:
        git(repo, "update-ref", "refs/heads/" + main, commit, old, mutate=True)
        return
    result = git(worktree, "merge", "--ff-only", commit, mutate=True, check=False)
    if result.returncode:
        message = (result.stderr.strip() or result.stdout.strip())
        raise ValueError(f"无法把 {main} 快进到 {short(repo, commit)}（{worktree} 有妨碍的本地修改？）：{message}")


def accept_directly(repo, task, configured=""):
    """审核通过 only labels the task: the executor has already fast-forwarded the delivery
    into the integration branch. A delivery that is not there yet but sits directly on it
    is fast-forwarded; nothing is rebased, squashed or checked out. Afterwards the task's
    worktree and merged branch are removed."""
    delivery = task["review_delivery"]
    main = integration_branch(repo, delivery, configured, head_branch(repo))
    branch = delivery["branch"]
    if branch == main or not branch.startswith("agent/"):
        raise ValueError("交付记录必须使用任务分支 agent/…")
    commit = resolve_commit(repo, delivery["commit"])
    records = []
    if not is_ancestor(repo, commit, "refs/heads/" + main):
        fast_forward(repo, main, commit)
        records.append(f"已把 {main} 快进到 {short(repo, commit)}")
    merged = short(repo, commit)
    records.append(f"已在 {main}@{merged}，审核通过")
    warnings = []
    if branch_exists(repo, branch):
        tip = resolve_commit(repo, "refs/heads/" + branch)
        if is_ancestor(repo, tip, "refs/heads/" + main):
            removed, warnings = remove_task_branch(repo, branch, tip)
            records.extend(removed)
        else:
            warnings.append(f"已保留有未交付提交的分支 {branch}")
    return records, "；".join(warnings), {"branch": main, "commit": merged}


def after_review_switch(project, task, event, schedule=None):
    """Schedule side effects after the HTTP response has been sent."""
    if schedule is not None:
        schedule(project, task, event)
