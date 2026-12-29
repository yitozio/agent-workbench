import json
import sys
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_workflow import Mailbox, TZ, today
from web.app import create_app


if __name__ == "__main__":
    with TemporaryDirectory(prefix="todo-filters-") as directory:
        root = Path(directory)
        (root / "config.json").write_text(json.dumps({
            "outlook_client_id": "",
            "write_allowlist": {"todo_lists": ["test-list", "other-list"]},
            "project_sources": [],
        }), encoding="utf-8")
        mailbox = Mailbox()
        mailbox.catalog_data["todo_lists"].append({"id": "other-list", "name": "第二清单"})
        mailbox.catalog_data["calendars"].append({"id": "other-cal", "name": "第二日历", "writable": False})
        for calendar, title in [("test-cal", "主日历日程"), ("other-cal", "第二日历日程")]:
            mailbox.seed("event", calendar, title, subject=title,
                         start={"dateTime": str(today()) + "T10:00:00", "timeZone": TZ},
                         end={"dateTime": str(today()) + "T11:00:00", "timeZone": TZ})
        for title, container, offset, category, status in [
            ("过期待办", "test-list", -1, [], "notStarted"),
            ("今日待办", "test-list", 0, ["工作"], "notStarted"),
            ("另一清单今日待办", "other-list", 0, [], "notStarted"),
            ("未来待办", "test-list", 2, [], "notStarted"),
            ("已完成待办", "test-list", 0, [], "completed"),
        ]:
            date = str(today() + timedelta(days=offset))
            mailbox.seed("todo", container, title, dueDateTime={
                "dateTime": date + "T00:00:00", "timeZone": TZ,
            }, categories=category, status=status)
        uvicorn.run(create_app(connector_factory=lambda: mailbox, home=root, on_exit=lambda: None), host="127.0.0.1", port=18769)
