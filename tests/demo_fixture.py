"""Demo workbench with made-up projects, tasks and Outlook data, for README screenshots.

uv run python tests/demo_fixture.py   (serves http://127.0.0.1:18770 until stopped)
node tests/demo_screenshots.cjs       (writes docs/images/*.png)

Everything lives in a temporary folder and a simulated Outlook mailbox; no real account is used.
"""

import json
import os
import string
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_workflow import Mailbox, TZ
from core.models import CHINA
from web.app import create_app

NOW = datetime.now(CHINA).replace(second=0, microsecond=0)

PROJECTS = {
    "示例项目 A": ("in-progress", "做一个离线可用的记账小工具", "导出 CSV；月度报表图表", "实现分类统计接口"),
    "示例项目 B": ("blocked", "整理家庭照片并按日期归档", "去重；生成相册目录", "等待确认网盘账号授权"),
    "示例项目 C": ("handed-off", "写一篇关于时间管理的读书笔记", "第三章摘要", "补全第三章摘要"),
    "示例项目 D": ("done", "个人主页改版", "无", "无"),
}
# Planned dates (days from today) shown in the project list and the Gantt chart.
SCHEDULES = {"示例项目 A": (-20, 25), "示例项目 B": (-40, -3), "示例项目 C": (-5, 40), "示例项目 D": (-90, -30)}

# (project, id, title, status, days ago completed or updated)
TASKS = [
    ("示例项目 A", "T000001-01", "设计数据表结构", "done", 40),
    ("示例项目 A", "T000001-02", "实现记账录入页面", "done", 21),
    ("示例项目 A", "T000001-03", "支持导出 CSV", "review", 1),
    ("示例项目 A", "T000001-04", "月度报表图表", "in-progress", 0),
    ("示例项目 A", "T000001-05", "分类图标和颜色", "approved", 0),
    ("示例项目 C", "T000003-03", "整理读书笔记索引", "approved", 0),
    ("示例项目 B", "T000002-01", "扫描照片目录并找出重复", "done", 30),
    ("示例项目 B", "T000002-02", "按拍摄日期重命名", "blocked", 2),
    ("示例项目 B", "T000002-03", "生成相册目录页", "draft", 0),
    ("示例项目 C", "T000003-01", "第一章、第二章摘要", "done", 12),
    ("示例项目 C", "T000003-02", "第三章摘要", "queued", 0),
    ("示例项目 D", "T000004-01", "首页改版", "done", 60),
    ("示例项目 D", "T000004-02", "博客列表分页", "done", 50),
]


def stamp(moment):
    return moment.strftime("%Y-%m-%dT%H:%M+08:00")


def write_project(source, name, status, goal, remaining, step):
    folder = source / name
    (folder / ".workbench" / "tasks").mkdir(parents=True)
    (folder / "README.md").write_text(f"# {name}\n\n{goal}。\n", encoding="utf-8")
    (folder / "PROGRESS.md").write_text(
        f"# Task: {name}\n\n## Goal\n{goal}。\n\n## Status\n{status}\nOwner: demo-agent\n\n"
        f"## Remaining\n" + "".join(f"- {line}\n" for line in remaining.split("；")) +
        f"\n## Exact Next Step\n{step}。\n", encoding="utf-8")
    return folder


GIT_ENV = {**os.environ, "GIT_AUTHOR_NAME": "demo", "GIT_AUTHOR_EMAIL": "demo@example.invalid",
           "GIT_COMMITTER_NAME": "demo", "GIT_COMMITTER_EMAIL": "demo@example.invalid"}


def git(folder, *args):
    return subprocess.run(["git", "-C", str(folder), *args], capture_output=True, text=True,
                          encoding="utf-8", check=True, env=GIT_ENV).stdout.strip()


def commit(folder, name, text, message):
    (folder / name).write_text(text, encoding="utf-8")
    git(folder, "add", name)
    git(folder, "commit", "-q", "-m", message)
    return git(folder, "rev-parse", "--short", "HEAD")


