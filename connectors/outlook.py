import json
import os
import re
from datetime import datetime, time, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path
from time import sleep
from urllib.parse import quote, urlencode, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
import msal

from core.models import CHINA, CONTACT_FIELDS, UNTITLED, contact_values, iso
from .base import ChangePage, ConnectorError, WriteResult

ORIGIN = "https://graph.microsoft.com"
TZ = "China Standard Time"
PREFER = f'outlook.timezone="{TZ}", outlook.body-content-type="text", IdType="ImmutableId"'
SCOPES = ["User.Read", "Calendars.ReadWrite", "Tasks.ReadWrite", "MailboxSettings.ReadWrite"]
CONTACT_SCOPES = [*SCOPES, "Contacts.ReadWrite"]
DEFAULT_CONTACT_FOLDER = "default"
WINDOWS_ZONES = {
    "UTC": "UTC", "GMT Standard Time": "Europe/London",
    "Romance Standard Time": "Europe/Paris", "W. Europe Standard Time": "Europe/Berlin",
    "Tokyo Standard Time": "Asia/Tokyo", "Korea Standard Time": "Asia/Seoul",
    "Singapore Standard Time": "Asia/Singapore", "Taipei Standard Time": "Asia/Taipei",
    "India Standard Time": "Asia/Kolkata", "AUS Eastern Standard Time": "Australia/Sydney",
    "Eastern Standard Time": "America/New_York", "Central Standard Time": "America/Chicago",
    "Mountain Standard Time": "America/Denver", "Pacific Standard Time": "America/Los_Angeles",
}


class OutlookAuth:
    def __init__(self, client_id):
        self.client_id = client_id
        self.app = None

    def token(self, interactive=False, *, device_prompt=None, scopes=None):
        try:
            return self._token(interactive, device_prompt, scopes or SCOPES)
        except OSError as error:
            raise ConnectorError("无法访问 Microsoft 登录服务或本机令牌缓存") from error

    def _token(self, interactive, device_prompt, scopes):
        if not self.client_id:
            raise ConnectorError("请先在 config.json 中填写 Outlook 客户端 ID")
        if self.app is None:
            self.cache = msal.SerializableTokenCache()
            # Keep the historical folder name (the app started as todo-calendar): renaming it would
            # drop the saved Outlook sign-in of existing installs.
            user_data = Path(os.environ["LOCALAPPDATA"]) if os.name == "nt" else Path.home() / ".local/share"
            self.path = user_data / "TodoCalendar" / f"msal-{self.client_id}.json"
            if self.path.exists():
                self.cache.deserialize(self.path.read_text(encoding="utf-8"))
            self.app = msal.PublicClientApplication(
                self.client_id, authority="https://login.microsoftonline.com/consumers",
                token_cache=self.cache,
            )
        result = None
        try:
            accounts = self.app.get_accounts()
            if accounts:
                result = self.app.acquire_token_silent(scopes, account=accounts[0])
            if not result and device_prompt is not None:
                result = self._device_login(device_prompt, scopes)
            elif not result and interactive:
                result = self.app.acquire_token_interactive(
                    scopes, timeout=180,
                    error_template="Microsoft 登录未完成（$error）。请返回本机应用查看提示。"
                    "\n\n请勿分享地址栏或授权回调内容。",
                )
        except msal.BrowserInteractionTimeoutError as error:
            raise ConnectorError(
                "登录超时。请查看 Microsoft 登录页的提示，处理后再点击「连接 Outlook」。", 401,
            ) from error
        finally:
            if self.cache.has_state_changed:
                self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                temp = self.path.with_suffix(".tmp")
                fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(self.cache.serialize())
                temp.replace(self.path)
        if not result or "access_token" not in result:
            failure = result or {}
            code = failure.get("error", "")
            if code == "unauthorized_client":
                raise ConnectorError(
                    "Microsoft 拒绝了此应用的登录（unauthorized_client）。请核对 config.json 中的"
                    " outlook_client_id 是否与 Entra 应用注册中的「应用程序（客户端）ID」一致，"
                    "并确认该应用支持个人 Microsoft 帐户。", 401,
                )
            if code in ("server_error", "temporarily_unavailable"):
                match = re.search(r"\bAADSTS[0-9]+\b", failure.get("error_description") or "")
                detail = f" · {match[0]}" if match else ""
                next_step = "请稍后重试设备代码登录。" if device_prompt is not None else (
                    "请重试「连接 Outlook」，仍失败时可按 README 使用设备代码登录。"
                )
                raise ConnectorError(f"Microsoft 登录服务返回 {code}{detail}。{next_step}", 401)
            raise ConnectorError(f"需要登录 Outlook。{code}".strip(), 401)
        return result["access_token"]

    def _device_login(self, prompt, scopes):
        flow = self.app.initiate_device_flow(scopes=scopes)
        if not flow.get("user_code") or not flow.get("verification_uri"):
            return flow
        prompt(flow["verification_uri"], flow["user_code"])
        return self.app.acquire_token_by_device_flow(flow)


