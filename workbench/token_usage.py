import json
from datetime import datetime, timezone
from contextlib import closing
from workbench.usage_history import time_range


def ensure_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS token_events (
        run_id TEXT, generation INTEGER, position INTEGER, sampled TEXT,
        usage TEXT, PRIMARY KEY(run_id,generation,position))""")


def record(db, run_id, generation, position, agent, event):
    if agent != "codex" or event.get("type") != "turn.completed":
        return
    raw = event.get("usage")
    if not isinstance(raw, dict):
        return
    keys = ("input_tokens", "output_tokens", "cached_input_tokens",
            "cache_write_input_tokens", "reasoning_output_tokens")
    usage = {k: raw[k] for k in keys if type(raw.get(k)) is int and raw[k] >= 0}
    if not {"input_tokens", "output_tokens"} <= usage.keys():
        return
    usage["total"] = usage["input_tokens"] + usage["output_tokens"]
    db.execute("INSERT OR IGNORE INTO token_events VALUES (?,?,?,?,?)",
               (run_id, generation, position, datetime.now(timezone.utc).isoformat(),
                json.dumps(usage)))


def query(store, start, end, agent=None, project=None, task=None):
    first, last = time_range(start, end)
    with closing(store.connect()) as db:
        runs = db.execute("SELECT id,agent,project,cwd,stage,tasks,started,ended,result FROM cli_runs").fetchall()
        events = db.execute("SELECT run_id,sampled,usage FROM token_events ORDER BY sampled").fetchall()
    by_run = {}
    for event in events:
        by_run.setdefault(event["run_id"], []).append(event)
    rows = []
    for run in runs:
        row = dict(run)
        row["tasks"] = list(dict.fromkeys(json.loads(row["tasks"])))
        if (agent and row["agent"] != agent or project and row["cwd"] != project
                or task and task not in row["tasks"]):
            continue
        all_events = by_run.get(row["id"], [])
        selected = [e for e in all_events if first <= e["sampled"] < last]
        if not selected and (all_events or not first <= utc(row["ended"] or row["started"]) < last):
            continue
        row["events"] = [{"time": e["sampled"], **json.loads(e["usage"])} for e in selected]
        row["total"] = sum(e["total"] for e in row["events"]) if selected else None
        row["shared"] = len(row["tasks"]) > 1
        row["source"] = "Codex turn.completed" if selected else None
        row["reason"] = "" if selected else "No verifiable usage event"
        rows.append(row)
    return {"runs": rows, "total": sum(r["total"] or 0 for r in rows),
            "unknown": sum(r["total"] is None for r in rows),
            "shared": sum(r["total"] or 0 for r in rows if r["shared"]),
            "independent": sum(r["total"] or 0 for r in rows if not r["shared"])}


def utc(value):
    return datetime.fromisoformat(value).astimezone(timezone.utc).isoformat()
