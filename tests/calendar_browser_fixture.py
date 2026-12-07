import json
import sys
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_workflow import Mailbox, TZ, today
from web.app import create_app

with TemporaryDirectory(prefix="calendar-selection-") as directory:
    root = Path(directory)
    (root / "config.json").write_text(json.dumps({
        "outlook_client_id": "",
        "write_allowlist": {"calendars": ["test-cal"]},
        "project_sources": [],
    }), encoding="utf-8")
    mailbox = Mailbox()
    monday = today() - timedelta(days=today().weekday())
    for title, day, start, end, recurring in [
        ("Fixture Alpha", 0, "09:00:00", "10:00:00", False),
        ("Fixture Beta", 0, "11:00:00", "11:40:00", False),
        ("Fixture Gamma", 1, "10:00:00", "11:00:00", False),
        ("Fixture Readonly", 2, "09:00:00", "10:00:00", True),
    ]:
        date = str(monday + timedelta(days=day))
        mailbox.seed("event", "test-cal", title,
                     start={"dateTime": date + "T" + start, "timeZone": TZ},
                     end={"dateTime": date + "T" + end, "timeZone": TZ},
                     type="occurrence" if recurring else "singleInstance",
                     seriesMasterId="fixture-series" if recurring else None)
    uvicorn.run(create_app(connector_factory=lambda: mailbox, home=root), host="127.0.0.1", port=18766)
