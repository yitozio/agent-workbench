from pathlib import Path

from workbench import tasks
from workbench.task_history import timeline


def test_multiple_task_rounds_keep_state_history_and_original_records(tmp_path, monkeypatch):
    project = {"path": str(tmp_path), "name": "测试"}
    minute = 0

    def stamp():
        return f"2026-12-19T09:{minute:02}+08:00"

    monkeypatch.setattr(tasks, "stamp", stamp)
    monkeypatch.setattr(tasks, "after_review_switch", lambda *args: None)
    task = tasks.create_task(project, "多轮任务", notes="原话 ![](assets/input.png)", status="todo")
    path = Path(task["file"])

    def edit_from_agent(status, section, addition):
        text = tasks.set_field(path.read_text(encoding="utf-8"), "status", status)
        text = tasks.append_section(text, section, addition)
        tasks.write_atomic(path, text)

    def change(action, next_minute, feedback=""):
        nonlocal minute
        minute = next_minute
        return tasks.change_status(project, task["id"], action, feedback)

    change("plan", 1)
    edit_from_agent("draft", "说明", "### 规划回应\n\n先核查现有实现。")
    change("approve", 2)
    change("dispatch", 3)
    edit_from_agent("in-progress", "执行记录", "- 2026-12-19T09:04+08:00（执行者：甲）：完成首轮 ![](assets/first.png)")
    edit_from_agent("blocked", "阻塞", "- 时间：2026-12-19T09:05+08:00（执行者：甲）\n- 原因：缺少原始文件")
    assert any(item["title"] == "进入阻塞" for item in tasks.read_task(path)["timeline"]["dated"])
    changed = change("approve", 6)
    assert not changed["sections"]["阻塞"]
    assert "缺少原始文件" in changed["sections"]["执行记录"]
    change("dispatch", 7)
    edit_from_agent("blocked", "阻塞", "- 时间：2026-12-19T09:08+08:00（执行者：乙）\n- 原因：等待复测")
    change("mark_review", 9)
    change("reject", 10, "补交复测图片 ![](assets/review.png)")
    change("plan", 10)
    edit_from_agent("draft", "执行记录", "- 2026-12-19T09:11+08:00（执行者：乙）：补齐 ![](assets/second.png)")
    change("approve", 12)
    change("dispatch", 13)
    edit_from_agent("review", "执行记录", "- 留存旧记录和图片 ![](assets/legacy.png)")
    saved = change("accept", 14)
    changed = change("archive", 15)
    assert changed["archived"]
    assert tasks.change_status(project, task["id"], "archive")["timeline"] == changed["timeline"]

    before = path.read_bytes()
    with tasks._TASK_CACHE_LOCK:
        tasks._TASK_CACHE.pop(str(path), None)
    assert tasks.read_task(path)["timeline"] == changed["timeline"]
    assert path.read_bytes() == before

    events = saved["timeline"]["dated"]
    assert events[0]["title"] == "审核通过 · 待审核 → 已完成"
    assert [item["actor"] for item in events if item["title"] == "进入阻塞"] == ["乙", "甲"]
    assert any("assets/first.png" in item["text"] and item["actor"] == "甲" for item in events)
    assert any("assets/review.png" in item["text"] and item["source"] == "审核意见" for item in events)
    transitions = [item["title"] for item in events if item["source"] == "工作台" and "09:10" in item["time"]]
    assert transitions == ["交付 AI · 规划中 → 规划中", "派发规划 · 待规划 → 规划中", "退回重新规划 · 待审核 → 待规划"]
    assert [item["text"] for item in saved["timeline"]["undated"]] == ["- 留存旧记录和图片 ![](assets/legacy.png)"]
    assert "assets/input.png" in saved["sections"]["说明"]
    assert "assets/second.png" in saved["sections"]["执行记录"]
    assert saved["sections"]["阻塞"] == ""


