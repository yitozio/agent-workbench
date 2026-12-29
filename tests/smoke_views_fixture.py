import json
import os
import sys
import struct
import subprocess
import zlib
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from core.models import CHINA, today
from datetime import datetime
from core.store import Store, metadata, new_item
from test_workflow import Mailbox
from web.app import create_app


def sample_png(width=480, height=200):
    """生成一张带色块的 PNG，用于验证执行者自己命名的截图能显示。"""
    rows = b"".join(
        b"\x00" + b"".join(bytes((40 + x * 160 // width, 110 + y * 100 // height, 220)) for x in range(width))
        for y in range(height))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


with TemporaryDirectory(prefix="workbench-views-") as directory:
    root = Path(directory)
    source = root / "projects"
    project = source / "smoke"
    project.mkdir(parents=True)
    (project / "Fixture Manager.exe").touch()
    (project / "README.md").write_text("# Smoke project\n", encoding="utf-8")
    tasks = project / ".workbench" / "tasks"
    tasks.mkdir(parents=True)
    (tasks / "T261204-99.md").write_text(
        "---\nid: T261204-99\ntitle: 审核样式回归\nstatus: draft\nplanner: 我\ncreated: 2026-12-04T14:00+08:00\n---\n\n"
        "## 目标\n\n验证审核按钮。\n\n## 审核意见\n\n"
        "- 2026-12-04T15:00:00.000001+08:00（补充）：只使用隔离的审核数据。\n",
        encoding="utf-8",
    )
    (tasks / "T261204-98.md").write_text(
        "---\nid: T261204-98\ntitle: 执行总结示例\nstatus: draft\n---\n\n"
        "## 目标\n\n在任务详情展示本轮交付结果。\n\n"
        "## 执行总结\n\n"
        "- 做了什么：新增任务详情中的执行总结。\n"
        "- 效果：打开详情即可查看本轮结果与验收步骤。![看板截图](assets/T261204-98/summary-board.png)\n"
        "- 验证：浏览器冒烟测试。\n"
        "- 未完成 / 风险：无。\n"
        "- 如何验收：查看当前详情顶部，再展开下方执行记录。\n\n"
        "## 执行记录\n\n- 保留此前执行历史。\n",
        encoding="utf-8",
    )
    (tasks / "assets" / "T261204-98").mkdir(parents=True)
    (tasks / "assets" / "T261204-98" / "summary-board.png").write_bytes(sample_png())
    (tasks / "T261204-97.md").write_text(
        "---\nid: T261204-97\ntitle: 旧执行记录示例\nstatus: draft\n---\n\n"
        "## 目标\n\n验证旧任务显示执行记录提示。\n\n"
        "## 执行记录\n\n- 保留旧记录。\n",
        encoding="utf-8",
    )
    if os.environ.get("WORKBENCH_AGENT_LOCK_SCREENSHOT"):
        locked = source / "non-git-lock" / ".workbench"
        locked.mkdir(parents=True)
        (locked.parent / "README.md").write_text("# Non-Git lock fixture\n", encoding="utf-8")
        (locked / "agent.lock").write_text(json.dumps({
            "task_id": "T261207-31", "executor": "Smoke", "started_at": datetime.now(CHINA).isoformat(),
        }), encoding="utf-8")
    if os.environ.get("WORKBENCH_REVIEW_LAUNCH_SCREENSHOTS"):
        (project / "review-fixture.ps1").write_text(
            "Start-Sleep -Seconds 5\nWrite-Output 'Synthetic restart failure'\nexit 17\n",
            encoding="ascii",
        )
    if os.environ.get("WORKBENCH_REVIEW_SCREENSHOTS"):
        def git(*args):
            return subprocess.check_output(["git", "-C", str(project), *args], text=True).strip()

        git("init", "-b", "main")
        git("config", "user.name", "Review Demo")
        git("config", "user.email", "demo@example.test")
        git("add", "README.md")
        git("commit", "-m", "Demo base")
        base = git("rev-parse", "--short", "HEAD")
        git("branch", "agent/old-merged")  # already merged: 清理已合并分支 deletes it
        git("switch", "-c", "agent/demo-review")
        (project / "README.md").write_text("# Review demo patch", encoding="utf-8")
        git("commit", "-am", "Demo delivery")
        tip = git("rev-parse", "--short", "HEAD")
        # A second delivery that edits the same line conflicts once the first is merged.
        git("switch", "-c", "agent/demo-conflict", "main")
        (project / "README.md").write_text("# Conflicting patch", encoding="utf-8")
        git("commit", "-am", "Conflicting delivery")
        conflict_tip = git("rev-parse", "--short", "HEAD")
        for index, name in enumerate(("a", "b")):
            git("switch", "-c", f"agent/demo-group-{name}", "main")
            (project / f"group-{name}.txt").write_text(f"group {name}", encoding="utf-8")
            git("add", f"group-{name}.txt")
            git("commit", "-m", f"Group delivery {name}")
            group_tip = git("rev-parse", "--short", "HEAD")
            (tasks / f"T261205-9{index + 6}.md").write_text(
                f"---\nid: T261205-9{index + 6}\ntitle: 批量示例 {name.upper()}\nstatus: review\n---\n\n"
                f"## 执行记录\n\n- 交付：仓库 {project}，分支 agent/demo-group-{name}，提交 {group_tip}，基于 main@{base}\n",
                encoding="utf-8",
            )
        git("switch", "main")
        (tasks / "T261205-98.md").write_text(
            "---\nid: T261205-98\ntitle: 冲突交付示例\nstatus: review\n---\n\n"
            f"## 执行记录\n\n- 交付：仓库 {project}，分支 agent/demo-conflict，提交 {conflict_tip}，基于 main@{base}\n",
            encoding="utf-8",
        )
        git("merge", "--ff-only", "agent/demo-review")
        (tasks / "T261205-99.md").write_text(
            "---\nid: T261205-99\ntitle: 审核交付示例\nstatus: review\n---\n\n"
            f"## 执行记录\n\n- 交付：仓库 {project}，分支 agent/demo-review，提交 {tip}，基于 main@{base}\n",
            encoding="utf-8",
        )
    else:
        (tasks / "T261205-99.md").write_text(
            "---\nid: T261205-99\ntitle: 审核交付示例\nstatus: review\n---\n\n"
            f"## 执行记录\n\n- 交付：仓库 {project}，分支 agent/demo-review，提交 abc1234，基于 main@abcd123\n",
            encoding="utf-8",
        )
    sources = [{"path": str(source), "label": "Smoke"}]
    for index in range(1, 25):
        extra = root / f"drag-source-{index:02d}"
        (extra / "fixture").mkdir(parents=True)
        sources.append({"path": str(extra), "label": f"拖动测试 {index:02d}"})
    for index in range(1, 4):
        identifier = f"T261204-9{index}"
        (tasks / f"{identifier}.md").write_text(
            f"---\nid: {identifier}\ntitle: 中断执行回归 {index}\nstatus: in-progress\nexecutor: Codex\n"
            "updated: 2026-12-04T00:00+08:00\n---\n\n"
            "## 目标\n\n确认执行者已停止后，可以重新派发、退回待执行或放弃任务。\n",
            encoding="utf-8",
        )
    (root / "config.json").write_text(json.dumps({
        "project_sources": sources,
    }), encoding="utf-8")
    mailbox = Mailbox()
    mailbox.seed("todo", "test-list", "首页待办回归", categories=["工作"])
    mailbox.catalog_data["todo_lists"].append({"id": "home-other", "name": "第二清单"})
    mailbox.seed("todo", "home-other", "第二清单待办")
    mailbox.seed("event", "test-cal", "导航测试日程")
    day = today().isoformat()
    for number, title in enumerate(("归档样品材料", "复核样品编号"), 1):
        identifier = f"T261205-9{number}"
        (tasks / f"{identifier}.md").write_text(
            f"---\nid: {identifier}\ntitle: {title}\nstatus: done\ncompleted: {day}T14:00+08:00\n---\n",
            encoding="utf-8",
        )
    app = create_app(connector_factory=lambda: mailbox, home=root)
    store = Store(root / "data" / "calendar.sqlite3")
    with store.transaction() as db:
        catalog = metadata(db)
        for title in ("校对实验方案", "备份原始读数"):
            new_item(db, {"kind": "todo", "title": title, "status": "completed"}, catalog)
        new_item(db, {"title": "校对实验方案会议", "start_at": day + "T09:00",
                      "end_at": day + "T10:00"}, catalog)
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("WORKBENCH_SMOKE_PORT", "18768")))
