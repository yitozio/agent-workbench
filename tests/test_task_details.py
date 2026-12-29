from pathlib import Path

from workbench.tasks import change_status, create_task, edit_task, executor_prompt, planner_prompt, read_task


def test_task_notes_round_trip_through_edit_and_return(tmp_path):
    project = {"path": str(tmp_path), "id": "fixture", "name": "示例"}
    notes = "### 用户原话\n\n保留图片 ![原图](assets/figure.png)\n\n### 规划回应\n\n先核对样本"
    task = create_task(project, "标题", goal="原目标", criteria="原标准", notes=notes,
                       depends="T000001-01", status="draft")
    path = Path(task["file"])
    original = path.read_text(encoding="utf-8")
    original = original.replace("## 执行记录", "## 执行记录\n\n- 第一轮 ![](assets/record.png)")
    original = original.replace("## 审核意见", "## 审核意见\n\n旧意见")
    path.write_text(original, encoding="utf-8")
    updated = edit_task(project, task["id"], title="只改标题", goal="原目标", criteria="原标准",
                        notes=notes, depends=task["depends"])
    assert updated["sections"] == read_task(path)["sections"]
    assert path.read_text(encoding="utf-8").split("## 目标", 1)[1] == original.split("## 目标", 1)[1]
    updated = change_status(project, task["id"], "reject", "补一项")
    assert updated["status"] == "todo"
    assert updated["depends"] == "T000001-01"
    assert updated["sections"]["说明"] == notes
    assert "旧意见" in updated["sections"]["审核意见"]
    assert updated["sections"]["审核意见"].count("补一项") == 1
    assert "assets/record.png" in updated["sections"]["执行记录"]
    prompt = planner_prompt([], [{**updated, "project_path": project["path"], "project_name": project["name"]}])
    assert "用户原话" in prompt and "规划回应" in prompt
    assert "**保存后保留筛选条件。**" in prompt


def test_new_and_returned_planning_and_execution_have_summary_examples(tmp_path):
    project = {"path": str(tmp_path), "id": "fixture", "name": "示例"}
    task = {**create_task(project, "标题", status="todo"),
            "project_path": project["path"], "project_name": project["name"]}
    for mode in ("gui", "cli"):
        for candidate in (task, {**task, "returned_from": "review"}):
            prompt = planner_prompt([], [candidate], mode=mode)
            assert "每点以加粗的完整总结句开头" in prompt
            assert "**保存后保留筛选条件。**" in prompt
        execution = executor_prompt([{**task, "status": "queued"}], mode=mode)
        assert "每点首句加粗" in execution
        assert "**初始页面显示默认条件。**" in execution
        assert "initial.png" in execution and "saved.png" in execution
