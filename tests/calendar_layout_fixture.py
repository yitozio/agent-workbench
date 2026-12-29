import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_workflow import Mailbox
from web.app import create_app

if __name__ == "__main__":
    with TemporaryDirectory(prefix="calendar-layout-") as directory:
        root = Path(directory)
        (root / "config.json").write_text(json.dumps({
            "outlook_client_id": "",
            "write_allowlist": {"calendars": ["test-cal"], "todo_lists": ["test-list"]},
            "project_sources": [],
        }), encoding="utf-8")
        mail = Mailbox()
        uvicorn.run(create_app(connector_factory=lambda: mail, home=root, on_exit=lambda: None),
                    host="127.0.0.1", port=18774)
