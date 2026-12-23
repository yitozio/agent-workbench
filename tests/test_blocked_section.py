import re
from pathlib import Path

import pytest

from workbench.tasks import change_status, create_task, executor_prompt, planner_prompt, read_task


@pytest.mark.parametrize(("action", "label"), [
    ("approve", "重新批准"), ("reject", "退回"), ("close", "放弃"),
    ("dispatch", "标为已派发"), ("mark_review", "标为待审核"), ("mark_done", "标为已完成"),
])
def test_block_section_is_archived_by_actions_and_board_drops(tmp_path, action, label):
    task = create_task({"path": tmp_path}, "阻塞测试")
    path = Path(task["file"])
    assert task["sections"]["阻塞"] == ""
    block = "- 原因：等待授权。\n- 需要你做：\n  1. 点连接。\n- 完成后：重新批准。"
    text = path.read_text(encoding="utf-8").replace("status: draft", "status: blocked")
    text = text.replace("## 执行记录", f"## 阻塞\n\n{block}\n\n## 执行记录\n\n- 已尝试连接。")
    path.write_text(text, encoding="utf-8")
    assert read_task(path)["sections"]["阻塞"] == block
    saved = change_status({"path": tmp_path}, task["id"], action, "审核反馈")
    assert "## 阻塞" not in path.read_text(encoding="utf-8")
    assert saved["sections"]["执行记录"].startswith("- 已尝试连接。")
    assert f"已解除阻塞（{label}）" in saved["sections"]["执行记录"]
    assert all(line in saved["sections"]["执行记录"] for line in block.splitlines())
    assert "审核反馈" in saved["sections"]["审核意见"]
    if action == "dispatch":
        assert saved["status"] == "queued" and saved["dispatched"]
        assert "dispatch · blocked → queued" in path.read_text(encoding="utf-8")


def test_block_prompts_and_nonblocked_transition(tmp_path):
    task = create_task({"path": tmp_path}, "普通任务")
    saved = change_status({"path": tmp_path}, task["id"], "approve")
    assert saved["sections"]["执行记录"] == ""
    assert "## 阻塞" not in Path(task["file"]).read_text(encoding="utf-8")
    execution = executor_prompt([])
    unattended = execution.split("无人值守执行：", 1)[1].split("\n\n", 1)[0]
    for requirement in ("不要中途提问或等待确认", "假设：…", "其他可行方法", "先完成可独立完成的部分"):
        assert requirement in unattended
    for condition in (
        "需要用户本人操作",
        "本机没有且需要用户提供",
        "不可撤销或越权",
        "会改变任务目标本身",
        "除以上情况外不要标为 blocked",
    ):
        assert condition in execution
    assert "阻塞，见阻塞段落" in execution
    blocked = {**task, "status": "blocked", "project_name": "测试", "project_path": str(tmp_path)}
    planning = planner_prompt([], [blocked])
    assert "在「说明」写「假设：…」" in planning
    assert "完成标准须能由执行者自行验证" in planning
    assert "待确认：…" in planning and "先问我" not in planning
    assert "先读「阻塞」段落和执行记录" in planning


@pytest.mark.parametrize("original", ["draft", "review"])
def test_unreject_restores_state_and_keeps_audit_trail(tmp_path, original):
    project = {"path": tmp_path}
    task = create_task(project, "撤销退回")
    path = Path(task["file"])
    path.write_text(path.read_text(encoding="utf-8").replace("status: draft", f"status: {original}"),
                    encoding="utf-8")
    returned = change_status(project, task["id"], "reject", "请补充标准")
    assert (returned["status"], returned["returned_from"]) == ("todo", original)
    restored = change_status(project, task["id"], "unreject")
    assert (restored["status"], restored["returned_from"]) == (original, "")
    assert [entry["text"] for entry in restored["feedback_entries"]] == ["请补充标准", "撤销退回"]


