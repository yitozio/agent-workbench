import asyncio
import io
import json
from dataclasses import dataclass
from unittest.mock import Mock

import httpx
import msal
import pytest
from openpyxl import Workbook

from connectors.base import ChangePage, ConnectorError, WriteResult
from connectors.outlook import CONTACT_SCOPES, Outlook, OutlookAuth, TZ, graph_datetime
from core.importing import source_rows
from core.models import today
from core.store import Store
from web.app import create_app


@dataclass
class Auth:
    def token(self, *, scopes=None):
        return "simulated-access-token"


class Mailbox:
    def __init__(self):
        self.catalog_data = {
            "calendars": [
                {"id": "test-cal", "name": "测试日历", "default": True, "writable": True},
                {"id": "protected", "name": "正式日历", "default": False, "writable": True},
                {"id": "second", "name": "第二测试日历", "default": False, "writable": True},
            ],
            "todo_lists": [{"id": "test-list", "name": "测试任务", "default": True}],
            "categories": [{"id": "work", "name": "工作", "color": "preset0"}],
        }
        self.items = {}
        self.updates = []
        self.calls = []
        self.batches = []
        self.revision = 0
        self.reject_delete = False
        self.reject_title = ""
        self.lose_title = ""
        self.lose_category = ""
        self.assist = Outlook(None, None)

    def principal(self):
        return "test-account"

    def catalog(self):
        return self.catalog_data

    def master_categories(self):
        return self.catalog_data["categories"]

    def decode(self, kind, container, record):
        return self.assist.decode(kind, container, record)

    def move_blocker(self, item, record):
        return "含有移动时无法保留的数据" if record.get("hasAttachments") else None

    def request_for(self, operation, item):
        return {"op": operation, "item": item}

    def bump(self):
        self.revision += 1
        return f"2026-11-20T00:{self.revision // 60:02d}:{self.revision % 60:02d}Z"

    def seed(self, kind, container, identifier, **fields):
        day = today().isoformat()
        values = dict(
            id=identifier, lastModifiedDateTime=self.bump(), categories=[],
            body={"content": "", "contentType": "text"},
        )
        if kind == "event":
            values.update(subject=identifier, start={"dateTime": day + "T09:00:00", "timeZone": TZ},
                          end={"dateTime": day + "T10:00:00", "timeZone": TZ}, type="singleInstance")
        elif kind == "todo":
            values.update(title=identifier, dueDateTime={"dateTime": day + "T00:00:00", "timeZone": TZ},
                          status="notStarted")
        else:
            values.update(displayName=identifier, parentFolderId="parent-" + container)
        values.update(fields)
        self.items[kind, container, identifier] = values
        self.updates.append((kind, container, values))
        return values

    def changes(self, kind, container, window, cursor):
        self.calls.append((kind, container["id"], cursor))
        cid = container["id"]
        if cursor is None:
            rows = [data for (k, c, _id), data in self.items.items() if (k, c) == (kind, cid)]
        else:
            rows = [data for k, c, data in self.updates[int(cursor):] if (k, c) == (kind, cid)]
        return ChangePage(rows, str(len(self.updates)), cursor is None)

    def current(self, item):
        return self.items.get((item["kind"], item["container_id"], item["remote_id"]))

    def write(self, requests):
        self.batches.append(requests)
        outputs = []
        for req in requests:
            operation = req["op"]
            item = req["item"]
            if operation == "category":
                entry = {"id": item["name"], "name": item["name"], "color": item.get("color", "preset0")}
                self.master_categories().append(entry)
                if self.lose_category == item["name"]:
                    outputs.append(WriteResult(503, {"error": {"message": "未知结果"}}, uncertain=True))
                else:
                    outputs.append(WriteResult(201, entry))
                continue
            if operation in ("category_color", "category_delete"):
                categories = self.master_categories()
                entry = next(row for row in categories if row["id"] == item["id"])
                if operation == "category_color":
                    entry["color"] = item["color"]
                    outputs.append(WriteResult(200, entry))
                else:
                    categories.remove(entry)
                    outputs.append(WriteResult(204, {}))
                continue
            if self.reject_title and item.get("title") == self.reject_title:
                outputs.append(WriteResult(400, {"error": {"message": "模拟写入失败"}}))
                continue
            if operation == "delete":
                if self.reject_delete:
                    outputs.append(WriteResult(503, {"error": {"message": "模拟暂时失败"}}))
                    continue
                key = item["kind"], item["container_id"], item["remote_id"]
                self.items.pop(key)
                self.updates.append((*key[:2], {"id": key[2], "@removed": {"reason": "deleted"}}))
                outputs.append(WriteResult(204, {}))
                continue
            kind, container = item["kind"], item["container_id"]
            graph_body = self.assist.request_for("create", item)["body"]
            remote_id = item["remote_id"] if operation == "update" else f"created-{self.revision + 1}"
            data = self.seed(kind, container, remote_id, **graph_body)
            if self.lose_title == item["title"]:
                outputs.append(WriteResult(503, {"error": {"message": "未知结果"}}, uncertain=True))
            else:
                outputs.append(WriteResult(201 if operation == "create" else 200, data))
        return outputs


@pytest.fixture
def setup(tmp_path):
    mailbox = Mailbox()
    config = {
        "outlook_client_id": "",
        "write_allowlist": {"calendars": ["test-cal", "second"], "todo_lists": ["test-list"],
                            "contact_folders": ["test-contacts"]},
    }
    (tmp_path / "config.json").write_text(json.dumps(config), encoding="utf-8")
    app = create_app(connector_factory=lambda: mailbox, home=tmp_path)

    def request(method, path, **kwargs):
        async def call():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url="http://testserver") as client:
                return await client.request(method, path, **kwargs)
        return asyncio.run(call())

    return request, mailbox


def call(request, method, path, **kwargs):
    result = request(method, "/api" + path, **kwargs)
    assert result.is_success, result.text
    return result.json()


def look(request, title):
    return next(item for item in call(request, "GET", "/state")["items"] if item["title"] == title)


def preview(request):
    return call(request, "POST", "/outlook/preview")


def commit(request, value):
    return call(request, "POST", "/outlook/push", json={"token": value["token"]})


def add(request, title, **fields):
    return call(request, "POST", "/items", json={"title": title, "kind": "todo", **fields})


