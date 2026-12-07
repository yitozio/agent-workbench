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


def test_review_actions_are_labels(review_project):
    """开始审核 / 结束审核 / 退回 never touch Git: no checkout switch, no rebase, no commit."""
    project, git, _, tracked, tip, checkout, _ = review_project
    tracked.write_text("local edit")
    head = git("rev-parse", "HEAD")
    assert change_status(project, "T261205-03", "start_review")["status"] == "reviewing"
    assert change_status(project, "T261205-03", "stop_review")["status"] == "review"
    change_status(project, "T261205-03", "start_review")
    returned = change_status(project, "T261205-03", "reject", "revise")
    assert returned["status"] == "todo"
    assert "正审核 → 待规划" in returned["sections"]["审核意见"]
    assert change_status(project, "T261205-03", "unreject")["status"] == "review"
    assert git("branch", "--show-current") == "main" and git("rev-parse", "HEAD") == head
    assert git("rev-parse", "--short", "agent/T261205-03") == tip and checkout.exists()
    assert tracked.read_text() == "local edit"


def test_accept_delivered_task_only_labels_and_cleans_up(review_project):
    project, git, _, tracked, tip, checkout, _ = review_project
    git("merge", "--ff-only", "agent/T261205-03")  # the executor fast-forwarded main
    head = git("rev-parse", "HEAD")
    tracked.write_text("local edit")  # uncommitted work in the main checkout does not matter
    saved = change_status(project, "T261205-03", "accept")
    assert saved["status"] == "done"
    assert saved["review_message"] == f"审核通过，main@{tip}"
    assert git("rev-parse", "HEAD") == head and git("branch", "--show-current") == "main"
    assert tracked.read_text() == "local edit"
    assert not checkout.exists() and git("branch", "--list", "agent/T261205-03") == ""
    assert f"已删除分支 agent/T261205-03（原提交 {tip}，" in saved["sections"]["执行记录"]


def test_accept_fast_forwards_a_delivery_not_yet_on_main(review_project):
    project, git, card, tracked, tip, checkout, _ = review_project
    saved = change_status(project, "T261205-03", "accept")
    assert saved["status"] == "done"
    assert git("rev-parse", "--short", "HEAD") == tip and git("branch", "--show-current") == "main"
    assert len(git("show", "-s", "--format=%P").split()) == 1  # no merge or squash commit
    assert tracked.read_text() == "task"
    assert f"已把 main 快进到 {tip}" in saved["sections"]["执行记录"]
    assert not checkout.exists()


def test_accept_fast_forwards_main_that_is_not_checked_out(review_project):
    project, git, card, tracked, tip, checkout, _ = review_project
    git("switch", "-c", "other")
    assert change_status(project, "T261205-03", "accept")["status"] == "done"
    assert git("branch", "--show-current") == "other" and tracked.read_text() == "main"
    assert git("rev-parse", "--short", "main") == tip


def test_accept_refuses_when_main_moved_on(review_project):
    project, git, card, tracked, tip, checkout, _ = review_project
    tracked.write_text("conflict")
    git("commit", "-am", "conflict")
    head = git("rev-parse", "HEAD")
    with pytest.raises(ValueError, match="不能快进"):
        change_status(project, "T261205-03", "accept")
    assert git("rev-parse", "HEAD") == head
    assert git("rev-parse", "--short", "agent/T261205-03") == tip and checkout.exists()
    tasks = Path(project["path"]) / ".workbench" / "tasks" / "T261205-03.md"
    assert "status: review\n" in tasks.read_text(encoding="utf-8")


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
    assert broken["status"] == "reviewing"
    with pytest.raises(ValueError, match="交付记录格式无效"):
        change_status(project, "T261205-06", "accept")


def staged_project(review_project):
    """feat collects approved tasks; dev is published from it."""
    project, git, *_ = review_project
    git("branch", "feat")
    git("branch", "dev")
    settings = Path(project["path"]) / ".workbench" / "review.json"
    settings.write_text(json.dumps({"merge_branch": "feat", "release_branch": "dev"}), encoding="utf-8")
    return project, git


class BoardRegistry:
    def __init__(self, project):
        self.project = {**project, "missing": False, "status": "active"}

    def projects(self, status):
        return [self.project]

    def todos(self):
        return []


def test_board_card_has_no_release_count(review_project):
    """The workbench no longer counts commits awaiting release (no 「待发布 N」)."""
    from workbench.projects import board

    project, git = staged_project(review_project)
    git("switch", "feat")
    change_status(project, "T261205-03", "accept")
    assert "release" not in board(BoardRegistry(project))[0]


def test_release_operation_is_unavailable(tmp_path):
    from fastapi.testclient import TestClient
    from web.app import create_app

    source = tmp_path / "source"
    (source / "example").mkdir(parents=True)
    home = tmp_path / "app"
    home.mkdir()
    (home / "config.json").write_text(json.dumps({"project_sources": [{"path": str(source)}]}))
    client = TestClient(create_app(home=home))
    project = next(item for item in client.get("/api/projects").json()["projects"] if item["name"] == "example")
    endpoint = f"/api/projects/{project['id']}/release"
    assert client.get(endpoint).status_code in {404, 405}
    assert client.post(endpoint).status_code in {404, 405}


def test_accept_after_executor_removed_branch(review_project):
    """Executors fast-forward and delete their branch and worktree at delivery; 审核通过 only labels."""
    project, git, card, tracked, tip, checkout, _ = review_project
    git("merge", "--ff-only", "agent/T261205-03")
    git("worktree", "remove", str(checkout))
    git("branch", "-d", "agent/T261205-03")
    head = git("rev-parse", "HEAD")
    saved = change_status(project, "T261205-03", "accept")
    assert saved["status"] == "done" and saved["review_message"] == f"审核通过，main@{tip}"
    assert git("rev-parse", "HEAD") == head and git("branch", "--show-current") == "main"
