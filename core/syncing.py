from datetime import date, datetime, time
from uuid import uuid4

from connectors.base import Connector, ConnectorError, WriteResult
from .models import CHINA, CONTACT_EDITABLE, CONTAINERS, EDITABLE, FIELDS, UNTITLED, container_for, dump, normalize, today
from .store import (
    edited_state, forget_undo, get_item, list_items, log, metadata, refresh_metadata, remove,
    save, set_setting, setting, snapshot,
)

UNCERTAIN = "创建结果待核对"


def window_for(day):
    def month_start(offset):
        year, month = divmod(day.year * 12 + day.month - 1 + offset, 12)
        return datetime.combine(date(year, month + 1, 1), time.min, CHINA).isoformat()
    return month_start(-3), month_start(13)


def baseline(version):
    result = {key: version.get(key) for key in (*FIELDS, "remote_id", "remote_modified",
                                               "is_readonly", "series_master_id")}
    if version["kind"] == "contact":
        result["remote_parent_id"] = version.get("remote_parent_id") or (version.get("baseline") or {}).get(
            "remote_parent_id")
    return result


def synced(db, version, local_id):
    forget_undo(db, {local_id})
    return save(db, dict(
        version, local_id=local_id, sync_state="synced", baseline=baseline(version),
        conflict=None, move_target=None, sync_error=None,
    ))


def changed(item, version):
    old = item["baseline"]
    return any(version.get(key) != old.get(key) for key in (
        "remote_modified", "is_readonly", "series_master_id", "remote_parent_id", *FIELDS,
    ) if key != "container_name")


def conflict(db, item, version, reason=None):
    previous = item["conflict"]["previous"] if item["conflict"] else item["sync_state"]
    error = item["sync_error"] if (item["sync_error"] or "").startswith(UNCERTAIN) else None
    reason = (reason or ("move" if item["move_target"] else "remote_deleted" if version is None else
                         "readonly" if version["is_readonly"] else "local_deleted" if previous == "deleted" else "both"))
    item.update(sync_state="conflict", conflict={"previous": previous, "remote": version, "reason": reason},
                sync_error=error)
    save(db, item)


def merge(db, item, version, in_window=True):
    if item["sync_state"] == "synced":
        if version is None or not in_window:
            forget_undo(db, {item["local_id"]})
            remove(db, item["local_id"])
        elif changed(item, version) or item["container_name"] != version["container_name"]:
            synced(db, version, item["local_id"])
    elif version is None or changed(item, version) or item["sync_state"] == "conflict":
        conflict(db, item, version)


def resolve(db, item, choice, fields=None, target=None):
    if item["sync_state"] != "conflict":
        raise ValueError("条目没有待处理冲突")
    info = item["conflict"]
    version = info["remote"]
    if choice == "skip":
        return
    if choice == "remote":
        if item["move_target"]:
            synced(db, item["move_target"], str(uuid4()))
        if version is None:
            forget_undo(db, {item["local_id"]})
            remove(db, item["local_id"])
        else:
            synced(db, version, item["local_id"])
        return
    if choice not in {"local", "merge", "retarget"}:
        raise ValueError("未知冲突处理方式")
    catalog = metadata(db)
    if choice == "merge":
        allowed = CONTACT_EDITABLE if item["kind"] == "contact" else EDITABLE - {"contact"}
        allowed = allowed - {"container_id"}
        if (not version or info["previous"] == "deleted" or item["move_target"] or
                not fields or set(fields) - allowed or set(fields.values()) - {"local", "remote"}):
            raise ValueError("该条目的字段不能合并")
        chosen = {key: version[key] for key, source in fields.items() if source == "remote"}
        item.update(normalize({**item, **chosen, "_old_status": item["status"]}, catalog))
    if choice == "retarget":
        valid = {option["id"] for option in catalog[CONTAINERS[item["kind"]]]
                 if option.get("writable", True)}
        if (target not in valid or item["move_target"] or info["previous"] == "deleted" or
                (version and item["kind"] == "contact")):
            raise ValueError("请选择可写入的日历或列表")
        option = container_for(item["kind"], target, catalog)
        item.update(container_id=option["id"], container_name=option["name"])
    if version and version["is_readonly"]:
        raise ValueError("Outlook 中的循环日程为只读，请保留 Outlook 版本")
    item.update(
        conflict=None, baseline=baseline(version) if version else None,
        remote_id=version["remote_id"] if version else None,
        remote_modified=version["remote_modified"] if version else None,
    )
    if version and item["kind"] == "contact":
        item.update(container_id=version["container_id"], container_name=version["container_name"])
    if version is None and item["move_target"]:
        synced(db, item["move_target"], item["local_id"])
        return
    if info["previous"] == "deleted" and version is None:
        forget_undo(db, {item["local_id"]})
        remove(db, item["local_id"])
        return
    item["sync_state"] = "deleted" if info["previous"] == "deleted" else edited_state(item)
    save(db, item)