class PlainNotes(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self.hidden = False

    def handle_starttag(self, tag, attrs):
        if tag in ("head", "script", "style"):
            self.hidden = True
        if tag == "br" and not self.hidden:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in ("head", "script", "style"):
            self.hidden = False
        if tag in ("div", "p", "li") and not self.hidden:
            self.parts.append("\n")

    def handle_data(self, value):
        if not self.hidden:
            self.parts.append(value)


def notes_text(body):
    body = body or {}
    content = body.get("content") or ""
    if body.get("contentType", "").lower() != "html":
        return content
    parser = PlainNotes()
    parser.feed(content)
    return "".join(parser.parts).strip()


def graph_datetime(value, *, all_day=False):
    if not value or not value.get("dateTime"):
        return None
    result = datetime.fromisoformat(value["dateTime"])
    if all_day:
        return iso(datetime.combine(result.date(), time.min))
    if result.tzinfo is None:
        zone = value.get("timeZone") or TZ
        if zone in (TZ, "Asia/Shanghai", "Asia/Chongqing", "Asia/Hong_Kong"):
            result = result.replace(tzinfo=CHINA)
        else:
            try:
                result = result.replace(tzinfo=ZoneInfo(WINDOWS_ZONES.get(zone, zone)))
            except ZoneInfoNotFoundError as error:
                raise ConnectorError(f"无法解析 Outlook 返回的时区 {zone}") from error
    return iso(result.astimezone(CHINA).replace(tzinfo=None))


def retry_delay(headers):
    value = httpx.Headers(headers).get("Retry-After", "1")
    try:
        return max(0, int(value))
    except ValueError:
        try:
            return max(0, (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError):
            return 1


def safe_url(path, version="v1.0"):
    url = f"{ORIGIN}/{version}{path}" if path.startswith("/") else path
    split = urlsplit(url)
    if split.scheme != "https" or split.netloc != "graph.microsoft.com":
        raise ConnectorError("Graph 返回了无效的分页地址")
    return url


def group_path(kind, cid):
    quoted = quote(cid, safe="")
    if kind == "contact":
        if cid == DEFAULT_CONTACT_FOLDER:
            return "/me/contacts"
        return f"/me/contactFolders/{quoted}/contacts"
    return f"/me/calendars/{quoted}/events" if kind == "event" else f"/me/todo/lists/{quoted}/tasks"


def item_path(item):
    id_ = quote(item["remote_id"], safe="")
    if item["kind"] == "event":
        return f"/me/events/{id_}"
    return f'{group_path(item["kind"], item["container_id"])}/{id_}'


def payload(item, previous=None):
    if item["kind"] == "contact":
        details = item["contact"]
        old = previous["contact"] if previous else {}
        fields = {remote: details[local] for local, remote in CONTACT_FIELDS.items()
                  if old.get(local) != details[local]}
        if not previous or item["notes"] != previous["notes"]:
            fields["personalNotes"] = item["notes"]
        if item["title"] != UNTITLED or (previous and item["title"] != previous["title"]):
            # Graph can regenerate displayName when other fields are edited.
            fields["displayName"] = item["title"]
        return fields

    def dt(value):
        return {"dateTime": value, "timeZone": TZ}

    fields = {
        "categories": ("categories", item["categories"]),
        "notes": ("body", {"contentType": "text", "content": item["notes"]}),
    }
    if item["kind"] == "event":
        fields.update(
            title=("subject", item["title"]), location=("location", {"displayName": item["location"]}),
            start_at=("start", dt(item["start_at"])), end_at=("end", dt(item["end_at"])),
            all_day=("isAllDay", item["all_day"]),
        )
        if previous and any(previous[key] != item[key] for key in ("start_at", "end_at", "all_day")):
            previous = {key: value for key, value in previous.items() if key not in ("start_at", "end_at", "all_day")}
    else:
        if item.get("importance") is not None:
            fields["importance"] = ("importance", item["importance"])
        fields.update(title=("title", item["title"]), status=("status", item["status"]),
                      due_date=("dueDateTime", dt(item["due_date"] + "T00:00:00") if item["due_date"] else None))
    return {key: value for local, (key, value) in fields.items()
            if previous is None or local not in previous or item[local] != previous[local]}


class Outlook:
    def __init__(self, auth, client, *, include_contacts=False):
        self.auth = auth
        self.client = client
        self.include_contacts = include_contacts
        self.access_token = None

    def login(self):
        self.access_token = self.auth.token(
            interactive=True, scopes=CONTACT_SCOPES if self.include_contacts else SCOPES,
        )

    def request(self, method, path, *, data=None, version="v1.0"):
        if self.access_token is None:
            self.access_token = self.auth.token(scopes=CONTACT_SCOPES) if self.include_contacts else self.auth.token()
        headers = {"Authorization": f"Bearer {self.access_token}", "Prefer": PREFER}
        for attempt in range(4):
            try:
                response = self.client.request(
                    method, safe_url(path, version), headers=headers, json=data,
                )
            except httpx.HTTPError as error:
                raise ConnectorError(f"无法连接 Microsoft Graph（{type(error).__name__}）",
                                     uncertain=method != "GET") from error
            if response.status_code != 429 or attempt == 3:
                break
            sleep(retry_delay(response.headers))
        try:
            body = response.json() if response.content else {}
        except ValueError as error:
            raise ConnectorError("Graph 返回了无法读取的响应", response.status_code,
                                 uncertain=method != "GET") from error
        if response.is_error:
            raise ConnectorError(WriteResult(response.status_code, body).explanation,
                                 response.status_code,
                                 uncertain=method != "GET" and response.status_code >= 500)
        return body

    def pages(self, path, *, version="v1.0"):
        records = []
        while path:
            body = self.request("GET", path, version=version)
            if "value" not in body:
                raise ConnectorError("Graph 分页缺少条目列表")
            records.extend(body["value"])
            path = body.get("@odata.nextLink")
        return records, body.get("@odata.deltaLink")

    def principal(self):
        return self.request("GET", "/me?$select=id")["id"]

    def master_categories(self):
        categories, _ = self.pages("/me/outlook/masterCategories")
        return [dict(id=row["id"], name=row["displayName"], color=row.get("color")) for row in categories]

    def catalog(self):
        calendars, _ = self.pages("/me/calendars")
        lists, _ = self.pages("/me/todo/lists")
        catalog = {
            "calendars": [dict(id=c["id"], name=c["name"], default=c.get("isDefaultCalendar", False),
                               color=c.get("hexColor") or c.get("color"), writable=c.get("canEdit", True),
                               show_in_picker=bool(c.get("isDefaultCalendar") or c.get("hexColor")
                                                   or c.get("color") not in (None, "auto")))
                          for c in calendars],
            "todo_lists": [dict(id=c["id"], name=c["displayName"], color=None,
                                default=c.get("wellknownListName") == "defaultList", writable=True)
                           for c in lists],
            "categories": self.master_categories(),
        }
        if self.include_contacts:
            folders, _ = self.pages("/me/contactFolders")
            catalog["contact_folders"] = [
                dict(id=DEFAULT_CONTACT_FOLDER, name="默认联系人", default=True),
                *(dict(id=folder["id"], name=folder["displayName"], default=False) for folder in folders),
            ]
        return catalog

    def changes(self, kind, container, window, cursor):
        cid = quote(container["id"], safe="")
        if kind == "todo":
            return self.delta(f"/me/todo/lists/{cid}/tasks/delta", cursor)
        if kind == "contact":
            path = group_path(kind, container["id"])
            if not container["default"]:
                try:
                    return self.delta(f"{path}/delta", cursor)
                except ConnectorError as error:
                    if error.status not in (400, 404, 405, 501):
                        raise
            records, _ = self.pages(path)
            return ChangePage(records, None, True)
        params = urlencode(dict(startDateTime=window[0], endDateTime=window[1]))
        path = "/me/calendarView" if container["default"] else f"/me/calendars/{cid}/calendarView"
        try:
            page = self.delta(f"{path}/delta?{params}", cursor,
                              "v1.0" if container["default"] else "beta")
        except ConnectorError as error:
            if container["default"] or error.status not in (400, 403, 404, 405, 501):
                raise
            records, _ = self.pages(f"{path}?{params}")
            return ChangePage(records, None, True)
        return self.fill_event_details(page, f"{path}?{params}")

    def fill_event_details(self, page, path):
        # Some calendar delta payloads omit subject and isAllDay on occurrences.
        incomplete = {
            record["id"] for record in page.records if "@removed" not in record
            and (not (record.get("subject") or "").strip() or record.get("isAllDay") is None)
        }
        if incomplete:
            records, _ = self.pages(path)
            details = {record["id"]: record for record in records if record["id"] in incomplete}
            page.records = [
                details.get(record["id"], record) if "@removed" not in record else record
                for record in page.records
            ]
        return page

    def delta(self, path, cursor, version="v1.0"):
        try:
            rows, link = self.pages(cursor or path, version=version)
        except ConnectorError as error:
            if not cursor or error.status not in (400, 404, 410):
                raise
            rows, link = self.pages(path, version=version)
            cursor = None
        if not link:
            raise ConnectorError("Graph 分页缺少增量链接")
        return ChangePage(rows, link, not cursor)

    def decode(self, kind, container, record):
        title_key = {"event": "subject", "todo": "title", "contact": "displayName"}[kind]
        title = record.get(title_key) or ""
        result = dict(kind=kind, container_id=container["id"], container_name=container["name"],
                      title=title if title.strip() else UNTITLED,
                      notes=notes_text(record.get("body")),
                      categories=record.get("categories") or [], start_at=None, end_at=None,
                      all_day=False, due_date=None, location="", status=None,
                      remote_id=record["id"], remote_modified=record.get("lastModifiedDateTime"),
                      is_readonly=False, series_master_id=None, contact=None)
        if kind == "event":
            all_day = bool(record.get("isAllDay"))
            result.update(
                start_at=graph_datetime(record.get("start"), all_day=all_day),
                end_at=graph_datetime(record.get("end"), all_day=all_day), all_day=all_day,
                location=(record.get("location") or {}).get("displayName", ""),
                is_readonly=record.get("type") in ("occurrence", "exception", "seriesMaster")
                or bool(record.get("seriesMasterId")),
                series_master_id=record.get("seriesMasterId"),
            )
        elif kind == "todo":
            due = graph_datetime(record.get("dueDateTime"))
            completed = graph_datetime(record.get("completedDateTime"))
            result.update(due_date=due[:10] if due else None,
                          completed_date=completed[:10] if completed else None,
                          importance=record.get("importance"),
                          status="completed" if record.get("status") == "completed" else "notStarted")
        else:
            result.update(notes=record.get("personalNotes") or "", categories=[],
                          contact=contact_values({local: record.get(remote)
                                                  for local, remote in CONTACT_FIELDS.items()}),
                          remote_parent_id=record.get("parentFolderId"))
        return result

    def current(self, item):
        try:
            return self.request("GET", item_path(item))
        except ConnectorError as error:
            if error.status == 404:
                return None
            raise

    def move_blocker(self, item, record):
        if item["kind"] == "event":
            if any(record.get(key) for key in ("attendees", "isOnlineMeeting", "hasAttachments", "recurrence")):
                return "事件含参会人、会议、附件或循环规则，请在 Outlook 移动"
            attachments = self.request("GET", item_path(item) + "/attachments?$select=id")
            if attachments.get("value"):
                return "事件含附件，请在 Outlook 移动"
        else:
            if any(record.get(key) for key in ("recurrence", "isReminderOn", "startDateTime")):
                return "待办含循环规则、提醒或开始日期，请在 Outlook 移动"
            for relation in ("checklistItems", "linkedResources", "attachments"):
                result = self.request("GET", f"{item_path(item)}/{relation}?$select=id")
                if result.get("value"):
                    return "待办含清单步骤、关联资源或附件，请在 Outlook 移动"
        return None

    def request_for(self, operation, item):
        if operation == "category":
            return dict(method="POST", url="/me/outlook/masterCategories", body={
                "displayName": item["name"], "color": item.get("color", "preset0"),
            })
        if operation in ("category_color", "category_delete"):
            url = "/me/outlook/masterCategories/" + quote(item["id"], safe="")
            if operation == "category_color":
                return dict(method="PATCH", url=url, body={"color": item["color"]})
            return dict(method="DELETE", url=url)
        if operation == "create":
            body = payload(item)
            if item["kind"] == "event":
                body["transactionId"] = item["local_id"]
            return dict(method="POST", url=group_path(item["kind"], item["container_id"]), body=body)
        if operation == "update":
            return dict(method="PATCH", url=item_path(item), body=payload(item, item["baseline"]))
        if operation == "delete":
            return dict(method="DELETE", url=item_path(item))
        raise ValueError(f"未知 Outlook 操作 {operation}")

    def write(self, requests):
        work = {str(index): dict(request, id=str(index), headers={
            **request.get("headers", {}), "Prefer": PREFER,
            **({"Content-Type": "application/json"} if "body" in request else {}),
        }) for index, request in enumerate(requests)}
        results = {}
        for attempt in range(4):
            if not work:
                break
            body = self.request("POST", "/$batch", data={"requests": list(work.values())})
            responses = {response["id"]: response for response in body.get("responses", [])}
            delays = []
            for identifier in list(work):
                response = responses.get(identifier)
                if response is None:
                    results[identifier] = WriteResult(502, {"error": {"message": "批处理缺少条目响应"}}, True)
                elif response["status"] == 429 and attempt < 3:
                    delays.append(retry_delay(response.get("headers", {})))
                    continue
                else:
                    results[identifier] = WriteResult(response["status"], response.get("body") or {},
                                                      response["status"] >= 500)
                del work[identifier]
            if delays:
                sleep(max(delays))
        return [results[str(index)] for index in range(len(requests))]
