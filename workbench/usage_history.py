import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

CHINA = timezone(timedelta(hours=8))


def time_range(start, end):
    def parse(value):
        parsed = datetime.fromisoformat(value)
        return (parsed if parsed.tzinfo else parsed.replace(tzinfo=CHINA)).astimezone(timezone.utc)
    first, last = parse(start), parse(end)
    if not first < last or last - first > timedelta(days=400):
        raise ValueError("Invalid time range")
    return first.isoformat(), last.isoformat()


class QuotaHistory:
    def __init__(self, path):
        self.path = Path(path)

    def connect(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path, timeout=2)
        db.execute("""CREATE TABLE IF NOT EXISTS quota_observations (
            id INTEGER PRIMARY KEY, agent TEXT NOT NULL, sampled TEXT NOT NULL,
            status TEXT NOT NULL, reason TEXT NOT NULL, windows TEXT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS quota_sampled ON quota_observations(sampled, agent)")
        return db

    def record(self, agent, value):
        windows = value.get("windows", []) if value["status"] == "ready" else []
        with closing(self.connect()) as db, db:
            db.execute("INSERT INTO quota_observations(agent,sampled,status,reason,windows) VALUES (?,?,?,?,?)",
                       (agent, datetime.now(timezone.utc).isoformat(), value["status"],
                        value.get("reason", ""), json.dumps(windows, ensure_ascii=False)))

    def query(self, start, end, agent=None):
        first, last = time_range(start, end)
        with closing(self.connect()) as db:
            rows = db.execute("""SELECT agent,sampled,status,reason,windows FROM quota_observations
                WHERE sampled >= ? AND sampled < ? AND (? IS NULL OR agent = ?)
                ORDER BY sampled,id""", (first, last, agent, agent)).fetchall()
        return {"samples": [{"agent": a, "sampled": t, "status": s, "reason": r,
                             "windows": json.loads(w)} for a,t,s,r,w in rows],
                "empty_reason": "" if rows else "No observations in this period"}
