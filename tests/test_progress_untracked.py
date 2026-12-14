import subprocess
from pathlib import Path

from workbench.progress import progress_untracked
from workbench.tasks import executor_prompt, planner_prompt

RULE = "进度文件不纳入 Git，只在项目主目录的磁盘上"


def git(root, *args):
    subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)


def repo(root):
    root.mkdir()
    git(root, "init", "-q")
    git(root, "config", "user.email", "test@example.com")
    git(root, "config", "user.name", "test")
    (root / "README.md").write_text("x\n", encoding="utf-8")
    return root


def tracked_project(tmp_path):
    root = repo(tmp_path / "tracked")
    (root / "PROGRESS.md").write_text("# Progress Index\n", encoding="utf-8")
    git(root, "add", "README.md", "PROGRESS.md")
    git(root, "commit", "-q", "-m", "init")
    return root


def excluded_project(tmp_path, *, with_file=True):
    root = repo(tmp_path / ("excluded" if with_file else "excluded-empty"))
    git(root, "add", "README.md")
    git(root, "commit", "-q", "-m", "init")
    exclude = root / ".git" / "info" / "exclude"
    exclude.write_text(exclude.read_text(encoding="utf-8") + "/PROGRESS.md\n/progress/\n", encoding="utf-8")
    if with_file:
        (root / "PROGRESS.md").write_text("# Progress Index\n", encoding="utf-8")
        (root / "progress").mkdir()
    return root


def task(root, identifier="T261201-01"):
    return {"id": identifier, "title": "x", "project_name": root.name, "project_path": str(root)}


def test_progress_untracked_detects_each_kind_of_project(tmp_path):
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "PROGRESS.md").write_text("# Progress Index\n", encoding="utf-8")
    fresh = repo(tmp_path / "fresh")  # Git repo with no PROGRESS.md and nothing ignoring it

    assert progress_untracked(tracked_project(tmp_path)) is False
    assert progress_untracked(excluded_project(tmp_path)) is True
    assert progress_untracked(excluded_project(tmp_path, with_file=False)) is True
    assert progress_untracked(plain) is False
    assert progress_untracked(fresh) is False
    assert progress_untracked(tmp_path / "missing") is False


def test_progress_untracked_caches_and_invalidates_on_exclude_change(tmp_path, monkeypatch):
    from workbench import progress

    progress._UNTRACKED_CACHE.clear()
    root = repo(tmp_path / "cached")
    git(root, "add", "README.md")
    git(root, "commit", "-q", "-m", "init")
    calls = []
    orig_git = progress._git

    def counted_git(path, *args):
        calls.append(args)
        return orig_git(path, *args)

    monkeypatch.setattr(progress, "_git", counted_git)
    assert progress_untracked(root) is False
    first_count = len(calls)
    assert progress_untracked(root) is False
    assert len(calls) == first_count  # cache hit, zero git calls

    exclude = root / ".git" / "info" / "exclude"
    exclude.write_text(exclude.read_text(encoding="utf-8") + "/PROGRESS.md\n", encoding="utf-8")
    assert progress_untracked(root) is True
    assert len(calls) > first_count


def test_progress_untracked_is_false_when_git_fails(tmp_path, monkeypatch):
    root = excluded_project(tmp_path)

    def broken(*args, **kwargs):
        raise OSError("git missing")

    monkeypatch.setattr("workbench.progress.subprocess.run", broken)
    assert progress_untracked(root) is False


def test_executor_prompt_points_untracked_projects_at_main_folder_progress(tmp_path):
    tracked, excluded = tracked_project(tmp_path), excluded_project(tmp_path)
    plain = tmp_path / "plain"
    plain.mkdir()

    assert RULE not in executor_prompt([task(tracked)])
    assert RULE not in executor_prompt([task(plain)])
    prompt = executor_prompt([task(tracked, "T261201-01"), task(excluded, "T261201-02"),
                              task(excluded, "T261201-03")])
    assert RULE in prompt
    index, folder = str(excluded / "PROGRESS.md"), str(excluded / "progress")
    assert Path(index).is_absolute()
    assert f"  - excluded：索引 {index}，任务进度 {folder}\\<任务编号>.md" in prompt
    assert prompt.count("  - excluded：索引") == 1  # one line per project, not per task
    assert str(tracked / "PROGRESS.md") not in prompt
    assert "在任务工作树里不要新建或提交 PROGRESS.md 和 progress/" in prompt
    assert "只改自己任务的 progress/<任务编号>.md 和索引中自己的那一行" in prompt


def test_executor_prompt_unchanged_without_untracked_projects(tmp_path, monkeypatch):
    tracked = tracked_project(tmp_path)
    tasks = [task(tracked)]
    prompt = executor_prompt(tasks)
    assert "以下项目的进度文件不纳入 Git" not in prompt
    assert f"Git 项目：tracked（{tracked}）。" in prompt
    calls = []
    monkeypatch.setattr("workbench.tasks.progress_untracked", lambda path: calls.append(path) or False)
    assert executor_prompt(tasks) == prompt and calls == [str(tracked)]


def test_planner_prompt_reads_main_folder_progress_for_untracked_projects(tmp_path):
    tracked, excluded = tracked_project(tmp_path), excluded_project(tmp_path)
    projects = [{"name": "tracked", "path": str(tracked)}, {"name": "excluded", "path": str(excluded)}]
    prompt = planner_prompt(projects, [])
    assert f"excluded 的 PROGRESS.md 不纳入 Git，读主目录的 {excluded / 'PROGRESS.md'}。" in prompt
    assert "tracked 的 PROGRESS.md" not in prompt
    assert "不纳入 Git" not in planner_prompt(projects[:1], [])
