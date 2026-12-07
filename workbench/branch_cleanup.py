"""清理已合并分支: delete merged task branches and their worktrees without forcing anything.

``git worktree remove`` never gets ``--force``, so worktrees with uncommitted changes always
survive. Branches go with ``git branch -d``; a branch the workbench squash-merged (its commits
are not on the integration branch) goes with ``-D`` only after its squash commit is found and
has exactly the branch's content. Before deleting, every branch's full hash goes to
``.workbench/branch-cleanup-<YYMMDD-HHMM>.txt`` in the project so ``git branch <name> <hash>``
can bring it back. Leftover task folders under ``.worktrees`` that are no longer worktrees go
to the Recycle Bin (Windows only; elsewhere they are only listed).
"""

from datetime import datetime
from pathlib import Path

from core.models import CHINA
from workbench import tasks as T
from workbench.review import drop_worktree, git, head_branch

PROTECTED = {"public/main"}


def repositories(project, tasks=None):
    """The project's own repository, or the repositories its task deliveries name."""
    root = Path(project["path"]).resolve()
    found = []
    if (root / ".git").exists():
        found.append(root)
    for task in T.list_tasks(project) if tasks is None else tasks:
        delivery = task["review_delivery"]
        if not delivery:
            continue
        repo = Path(delivery["repository"]).resolve()
        if repo.is_relative_to(root) and (repo / ".git").exists() and repo not in found:
            found.append(repo)
    return found


def worktrees(repo):
    """Registered worktrees as dicts {path, head, branch}; the main checkout comes first."""
    result, current = [], None
    for line in git(repo, "worktree", "list", "--porcelain").stdout.splitlines():
        if line.startswith("worktree "):
            current = {"path": Path(line.removeprefix("worktree ")), "head": "", "branch": ""}
            result.append(current)
        elif current is not None and line.startswith("HEAD "):
            current["head"] = line.removeprefix("HEAD ")
        elif current is not None and line.startswith("branch refs/heads/"):
            current["branch"] = line.removeprefix("branch refs/heads/")
    return result


def squash_commit_of(repo, integration, branch, head):
    """The integration commit the workbench squashed ``branch`` into, if its content still
    equals the branch head (the squash message names 「分支 <branch>@<short hash>」)."""
    found = git(repo, "log", "--format=%H", "--fixed-strings", f"--grep=分支 {branch}@",
                "refs/heads/" + integration, check=False).stdout.split()
    for commit in found:
        if not git(repo, "diff", "--quiet", commit, head, check=False).returncode:
            return commit
    return None


def finished_tasks(project):
    return {task["id"] for task in T.list_tasks(project) if task["status"] in T.FINISHED}


def recycle(path):
    """Move a folder to the Recycle Bin. Returns an error message, or "" when it worked."""
    import os

    if os.name != "nt":
        return "只在 Windows 上移到回收站，其他系统请手动删除"
    import ctypes
    from ctypes import wintypes

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT), ("pFrom", wintypes.LPCWSTR),
                    ("pTo", wintypes.LPCWSTR), ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL),
                    ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wintypes.LPCWSTR)]

    FO_DELETE, FOF_SILENT, FOF_NOCONFIRMATION, FOF_ALLOWUNDO, FOF_NOERRORUI = 3, 0x4, 0x10, 0x40, 0x400
    operation = SHFILEOPSTRUCTW(wFunc=FO_DELETE, pFrom=str(Path(path).resolve()) + "\0",
                                fFlags=FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI)
    code = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(operation))
    if code or operation.fAnyOperationsAborted or Path(path).exists():
        return f"移到回收站失败（代码 {code}），可能被其他程序占用"
    return ""


def integration_of(project, repo):
    configured = T.merge_target(project)
    if configured and not git(repo, "rev-parse", "--verify", "--quiet", "refs/heads/" + configured,
                              check=False).returncode:
        return configured
    return head_branch(repo)


def release_of(project):
    from workbench.review_launch import read_settings  # review_launch imports projects, which imports tasks

    try:
        return read_settings(project).release_branch
    except (ValueError, OSError):
        return ""


def pending_branches(project, repo):
    """Branches still needed by tasks that are not 已完成 or 已放弃, with the reason."""
    reasons = {}
    for task in T.list_tasks(project):
        if task["status"] in T.FINISHED:
            continue
        label = f"任务 {task['id']} 状态为{T.STATUSES.get(task['status'], task['status'])}"
        reasons.setdefault(f"agent/{task['id']}", label)
        delivery = task["review_delivery"]
        if delivery and Path(delivery["repository"]).resolve() == repo:
            reasons.setdefault(delivery["branch"], label)
            reasons.setdefault(delivery["base_branch"], f"{label}，交付基于这个分支")
    return reasons