def bind_account(db, connector):
    principal = connector.principal()
    saved = setting(db, "outlook_account")
    if saved and saved != principal:
        raise ConnectorError("本地数据库属于另一 Outlook 账号，请为当前账号使用新的数据目录")
    if not saved:
        set_setting(db, "outlook_account", principal)


def pull(store, connector: Connector, *, workbench_path=None, after_pull=None):
    window = window_for(today())
    principal = connector.principal()
    with store.read() as db:
        saved_account = setting(db, "outlook_account")
        if saved_account and saved_account != principal:
            raise ConnectorError("本地数据库属于另一 Outlook 账号，请为当前账号使用新的数据目录")
        refresh_titles = not setting(db, "event_details_refreshed")
        old_items = list_items(db)
        saved_cursors = {(row["kind"], row["container_id"], row["window"]): row["url"]
                         for row in db.execute("SELECT * FROM cursors")}
    refresh_calendars = {item["baseline"]["container_id"] for item in old_items
                         if refresh_titles and item["kind"] == "event" and item["baseline"]
                         and item["baseline"]["title"] == UNTITLED}
    old_remote = {(item["kind"], item["remote_id"]): item for item in old_items if item["remote_id"]}
    catalog = connector.catalog()
    incoming = {}
    absent = set()
    cursors = {}
    active = {}
    for kind, collection in CONTAINERS.items():
        if collection not in catalog:
            continue
        active[kind] = set()
        for container in catalog[collection]:
            cid = container["id"]
            active[kind].add(cid)
            scope = dump(window) if kind == "event" else ""
            cursor_key = kind, cid, scope
            cursor = None if kind == "event" and cid in refresh_calendars else saved_cursors.get(cursor_key)
            page = connector.changes(kind, container, window, cursor)
            present = {(kind, record["id"]): None if "@removed" in record
                       else connector.decode(kind, container, record) for record in page.records}
            incoming.update({key: item for key, item in present.items() if item is not None})
            absent.update(key for key, item in present.items() if item is None)
            if page.full:
                absent.update(key for key, item in old_remote.items() if key[0] == kind
                              and item["baseline"]["container_id"] == cid and key not in present)
            cursors[cursor_key] = page.cursor
        absent.update(key for key, item in old_remote.items()
                      if key[0] == kind and item["baseline"]["container_id"] not in active[kind])

    # Calendar delta removals may be events that moved outside the visible window.
    outside_view = {}
    for key in absent - incoming.keys():
        item = old_remote.get(key)
        if item and item["kind"] == "event" and not item["is_readonly"]:
            before = item["baseline"]
            raw = connector.current(before)
            if raw:
                outside_view[key] = connector.decode("event", {
                    "id": before["container_id"], "name": before["container_name"],
                }, raw)

    with store.transaction(workbench_path=workbench_path) as db:
        current_account = setting(db, "outlook_account")
        current_cursors = {(row["kind"], row["container_id"], row["window"]): row["url"]
                           for row in db.execute("SELECT * FROM cursors")}
        if (current_account and current_account != principal) or current_cursors != saved_cursors:
            raise ValueError("同步状态已变化，请重试拉取")
        if not current_account:
            set_setting(db, "outlook_account", principal)
        old = list_items(db)
        by_remote = {(item["kind"], item["remote_id"]): item for item in old if item["remote_id"]}
        move_ids = {(item["kind"], item["move_target"]["remote_id"])
                    for item in old if item["move_target"]}
        db.executemany("INSERT OR REPLACE INTO cursors VALUES (?,?,?,?)",
                       [(*key, value) for key, value in cursors.items()])
        db.executemany("DELETE FROM cursors WHERE kind=? AND container_id=?",
                       {(kind, cid) for kind, cid, _ in saved_cursors if kind in active and cid not in active[kind]})
        details = []
        counts = {kind: dict(added=0, updated=0, deleted=0, unchanged=0, conflict=0)
                  for kind in CONTAINERS}

        def describe(change, before, after, local_id, local=None):
            item = after or before
            counts[item["kind"]][change] += 1
            if change != "unchanged":
                details.append(dict(change=change, kind=item["kind"], title=item["title"],
                                    container=item["container_name"], id=local_id,
                                    before=before, after=after, local=local))

        for key, version in incoming.items():
            if key in move_ids:
                continue
            if key in by_remote:
                item = by_remote[key]
                before = item["baseline"]
                local = dict(item)
                differs = changed(item, version) or item["container_name"] != version["container_name"]
                merge(db, item, version)
                change = ("conflict" if item["sync_state"] == "conflict" else
                          "updated" if differs else "unchanged")
                describe(change, before, version, item["local_id"], local if change == "conflict" else None)
            else:
                identifier = str(uuid4())
                synced(db, version, identifier)
                describe("added", None, version, identifier)
        for key in absent - incoming.keys():
            item = by_remote.get(key)
            if item is None:
                continue
            before = item["baseline"]
            version = outside_view.get(key)
            local = dict(item)
            merge(db, item, version, in_window=False)
            if item["sync_state"] == "conflict":
                describe("conflict", before, version, item["local_id"], local)
            elif version is None:
                describe("deleted", before, None, item["local_id"])
        refresh_metadata(db, catalog)
        if after_pull:
            after_pull(db, old)
        set_setting(db, "event_details_refreshed", "1")
        summary = dict(received=len(incoming), removed=len(absent - incoming.keys()),
                       conflicts=sum(item["sync_state"] == "conflict" for item in list_items(db)))
        log(db, "pull", f"收到 {summary['received']} 条，移出视图 {summary['removed']} 条，冲突 {summary['conflicts']} 条")
        return {**summary, "counts": counts, "details": details}