def test_delta_import_push_and_conflicts(setup):
    request, mailbox = setup
    mailbox.seed("event", "test-cal", "循环实例", type="occurrence", seriesMasterId="master")
    mailbox.seed("todo", "test-list", "已有待办")
    for count in (2, 0):
        assert call(request, "POST", "/outlook/pull")["received"] == count
    recurring = look(request, "循环实例")
    assert recurring["is_readonly"]
    assert request("PATCH", "/api/items/" + recurring["local_id"], json={"title": "坏编辑"}).status_code == 400
    assert request("POST", "/api/bulk", json={"ids": [recurring["local_id"]], "action": "delete"}).status_code == 400

    text = ("日期,时间,标题,地点,备注,日历,分类,类型\n"
            "261110,2310-0030,新事件,会议室,备注,测试日历,工作、待建,事件\n"
            "261110,23:10-00:30,新事件,,,测试日历,,event\n"
            "错误日期,,坏行\n"
            "2026/11/12,,新待办,,,测试任务,,待办\n"
            "20261112,10:00,找不到目标,,,其他日历")
    rows = call(request, "POST", "/import/preview", data={"text": text})
    assert [row["status"] for row in rows["rows"]] == ["new", "duplicate", "error", "new", "error"]
    assert "新建" in rows["rows"][-1]["message"]
    assert not mailbox.batches
    imported = call(request, "POST", "/import/commit", json={"token": rows["token"], "create_categories": True})
    assert imported == {"created": 2}
    new = look(request, "新事件")
    assert new["end_at"] == "2026-11-11T00:30:00"
    assert new["sync_state"] == "new"
    p = preview(request)
    assert p["categories"] == ["待建"]
    assert commit(request, p)["success"] == 2
    repeated = call(request, "POST", "/import/preview", data={"text": text})
    assert [row["status"] for row in repeated["rows"]] == ["duplicate", "duplicate", "error", "duplicate", "error"]
    assert len(mailbox.items) == 4
    assert request("POST", "/api/outlook/push", json={"token": p["token"]}).status_code == 400

    # Consume the app's own create notifications before testing a single remote change.
    call(request, "POST", "/outlook/pull")
    item = look(request, "已有待办")
    path = "/items/" + item["local_id"]
    call(request, "PATCH", path, json={"status": "completed"})
    mailbox.seed("todo", "test-list", "已有待办", title="Outlook 修改")
    result = call(request, "POST", "/outlook/pull")
    assert result["received"] == result["conflicts"] == 1
    local = look(request, "已有待办")
    assert local["status"] == "completed"
    assert local["conflict"]["remote"]["title"] == "Outlook 修改"
    call(request, "POST", path + "/resolve", json={"choice": "skip"})
    assert look(request, "已有待办")["sync_state"] == "conflict"
    call(request, "POST", path + "/resolve", json={"choice": "local"})
    assert commit(request, preview(request))["success"] == 1
    current = look(request, "已有待办")
    snapshot = call(request, "GET", "/backups/2")
    assert snapshot["items"][0]["outlook"]["title"] == "Outlook 修改"
    assert current["sync_state"] == "synced"
    assert current["status"] == "completed"


@pytest.mark.parametrize("bulk", [False, True])
@pytest.mark.parametrize("remote", ["cleared", "old_receipt", "old_readback"])
def test_clear_outlook_todo_due_date_verifies_remote(setup, monkeypatch, bulk, remote):
    request, mailbox = setup
    key = ("todo", "test-list", "取消截止日期")
    original = mailbox.seed(*key)
    call(request, "POST", "/outlook/pull")
    item = look(request, key[2])
    if bulk:
        call(request, "POST", "/bulk", json={
            "ids": [item["local_id"]], "action": "set", "value": {"due_date": None},
        })
    else:
        call(request, "PATCH", "/items/" + item["local_id"], json={"due_date": None})
    pending = look(request, key[2])
    assert pending["sync_state"] == "modified" and pending["due_date"] is None
    assert mailbox.assist.request_for("update", pending)["body"] == {"dueDateTime": None}

    if remote != "cleared":
        def ignore_clear(requests):
            assert len(requests) == 1
            receipt = dict(original)
            if remote == "old_readback":
                receipt.pop("dueDateTime")
            return [WriteResult(200, receipt)]

        monkeypatch.setattr(mailbox, "write", ignore_clear)

    result = commit(request, preview(request))
    saved = look(request, key[2])
    if remote == "cleared":
        assert result["success"] == 1
        assert saved["sync_state"] == "synced"
        assert saved["due_date"] is None and saved["baseline"]["due_date"] is None
        call(request, "POST", "/outlook/pull")
        assert look(request, key[2])["due_date"] is None
    else:
        assert result["failed"] == 1 and result["success"] == 0
        assert "Outlook 仍保留截止日期" in saved["sync_error"]
        assert saved["sync_state"] == "modified" and saved["due_date"] is None
        assert saved["baseline"]["due_date"] == item["due_date"]


def test_bulk_todo_due_date_and_undo(setup):
    request, _ = setup
    call(request, "POST", "/outlook/pull")
    todo = add(request, "批量待办", due_date="2026-12-20")
    event = call(request, "POST", "/items", json={
        "kind": "event", "title": "批量日程", "container_id": "test-cal",
        "start_at": "2026-12-20T00:00:00", "end_at": "2026-12-21T00:00:00", "all_day": True,
    })
    payload = {"ids": [todo["local_id"], event["local_id"]], "action": "set"}
    invalid = request("POST", "/api/bulk", json={**payload, "value": {"due_date": "2026-02-30"}})
    assert invalid.status_code == 400
    assert "截止日期" in invalid.text
    for due in ("2026-12-30", None):
        result = call(request, "POST", "/bulk", json={**payload, "value": {"due_date": due}})
        assert result["changed"] == 1
        assert look(request, "批量待办")["due_date"] == due
        assert look(request, "批量日程") == event
    call(request, "POST", "/undo")
    assert look(request, "批量待办")["due_date"] == "2026-12-30"


def test_batch_preview_whitelist_confirm_and_undo(setup):
    request, mailbox = setup
    call(request, "POST", "/outlook/pull")
    identifiers = [add(request, f"待办{index}", due_date="2026-11-20")["local_id"] for index in range(21)]
    marked = call(request, "POST", "/bulk", json={"ids": identifiers, "action": "days", "value": -3})
    assert marked["changed"] == 21
    assert look(request, "待办0")["due_date"] == "2026-11-17"
    call(request, "POST", "/undo")
    assert look(request, "待办0")["due_date"] == "2026-11-20"
    forbidden = call(request, "POST", "/items", json={
        "kind": "event", "title": "白名单外", "container_id": "protected",
        "start_at": "2026-11-20T00:00:00", "end_at": "2026-11-21T00:00:00", "all_day": True,
    })
    before = preview(request)
    assert not before["safe"] and "含 1 条被拦截" in before["risks"]
    assert [row["id"] for row in before["rows"] if row["blocked"]] == [forbidden["local_id"]]
    call(request, "PATCH", "/items/" + identifiers[0], json={"notes": "改变预览"})
    assert request("POST", "/api/outlook/push", json={"token": before["token"]}).status_code == 400
    assert commit(request, preview(request))["success"] == 21
    assert [len(batch) for batch in mailbox.batches] == [20, 1]
    assert request("POST", "/api/bulk", json={"ids": identifiers, "action": "delete"}).status_code == 400
    call(request, "POST", "/bulk", json={"ids": identifiers, "action": "delete", "confirmation": "删除"})
    call(request, "POST", "/undo")
    assert look(request, "待办0")["sync_state"] == "synced"
    call(request, "POST", "/bulk", json={"ids": identifiers, "action": "delete", "confirmation": "删除"})
    call(request, "POST", "/items/" + identifiers[0] + "/restore")
    assert look(request, "待办0")["sync_state"] == "synced"
    p = preview(request)
    assert p["deletes"] == 20
    assert request("POST", "/api/outlook/push", json={"token": p["token"]}).status_code == 400
    assert call(request, "POST", "/outlook/push", json={"token": p["token"], "confirmation": "删除"})["success"] == 20
    assert len(mailbox.items) == 1