def plan(project):
    """What a cleanup would do, without changing anything."""
    root = Path(project["path"]).resolve()
    result = {"repositories": [], "stray": []}
    registered = set()
    finished = finished_tasks(project)
    release = release_of(project)
    for repo in repositories(project):
        git(repo, "worktree", "prune", mutate=True)
        trees = worktrees(repo)
        registered |= {Path(tree["path"]).resolve() for tree in trees}
        main_tree = trees[0]
        integration = integration_of(project, repo)
        merged = set(git(repo, "branch", "--format=%(refname:short)", "--merged",
                         "refs/heads/" + integration).stdout.split())
        heads = dict(line.split(" ", 1)[::-1] for line in git(
            repo, "for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads").stdout.splitlines())
        pending = pending_branches(project, repo)
        squashed = {}
        checked_out = {tree["branch"]: tree for tree in trees[1:] if tree["branch"]}
        delete, keep = [], []
        for branch in sorted(heads):
            reason = None
            if branch == integration:
                reason = "集成分支"
            elif branch == main_tree["branch"]:
                reason = "主目录当前检出的分支"
            elif release and branch == release:
                reason = "发布分支（审核设置「发布到」）"
            elif branch in PROTECTED:
                reason = "对外发布分支"
            elif branch.startswith("review/"):
                reason = "组合审核临时分支"
            elif not branch.startswith("agent/"):
                reason = "不是 agent/* 任务分支，不自动清理"
            elif branch in pending:
                reason = pending[branch]
            elif branch not in merged:
                squashed[branch] = squash_commit_of(repo, integration, branch, heads[branch])
                if not squashed[branch]:
                    reason = f"未合并进 {integration}"
            if reason:
                keep.append({"branch": branch, "commit": heads[branch][:7], "reason": reason})
                continue
            tree = checked_out.get(branch)
            delete.append({"branch": branch, "commit": heads[branch][:7], "hash": heads[branch],
                           "worktree": str(tree["path"]) if tree else "",
                           "squashed": (squashed.get(branch) or "")[:7]})
        # Worktrees under .worktrees that are not on an agent/* branch: detached ones whose commit
        # is already merged, and any whose task is finished (detached or on another branch such as
        # codex/*). Only the worktree goes (without --force); a non-agent branch itself stays.
        detached = []
        for tree in trees[1:]:
            if ".worktrees" not in Path(tree["path"]).parts or tree["branch"].startswith("agent/"):
                continue
            name = Path(tree["path"]).name
            if f"agent/{name}" in pending and name not in finished:
                continue
            item = {"worktree": str(tree["path"]), "commit": tree["head"][:7], "branch": tree["branch"]}
            if name in finished:
                item["reason"] = f"任务 {name} 已结束" + (f"，分支 {tree['branch']} 保留" if tree["branch"] else "")
                detached.append(item)
            elif not tree["branch"] and (
                    not git(repo, "merge-base", "--is-ancestor", tree["head"], "refs/heads/" + integration,
                            check=False).returncode or squash_commit_of(repo, integration, f"agent/{name}", tree["head"])):
                item["reason"] = f"提交已在 {integration} 中"
                detached.append(item)
        result["repositories"].append({"repository": str(repo), "integration": integration,
                                       "delete": delete, "keep": keep, "detached": detached})
    result["leftovers"] = []
    for folder in sorted({root / ".worktrees", *(Path(entry["repository"]) / ".worktrees"
                                                 for entry in result["repositories"])}):
        if not folder.is_dir():
            continue
        for path in sorted(folder.iterdir()):
            if not path.is_dir() or path.resolve() in registered:
                continue
            # A task folder git already gave up (no .git inside) whose task is finished: what is
            # left after a worktree removal that could not delete the folder.
            if path.name in finished and not (path / ".git").exists():
                result["leftovers"].append(str(path))
            else:
                result["stray"].append(str(path))
    return result


def run(project):
    """Delete what ``plan`` lists. Returns the plan with what happened."""
    result = plan(project)
    root = Path(project["path"]).resolve()
    backup = root / ".workbench" / f"branch-cleanup-{datetime.now(CHINA).strftime('%y%m%d-%H%M')}.txt"
    lines = [f"{item['branch']} {item['hash']}" for entry in result["repositories"] for item in entry["delete"]]
    if lines:
        backup.parent.mkdir(exist_ok=True)
        with backup.open("a", encoding="utf-8") as stream:
            stream.write("\n".join(lines) + "\n")
    deleted, kept_trees = [], []
    for entry in result["repositories"]:
        repo = Path(entry["repository"])
        for item in entry["detached"]:
            state, message = drop_worktree(repo, item["worktree"])
            item["removed"] = state == "removed"
            if state != "removed":
                kept_trees.append({"worktree": item["worktree"], "reason": message})
        for item in entry["delete"]:
            if item["worktree"]:
                state, message = drop_worktree(repo, item["worktree"])
                if state != "removed":
                    kept_trees.append({"worktree": item["worktree"], "reason": message})
                if state == "dirty":
                    entry["keep"].append({"branch": item["branch"], "commit": item["commit"],
                                          "reason": "工作树有未提交的修改，已保留"})
                    item["deleted"] = False
                    continue
            # A squash-merged branch is never an ancestor, so -d would refuse it; plan() only
            # lists it after checking its squash commit has exactly the branch's content.
            flag = "-D" if item["squashed"] else "-d"
            removed = git(repo, "branch", flag, "--", item["branch"], mutate=True, check=False)
            item["deleted"] = not removed.returncode
            if removed.returncode:
                # -d only accepts branches merged into the checked-out branch (or their upstream).
                entry["keep"].append({"branch": item["branch"], "commit": item["commit"],
                                      "reason": "git branch -d 拒绝删除（主目录需检出集成分支）："
                                                + removed.stderr.strip()})
            else:
                deleted.append(item["branch"])
        entry["delete"] = [item for item in entry["delete"] if item.get("deleted")]
        git(repo, "worktree", "prune", mutate=True, check=False)
    recycled = []
    for path in result["leftovers"]:
        error = recycle(path)
        if error:
            kept_trees.append({"worktree": path, "reason": error})
        else:
            recycled.append(path)
    result.update(deleted=deleted, kept_worktrees=kept_trees, recycled=recycled,
                  backup=str(backup) if lines else "")
    return result