def blocked_reason(item, target, catalog, allow):
    if item["is_readonly"]:
        return "循环日程为只读"
    if (item["sync_error"] or "").startswith(UNCERTAIN):
        return item["sync_error"]
    kind = item["kind"]
    options = catalog[CONTAINERS[kind]]
    writable = {option["id"] for option in options if option.get("writable", True)}
    touched = set()
    if item["sync_state"] != "deleted":
        touched.add(target["container_id"])
    if item["baseline"]:
        touched.add(item["baseline"]["container_id"])
    if "" in touched:
        return "请先拉取 Outlook 并选择目标"
    restricted = allow.get(kind, [])
    if restricted and touched - set(restricted):
        return "源或目标不在写入白名单"
    if touched - writable:
        return "源或目标已不可写，请重新拉取"
    return None


def plan(db, allow):
    catalog = metadata(db)
    rows = []
    pending = set(catalog["pending_categories"])
    available = pending | {entry["name"] for entry in catalog["categories"]}
    items = list_items(db)
    for item in items:
        state = item["sync_state"]
        if state not in ("new", "modified", "deleted"):
            continue
        target = dict(item)
        reason = None
        if not item["container_id"] and state != "deleted":
            option = container_for(item["kind"], "", catalog)
            target.update(container_id=option["id"], container_name=option["name"])
        reason = blocked_reason(item, target, catalog, allow)
        if not reason and state != "deleted" and set(item["categories"]) - available:
            reason = "存在尚未确认创建的分类"
        moving = bool(item["baseline"] and item["baseline"]["container_id"] != target["container_id"])
        if moving and item["kind"] == "contact" and state != "deleted":
            reason = reason or "已同步联系人的文件夹请在 Outlook 中更改"
        op = {
            "new": "create", "modified": "move" if moving else "update",
            "deleted": "delete" if item["remote_id"] else "discard",
        }[state]
        rows.append(dict(id=item["local_id"], operation=op, before=item["baseline"],
                         after=target if state != "deleted" else None,
                         item=item, blocked=reason))
    categories = sorted({name for row in rows if row["after"] and not row["blocked"]
                         for name in row["after"]["categories"] if name in pending})
    counts = [
        (sum(bool(row["blocked"]) for row in rows), "条被拦截"),
        (sum(item["sync_state"] == "conflict" for item in items), "条冲突"),
        (sum(row["operation"] == "delete" for row in rows), "条删除"),
        (sum(row["operation"] == "discard" for row in rows), "条本地删除清理"),
        (sum(row["operation"] == "move" for row in rows), "条移动"),
        (len(categories), "个新主分类"),
    ]
    risks = [f"含 {count} {label}" for count, label in counts if count]
    if not any(not row["blocked"] for row in rows):
        risks.append("没有可推送的条目")
    return dict(rows=rows, categories=categories, safe=not risks, risks=risks,
                deletes=sum(row["operation"] in ("delete", "move", "discard")
                            and not row["blocked"] for row in rows))