def test_automatic_push_requires_safe_preview(setup):
    request, mailbox = setup
    call(request, "POST", "/outlook/pull")
    assert not preview(request)["safe"]
    first = add(request, "自动新增")
    planned = preview(request)
    assert planned["safe"] and not planned["risks"]
    assert call(request, "POST", "/outlook/push", json={
        "token": planned["token"], "automatic": True,
    })["success"] == 1
    call(request, "PATCH", "/items/" + first["local_id"], json={"notes": "自动更新"})
    assert preview(request)["safe"]
    call(request, "POST", "/bulk", json={"ids": [first["local_id"]], "action": "delete"})
    planned = preview(request)
    assert not planned["safe"] and "含 1 条删除" in planned["risks"]
    response = request("POST", "/api/outlook/push", json={
        "token": planned["token"], "automatic": True, "confirmation": "删除",
    })
    assert response.status_code == 400
    assert "需要确认" in response.text
    assert commit(request, planned)["success"] == 1


def test_save_table_mixed_changes_roll_back_and_undo_together(setup):
    request, _ = setup
    changed = add(request, "待修改", due_date="2026-11-12")
    removed = add(request, "待删除")
    rows = [
        {"operation": "update", "id": changed["local_id"], "values": {"title": "已修改", "due_date": None}},
        {"operation": "delete", "id": removed["local_id"]},
        {"operation": "create", "values": {"kind": "event", "title": "新日程",
                                          "start_at": "2026-11-12T23:30", "end_at": "2026-11-12T00:30"}},
    ]
    invalid = request("POST", "/api/table/changes", json={"rows": rows})
    assert invalid.status_code == 400
    assert invalid.json()["detail"] == "第 3 条改动：结束必须晚于开始"
    assert look(request, "待修改") == changed
    assert look(request, "待删除") == removed
    assert len(call(request, "GET", "/state")["items"]) == 2

    rows[2]["values"]["end_at"] = "2026-11-13T00:30"
    assert call(request, "POST", "/table/changes", json={"rows": rows}) == {"changed": 3}
    assert look(request, "已修改")["due_date"] is None
    assert look(request, "待删除")["sync_state"] == "deleted"
    assert look(request, "新日程")["end_at"] == "2026-11-13T00:30:00"
    call(request, "POST", "/undo")
    assert look(request, "待修改") == changed
    assert look(request, "待删除") == removed
    assert len(call(request, "GET", "/state")["items"]) == 2


def test_master_category_batch_preview_push_and_migrate_only_writable_items(setup):
    request, mailbox = setup
    mailbox.master_categories().extend([
        {"id": "personal", "name": "个人", "color": "preset1"},
        {"id": "old", "name": "废弃", "color": "none"},
    ])
    mailbox.seed("event", "test-cal", "可迁移", categories=["工作", "个人"])
    mailbox.seed("event", "protected", "白名单外", categories=["工作"])
    mailbox.seed("todo", "test-list", "待办也迁移", categories=["工作"])
    call(request, "POST", "/outlook/pull")
    changes = [
        {"operation": "rename", "id": "work", "name": "项目", "color": "preset7"},
        {"operation": "color", "id": "personal", "color": "preset2"},
        {"operation": "delete", "id": "old"},
        {"operation": "create", "name": "新分类", "color": "preset5"},
    ]
    plan = call(request, "POST", "/outlook/categories/preview", json={"changes": changes})
    assert plan["rows"][0]["references"] == 3
    assert {item["title"] for item in plan["rows"][0]["items"]} == {"可迁移", "待办也迁移"}
    assert not mailbox.batches
    path = "/outlook/categories/push"
    assert request("POST", "/api" + path, json={"token": plan["token"]}).status_code == 400
    mailbox.lose_category = "项目"
    result = call(request, "POST", path, json={"token": plan["token"], "confirmation": "删除"})
    assert [row["error"] for row in result["rows"]] == [None] * 4
    assert result["rows"][0]["queued"] == 2
    assert {row["name"]: row["color"] for row in mailbox.master_categories()} == {
        "工作": "preset0", "个人": "preset2", "项目": "preset7", "新分类": "preset5",
    }
    assert look(request, "可迁移")["categories"] == ["项目", "个人"]
    assert look(request, "白名单外")["categories"] == ["工作"]
    pending = preview(request)
    assert len(pending["rows"]) == 2
    assert commit(request, pending)["success"] == 2
    assert mailbox.items["todo", "test-list", "待办也迁移"]["categories"] == ["项目"]
    state = call(request, "GET", "/state")
    backup = call(request, "GET", "/backups/" + str(state["backups"][-1]["id"]))
    assert {row["outlook"]["name"] for row in backup["items"]} == {"工作", "个人", "废弃"}


def test_master_category_names_and_remote_conflicts_are_checked(setup):
    request, mailbox = setup
    call(request, "POST", "/outlook/pull")
    path = "/outlook/categories/preview"
    assert request("POST", "/api" + path, json={"changes": [
        {"operation": "create", "name": " 工作 ", "color": "preset5"},
    ]}).status_code == 400
    plan = call(request, "POST", path, json={"changes": [
        {"operation": "color", "id": "work", "color": "preset7"},
        {"operation": "create", "name": "个人", "color": "none"},
    ]})
    mailbox.master_categories()[0]["color"] = "preset6"
    result = call(request, "POST", "/outlook/categories/push", json={"token": plan["token"]})
    assert "已变化" in result["rows"][0]["error"]
    assert result["rows"][1]["error"] is None
    assert mailbox.master_categories()[0]["color"] == "preset6"
    assert [row["op"] for row in mailbox.batches[-1]] == ["category"]


def test_graph_master_category_requests_use_outlook_endpoints():
    graph = Outlook(None, None)
    assert graph.request_for("category", {"name": "工作", "color": "preset7"}) == {
        "method": "POST", "url": "/me/outlook/masterCategories",
        "body": {"displayName": "工作", "color": "preset7"},
    }
    item = {"id": "ID/1", "name": "工作", "color": "none"}
    assert graph.request_for("category_color", item) == {
        "method": "PATCH", "url": "/me/outlook/masterCategories/ID%2F1", "body": {"color": "none"},
    }
    assert graph.request_for("category_delete", item) == {
        "method": "DELETE", "url": "/me/outlook/masterCategories/ID%2F1",
    }


