import hashlib
import json
import logging
import re
import subprocess
import traceback
from datetime import datetime, timedelta
from os import getpid
from workbench import agent_cli, agent_dispatch, agent_usage, calendar_records, calendar_suggest, expiries
from workbench.dispatch_schedule import (ScheduleStore, reset_due, quota_recovery_due, retry_due,
                                         cycle_start, check_cycle_window, cycle_result, predict_windows)
from workbench.workload import workload_entries, workload_range
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from secrets import token_urlsafe
from threading import Event, Lock, RLock, Thread
from time import monotonic
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4
from zipfile import BadZipFile

import httpx
from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from openpyxl.utils.exceptions import InvalidFileException
from pydantic import BaseModel, Field, ValidationError
from starlette.middleware.trustedhost import TrustedHostMiddleware

from connectors.base import ConnectorError
from connectors.outlook import Outlook, OutlookAuth
from core.categories import plan_categories, push_categories
from core.importing import commit_import, prepare, source_rows
from core.quick import as_import_rows, parse_text
from core.models import CHINA, CONTAINERS, EDITABLE, dump, today
from core.store import (
    bulk, complete_outlook_todo, confirm_deletion, delete_item, edit, editable, get_item,
    list_items, log, metadata, new_item, record_undo,
    restore, revert_pending, set_setting, setting, undo,
)
from core.store import Store
from core.syncing import bind_account, plan, pull, push, recover, resolve
from workbench.projects import (
    AGENT_ROLES, AGENT_TOOLS, DEFAULT_STATUS_PRESET, STATUS_PRESETS, Registry, board, details,
    file_manager_arguments, file_manager_candidates, file_manager_executable, git_info, git_infos,
    open_folder, open_path, sources_from, with_activity,
)
from threading import RLock

from workbench.folder import read_todos
from workbench import logs
from workbench.home import home as data_home
from workbench.version import VersionCheck
from workbench.review_launch import ReviewLaunch, ReviewSettings, read_settings as read_review_settings, save_settings as save_review_settings
from workbench.tasks import STATUSES as TASK_STATUSES, TRANSITIONS, clear_stale_agent_lock, project_agent_lock
from workbench.folder import read_todos
from workbench.tasks import (
    CLI_COMPLETION, reconcile_cli_cards, change_status, set_field, append_section, create_task, edit_feedback, edit_task, record_task_delivery, editable_task_path, executor_prompt, list_tasks, merge_tasks, move_task_to_todo,
    dependency_ids, order_execution_batch, planner_prompt, read_task, remove_task_dependencies, resolve_task_path, require_feedback_editable, task_dir, task_fields_from_todo, task_path, write_atomic,
)

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "web" / "static"
TASK_CHANGES = RLock()
HOSTS = {"localhost", "127.0.0.1", "[::1]", "testserver"}
MAX_UPLOAD = 8 * 1024 * 1024
MAX_TASK_IMAGE = 10 * 1024 * 1024
TASK_IMAGE_MIME = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
LOGGER = logging.getLogger("uvicorn.error")