def test_legacy_and_empty_history_preserve_unknowns():
    assert timeline({}, {}, tasks.STATUSES) == {"dated": [], "undated": []}
    text = "旧意见\n\n![照片](assets/unknown.png)\n\n- 2026-12-19 09:00 保留旧版说明"
    result = timeline({}, {"审核意见": text}, tasks.STATUSES)
    assert result["undated"][0]["text"] == "旧意见\n\n![照片](assets/unknown.png)"
    assert result["dated"][0]["time"] == "2026-12-19 09:00"
    assert result["dated"][0]["actor"] == ""
    assert result["undated"][0]["time"] == ""


def test_return_rounds_archive_overwritten_summaries_and_undo(tmp_path):
    project = {"path": str(tmp_path)}
    created = tasks.create_task(project, "轮次", notes="### 用户原话\n\n图 ![](assets/original.png)", status="draft")
    path = Path(created["file"])

    def finish(plan, image):
        raw = tasks.set_field(path.read_text(encoding="utf-8"), "status", "review")
        raw = tasks.replace_section(raw, "说明", f"### 用户原话\n\n图 ![](assets/original.png)\n\n### 规划回应\n\n{plan}")
        raw = tasks.replace_section(raw, "执行总结", f"完成 ![](assets/{image}.png)")
        tasks.write_atomic(path, raw)

    finish("第一方案", "first")
    tasks.change_status(project, created["id"], "reject", "第一次退回 ![](assets/feedback.png)")
    finish("第二方案", "second")
    newest = tasks.change_status(project, created["id"], "reject", "第二次退回")
    current, second, first = newest["rounds"]
    assert current["request"] == "第二次退回"
    assert current["plan"] == current["result"] == ""
    assert second["result"].endswith("(assets/second.png)")
    assert second["request"].endswith("(assets/feedback.png)")
    assert second["plan"] == "第二方案"
    assert first["result"].endswith("(assets/first.png)")
    assert first["request"].endswith("(assets/original.png)")
    restored = tasks.change_status(project, created["id"], "unreject")
    assert len(restored["rounds"]) == 2
    assert restored["rounds"][0]["plan"] == "第二方案"


def test_legacy_quoted_return_is_not_the_initial_request():
    from workbench.task_history import ROUND_SECTION, round_history, round_snapshot

    first = "请重做原图 ![](assets/first.png)"
    second = "再补一张图 ![](assets/second.png)"
    snapshot = {"说明": f"### 用户原话\n\n{first}\n\n### 规划回应\n\n重画"}
    sections = {
        "说明": f"### 用户原话\n\n{first}\n\n{second}\n\n### 规划回应\n\n补图",
        "审核意见": f"- 2026-12-19T14:00+08:00（待审核 → 待规划）：{first}\n"
                    f"- 2026-12-19T17:44+08:00（待审核 → 待规划）：{second}",
        ROUND_SECTION: round_snapshot("2026-12-19T17:44+08:00", second, snapshot),
    }
    latest, previous, initial = round_history({"created": "2026-12-19T13:00+08:00"}, sections)
    assert [latest["request"], previous["request"], initial["request"]] == [second, first, ""]
    assert previous["plan"] == "重画" and latest["plan"] == "补图"

    repeated = {ROUND_SECTION: round_snapshot("2026-12-19T17:44+08:00", second, snapshot) + "\n"
                + round_snapshot("2026-12-19T17:44+08:00", second, snapshot)}
    rounds = round_history({}, repeated)
    assert [row["request"] for row in rounds[:2]] == [second, second]