@pytest.mark.parametrize("settings", [{}, {"write_allowlist": {
    "calendars": [], "todo_lists": [], "contact_folders": [],
}}], ids=["default", "legacy-empty-allowlist"])
def test_default_writes_allow_editable_containers_only(setup, tmp_path, settings):
    request, mailbox = setup
    (tmp_path / "config.json").write_text(json.dumps(settings), encoding="utf-8")
    mailbox.catalog_data["calendars"].append(
        {"id": "readonly", "name": "只读日历", "default": False, "writable": False})
    mailbox.catalog_data["contact_folders"] = [
        {"id": "default", "name": "默认联系人", "default": True},
    ]
    call(request, "POST", "/outlook/contacts/connect")
    call(request, "POST", "/outlook/pull")
    for target in ("protected", "readonly"):
        call(request, "POST", "/items", json={
            "kind": "event", "title": target, "container_id": target,
            "start_at": "2026-11-26T09:00", "end_at": "2026-11-26T10:00",
        })
    add(request, "可写待办")
    call(request, "POST", "/items", json={"kind": "contact", "title": "可写联系人"})

    plan = preview(request)
    assert {row["item"]["title"]: row["blocked"] for row in plan["rows"]} == {
        "protected": None, "readonly": "源或目标已不可写，请重新拉取",
        "可写待办": None, "可写联系人": None,
    }
    assert not mailbox.batches
    result = commit(request, plan)
    assert (result["success"], result["blocked"]) == (3, 1)
    assert {container for _, container, _ in mailbox.items} == {"protected", "test-list", "default"}


def test_partial_move_retries_only_source_deletion(setup):
    request, mailbox = setup
    mailbox.seed("event", "test-cal", "会议")
    call(request, "POST", "/outlook/pull")
    item = look(request, "会议")
    call(request, "PATCH", "/items/" + item["local_id"], json={"container_id": "second"})
    mailbox.reject_delete = True
    assert commit(request, preview(request))["failed"] == 1
    assert len(mailbox.items) == 2
    assert look(request, "会议")["move_target"]["container_id"] == "second"
    call(request, "POST", "/outlook/pull")
    assert len(call(request, "GET", "/state")["items"]) == 1
    mailbox.reject_delete = False
    assert commit(request, preview(request))["success"] == 1
    assert len(mailbox.items) == 1
    assert look(request, "会议")["sync_state"] == "synced"
    assert [req["op"] for batch in mailbox.batches for req in batch] == ["create", "delete", "delete"]


def test_uncertain_creation_can_be_linked_after_pull(setup):
    request, mailbox = setup
    call(request, "POST", "/outlook/pull")
    item = add(request, "回复丢失")
    mailbox.lose_title = item["title"]
    assert commit(request, preview(request))["failed"] == 1
    assert "待核对" in preview(request)["rows"][0]["blocked"]
    call(request, "POST", "/outlook/pull")
    states = call(request, "GET", "/state")["items"]
    candidate = next(row for row in states if row["remote_id"])
    call(request, "POST", "/items/" + item["local_id"] + "/recover", json={
        "choice": "link", "candidate_id": candidate["local_id"],
    })
    assert look(request, "回复丢失")["sync_state"] == "synced"
    assert len(call(request, "GET", "/state")["items"]) == 1


def test_deleted_cloud_item_conflicts_if_edited(setup):
    request, mailbox = setup
    mailbox.seed("todo", "test-list", "待办")
    call(request, "POST", "/outlook/pull")
    item = look(request, "待办")
    call(request, "PATCH", "/items/" + item["local_id"], json={"notes": "本地修改"})
    mailbox.items.clear()
    mailbox.updates.append(("todo", "test-list", {"id": "待办", "@removed": {}}))
    call(request, "POST", "/outlook/pull")
    assert look(request, "待办")["conflict"]["remote"] is None
    call(request, "POST", "/items/" + item["local_id"] + "/resolve", json={"choice": "remote"})
    assert not call(request, "GET", "/state")["items"]


def test_revert_one_pending_edit_invalidates_preview(setup):
    request, mailbox = setup
    mailbox.seed("todo", "test-list", "第一项", body={"content": "原备注", "contentType": "text"})
    mailbox.seed("todo", "test-list", "第二项")
    call(request, "POST", "/outlook/pull")
    first = look(request, "第一项")
    second = look(request, "第二项")
    path = "/items/" + first["local_id"]
    call(request, "PATCH", path, json={"notes": "新备注"})
    call(request, "PATCH", "/items/" + second["local_id"], json={"status": "completed"})
    before = preview(request)

    call(request, "POST", path + "/revert")
    assert look(request, "第一项")["notes"] == "原备注"
    assert look(request, "第一项")["sync_state"] == "synced"
    assert look(request, "第二项")["sync_state"] == "modified"
    assert request("POST", "/api/outlook/push", json={"token": before["token"]}).status_code == 400
    assert [row["id"] for row in preview(request)["rows"]] == [second["local_id"]]
    assert not mailbox.batches

    call(request, "POST", "/undo")
    assert look(request, "第一项")["notes"] == "新备注"


def test_cancel_new_item_and_restore_pending_deletion(setup):
    request, mailbox = setup
    mailbox.seed("todo", "test-list", "已同步条目")
    call(request, "POST", "/outlook/pull")
    added = add(request, "本地新建")
    original = look(request, "已同步条目")
    path = "/items/" + original["local_id"]
    local_path = "/items/" + added["local_id"]
    call(request, "PATCH", path, json={"notes": "删前编辑"})
    call(request, "POST", "/bulk", json={"ids": [original["local_id"]], "action": "delete"})
    call(request, "POST", path + "/restore")
    assert look(request, "已同步条目")["sync_state"] == "modified"
    assert look(request, "已同步条目")["notes"] == "删前编辑"

    call(request, "POST", local_path + "/revert")
    assert look(request, "本地新建")["sync_state"] == "deleted"
    assert request("POST", "/api" + local_path + "/revert").status_code == 400
    call(request, "POST", local_path + "/restore")
    assert look(request, "本地新建")["sync_state"] == "new"