@pytest.mark.parametrize("intervening", ["plan", "approve", "blocked", "old", "archived"])
def test_unreject_requires_a_current_return(tmp_path, intervening):
    project = {"path": tmp_path}
    task = create_task(project, "过期退回", status="todo" if intervening == "old" else "draft")
    path = Path(task["file"])
    if intervening == "blocked":
        path.write_text(path.read_text(encoding="utf-8").replace("status: draft", "status: blocked"),
                        encoding="utf-8")
    if intervening != "old":
        change_status(project, task["id"], "reject")
    if intervening in {"plan", "approve"}:
        assert not change_status(project, task["id"], intervening)["returned_from"]
    if intervening == "plan":
        change_status(project, task["id"], "unplan")
    if intervening == "archived":
        with path.open("r+", encoding="utf-8") as f:
            text = f.read().replace("archived: ", "archived: yes")
            f.seek(0)
            f.write(text)
            f.truncate()
    with pytest.raises(ValueError, match="不能执行这个操作|没有可撤销的退回记录"):
        change_status(project, task["id"], "unreject")


def _blocked_task(tmp_path, title="手动完成"):
    task = create_task({"path": tmp_path}, title)
    path = Path(task["file"])
    text = path.read_text(encoding="utf-8").replace("status: draft", "status: blocked")
    text = re.sub(r"(?m)^updated:.*$", "updated: 2000-01-01T00:00+08:00", text, count=1)
    path.write_text(text.replace("## 执行记录", "## 阻塞\n\n- 原因：需要用户推送。\n\n## 执行记录"), encoding="utf-8")
    task = read_task(path)
    assert task["status"] == "blocked"
    return task


@pytest.mark.parametrize(("action", "status"), [("mark_review", "review"), ("mark_done", "done")])
def test_blocked_task_can_be_marked_review_or_done(tmp_path, action, status):
    task = _blocked_task(tmp_path)
    saved = change_status({"path": tmp_path}, task["id"], action)
    assert saved["status"] == status
    assert saved["updated"] != task["updated"] and saved["updated"].endswith("+08:00")
    # 已完成 gets the same completion stamp as 审核通过; 待审核 is not finished yet.
    assert saved["completed"] == (saved["updated"] if status == "done" else "")
    assert "## 阻塞" not in Path(task["file"]).read_text(encoding="utf-8")


@pytest.mark.parametrize("status", ["draft", "review", "in-progress", "done"])
@pytest.mark.parametrize("action", ["mark_review", "mark_done"])
def test_mark_actions_only_apply_to_blocked_tasks(tmp_path, action, status):
    task = create_task({"path": tmp_path}, "非阻塞")
    path = Path(task["file"])
    path.write_text(path.read_text(encoding="utf-8").replace("status: draft", f"status: {status}"), encoding="utf-8")
    with pytest.raises(ValueError, match="不能执行这个操作"):
        change_status({"path": tmp_path}, task["id"], action)


def test_mark_actions_are_accepted_by_the_api_model():
    from web.app import TaskAction

    for action in ("mark_review", "mark_done"):
        assert TaskAction(project_id="p", task_id="T261209-01", action=action).action == action


def test_blocked_dispatch_checks_non_git_project_lock(tmp_path):
    project = {"path": tmp_path}
    active = create_task(project, "执行中任务")
    active_path = Path(active["file"])
    active_path.write_text(active_path.read_text(encoding="utf-8").replace("status: draft", "status: in-progress"),
                           encoding="utf-8")
    blocked = create_task(project, "阻塞任务")
    blocked_path = Path(blocked["file"])
    blocked_path.write_text(blocked_path.read_text(encoding="utf-8").replace("status: draft", "status: blocked"),
                            encoding="utf-8")
    with pytest.raises(ValueError, match="同一时间只能执行一个任务"):
        change_status(project, blocked["id"], "dispatch")
    assert read_task(blocked_path)["status"] == "blocked"