def setup_git(folder):
    """示例项目 A as a two-level repository: dev (released), feat (2 approved tasks not yet
    released), merged task branches for 清理已合并分支, and agent/T000001-03 delivered for review.
    Returns the delivery line of T000001-03."""
    git(folder, "init", "-q", "-b", "dev")
    with open(folder / ".git" / "info" / "exclude", "a", encoding="utf-8") as exclude:
        exclude.write("/.workbench/\n")
    git(folder, "add", "README.md", "PROGRESS.md")
    git(folder, "commit", "-q", "-m", "🎉 init(.): 初始化: 项目-示例记账工具")
    git(folder, "switch", "-q", "-c", "feat")
    for identifier, name, text, title in (
            ("T000001-01", "schema.sql", "create table entry (id integer primary key, amount real);\n",
             "设计数据表结构"),
            ("T000001-02", "entry.html", "<form>记账录入</form>\n", "实现记账录入页面")):
        commit(folder, name, text, f"✨ feat(app): {identifier} {title}")
        git(folder, "branch", f"agent/{identifier}")
    base = git(folder, "rev-parse", "--short", "HEAD")
    worktree = folder / ".worktrees" / "T000001-03"
    git(folder, "worktree", "add", "-q", "-b", "agent/T000001-03", str(worktree), "feat")
    head = commit(worktree, "export.py", "def export_csv(rows):\n    return rows\n",
                  "✨ feat(app): 增加: 功能-导出 CSV")
    (folder / ".workbench" / "review.json").write_text(
        json.dumps({"merge_branch": "feat", "release_branch": "dev"}), encoding="utf-8")
    return f"- 交付：仓库 {folder}，分支 agent/T000001-03，提交 {head}，基于 feat@{base}\n"


def write_task(folder, identifier, title, status, days, delivery="", dispatch=None, depends=""):
    moment = NOW - timedelta(days=days, hours=3)
    completed = stamp(moment) if status == "done" else ""
    dispatched = stamp(NOW) if dispatch else ""
    dispatch_fields = (f"dispatch_identity_at: {dispatched}\ndispatch_identity_stage: {dispatch['stage']}\n"
                       f"dispatch_agent: {dispatch['agent']}\ndispatch_model: {dispatch['model']}\n"
                       f"dispatch_effort: {dispatch['effort']}\n") if dispatch else ""
    summary = ""
    if status in ("review", "done"):
        summary = ("- 做了什么：完成「" + title + "」并补充测试。\n- 效果：页面可直接使用，见截图。\n"
                   "- 验证：pytest -q → 全部通过。\n- 未完成 / 风险：无。\n"
                   "- 如何验收：打开示例页面，按目标逐项检查。\n")
    block = "\n## 阻塞\n\n- 原因：需要你在网盘里授权示例账号。\n- 需要你做：\n  1. 登录网盘并点击授权。\n" \
        if status == "blocked" else ""
    (folder / ".workbench" / "tasks" / f"{identifier}.md").write_text(
        f"---\nid: {identifier}\ntitle: {title}\nstatus: {status}\nplanner: Claude\n"
        f"executor: {'Codex' if status in ('in-progress', 'review', 'done', 'blocked') else ''}\n"
        f"depends: {depends}\ncreated: {stamp(moment - timedelta(days=2))}\nupdated: {stamp(moment)}\n"
        f"dispatched: {dispatched}\n{dispatch_fields}completed: {completed}\narchived: \n---\n\n"
        f"## 目标\n\n{title}，让示例用户可以直接使用。\n\n"
        "## 完成标准\n\n1. 功能可用，界面为中文。\n2. 新增测试并全部通过。\n\n"
        "## 说明\n\n这是演示用的虚构任务。\n\n"
        f"## 执行总结\n\n{summary}{block}\n## 执行记录\n\n"
        + (f"- {stamp(moment)}（Codex）：完成并提交。\n" if summary else "") + delivery +
        "\n## 审核意见\n",
        encoding="utf-8")


def demo_directory():
    r"""Pages show full, resolved paths (a subst drive resolves back to its real folder): on Windows,
    put the demo at the system drive root, e.g. C:\Demo-xxxx\Projects, so screenshots never show
    the user's profile folder. Falls back to the usual temp folder."""
    if os.name == "nt":
        try:
            return TemporaryDirectory(prefix="Demo-", dir=os.environ.get("SystemDrive", "C:") + "\\")
        except OSError:
            pass
    return TemporaryDirectory(prefix="workbench-demo-")