def test_contacts_pull_edit_create_and_delete_with_whitelist(setup):
    request, mailbox = setup
    assert not call(request, "GET", "/state")["contacts_enabled"]
    mailbox.catalog_data["contact_folders"] = [
        {"id": "default", "name": "默认联系人", "default": True},
        {"id": "test-contacts", "name": "测试联系人", "default": False},
    ]
    email = {"address": "test@example.invalid", "name": "测试邮箱"}
    mailbox.seed("contact", "test-contacts", "测试联系人甲", emailAddresses=[email])
    mailbox.seed("contact", "default", "白名单外联系人")
    call(request, "POST", "/outlook/contacts/connect")
    assert call(request, "GET", "/state")["contacts_enabled"]
    call(request, "POST", "/outlook/pull")
    local = look(request, "测试联系人甲")
    call(request, "POST", "/outlook/pull")
    assert look(request, "测试联系人甲")["local_id"] == local["local_id"]
    path = "/items/" + local["local_id"]
    assert request("PATCH", "/api" + path, json={"container_id": "default"}).status_code == 400

    updated = call(request, "PATCH", path, json={"contact": {"mobile_phone": "12345"}, "notes": "新备注"})
    assert updated["contact"]["emails"] == [email]
    call(request, "POST", path + "/revert")
    assert not look(request, "测试联系人甲")["contact"]["mobile_phone"]
    call(request, "POST", "/undo")
    assert look(request, "测试联系人甲")["notes"] == "新备注"
    added = call(request, "POST", "/items", json={
        "kind": "contact", "title": "测试新联系人", "container_id": "test-contacts",
        "contact": {"company_name": "测试单位", "home_phones": ["56789"]},
    })
    protected = look(request, "白名单外联系人")
    call(request, "POST", "/bulk", json={"ids": [protected["local_id"]], "action": "delete"})
    p = preview(request)
    assert {row["operation"] for row in p["rows"]} == {"create", "update", "delete"}
    assert next(row for row in p["rows"] if row["id"] == protected["local_id"])["blocked"]
    assert commit(request, p)["success"] == 2
    assert look(request, "测试新联系人")["local_id"] == added["local_id"]
    assert ("contact", "default", "白名单外联系人") in mailbox.items

    for _ in range(2):
        call(request, "POST", "/bulk", json={"ids": [local["local_id"]], "action": "delete"})
        assert ("contact", "test-contacts", "测试联系人甲") in mailbox.items
        if _ == 0:
            call(request, "POST", path + "/restore")
            assert look(request, "测试联系人甲")["sync_state"] == "synced"
    assert commit(request, preview(request))["success"] == 1
    assert ("contact", "test-contacts", "测试联系人甲") not in mailbox.items
    snapshot = call(request, "GET", "/backups/2")
    assert snapshot["items"][0]["outlook"]["emailAddresses"] == [email]


def test_contact_changes_are_conflicts_before_delete(setup):
    request, mailbox = setup
    mailbox.catalog_data["contact_folders"] = [{"id": "test-contacts", "name": "测试", "default": True}]
    mailbox.seed("contact", "test-contacts", "会冲突")
    call(request, "POST", "/outlook/contacts/connect")
    call(request, "POST", "/outlook/pull")
    local = look(request, "会冲突")
    call(request, "POST", "/bulk", json={"ids": [local["local_id"]], "action": "delete"})
    mailbox.seed("contact", "test-contacts", "会冲突", companyName="远端修改")
    assert commit(request, preview(request))["conflicts"] == 1
    current = look(request, "会冲突")
    assert current["conflict"]["remote"]["contact"]["company_name"] == "远端修改"
    assert not mailbox.batches


def test_legacy_sqlite_items_and_undo_survive_contact_migration(setup, tmp_path):
    request, mailbox = setup
    mailbox.seed("todo", "test-list", "旧记录")
    call(request, "POST", "/outlook/pull")
    item = look(request, "旧记录")
    identifier = item["local_id"]
    call(request, "PATCH", "/items/" + identifier, json={"notes": "待撤销"})
    path = tmp_path / "data" / "calendar.sqlite3"
    store = Store(path)
    with store.transaction() as db:
        db.execute("ALTER TABLE items DROP COLUMN contact")
        db.execute("UPDATE items SET baseline=json_remove(baseline, '$.contact')")
        db.execute("UPDATE undo_log SET data=json_remove(data, ?)", (f'$.items."{identifier}".contact',))
    Store(path)
    call(request, "POST", "/undo")
    updated = look(request, "旧记录")
    assert (updated["local_id"], updated["notes"], updated["sync_state"], updated["contact"]) == (
        identifier, "", "synced", None,
    )


def test_excel_and_tab_separated_input(setup):
    request, _ = setup
    workbook = Workbook()
    workbook.active.append(["title", "date", "time", "kind"])
    workbook.active.append(["全天", 20261110, None, "event"])
    workbook.active.append(["单开始", 261111, 110, "event"])
    buffer = io.BytesIO()
    workbook.save(buffer)
    preview = call(request, "POST", "/import/preview",
                   files={"file": ("test.xlsx", buffer.getvalue())})
    first, second = [row["item"] for row in preview["rows"]]
    assert first["all_day"] and first["end_at"] == "2026-11-11T00:00:00"
    assert second["start_at"] == "2026-11-11T01:10:00"
    assert second["end_at"] == "2026-11-11T02:10:00"
    assert source_rows("日期\t时间\t标题\r\n261110\t\t测试".encode(), "")[-1] == ["261110", "", "测试"]


def test_graph_paths_pagination_timezone_and_batch_retry(monkeypatch):
    calls = []
    monkeypatch.setattr("connectors.outlook.sleep", lambda seconds: calls.append(seconds))

    def endpoint(req):
        calls.append(req)
        assert req.headers["Authorization"] == "Bearer simulated-access-token"
        assert "China Standard Time" in req.headers["Prefer"]
        if req.url.path.endswith("/$batch"):
            requests = json.loads(req.content)["requests"]
            if len(requests) == 2:
                return httpx.Response(200, json={"responses": [
                    {"id": "1", "status": 429, "headers": {"Retry-After": "3"}},
                    {"id": "0", "status": 201, "body": {"id": "created"}},
                ]})
            assert requests[0]["id"] == "1"
            return httpx.Response(200, json={"responses": [{"id": "1", "status": 204}]})
        if req.url.path.startswith("/beta/"):
            return httpx.Response(404, json={"error": {"message": "unsupported"}})
        if req.url.params.get("page") == "2":
            return httpx.Response(200, json={"value": [{"id": "two"}]})
        return httpx.Response(200, json={"value": [{"id": "one"}],
                                        "@odata.nextLink": "https://graph.microsoft.com/v1.0/test?page=2"})

    with httpx.Client(transport=httpx.MockTransport(endpoint)) as client:
        connector = Outlook(Auth(), client)
        result = connector.changes("event", {"id": "cal/1", "default": False},
                                   ("2026-08-01T00:00:00+08:00", "2027-12-01T00:00:00+08:00"), None)
        assert result.records == [{"id": "one"}, {"id": "two"}]
        assert "/beta/me/calendars/cal%2F1/calendarView/delta" in str(calls[0].url)
        assert result.full and not result.cursor
        assert all(out.ok for out in connector.write([{"method": "POST", "url": "/a", "body": {}},
                                                       {"method": "DELETE", "url": "/b"}]))
        assert 3 in calls
    assert graph_datetime({"dateTime": "2026-11-19T16:00:00", "timeZone": "UTC"}) == "2026-11-20T00:00:00"


