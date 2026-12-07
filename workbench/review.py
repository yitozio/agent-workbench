"""Git operations for the workbench review lifecycle."""

import logging
import os
import re
import subprocess
import tempfile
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
    return repo


def resolve_commit(repo, ref):
    return git(repo, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}").stdout.strip()


def head_branch(repo):
    return git(repo, "branch", "--show-current").stdout.strip() or "detached"


def require_clean(repo, message):
    changes = git(repo, "-c", "core.quotepath=false", "status", "--porcelain", "-uno").stdout.rstrip()
    if changes:
        raise ValueError(f"{message}：\n{changes}")


class MergeConflict(ValueError):
    """The task branch conflicts with the integration branch in files that need a person."""

    def __init__(self, branch, files):
        self.branch, self.files = branch, list(files)
        super().__init__(f"合并到 {branch} 有冲突：" + "、".join(self.files))


# Only the shared index table is resolved automatically; both sides' rows are kept.
UNION_FILES = {"PROGRESS.md"}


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


def verify_delivery(repo, delivery):
    """Return the delivery commit after checking it lies between the base and the branch tip."""
    commit = resolve_commit(repo, delivery["commit"])
    branch_tip = resolve_commit(repo, "refs/heads/" + delivery["branch"])
    base = resolve_commit(repo, delivery["base_commit"])
    for ancestor, descendant in ((commit, branch_tip), (base, commit)):
        if git(repo, "merge-base", "--is-ancestor", ancestor, descendant, check=False).returncode:
            raise ValueError("交付提交与记录中的分支或基线不匹配")
    return commit


def start_review(repo, delivery, configured=""):
    """Check out the delivery for review, first rebased onto the latest integration branch
    so the review sees exactly what 审核通过 will land.

    Returns {"original", "records", "conflict"}: records describe a rebase (with the new 交付
    line); on a code conflict the original delivery is checked out and conflict holds the
    MergeConflict, so the card can offer 「退回解决冲突」.
    """
    require_clean(repo, "请先处理主目录中已跟踪文件的修改")
    commit = resolve_commit(repo, delivery["commit"])
    main = integration_branch(repo, delivery, configured, head_branch(repo))
    verify_delivery(repo, delivery)
    original = f"{head_branch(repo)}@{resolve_commit(repo, 'HEAD')}"
    records, conflict = [], None
    base = resolve_commit(repo, "refs/heads/" + main)
    tip = resolve_commit(repo, "refs/heads/" + delivery["branch"])
    if tip == commit and not is_ancestor(repo, base, commit) and main != delivery["branch"]:
        try:
            commit, resolved = rebase_task_branch(repo, delivery["branch"], main)
        except MergeConflict as error:
            conflict = error
        else:
            note = "，自动保留 " + "、".join(resolved) + " 两边的行" if resolved else ""
            records = [f"开始审核前已把 {delivery['branch']} rebase 到 {main}@{short(repo, base)}{note}",
                       f"交付：仓库 {delivery['repository']}，分支 {delivery['branch']}，提交 {short(repo, commit)}，"
                       f"基于 {main}@{short(repo, base)}"]
    git(repo, "switch", "--detach", commit, mutate=True)
    return {"original": original, "records": records, "conflict": conflict}


def branch_worktree(repo, branch):
    """The worktree that has ``branch`` checked out, if any."""
    path = None
    for line in git(repo, "worktree", "list", "--porcelain").stdout.splitlines():
        if line.startswith("worktree "):
            path = Path(line.removeprefix("worktree "))
        elif line == f"branch refs/heads/{branch}" and path is not None:
            return path
    return None


def union_merge(worktree, name):
    """Resolve a conflicted file by keeping the lines of both sides (git merge-file --union)."""
    def stage(number):
        result = subprocess.run(["git", "-C", str(worktree), "show", f":{number}:{name}"],
                                capture_output=True, timeout=60)
        return result.stdout if not result.returncode else b""

    with tempfile.TemporaryDirectory(prefix="workbench-union-") as folder:
        files = []
        for number, label in ((2, "ours"), (1, "base"), (3, "theirs")):
            path = Path(folder) / label
            path.write_bytes(stage(number))
            files.append(str(path))
        merged = subprocess.run(["git", "merge-file", "--union", "-p", *files],
                                capture_output=True, timeout=60)
        if merged.returncode < 0:
            raise ValueError(f"自动合并 {name} 失败")
        (Path(worktree) / name).write_bytes(merged.stdout)
    git(worktree, "add", "--", name, mutate=True)


