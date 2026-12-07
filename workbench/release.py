"""发布到 dev: move the release branch (dev) up to the staging branch (feat).

Approved tasks land on the staging branch one squashed commit each (审核设置「审核通过后合并到」);
after testing them together, 「发布到 dev」 makes the release branch (「发布到」) catch up. dev only
ever fast-forwards, so it stays linear and never gets merge commits. If dev gained commits feat
lacks, feat is first rebased onto dev (PROGRESS.md conflicts keep both sides; code conflicts stop).
"""

from pathlib import Path

from workbench import tasks as T
from workbench.branch_cleanup import repositories, worktrees
from workbench.review import (MergeConflict, branch_exists, git, rebase_task_branch, require_clean,
                              resolve_commit, short)
from workbench.review_launch import read_settings


def branches(project, tasks=None):
    settings = read_settings(project)
    stage, target = settings.merge_branch, settings.release_branch
    if not stage or not target:
        raise ValueError("先在审核设置中填写「审核通过后合并到」（例如 feat）和「发布到」（例如 dev）")
    for repo in repositories(project, tasks):
        if branch_exists(repo, stage) and branch_exists(repo, target):
            return repo, stage, target
    raise ValueError(f"没有同时包含 {stage} 和 {target} 分支的仓库")


def reviewing(project, repo, tasks=None):
    return [task["id"] for task in (T.list_tasks(project) if tasks is None else tasks)
            if task["status"] == "reviewing" and task["review_delivery"]
            and Path(task["review_delivery"]["repository"]).resolve() == repo]


def blocked_message(ids):
    return f"{'、'.join(ids)} 正在审核，先结束或完成审核" if ids else ""


def count(repo, revisions):
    return int(git(repo, "rev-list", "--count", revisions).stdout.strip() or 0)


def summary(project, tasks):
    """Board badge data: commit counts only (no log), reusing the board's task list.

    None when the project is not set up for two-level branches, or the settings or
    branches cannot be read; the board must never fail because of this.
    """
    try:
        settings = read_settings(project)
        if not settings.merge_branch or not settings.release_branch:
            return None
        repo, stage, target = branches(project, tasks)
        return {"stage": stage, "target": target,
                "pending": count(repo, f"refs/heads/{target}..refs/heads/{stage}"),
                "behind": count(repo, f"refs/heads/{stage}..refs/heads/{target}"),
                "blocked": blocked_message(reviewing(project, repo, tasks))}
    except (ValueError, OSError):
        return None


def log(repo, revisions):
    lines = git(repo, "log", "--reverse", "--format=%h%x09%s", revisions).stdout.splitlines()
    return [dict(zip(("commit", "subject"), line.split("\t", 1))) for line in lines if line]


def plan(project):
    repo, stage, target = branches(project)
    blocked = reviewing(project, repo)
    return {"repository": str(repo), "stage": stage, "target": target,
            "commits": log(repo, f"refs/heads/{target}..refs/heads/{stage}"),
            "behind": log(repo, f"refs/heads/{stage}..refs/heads/{target}"),
            "blocked": blocked_message(blocked)}


def checkout_of(repo, branch):
    return next((entry["path"] for entry in worktrees(repo) if entry["branch"] == branch), None)


def run(project):
    preview = plan(project)
    if preview["blocked"]:
        raise ValueError(preview["blocked"])
    repo, stage, target = Path(preview["repository"]), preview["stage"], preview["target"]
    records = []
    if preview["behind"]:
        try:
            rebase_task_branch(repo, stage, target)
        except MergeConflict as conflict:
            raise ValueError(f"{target} 有 {stage} 没有的提交，把 {stage} rebase 到 {target} 时冲突："
                             + "、".join(conflict.files) + "。请手动解决后再发布") from None
        records.append(f"先把 {stage} rebase 到 {target}（{target} 有 {len(preview['behind'])} 个 {stage} 没有的提交）")
    before = resolve_commit(repo, "refs/heads/" + target)
    tip = resolve_commit(repo, "refs/heads/" + stage)
    if before == tip:
        return {**plan(project), "released": [], "message": f"{target} 已经和 {stage} 一致，没有要发布的提交"}
    checkout = checkout_of(repo, target)
    if checkout is not None:
        require_clean(checkout, f"{target} 所在的工作树 {checkout} 有未提交的修改")
        git(checkout, "merge", "--ff-only", "refs/heads/" + stage, mutate=True)
    else:
        git(repo, "update-ref", "refs/heads/" + target, tip, before, mutate=True)
    released = log(repo, f"{before}..{tip}")
    message = f"已发布 {len(released)} 个提交到 {target}（快进到 {short(repo, tip)}，原 {short(repo, before)}）"
    return {**plan(project), "released": released, "message": "；".join([*records, message])}