def test_graph_contacts_routes_scope_and_partial_patch():
    paths = []
    cursor = "https://graph.microsoft.com/v1.0/me/contactFolders/custom/contacts/delta?$deltatoken=next"
    raw = {
        "id": "person", "displayName": "测试姓名", "givenName": "名",
        "emailAddresses": [{"address": "sample@example.invalid", "name": "邮箱"}],
        "businessPhones": ["111"], "mobilePhone": "222", "personalNotes": "原备注",
        "parentFolderId": "custom", "lastModifiedDateTime": "2026-11-20T00:00:00Z",
    }

    def endpoint(request):
        path = request.url.path.removeprefix("/v1.0")
        paths.append(path)
        result = {
            "/me/contactFolders": {"value": [{"id": "custom", "displayName": "自建文件夹"}]},
            "/me/contacts": {"value": []},
            "/me/contactFolders/custom/contacts/delta": {"value": [raw], "@odata.deltaLink": cursor},
        }.get(path, {"value": []})
        return httpx.Response(200, json=result)

    auth = Mock()
    auth.token.return_value = "simulated-access-token"
    with httpx.Client(transport=httpx.MockTransport(endpoint)) as client:
        connector = Outlook(auth, client)
        assert "contact_folders" not in connector.catalog()
        assert "/me/contactFolders" not in paths
        auth.reset_mock()
        connector = Outlook(auth, client, include_contacts=True)
        folders = connector.catalog()["contact_folders"]
        auth.token.assert_called_once_with(scopes=CONTACT_SCOPES)
        root, custom = folders
        assert root["default"] and connector.changes("contact", root, None, None).full
        page = connector.changes("contact", custom, None, cursor)
        original = connector.decode("contact", custom, page.records[0])
        edited = dict(original, baseline=original, contact={**original["contact"], "mobile_phone": ""})
        assert connector.request_for("update", edited) == {
            "method": "PATCH", "url": "/me/contactFolders/custom/contacts/person",
            "body": {"displayName": "测试姓名", "mobilePhone": ""},
        }
        assert connector.request_for("delete", original)["url"] == "/me/contactFolders/custom/contacts/person"
        assert connector.request_for("create", {**original, "container_id": root["id"]})["url"] == "/me/contacts"
        assert page.cursor == cursor and not page.full


def test_partial_calendar_delta_reads_full_details_and_keeps_cursor():
    paths = []
    cursor = "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=next"
    full = {
        "id": "occurrence", "subject": "全天安排", "type": "occurrence",
        "seriesMasterId": "series", "isAllDay": True,
        "start": {"dateTime": "2026-11-20T00:00:00", "timeZone": TZ},
        "end": {"dateTime": "2026-11-21T00:00:00", "timeZone": TZ},
    }
    removed = {"id": "removed", "@removed": {"reason": "deleted"}}
    complete = {**full, "id": "complete", "subject": "已完整"}

    def endpoint(request):
        paths.append(request.url.path)
        if request.url.path.endswith("/delta"):
            return httpx.Response(200, json={
                "value": [{"id": "occurrence", "type": "occurrence"}, complete, removed],
                "@odata.deltaLink": cursor,
            })
        return httpx.Response(200, json={"value": [full, {**full, "id": "unchanged"}]})

    with httpx.Client(transport=httpx.MockTransport(endpoint)) as client:
        connector = Outlook(Auth(), client)
        container = {"id": "main", "name": "日历", "default": True}
        result = connector.changes("event", container,
                                   ("2026-11-16T00:00:00+08:00", "2026-11-23T00:00:00+08:00"),
                                   cursor)
        item = connector.decode("event", container, result.records[0])
    assert paths == ["/v1.0/me/calendarView/delta", "/v1.0/me/calendarView"]
    assert result.cursor == cursor and not result.full
    assert result.records == [full, complete, removed]
    assert item["title"] == "全天安排"
    assert item["all_day"] and item["is_readonly"]


def test_existing_untitled_events_are_refreshed_once(setup, tmp_path):
    request, mailbox = setup
    record = mailbox.seed("event", "test-cal", "missing", subject="")
    call(request, "POST", "/outlook/pull")
    old = look(request, "（无标题）")
    store = Store(tmp_path / "data" / "calendar.sqlite3")
    with store.transaction() as db:
        db.execute("DELETE FROM settings WHERE key='event_details_refreshed'")
    # The server supplies the details on a full read but does not report a new delta.
    mailbox.items["event", "test-cal", "missing"] = dict(record, subject="补齐标题")
    call(request, "POST", "/outlook/pull")
    assert look(request, "补齐标题")["local_id"] == old["local_id"]
    assert mailbox.calls[-4] == ("event", "test-cal", None)
    call(request, "POST", "/outlook/pull")
    assert mailbox.calls[-4][2] is not None


@pytest.mark.parametrize(("response", "exception", "message"), [
    ({"error": "unauthorized_client"}, None, "应用程序（客户端）ID"),
    (None, msal.BrowserInteractionTimeoutError("timeout"), "登录超时"),
    ({"error": "server_error"}, None, "设备代码登录"),
    ({"error": "server_error", "error_description": "AADSTS70012: private-detail"}, None, "AADSTS70012"),
])
def test_outlook_login_error_explains_next_step(response, exception, message):
    auth = OutlookAuth("simulated-client-id")
    auth.cache = Mock(has_state_changed=False)
    auth.app = Mock()
    auth.app.get_accounts.return_value = []
    auth.app.acquire_token_interactive.return_value = response
    auth.app.acquire_token_interactive.side_effect = exception

    with pytest.raises(ConnectorError, match=message) as caught:
        auth.token(interactive=True)
    assert caught.value.status == 401
    assert "private-detail" not in str(caught.value)


def test_device_login_uses_msal_and_prompts_once():
    auth = OutlookAuth("simulated-client-id")
    auth.cache = Mock(has_state_changed=False)
    auth.app = Mock()
    auth.app.get_accounts.return_value = []
    flow = {"verification_uri": "https://www.microsoft.com/link", "user_code": "TEST"}
    auth.app.initiate_device_flow.return_value = flow
    auth.app.acquire_token_by_device_flow.return_value = {"access_token": "simulated-token"}
    prompt = Mock()

    assert auth.token(interactive=True, device_prompt=prompt) == "simulated-token"
    prompt.assert_called_once_with(flow["verification_uri"], flow["user_code"])
    auth.app.acquire_token_by_device_flow.assert_called_once_with(flow)
    auth.app.acquire_token_interactive.assert_not_called()


def test_rejected_write_stays_pending_and_backup_history_is_bounded(setup):
    request, mailbox = setup
    call(request, "POST", "/outlook/pull")
    add(request, "成功")
    add(request, "可重试")
    mailbox.reject_title = "可重试"
    result = commit(request, preview(request))
    assert result["success"] == result["failed"] == 1
    assert look(request, "成功")["sync_state"] == "synced"
    assert look(request, "可重试")["sync_state"] == "new"
    assert "模拟写入失败" in look(request, "可重试")["sync_error"]

    mailbox.reject_title = ""
    assert commit(request, preview(request))["success"] == 1
    item = look(request, "可重试")
    for index in range(20):
        call(request, "PATCH", f"/items/{item['local_id']}", json={"notes": str(index)})
        assert commit(request, preview(request))["success"] == 1
    state = call(request, "GET", "/state")
    assert len(state["backups"]) == 20
    assert request("GET", "/api/backups/2").status_code == 404
    assert call(request, "GET", "/backups/22")["items"][0]["outlook"]["body"]["content"] == "18"