def abort_merge(worktree):
    if not git(worktree, "rev-parse", "--verify", "--quiet", "MERGE_HEAD", check=False).returncode:
        git(worktree, "merge", "--abort", mutate=True)


def unmerged_files(worktree):
    names = git(worktree, "-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U").stdout
    return [name for name in names.split("\n") if name]


def rebase_in_progress(worktree):
    for name in ("rebase-merge", "rebase-apply"):
        path = Path(git(worktree, "rev-parse", "--git-path", name).stdout.strip())
        if not path.is_absolute():
            path = Path(worktree) / path
        if path.exists():
            return True
    return False


def rebase_keeping_progress(worktree, upstream, label):
    """``git rebase upstream`` in ``worktree`` (no merge commits).

    At each step, conflicts limited to UNION_FILES are resolved by keeping both sides;
    any other conflict aborts the rebase and raises MergeConflict(label, files).
    Returns the files that were resolved automatically.
    """
    resolved = set()
    result = git(worktree, "rebase", upstream, mutate=True, check=False)
    for _ in range(1000):
        if not result.returncode:
            return sorted(resolved)
        if not rebase_in_progress(worktree):
            raise ValueError((result.stdout + result.stderr).strip() or f"rebase 到 {upstream} 失败")
        conflicts = unmerged_files(worktree)
        if conflicts and set(conflicts) <= UNION_FILES:
            for name in conflicts:
                union_merge(worktree, name)
            resolved.update(conflicts)
            result = git(worktree, "-c", "core.editor=true", "rebase", "--continue", mutate=True, check=False)
            continue
        if not conflicts and not git(worktree, "diff", "--cached", "--quiet", check=False).returncode:
            # The commit became empty after resolving: drop it, as rebase does for applied patches.
            result = git(worktree, "rebase", "--skip", mutate=True, check=False)
            continue
        git(worktree, "rebase", "--abort", mutate=True, check=False)
        if conflicts:
            # PROGRESS.md would have resolved itself; name only the files that need a person.
            raise MergeConflict(label, [name for name in conflicts if name not in UNION_FILES])
        raise ValueError((result.stdout + result.stderr).strip() or f"rebase 到 {upstream} 失败")
    git(worktree, "rebase", "--abort", mutate=True, check=False)
    raise ValueError(f"rebase 到 {upstream} 未能完成")


def rebase_task_branch(repo, branch, main):
    """Rebase the task branch onto the latest integration branch.

    Returns (new tip, automatically resolved files); raises MergeConflict for code conflicts.
    """
    worktree = branch_worktree(repo, branch)
    temporary = None
    if worktree is None:
        temporary = Path(tempfile.mkdtemp(prefix="workbench-rebase-"))
        worktree = temporary / "checkout"
        git(repo, "worktree", "add", str(worktree), branch, mutate=True)
    try:
        require_clean(worktree, f"任务工作树 {worktree} 有未提交的修改，无法 rebase 到 {main}")
        resolved = rebase_keeping_progress(worktree, "refs/heads/" + main, main)
        return resolve_commit(worktree, "HEAD"), resolved
    finally:
        if temporary is not None:
            git(repo, "worktree", "remove", str(worktree), mutate=True, check=False)
            git(repo, "worktree", "prune", mutate=True, check=False)
            try:
                temporary.rmdir()
            except OSError:
                log.warning("Temporary merge folder left behind: %s", temporary)


def is_ancestor(repo, ancestor, descendant):
    return not git(repo, "merge-base", "--is-ancestor", ancestor, descendant, check=False).returncode


COMMIT_PREFIX = re.compile(r"^(\S+ [a-z]+(?:\([^)]*\))?):")


