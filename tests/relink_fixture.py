"""Fixture for tests/relink_browser.cjs: a project folder renamed and a source folder renamed outside
the workbench. Port 18772 (WORKBENCH_RELINK_PORT). Everything lives in a temporary folder.

    uv run --locked --default-index https://pypi.org/simple python tests/relink_fixture.py
"""

import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from web.app import create_app  # noqa: E402


def main():
    with TemporaryDirectory(prefix="workbench-relink-") as temporary:
        root = Path(temporary)
        code, papers = root / "代码", root / "论文旧"
        (code / "260618_示例课题_旧名").mkdir(parents=True)
        (code / "250101_其他项目").mkdir()
        (papers / "261109_示例报告").mkdir(parents=True)
        (papers / "261028_示例合同").mkdir()
        home = root / "home"
        home.mkdir()
        (home / "config.json").write_text(json.dumps({"project_sources": [
            {"path": str(code), "label": "代码仓库"}, {"path": str(papers), "label": "协作"}]},
            ensure_ascii=False), encoding="utf-8")
        app = create_app(home=home)
        client = TestClient(app)
        ids = {p["name"]: p["id"] for p in client.get("/api/projects").json()["projects"]}
        for name in ("260618_示例课题_旧名", "261109_示例报告"):
            client.post("/api/projects", json={"ids": [ids[name]], "status": "active", "note": "保留的备注 " + name})
            client.post(f"/api/projects/{ids[name]}/todos", json={"title": "跟进 " + name})
        os.rename(code / "260618_示例课题_旧名", code / "260618_示例课题_新名")
        os.rename(papers, root / "论文新")
        print("relink fixture ready", flush=True)
        uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("WORKBENCH_RELINK_PORT", "18772")))


if __name__ == "__main__":
    main()