def test_obsidian_directory_is_an_ordinary_project(setup, tmp_path):
    request, mailbox = setup
    notebook = tmp_path / "笔记知识库"
    (notebook / ".obsidian").mkdir(parents=True)
    (notebook / "sync").mkdir()
    (notebook / "sync" / "pyproject.toml").touch()
    (notebook / "README.md").write_text('# 笔记知识库\n\n项目简介', encoding="utf-8")
    mailbox.seed("todo", "test-list", "账户待办")
    call(request, "POST", "/outlook/pull", json={})
    call(request, "PUT", "/project-extra-paths", json=[str(notebook)])

    def project_card():
        return next(card for card in call(request, "GET", "/board")["projects"]
                    if card["path"] == str(notebook))

    card = project_card()
    assert card["status"] == "active" and card["available"]
    assert not {"vault", "outlook_groups", "outlook_pending"} & card.keys()
    assert card["description"] == "项目简介"
    project = card["id"]
    todo = call(request, "POST", f"/projects/{project}/todos", json={"title": "普通项目待办"})
    task = call(request, "POST", f"/projects/{project}/tasks", json={"title": "普通 Agent 任务"})
    card = project_card()
    assert [item["id"] for item in card["todos"]] == [todo["id"]]
    assert [item["id"] for item in card["tasks"]] == [task["id"]]

    state = call(request, "GET", "/state")
    item, = [item for item in state["items"] if item["kind"] == "todo"]
    assert item["title"] == "账户待办"
    call(request, "PATCH", f"/items/{item['local_id']}", json={"title": "更新账户待办"})
    assert "vault" not in state
    assert request("POST", "/api/vault/export").status_code == 404
    assert request("POST", f"/api/projects/{project}/outlook-todos", json={"title": "旧入口"}).status_code == 404


def test_move_synced_outlook_todo_queues_completion(tmp_path):
    from fastapi.testclient import TestClient

    project = tmp_path / "repos" / "alpha"
    project.mkdir(parents=True)
    config = {"project_sources": [{"path": str(project.parent), "label": "QA"}],
              "write_allowlist": {"todo_lists": ["test-list"]}}
    (tmp_path / "config.json").write_text(json.dumps(config), encoding="utf-8")
    mailbox = Mailbox()
    mailbox.seed("todo", "test-list", "原待办")
    mailbox.seed("todo", "test-list", "已完成待办", status="completed")
    client = TestClient(create_app(connector_factory=lambda: mailbox, home=tmp_path))
    assert client.post("/api/outlook/pull").is_success
    alpha = client.get("/api/projects").json()["projects"][0]["id"]
    items = {item["title"]: item for item in client.get("/api/state").json()["items"]}
    assert items["已完成待办"]["status"] == "completed"

    result = client.post("/api/items/move-to-project", json={
        "project_id": alpha, "ids": [item["local_id"] for item in items.values()]})
    assert result.json()["moved"] == 2
    todos = (project / ".workbench" / "todos.md").read_text(encoding="utf-8")
    assert "- [ ] 原待办" in todos and "- [x] 已完成待办" in todos

    preview = client.post("/api/outlook/preview").json()
    assert preview["deletes"] == 0
    assert len(preview["rows"]) == 2
    for row in preview["rows"]:
        assert row["operation"] == "update" and not row["blocked"]
        assert row["after"]["status"] == "completed"
        assert row["after"]["notes"].endswith(f"已移到项目「alpha」（{today()}）")
        if row["before"]["status"] == "completed":
            assert row["after"]["completed_date"] == row["before"]["completed_date"]
    assert client.post("/api/undo").is_success
    assert client.post("/api/outlook/preview").json()["rows"] == []
    state = client.get("/api/state").json()
    restored = {item["title"]: item for item in state["items"]}
    assert state["moved"] == {}
    for title, item in items.items():
        assert restored[title]["status"] == item["status"]
        assert restored[title]["notes"] == item["notes"]


def test_outlook_calendar_picker_preserves_hidden_calendars(monkeypatch):
    graph = Outlook(None, None)
    calendars = [
        dict(id=str(index), name=str(index), hexColor="#0078d4")
        for index in range(7)
    ] + [
        dict(id="7", name="7", color="auto"),
        dict(id="8", name="8", color="auto", canEdit=False),
    ]
    calendars[0].update(isDefaultCalendar=True, hexColor="", color="auto")
    monkeypatch.setattr(graph, "pages", lambda path: (calendars if path == "/me/calendars" else [], None))
    entries = graph.catalog()["calendars"]
    assert len(entries) == 9
    assert [entry["id"] for entry in entries if entry["show_in_picker"]] == list(map(str, range(7)))


def wait_outlook_job(request, identifier):
    from time import monotonic, sleep

    until = monotonic() + 3
    while monotonic() < until:
        current = call(request, "GET", "/outlook/job")["job"]
        if current["id"] == identifier and current["status"] in ("success", "failed"):
            return current
        sleep(0.01)
    pytest.fail("后台 Outlook 作业未完成")


def test_background_outlook_sync_and_push(setup, monkeypatch):
    from threading import Event

    request, mailbox = setup
    original = mailbox.catalog
    entered, release = Event(), Event()

    def catalog():
        entered.set()
        assert release.wait(3)
        return original()

    monkeypatch.setattr(mailbox, "catalog", catalog)
    mailbox.seed("todo", "test-list", "新增远程待办")
    start = request("POST", "/api/outlook/job/pull?sync=true")
    assert start.status_code == 202
    identifier = start.json()["id"]
    try:
        assert entered.wait(3)
        assert call(request, "GET", "/outlook/job")["job"]["status"] == "running"
        assert request("POST", "/api/outlook/job/pull").status_code == 409
        assert call(request, "GET", "/state")["items"] == []
        assert add(request, "后台期间的本地待办")["sync_state"] == "new"
    finally:
        release.set()
    pulled = wait_outlook_job(request, identifier)
    assert pulled["kind"] == "sync"
    assert pulled["result"]["counts"]["todo"]["added"] == 1
    assert pulled["result"]["details"][0]["title"] == "新增远程待办"
    planned = preview(request)
    pushed = call(request, "POST", "/outlook/job/push", json={"token": planned["token"]})
    result = wait_outlook_job(request, pushed["id"])["result"]
    assert result["success"] == 1
    assert result["details"][0]["title"] == "后台期间的本地待办"


def test_background_outlook_failure(setup, monkeypatch):
    from connectors.base import ConnectorError

    request, mailbox = setup

    def unavailable():
        raise ConnectorError("Outlook 登录已过期", status=401)

    monkeypatch.setattr(mailbox, "catalog", unavailable)
    job = call(request, "POST", "/outlook/job/pull")
    result = wait_outlook_job(request, job["id"])
    assert result["status"] == "failed"
    assert result["error"] == "Outlook 登录已过期"


def test_outlook_conflict_field_merge_and_deleted_restore(setup):
    request, mailbox = setup
    mailbox.seed("todo", "test-list", "待办")
    call(request, "POST", "/outlook/pull")
    item = look(request, "待办")
    path = "/items/" + item["local_id"]
    call(request, "PATCH", path, json={"status": "completed"})
    mailbox.seed("todo", "test-list", "待办", title="远程标题")
    result = call(request, "POST", "/outlook/pull")
    assert result["counts"]["todo"]["conflict"] == 1
    assert look(request, "待办")["conflict"]["reason"] == "both"
    call(request, "POST", path + "/resolve", json={"choice": "merge", "fields": {"title": "remote"}})
    item = look(request, "远程标题")
    assert item["status"] == "completed" and item["sync_state"] == "modified"
    del mailbox.items["todo", "test-list", "待办"]
    mailbox.updates.append(("todo", "test-list", {"id": "待办", "@removed": {}}))
    call(request, "POST", "/outlook/pull")
    assert look(request, "远程标题")["conflict"]["reason"] == "remote_deleted"
    call(request, "POST", path + "/resolve", json={"choice": "local"})
    assert look(request, "远程标题")["sync_state"] == "new"