def seed_mailbox(mailbox):
    def event(identifier, subject, day, start, end):
        when = (NOW + timedelta(days=day)).date().isoformat()
        mailbox.seed("event", "test-cal", identifier, subject=subject,
                     start={"dateTime": f"{when}T{start}:00", "timeZone": TZ},
                     end={"dateTime": f"{when}T{end}:00", "timeZone": TZ})

    event("e1", "周会", 0, "09:30", "10:30")
    event("e2", "和示例同事午餐", 0, "12:00", "13:00")
    event("e3", "读书会", 2, "19:00", "20:30")
    event("e4", "牙医复诊", 4, "15:00", "16:00")
    for back in range(1, 70, 3):
        event(f"p{back}", "专注时段", -back, "14:00", "16:00")
    for identifier, title, due in (("t1", "交水电费", 0), ("t2", "买生日礼物", 3), ("t3", "整理报销单", -1)):
        mailbox.seed("todo", "test-list", identifier, title=title,
                     dueDateTime={"dateTime": (NOW + timedelta(days=due)).date().isoformat() + "T00:00:00",
                                  "timeZone": TZ})


with demo_directory() as directory:
    root = Path(directory)
    source = root / "Projects"
    folders = {name: write_project(source, name, *values) for name, values in PROJECTS.items()}
    delivery = setup_git(folders["示例项目 A"])
    for name, (start, end) in SCHEDULES.items():
        (folders[name] / ".workbench" / "project.json").write_text(json.dumps(
            {"start": (NOW + timedelta(days=start)).date().isoformat(),
             "end": (NOW + timedelta(days=end)).date().isoformat()}), encoding="utf-8")
    for project, identifier, title, status, days in TASKS:
        write_task(folders[project], identifier, title, status, days,
                   delivery if identifier == "T000001-03" else "")
    (root / "config.json").write_text(json.dumps({"project_sources": [{"path": str(source), "label": "示例"}]}),
                                      encoding="utf-8")
    if os.environ.get("WORKBENCH_BADGE_CLI"):
        for identifier, title, status, stage, depends in (
                ("T000001-06", "历史规划快照", "approved", "planning", ""),
                ("T000001-07", "历史执行快照", "queued", "execution", ""),
                ("T000001-08", "历史审核快照", "review", "execution", ""),
                ("T000001-09", "历史完成快照", "done", "execution", ""),
                ("T000001-10", "历史待确认快照", "draft", "planning", ""),
                ("T000001-11", "历史依赖快照", "todo", "planning", "T000001-06"),
                ("T000001-12", "运行规划验证", "planning", "planning", "")):
            write_task(folders["示例项目 A"], identifier, title, status, 0,
                       dispatch={"stage": stage, "agent": "Codex",
                                 "model": "old-plan-model" if stage == "planning" else "old-exec-model",
                                 "effort": "high" if stage == "planning" else "medium"},
                       depends=depends)
        from workbench import agent_cli, agent_dispatch
        config = json.loads((root / "config.json").read_text(encoding="utf-8"))
        config["agent_cli"] = {"planning": {"agent": "codex", "model": "model-A"}}
        (root / "config.json").write_text(json.dumps(config), encoding="utf-8")
        agent_dispatch.resolve = lambda agent: sys._base_executable
        agent_cli.probe = lambda agent, cwd, timeout=None: {
            "id": agent.id, "found": True, "authentication": "signed_in",
            "noninteractive": True, "model": True, "efforts": [], "state": "available", "reason": "fixture"}
        command = agent_dispatch.CLIAdapter.command
        script = root / "badge_cli.py"
        script.write_text("import sys,time\nsys.stdin.buffer.read()\ntime.sleep(30)\n", encoding="utf-8")
        def fake_command(self, prompt):
            argv, payload = command(self, prompt)
            return [argv[0], str(script), *argv[1:]], payload
        agent_dispatch.CLIAdapter.command = fake_command
    from workbench import agent_cli, agent_usage, agent_dispatch, token_usage
    from workbench.usage_history import QuotaHistory

    # Demo never probes local accounts or launches a real CLI.
    agent_cli.probe = lambda agent, cwd, timeout=None: {
        "id": agent.id, "found": True, "authentication": "signed_in",
        "noninteractive": True, "model": True, "efforts": ["low", "medium", "high"],
        "state": "available", "reason": "demo"}
    def demo_quota(agent, cwd, **kwargs):
        return {"status": "ready", "reason": "", "source": "demo",
                "updated": NOW.isoformat(), "windows": [
                    {"label": "5h", "remaining": 72, "reset": (NOW + timedelta(hours=3)).isoformat()},
                    {"label": "week", "remaining": 48, "reset": (NOW + timedelta(days=4)).isoformat()}]}
    agent_usage.resolve = lambda agent: str(root / "DemoCLI.exe")
    agent_usage.quota_status = demo_quota
    agent_usage.QuotaCache.refresh = lambda *args, **kwargs: None
    config = json.loads((root / "config.json").read_text(encoding="utf-8"))
    config.setdefault("agent_cli", {}).update({
        "execution": {"agent": "codex", "model": "gpt-5.4", "effort": "medium"},
        "planning_alternatives": [{"agent": "claude", "model": "sonnet"}],
        "quota_refresh_mode": "manual"})
    config["agent_cli"].setdefault("planning", {"agent": "codex", "model": "gpt-5.4", "effort": "high"})
    (root / "config.json").write_text(json.dumps(config), encoding="utf-8")
    mailbox = Mailbox()
    seed_mailbox(mailbox)
    app = create_app(connector_factory=lambda: mailbox, home=root)
    client = TestClient(app)
    client.post("/api/outlook/pull").raise_for_status()
    projects = client.get("/api/projects").json()["projects"]
    client.post("/api/projects", json={"ids": [p["id"] for p in projects if p["name"] != "示例项目 D"],
                                        "status": "active"}).raise_for_status()
    alpha = next(p["id"] for p in projects if p["name"] == "示例项目 A")
    for title in ("确认报表配色", "写使用说明"):
        client.post(f"/api/projects/{alpha}/todos", json={"title": title}).raise_for_status()
    for title, days in (("域名续费", 2), ("软件订阅", 6), ("证书更新", 18)):
        client.post("/api/expiries", json={"title": title, "due_date":
            (NOW + timedelta(days=days)).date().isoformat(), "remind_days": 30}).raise_for_status()
    if not os.environ.get("WORKBENCH_BADGE_CLI"):
        agent_dispatch.resolve = lambda agent: None
        client.post("/api/settings/agent-cli/codex/enable").raise_for_status()
        data = root / "data"
        (data / "cli-schedules.json").write_text(json.dumps([{
            "id": "demo-schedule", "dispatch": {"project_id": next(p["id"] for p in projects if p["name"] == "示例项目 C"), "stage": "execution",
                "agent": "codex", "tasks": ["T000003-03"]},
            "due": (NOW + timedelta(hours=4)).isoformat(), "status": "pending",
            "source": "manual", "previous_run": None, "snapshots": {}, "results": [], "cycle": None
        }]), encoding="utf-8")
        history = QuotaHistory(data / "quota-history.sqlite3")
        with closing(history.connect()) as db, db:
            for hours, remaining in ((20, 92), (10, 55), (1, 72)):
                windows = [
                    {"label": "5h", "remaining": remaining, "reset": (NOW + timedelta(hours=3)).isoformat()}]
                db.execute("INSERT INTO quota_observations(agent,sampled,status,reason,windows) VALUES (?,?,?,?,?)",
                           ("codex", (NOW - timedelta(hours=hours)).astimezone(timezone.utc).isoformat(),
                            "ready", "", json.dumps(windows)))
        runs = agent_dispatch.RunStore(data / "agent-cli.sqlite3", reattach=False)
        with closing(runs.connect()) as db, db:
            db.execute("""INSERT INTO cli_runs(id,agent,stage,project,cwd,tasks,started,ended,result,mode,reason,model,effort)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                ("demo-run", "codex", "execution", alpha, str(folders["示例项目 A"]),
                 json.dumps(["T000001-01", "T000001-02"]), stamp(NOW - timedelta(hours=2)),
                 stamp(NOW - timedelta(hours=1)), "completed", "cli", "", "gpt-5.4", "medium"))
            token_usage.record(db, "demo-run", 0, 0, "codex", {"type": "turn.completed",
                "usage": {"input_tokens": 18000, "output_tokens": 2400}})
        (data / "cli-runs" / "demo-run.log").write_text("Demo: export CSV completed.\nDemo: tests passed.\n", encoding="utf-8")
    if os.environ.get("WORKBENCH_BADGE_CLI"):
        client.post("/api/settings/agent-cli/codex/enable").raise_for_status()
        client.post(f"/api/projects/{alpha}/tasks", json={"title": "CLI 规划刷新验证", "status": "todo"}).raise_for_status()
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("WORKBENCH_DEMO_PORT", "18770")))