def test_round_history_extracts_role_times_and_block_actor(tmp_path, monkeypatch):
    project = {"path": str(tmp_path), "name": "测试"}
    minute = 0

    def stamp():
        return f"2026-12-19T10:{minute:02}+08:00"

    monkeypatch.setattr(tasks, "stamp", stamp)
    monkeypatch.setattr(tasks, "after_review_switch", lambda *args: None)
    task = tasks.create_task(project, "时间测试", notes="### 用户原话\n\n需求说明", status="todo")
    path = Path(task["file"])

    def edit(status, section, value):
        raw = tasks.set_field(path.read_text(encoding="utf-8"), "status", status)
        raw = tasks.replace_section(raw, section, value)
        tasks.write_atomic(path, raw)

    def change(action, next_minute, feedback=""):
        nonlocal minute
        minute = next_minute
        return tasks.change_status(project, task["id"], action, feedback)

    change("plan", 5)
    edit("draft", "说明", "### 用户原话\n\n需求说明\n\n### 规划回应\n\n第一轮方案")
    change("approve", 10)
    change("dispatch", 12)
    edit("blocked", "执行总结", "- 做了什么：尝试执行")
    edit("blocked", "执行记录", "- 2026-12-19T10:15+08:00（执行者：codex）：记录进度")
    edit("blocked", "阻塞", "- 时间：2026-12-19T10:20+08:00（执行者：codex）\n- 原因：缺少环境")

    latest = tasks.read_task(path)
    r1 = latest["rounds"][0]
    assert r1["plan_time"] == "2026-12-19T10:10+08:00"
    assert r1["exec_time"] == "2026-12-19T10:20+08:00"
    assert r1["block_time"] == "2026-12-19T10:20+08:00"
    assert r1["block_actor"] == "codex"

    # Reject into round 2 and verify empty times on the brand-new round.
    change("reject", 30, "退回补做")
    after_reject = tasks.read_task(path)
    r2, prev_r1 = after_reject["rounds"]
    assert r2["plan_time"] == ""
    assert r2["exec_time"] == ""
    assert r2["block_time"] == ""
    assert r2["block_actor"] == ""
    assert prev_r1["plan_time"] == "2026-12-19T10:10+08:00"
    assert prev_r1["block_time"] == "2026-12-19T10:20+08:00"
    assert prev_r1["block_actor"] == "codex"


def test_feedback_entries_grouped_by_round_and_deduplicated(tmp_path, monkeypatch):
    project = {"path": str(tmp_path), "name": "测试"}
    minute = 0

    def stamp():
        return f"2026-12-20T10:{minute:02}+08:00"

    monkeypatch.setattr(tasks, "stamp", stamp)
    monkeypatch.setattr(tasks, "after_review_switch", lambda *args: None)
    task = tasks.create_task(project, "审核归属", notes="初始需求", status="draft")
    path = Path(task["file"])

    def change(action, next_minute, feedback=""):
        nonlocal minute
        minute = next_minute
        return tasks.change_status(project, task["id"], action, feedback)

    def append_fb(next_minute, text):
        raw = path.read_text(encoding="utf-8")
        raw = tasks.append_section(raw, "审核意见", f"- 2026-12-20T10:{next_minute:02}+08:00（补充）：{text}")
        tasks.write_atomic(path, raw)

    # Extra feedback during round 1
    append_fb(5, "第一轮补充意见")
    # Return to round 2 with feedback
    change("reject", 10, "第二轮退回意见 ![](assets/r2.png)")
    # Extra feedback during round 2
    append_fb(15, "第二轮补充意见")

    loaded = tasks.read_task(path)
    r2, r1 = loaded["rounds"]
    assert r2["request"] == "第二轮退回意见 ![](assets/r2.png)"
    assert r2["request_entry"] is not None
    assert r2["request_entry"]["text"] == r2["request"]
    assert [e["text"] for e in r2["feedback_entries"]] == ["第二轮补充意见"]
    assert r1["request_entry"] is None
    assert [e["text"] for e in r1["feedback_entries"]] == ["第一轮补充意见"]
    # Total feedback entries preserved on task
    assert len(loaded["feedback_entries"]) == 3