def squash_message(repo, task, base, tip):
    """One commit per task on the integration branch: the task title and its 做了什么,
    with the task branch's own commits listed in the body."""
    subjects = git(repo, "log", "--reverse", "--no-merges", "--format=%s", f"{base}..{tip}").stdout.splitlines()
    prefix = next((match[1] for subject in subjects if (match := COMMIT_PREFIX.match(subject))), "✨ feat")
    done = ""
    for line in task.get("sections", {}).get("执行总结", "").splitlines():
        value = line.strip().removeprefix("- ").strip()
        if value.startswith("做了什么："):
            done = value.removeprefix("做了什么：").strip()
            break
    body = [done] if done else []
    if subjects:
        body += ["", f"包含任务分支的 {len(subjects)} 个提交："] + [f"- {subject}" for subject in subjects]
    body += ["", f"任务：{task['id']}，分支 {task['review_delivery']['branch']}@{short(repo, tip)}",
             "Agent: 工作台"]
    return f"{prefix}: {task['id']} {task['title']}\n\n" + "\n".join(body) + "\n"


def squash_commit(repo, tip, message):
    """Add ``tip``'s changes on top of the checked-out branch as one commit.

    ``tip`` must already be based on HEAD (rebased), so the result has tip's tree.
    """
    head = resolve_commit(repo, "HEAD")
    try:
        git(repo, "merge", "--squash", tip, mutate=True)
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".txt", delete=False) as stream:
            stream.write(message)
        try:
            git(repo, "commit", "--allow-empty", "-F", stream.name, mutate=True)
        finally:
            Path(stream.name).unlink(missing_ok=True)
    except ValueError:
        git(repo, "reset", "--merge", head, mutate=True, check=False)
        raise
    if git(repo, "diff", "--quiet", "HEAD", tip, check=False).returncode:
        raise ValueError(f"压缩提交与任务分支 {short(repo, tip)} 的内容不一致")
    return resolve_commit(repo, "HEAD")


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
        if git(folder, "switch", "--detach", mutate=True, check=False).returncode:
            return "dirty", message
    git(repo, "worktree", "prune", mutate=True, check=False)
    return "left", message


def remove_task_branch(repo, branch, tip, landed=None, squashed=False):
    """Remove the task's worktree (never forced) and branch; return (records, warnings).

    After a squash the branch commits are not ancestors of the integration branch, so
    ``git branch -d`` cannot tell it was merged. ``landed`` is the squash commit whose tree
    equals the branch tip; only then the branch is deleted with -D, and the record keeps
    the old tip so ``git branch <name> <hash>`` brings it back.
    """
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
    current = resolve_commit(repo, "refs/heads/" + branch)
    # squashed: a 组合审核 found the task's own squashed commit on the integration branch.
    if current == tip and (squashed or (landed and not git(repo, "diff", "--quiet", landed, tip,
                                                         check=False).returncode)):
        result = git(repo, "branch", "-D", "--", branch, mutate=True, check=False)
    else:
        result = git(repo, "branch", "-d", "--", branch, mutate=True, check=False)
    if result.returncode:
        warnings.append(f"已保留分支 {branch}：{result.stderr.strip()}")
    else:
        records.append(f"已删除分支 {branch}（原提交 {short(repo, tip)}，可用 git branch {branch} {short(repo, tip)} 恢复）")
    return records, warnings