def task_image_type(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "webp"
    raise ValueError("仅支持 PNG、JPEG、GIF、WebP 图片")


# 字母（含中文）、数字、_ . -，不以 . 开头；长度上限在 attachment_path 中检查
IMAGE_NAME = r"(?!\.)[\w.-]+\.(?i:png|jpe?g|gif|webp)"
MAX_IMAGE_NAME = 100
IMAGE_FOLDERS = {"task": "assets", "todo": "todo-assets"}
IMAGE_IDS = {"task": r"T\d{6}-\d{2,3}", "todo": r"[1-9]\d*"}


def attachment_path(project, kind, relative):
    pattern = rf"{IMAGE_FOLDERS[kind]}/{IMAGE_IDS[kind]}/{IMAGE_NAME}"
    if not re.fullmatch(pattern, relative) or len(relative.rsplit("/", 1)[1]) > MAX_IMAGE_NAME:
        raise ValueError("图片路径无效")
    root = Path(project["path"]).resolve()
    location = task_dir(root) if kind == "task" else root / ".workbench"
    path = location / relative
    if path.resolve() != path:
        raise ValueError("图片路径无效")
    return path


def write_attachment(project, kind, identifier, data, extension):
    prefix = f"{IMAGE_FOLDERS[kind]}/{identifier}/{datetime.now().strftime('%Y%m%d-%H%M%S')}"
    suffix = 0
    while True:
        relative = f"{prefix}{'-' + str(suffix) if suffix else ''}.{extension}"
        path = attachment_path(project, kind, relative)
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            stream = path.open("xb")
        except FileExistsError:
            suffix += 1
            continue
        try:
            with stream:
                stream.write(data)
        except OSError:
            path.unlink()
            raise
        return relative, path


def attachment_data(image):
    data = image.file.read(MAX_TASK_IMAGE + 1)
    if len(data) > MAX_TASK_IMAGE:
        raise HTTPException(413, "图片不能超过 10 MB")
    return data, task_image_type(data)


def copy_image_references(text, project, source_kind, source_id, target_kind, target_id, copies):
    source = re.escape(f"{IMAGE_FOLDERS[source_kind]}/{source_id}/")
    pattern = rf"(!\[[^\]\n]*\]\()({source}{IMAGE_NAME})(\))"

    def replace(match):
        relative = match[2]
        if relative not in copies:
            try:
                path = attachment_path(project, source_kind, relative)
            except ValueError:
                return match[0]
            if not path.is_file():
                return match[0]
            with path.open("rb") as stream:
                data = stream.read(MAX_TASK_IMAGE + 1)
            if len(data) > MAX_TASK_IMAGE:
                raise ValueError("图片不能超过 10 MB")
            copies[relative] = write_attachment(project, target_kind, target_id, data, task_image_type(data))
        return match[1] + copies[relative][0] + match[3]

    return re.sub(pattern, replace, text)


def move_todo_images(text, source, target, identifier, copies):
    def replace(match):
        relative = match[2]
        if urlsplit(relative).scheme in {"http", "https"} or relative.startswith("//"):
            return match[0]
        if relative not in copies:
            path = attachment_path(source, "todo", relative)
            if not path.is_file():
                raise ValueError(f"源图片不存在：{relative}")
            with path.open("rb") as stream:
                data = stream.read(MAX_TASK_IMAGE + 1)
            if len(data) > MAX_TASK_IMAGE:
                raise ValueError(f"图片不能超过 10 MB：{relative}")
            copies[relative] = write_attachment(target, "todo", identifier, data, task_image_type(data))
        return match[1] + copies[relative][0] + match[3]

    return re.sub(r"(!\[[^\]\n]*\]\()([^\n)]+)(\))", replace, text)

def move_task_images(text, source, target, identifier, copies):
    def replace(match):
        relative = match[2]
        if urlsplit(relative).scheme in {"http", "https"} or relative.startswith("//"):
            return match[0]
        if relative not in copies:
            try:
                path = attachment_path(source, "task", relative)
            except ValueError as error:
                raise ValueError(f"任务 {identifier} 图片 {relative}：{error}") from error
            if not path.is_file():
                raise ValueError(f"源图片不存在：{relative}，请恢复图片后重试")
            with path.open("rb") as stream:
                data = stream.read(MAX_TASK_IMAGE + 1)
            if len(data) > MAX_TASK_IMAGE:
                raise ValueError(f"图片超过 10 MB：{relative}，请压缩后重试")
            try:
                copies[relative] = write_attachment(target, "task", identifier, data, task_image_type(data))
            except ValueError as error:
                raise ValueError(f"任务 {identifier} 图片 {relative}：{error}") from error
        return match[1] + copies[relative][0] + match[3]
    return re.sub(r"(!\[[^\]\n]*\]\()([^\n)]+)(\))", replace, text)


def attachment_response(project, kind, relative):
    image = attachment_path(project, kind, relative)
    if not image.is_file():
        raise KeyError("找不到图片")
    return FileResponse(image, media_type=TASK_IMAGE_MIME[image.suffix[1:].lower()],
                        headers={"X-Content-Type-Options": "nosniff"})


def config(home):
    path = Path(home) / "config.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {}
        client_id = raw.get("outlook_client_id", "")
        if client_id:
            client_id = str(UUID(client_id))
        allow = raw.get("write_allowlist", {})
        allowed = {kind: allow.get(key, []) for kind, key in CONTAINERS.items()}
        if any(not isinstance(ids, list) or any(not isinstance(id_, str) or not id_ for id_ in ids)
               for ids in allowed.values()):
            raise ValueError("白名单必须是 ID 数组")
    except (ValueError, AttributeError) as error:
        raise ValueError(f"config.json 格式有误：{error}") from error
    return client_id, allowed


class ContactEmail(BaseModel, extra="forbid"):
    address: str
    name: str = ""


class GitSetupConfirmation(BaseModel):
    token: str | None = None
    initialize: bool | None = None


class ContactDetails(BaseModel, extra="forbid"):
    given_name: str | None = None
    surname: str | None = None
    company_name: str | None = None
    job_title: str | None = None
    department: str | None = None
    mobile_phone: str | None = None
    business_phones: list[str] | None = None
    home_phones: list[str] | None = None
    emails: list[ContactEmail] | None = None


class Values(BaseModel, extra="forbid"):
    kind: str | None = None
    container_id: str | None = None
    title: str | None = None
    start_at: str | None = None
    end_at: str | None = None
    all_day: bool = False
    due_date: str | None = None
    location: str | None = None
    notes: str | None = None
    categories: list[str] | None = None
    status: str | None = None
    importance: str | None = None
    contact: ContactDetails | None = None


class BulkAction(BaseModel):
    ids: list[str]
    action: str
    value: int | str | dict | None = None
    confirmation: str = ""


class TableCreate(BaseModel, extra="forbid"):
    operation: Literal["create"]
    values: Values


class TableUpdate(BaseModel, extra="forbid"):
    operation: Literal["update"]
    id: str
    values: Values


class TableDelete(BaseModel, extra="forbid"):
    operation: Literal["delete"]
    id: str


class TableChanges(BaseModel, extra="forbid"):
    rows: list[Annotated[TableCreate | TableUpdate | TableDelete, Field(discriminator="operation")]]
    confirmation: str = ""


class MoveToProject(BaseModel, extra="forbid"):
    ids: list[str] = Field(min_length=1, max_length=500)
    project_id: str


class QuickText(BaseModel, extra="forbid"):
    text: str = Field(max_length=200_000)
    kind: Literal["event", "todo"] = "event"


class QuickRow(BaseModel, extra="ignore"):
    kind: Literal["event", "todo"]
    date: str = ""
    time: str = ""
    title: str = ""
    location: str = ""
    notes: str = ""
    container: str = ""


class QuickRows(BaseModel, extra="forbid"):
    rows: list[QuickRow] = Field(max_length=500)


class ImportConfirmation(BaseModel):
    token: str
    create_categories: bool = False


class PushConfirmation(BaseModel):
    token: str
    confirmation: str = ""
    automatic: bool = False


class CategoryChange(BaseModel, extra="forbid"):
    operation: Literal["create", "rename", "color", "delete"]
    id: str = ""
    name: str = ""
    color: str | None = None


class CategoryChanges(BaseModel, extra="forbid"):
    changes: list[CategoryChange]


class Resolution(BaseModel):
    choice: str
    fields: dict[str, str] | None = None
    target: str | None = None


class CreationRecovery(BaseModel):
    choice: str
    candidate_id: str | None = None
    confirmation: str = ""


class ProjectSchedule(BaseModel, extra="forbid"):
    start: str | None = None
    end: str | None = None


class ProjectChange(BaseModel, extra="forbid"):
    ids: list[str]
    status: str | None = None
    note: str | None = None


class ProjectRename(BaseModel, extra="forbid"):
    name: str
    dry_run: bool = False


class StateEntry(BaseModel, extra="forbid"):
    key: str = ""
    label: str
    color: str


class StateList(BaseModel, extra="forbid"):
    states: list[StateEntry]
    move_to: str = "dormant"


class StatusColorsBody(BaseModel, extra="forbid"):
    preset_id: str
    task_colors: dict[str, str] = Field(default_factory=dict)
    project_colors: dict[str, str] | None = None


class QuotaAutoRefreshBody(BaseModel, extra="forbid"):
    enabled: bool


class SourceEntry(BaseModel, extra="forbid"):
    path: str
    label: str = ""
    color: str | None = None


class SourceProjectCreate(BaseModel):
    source_path: str
    name: str
    status: str = "active"


class SourceList(BaseModel, extra="forbid"):
    sources: list[SourceEntry]


class RelinkTarget(BaseModel, extra="forbid"):
    path: str


class RelinkPair(BaseModel, extra="forbid"):
    id: str
    path: str


class RelinkBatch(BaseModel, extra="forbid"):
    pairs: list[RelinkPair] = Field(min_length=1)


class RelinkPlanRequest(BaseModel, extra="forbid"):
    ids: list[str] = Field(min_length=1)


class UndoToken(BaseModel, extra="forbid"):
    token: str


class SourceRelocation(BaseModel, extra="forbid"):
    path: str
    new_path: str


class BoardLayout(BaseModel, extra="forbid"):
    sort: Literal["auto", "manual"] | None = None
    group: Literal["none", "source", "custom"] | None = None
    order: list[str] | None = None
    group_order: list[str] | None = None
    custom_groups: list[dict] | None = None
    project_groups: dict[str, str] | None = None


class AgentConfig(BaseModel, extra="forbid"):
    name: str
    role: Literal["planner", "executor"]
    tool: Literal["codex", "claude", "other"]
    scope: list[str] = []


class TaskCreate(BaseModel, extra="forbid"):
    title: str
    goal: str = ""
    criteria: str = ""
    notes: str = ""
    depends: str = ""
    status: Literal["todo", "draft"] = "draft"
    from_todo: int | None = None


class TaskMerge(BaseModel, extra="forbid"):
    project_id: str
    task_ids: list[str]
    title: str
    close_sources: bool = False


class TaskAction(BaseModel, extra="forbid"):
    project_id: str
    task_id: str
    action: Literal["approve", "withdraw", "accept", "mark_review", "mark_done", "reject", "unreject", "close", "reopen", "archive", "unarchive", "dispatch", "undispatch", "redispatch", "halt", "unplan"]
    feedback: str = ""


class TaskEdit(BaseModel, extra="forbid"):
    project_id: str
    task_id: str
    title: str
    goal: str = ""
    criteria: str = ""
    notes: str = ""
    depends: str = ""


class TaskOrderMove(BaseModel, extra="forbid"):
    ids: list[str]
    target: str
    after: bool = False


class TaskTransfer(BaseModel, extra="forbid"):
    ids: list[str]
    target_id: str
    target: str | None = None
    after: bool = False


class TaskPackEntry(BaseModel, extra="forbid"):
    id: str
    name: str
    color: str
    tasks: list[str]


class TaskPackList(BaseModel, extra="forbid"):
    task_packs: list[TaskPackEntry]


class TaskRef(BaseModel, extra="forbid"):
    project_id: str
    task_id: str


class TaskPath(TaskRef):
    path: str = Field(min_length=1, max_length=1000)
    base: str = Field("", max_length=1000)


class TaskFeedback(TaskRef):
    entry_id: str | None = None
    version: str | None = None
    text: str


class TaskDependencyRemove(TaskRef):
    dependencies: list[str]


class PlannerPrompt(BaseModel, extra="forbid"):
    agent_id: int | None = None  # kept for older pages; prompts no longer bind a role to an agent
    project_ids: list[str] = []
    tasks: list[TaskRef] | None = None


class ExecutorPrompt(BaseModel, extra="forbid"):
    agent_id: int | None = None
    tasks: list[TaskRef] = []


class CLIDispatch(BaseModel, extra="forbid"):
    project_id: str
    stage: Literal["planning", "execution"]
    agent: str = ""
    tasks: list[str] = Field(default_factory=list, max_length=50)
    todos: list[int] = Field(default_factory=list, max_length=50)
    accept_directory: bool = False
    preview_token: str = Field(default="", max_length=64)
    replace_schedules: list[str] = Field(default_factory=list)


class ProjectOpen(BaseModel, extra="forbid"):
    app: Literal["code", "explorer"]


class ProjectTodoCreate(BaseModel, extra="forbid"):
    title: str
    notes: str = ""


class FileManagerSettings(BaseModel, extra="forbid"):
    path: str = ""
    args: str = ""


class TodoMoveItem(BaseModel, extra="forbid"):
    id: int = Field(gt=0)
    source_id: str


class TodoMove(BaseModel, extra="forbid"):
    target_id: str
    items: list[TodoMoveItem] = Field(min_length=1, max_length=100)

class ProjectTodoChange(BaseModel, extra="forbid"):
    title: str | None = None
    notes: str | None = None
    status: Literal["open", "done"] | None = None


def read_settings(home):
    path = Path(home) / "config.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else {}
        if not isinstance(raw, dict):
            raise ValueError("必须是 JSON 对象")
        return raw
    except (ValueError, AttributeError) as error:
        raise ValueError(f"config.json 格式有误：{error}") from error


def lifecycle_log(message):
    LOGGER.info("%s %s", datetime.now().astimezone().isoformat(timespec="seconds"), message)
    logs.logger.info("%s", message)


INTERNAL_ERROR = "服务器内部错误（HTTP 500），详情见日志"


class PageWatch:
    """Stop only after known pages send close notifications."""

    def __init__(self, on_idle, *, grace=600.0, stale=180.0, interval=2.0, clock=monotonic):
        self.on_idle, self.grace, self.stale, self.clock = on_idle, grace, stale, clock
        self.pages = {}
        self.silent = set()
        self.empty_since = None
        self.fired = Event()
        self.lock = Lock()
        self.interval = interval

    def beat(self, page):
        with self.lock:
            self.pages[page] = self.clock()
            self.silent.discard(page)
            self.empty_since = None

    def close(self, page):
        with self.lock:
            if self.pages.pop(page, None) is not None and not self.pages:
                self.empty_since = self.clock()
            self.silent.discard(page)

    def check(self):
        with self.lock:
            now = self.clock()
            for page, seen in self.pages.items():
                if now - seen >= self.stale and page not in self.silent:
                    lifecycle_log(f"网页 {page} 暂无心跳，继续运行")
                    self.silent.add(page)
            if self.fired.is_set() or self.empty_since is None or now - self.empty_since < self.grace:
                return False
            self.fired.set()
        self.on_idle()
        return True

    def start(self):
        def run():
            while not self.fired.wait(self.interval):
                self.check()
        Thread(target=run, name="page-watch", daemon=True).start()


class Previews:
    def __init__(self):
        self.records = {}

    def put(self, kind, value):
        now = monotonic()
        self.records = {token: entry for token, entry in self.records.items() if entry[0] > now}
        if len(self.records) >= 24:
            del self.records[next(iter(self.records))]
        token = token_urlsafe(24)
        self.records[token] = now + 900, kind, value
        return token

    def get(self, token, kind):
        record = self.records.get(token)
        if not record or record[0] < monotonic() or record[1] != kind:
            raise ValueError("预览已失效，请重新预览")
        return record[2]

    def discard(self, token):
        self.records.pop(token, None)


class CalendarRecordValues(BaseModel):
    title: str | None = None
    start_at: str | None = None
    end_at: str | None = None
    all_day: bool | None = None
    container_id: str | None = None
    location: str | None = None
    notes: str | None = None


class CalendarRecordOperation(BaseModel):
    mode: Literal["create", "merge", "combine", "schedule"]
    sources: list[str]
    event_id: str | None = None
    values: CalendarRecordValues = Field(default_factory=CalendarRecordValues)


class CalendarRecordBatch(BaseModel):
    operations: list[CalendarRecordOperation]
    replace_existing: bool = True


class CalendarRecordRemoval(BaseModel):
    source: str


class ExpiryValues(BaseModel):
    title: str | None = None
    start_date: str | None = None
    due_date: str | None = None
    duration_years: int | None = None
    duration_months: int | None = None
    duration_days: int | None = None
    calc_mode: str | None = None
    remind_days: int | None = None
    repeat: str | None = None
    notes: str | None = None
    calendar_id: str | None = None


class ExpirySyncTargetValues(BaseModel):
    calendar_id: str | None = None
    sync_all: bool = True
    delete_old: bool = False


class ExpiryRenewValues(BaseModel):
    use_prev_due: bool = True
    start_date: str | None = None
    due_date: str | None = None
    duration_years: int | None = None
    duration_months: int | None = None
    duration_days: int | None = None
    renewed_at: str | None = None
    notes: str | None = None


class ExpiryPeriodValues(BaseModel):
    notes: str = ""


def create_app(root=ROOT, connector_factory=None, *, on_exit=None, launcher_id=None, home=None, lifecycle=None):
    """``root`` is the application folder (code); ``home`` holds config.json and data/ (default: data_home())."""
    root = Path(root)
    home = Path(home) if home is not None else data_home()
    log_file = logs.setup(home)
    store = Store(home / "data" / "calendar.sqlite3")
    lock = RLock()
    previews = Previews()
    settings = read_settings(home)
    logs.logger.setLevel(logs.level_from(settings.get("log_level")))
    auto_exit = settings.get("auto_exit", True)
    if not isinstance(auto_exit, bool):
        raise ValueError("config.json 中的 auto_exit 必须是 true 或 false")
    registry = Registry(home / "data" / "workbench.sqlite3", sources_from(settings.get("project_sources")), home / "config.json")
    registry.scan()
    with store.transaction(workbench_path=registry.path) as db:
        db.execute(calendar_records.SCHEMA)
        expiries.ensure_schema(db)
        calendar_records.align_scheduled(db)

    def record_exit(reason):
        lifecycle_log(reason)
        if lifecycle is not None:
            lifecycle(reason)
        on_exit()

    def idle_exit():
        record_exit("网页已全部关闭，自动退出服务")

    watch = PageWatch(idle_exit) if on_exit is not None and auto_exit else None
    if watch:
        watch.start()
    auth = {}
    def has_running_cli_run():
        try:
            return cli_runs.has_running()
        except Exception:
            return False

    review_instance = uuid4().hex
    review_launch = ReviewLaunch(
        root, review_instance, home / "data",
        file_manager=registry.file_manager,
        active_cli_runs=has_running_cli_run,
    )

    @contextmanager
    def connect(*, include_contacts=None):
        if connector_factory:
            yield connector_factory()
            return
        client_id, _ = config(home)
        if client_id not in auth:
            auth[client_id] = OutlookAuth(client_id)
        if include_contacts is None:
            with store.transaction() as db:
                include_contacts = setting(db, "outlook_contacts_enabled") == "1"
        with httpx.Client(timeout=30, follow_redirects=False) as client:
            yield Outlook(auth[client_id], client, include_contacts=include_contacts)

    version = VersionCheck(root, active_cli_runs=lambda: cli_runs.has_running(),
                           restart=lambda: review_launch.schedule_self_restart(None, root))

    quota_stop = Event()
    quota_wake = Event()
    quota_queue_lock = RLock()
    quota_pending_ids = set()
    quota_last_trigger = {}
    quota_worker_active = [False]
    task_status_snapshot = {}
    task_status_initialized = [False]

    def _match_quota_agent_ids(raw_name, catalog):
        text = str(raw_name or "").strip().casefold()
        candidates = [item for item in catalog if supports_quota(item)
                      and (not cli_runtime.is_enabled(item.id) or is_quota_eligible(item))]
        if text:
            for item in candidates:
                if item.id.casefold() in text or item.name.casefold() in text:
                    return [item.id] if item.quota_auto_refresh else []
            if "agy" in text:
                for item in candidates:
                    if item.id == "antigravity":
                        return [item.id] if item.quota_auto_refresh else []
        return [item.id for item in candidates if item.quota_auto_refresh]

    def _run_quota_worker():
        from time import monotonic, sleep
        while True:
            with quota_queue_lock:
                if not quota_pending_ids:
                    quota_worker_active[0] = False
                    return
                batch_ids = list(quota_pending_ids)
                quota_pending_ids.clear()
            cfg = cli_settings()
            if cfg.quota_refresh_mode != "after_run":
                continue
            by_id = {item.id: item for item in cfg.catalog()}
            agents = [
                by_id[aid] for aid in batch_ids
                if aid in by_id and supports_quota(by_id[aid]) and by_id[aid].quota_auto_refresh
                and (not cli_runtime.is_enabled(aid) or is_quota_eligible(by_id[aid]))
            ]
            if not agents:
                continue
            deadline = monotonic() + 10.0
            while not quota_stop.is_set():
                try:
                    agent_quotas.refresh(agents, home, only_stale=False)
                    break
                except agent_usage.UsageUnavailable as error:
                    status_code = getattr(error, "status", "")
                    if status_code == "busy" or "busy" in str(error).casefold() or "正在" in str(error):
                        if monotonic() < deadline:
                            sleep(0.05)
                            continue
                    break

    def schedule_quota_refresh(agent_ids, *, min_cooldown=0.0):
        from time import monotonic
        if not agent_ids:
            return
        cfg = cli_settings()
        if cfg.quota_refresh_mode != "after_run":
            return
        now = monotonic()
        accepted = []
        with quota_queue_lock:
            for aid in agent_ids:
                last = quota_last_trigger.get(aid, 0.0)
                if min_cooldown > 0 and now - last < min_cooldown:
                    continue
                quota_last_trigger[aid] = now
                accepted.append(aid)
            if not accepted:
                return
            quota_pending_ids.update(accepted)
            if quota_worker_active[0]:
                return
            quota_worker_active[0] = True
        Thread(target=_run_quota_worker, name="agent-quota-after-run", daemon=True).start()

    def observe_task_transitions(tasks):
        matched = set()
        catalog = None
        with quota_queue_lock:
            first_seen = not task_status_initialized[0]
            for task in tasks:
                key = (task.get("project_id", ""), task.get("id", ""))
                curr = task.get("status", "")
                prev = task_status_snapshot.get(key)
                task_status_snapshot[key] = curr
                if first_seen or prev is None or prev == curr:
                    continue
                if prev in {"todo", "planning"} and curr == "draft":
                    raw_agent = task.get("planner") or task.get("author", "")
                elif prev in {"approved", "queued", "in-progress"} and curr in {"review", "done"}:
                    raw_agent = task.get("executor", "")
                else:
                    continue
                if catalog is None:
                    catalog = cli_settings().catalog()
                matched.update(_match_quota_agent_ids(raw_agent, catalog))
            if first_seen:
                task_status_initialized[0] = True
        if matched:
            schedule_quota_refresh(matched, min_cooldown=15.0)

    def quota_ttl(settings=None):
        cfg = settings or cli_settings()
        if cfg.quota_refresh_mode == "interval":
            return timedelta(minutes=cfg.quota_refresh_interval_minutes)
        return None

    def refresh_quota_quietly(agents, *, only_stale=False):
        agents = [agent for agent in agents if supports_quota(agent) and agent.quota_auto_refresh]
        if not agents:
            return
        try:
            agent_quotas.refresh(agents, home, only_stale=only_stale)
        except agent_usage.UsageUnavailable:
            pass

    def on_cli_run_finish(agent_id, _stage, _result):
        cfg = cli_settings()
        if cfg.quota_refresh_mode != "after_run":
            return
        agent = next((item for item in cfg.catalog() if item.id == agent_id), None)
        if not agent or not supports_quota(agent) or not agent.quota_auto_refresh:
            return
        if cli_runtime.is_enabled(agent.id) and not is_quota_eligible(agent):
            return
        schedule_quota_refresh([agent.id], min_cooldown=0.0)

    def quota_interval_loop():
        while not quota_stop.is_set():
            cfg = cli_settings()
            if cfg.quota_refresh_mode != "interval":
                quota_wake.wait()
                quota_wake.clear()
                continue
            interval_sec = max(60, cfg.quota_refresh_interval_minutes * 60)
            if quota_wake.wait(timeout=interval_sec):
                quota_wake.clear()
                continue
            if quota_stop.is_set():
                break
            cfg = cli_settings()
            if cfg.quota_refresh_mode != "interval":
                continue
            eligible = [
                agent for agent in cfg.catalog()
                if supports_quota(agent) and agent.quota_auto_refresh
                and (not cli_runtime.is_enabled(agent.id) or is_quota_eligible(agent))
            ]
            refresh_quota_quietly(eligible, only_stale=False)

    @asynccontextmanager
    async def lifespan(_app):
        if connector_factory is None:
            version.start()
        schedule_stop.clear()
        with lock, TASK_CHANGES:
            schedules.recover()
        scheduler = Thread(target=schedule_loop, name="cli-schedule", daemon=True)
        scheduler.start()
        quota_stop.clear()
        quota_wake.clear()
        Thread(target=quota_interval_loop, name="agent-quota-scheduler", daemon=True).start()
        startup_cfg = cli_settings()
        if startup_cfg.quota_refresh_mode != "manual":
            Thread(target=lambda: refresh_quota_quietly(
                [agent for agent in startup_cfg.catalog() if supports_quota(agent) and agent.quota_auto_refresh],
                only_stale=True
            ), name="agent-quota-startup", daemon=True).start()
        try:
            yield
        finally:
            schedule_stop.set()
            scheduler.join()
            quota_stop.set()
            quota_wake.set()
            version.stop()
            cli_runs.close()

    schedules = ScheduleStore(home / "data" / "cli-schedules.json")
    schedule_stop = Event()

    def schedule_timezone():
        offset = datetime.now().astimezone().utcoffset() or timedelta(0)
        total = int(offset.total_seconds() // 60)
        sign = "+" if total >= 0 else "-"
        hours, minutes = divmod(abs(total), 60)
        return f"UTC{sign}{hours:02d}:{minutes:02d}"

    def schedule_quota_summary(quota):
        return {
            "status": quota.get("status", "failed"),
            "reason": quota.get("reason", ""),
            "updated": quota.get("updated"),
            "windows": [
                {"label": window.get("label", ""), "remaining": window.get("remaining"),
                 "unit": window.get("unit", "%"), "window_minutes": window.get("window_minutes"),
                 "reset": window.get("reset")}
                for window in quota.get("windows", [])
            ],
        }

    def active_schedule_metadata():
        with lock, TASK_CHANGES:
            rows = schedules.read()
        names = {agent.id: agent.name for agent in cli_settings().catalog()}
        rank = {"pending": 0, "starting": 1, "missed": 2}
        chosen = {}
        for row in rows:
            status = row.get("status")
            if status not in rank:
                continue
            dispatch = row["dispatch"]
            stage = cli_settings().stage_choice(dispatch["stage"], dispatch["agent"])
            model, effort = stage.model, stage.effort
            if dispatch["agent"] == "antigravity":
                model, effort = agent_cli.normalize_antigravity_model(model, effort)
            meta = {
                "id": row["id"], "stage": dispatch["stage"], "agent": dispatch["agent"],
                "agent_name": names.get(dispatch["agent"], dispatch["agent"]),
                "due": row["due"], "status": status, "source": row.get("source", "manual"),
                "model": model or "CLI 默认", "effort": effort or "",
                **({"cycle": row["cycle"]} if row.get("cycle") else {}),
            }
            for task_id in dispatch["tasks"]:
                key = (dispatch["project_id"], task_id)
                previous = chosen.get(key)
                if (previous is None or rank[status] < rank[previous["status"]]
                        or (rank[status] == rank[previous["status"]] and meta["due"] >= previous["due"])):
                    chosen[key] = {**meta}
        return chosen

    def attach_task_schedules(task, meta_by_task):
        meta = meta_by_task.get((task.get("project_id"), task.get("id")))
        task["schedule"] = meta
        task["scheduled_at"] = meta["due"] if meta and meta["status"] in {"pending", "starting"} else None

    from workbench.usage_history import QuotaHistory
    quota_history = QuotaHistory(home / "data" / "quota-history.sqlite3")
    agent_quotas = agent_usage.QuotaCache(quota_history)
    cli_runtime = agent_cli.CLIRuntimeState()
    def on_cli_quota(agent_id):
        agent = next((item for item in cli_settings().catalog() if item.id == agent_id), None)
        if agent and supports_quota(agent) and agent.quota_auto_refresh:
            refresh_quota_quietly([agent], only_stale=False)

    cli_runs = agent_dispatch.RunStore(home / "data" / "agent-cli.sqlite3", on_finish=on_cli_run_finish, on_quota=on_cli_quota, task_lock=TASK_CHANGES, reattach=False)
    app = FastAPI(title="AI Agent 工作台", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.schedules = schedules
    app.state.agent_quotas = agent_quotas
    app.state.cli_runtime = cli_runtime
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=list(HOSTS))
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.get("/api/version")
    def app_version():
        return version.info()

    @app.post("/api/version/check")
    def check_app_version():
        return version.check()

    @app.middleware("http")
    async def local_requests(request: Request, call_next):
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            origin = request.headers.get("origin")
            if request.headers.get("sec-fetch-site") == "cross-site" or (
                origin and urlsplit(origin).netloc != request.headers.get("host")
            ):
                return JSONResponse({"detail": "只接受本机页面发出的操作"}, status_code=403)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        return response

    def request_line(request):
        return f"{request.method} {request.url.path}"

    @app.exception_handler(ValueError)
    async def invalid_request(request, error):
        logs.logger.warning("%s → 400 %s", request_line(request), error)
        return JSONResponse({"detail": str(error)}, status_code=400)

    @app.exception_handler(KeyError)
    async def missing(request, error):
        detail = error.args[0] if error.args else "不存在"
        logs.logger.warning("%s → 404 %s", request_line(request), detail)
        return JSONResponse({"detail": detail}, status_code=404)

    @app.exception_handler(Exception)
    async def unexpected(request, error):
        # Starlette re-raises after this response, so uvicorn still prints it to launcher.log too.
        logs.logger.error("%s → 500 %s: %s\n%s", request_line(request), type(error).__name__, error,
                          "".join(traceback.format_exception(error)).rstrip())
        return JSONResponse({"detail": f"{INTERNAL_ERROR}：{type(error).__name__}: {error}", "log": True},
                            status_code=500)

    @app.exception_handler(ConnectorError)
    async def connector_error(request, error):
        LOGGER.warning("Outlook 操作失败：%s", error)
        logs.logger.warning("%s → Outlook 操作失败：%s", request_line(request), error)
        with store.transaction() as db:
            log(db, "error", str(error))
        return JSONResponse({"detail": str(error)}, status_code=401 if error.status == 401 else 502)

    @app.get("/")
    def index():
        return FileResponse(STATIC / "index.html")

    def static_asset_version() -> str:
        entries = [
            f"{path.name}:{stat.st_mtime_ns}:{stat.st_size}"
            for path in sorted(STATIC.iterdir())
            if path.is_file() and (stat := path.stat())
        ]
        return hashlib.sha1("\n".join(entries).encode("utf-8")).hexdigest()[:12]

    @app.get("/api/runtime")
    def runtime():
        return {"launcher_id": launcher_id, "instance": review_instance, "static_version": static_asset_version()}

    @app.post("/api/exit")
    def exit_app(background: BackgroundTasks, restart_pid: int | None = None,
                 restart_command: Annotated[str, Query(max_length=1024)] = ""):
        if on_exit is None:
            raise HTTPException(status_code=409, detail="请通过 Windows 启动文件运行程序后使用网页退出。")
        reason = "用户点击退出"
        if restart_pid is not None:
            reason = f"启动脚本请求重启（PID {restart_pid}，{restart_command}）"
        background.add_task(record_exit, reason)
        return {"ok": True}

    @app.post("/api/pages/{page}/beat")
    def page_beat(page: str):
        if watch:
            watch.beat(page[:64])
        result = {"auto_exit": watch is not None, "static_version": static_asset_version()}
        if lifecycle is not None:
            result.update(pid=getpid(), started=lifecycle.started, previous_exit=lifecycle.previous_exit)
        return result

    @app.post("/api/pages/{page}/close")
    def page_close(page: str):
        if watch:
            watch.close(page[:64])
        return {"ok": True}

    @app.get("/api/state")
    def state():
        with store.read(workbench_path=registry.path) as db:
            try:
                client_id, allow = config(home)
                config_error = ""
            except ValueError as error:
                client_id, allow = "", {kind: [] for kind in CONTAINERS}
                config_error = str(error)
            logs = [dict(row) for row in db.execute("SELECT * FROM sync_log ORDER BY id DESC LIMIT 30")]
            backups = [dict(row) for row in db.execute("SELECT id, at FROM snapshots ORDER BY id DESC")]
            return dict(
                items=list_items(db), catalog=metadata(db), today=today().isoformat(),
                calendar_records=calendar_records.records(db),
                can_undo=db.execute("SELECT 1 FROM undo_log LIMIT 1").fetchone() is not None,
                configured=bool(client_id) or connector_factory is not None, allow=allow,
                config_error=config_error, logs=logs, backups=backups, can_exit=on_exit is not None,
                contacts_enabled=setting(db, "outlook_contacts_enabled") == "1",
                moved={row["local_id"]: row["project_name"] for row in db.execute(
                    "SELECT local_id, project_name FROM moved_to_project")},
            )

    @app.post("/api/items")
    def add(values: Values):
        with lock, store.transaction() as db:
            item = new_item(db, values.model_dump(exclude_unset=True), metadata(db))
            record_undo(db, {item["local_id"]: None})
            return item

    @app.patch("/api/items/{identifier}")
    def update(identifier: str, values: Values):
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            before = get_item(db, identifier)
            result = edit(db, before.copy(), values.model_dump(exclude_unset=True), catalog)
            if before != result:
                changes = {identifier: before}
                calendar_records.sync_scheduled(db, result, before, changes, catalog)
                record_undo(db, changes)
            return result

    @app.post("/api/bulk")
    def batch(body: BulkAction):
        if body.action == "set":
            if not isinstance(body.value, dict):
                raise ValueError("请选择要设置的字段")
            value = Values.model_validate(body.value).model_dump(exclude_unset=True)
            if set(value) - EDITABLE:
                raise ValueError("包含不可编辑字段")
        elif body.action in ("days", "minutes"):
            try:
                value = int(body.value)
            except (ValueError, TypeError):
                raise ValueError("请输入整数偏移量") from None
            if abs(value) > 100000:
                raise ValueError("偏移量过大")
        elif body.action == "time":
            if not isinstance(body.value, str):
                raise ValueError("请填写统一起止时间")
            value = body.value
        else:
            value = None
        with lock, store.transaction(workbench_path=registry.path) as db:
            return {"changed": bulk(db, body.ids, body.action, value, body.confirmation,
                                    after_edit=calendar_records.sync_scheduled)}

    @app.post("/api/table/changes")
    def save_table(body: TableChanges):
        existing = [row.id for row in body.rows if not isinstance(row, TableCreate)]
        if len(set(existing)) != len(existing):
            raise ValueError("同一条目只能操作一次")
        confirm_deletion(sum(isinstance(row, TableDelete) for row in body.rows), body.confirmation)
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            changes = {}
            for index, row in enumerate(body.rows, 1):
                try:
                    if isinstance(row, TableCreate):
                        values = row.values.model_dump(exclude_unset=True)
                        if values.get("kind") not in ("event", "todo"):
                            raise ValueError("请选择日程或待办")
                        item = new_item(db, values, catalog)
                        changes[item["local_id"]] = None
                        continue
                    before = get_item(db, row.id)
                    if before["kind"] not in ("event", "todo"):
                        raise ValueError("表格仅支持日程和待办")
                    item = before.copy()
                    if isinstance(row, TableDelete):
                        delete_item(db, item)
                    else:
                        edit(db, item, row.values.model_dump(exclude_unset=True), catalog)
                    if before != item:
                        changes.setdefault(row.id, before)
                        calendar_records.sync_scheduled(db, item, before, changes, catalog)
                except ValueError as error:
                    raise ValueError(f"第 {index} 条改动：{error}") from error
            record_undo(db, changes)
            return {"changed": len(changes)}

    @app.post("/api/items/{identifier}/restore")
    def undelete(identifier: str):
        with lock, store.transaction() as db:
            restore(db, get_item(db, identifier))
            return {"ok": True}

    @app.post("/api/undo")
    def revert():
        with lock, store.transaction(workbench_path=registry.path) as db:
            undo(db, restore_calendar_records=calendar_records.restore_records)
            return {"ok": True}

    @app.post("/api/items/{identifier}/revert")
    def revert_item(identifier: str):
        with lock, store.transaction() as db:
            revert_pending(db, get_item(db, identifier))
            return {"ok": True}

    @app.post("/api/import/preview")
    def import_preview(file: UploadFile | None = File(None), text: str = Form("")):
        data = file.file.read(MAX_UPLOAD + 1) if file else text.encode()
        if len(data) > MAX_UPLOAD:
            raise ValueError("文件或粘贴内容超过 8 MB")
        try:
            rows = source_rows(data, (file.filename or "") if file else "")
        except (OSError, BadZipFile, InvalidFileException) as error:
            raise ValueError("无法读取文件，请检查文件格式") from error
        except Exception as error:
            raise ValueError(f"无法解析导入文件：{error}") from error
        if len(rows) > 10000:
            raise ValueError("一次最多导入 10,000 行")
        with lock, store.transaction() as db:
            result = prepare(db, rows)
            return {"rows": result, "token": previews.put("import", (rows, dump(result)))}

    @app.post("/api/items/move-to-project")
    def move_to_project(body: MoveToProject):
        """Copy Outlook todos into a project and queue their completion for Outlook."""
        project = project_of(body.project_id)
        if project["missing"]:
            raise ValueError("项目目录不存在，无法写入待办")
        moved = 0
        with lock, store.transaction() as db:
            items = [get_item(db, identifier) for identifier in dict.fromkeys(body.ids)]
            for item in items:
                if item["kind"] != "todo":
                    raise ValueError(f"「{item['title']}」不是待办")
                editable(item)
            catalog = metadata(db)
            changes, previous_moves = {}, {}
            moved_date = today().isoformat()
            for item in items:
                lines = [item["notes"].strip()] if item.get("notes", "").strip() else []
                origin = "来自 Outlook 待办" + (f"「{item['container_name']}」" if item.get("container_name") else "")
                if item.get("due_date"):
                    origin += f"，原截止 {item['due_date']}"
                lines.append(origin)
                identifier = item["local_id"]
                previous = db.execute("SELECT * FROM moved_to_project WHERE local_id=?", (identifier,)).fetchone()
                done = item["status"] == "completed"
                if done and previous and previous["project_id"] == project["id"]:
                    continue
                changes[identifier] = item.copy()
                previous_moves[identifier] = list(previous) if previous else None
                complete_outlook_todo(db, item, f"已移到项目「{project['name']}」（{moved_date}）", catalog)
                todo = registry.add_todo(project["id"], item["title"], "\n\n".join(lines),
                                         status="done" if done else "open")
                db.execute("INSERT OR REPLACE INTO moved_to_project VALUES (?, ?, ?, ?, ?)",
                           (identifier, project["id"], project["name"], todo["id"], moved_date))
                moved += 1
            record_undo(db, changes, moved_to_project=previous_moves)
        return {"moved": moved, "project_name": project["name"]}

    def quick_check(rows):
        """Run typed rows through the import checks: per row status new / duplicate / error and a message."""
        with store.read() as db:
            checked = prepare(db, as_import_rows(rows), quick_allow=config(home)[1])
        return [{"status": result["status"], "message": result["message"]} for result in checked]

    @app.post("/api/quick/parse")
    def quick_parse(body: QuickText):
        rows = parse_text(body.text, today(), body.kind)
        if not rows:
            raise ValueError("没有可识别的内容")
        return {"rows": rows, "checks": quick_check(rows)}

    @app.post("/api/quick/check")
    def quick_validate(body: QuickRows):
        return {"checks": quick_check([row.model_dump() for row in body.rows])}

    @app.post("/api/quick/add")
    @app.post("/api/quick/commit", include_in_schema=False)
    def quick_commit(body: QuickRows):
        rows = [row.model_dump() for row in body.rows]
        with lock, store.transaction() as db:
            checked = prepare(db, as_import_rows(rows), quick_allow=config(home)[1])
            created = commit_import(db, checked, False)
        return {"created": created, "checks": [{"status": result["status"], "message": result["message"]}
                                               for result in checked]}

    @app.post("/api/import/commit")
    def import_confirm(body: ImportConfirmation):
        with lock, store.transaction() as db:
            rows, expected = previews.get(body.token, "import")
            result = prepare(db, rows)
            if dump(result) != expected:
                raise ValueError("本地数据已变化，请重新预览导入")
            changed = commit_import(db, result, body.create_categories)
            previews.discard(body.token)
            return {"created": changed}

    @app.post("/api/outlook/login")
    def login():
        with lock, connect() as connector:
            if not connector_factory:
                connector.login()
            with store.transaction() as db:
                bind_account(db, connector)
                log(db, "login", "Outlook 已连接")
        return {"ok": True}

    @app.post("/api/outlook/contacts/connect")
    def connect_contacts():
        with lock, connect(include_contacts=True) as connector:
            if not connector_factory:
                connector.login()
                connector.request("GET", "/me/contacts?$select=id&$top=1")
            with store.transaction() as db:
                bind_account(db, connector)
                set_setting(db, "outlook_contacts_enabled", "1")
                log(db, "login", "Outlook 联系人权限已启用")
        return {"ok": True}

    job_lock = Lock()
    sync_slot = Lock()
    current_job = None

    @app.get("/api/outlook/job")
    def outlook_job():
        with job_lock:
            with store.read() as db:
                history = json.loads(setting(db, "outlook_job_history") or "[]")
            return {"job": current_job or (history[0] if history else None), "history": history}

    def start_outlook_job(kind, operation, **metadata):
        nonlocal current_job
        with job_lock:
            if not sync_slot.acquire(blocking=False):
                raise HTTPException(status_code=409, detail="正在同步，请稍候")
            job = {"id": str(uuid4()), "kind": kind, "status": "queued",
                   "started": None, "ended": None, **metadata}
            current_job = job

        def run():
            nonlocal current_job
            with job_lock:
                job.update(status="running", started=datetime.now(CHINA).isoformat())
            try:
                result = {"status": "success", "result": operation()}
            except (ConnectorError, ValueError, KeyError) as error:
                result = {"status": "failed", "error": str(error)}
            except Exception:
                LOGGER.error("Outlook 后台作业异常")
                result = {"status": "failed", "error": "Outlook 同步失败，请重试"}
            try:
                with store.transaction() as db:
                    history = json.loads(setting(db, "outlook_job_history") or "[]")
                    finished = dict(job, **result, ended=datetime.now(CHINA).isoformat())
                    set_setting(db, "outlook_job_history", dump([finished, *history[:19]]))
            finally:
                with job_lock:
                    current_job = None
                    sync_slot.release()

        try:
            Thread(target=run, name="outlook-sync", daemon=True).start()
        except RuntimeError:
            with job_lock:
                current_job = None
                sync_slot.release()
            raise HTTPException(status_code=503, detail="无法启动 Outlook 作业，请重试") from None
        return {"id": job["id"], "kind": kind, "status": "queued"}

    @app.post("/api/outlook/job/pull", status_code=202)
    def start_pull(sync: bool = False):
        return start_outlook_job("sync" if sync else "pull", run_outlook_pull)

    @app.post("/api/outlook/job/push", status_code=202)
    def start_push(body: PushConfirmation):
        return start_outlook_job("push", lambda: run_outlook_push(body), automatic=body.automatic)

    @app.post("/api/outlook/pull")
    def outlook_pull():
        with direct_outlook_slot():
            return run_outlook_pull()

    @contextmanager
    def direct_outlook_slot():
        if not sync_slot.acquire(blocking=False):
            raise HTTPException(status_code=409, detail="正在同步，请稍候")
        try:
            yield
        finally:
            sync_slot.release()

    def run_outlook_pull():
        def sync_pulled_todos(db, old):
            previous = {item["local_id"]: item for item in old if item["kind"] == "todo"}
            catalog = metadata(db)
            changes = {}
            for item in list_items(db):
                before = previous.get(item["local_id"])
                if before:
                    calendar_records.sync_scheduled(db, item, before, changes, catalog)
            record_undo(db, changes)

        with connect() as connector:
            return pull(store, connector, workbench_path=registry.path, after_pull=sync_pulled_todos)

    @app.post("/api/outlook/preview")
    def outlook_preview():
        with lock, store.transaction() as db:
            client_id, allow = config(home)
            preview = plan(db, allow)
            return {**preview, "token": previews.put("push", dump([client_id, allow, preview]))}

    @app.post("/api/outlook/categories/preview")
    def category_preview(body: CategoryChanges):
        changes = [entry.model_dump() for entry in body.changes]
        with lock, store.transaction() as db:
            client_id, allow = config(home)
            rows = plan_categories(db, changes, allow)
            saved = (changes, dump([client_id, allow, setting(db, "outlook_account"), rows]))
            return {"rows": rows, "token": previews.put("categories", saved)}

    @app.post("/api/outlook/categories/push")
    def category_push(body: PushConfirmation):
        with lock:
            with store.transaction() as db:
                client_id, allow = config(home)
                changes, expected = previews.get(body.token, "categories")
                rows = plan_categories(db, changes, allow)
                if dump([client_id, allow, setting(db, "outlook_account"), rows]) != expected:
                    raise ValueError("本地数据或配置已变化，请重新预览")
                if any(row["operation"] == "delete" for row in rows) and body.confirmation != "删除":
                    raise ValueError("请输入「删除」确认账户级分类删除")
                previews.discard(body.token)
            with connect() as connector:
                return {"rows": push_categories(store, connector, rows)}

    @app.post("/api/outlook/push")
    def outlook_push(body: PushConfirmation):
        with direct_outlook_slot():
            return run_outlook_push(body)

    def run_outlook_push(body):
        with lock:
            with store.transaction() as db:
                client_id, allow = config(home)
                expected = previews.get(body.token, "push")
                preview = plan(db, allow)
                if body.automatic and (not preview["safe"] or dump([client_id, allow, preview]) != expected):
                    raise ValueError("本次推送需要确认，请重新预览")
                if dump([client_id, allow, preview]) != expected:
                    raise ValueError("本地数据或配置已变化，请重新预览")
                if not any(not row["blocked"] for row in preview["rows"]):
                    raise ValueError("没有可以推送的条目")
                if preview["deletes"] > 10 and body.confirmation != "删除":
                    raise ValueError("请手动输入「删除」确认")
                previews.discard(body.token)
            with connect() as connector:
                result = push(store, connector, preview)
            return result

    @app.post("/api/items/{identifier}/resolve")
    def item_conflict(identifier: str, body: Resolution):
        with lock, store.transaction() as db:
            resolve(db, get_item(db, identifier), body.choice, body.fields, body.target)
            return {"ok": True}

    @app.post("/api/items/{identifier}/recover")
    def recover_creation(identifier: str, body: CreationRecovery):
        with lock, store.transaction() as db:
            recover(db, get_item(db, identifier), body)
            return {"ok": True}

    @app.get("/api/backups/{identifier}")
    def get_backup(identifier: int):
        with store.transaction() as db:
            row = db.execute("SELECT at, items FROM snapshots WHERE id=?", (identifier,)).fetchone()
            if not row:
                raise HTTPException(status_code=404, detail="备份不存在")
            return JSONResponse({"at": row["at"], "items": json.loads(row["items"])}, headers={
                "Content-Disposition": f'attachment; filename="outlook-backup-{identifier}.json"',
            })

    @app.get("/api/workload/tokens")
    def workload_tokens(start: str, end: str, agent: str | None = None,
                        project: str | None = None, task: str | None = None):
        from workbench import token_usage
        try:
            return token_usage.query(cli_runs, start, end, agent, project, task)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error

    @app.get("/api/workload/quota")
    def workload_quota(start: str, end: str, agent: str | None = None):
        try:
            return quota_history.query(start, end, agent)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error

    @app.get("/api/workload")
    def workload(start: str, end: str):
        try:
            first, last = workload_range(start, end)
        except ValueError as error:
            raise HTTPException(422, "日期应为 YYYY-MM-DD，范围须为 1 至 400 天") from error
        with store.read() as db:
            items, catalog = list_items(db), metadata(db)
        years = set()
        years_by_kind = {}
        rows = workload_entries(first, last, datetime.now(CHINA), registry.projects(),
                                registry.todos(status="done"), items, catalog, years=years,
                                years_by_kind=years_by_kind)
        return {
            "entries": rows,
            "years": sorted(years, reverse=True),
            "years_by_kind": {kind: sorted(values, reverse=True) for kind, values in years_by_kind.items()},
        }

    @app.get("/api/projects")
    def list_projects(activity: bool = True, git: bool = True, scan: bool = True):
        if scan:
            registry.scan(force=False)
        projects = registry.projects()
        infos = git_infos(project["path"] for project in projects if not project["missing"]) if git else {}
        projects = with_activity(projects, infos) if activity else projects
        projects = [{**project, "git": infos.get(str(project["path"])) if (git and not project["missing"]) else None,
                     "agent_lock": project_agent_lock(project) if git else None} for project in projects]
        return {"projects": projects, "sources": registry.sources,
                "missing_sources": registry.missing_sources(),
                "states": registry.states, "extra_paths": registry.extra_paths}

    @app.get("/api/projects/{identifier}/relink-candidates")
    def relink_candidates(identifier: str):
        return {"candidates": registry.relink_candidates(identifier)}

    @app.post("/api/projects/{identifier}/relink")
    def relink_project(identifier: str, body: RelinkTarget):
        return registry.relink(identifier, body.path)

    @app.post("/api/project-relink/plan")
    def relink_plan(body: RelinkPlanRequest):
        return registry.auto_relink_plan(body.ids)

    @app.post("/api/project-relink/apply")
    def relink_batch(body: RelinkBatch):
        return registry.relink_many([pair.model_dump() for pair in body.pairs])

    @app.post("/api/project-relink/undo")
    def relink_undo(body: UndoToken):
        return registry.undo_relink(body.token)

    @app.post("/api/projects/{identifier}/unregister")
    def unregister_project(identifier: str):
        return registry.unregister(identifier)

    @app.get("/api/projects/{identifier}/todos.md")
    def export_project_todos(identifier: str):
        project, text = registry.open_todos_markdown(identifier)
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", project["name"]) + "-待办.md"
        from urllib.parse import quote
        return Response(text or "# 项目待办\n\n（没有待办）\n", media_type="text/markdown; charset=utf-8",
                        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})

    @app.get("/api/project-sources/candidates")
    def source_candidates(path: str):
        return {"candidates": registry.source_candidates(path)}

    @app.post("/api/project-sources/relocate")
    def relocate_source(body: SourceRelocation):
        return registry.relocate_source(body.path, body.new_path)

    @app.post("/api/projects/rescan")
    def rescan_projects():
        return {"discovered": registry.scan()}

    @app.get("/api/projects/discoveries")
    def project_discoveries():
        registry.scan(force=False)
        return {"projects": registry.new_project_notices()}

    @app.post("/api/projects/discoveries/activate")
    def activate_discoveries(ids: list[str]):
        return {"activated": registry.activate_discoveries(ids)}

    @app.post("/api/projects/discoveries/dismiss")
    def dismiss_discoveries(ids: list[str]):
        registry.dismiss_discoveries(ids)
        return {"ok": True}

    @app.get("/api/project-states")
    def get_project_states():
        return {"states": registry.states}

    @app.put("/api/project-states")
    def put_project_states(body: StateList):
        return {"states": registry.set_states([entry.model_dump() for entry in body.states], move_to=body.move_to)}

    @app.get("/api/settings/status-colors")
    def get_status_colors():
        return {"presets": STATUS_PRESETS, "default_preset_id": DEFAULT_STATUS_PRESET, **registry.status_colors()}

    @app.put("/api/settings/status-colors")
    def put_status_colors(body: StatusColorsBody):
        try:
            result = registry.set_status_colors(preset_id=body.preset_id, task_colors=body.task_colors,
                                                project_colors=body.project_colors)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))
        return {**result, "presets": STATUS_PRESETS, "default_preset_id": DEFAULT_STATUS_PRESET,
                "states": registry.states}

    @app.post("/api/projects")
    def change_projects(body: ProjectChange):
        return {"projects": registry.update(body.ids, status=body.status, note=body.note)}

    @app.put("/api/projects/{identifier}/schedule")
    def put_project_schedule(identifier: str, body: ProjectSchedule):
        return registry.set_schedule(identifier, body.start, body.end)

    @app.post("/api/projects/{identifier}/rename")
    def rename_project(identifier: str, body: ProjectRename):
        if body.dry_run:
            return registry.rename_plan(identifier, body.name, protected=[ROOT])
        return registry.rename(identifier, body.name, protected=[ROOT])

    def cli_settings():
        return agent_cli.Settings.model_validate(registry.config().get("agent_cli", {}))

    def sync_running_agents():
        with TASK_CHANGES:
            for run in cli_runs.active_runs():
                if run["result"] == "running":
                    cli_runtime.mark_running(run["agent"])

    def cli_settings_response(settings):
        sync_running_agents()
        agents = settings.catalog()
        return {
            **settings.model_dump(),
            "agents": [
                {
                    **agent.model_dump(),
                    "supports_quota": supports_quota(agent),
                    "enabled": cli_runtime.is_enabled(agent.id),
                    "probe": cli_runtime.get_probe(agent.id),
                    "models": cli_runtime.get_models(agent.id),
                }
                for agent in agents
            ],
            "commands": {key: command for key, (_, command) in agent_cli.BUILTINS.items()},
            "efforts": agent_cli.EFFORTS,
            "permissions": {key: list(modes.keys()) for key, modes in agent_cli.PERMISSIONS.items()},
            "quota_sources": {key: label for key, label in agent_usage.SOURCES.items()},
            "missing": [agent.id for agent in agents if not agent_cli.resolve(agent)],
        }

    @app.put("/api/settings/outlook-targets")
    def put_outlook_targets(body: dict):
        if set(body) != set(CONTAINERS):
            raise HTTPException(status_code=422, detail="请提交所有同步目标类型")
        if any(not isinstance(ids, list) or any(not isinstance(key, str) or not key.strip() for key in ids)
               for ids in body.values()):
            raise HTTPException(status_code=422, detail="同步目标必须为 ID 数组")
        with lock:
            config(home)
            registry.write_config("write_allowlist", {CONTAINERS[kind]: list(dict.fromkeys(ids)) for kind, ids in body.items()})
        return config(home)[1]

    @app.get("/api/settings/agent-cli")
    def get_agent_cli_settings():
        return cli_settings_response(cli_settings())

    @app.put("/api/settings/agent-cli")
    def put_agent_cli_settings(body: dict):
        try:
            checked = agent_cli.Settings.model_validate(body)
            checked.validate_references()
            for agent in checked.catalog():
                if agent.quota_retry_mode == "deadline" and datetime.fromisoformat(agent.quota_retry_deadline) <= datetime.now().astimezone():
                    raise ValueError("续跑截止时间必须晚于当前时间")
        except ValidationError as error:
            messages = [issue["msg"] for issue in error.errors(include_input=False)]
            raise HTTPException(status_code=422, detail="；".join(messages)) from None
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from None
        old_agents = cli_settings().catalog()
        registry.write_config("agent_cli", checked.model_dump())
        cli_runtime.sync_settings(old_agents, checked.catalog())
        quota_wake.set()
        with lock, TASK_CHANGES:
            schedules.cancel_auto({a.id for a in checked.catalog() if a.quota_auto_resume})
        return cli_settings_response(checked)

    @app.put("/api/settings/agent-cli/{agent_id}/quota-auto-refresh")
    def set_agent_quota_auto_refresh(agent_id: str, body: QuotaAutoRefreshBody):
        settings = cli_settings()
        catalog = settings.catalog()
        if not any(item.id == agent_id for item in catalog):
            raise HTTPException(status_code=404, detail="找不到指定的 Agent，请先保存配置")
        agents = [agent.model_dump() for agent in settings.agents]
        entry = next((item for item in agents if item["id"] == agent_id), None)
        if entry is None:
            base = next(item for item in catalog if item.id == agent_id)
            entry = {"id": base.id, "name": base.name, "executable": base.executable,
                     "active": base.active, "quota_auto_refresh": body.enabled}
            agents.append(entry)
        else:
            entry["quota_auto_refresh"] = body.enabled
        try:
            checked = agent_cli.Settings.model_validate({**settings.model_dump(), "agents": agents})
            checked.validate_references()
        except ValidationError as error:
            messages = [issue["msg"] for issue in error.errors(include_input=False)]
            raise HTTPException(status_code=422, detail="；".join(messages)) from None
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from None
        old_agents = catalog
        registry.write_config("agent_cli", checked.model_dump())
        cli_runtime.sync_settings(old_agents, checked.catalog())
        quota_wake.set()
        return {"ok": True, "agent_id": agent_id, "enabled": bool(body.enabled),
                "quota_auto_refresh": bool(body.enabled)}

    @app.post("/api/settings/agent-cli/probe")
    def probe_agent_cli_settings():
        sync_running_agents()
        results = cli_runtime.probe_enabled(cli_settings().catalog(), home)
        sync_running_agents()
        return {"agents": [cli_runtime.get_probe(row["id"]) for row in results]}

    @app.post("/api/settings/agent-cli/{agent_id}/enable")
    def enable_agent_cli(agent_id: str):
        agent = next((item for item in cli_settings().catalog() if item.id == agent_id), None)
        if agent is None:
            raise HTTPException(status_code=404, detail="找不到指定的 Agent，请先保存配置")
        agent_quotas.resume(agent.id)
        result = cli_runtime.enable(agent, home)
        if (result.get("state") == "available" and supports_quota(agent) and agent.quota_auto_refresh
                and cli_settings().quota_refresh_mode != "manual"):
            Thread(target=refresh_quota_quietly, args=([agent],), kwargs={"only_stale": True},
                   name="agent-quota-enable", daemon=True).start()
        return {"agent": result}

    @app.post("/api/settings/agent-cli/{agent_id}/disable")
    def disable_agent_cli(agent_id: str):
        with TASK_CHANGES:
            stopped = cli_runs.stop_for_agent(agent_id)
            agent_quotas.cancel(agent_id)
            return {"agent": cli_runtime.disable(agent_id), "stopped_runs": stopped}

    @app.post("/api/settings/agent-cli/{agent_id}/models")
    def list_agent_cli_models(agent_id: str):
        agent = next((item for item in cli_settings().catalog() if item.id == agent_id), None)
        if agent is None:
            raise HTTPException(status_code=404, detail="找不到指定的 Agent，请先保存配置")
        return cli_runtime.fetch_models(agent, root if agent.id == 'claude' else home)

    @app.post("/api/settings/agent-cli/{agent_id}/open-terminal")
    def open_agent_cli_terminal(agent_id: str, body: dict | None = None):
        agent = next((item for item in cli_settings().catalog() if item.id == agent_id), None)
        if agent is None:
            raise HTTPException(status_code=404, detail="找不到指定的 Agent，请先保存配置")
        requested_cwd = (body or {}).get("cwd") if isinstance(body, dict) else None
        if requested_cwd:
            target_cwd = str(requested_cwd).strip()
        else:
            recent = next((r for r in cli_runs.recent() if r.get("agent") == agent_id and Path(r.get("cwd", "")).is_dir()), None)
            if recent:
                target_cwd = recent["cwd"]
            elif Path.cwd().is_dir():
                target_cwd = str(Path.cwd())
            else:
                target_cwd = str(Path.home())
        try:
            return agent_cli.open_terminal(agent, target_cwd)
        except (OSError, ValueError) as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @app.get("/api/settings/file-manager")
    def get_file_manager():
        return {**registry.file_manager(), "candidates": file_manager_candidates()}

    @app.put("/api/settings/file-manager")
    def put_file_manager(body: FileManagerSettings):
        path = body.path.strip()
        if len(path) >= 2 and path.startswith('"') and path.endswith('"'):
            path = path[1:-1]
        args = body.args.strip() if path else ""
        if path:
            path = str(file_manager_executable(path))
            file_manager_arguments(args)
        config = {"path": path, "args": args}
        registry.write_config("file_manager", config)
        return {**config, "candidates": file_manager_candidates()}

    @app.post("/api/logs/open")
    def open_log_folder():
        open_folder(log_file.parent, "explorer", file_manager=registry.file_manager())
        return {"ok": True, "path": str(log_file)}

    @app.put("/api/project-sources")
    def put_project_sources(body: SourceList):
        return {"sources": registry.set_sources([entry.model_dump() for entry in body.sources])}

    @app.post("/api/sources/projects")
    def create_source_project(body: SourceProjectCreate):
        from workbench.projects import cached_git_info

        try:
            project = registry.create_source_project(body.source_path, body.name, body.status)
        except FileExistsError as error:
            raise HTTPException(status_code=409, detail=str(error)) from None
        return {**project, "git": cached_git_info(project["path"])}

    @app.post("/api/project-order/default")
    def change_project_order_default(restore: bool = False):
        registry.project_order_defaults(restore=restore)
        return {"ok": True}

    @app.put("/api/project-extra-paths")
    def put_project_extra_paths(paths: list[str]):
        return {"extra_paths": registry.set_extra_paths(paths)}

    @app.get("/api/board/layout")
    def get_board_layout():
        return registry.layout()

    @app.put("/api/board/layout")
    def put_board_layout(body: BoardLayout):
        return registry.save_layout(
            sort=body.sort, group=body.group, order=body.order,
            group_order=body.group_order,
            custom_groups=body.custom_groups,
            project_groups=body.project_groups,
        )

    @app.get("/api/board")
    def get_board(status: str = "active", refresh: bool = False):
        if status not in registry.state_keys():
            raise ValueError("未知的项目状态")
        projects = board(registry, status, task_reader=registry.ordered_tasks, refresh=refresh)
        meta_by_task = active_schedule_metadata()
        for project in projects:
            for task in project["tasks"]:
                attach_task_schedules(task, meta_by_task)
        return {"projects": projects}

    @app.get("/api/projects/{identifier}")
    def get_project(identifier: str):
        with registry.transaction() as db:
            project = registry.project(db, identifier)
        return {**details(project), "todos": registry.todos(identifier)}

    @app.post("/api/projects/{identifier}/open")
    def open_project(identifier: str, body: ProjectOpen):
        with registry.transaction() as db:
            project = registry.project(db, identifier)
        if body.app == "explorer":
            open_folder(project["path"], body.app, file_manager=registry.file_manager())
        else:
            open_folder(project["path"], body.app)
        return {"ok": True}

    def project_of(identifier):
        with registry.transaction() as db:
            return registry.project(db, identifier)

    @app.get("/api/projects/{identifier}/review-settings")
    def get_review_settings(identifier: str):
        from workbench.review_flow import default_settings

        return default_settings(project_of(identifier))

    @app.delete("/api/projects/{identifier}/agent-lock")
    def clear_agent_lock(identifier: str, task_id: str, started_at: str):
        with TASK_CHANGES:
            clear_stale_agent_lock(project_of(identifier), task_id, started_at)
        return {"ok": True}

    @app.get("/api/projects/{identifier}/git-setup")
    def get_git_setup(identifier: str, initialize: bool):
        from workbench.review_flow import git_setup_plan

        plan = git_setup_plan(project_of(identifier), initialize)
        return {"plan": plan, "token": previews.put("git-setup", (identifier, plan))}

    @app.post("/api/projects/{identifier}/git-setup")
    def post_git_setup(identifier: str, body: GitSetupConfirmation):
        from workbench.projects import cached_git_info, invalidate_git_info
        from workbench.review_flow import git_setup_plan, setup_git

        with TASK_CHANGES:
            project_id, plan = previews.get(body.token, "git-setup")
            if project_id != identifier:
                raise ValueError("预览属于其他项目")
            project = project_of(identifier)
            if body.token:
                project_id, plan = previews.get(body.token, "git-setup")
                if project_id != identifier:
                    raise ValueError("预览属于其他项目")
            else:
                initialize = bool(body.initialize) if body.initialize is not None else not cached_git_info(project["path"], refresh=True)
                plan = git_setup_plan(project, initialize)
            active_lock = project_agent_lock(project) if plan["initialize"] else None
            if active_lock and (active_lock["active_task"] or not active_lock["stale"]):
                raise ValueError("项目有正在执行的任务，暂不能初始化 Git")
            result = setup_git(project, plan)
            if body.token:
                previews.discard(body.token)
            invalidate_git_info(project["path"])
            fresh_git = cached_git_info(project["path"], refresh=True)
            if not fresh_git or fresh_git.get("error") or fresh_git.get("missing_branches"):
                missing = ", ".join((fresh_git or {}).get("missing_branches") or [])
                detail = (fresh_git or {}).get("error") or (f"仍缺分支：{missing}" if missing else "仓库仍未初始化")
                raise ValueError("Git 校验未通过：" + detail)
            return {**result, "git": fresh_git, "verified": True, "large": plan.get("large") or []}

    @app.put("/api/projects/{identifier}/review-settings")
    def put_review_settings(identifier: str, body: ReviewSettings):
        with TASK_CHANGES:
            return save_review_settings(project_of(identifier), body)

    @app.get("/api/projects/{identifier}/branch-cleanup")
    def get_branch_cleanup(identifier: str):
        from workbench.branch_cleanup import plan

        with TASK_CHANGES:
            return plan(project_of(identifier))

    @app.post("/api/projects/{identifier}/branch-cleanup")
    def post_branch_cleanup(identifier: str):
        from workbench.branch_cleanup import run
        from workbench.projects import cached_git_info, invalidate_git_info

        with TASK_CHANGES:
            project = project_of(identifier)
            result = run(project)
            invalidate_git_info(project["path"])
            cached_git_info(project["path"], refresh=True)
            return result

    @app.get("/api/projects/{identifier}/review-launch")
    def get_review_launch(identifier: str):
        return {"job": review_launch.status(project_of(identifier)), "instance": review_instance}

    @app.post("/api/projects/{identifier}/review-launch/retry")
    def retry_review_launch(identifier: str, background: BackgroundTasks):
        with TASK_CHANGES:
            job = review_launch.retry(project_of(identifier))
            background.add_task(review_launch.start, job)
            return job["status"]

    @app.get("/api/agents")
    def get_agents():
        return {"agents": registry.agents(), "roles": AGENT_ROLES, "tools": AGENT_TOOLS}

    @app.post("/api/agents")
    def add_agent(body: AgentConfig):
        return registry.save_agent(**body.model_dump())

    @app.put("/api/agents/{identifier}")
    def change_agent(identifier: int, body: AgentConfig):
        return registry.save_agent(identifier=identifier, **body.model_dump())

    @app.delete("/api/agents/{identifier}")
    def remove_agent(identifier: int):
        registry.delete_agent(identifier)
        return {"ok": True}

    def open_projects():
        return [entry for entry in registry.projects() if entry["status"] != "archived" and not entry["missing"]]

    def tasks_in(projects, status, agent=None):
        found = [task for entry in projects for task in list_tasks(entry) if task["status"] == status]
        return [task for task in found if not agent or not agent["scope"] or task["project_id"] in agent["scope"]]

    def completed_calendar_sources(db):
        todos = [calendar_records.todo_source(item) for item in list_items(db)
                 if item["kind"] == "todo" and item["status"] == "completed" and item["sync_state"] != "deleted"]
        projects = [dict(row) for row in db.execute(
            "SELECT id, name, path FROM workbench.projects WHERE status != 'archived' AND NOT missing"
        ) if registry.in_sources(row["path"])]
        tasks = [calendar_records.task_source(task) for task in tasks_in(projects, "done")]
        return {entry["source"]: entry for entry in [*todos, *tasks]}

    @app.get("/api/calendar-records")
    def get_calendar_records():
        with store.read(workbench_path=registry.path) as db:
            return {"records": calendar_records.records(db), "sources": completed_calendar_sources(db)}

    @app.post("/api/calendar-records/defaults")
    def calendar_record_defaults(body: CalendarRecordBatch):
        with store.read(workbench_path=registry.path) as db:
            sources = completed_calendar_sources(db)
            result = []
            scheduled = iter(calendar_records.schedule_defaults(db, [
                key for op in body.operations if op.mode == "schedule" for key in op.sources
            ]))
            for op in body.operations:
                if op.mode == "schedule":
                    if len(op.sources) != 1:
                        raise ValueError("每条日程只能安排一条待办")
                    result.append(next(scheduled))
                    continue
                if not op.sources or any(key not in sources for key in op.sources):
                    raise ValueError("请选择已完成的事项")
                result.append(calendar_records.defaults([sources[key] for key in op.sources], today()))
            return {"defaults": result}

    @app.post("/api/calendar-records/apply")
    def apply_calendar_records(body: CalendarRecordBatch):
        with lock, store.transaction(workbench_path=registry.path) as db:
            return calendar_records.apply(db, [op.model_dump(exclude_unset=True) | {
                "event_id": op.event_id, "values": op.values.model_dump(exclude_unset=True),
            } for op in body.operations], completed_calendar_sources(db), today(),
                datetime.now(CHINA).isoformat(timespec="seconds"), replace_existing=body.replace_existing)

    @app.get("/api/calendar-records/suggestions")
    def calendar_record_suggestions(days: Annotated[int, Query(ge=1, le=90)] = calendar_suggest.DEFAULT_DAYS):
        with store.read(workbench_path=registry.path) as db:
            sources = completed_calendar_sources(db)
            recorded = calendar_records.records(db)
            groups = calendar_suggest.suggest(
                sources.values(), [item for item in list_items(db) if item["kind"] == "event"],
                metadata(db), recorded, today(), days=days,
            )
            ignored = [sources.get(key, {"source": key, "title": key})
                       for key, record in recorded.items() if record["method"] == "ignored"]
            count = sum(len(row["entries"]) for mode, rows in groups.items() if mode != "skip" for row in rows)
            return {"groups": groups, "ignored": ignored, "count": count, "days": days}

    @app.post("/api/calendar-records/ignore")
    def ignore_calendar_record(body: CalendarRecordRemoval):
        with lock, store.transaction(workbench_path=registry.path) as db:
            if body.source not in completed_calendar_sources(db):
                raise ValueError("找不到已完成的事项")
            record = calendar_records.records(db).get(body.source)
            if record and record["event_id"]:
                raise ValueError("该事项已记入日历")
            db.execute(f"INSERT OR REPLACE INTO {calendar_records.TABLE} VALUES (?, NULL, 'ignored', ?)",
                       (body.source, datetime.now(CHINA).isoformat(timespec="seconds")))
            return {"ok": True}

    @app.post("/api/calendar-records/restore-ignored")
    def restore_calendar_record(body: CalendarRecordRemoval):
        with lock, store.transaction(workbench_path=registry.path) as db:
            db.execute(f"DELETE FROM {calendar_records.TABLE} WHERE source = ? AND method = 'ignored'", (body.source,))
            return {"ok": True}

    @app.post("/api/calendar-records/remove")
    def remove_calendar_record(body: CalendarRecordRemoval):
        with lock, store.transaction(workbench_path=registry.path) as db:
            db.execute(f"DELETE FROM {calendar_records.TABLE} WHERE source = ?", (body.source,))
            return {"ok": True}

    @app.get("/api/expiries/sync-target")
    def get_expiry_sync_target():
        with store.read(workbench_path=registry.path) as db:
            return {"calendar_id": expiries.get_sync_target(db)}

    @app.put("/api/expiries/sync-target")
    def put_expiry_sync_target(body: ExpirySyncTargetValues):
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            target = expiries.set_sync_target(db, body.calendar_id, catalog)
            result = expiries.sync_all(db, catalog, delete_old=body.delete_old) if body.sync_all else None
            return {"calendar_id": target, "sync": result}

    @app.post("/api/expiries/sync-all")
    def sync_all_expiries():
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            return expiries.sync_all(db, catalog)

    @app.get("/api/expiries")
    def get_expiries(include_done: bool = False):
        with store.read(workbench_path=registry.path) as db:
            return {"expiries": expiries.listing(db, today(), include_done=include_done), "today": today().isoformat()}

    @app.get("/api/expiries/{expiry_id}")
    def get_expiry(expiry_id: int):
        with store.read(workbench_path=registry.path) as db:
            return expiries.get(db, expiry_id)

    @app.post("/api/expiries")
    def add_expiry(body: ExpiryValues):
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            values = body.model_dump(exclude_unset=True)
            if values.get("calendar_id"):
                expiries.validate_target_calendar(values["calendar_id"], catalog)
            item = expiries.create(db, values)
            expiries.sync_event(db, item, catalog)
            return expiries.get(db, item["id"])

    @app.put("/api/expiries/{expiry_id}")
    def edit_expiry(expiry_id: int, body: ExpiryValues):
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            values = body.model_dump(exclude_unset=True)
            if values.get("calendar_id"):
                expiries.validate_target_calendar(values["calendar_id"], catalog)
            item = expiries.update(db, expiry_id, values)
            expiries.sync_event(db, item, catalog)
            return expiries.get(db, item["id"])

    @app.delete("/api/expiries/{expiry_id}")
    def remove_expiry(expiry_id: int):
        with lock, store.transaction(workbench_path=registry.path) as db:
            item = expiries.get(db, expiry_id)
            expiries.remove_linked_event(db, item)
            expiries.delete(db, expiry_id)
            return {"ok": True}

    @app.post("/api/expiries/{expiry_id}/done")
    def finish_expiry(expiry_id: int, close: bool = False):
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            before = expiries.get(db, expiry_id)
            item = expiries.done(db, expiry_id, close=close)
            if item["status"] == "done":
                expiries.remove_linked_event(db, item)
            else:
                # Cycle advanced: delete previous period reminder and create a fresh one for the new due date
                expiries.remove_linked_event(db, before)
                item = expiries.get(db, expiry_id)
                expiries.sync_event(db, item, catalog)
            return expiries.get(db, expiry_id)

    @app.post("/api/expiries/{expiry_id}/renew")
    def renew_expiry(expiry_id: int, body: ExpiryRenewValues):
        with lock, store.transaction(workbench_path=registry.path) as db:
            catalog = metadata(db)
            before = expiries.get(db, expiry_id)
            item = expiries.renew(db, expiry_id, body.model_dump(exclude_unset=True))
            # Renewal: delete previous period reminder and create a fresh event for the new due date
            expiries.remove_linked_event(db, before)
            item = expiries.get(db, expiry_id)
            expiries.sync_event(db, item, catalog)
            return expiries.get(db, expiry_id)

    @app.put("/api/expiries/{expiry_id}/periods/{period_id}")
    def edit_expiry_period(expiry_id: int, period_id: int, body: ExpiryPeriodValues):
        with lock, store.transaction(workbench_path=registry.path) as db:
            return expiries.update_period(db, expiry_id, period_id, body.model_dump())

    @app.get("/api/tasks")
    def get_tasks(project: str | None = None, include_archived_projects: bool = False):
        if project:
            projects = [project_of(project)]
        elif include_archived_projects:
            projects = [entry for entry in registry.projects() if not entry["missing"]]
        else:
            projects = open_projects()
        tasks = [task for entry in projects for task in registry.ordered_tasks(entry)]
        meta_by_task = active_schedule_metadata()
        for task in tasks:
            attach_task_schedules(task, meta_by_task)
        if not project:
            observe_task_transitions(tasks)
        return {"tasks": tasks, "statuses": TASK_STATUSES}

    @app.put("/api/projects/{identifier}/task-order")
    def move_task_order(identifier: str, body: TaskOrderMove):
        with TASK_CHANGES:
            project = project_of(identifier)
            return {"tasks": registry.move_tasks(project, body.ids, body.target, body.after)}

    @app.post("/api/projects/{identifier}/task-transfer")
    def transfer_task_order(identifier: str, body: TaskTransfer):
        with lock, TASK_CHANGES:
            scheduled = active_schedule_metadata()
            reserved = [key for key in body.ids if (identifier, key) in scheduled]
            if reserved:
                raise ValueError(f"任务 {', '.join(reserved)} 已预约派发，请取消预约后重试")
            try:
                return registry.transfer_tasks(project_of(identifier), project_of(body.target_id),
                    body.ids, body.target, body.after, move_task_images)
            except OSError as error:
                raise ValueError(f"迁移文件失败，请检查目录权限和文件占用后重试：{error}") from error

    @app.put("/api/projects/{identifier}/task-packs")
    def put_task_packs(identifier: str, body: TaskPackList):
        with TASK_CHANGES:
            return {"task_packs": registry.set_task_packs(
                identifier, [entry.model_dump() for entry in body.task_packs])}

    @app.get("/api/task-display-order")
    def get_task_display_order():
        return {"order": registry.task_display_order()}

    @app.put("/api/task-display-order")
    def save_task_display_order(body: list[TaskRef]):
        with TASK_CHANGES:
            return {"order": registry.save_task_display_order([(ref.project_id, ref.task_id) for ref in body])}

    @app.post("/api/projects/{identifier}/tasks")
    def add_task(identifier: str, body: TaskCreate):
        project = project_of(identifier)
        fields = {"goal": body.goal, "criteria": body.criteria, "notes": body.notes}

        def save(status, transform_fields=None):
            return create_task(project, body.title, depends=body.depends, status=status,
                               transform_fields=transform_fields, source_todo=body.from_todo, **fields)

        with lock, TASK_CHANGES, registry.files:
            if body.from_todo is None:
                task = save(body.status)
            else:
                if registry.owner(body.from_todo) != identifier:
                    raise ValueError("待办不属于这个项目")
                task = None
                copies = {}

                def copy_todo_images(task_id, content):
                    return {key: copy_image_references(value, project, "todo", body.from_todo, "task", task_id, copies)
                            for key, value in content.items()}

                try:
                    with registry.todo_file(identifier) as items:
                        todo = next((item for item in items if item["id"] == body.from_todo), None)
                        if todo is None:
                            raise KeyError("找不到项目待办")
                        if todo["status"] != "open":
                            raise ValueError("只有未完成的项目待办可以转为 Agent 任务")
                        fields.update(task_fields_from_todo(todo.get("notes", ""), restore_sections=not (body.goal or body.criteria)))
                        body.title = todo["title"]
                        task = save("todo", copy_todo_images)
                        items.remove(todo)
                except Exception:
                    if not task or any(item["id"] == body.from_todo
                                       for item in read_todos(project["path"]) or []):
                        if task:
                            Path(task["file"]).unlink()
                        for _, path in copies.values():
                            path.unlink()
                    raise
        return {**task, "project_id": identifier, "project_name": project["name"], "project_path": project["path"]}

    @app.post("/api/tasks/to-todo")
    def task_to_todo(body: TaskRef):
        project = project_of(body.project_id)
        copies = {}

        def copy_task_images(todo_id, notes):
            return copy_image_references(notes, project, "task", body.task_id, "todo", todo_id, copies)

        with TASK_CHANGES, registry.files:
            try:
                with move_task_to_todo(project, body.task_id) as (title, notes):
                    return registry.add_todo(body.project_id, title, notes, transform_notes=copy_task_images)
            except Exception:
                for _, path in copies.values():
                    path.unlink()
                raise

    @app.post("/api/tasks/merge")
    def merge_selected_tasks(body: TaskMerge):
        with TASK_CHANGES:
            return merge_tasks(project_of(body.project_id), body.task_ids, body.title, close_sources=body.close_sources)

    @app.post("/api/tasks/action")
    def task_action(body: TaskAction, background: BackgroundTasks):
        project = project_of(body.project_id)

        def schedule(project, task, event):
            job = review_launch.prepare(project, task, event)
            task["review_launch"] = dict(job["status"])
            background.add_task(review_launch.start, job)

        with TASK_CHANGES:
            stop_actions = {"undispatch": "撤回派发", "halt": "中止执行", "redispatch": "中止并重新派发",
                            "unplan": "撤回规划", "close": "放弃任务"}
            if body.action in stop_actions:
                task = read_task(task_path(project, body.task_id))
                if task and task["status"] in TRANSITIONS[body.action][0]:
                    cli_runs.stop_for_task(project["path"], body.task_id,
                                           reason=f"用户在工作台执行了「{stop_actions[body.action]}」")
            return change_status(project, body.task_id, body.action, body.feedback, schedule_review=schedule, handoff=False)

    @app.post("/api/tasks/open-review")
    def open_review_checkout(body: TaskRef):
        project = project_of(body.project_id)
        task = read_task(task_path(project, body.task_id))
        if not task or task["archived"] or task["status"] != "review" or not task["review_delivery"]:
            raise ValueError("任务没有可打开的交付仓库")
        # The delivery is already on the integration branch: open the main checkout, never a task worktree.
        from workbench.review import review_repository
        directory = review_repository(project, task["review_delivery"])
        root = Path(project["path"]).resolve()
        if not directory.is_relative_to(root):
            raise ValueError("验收目录必须在项目目录内")
        open_folder(directory, "code")
        return {"ok": True}

    @app.post("/api/tasks/resolve-path")
    def resolve_displayed_task_path(body: TaskPath):
        project = project_of(body.project_id)
        task = read_task(task_path(project, body.task_id))
        return {"path": str(resolve_task_path(project, task, body.path, body.base))}

    @app.post("/api/tasks/open-path")
    def open_task_path(body: TaskPath):
        project = project_of(body.project_id)
        task = read_task(task_path(project, body.task_id))
        path = resolve_task_path(project, task, body.path, body.base)
        return {"ok": True, "path": str(path), "opened": open_path(path, file_manager=registry.file_manager())}

    @app.post("/api/tasks/dependencies/remove")
    def task_dependency_remove(body: TaskDependencyRemove):
        project = project_of(body.project_id)
        with TASK_CHANGES:
            return remove_task_dependencies(project, body.task_id, body.dependencies)

    @app.post("/api/tasks/image")
    def task_image_upload(project_id: Annotated[str, Form()], task_id: Annotated[str, Form()],
                          image: Annotated[UploadFile, File()], feedback_action: Annotated[str, Form()] = ""):
        project = project_of(project_id)
        data, extension = attachment_data(image)
        with TASK_CHANGES:
            if feedback_action == "edit":
                task = read_task(task_path(project, task_id))
                if not (task and (any(entry["editable"] for entry in task["feedback_entries"])
                                  or any(r.get("request_editable") for r in task["rounds"]))):
                    require_feedback_editable(task)
            elif feedback_action:
                if feedback_action not in {"reject", "reopen"}:
                    raise ValueError("未知的图片审核操作")
                task = read_task(task_path(project, task_id))
                if not task or task["status"] not in TRANSITIONS[feedback_action][0]:
                    raise ValueError("任务当前状态不能为此操作添加图片")
            else:
                task = read_task(editable_task_path(project, task_id))
            if task["archived"] and feedback_action != "edit":
                raise ValueError("已归档任务不能添加图片")
            relative, _ = write_attachment(project, "task", task_id, data, extension)
        return {"path": relative}

    @app.post("/api/project-todos/image")
    def todo_image_upload(project_id: Annotated[str, Form()], todo_id: Annotated[int, Form()],
                          image: Annotated[UploadFile, File()]):
        project = project_of(project_id)
        data, extension = attachment_data(image)
        with registry.files:
            if registry.owner(todo_id) != project_id:
                raise KeyError("找不到项目待办")
            relative, _ = write_attachment(project, "todo", todo_id, data, extension)
        return {"path": relative}

    @app.get("/api/project-todos/image")
    def todo_image_read(project_id: str, path: str):
        return attachment_response(project_of(project_id), "todo", path)

    @app.get("/api/tasks/image")
    def task_image_read(project_id: str, path: str):
        return attachment_response(project_of(project_id), "task", path)

    @app.put("/api/tasks/feedback")
    def task_feedback(body: TaskFeedback):
        project = project_of(body.project_id)
        with lock, TASK_CHANGES:
            path = task_path(project, body.task_id)
            original = path.read_bytes()
            before = read_task(path)
            old_snapshot = [before.get("status"), before.get("updated"), before.get("dispatched"),
                            hashlib.sha256(original).hexdigest()]
            rows = schedules.read()
            reservations = [row for row in rows if row["status"] in {"pending", "missed"}
                            and row["dispatch"]["project_id"] == body.project_id
                            and body.task_id in row["dispatch"]["tasks"]
                            and (snapshot := row["snapshots"].get(body.task_id))
                            and snapshot == old_snapshot[:len(snapshot)]]
            saved = edit_feedback(project, body.task_id, body.entry_id, body.text, body.version)
            if reservations:
                updated = path.read_bytes()
                snapshot = [saved.get("status"), saved.get("updated"), saved.get("dispatched"),
                            hashlib.sha256(updated).hexdigest()]
                for row in reservations:
                    row["snapshots"][body.task_id] = snapshot
                try:
                    schedules.save(rows)
                except OSError:
                    if path.read_bytes() == updated:
                        write_atomic(path, original.decode("utf-8"))
                    raise
            return saved

    @app.post("/api/tasks/edit")
    def task_edit(body: TaskEdit):
        project = project_of(body.project_id)
        with TASK_CHANGES:
            return edit_task(project, body.task_id, title=body.title, goal=body.goal, criteria=body.criteria,
                             notes=body.notes, depends=body.depends)

    @app.post("/api/prompts/planner")
    def get_planner_prompt(body: PlannerPrompt):
        return build_planner_prompt(body)

    def build_planner_prompt(body, *, mutate=True, mode="gui", agent_name=""):
        with TASK_CHANGES:
            extra = [project_of(identifier) for identifier in body.project_ids]
            if body.tasks is None:
                tasks = tasks_in(open_projects(), "todo")
            else:
                if not body.tasks and not extra:
                    raise ValueError("请选择至少一个待规划任务")
                tasks = []
                seen = set()
                for ref in body.tasks:
                    key = (ref.project_id, ref.task_id)
                    if key in seen:
                        continue
                    seen.add(key)
                    project = project_of(ref.project_id)
                    task = read_task(task_path(project, ref.task_id))
                    if task is None or task["status"] not in {"todo", "planning", "draft", "blocked"} or task["archived"]:
                        raise ValueError(f"任务 {project['name']} / {ref.task_id} 须为待规划、规划中、待确认或阻塞状态")
                    tasks.append({**task, "project_id": project["id"], "project_name": project["name"],
                                  "project_path": project["path"]})
            if not tasks and not extra:
                raise ValueError("没有待规划的任务。先在看板把待办「转为任务」，或勾选要讨论的项目")
            grouped = {}
            for entry in tasks:
                grouped.setdefault(entry["project_id"], []).append(entry)
            tasks = []
            for key, entries in grouped.items():
                current = {task["id"]: task for task in registry.ordered_tasks(project_of(key))}
                tasks.extend(order_execution_batch([{**entry, **current[entry["id"]]} for entry in entries]))
            changed = []
            planning_count = 0
            try:
                for entry in tasks:
                    if not mutate:
                        continue
                    project = project_of(entry["project_id"])
                    path = task_path(project, entry["id"])
                    original = path.read_text(encoding="utf-8-sig")
                    planning_count += entry["status"] == "todo"
                    result = (change_status(project, entry["id"], "plan") if entry["status"] == "todo"
                              else record_task_delivery(path))
                    changed.append((path, original))
                    entry.update(result)
                prompt = planner_prompt(extra, tasks, mode=mode, agent_name=agent_name)
            except Exception:
                for path, original in reversed(changed):
                    write_atomic(path, original)
                raise
            return {"prompt": prompt, "tasks": tasks, "planning_count": planning_count}

    @app.post("/api/prompts/executor")
    def get_executor_prompt(body: ExecutorPrompt):
        return build_executor_prompt(body)

    def build_executor_prompt(body, *, mutate=True, mode="gui", agent_name=""):
        with TASK_CHANGES:
            refs = body.tasks or [
                TaskRef(project_id=task["project_id"], task_id=task["id"])
                for project in open_projects() for task in registry.ordered_tasks(project)
                if task["status"] == "approved"
            ]
            if not refs:
                raise ValueError("没有待执行的任务")
            tasks, pending, seen = [], [], set()
            for ref in refs:
                key = (ref.project_id, ref.task_id)
                if key in seen:
                    continue
                seen.add(key)
                project = project_of(ref.project_id)
                path = task_path(project, ref.task_id)
                task = read_task(path)
                if task is None or task["status"] not in {"approved", "queued"} or task["archived"]:
                    raise ValueError(f"任务 {ref.task_id} 不是「待执行」或「已派发」状态")
                entry = {**task, "project_id": project["id"], "project_name": project["name"],
                         "project_path": project["path"]}
                tasks.append(entry)
                if mutate:
                    pending.append((project, path, entry, path.read_text(encoding="utf-8-sig")))
            changed = []
            dispatched_count = 0
            try:
                for project, path, entry, original in pending:
                    dispatched_count += entry["status"] == "approved"
                    result = (change_status(project, entry["id"], "dispatch") if entry["status"] == "approved"
                              else record_task_delivery(path))
                    changed.append((path, original))
                    entry.update(result)
                by_project = {}
                positions = {}
                for entry in tasks:
                    key = entry["project_id"]
                    if key not in by_project:
                        ordered = registry.ordered_tasks(project_of(key))
                        by_project[key] = {task["id"]: task for task in ordered}
                        positions[key] = {task["id"]: position for position, task in enumerate(ordered)}
                    entry.update(by_project[key][entry["id"]])
                tasks.sort(key=lambda task: (list(by_project).index(task["project_id"]),
                                             positions[task["project_id"]][task["id"]]))
                tasks = [task for key in by_project for task in order_execution_batch(
                    [entry for entry in tasks if entry["project_id"] == key])]
                prompt = executor_prompt(tasks, app_root=root, mode=mode, agent_name=agent_name)
            except Exception:
                for path, original in reversed(changed):
                    write_atomic(path, original)
                raise
            return {"prompt": prompt, "tasks": tasks, "dispatched_count": dispatched_count}

    def dispatch_task_reason(current, cwd, task_id, stage):
        task = current.get(task_id)
        if not task:
            return "任务不存在，请刷新任务列表"
        if task["archived"]:
            return "任务已归档，请先取消归档"
        try:
            cli_runs.check_busy(cwd, [task_id], {task_id: task["status"]})
        except ValueError as error:
            return str(error) + ("，请等待运行结束" if "仍在运行" in str(error) else "")
        allowed = {"todo", "planning", "draft", "blocked"} if stage == "planning" else {"approved", "queued"}
        status = task["status"]
        if status in allowed:
            return None
        if stage == "execution" and status == "draft":
            return "待确认，暂不能执行。核对后拖到待执行，再派发"
        if status == "in-progress":
            return "执行中，请等待运行结束后再操作"
        label = TASK_STATUSES.get(status, status)
        if stage == "execution":
            return f"{label}，暂不能执行。请核对任务并调整到待执行后再派发"
        return f"{label}，暂不能规划。请先退回待规划后再派发"

    def cli_dispatch_preview(body):
        project = project_of(body.project_id)
        cwd = agent_dispatch.canonical(project["path"])
        if not Path(cwd).is_dir():
            raise ValueError("项目目录不可用")
        config = cli_settings()
        defaults = getattr(config, body.stage)
        agent = next((item for item in config.catalog() if item.id == (body.agent or defaults.agent)), None)
        if agent is None:
            raise ValueError("请选择可用的 Agent")
        capabilities = cli_runtime.get_probe(agent.id)
        if capabilities.get("reason") == "CLI 正在运行" and not capabilities.get("noninteractive"):
            capabilities = cli_runtime.enable(agent, home)
        if not capabilities.get("enabled"):
            raise ValueError(f"{agent.name} 未手动开启，请先在 Agent 配置页打开开关。可以复制提示词")
        stage = config.stage_choice(body.stage, agent.id)
        adapter = agent_dispatch.CLIAdapter(agent, stage, body.stage)
        adapter.check(capabilities)
        ids = list(dict.fromkeys(body.tasks))
        todos = list(dict.fromkeys(body.todos))
        if not (ids or todos) or (todos and body.stage != "planning"):
            raise ValueError("请选择待规划或待执行任务")
        cli_runs.check_busy(cwd, ids)
        current = {task["id"]: task for task in registry.ordered_tasks(project)}
        allowed = {"todo", "planning", "draft", "blocked"} if body.stage == "planning" else {"approved", "queued"}
        tasks = []
        for task_id in ids:
            reason = dispatch_task_reason(current, cwd, task_id, body.stage)
            if reason:
                raise ValueError(f"{task_id}：{reason}")
            tasks.append(current[task_id])
        tasks = order_execution_batch([task for task in current.values() if task["id"] in ids], strict=True)
        ids = [task["id"] for task in tasks]
        pending = {item["id"]: item for item in read_todos(project["path"]) or []}
        if any(item not in pending or pending[item]["status"] != "open" for item in todos):
            raise ValueError("待办已转换、已完成或不属于此项目，请刷新")
        refs = [TaskRef(project_id=body.project_id, task_id=item) for item in ids]
        builder = build_planner_prompt if body.stage == "planning" else build_executor_prompt
        prompt_body = PlannerPrompt(tasks=refs) if body.stage == "planning" else ExecutorPrompt(tasks=refs)
        full = builder(prompt_body, mutate=False, mode="cli", agent_name=agent.name)["prompt"] if refs else ""
        update = cli_resume_instruction(project, ids, body.stage)
        adapter = agent_dispatch.CLIAdapter(agent, stage, body.stage)
        adapter.check(home)
        decision = agent_dispatch.choose_session(adapter, cwd, ids, body.stage, full, update)
        info = {"cwd": cwd, "project": project["name"], "agent": agent.name, "agent_id": agent.id,
                "model": stage.model, "effort": stage.effort, "decision": decision,
                "tasks": [{"id": task["id"], "title": task["title"]} for task in tasks] +
                         [{"id": key, "title": pending[key]["title"], "todo": True} for key in todos]}
        snapshot = [cwd, agent.id, agent.executable, stage.model, stage.effort, decision["mode"],
                    decision.get("workspace"), decision.get("session"),
                    [(task["id"], task["status"], task.get("updated")) for task in tasks],
                    [(key, pending[key]["title"], pending[key].get("notes")) for key in todos]]
        info["preview_token"] = hashlib.sha256(json.dumps(snapshot, ensure_ascii=False).encode()).hexdigest()
        return info, project, adapter, ids, todos, pending, builder, prompt_body

    def cli_resume_instruction(project, ids, stage):
        paths = "\n".join(str(task_path(project, task_id)) for task_id in ids)
        phase = "规划，只处理当前允许规划的卡片" if stage == "planning" else "执行，只认领已派发且依赖已交付的卡片"
        return (f"本次仅{phase}。逐张读取磁盘最新任务卡和审核意见，遵守本轮阶段规则与项目中的权限、"
                "隔离、验证和交付要求。最新指令优先。" + CLI_COMPLETION[stage] + "只处理下列本轮任务卡：\n" + paths)

    @app.post("/api/agent-dispatch/preview")
    def preview_agent_dispatch(body: CLIDispatch):
        with TASK_CHANGES:
            project = project_of(body.project_id)
            current = {task["id"]: task for task in registry.ordered_tasks(project)}
            cwd = agent_dispatch.canonical(project["path"])
            accepted, skipped = [], []
            for task_id in dict.fromkeys(body.tasks):
                reason = dispatch_task_reason(current, cwd, task_id, body.stage)
                if reason:
                    skipped.append({"id": task_id, "reason": reason})
                else:
                    accepted.append(task_id)
            while True:
                rejected = [(key, [dep for dep in current[key]["waiting_on"] if dep not in accepted])
                            for key in accepted]
                rejected = [(key, deps) for key, deps in rejected if deps]
                if not rejected:
                    break
                for key, deps in rejected:
                    accepted.remove(key)
                    skipped.append({"id": key, "reason": "等待依赖 " + "、".join(deps) + "，请先完成这些依赖任务"})
            if not accepted and not body.todos and skipped:
                raise ValueError("；".join(f"{item['id']}：{item['reason']}" for item in skipped))
            filtered = body.model_copy(update={"tasks": accepted})
            info, *_ = cli_dispatch_preview(filtered)
            info.update({"accepted_tasks": accepted, "skipped": skipped})
            return info

    @app.post("/api/agent-dispatch")
    def start_agent_dispatch(body: CLIDispatch):
        return dispatch_cli(body, set())

    def dispatch_cli(body, tried_agents, auto_resume=True, *, retry_launch=True, quota_chain=None):
        with lock, TASK_CHANGES:
            info, project, adapter, ids, todos, pending, builder, prompt_body = cli_dispatch_preview(body)
            if body.replace_schedules:
                schedules.replacement_rows(schedules.read(), body.project_id, ids, body.replace_schedules)
            if body.preview_token and body.preview_token != info["preview_token"]:
                raise ValueError("项目目录、CLI 配置或任务已变化，请重新打开派发菜单")
            decision = info["decision"]
            if decision["mode"] in {"directory", "unverified"} and not body.accept_directory:
                raise ValueError("请确认在正确目录新开 CLI")
            converted, conversion_errors = [], []
            for todo_id in todos:
                todo = pending[todo_id]
                try:
                    task = add_task(body.project_id, TaskCreate(title=todo["title"], notes=todo.get("notes", ""), from_todo=todo_id))
                except (ValueError, OSError, KeyError) as error:
                    conversion_errors.append(f"待办 #{todo_id}：{error}")
                    continue
                converted.append(task)
                ids.append(task["id"])
                prompt_body.tasks.append(TaskRef(project_id=body.project_id, task_id=task["id"]))
            if not ids:
                raise ValueError("转换失败：" + "；".join(conversion_errors))
            full = builder(prompt_body, mutate=False, mode="cli", agent_name=info["agent"])["prompt"]
            update = cli_resume_instruction(project, ids, body.stage)
            paths = [task_path(project, task_id) for task_id in ids]
            before = {path: path.read_bytes() for path in paths}
            changed = {}
            dispatches = dict.fromkeys(paths)

            def prepare():
                try:
                    builder(prompt_body, mode="cli", agent_name=info["agent"])
                    for path in paths:
                        task = read_task(path)
                        raw = path.read_text(encoding="utf-8-sig")
                        model, effort = adapter.effective_model_effort()
                        for field, value in (
                            ("dispatch_identity_at", task["dispatched"]),
                            ("dispatch_identity_stage", body.stage),
                            ("dispatch_agent", info["agent"]),
                            ("dispatch_model", model or ""),
                            ("dispatch_effort", effort or ""),
                        ):
                            raw = set_field(raw, field, value)
                        write_atomic(path, raw)
                finally:
                    for path, original in before.items():
                        if path.is_file():
                            current = path.read_bytes()
                            if current != original:
                                changed[path] = (original, current)
                            dispatches[path] = (read_task(path) or {}).get("dispatched")

            def rollback():
                with TASK_CHANGES:
                    for path, (original, dispatched) in changed.items():
                        if path.is_file() and path.read_bytes() == dispatched:
                            write_atomic(path, original.decode("utf-8"))

            def verify(*, exclude=None):
                remaining = {path: time for path, time in dispatches.items() if path.stem != exclude}
                return reconcile_cli_cards(project, body.stage, remaining, stopped_task=exclude)

            tried_agents = tried_agents | {info["agent_id"]}

            def fallback(previous, safe):
                cfg = cli_settings()
                remaining = list(safe)
                for choice in cfg.stage_options(body.stage)[1:] if auto_resume and cfg.auto_fallback_on_quota and safe else []:
                    if choice.agent in tried_agents or cli_runtime.get_probe(choice.agent).get("state") != "available":
                        continue
                    try:
                        result = dispatch_cli(CLIDispatch(project_id=body.project_id, stage=body.stage,
                            agent=choice.agent, tasks=safe, accept_directory=True), tried_agents, auto_resume=auto_resume)
                    except (ValueError, OSError):
                        continue
                    message = f"[fallback] {info['agent_id']} 额度不足，已自动切换至备选 {choice.agent}"
                    cli_runs.append_output(previous, message)
                    cli_runs.append_output(result["run_id"], message)
                    remaining = []
                    break
                if remaining:
                    cli_runs.append_output(previous, "[fallback] 已无可用备选 Agent，任务状态已恢复")
                if auto_resume:
                    reserve_quota_resume(previous, body, info, remaining, quota_chain)

            run_id = cli_runs.start(adapter, info["agent_id"], body.stage, body.project_id,
                                    info["cwd"], ids, decision, full, update, prepare, rollback, verify, fallback, retry_launch=retry_launch)
            if body.replace_schedules:
                schedules.replace_tasks(body.project_id, ids, body.replace_schedules)
            return {"run_id": run_id, "tasks": ids, "decision": decision, "converted": converted, "conversion_errors": conversion_errors}

    def resume_tree_owned(project, task_id):
        root = Path(project["path"]).resolve()
        tree = root / ".worktrees" / task_id
        if not tree.is_dir() or tree.is_symlink():
            return False
        try:
            branch = subprocess.run(["git", "-C", str(tree), "branch", "--show-current"],
                                    capture_output=True, text=True, timeout=4, check=True).stdout.strip()
            common = subprocess.run(["git", "-C", str(tree), "rev-parse", "--path-format=absolute", "--git-common-dir"],
                                    capture_output=True, text=True, timeout=4, check=True).stdout.strip()
            return branch == f"agent/{task_id}" and Path(common).resolve() == root / ".git"
        except (OSError, subprocess.SubprocessError):
            return False

    def reserve_quota_resume(previous, body, info, safe, chain=None):
        with lock, TASK_CHANGES:
            cfg = cli_settings()
            agent = next((a for a in cfg.catalog() if a.id == info["agent_id"]), None)
            if not agent or not agent.quota_auto_resume:
                return
            run = cli_runs.get_output(previous)
            if not run or run["result"] != "failed" or not any(
                    line.startswith("[quota-exhausted] ") for line in run.get("output", "").splitlines()):
                return
            try:
                quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
                if agent.quota_auto_refresh and cfg.quota_refresh_mode != "manual":
                    refresh_quota_quietly([agent], only_stale=False)
                    quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
                policy = dict(chain or {"attempt": 0, "mode": agent.quota_retry_mode,
                    "count": agent.quota_retry_count, "interval": agent.quota_retry_interval,
                    "deadline": agent.quota_retry_deadline})
                policy["attempt"] += 1
                now = schedules.clock()
                due = None
                if not chain:
                    try:
                        due = datetime.fromisoformat(quota_recovery_due(quota, agent.quota_resume_delay))
                        if due <= now:
                            due = None
                    except ValueError:
                        pass
                due = retry_due(policy, now, due)
                project = project_of(body.project_id)
                current = {t["id"]: t for t in registry.ordered_tasks(project)}
                candidates = []
                owned = {line.removeprefix("[quota-owned] ") for line in run["output"].splitlines()
                         if line.startswith("[quota-owned] ")}
                for key in run["tasks"]:
                    task = current.get(key, {})
                    if key in safe and task.get("status") in {"todo", "approved"}:
                        candidates.append(key)
                    elif key in owned and task.get("status") == "blocked" and task.get("executor", "").casefold() == agent.name.casefold():
                        if resume_tree_owned(project, key):
                            candidates.append(key)
                if not candidates:
                    return
                snapshots = {key: [current[key]["status"], current[key].get("updated"), current[key].get("dispatched"),
                                   hashlib.sha256(task_path(project, key).read_bytes()).hexdigest()] for key in candidates}
                request = body.model_copy(update={"agent": agent.id, "tasks": candidates,
                                                "todos": [], "preview_token": "", "accept_directory": True})
                row = schedules.create(request.model_dump(), due, snapshots, source="quota", previous_run=previous, retry=policy)
                cli_runs.append_output(previous, f"[schedule] 额度耗尽，预约 {row['due']} · {row['id']}")
            except (ValueError, OSError) as error:
                cli_runs.append_output(previous, f"[schedule] 自动续跑未预约：{error}")

    def cycle_quota(agent, cfg, *, force=False):
        quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
        automatic = cfg.quota_refresh_mode != "manual" and agent.quota_auto_refresh
        if force:
            try:
                agent_quotas.refresh([agent], home, only_stale=False)
            except agent_usage.UsageUnavailable as error:
                return {"status": "failed", "reason": str(error), "windows": []}
            if agent.id in agent_quotas.paused:
                return {"status": "failed", "reason": "额度查询已暂停", "windows": []}
            quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
        elif automatic and quota["status"] != "ready":
            refresh_quota_quietly([agent], only_stale=False)
            quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
        return quota

    def schedule_prediction(rows, agent, cfg, minutes, target):
        agents = {a.id: a for a in cfg.catalog()}
        source = agent_quotas.key(agent)
        related = [row for row in rows if row["dispatch"]["agent"] in agents
                   and agent_quotas.key(agents[row["dispatch"]["agent"]]) == source]
        valid = []
        for row in related:
            if row["status"] not in {"pending", "starting"}:
                continue
            if row["id"] == "proposed" or row["status"] == "starting":
                valid.append(row)
                continue
            project = project_of(row["dispatch"]["project_id"])
            current = {task["id"]: task for task in registry.ordered_tasks(project)}
            if any(key in current and current[key].get("status") not in {"done", "closed", "review"}
                   and row["snapshots"].get(key, [])[:3] == [current[key].get("status"), current[key].get("updated"), current[key].get("dispatched")]
                   for key in row["dispatch"]["tasks"]):
                valid.append(row)
        return predict_windows(cycle_quota(agent, cfg), agent.quota_cycle_mode,
                               minutes, target, valid, schedules.clock())

    def validate_predictions(rows, changed_agents):
        cfg = cli_settings()
        for agent in cfg.catalog():
            if agent_quotas.key(agent) not in {agent_quotas.key(a) for a in cfg.catalog() if a.id in changed_agents}:
                continue
            cycles = [row["cycle"] for row in rows if row.get("cycle")
                      and row["status"] == "pending" and row["dispatch"]["agent"] == agent.id
                      and datetime.fromisoformat(row["due"]) > schedules.clock()]
            for cycle in cycles:
                prediction = schedule_prediction(rows, agent, cfg, cycle["minutes"], cycle["target"])
                if prediction["conflicts"]:
                    conflict = prediction["conflicts"][0]
                    raise ValueError(conflict["reason"] + ("；建议目标 " + conflict["next_target"] if conflict.get("next_target") else "；" + conflict.get("suggestion_reason", "请调整预约")))

    def schedule_preview(body):
        dispatch = CLIDispatch.model_validate(body["dispatch"])
        if not (dispatch.todos or dispatch.tasks) or (dispatch.todos and dispatch.stage != "planning"):
            raise ValueError("请选择任务卡或待规划项目待办")
        cfg = cli_settings()
        if dispatch.agent not in [choice.agent for choice in cfg.stage_options(dispatch.stage)]:
            raise ValueError("Agent 未配置到该阶段")
        agent = next((item for item in cfg.catalog() if item.id == dispatch.agent), None)
        if agent is None:
            raise ValueError("未找到指定 Agent")
        quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
        due = body.get("due")
        window_info = None
        delay = None
        cycle = None
        if body.get("target_reset") is not None or body.get("cycle_minutes") is not None:
            if body.get("due") is not None or body.get("window") is not None:
                raise ValueError("请选择一种定时方式")
            if body.get("target_reset") is None or body.get("cycle_minutes") is None:
                raise ValueError("请选择目标日期时间和额度周期")
            try:
                target = schedules.future(body["target_reset"])
            except ValueError as error:
                raise ValueError(str(error).replace("预约时间", "目标重置时间")) from None
            minutes = body["cycle_minutes"]
            start = cycle_start(target, minutes)
            try:
                due = schedules.future(start)
            except ValueError:
                raise ValueError("倒推启动时间已过，请重选目标日期时间或周期") from None
            window = check_cycle_window(cycle_quota(agent, cfg), agent.quota_cycle_mode, minutes, target, prediction=True)
            cycle = {"target": target, "minutes": minutes, "label": window.get("label", ""),
                     "mechanism": "first_use", "source": "Agent 配置「已确认首次调用启动额度周期」",
                     "calls": 1}
        if body.get("window") is not None:
            raw_window = body.get("window")
            raw_delay = body.get("delay")
            if isinstance(raw_window, bool) or not isinstance(raw_window, int):
                raise ValueError("请选择额度窗口")
            if isinstance(raw_delay, bool) or not isinstance(raw_delay, int) or raw_delay <= 0:
                raise ValueError("延迟须为正整数分钟")
            if quota["status"] != "ready" and cfg.quota_refresh_mode != "manual" and agent.quota_auto_refresh:
                try:
                    agent_quotas.refresh([agent], home)
                except agent_usage.UsageUnavailable:
                    pass
                quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
            if quota["status"] != "ready":
                reason = quota.get("reason") or "额度快照不可用"
                raise ValueError(f"无可靠重置时间（{reason}），请改用固定日期时间")
            windows = quota.get("windows") or []
            reset_hint = body.get("reset")
            selected = next((window for window in windows
                             if window.get("window_minutes") == raw_window and window.get("reset")
                             and (not reset_hint or window.get("reset") == reset_hint)), None)
            if selected is None:
                selected = next((window for window in windows
                                 if window.get("window_minutes") == raw_window and window.get("reset")), None)
            if selected is None:
                raise ValueError("所选额度窗口不可用，请改用固定日期时间或刷新额度")
            if not selected.get("reset"):
                raise ValueError("无可靠重置时间，请改用固定日期时间")
            delay = raw_delay
            due = reset_due(selected, delay)
            window_info = {
                "window_minutes": selected.get("window_minutes"),
                "reset": selected.get("reset"),
                "remaining": selected.get("remaining"),
                "label": selected.get("label", ""),
                "delay": delay,
            }
        if not due:
            raise ValueError("请选择预约时间")
        due = schedules.future(due)
        project = project_of(dispatch.project_id)
        current = {task["id"]: task for task in registry.ordered_tasks(project)}
        accepted, skipped, snapshots = [], [], {}
        reservations = schedules.read()
        replacements = set(dispatch.replace_schedules)
        reserved = {task_id for row in reservations
                    if row["status"] in {"pending", "starting"} and row["dispatch"]["project_id"] == dispatch.project_id
                    and not (row["id"] in replacements and row["status"] == "pending" and row["source"] == "manual")
                    for task_id in row["dispatch"]["tasks"]}
        for task_id in dict.fromkeys(dispatch.tasks):
            candidate = dispatch.model_copy(update={"tasks": [task_id], "todos": []})
            if task_id in current:
                related = {task_id}
                pending = [task_id]
                while pending:
                    for dep in current.get(pending.pop(), {}).get("waiting_on", []):
                        if dep in dispatch.tasks and dep not in related:
                            related.add(dep)
                            pending.append(dep)
                candidate = dispatch.model_copy(update={"tasks": [key for key in dispatch.tasks if key in related], "todos": []})
            try:
                if task_id in reserved:
                    raise ValueError("任务已有预约，请先处理原预约")
                if reserved.intersection(candidate.tasks):
                    raise ValueError("关联依赖任务已有预约，请先处理原预约")
                cli_dispatch_preview(candidate)
                task = current[task_id]
                if cycle and task["status"] != ("todo" if dispatch.stage == "planning" else "approved"):
                    required = "待规划" if dispatch.stage == "planning" else "已批准"
                    raise ValueError(f"倒推首次调用仅支持{required}任务（当前为 {task['status']}）")
                snapshots[task_id] = [task["status"], task.get("updated"), task.get("dispatched"),
                                      hashlib.sha256(task_path(project, task_id).read_bytes()).hexdigest()]
                accepted.append(task_id)
            except (ValueError, OSError) as error:
                skipped.append({"id": task_id, "reason": str(error)})
        changed = True
        while changed:
            changed = False
            for key in list(accepted):
                missing = [dep for dep in current[key].get("waiting_on", []) if dep not in accepted]
                if missing:
                    accepted.remove(key)
                    snapshots.pop(key, None)
                    skipped.append({"id": key, "reason": "等待依赖 " + "、".join(missing) + "，请先完成这些依赖任务"})
                    changed = True
        accepted = [task["id"] for task in order_execution_batch(
            [current[key] for key in accepted], strict=True)]
        accepted_todos = []
        todo_items = {item["id"]: item for item in read_todos(project["path"]) or []}
        for key in dict.fromkeys(dispatch.todos):
            try:
                cli_dispatch_preview(dispatch.model_copy(update={"tasks": [], "todos": [key]}))
                accepted_todos.append(key)
            except (ValueError, OSError) as error:
                skipped.append({"id": f"待办 #{key}", "reason": str(error)})
        prediction = None
        source_agents = {a.id for a in cfg.catalog() if agent_quotas.key(a) == agent_quotas.key(agent)}
        if cycle or any(row.get("cycle") and row["status"] == "pending" and row["dispatch"]["agent"] in source_agents for row in reservations):
            if replacements:
                schedules.replacement_rows(reservations, dispatch.project_id, accepted, replacements)
            proposed = dict(id="proposed", status="pending", due=due, cycle=cycle,
                            dispatch=dispatch.model_dump())
            candidates = [cycle] if cycle else [row["cycle"] for row in reservations
                          if row.get("cycle") and row["status"] == "pending" and row["dispatch"]["agent"] in source_agents]
            for candidate in candidates:
                prediction = schedule_prediction(reservations + [proposed], agent, cfg, candidate["minutes"], candidate["target"])
                if prediction["conflicts"]:
                    break
        return {"prediction": prediction, "dispatch": dispatch.model_copy(update={"tasks": accepted, "todos": accepted_todos,
                                                         "accept_directory": True}).model_dump(),
                "todos": [{"id": key, "title": todo_items[key]["title"]} for key in accepted_todos],
                "due": due, "snapshots": snapshots, "skipped": skipped, "cycle": cycle,
                "timezone": schedule_timezone(), "quota": schedule_quota_summary(quota),
                "window": window_info, "delay": delay}

    @app.post("/api/agent-schedules/preview")
    def preview_schedule(body: dict):
        with lock, TASK_CHANGES:
            return schedule_preview(body)

    @app.post("/api/agent-schedules")
    def create_schedule(body: dict):
        with lock, TASK_CHANGES:
            preview = schedule_preview(body)
            if preview["skipped"]:
                reasons = "；".join(f"{item['id']}：{item['reason']}" for item in preview["skipped"])
                prefix = "任务已有预约" if any("已有预约" in item["reason"] for item in preview["skipped"]) else "部分任务无法定时"
                raise ValueError(f"{prefix}（{reasons}）")
            if preview.get("prediction") and preview["prediction"]["conflicts"]:
                conflict = preview["prediction"]["conflicts"][0]
                raise ValueError(conflict["reason"] + ("；建议目标 " + conflict["next_target"] if conflict.get("next_target") else "；" + conflict.get("suggestion_reason", "请调整预约")))
            dispatch = preview["dispatch"]
            if not (dispatch["tasks"] or dispatch["todos"]):
                raise ValueError("没有合格任务可直接定时，请查看跳过原因")
            converted = []
            errors = []
            for todo in preview.get("todos", []):
                try:
                    task = add_task(dispatch["project_id"], TaskCreate(title=todo["title"], from_todo=todo["id"]))
                    converted.append(task)
                except (ValueError, OSError, KeyError) as error:
                    errors.append(f"待办 #{todo['id']}：{error}")
            dispatch["tasks"] = list(dict.fromkeys(dispatch["tasks"] + [task["id"] for task in converted]))
            dispatch["todos"] = []
            if not dispatch["tasks"]:
                raise ValueError("转换失败：" + "；".join(errors))
            try:
                final = schedule_preview({"dispatch": dispatch, "due": preview["due"]})
                if final["skipped"]:
                    raise ValueError("；".join(f"{item['id']}：{item['reason']}" for item in final["skipped"]))
                row = schedules.create(final["dispatch"], final["due"], final["snapshots"],
                                       source="cycle" if preview["cycle"] else "manual", cycle=preview["cycle"],
                                       validate=validate_packages, replace=dispatch.get("replace_schedules", []))
            except (ValueError, OSError) as error:
                raise ValueError(f"{error}；已转换任务保留：" + "、".join(task["id"] for task in converted)) from error
            return {**row, "converted": converted, "conversion_errors": errors}

    @app.get("/api/agent-schedules")
    def list_schedules():
        with lock, TASK_CHANGES:
            return {"schedules": [dict(row, model=cli_settings().stage_choice(row["dispatch"]["stage"], row["dispatch"]["agent"]).model or "CLI 默认") for row in schedules.read()]}

    def check_cycle_removal(row, removed):
        current = {task["id"]: task for task in registry.ordered_tasks(project_of(row["dispatch"]["project_id"]))}
        members = set(row["dispatch"]["tasks"])
        remaining = members - removed
        for key in members:
            for dep in current.get(key, {}).get("waiting_on", []):
                if dep in members and (key in remaining) != (dep in remaining):
                    raise ValueError(f"依赖任务 {key}、{dep} 必须在同一进程")

    @app.patch("/api/agent-schedules/{identifier}")
    def edit_schedule(identifier: str, body: dict):
        with lock, TASK_CHANGES:
            if body.get("due") is not None or body.get("delay") is not None:
                result = batch_schedules({**body, "items": [{"id": identifier}]})
                return next(row for row in result["schedules"] if row["id"] == identifier)
            if body.get("remove"):
                row = next((row for row in schedules.read() if row["id"] == identifier), None)
                if row and row.get("cycle"):
                    check_cycle_removal(row, {body["remove"]})
            return schedules.edit(identifier, due=body.get("due"), remove=body.get("remove"),
                                  cancel=bool(body.get("cancel")), delete=bool(body.get("delete")))

    @app.post("/api/agent-schedules/batch")
    def batch_schedules(body: dict):
        if not isinstance(body, dict):
            raise ValueError("请求格式错误")
        targets = body.get("items")
        with lock, TASK_CHANGES:
            due = body.get("due")
            mode = body.get("mode")
            if mode not in {None, "fixed", "window", "cycle"}:
                raise ValueError("无效改期方式")
            if not isinstance(targets, list) or not targets:
                raise ValueError("请选择定时任务")
            found = {row["id"]: row for row in schedules.read()}
            if body.get("cancel"):
                removals = {}
                for item in targets:
                    if isinstance(item, dict) and item.get("task_id"):
                        removals.setdefault(item["id"], set()).add(item["task_id"])
                for key, ids in removals.items():
                    row = found.get(key)
                    if row and row.get("cycle"):
                        check_cycle_removal(row, ids)
            if due is not None and mode in {None, "cycle"}:
                for item in targets:
                    key = item["id"] if isinstance(item, dict) else item
                    row = found.get(key)
                    if row and row.get("cycle"):
                        cfg = cli_settings()
                        agent = next((a for a in cfg.catalog() if a.id == row["dispatch"]["agent"]), None)
                        if not agent:
                            raise ValueError("Agent 已移除")
                        check_cycle_window(cycle_quota(agent, cfg), agent.quota_cycle_mode, row["cycle"]["minutes"], due, prediction=True)
                    elif mode == "cycle":
                        raise ValueError("普通预约请明确改为固定时间或重置后")
            due_by_id = None
            if body.get("delay") is not None:
                found = {row["id"]: row for row in schedules.read()}
                due_by_id = {}
                for item in targets:
                    key = item["id"] if isinstance(item, dict) else item
                    row = found.get(key)
                    if not row:
                        raise ValueError("找不到定时任务")
                    if isinstance(item, dict) and item.get("task_id"):
                        raise ValueError("请先拆分任务再改期")
                    result = schedule_preview({"dispatch": row["dispatch"], "window": body.get("window"), "delay": body["delay"]})
                    due_by_id[key] = result["due"]
            return {"schedules": schedules.batch(targets, due=due, due_by_id=due_by_id, mode=mode or ("window" if due_by_id is not None else None),
                                                 cancel=bool(body.get("cancel")), delete=bool(body.get("delete")),
                                                 validate=lambda rows: validate_predictions(rows, {found[item["id"] if isinstance(item, dict) else item]["dispatch"]["agent"] for item in targets}) if due is not None or due_by_id is not None else None)}

    def validate_packages(rows, target):
        dispatch = CLIDispatch.model_validate(target["dispatch"])
        current = {task["id"]: task for task in registry.ordered_tasks(project_of(dispatch.project_id))}
        membership = {}
        for row in rows:
            if row["status"] not in {"pending", "starting", "missed"} or row["dispatch"]["project_id"] != dispatch.project_id or row["dispatch"]["stage"] != dispatch.stage:
                continue
            for key in row["dispatch"]["tasks"]:
                if key in membership:
                    raise ValueError(f"{key} 已有预约")
                membership[key] = row["id"]
        for key, identifier in membership.items():
            for dep in dependency_ids(current.get(key, {}).get("depends", "")):
                if dep in membership and membership[dep] != identifier and current.get(dep, {}).get("status") not in {"review", "done", "closed"}:
                    raise ValueError(f"依赖任务 {key}、{dep} 必须在同一进程")
        if target["status"] == "pending" and target["dispatch"]["tasks"]:
            if target.get("cycle"):
                cfg = cli_settings()
                agent = next((a for a in cfg.catalog() if a.id == dispatch.agent), None)
                if not agent:
                    raise ValueError("Agent 已移除")
                cycle = target["cycle"]
                check_cycle_window(cycle_quota(agent, cfg), agent.quota_cycle_mode, cycle["minutes"], cycle["target"], prediction=True)
            validate_predictions(rows, {dispatch.agent})
            for key in dispatch.tasks:
                task = current.get(key, {})
                if target.get("cycle") and task.get("status") != ("todo" if dispatch.stage == "planning" else "approved"):
                    raise ValueError(f"{key} 不符合倒推阶段的任务状态")
                snap = target["snapshots"].get(key)
                if not snap or [task.get("status"), task.get("updated"), task.get("dispatched")] != snap[:3]:
                    raise ValueError(f"{key} 任务数据已变化")
                if len(snap) > 3 and hashlib.sha256(task_path(project_of(dispatch.project_id), key).read_bytes()).hexdigest() != snap[3]:
                    raise ValueError(f"{key} 任务卡内容已变化")
            cli_dispatch_preview(dispatch)

    @app.post("/api/agent-schedules/regroup")
    def regroup_schedules(body: dict):
        with lock, TASK_CHANGES:
            targets = body.get("items", [])
            destination = body.get("destination")
            additions = body.get("tasks", [])
            snapshots = {}
            if additions:
                row = next((row for row in schedules.read() if row["id"] == destination), None)
                if not row:
                    raise ValueError("找不到目标预约")
                dispatch = CLIDispatch.model_validate(row["dispatch"])
                current = {task["id"]: task for task in registry.ordered_tasks(project_of(dispatch.project_id))}
                for key in additions:
                    if key not in current:
                        raise ValueError(f"找不到任务 {key}")
                    task = current[key]
                    snapshots[key] = [task["status"], task.get("updated"), task.get("dispatched"),
                                      hashlib.sha256(task_path(project_of(dispatch.project_id), key).read_bytes()).hexdigest()]
            return schedules.regroup(targets, destination=destination, due=body.get("due"),
                                     append=additions, snapshots=snapshots, validate=validate_packages)

    def run_schedule(row):
        dispatch = CLIDispatch.model_validate(row["dispatch"])
        project = project_of(dispatch.project_id)
        if row.get("cycle"):
            cfg = cli_settings()
            agent = next((a for a in cfg.catalog() if a.id == dispatch.agent), None)
            if not agent:
                raise ValueError("Agent 已移除")
            cycle = row["cycle"]
            if any(run.get("agent") == dispatch.agent and run.get("result") in {"running", "unknown"} for run in cli_runs.recent()):
                raise ValueError("该 Agent 已有运行中的调用，无法核实首次调用条件")
            check_cycle_window(cycle_quota(agent, cfg, force=True), agent.quota_cycle_mode, cycle["minutes"], cycle["target"], now=schedules.clock())
        if row["source"] == "quota":
            cfg = cli_settings()
            agent = next((a for a in cfg.catalog() if a.id == dispatch.agent), None)
            if not agent or not agent.quota_auto_resume:
                raise ValueError("自动续跑已关闭")
            if agent.quota_auto_refresh and cfg.quota_refresh_mode != "manual":
                refresh_quota_quietly([agent], only_stale=False)
            quota = agent_quotas.view(agent, home, ttl=quota_ttl(cfg))
            if quota["status"] != "ready" or not quota["windows"]:
                raise ValueError("无法核实额度，请人工改期")
            exhausted = any(w.get("remaining", 0) <= 0 for w in quota["windows"])
            if row.get("retry"):
                retry_due(row["retry"], schedules.clock(), schedules.clock())
            elif exhausted:
                raise ValueError("额度仍不足，请人工改期")
        current = {task["id"]: task for task in registry.ordered_tasks(project)}
        results, accepted = [], []
        promoted = {}
        for task_id in dispatch.tasks:
            task = current.get(task_id, {})
            path = None
            try:
                snapshot = row["snapshots"][task_id]
                path = task_path(project, task_id)
                if [task.get("status"), task.get("updated"), task.get("dispatched")] != snapshot[:3]:
                    raise ValueError("任务状态或派发记录已变化")
                if len(snapshot) > 3 and hashlib.sha256(path.read_bytes()).hexdigest() != snapshot[3]:
                    raise ValueError("任务卡内容已变化")
                if row.get("cycle") and task.get("status") != ("todo" if dispatch.stage == "planning" else "approved"):
                    raise ValueError("任务已不符合倒推阶段状态")
                if row["source"] == "quota" and task.get("status") == "blocked":
                    if not resume_tree_owned(project, task_id) or task.get("executor", "").casefold() != agent.name.casefold():
                        raise ValueError("无法核实原工作树和执行者")
                    if exhausted:
                        accepted.append(task_id)
                        continue
                    original = path.read_text(encoding="utf-8")
                    updated = append_section(set_field(original, "status", "approved"), "执行记录", "- 额度恢复，按原授权接续原工作树。")
                    write_atomic(path, updated)
                    promoted[path] = (original, updated)
                accepted.append(task_id)
            except (ValueError, OSError) as error:
                if path in promoted:
                    original, updated = promoted.pop(path)
                    if path.read_text(encoding="utf-8") == updated:
                        write_atomic(path, original)
                results.append({"id": task_id, "reason": str(error)})
        if accepted and row["source"] == "quota" and exhausted:
            next_policy = {**row["retry"], "attempt": row["retry"]["attempt"] + 1}
            row["due"] = retry_due(next_policy, schedules.clock())
            row["retry"] = next_policy
            row["dispatch"]["tasks"] = accepted
            row["status"] = "pending"
            return results + [{"reason": "额度仍不足，等待下次尝试"}]
        if accepted:
            changed = True
            while changed:
                changed = False
                for key in list(accepted):
                    missing = [dep for dep in current[key].get("waiting_on", []) if dep not in accepted]
                    if missing:
                        accepted.remove(key)
                        results.append({"id": key, "reason": "等待依赖 " + "、".join(missing) + "，请先完成这些依赖任务"})
                        changed = True
        if accepted:
            try:
                if dispatch.agent not in [choice.agent for choice in cli_settings().stage_options(dispatch.stage)]:
                    raise ValueError("Agent 未配置到该阶段")
                result = dispatch_cli(dispatch.model_copy(update={"tasks": accepted}), set(), auto_resume=row["source"] not in {"quota", "cycle"} or bool(row.get("retry")), retry_launch=not row.get("cycle"), quota_chain=row.get("retry"))
            except Exception:
                for path, (original, updated) in promoted.items():
                    if path.read_text(encoding="utf-8") == updated:
                        write_atomic(path, original)
                raise
            if row.get("previous_run"):
                cli_runs.append_output(result["run_id"], "[schedule] 接续运行 " + row["previous_run"])
                cli_runs.append_output(row["previous_run"], "[schedule] 续跑 " + result["run_id"])
            results.extend({"id": task_id, "run_id": result["run_id"]} for task_id in accepted)
        return results

    def verify_cycle_schedules():
        rows = schedules.read()
        changed = False
        for row in rows:
            if row.get("source") != "cycle" or row["status"] != "finished" or row.get("cycle_result"):
                continue
            run_id = next((item.get("run_id") for item in row.get("results", []) if item.get("run_id")), None)
            if not run_id:
                continue
            run = cli_runs.get_output(run_id)
            if run and run["result"] == "running":
                continue
            cfg = cli_settings()
            agent = next((a for a in cfg.catalog() if a.id == row["dispatch"]["agent"]), None)
            quota = {}
            if not agent:
                row["cycle_result"] = {"status": "unverified", "reason": "Agent 已移除"}
            else:
                quota = cycle_quota(agent, cfg, force=True)
                if quota.get("status") == "loading":
                    continue
                row["cycle_result"] = cycle_result(quota, row["cycle"])
            row["cycle_result"]["verified_at"] = datetime.now().astimezone().isoformat(timespec="seconds")
            row["quota_after"] = schedule_quota_summary(quota) if agent else None
            changed = True
        if changed:
            schedules.save(rows)

    def schedule_loop():
        while not schedule_stop.wait(1):
            try:
                with lock, TASK_CHANGES:
                    schedules.scan(run_schedule)
                    verify_cycle_schedules()
            except Exception:
                logging.exception("CLI schedule scan failed")

    @app.get("/api/agent-dispatch/runs")
    def list_agent_dispatch_runs():
        return {"runs": cli_runs.recent()}

    @app.get("/api/agent-dispatch/runs/{run_id}/output")
    def get_agent_dispatch_run_output(run_id: str):
        data = cli_runs.get_output(run_id)
        if data is None:
            raise HTTPException(status_code=404, detail="找不到指定的运行记录")
        return data

    @app.post("/api/agent-dispatch/runs/delete")
    def delete_agent_dispatch_runs(body: dict):
        if not isinstance(body, dict) or not isinstance(body.get("run_ids"), list) or not body["run_ids"]:
            raise HTTPException(status_code=400, detail="请先选择要清理的运行记录")
        logs_only = bool(body.get("logs_only", False))
        return cli_runs.delete_runs(body["run_ids"], logs_only=logs_only)

    @app.post("/api/agent-dispatch/runs/{run_id}/stop")
    def stop_agent_dispatch(run_id: str):
        cli_runs.stop(run_id)
        return {"ok": True}

    @app.post("/api/agent-dispatch/runs/{run_id}/acknowledge")
    def acknowledge_agent_dispatch(run_id: str):
        cli_runs.acknowledge(run_id)
        return {"ok": True}

    def supports_quota(agent):
        return agent.active and agent.id in agent_usage.SOURCES

    def is_quota_eligible(agent):
        if not agent or not agent.active or not cli_runtime.is_enabled(agent.id):
            return False
        return cli_runtime.get_probe(agent.id).get("state") == "available"

    def active_task_summary(runs):
        """Unique tasks across active runs, with their live status distribution."""
        seen = {}
        for run in runs:
            for item in run.get("task_items") or []:
                key = (run.get("cwd") or "", item.get("id") or "")
                if key not in seen:
                    seen[key] = item.get("status") or "missing"
        distribution = {}
        for status in seen.values():
            distribution[status] = distribution.get(status, 0) + 1
        return len(seen), distribution

    def cli_stats():
        sync_running_agents()
        settings = cli_settings()
        ttl = quota_ttl(settings)
        agents = {agent.id: agent for agent in settings.catalog()}
        active_runs = cli_runs.active_runs()
        counts = cli_runs.counts()
        rows = []
        for identifier in dict.fromkeys((*agents, *counts)):
            agent = agents.get(identifier)
            agent_runs = [run for run in active_runs if run["agent"] == identifier]
            active_task_total, task_status_counts = active_task_summary(agent_runs)
            eligible = is_quota_eligible(agent)
            enabled = bool(agent and cli_runtime.is_enabled(agent.id))
            probe_state = cli_runtime.get_probe(agent.id).get("state", "off") if agent else "missing"
            if not agent:
                quota = {
                    "status": "missing", "reason": "Agent 已从配置移除", "source": None,
                    "updated": None, "windows": [],
                }
            elif not agent.active:
                quota = {
                    "status": "inactive", "reason": "已设为不活动", "source": agent_usage.SOURCES.get(agent.id),
                    "updated": None, "windows": [],
                }
            elif enabled and probe_state != "available":
                quota = {
                    "status": "probing" if probe_state == "probing" else "unavailable",
                    "reason": cli_runtime.get_probe(agent.id).get("reason", "CLI 未就绪"),
                    "source": agent_usage.SOURCES.get(agent.id), "updated": None, "windows": [],
                }
            elif supports_quota(agent) or enabled:
                quota = agent_quotas.view(agent, home, ttl=ttl)
            else:
                quota = {
                    "status": "disabled", "reason": "未手动开启", "source": None,
                    "updated": None, "windows": [],
                }
            rows.append({"id": identifier, "name": agent.name if agent else identifier,
                         "active": bool(agent.active) if agent else False,
                         "enabled": enabled, "state": probe_state, "eligible": eligible, "quota": quota,
                         "visible": bool(agent and agent.active and (enabled or supports_quota(agent))),
                         "retry": ("connection" if quota["status"] == "unavailable" else
                                   "quota" if agent and supports_quota(agent) and quota["status"] not in
                                   {"ready", "loading", "probing", "unavailable"} else None),
                         "active_runs": agent_runs,
                         "active_task_total": active_task_total,
                         "task_status_counts": task_status_counts,
                         "process_count": len(agent_runs),
                         "supports_quota": bool(agent and supports_quota(agent)),
                         "quota_auto_refresh": bool(agent.quota_auto_refresh) if agent else True,
                         **dict(planning=0, execution=0, unknown=0), **counts.get(identifier, {})})
        return {"agents": rows, "quota_refresh_mode": settings.quota_refresh_mode}

    @app.get("/api/agent-stats")
    def get_cli_stats():
        return cli_stats()

    @app.post("/api/agent-stats/refresh-quota")
    def refresh_cli_quota(agent_id: str | None = None, automatic: bool = False):
        if not automatic:
            agent_quotas.resume(agent_id)
        eligible_agents = [agent for agent in cli_settings().catalog()
                           if supports_quota(agent) and (agent_id is None or agent.id == agent_id)
                           and (not automatic or agent.quota_auto_refresh)
                           and (not cli_runtime.is_enabled(agent.id) or is_quota_eligible(agent))]
        try:
            agent_quotas.refresh(eligible_agents, home)
        except agent_usage.UsageUnavailable as error:
            raise HTTPException(status_code=409, detail=error.reason) from None
        return cli_stats()

    @app.post("/api/agent-stats/cancel-quota")
    def cancel_cli_quota(agent_id: str | None = None):
        agent_quotas.cancel(agent_id)
        return cli_stats()

    @app.get("/api/project-todos")
    def project_todos(status: Literal["open", "done"] | None = None):
        return {"todos": registry.todos(status=status)}

    @app.post("/api/projects/{identifier}/todos")
    def add_project_todo(identifier: str, body: ProjectTodoCreate):
        return registry.add_todo(identifier, body.title, body.notes)

    @app.post("/api/project-todos/move")
    def move_project_todos(body: TodoMove):
        project_of(body.target_id)
        moved, failures = [], []
        for item in {item.id: item for item in body.items}.values():
            copies = {}

            def discard():
                for _, path in copies.values():
                    path.unlink(missing_ok=True)

            try:
                project_of(item.source_id)
                row = registry.move_todo(item.id, item.source_id, body.target_id,
                    lambda notes, source, target: move_todo_images(notes, source, target, item.id, copies), discard)
                moved.append(row)
            except HTTPException as error:
                failures.append({"id": item.id, "error": str(error.detail)})
            except (OSError, ValueError, KeyError) as error:
                failures.append({"id": item.id, "error": str(error)})
        return {"moved": moved, "failures": failures}

    @app.patch("/api/project-todos/{identifier}")
    def change_project_todo(identifier: int, body: ProjectTodoChange):
        return registry.edit_todo(identifier, **body.model_dump(exclude_unset=True))

    @app.delete("/api/project-todos/{identifier}")
    def delete_project_todo(identifier: int):
        registry.delete_todo(identifier)
        return {"ok": True}

    cli_runs.resume()
    sync_running_agents()
    return app
