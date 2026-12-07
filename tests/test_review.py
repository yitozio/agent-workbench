import json
import subprocess
from pathlib import Path

import pytest

from workbench.tasks import change_status, parse_review_delivery


@pytest.fixture
def review_project(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    repo = root / "repo"
    repo.mkdir()

    def git(*args):
        return subprocess.check_output(["git", "-C", str(repo), *args], text=True, encoding="utf-8").strip()

    git("init", "-b", "main")
    git("config", "user.email", "review@example.test")
    git("config", "user.name", "Review Test")
    tracked = repo / "tracked.txt"
    tracked.write_text("main")
    git("add", "tracked.txt")
    git("commit", "-m", "base")
    base = git("rev-parse", "--short", "HEAD")
    checkout = root / ".worktrees" / "T261205-03"
    checkout.parent.mkdir()
    git("worktree", "add", "-b", "agent/T261205-03", str(checkout))
    (checkout / "tracked.txt").write_text("task")
    git("-C", str(checkout), "commit", "-am", "change")
    tip = git("rev-parse", "--short", "agent/T261205-03")
    tasks = root / ".workbench" / "tasks"
    tasks.mkdir(parents=True)
    delivery = f"交付：仓库 {repo}，分支 agent/T261205-03，提交 {tip}，基于 main@{base}"

    def card(identifier, record=delivery):
        (tasks / f"{identifier}.md").write_text(
            f"---\nid: {identifier}\ntitle: Review\nstatus: review\n---\n\n## 执行记录\n\n- {record}\n",
            encoding="utf-8",
        )

    card("T261205-03")
    return dict(id="project", name="Project", path=str(root)), git, card, tracked, tip, checkout, delivery


def test_checkout_merge_and_cleanup(review_project):
    project, git, card, tracked, tip, checkout, _ = review_project
    tracked.write_text("local editing")
    with pytest.raises(ValueError, match="tracked.txt"):
        change_status(project, "T261205-03", "start_review")
    git("restore", "tracked.txt")
    (tracked.parent / "untracked").touch()
    task = change_status(project, "T261205-03", "start_review")
    assert task["status"] == "reviewing"
    assert git("branch", "--show-current") == ""
    assert git("rev-parse", "--short", "HEAD") == tip
    card("T261205-04")
    with pytest.raises(ValueError, match="T261205-03 正在审核"):
        change_status(project, "T261205-04", "start_review")
    saved = change_status(project, "T261205-03", "accept")
    assert saved["status"] == "done"
    assert saved["review_base"] == ""
    assert "合并：main " in saved["sections"]["执行记录"]
    # Linear history: one squashed commit, no merge commit.
    assert len(git("show", "-s", "--format=%P").split()) == 1
    assert git("show", "-s", "--format=%s").endswith("T261205-03 Review")
    assert not checkout.exists()
    assert f"已删除分支 agent/T261205-03（原提交 {tip}，" in saved["sections"]["执行记录"]
    assert saved["review_message"].startswith("已合并到 main，提交 ")
    assert git("branch", "--list", "agent/T261205-03") == ""


def test_accept_directly_without_review(review_project):
    project, git, card, tracked, tip, checkout, _ = review_project
    tracked.write_text("local editing")
    with pytest.raises(ValueError, match="tracked.txt"):
        change_status(project, "T261205-03", "accept")
    git("restore", "tracked.txt")
    saved = change_status(project, "T261205-03", "accept")
    assert saved["status"] == "done" and saved["review_base"] == ""
    assert saved["review_message"].startswith("已直接合并到 main，提交 ")
    assert "工作台直接审核通过" in saved["sections"]["执行记录"]
    assert git("branch", "--show-current") == "main"
    assert tracked.read_text() == "task"
    assert len(git("show", "-s", "--format=%P").split()) == 1
    assert git("show", "-s", "--format=%s").endswith("T261205-03 Review")
    assert git("branch", "--list", "agent/T261205-03") == "" and not checkout.exists()


def test_accept_directly_rebases_and_returns_to_other_branch(review_project):
    project, git, _, tracked, tip, _, _ = review_project
    (tracked.parent / "other.txt").write_text("other")
    git("add", "other.txt")
    git("commit", "-m", "other")
    git("switch", "-c", "side")
    saved = change_status(project, "T261205-03", "accept")
    assert saved["status"] == "done"
    assert "已把 agent/T261205-03 rebase 到 main@" in saved["sections"]["执行记录"]
    assert "主目录仍在 side" in saved["review_warning"]
    assert git("branch", "--show-current") == "side"
    assert git("show", "main:tracked.txt") == "task" and git("show", "main:other.txt") == "other"


def test_accept_directly_conflict_and_guards(review_project):
    project, git, card, tracked, tip, checkout, _ = review_project
    tracked.write_text("conflict")
    git("commit", "-am", "conflict")
    head = git("rev-parse", "HEAD")
    conflicted = change_status(project, "T261205-03", "accept")
    assert conflicted["status"] == "review"
    assert conflicted["review_conflict_files"] == ["tracked.txt"]
    assert git("rev-parse", "HEAD") == head and git("branch", "--show-current") == "main"
    assert git("rev-parse", "--short", "agent/T261205-03") == tip
    (checkout / "more.txt").write_text("more")
    git("-C", str(checkout), "add", "more.txt")
    git("-C", str(checkout), "commit", "-m", "more")
    with pytest.raises(ValueError, match="交付记录之后又有提交"):
        change_status(project, "T261205-03", "accept")


def test_accept_directly_refused_while_another_task_is_in_review(review_project):
    project, git, card, *_ , delivery = review_project
    card("T261205-04")
    change_status(project, "T261205-04", "start_review")
    with pytest.raises(ValueError, match="T261205-04 正在审核"):
        change_status(project, "T261205-03", "accept")


def test_stop_reject_and_conflict(review_project):
    project, git, _, tracked, tip, _, _ = review_project
    tracked.write_text("conflict")
    git("commit", "-am", "conflict")
    change_status(project, "T261205-03", "start_review")
    conflicted = change_status(project, "T261205-03", "accept")
    assert conflicted["status"] == "reviewing"
    assert conflicted["review_conflict_files"] == ["tracked.txt"]
    assert git("rev-parse", "--short", "HEAD") == tip
    tracked.write_text("local edit")
    with pytest.raises(ValueError, match="tracked.txt"):
        change_status(project, "T261205-03", "stop_review")
    git("restore", "tracked.txt")
    assert change_status(project, "T261205-03", "stop_review")["status"] == "review"
    change_status(project, "T261205-03", "start_review")
    returned = change_status(project, "T261205-03", "reject", "revise")
    assert returned["status"] == "todo"
    assert "正审核 → 待规划" in returned["sections"]["审核意见"]
    assert git("branch", "--show-current") == "main"
    assert change_status(project, "T261205-03", "unreject")["status"] == "review"


def test_conflict_lists_only_code_files(review_project):
    """PROGRESS.md conflicts resolve by themselves, so the conflict list names only code files."""
    project, git, card, tracked, _, checkout, _ = review_project
    (checkout / "PROGRESS.md").write_text("task progress\n")
    git("-C", str(checkout), "add", "PROGRESS.md")
    git("-C", str(checkout), "commit", "--amend", "--no-edit")  # one commit touching both files
    tip = git("rev-parse", "--short", "agent/T261205-03")
    base = git("rev-parse", "--short", "main")
    card("T261205-03", f"交付：仓库 {git('rev-parse', '--show-toplevel')}，分支 agent/T261205-03，提交 {tip}，基于 main@{base}")
    tracked.write_text("conflict")
    (tracked.parent / "PROGRESS.md").write_text("main progress\n")
    git("add", "PROGRESS.md")
    git("commit", "-am", "conflict")
    change_status(project, "T261205-03", "start_review")
    conflicted = change_status(project, "T261205-03", "accept")
    assert conflicted["status"] == "reviewing"
    assert conflicted["review_conflict_files"] == ["tracked.txt"]


def test_delivery_parse_and_legacy(review_project):
    project, _, card, _, _, _, record = review_project
    assert parse_review_delivery(record)["branch"] == "agent/T261205-03"
    assert parse_review_delivery(record + "。")["base_commit"] == record.rsplit("@", 1)[1]
    assert parse_review_delivery(record + "\n- " + record.replace("main@", "dev@"))["base_branch"] == "dev"
    invalid = "交付：仓库 repo，分支 agent/example，提交 abc1234，基于 main@abc1234"
    assert parse_review_delivery(record + "\n" + invalid) is None
    legacy = "验收：分支 main，提交 abc1234，目录 relative，原分支 main"
    assert parse_review_delivery(legacy) is None
    card("T261205-04", legacy)
    assert change_status(project, "T261205-04", "accept")["status"] == "done"


def test_review_without_delivery_skips_checkout(review_project):
    project, git, card, _, tip, _, _ = review_project
    head = git("rev-parse", "HEAD")
    events = []
    card("T261205-05", "验收：分支 main，提交 abc1234，目录 relative，原分支 main")
    started = change_status(project, "T261205-05", "start_review",
                            schedule_review=lambda _p, task, event: events.append((task["id"], event)))
    assert started["status"] == "reviewing" and started["review_base"] == ""
    assert git("rev-parse", "HEAD") == head
    # A legacy review does not block a code review in the same repository.
    assert change_status(project, "T261205-03", "start_review")["status"] == "reviewing"
    assert change_status(project, "T261205-03", "stop_review")["status"] == "review"
    assert change_status(project, "T261205-05", "stop_review")["status"] == "review"
    change_status(project, "T261205-05", "start_review")
    assert change_status(project, "T261205-05", "accept")["status"] == "done"
    assert git("rev-parse", "HEAD") == head
    assert events == [("T261205-05", "start")]
    card("T261205-06", "交付：仓库 relative，分支 x，提交 abc1234，基于 main@abc1234")
    broken = change_status(project, "T261205-06", "start_review")
    assert broken["status"] == "reviewing" and broken["review_warning"] == "交付记录格式无效，未切换代码"
    assert change_status(project, "T261205-06", "accept")["status"] == "done"


def test_start_review_rebases_onto_integration_branch(review_project):
    """Review sees the integration branch plus the task, i.e. what 审核通过 will land."""
    project, git, _, tracked, tip, _, _ = review_project
    (tracked.parent / "other.txt").write_text("main moved")
    git("add", "other.txt")
    git("commit", "-m", "main moved")
    moved = git("rev-parse", "--short", "main")
    started = change_status(project, "T261205-03", "start_review")
    assert started["status"] == "reviewing" and not started["review_conflict_files"]
    head = git("rev-parse", "--short", "HEAD")
    assert head != tip and git("rev-parse", "--short", "HEAD~1") == moved
    assert started["review_delivery"]["commit"] == head
    assert started["review_message"].startswith(f"开始审核前已把 agent/T261205-03 rebase 到 main@{moved}")
    assert (tracked.parent / "other.txt").exists() and tracked.read_text() == "task"
    saved = change_status(project, "T261205-03", "accept")
    assert saved["status"] == "done" and len(git("show", "-s", "--format=%P").split()) == 1


def test_start_review_with_conflict_reviews_original(review_project):
    project, git, _, tracked, tip, _, _ = review_project
    tracked.write_text("conflict")
    git("commit", "-am", "conflict")
    started = change_status(project, "T261205-03", "start_review")
    assert started["status"] == "reviewing"
    assert started["review_conflict_files"] == ["tracked.txt"]
    assert "退回解决冲突" in started["review_warning"]
    assert git("rev-parse", "--short", "HEAD") == tip
    assert change_status(project, "T261205-03", "stop_review")["review_conflict_files"] == []


def staged_project(review_project):
    """feat collects approved tasks; dev is published from it."""
    project, git, *_ = review_project
    git("branch", "feat")
    git("branch", "dev")
    settings = Path(project["path"]) / ".workbench" / "review.json"
    settings.write_text(json.dumps({"merge_branch": "feat", "release_branch": "dev"}), encoding="utf-8")
    return project, git


def test_release_fast_forwards_dev_to_feat(review_project):
    from workbench.release import plan, run

    project, git = staged_project(review_project)
    change_status(project, "T261205-03", "start_review")
    with pytest.raises(ValueError, match="T261205-03 正在审核"):
        run(project)
    assert plan(project)["blocked"]
    accepted = change_status(project, "T261205-03", "accept")
    assert accepted["review_message"].startswith("已合并到 feat")
    assert git("rev-parse", "dev") == git("rev-parse", "main")  # dev untouched until 发布
    preview = plan(project)
    assert [entry["subject"] for entry in preview["commits"]] == [git("log", "-1", "--format=%s", "feat")]
    assert preview["behind"] == [] and preview["blocked"] == ""
    result = run(project)
    assert git("rev-parse", "dev") == git("rev-parse", "feat")
    assert result["message"].startswith("已发布 1 个提交到 dev") and result["commits"] == []
    assert run(project)["message"] == "dev 已经和 feat 一致，没有要发布的提交"


def test_release_rebases_feat_when_dev_moved(review_project):
    from workbench.release import run

    project, git = staged_project(review_project)
    change_status(project, "T261205-03", "start_review")
    change_status(project, "T261205-03", "accept")
    assert git("branch", "--show-current") == "feat"
    git("switch", "dev")
    (Path(git("rev-parse", "--show-toplevel")) / "hotfix.txt").write_text("hotfix")
    git("add", "hotfix.txt")
    git("commit", "-m", "hotfix on dev")
    hotfix = git("rev-parse", "dev")
    git("switch", "feat")
    result = run(project)
    assert "先把 feat rebase 到 dev" in result["message"]
    assert git("rev-parse", "dev") == git("rev-parse", "feat")
    assert git("rev-parse", "dev~1") == hotfix
    assert git("rev-list", "--merges", "dev") == ""


def test_release_needs_both_branches(review_project):
    from workbench.release import plan

    project, *_ = review_project
    with pytest.raises(ValueError, match="发布到"):
        plan(project)


class BoardRegistry:
    def __init__(self, project):
        self.project = {**project, "missing": False, "status": "active"}

    def projects(self, status):
        return [self.project]

    def todos(self):
        return []


def board_release(project):
    from workbench.projects import board

    return board(BoardRegistry(project))[0]["release"]


def test_board_card_counts_commits_waiting_for_release(review_project):
    project, git = staged_project(review_project)
    assert board_release(project) == {"stage": "feat", "target": "dev", "pending": 0, "behind": 0,
                                      "blocked": ""}
    change_status(project, "T261205-03", "start_review")
    assert "T261205-03 正在审核" in board_release(project)["blocked"]
    change_status(project, "T261205-03", "accept")
    assert board_release(project)["pending"] == 1
    from workbench.release import run

    run(project)
    assert board_release(project)["pending"] == 0


def test_board_card_release_is_null_without_two_branches(review_project):
    project, git, *_ = review_project
    assert board_release(project) is None  # 未配置
    settings = Path(project["path"]) / ".workbench" / "review.json"
    settings.write_text(json.dumps({"merge_branch": "feat", "release_branch": "dev"}), encoding="utf-8")
    git("branch", "feat")
    assert board_release(project) is None  # dev 分支不存在
    settings.write_text("{not json", encoding="utf-8")
    assert board_release(project) is None  # 设置无效