def chunks(rows):
    for offset in range(0, len(rows), 20):
        yield rows[offset:offset + 20]


def write(connector, requests):
    try:
        return connector.write(requests)
    except ConnectorError as error:
        return [WriteResult(error.status or 503, {"error": {"message": str(error)}},
                            error.uncertain) for _ in requests]


def record_failure(db, row, explanation):
    item = get_item(db, row["id"])
    item["sync_error"] = explanation
    save(db, item)
    log(db, "error", f"{item['title']}：{explanation}")


def push(store, connector: Connector, preview):
    summary = dict(success=0, failed=0, conflicts=0, blocked=0)
    work = []
    backups = []
    details = []

    def report(row, status, explanation=None):
        summary[status] += 1
        item = row["item"]
        details.append(dict(id=row["id"], change=status, kind=item["kind"], title=item["title"],
                            container=item["container_name"], before=row["before"], after=row["after"],
                            explanation=explanation))
    with store.transaction() as db:
        bind_account(db, connector)
        for row in preview["rows"]:
            if row["blocked"]:
                report(row, "blocked", row["blocked"])
                continue
            prior = row["before"]
            if prior:
                try:
                    current = connector.current(prior)
                except ConnectorError as error:
                    record_failure(db, row, str(error))
                    report(row, "failed", str(error))
                    continue
                version = connector.decode(prior["kind"], {
                    "id": prior["container_id"], "name": prior["container_name"],
                }, current) if current else None
                if prior["kind"] == "contact" and version:
                    old_parent = prior.get("remote_parent_id")
                    new_parent = version.get("remote_parent_id")
                    if old_parent and new_parent and old_parent != new_parent:
                        record_failure(db, row, "联系人在 Outlook 中已移动，请先拉取")
                        report(row, "failed", "联系人在 Outlook 中已移动，请先拉取")
                        continue
                if current is None and row["item"]["move_target"]:
                    work.append(row)
                    continue
                if version is None or version["is_readonly"] or changed(row["item"], version):
                    reason = "version" if version and not version["is_readonly"] else None
                    conflict(db, row["item"], version, reason)
                    report(row, "conflicts", "推送前 Outlook 版本已变化" if reason else None)
                    continue
                if row["operation"] == "move":
                    try:
                        blocker = connector.move_blocker(prior, current)
                    except ConnectorError as error:
                        blocker = str(error)
                    if blocker:
                        record_failure(db, row, blocker)
                        report(row, "failed", blocker)
                        continue
                row["etag"] = current.get("@odata.etag")
                backups.append({"local_id": row["id"], "container_id": prior["container_id"],
                                "kind": prior["kind"], "outlook": current})
            work.append(row)
        snapshot(db, backups)

    pending_categories = sorted({name for row in work if row["after"]
                                 for name in row["after"]["categories"] if name in preview["categories"]})
    rejected = {}
    for group in chunks(pending_categories):
        results = write(connector, [connector.request_for("category", {"name": name}) for name in group])
        existing = {}
        if any(not result.ok for result in results):
            try:
                existing = {item["name"]: item for item in connector.catalog()["categories"]}
            except ConnectorError:
                pass
        with store.transaction() as db:
            for name, result in zip(group, results, strict=True):
                item = ({"id": result.data.get("id"), "name": name, "color": result.data.get("color")}
                        if result.ok else existing.get(name))
                if item:
                    db.execute("INSERT OR REPLACE INTO categories VALUES (?,?)", (name, dump(item)))
                    db.execute("DELETE FROM pending_categories WHERE name=?", (name,))
                else:
                    rejected[name] = result.explanation

    def finish(db, row, version=None):
        if version is None:
            forget_undo(db, {row["id"]})
            remove(db, row["id"])
        else:
            synced(db, version, row["id"])
        report(row, "success")

    def request(row, operation):
        item = row["before"] if operation == "delete" else row["after"]
        req = connector.request_for(operation, item)
        if operation in ("update", "delete") and row.get("etag"):
            req["headers"] = {"If-Match": row["etag"]}
        return req

    def fail(db, row, result, create=False):
        if result.status == 412 and row["before"]:
            prior = row["before"]
            try:
                raw = connector.current(prior)
                version = connector.decode(prior["kind"], {"id": prior["container_id"],
                                           "name": prior["container_name"]}, raw) if raw else None
            except ConnectorError:
                pass
            else:
                conflict(db, get_item(db, row["id"]), version, "version")
                report(row, "conflicts", "推送时 Outlook 版本已变化")
                return
        message = result.explanation
        if create and result.uncertain:
            message = f"{UNCERTAIN}：{message}"
        record_failure(db, row, message)
        report(row, "failed", message)

    dispatch = []
    move_deletes = []
    with store.transaction() as db:
        for row in work:
            denied = [rejected[name] for name in (row["after"] or {}).get("categories", ()) if name in rejected]
            if denied:
                record_failure(db, row, f"创建分类失败：{denied[0]}")
                report(row, "failed", f"创建分类失败：{denied[0]}")
            elif row["operation"] == "discard":
                finish(db, row)
            elif row["operation"] == "move" and row["item"]["move_target"]:
                move_deletes.append(row)
            else:
                dispatch.append(row)
    for group in chunks(dispatch):
        operations = ["create" if row["operation"] == "move" else row["operation"] for row in group]
        with store.transaction() as db:
            for row, operation in zip(group, operations, strict=True):
                if operation == "create":
                    item = get_item(db, row["id"])
                    item["sync_error"] = f"{UNCERTAIN}：请求已开始，尚未收到完整响应"
                    save(db, item)
        results = write(connector, [request(row, op) for row, op in zip(group, operations, strict=True)])
        with store.transaction() as db:
            for row, operation, result in zip(group, operations, results, strict=True):
                if not result.ok:
                    fail(db, row, result, create=operation == "create")
                    continue
                if operation == "delete":
                    finish(db, row)
                    continue
                item = row["after"]
                raw = result.data
                remote_id = raw.get("id") or item["remote_id"]
                clearing_due = (operation == "update" and item["kind"] == "todo"
                                and row["before"].get("due_date") is not None and item["due_date"] is None)
                container = {"id": item["container_id"], "name": item["container_name"]}
                # A successful PATCH response can omit the field or show an unapplied change.
                receipt_has_due = (clearing_due and raw.get("id")
                                   and connector.decode("todo", container, raw)["due_date"] is not None)
                if remote_id and (clearing_due or not raw.get("lastModifiedDateTime")) and not receipt_has_due:
                    try:
                        raw = connector.current(dict(item, remote_id=remote_id)) or {}
                    except ConnectorError as error:
                        if clearing_due:
                            message = f"无法核实 Outlook 截止日期是否已清除：{error}"
                            record_failure(db, row, message)
                            report(row, "failed", message)
                            continue
                        raw = {}
                if not raw.get("id") or not raw.get("lastModifiedDateTime"):
                    fail(db, row, WriteResult(502, {"error": {"message": "缺少写入回执，请先核对 Outlook"}}, True),
                         create=operation == "create")
                    continue
                version = connector.decode(item["kind"], container, raw)
                if clearing_due and version["due_date"] is not None:
                    message = "Outlook 仍保留截止日期，未确认清除。请重试推送。"
                    record_failure(db, row, message)
                    report(row, "failed", message)
                    continue
                if row["operation"] == "move":
                    original = get_item(db, row["id"])
                    original.update(move_target=version, sync_error=None)
                    save(db, original)
                    forget_undo(db, {row["id"]})
                    move_deletes.append({**row, "item": original})
                else:
                    finish(db, row, version)
    for group in chunks(move_deletes):
        eligible = []
        with store.transaction() as db:
            for row in group:
                staged = row["item"]["move_target"]
                try:
                    remote = connector.current(staged)
                    source = connector.current(row["before"])
                except ConnectorError as error:
                    record_failure(db, row, str(error))
                    report(row, "failed", str(error))
                    continue
                if not remote:
                    current = get_item(db, row["id"])
                    current["move_target"] = None
                    save(db, current)
                    if source:
                        record_failure(db, row, "目标副本已删除，请重试创建")
                        report(row, "failed", "目标副本已删除，请重试创建")
                    else:
                        conflict(db, current, None)
                        report(row, "conflicts")
                elif not source:
                    finish(db, row, connector.decode(staged["kind"], {
                        "id": staged["container_id"], "name": staged["container_name"],
                    }, remote))
                elif source.get("lastModifiedDateTime") != row["before"]["remote_modified"]:
                    prior = row["before"]
                    version = connector.decode(prior["kind"], {
                        "id": prior["container_id"], "name": prior["container_name"],
                    }, source)
                    conflict(db, get_item(db, row["id"]), version, "move")
                    report(row, "conflicts", "目标副本已建立，源条目版本已变化")
                else:
                    eligible.append((row, connector.decode(staged["kind"], {
                        "id": staged["container_id"], "name": staged["container_name"],
                    }, remote)))
        if eligible:
            results = write(connector, [request(row, "delete") for row, _ in eligible])
            with store.transaction() as db:
                for (row, version), result in zip(eligible, results, strict=True):
                    if result.ok or result.status == 404:
                        finish(db, row, version)
                    else:
                        fail(db, row, result)
    with store.transaction() as db:
        log(db, "push", f"成功 {summary['success']}，失败 {summary['failed']}，冲突 {summary['conflicts']}，白名单或校验拦截 {summary['blocked']}")
    return {**summary, "details": details}



def recover(db, item, body):
    if not (item["sync_error"] or "").startswith(UNCERTAIN):
        raise ValueError("该条目没有待核对的创建请求")
    if body.choice == "retry":
        if body.confirmation != "未创建":
            raise ValueError("请在 Outlook 核对后输入「未创建」")
        item["sync_error"] = None
        save(db, item)
        return
    if body.choice != "link" or not body.candidate_id:
        raise ValueError("请先选择已拉取的 Outlook 条目")
    candidate = get_item(db, body.candidate_id)
    if candidate["sync_state"] != "synced" or candidate["kind"] != item["kind"]:
        raise ValueError("请选择已同步的同类条目")
    target = container_for(item["kind"], item["container_id"], metadata(db))
    if (candidate["container_id"], candidate["title"]) != (target["id"], item["title"]):
        raise ValueError("候选条目的标题和目标列表必须一致")
    remove(db, candidate["local_id"])
    if item["baseline"]:
        item.update(move_target=baseline(candidate), sync_error=None)
        save(db, item)
        forget_undo(db, {item["local_id"]})
    else:
        synced(db, baseline(candidate), item["local_id"])
