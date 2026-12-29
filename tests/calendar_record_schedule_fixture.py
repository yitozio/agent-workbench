import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_workflow import Mailbox, TZ, today
from web.app import create_app

if __name__ == "__main__":
    with TemporaryDirectory(prefix="calendar-record-") as directory:
        root = Path(directory)
        (root / "config.json").write_text(json.dumps({
            "outlook_client_id": "",
            "write_allowlist": {
                "calendars": ["hidden-cal", "readonly-cal", "orange-cal", "blue-cal"],
                "todo_lists": ["test-list"],
            },
            "project_sources": [],
        }), encoding="utf-8")
        mailbox = Mailbox()
        mailbox.catalog_data["calendars"] = [
            {"id": "hidden-cal", "name": "隐藏日历", "default": True, "writable": True, "color": "#b45309"},
            {"id": "readonly-cal", "name": "只读日历", "default": False, "writable": False, "color": "#a21caf"},
            {"id": "orange-cal", "name": "橙色日历", "default": False, "writable": True, "color": "#e67700"},
            {"id": "blue-cal", "name": "蓝色日历", "default": False, "writable": True, "color": "#2563eb"},
        ]
        mailbox.catalog_data["todo_lists"] = [
            {"id": "test-list", "name": "测试任务", "default": True, "writable": True},
        ]
        day = str(today())
        for title, start, end in [
            ("继续准备", day + "T09:00:00", day + "T10:00:00"),
            ("已有会议", day + "T11:00:00", day + "T12:00:00"),
        ]:
            mailbox.seed("event", "orange-cal", title, subject=title,
                         start={"dateTime": start, "timeZone": TZ},
                         end={"dateTime": end, "timeZone": TZ})
        for title in ("今日待办A", "今日待办B"):
            mailbox.seed("todo", "test-list", title,
                         dueDateTime={"dateTime": day + "T00:00:00", "timeZone": TZ},
                         status="notStarted")
        mailbox.seed("todo", "test-list", "已完成记录",
                     dueDateTime={"dateTime": day + "T00:00:00", "timeZone": TZ},
                     status="completed",
                     completedDateTime={"dateTime": day + "T12:00:00", "timeZone": TZ})
        uvicorn.run(create_app(connector_factory=lambda: mailbox, home=root, on_exit=lambda: None),
                    host="127.0.0.1", port=18773)
