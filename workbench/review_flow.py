"""Initialize project repositories and fill their stable and development branches."""
import os
from pathlib import Path

from workbench.review import branch_exists, git
from workbench.review_launch import read_settings, save_settings


DEFAULT_STAGE, DEFAULT_RELEASE = "dev", "main"
IGNORED = (".workbench", ".worktrees", "__pycache__", ".venv", "node_modules", ".pytest_cache")


def default_settings(project):
    settings = read_settings(project)
    root = Path(project["path"])
    updates = {}
    if (root / ".git").exists():
        if not settings.merge_branch and branch_exists(root, DEFAULT_STAGE):
            updates["merge_branch"] = DEFAULT_STAGE
        if not settings.release_branch and branch_exists(root, DEFAULT_RELEASE):
            updates["release_branch"] = DEFAULT_RELEASE
    return settings.model_copy(update=updates)


def git_setup_plan(project, initialize):
    root = Path(project["path"])
    if project.get("missing") or not root.is_dir():
        raise ValueError("项目目录不存在或无法访问")
    is_git = (root / ".git").exists()
    if initialize == is_git:
        raise ValueError("项目已有 Git 仓库" if is_git else "项目还没有 Git 仓库")
    if initialize:
        large = []
        for folder, directories, filenames in os.walk(root):
            directories[:] = [name for name in directories if name not in (*IGNORED, ".git")]
            for name in filenames:
                path = Path(folder) / name
                if not path.is_symlink() and path.stat().st_size > 50_000_000:
                    large.append(path.relative_to(root).as_posix())
        return {"initialize": True, "large": sorted(large),
                "ignore": not (root / ".gitignore").exists()}
    branches = git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads").stdout.split()
    missing = [branch for branch in ("main", "dev") if branch not in branches]
    if not missing:
        raise ValueError("main / dev 分支均已存在")
    head = git(root, "rev-parse", "HEAD").stdout.strip()
    return {"initialize": False, "missing": missing, "head": head,
            "base": "master" if "master" in branches else head,
            "dirty": bool(git(root, "status", "--porcelain").stdout.strip())}


def setup_git(project, preview):
    initialize = preview["initialize"]
    if git_setup_plan(project, initialize) != preview:
        raise ValueError("仓库状态已变化，请重新打开确认窗口")
    root = Path(project["path"])
    if initialize:
        git(root, "var", "GIT_AUTHOR_IDENT")
        git(root, "var", "GIT_COMMITTER_IDENT")
        git(root, "init", "-b", "main", mutate=True)
        if preview["ignore"]:
            with (root / ".gitignore").open("x", encoding="utf-8") as stream:
                stream.write("".join(name + "/\n" for name in IGNORED))
        excluded = [":(exclude,glob)**/" + name + "/**" for name in IGNORED]
        excluded.extend(":(exclude,literal)" + path for path in preview["large"])
        git(root, "add", "--all", "--", ".", *excluded, mutate=True)
        git(root, "commit", "--allow-empty", "-m", "🎉 init(.): 初始化: 项目-导入现有文件", mutate=True)
        git(root, "switch", "-c", "dev", mutate=True)
        switched = True
    else:
        if "main" in preview["missing"]:
            git(root, "branch", "main", preview["base"], mutate=True)
        if "dev" in preview["missing"]:
            git(root, "branch", "dev", "main", mutate=True)
        switched = not preview["dirty"] and git(root, "switch", "dev", mutate=True, check=False).returncode == 0
    settings = read_settings(project).model_copy(update={"merge_branch": "dev", "release_branch": "main"})
    save_settings(project, settings)
    return {"switched": switched}
