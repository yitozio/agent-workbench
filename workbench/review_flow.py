"""审核流程总览: where every registered project stands with the task review flow, and enabling it.

The flow: tasks are done on ``agent/<id>`` branches in ``.worktrees/<id>``; accepting squashes
them onto the staging branch (「审核通过后合并到」, usually feat); 「发布…」 fast-forwards the
release branch (「发布到」, usually dev). Enabling only creates the missing branches (never moves
an existing one, never checks anything out) and fills the two review settings.
"""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from workbench import branch_cleanup, release
from workbench import tasks as T
from workbench.review import branch_exists, git, short
from workbench.review_launch import config_path, read_settings, save_settings, validate

DEFAULT_STAGE, DEFAULT_RELEASE = "feat", "dev"
NOT_GIT = "非 Git，审核时原地查看"


def repository(project, tasks=None):
    found = branch_cleanup.repositories(project, tasks)
    return found[0] if found else None


def local_branches(repo):
    return git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").stdout.split()


def current_branch(repo):
    return git(repo, "branch", "--show-current").stdout.strip()


def dirty(repo):
    return bool(git(repo, "status", "--porcelain", "-uno").stdout.strip())


def finished_with_leftovers(project, repo, tasks, branches, trees):
    """Finished (done/closed) tasks that still have an agent/<id> branch or a .worktrees/<id> folder."""
    folders = {Path(tree["path"]).name for tree in trees[1:] if ".worktrees" in Path(tree["path"]).parts}
    root = Path(project["path"]).resolve()
    ids = []
    for task in tasks:
        if task["status"] not in T.FINISHED:
            continue
        if f"agent/{task['id']}" in branches or task["id"] in folders or (root / ".worktrees" / task["id"]).is_dir():
            ids.append(task["id"])
    return ids


def overview_row(project):
    row = {"id": project["id"], "name": project["name"], "path": project["path"], "status": project["status"],
           "missing": bool(project.get("missing")), "git": False, "note": "", "error": ""}
    if row["missing"]:
        row["error"] = "目录不存在或无法访问"
        return row
    try:
        tasks = T.list_tasks(project)
        repo = repository(project, tasks)
        if repo is None:
            row["note"] = NOT_GIT
            return row
        settings = read_settings(project)
        branches = local_branches(repo)
        trees = branch_cleanup.worktrees(repo)
        stage, target = settings.merge_branch, settings.release_branch
        pending = release.summary(project, tasks)
        cleanup = branch_cleanup.plan(project)
        row.update(
            git=True, repository=str(repo), branch=current_branch(repo) or "（分离 HEAD）", dirty=dirty(repo),
            merge_branch=stage, merge_exists=bool(stage) and stage in branches,
            release_branch=target, release_exists=bool(target) and target in branches,
            pending=pending["pending"] if pending else None, behind=pending["behind"] if pending else None,
            branches=len(branches), worktrees=len(trees) - 1,
            cleanable=sum(len(entry["delete"]) + len(entry["detached"]) for entry in cleanup["repositories"])
            + len(cleanup["leftovers"]),
            finished_leftovers=finished_with_leftovers(project, repo, tasks, set(branches), trees),
            enabled=bool(stage and target) and stage in branches and target in branches,
        )
    except Exception as error:  # one unreadable project must not break the table
        row["error"] = str(error) or type(error).__name__
    return row


def overview(projects):
    with ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(overview_row, projects))


def enable_plan(project, base="", stage=DEFAULT_STAGE, target=DEFAULT_RELEASE):
    """Preview of 启用: which branches exist, which would be created from ``base``, new settings."""
    repo = repository(project)
    if repo is None:
        raise ValueError(NOT_GIT)
    stage, target = (stage or "").strip(), (target or "").strip()
    if not stage or not target:
        raise ValueError("「审核通过后合并到」和「发布到」都要填写")
    settings = read_settings(project)
    validate(Path(project["path"]).resolve(),
             settings.model_copy(update={"merge_branch": stage, "release_branch": target}))
    branches = local_branches(repo)
    if not branches:
        raise ValueError("仓库还没有任何提交，先提交一次再启用")
    head = current_branch(repo)
    base = (base or "").strip() or (head if head in branches else "")
    if not base:
        base = stage if stage in branches else branches[0]
    if base not in branches:
        raise ValueError(f"起点分支 {base} 不存在")
    base_commit = short(repo, "refs/heads/" + base)
    steps = []
    for name in (stage, target):
        if name in branches:
            steps.append({"branch": name, "exists": True, "commit": short(repo, "refs/heads/" + name)})
        else:
            steps.append({"branch": name, "exists": False, "commit": base_commit, "from": base})
    return {"repository": str(repo), "current": head or "（分离 HEAD）", "branches": branches,
            "base": base, "base_commit": base_commit, "steps": steps,
            "settings": {"merge_branch": stage, "release_branch": target},
            "previous": {"merge_branch": settings.merge_branch, "release_branch": settings.release_branch}}


def enable(project, base="", stage=DEFAULT_STAGE, target=DEFAULT_RELEASE):
    """Create the missing staging/release branches from ``base`` and save the two settings."""
    preview = enable_plan(project, base, stage, target)
    repo = Path(preview["repository"])
    created = []
    for step in preview["steps"]:
        if step["exists"] or branch_exists(repo, step["branch"]):
            continue
        git(repo, "branch", "--no-track", "--end-of-options", step["branch"], "refs/heads/" + step["from"],
            mutate=True)
        created.append(f"{step['branch']}（{short(repo, 'refs/heads/' + step['branch'])}，从 {step['from']}）")
    settings = read_settings(project).model_copy(update=preview["settings"])
    save_settings(project, settings)
    stage, target = preview["settings"]["merge_branch"], preview["settings"]["release_branch"]
    message = (f"已建 {'、'.join(created)}；" if created else "分支都已存在，没有新建；") + \
        f"审核通过后合并到 {stage}，发布到 {target}"
    return {**preview, "created": created, "message": message}


def default_settings(project):
    """Review settings to show: a project without review.json whose repository already has both
    feat and dev gets them pre-filled (still unsaved)."""
    settings = read_settings(project)
    root = Path(project["path"]).resolve()
    try:
        if config_path(root).exists():
            return settings
        repo = repository(project)
        if repo and branch_exists(repo, DEFAULT_STAGE) and branch_exists(repo, DEFAULT_RELEASE):
            return settings.model_copy(update={"merge_branch": DEFAULT_STAGE, "release_branch": DEFAULT_RELEASE})
    except (ValueError, OSError):
        pass
    return settings