def finish_review(project, repo, task, action, configured=""):
    """Leave the review checkout. Returns (records, warning, merged) where merged
    describes an accepted merge: {"branch", "commit"}."""
    delivery = task["review_delivery"]
    branch, sep, original_commit = task["review_base"].rpartition("@")
    if not sep:
        raise ValueError("缺少审核前的分支记录")
    require_clean(repo, "审核期间改动了这些文件，切回会失败或丢失")
    commit = resolve_commit(repo, delivery["commit"])
    if head_branch(repo) != "detached" or resolve_commit(repo, "HEAD") != commit:
        raise ValueError("当前工作树已离开审核提交，请先恢复到原审核提交")
    if action != "accept":
        args = ("--detach", original_commit) if branch == "detached" else ("--", branch)
        git(repo, "switch", *args, mutate=True)
        return [], "", None
    main = integration_branch(repo, delivery, configured, branch)
    base = resolve_commit(repo, "refs/heads/" + main)
    tip = resolve_commit(repo, "refs/heads/" + delivery["branch"])
    if tip != commit:
        raise ValueError("任务分支已经移动，请结束审核并更新交付记录后重新审核")
    records = []
    if not is_ancestor(repo, base, tip):
        # Raises MergeConflict for real conflicts; the main checkout stays on the review commit.
        tip, resolved = rebase_task_branch(repo, delivery["branch"], main)
        note = "，自动保留 " + "、".join(resolved) + " 两边的行" if resolved else ""
        records += [f"已把 {delivery['branch']} rebase 到 {main}@{short(repo, base)}{note}",
                    f"交付：仓库 {delivery['repository']}，分支 {delivery['branch']}，提交 {short(repo, tip)}，"
                    f"基于 {main}@{short(repo, base)}"]
    message = squash_message(repo, task, base, tip)
    git(repo, "switch", "--", main, mutate=True)
    try:
        landed = squash_commit(repo, tip, message)
    except ValueError:
        git(repo, "switch", "--detach", commit, mutate=True)
        raise
    merged = short(repo, landed)
    records.append(f"合并：{main} {merged}（工作台，rebase 后压缩为 1 个提交）")
    removed, warnings = remove_task_branch(repo, delivery["branch"], tip, landed)
    return records + removed, "；".join(warnings), {"branch": main, "commit": merged}


def accept_directly(project, repo, task, configured=""):
    """审核通过 without 开始审核: squash the delivery onto the integration branch from where
    the main checkout stands. Returns (records, warning, merged) like finish_review.

    The main checkout only moves for the commit itself: when it is on another branch it is
    switched to the integration branch and back afterwards. A conflict raises MergeConflict
    before anything in the main checkout changes.
    """
    delivery = task["review_delivery"]
    require_clean(repo, "请先处理主目录中已跟踪文件的修改")
    original = head_branch(repo)
    original_commit = resolve_commit(repo, "HEAD")
    main = integration_branch(repo, delivery, configured, original)
    commit = verify_delivery(repo, delivery)
    tip = resolve_commit(repo, "refs/heads/" + delivery["branch"])
    if tip != commit:
        raise ValueError("任务分支在交付记录之后又有提交，请先更新交付记录或开始审核")
    if delivery["branch"] == main:
        raise ValueError(f"交付分支就是集成分支 {main}，无法直接审核通过，请改交付为任务分支")
    records = []
    base = resolve_commit(repo, "refs/heads/" + main)
    if not is_ancestor(repo, base, tip):
        tip, resolved = rebase_task_branch(repo, delivery["branch"], main)
        note = "，自动保留 " + "、".join(resolved) + " 两边的行" if resolved else ""
        records += [f"已把 {delivery['branch']} rebase 到 {main}@{short(repo, base)}{note}",
                    f"交付：仓库 {delivery['repository']}，分支 {delivery['branch']}，提交 {short(repo, tip)}，"
                    f"基于 {main}@{short(repo, base)}"]
    message = squash_message(repo, task, base, tip)
    if original != main:
        git(repo, "switch", "--", main, mutate=True)
    try:
        landed = squash_commit(repo, tip, message)
    finally:
        if original != main:
            args = ("--detach", original_commit) if original == "detached" else ("--", original)
            git(repo, "switch", *args, mutate=True, check=False)
    merged = short(repo, landed)
    records.append(f"合并：{main} {merged}（工作台直接审核通过，未切换审核；rebase 后压缩为 1 个提交）")
    removed, warnings = remove_task_branch(repo, delivery["branch"], tip, landed)
    if original != main:
        warnings.append(f"主目录仍在 {original}，没有切到 {main}")
    return records + removed, "；".join(warnings), {"branch": main, "commit": merged}


def after_review_switch(project, task, event, schedule=None):
    """Schedule side effects after the HTTP response has been sent."""
    if schedule is not None:
        schedule(project, task, event)
