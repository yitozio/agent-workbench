from datetime import date

import pytest

from workbench.calendar_suggest import suggest

DAY = date(2026, 12, 5)
CATALOG = {"calendars": [{"id": "readonly", "default": False, "writable": False}]}


def task(key, title="编排样品清单", **updates):
    return {"source": f"task:p/{key}", "kind": "task", "group": "p", "label": "金属陶瓷",
            "title": f"金属陶瓷：{title}", "task_title": title, "task_id": key,
            "project_name": "金属陶瓷", "completed": "2026-12-05T14:00+08:00", **updates}


def todo(key, title, **updates):
    return {"source": f"todo:{key}", "kind": "todo", "group": "list", "label": "清单",
            "title": title, "completed": "2026-12-05", **updates}


def event(title, **updates):
    return {"local_id": "event", "kind": "event", "container_id": "", "title": title, "notes": "",
            "start_at": "2026-12-05T09:00:00", "end_at": "2026-12-05T10:00:00", "all_day": False,
            "sync_state": "new", "is_readonly": False, "move_target": None, "sync_error": None, **updates}


@pytest.mark.parametrize(("source", "target", "reason"), [
    (todo("a", "检查焊缝"), event("焊缝检查"), None),
    (todo("a", "检查焊缝"), event("检查·焊缝并记录"), "标题相近"),
    (task("T261205-91"), event("工艺周报", notes="已讨论 T261205-91"), "含任务编号"),
    (task("T261205-91"), event("工艺周报", notes="金属陶瓷"), "含项目名"),
    (task("T261205-91"), event("工艺周报", start_at="2026-12-05T13:25:00", end_at="2026-12-05T13:55:00"), "时间重叠"),
])
def test_merge_matches(source, target, reason):
    groups = suggest([source], [target], CATALOG, {}, DAY)
    if reason:
        assert reason in groups["merge"][0]["reason"]
        assert groups["merge"][0]["operation"]["event_id"] == "event"
    else:
        assert groups["create"][0]["id"] == source["source"]


def test_combine_fallback_readonly_exclusion_and_skip():
    sources = [task("T261205-91"), task("T261205-92"), todo("a", "检查焊缝"), todo("b", "")]
    targets = [event("检查焊缝", is_readonly=True), event("检查焊缝", container_id="readonly")]
    groups = suggest(sources, targets, CATALOG, {}, DAY)
    assert not groups["merge"]
    assert groups["combine"][0]["operation"]["sources"] == ["task:p/T261205-91", "task:p/T261205-92"]
    assert groups["create"][0]["id"] == "todo:a"
    assert groups["skip"][0]["operation"] is None


def test_recent_records_ignored_and_no_data():
    sources = [todo("a", "已记入"), todo("b", "已忽略"), todo("c", "较早", completed="2026-11-21"),
               todo("d", "无日期", completed=None), todo("e", "边界", completed="2026-11-22")]
    records = {"todo:a": {"method": "created"}, "todo:b": {"method": "ignored"}}
    groups = suggest(sources, [], CATALOG, records, DAY)
    assert groups["create"][0]["id"] == "todo:e"
    assert not any(suggest([], [], CATALOG, {}, DAY).values())
    assert not any(suggest(sources, [], CATALOG, records, DAY, days=1).values())


def test_cross_midnight_task_uses_completion_day():
    overnight = task("T261205-91", completed="2026-12-05T00:10+08:00")
    groups = suggest([overnight], [], CATALOG, {}, DAY)
    assert groups["create"][0]["operation"]["values"]["start_at"] == "2026-12-04T23:40:00"
    groups = suggest([overnight, task("T261205-92")], [], CATALOG, {}, DAY)
    combined = groups["combine"][0]["operation"]["values"]
    assert combined["all_day"] and combined["start_at"] == "2026-12-04T00:00:00"