def test_edited_return_feedback_stays_merged_by_timestamp(tmp_path, monkeypatch):
    project = {"path": str(tmp_path), "name": "测试"}
    minute = 0

    def stamp():
        return f"2026-12-21T10:{minute:02}+08:00"

    monkeypatch.setattr(tasks, "stamp", stamp)
    monkeypatch.setattr(tasks, "after_review_switch", lambda *args: None)
    task = tasks.create_task(project, "编辑退回意见", notes="初始需求", status="draft")
    path = Path(task["file"])

    minute = 10
    tasks.change_status(project, task["id"], "reject", "初始退回意见")
    # Simulate user editing that same timestamped return entry in ## 审核意见 (adding image & text)
    raw = path.read_text(encoding="utf-8")
    raw = raw.replace("（待确认 → 待规划）：初始退回意见", "（待确认 → 待规划）：编辑后的退回意见 ![](assets/edited.png)")
    tasks.write_atomic(path, raw)

    loaded = tasks.read_task(path)
    r2, _r1 = loaded["rounds"]
    assert r2["request_entry"] is not None
    assert r2["request"] == "编辑后的退回意见 ![](assets/edited.png)"
    assert r2["request_entry"]["text"] == r2["request"]
    assert r2["feedback_entries"] == []


def test_delete_and_edit_return_feedback_syncs_round_archive(tmp_path, monkeypatch):
    project = {"path": str(tmp_path), "name": "测试"}
    minute = 0

    def stamp():
        return f"2026-12-22T10:{minute:02}+08:00"

    monkeypatch.setattr(tasks, "stamp", stamp)
    monkeypatch.setattr(tasks, "after_review_switch", lambda *args: None)
    task = tasks.create_task(project, "删除退回意见", notes="初始需求", status="draft")
    path = Path(task["file"])

    minute = 10
    rejected = tasks.change_status(project, task["id"], "reject", "旧的退回意见 ![](assets/old.png)")
    entry_id = rejected["rounds"][0]["request_entry"]["id"]

    # Edit return feedback: both ## 审核意见 and ## 轮次归档 update in sync
    minute = 12
    edited = tasks.edit_feedback(project, task["id"], entry_id, "更新后的退回意见")
    r2_edit = edited["rounds"][0]
    assert r2_edit["request"] == "更新后的退回意见"
    assert r2_edit["request_entry"]["text"] == "更新后的退回意见"
    raw_after_edit = path.read_text(encoding="utf-8")
    assert '"feedback": "更新后的退回意见"' in raw_after_edit
    assert "旧的退回意见" not in raw_after_edit

    # Delete return feedback: both ## 审核意见 and ## 轮次归档 clear cleanly (no ghost!)
    minute = 15
    new_entry_id = r2_edit["request_entry"]["id"]
    deleted = tasks.edit_feedback(project, task["id"], new_entry_id, "")
    reloaded = tasks.read_task(path)
    assert reloaded["feedback_entries"] == []
    assert reloaded["rounds"][0]["request"] == ""
    assert reloaded["rounds"][0]["request_entry"] is None
    raw_after_del = path.read_text(encoding="utf-8")
    assert '"feedback": ""' in raw_after_del
    assert "更新后的退回意见" not in raw_after_del
    # Snapshot fields history is preserved
    assert '"fields":' in raw_after_del

def test_requirement_changes_keep_original_and_identical_return_rounds():
    from workbench.task_history import ROUND_SECTION, round_history, round_snapshot

    initial = {"说明": "原始需求 ![](assets/original.png)"}
    revised = {"说明": "修改后的需求"}
    sections = {
        **revised,
        ROUND_SECTION: "\n".join((
            round_snapshot("2026-12-19T10:00+08:00", "相同意见", initial),
            round_snapshot("2026-12-19T11:00+08:00", "相同意见", revised),
        )),
    }
    latest, second, first = round_history({}, sections)
    assert first["request"] == initial["说明"]
    assert second["request"] == latest["request"] == "相同意见"
    assert second["requirement_changed"]
    assert second["requirement"] == revised["说明"]
    assert not latest["requirement_changed"]



def test_same_timestamp_same_size_atomic_bubble_save_refreshes_cache(tmp_path):
    import os
    project = {"path": str(tmp_path), "name": "测试"}
    task = tasks.create_task(project, "缓存", notes="原内容", status="todo")
    path = Path(task["file"])
    before = path.stat()
    tasks.write_atomic(path, path.read_text(encoding="utf-8").replace("原内容", "新内容"))
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert tasks.read_task(path)["rounds"][0]["request"] == "新内容"