def test_execution_summary_round_trip_and_legacy_task(tmp_path):
    from workbench import tasks

    folder = tasks.task_dir(tmp_path)
    folder.mkdir(parents=True)
    path = folder / "T261204-08.md"
    legacy = "---\nid: T261204-08\nstatus: draft\n---\n\n## 说明\n\n旧说明\n\n## 执行记录\n\n- 保留历史\n"
    path.write_text(legacy, encoding="utf-8")
    assert tasks.read_task(path)["sections"]["执行总结"] == ""
    assert path.read_text(encoding="utf-8") == legacy

    text = legacy.replace("## 执行记录", "## 执行总结\n\n## 阻塞\n\n## 执行记录")
    summary = "- 做了什么：新增卡片\n- 效果：详情可见"
    path.write_text(tasks.replace_section(text, "执行总结", summary), encoding="utf-8")
    text = tasks.replace_section(path.read_text(encoding="utf-8"), "说明", "新说明")
    path.write_text(text, encoding="utf-8")
    sections = tasks.read_task(path)["sections"]
    assert list(tasks.parse(text)[1]) == ["说明", "执行总结", "阻塞", "执行记录"]
    assert list(sections)[:4] == ["说明", "执行总结", "阻塞", "执行记录"]
    assert sections["执行总结"] == summary
    assert sections["执行记录"] == "- 保留历史"


@pytest.mark.parametrize(("action", "expected", "outcome"), [
    ("redispatch", "queued", "已重新派发"),
    ("halt", "approved", "已退回待执行"),
    ("close", "closed", "已放弃"),
])
def test_interrupt_running_task(tmp_path, monkeypatch, action, expected, outcome):
    from workbench import tasks

    folder = tasks.task_dir(tmp_path)
    folder.mkdir(parents=True)
    path = folder / "T261204-11.md"
    old, now = "2026-12-04T18:00+08:00", "2026-12-04T21:30+08:00"
    path.write_text(
        f"---\nid: T261204-11\nstatus: in-progress\nexecutor: Claude\ndispatched: {old}\n---\n\n"
        "## 执行总结\n\n保留原总结\n\n## 执行记录\n\n- 保留原记录\n\n## 审核意见\n\n保留原审核\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(tasks, "stamp", lambda: now)

    saved = tasks.change_status({"path": tmp_path}, path.stem, action)

    assert saved["status"] == expected
    assert saved["executor"] == "Claude"
    assert saved["updated"] == now
    assert saved["dispatched"] == (now if action == "redispatch" else old)
    assert saved["sections"]["执行总结"] == "保留原总结"
    assert saved["sections"]["审核意见"] == "保留原审核"
    assert saved["sections"]["执行记录"] == f"- 保留原记录\n- {now} 用户中止执行（原执行者：Claude），{outcome}"


@pytest.mark.parametrize("action", ["redispatch", "halt"])
def test_interrupt_requires_running_task(tmp_path, action):
    from workbench import tasks

    folder = tasks.task_dir(tmp_path)
    folder.mkdir(parents=True)
    path = folder / "T261204-11.md"
    original = "---\nid: T261204-11\nstatus: approved\n---\n"
    path.write_text(original, encoding="utf-8")

    with pytest.raises(ValueError, match="任务当前为「待执行」，不能执行这个操作"):
        tasks.change_status({"path": tmp_path}, path.stem, action)

    assert path.read_text(encoding="utf-8") == original


def test_execution_summary_prompt_formats():
    from workbench import tasks

    execution = tasks.executor_prompt([])
    assert "重写整个「执行总结」" in execution
    for label in ("做了什么", "效果", "验证", "未完成 / 风险", "如何验收"):
        assert f"- {label}：" in execution
    assert "指向阻塞段落" in execution
    assert "提交已完成的部分，把 status 改为 blocked" in execution
    assert "会话额度不足，需要重新批准并派发" in execution
    # Chronological stage order: 认领 -> 实现 -> 交付 -> 总结 -> 阻塞
    assert execution.index("一、认领与隔离环境") < execution.index("二、实现、验证与进度维护")
    assert execution.index("二、实现、验证与进度维护") < execution.index("三、交付、清理与服务重启")
    assert execution.index("三、交付、清理与服务重启") < execution.index("四、总结、记录与阻塞处理")
    # One instruction, two ordered screenshot examples, and one summary placeholder.
    assert execution.count("效果中的截图按操作顺序逐张说明") == 1
    for example in ("initial.png", "saved.png", "xxx.png"):
        assert execution.count(f"![](assets/<编号>/{example})") == 1
    assert execution.index("![](assets/<编号>/initial.png)") < execution.index("![](assets/<编号>/saved.png)")

    plain_todo = {"id": "T261214-01", "title": "普通待规划", "status": "todo",
                  "project_name": "alpha", "project_path": "/tmp/alpha", "sections": {}}
    planning_plain = tasks.planner_prompt([], [plain_todo])
    assert "不修改项目代码、不维护进度、不提交 Git" in planning_plain
    assert "保留原描述与图片" in planning_plain
    assert "维护进度" not in planning_plain.replace("不维护进度", "")
    assert "用户确认新想法后按下方模板新建 draft" not in planning_plain
    assert "## 执行总结\n\n## 执行记录" not in planning_plain
    assert "按审核意见修订" not in planning_plain

    returned_todo = {**plain_todo, "returned_from": "review", "sections": {"审核意见": "- 请补充"}}
    planning_returned = tasks.planner_prompt([{"name": "beta", "path": "/tmp/beta"}], [returned_todo])
    assert "（含审核意见/退回）" in planning_returned
    assert "按审核意见修订" in planning_returned
    assert "保留现有「执行总结」" in planning_returned
    assert "## 执行总结\n\n## 执行记录" in planning_returned
    assert "## 执行总结\n\n## 执行记录" in tasks.TEMPLATE


def test_outlook_targets_settings_preserve_other_config(setup, tmp_path):
    request, _ = setup
    desired = {"event": ["test-cal"], "todo": ["test-list"], "contact": ["test-contacts"]}
    assert call(request, "PUT", "/settings/outlook-targets", json=desired) == desired
    assert call(request, "GET", "/state")["allow"] == desired
    config = json.loads((tmp_path / "config.json").read_text(encoding="utf-8"))
    assert config["outlook_client_id"] == ""
    rejected = request("PUT", "/api/settings/outlook-targets", json={"event": []})
    assert rejected.status_code == 422
    assert call(request, "GET", "/state")["allow"] == desired
