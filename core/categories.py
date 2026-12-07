from connectors.base import ConnectorError

from .models import container_for
from .store import edit, get_item, list_items, log, metadata, record_undo, refresh_metadata, snapshot
from .syncing import bind_account, blocked_reason, chunks, write

COLORS = {"none", *(f"preset{index}" for index in range(25))}


def category_color(value):
    return (value or "none").lower()


def references(items, name, catalog, allow):
    related = [item for item in items if name in item["categories"] and item["sync_state"] != "deleted"]
    writable = []
    for item in related:
        if item["kind"] not in ("event", "todo") or item["sync_state"] == "conflict" or item["move_target"]:
            continue
        target = item
        if not item["container_id"]:
            target = {**item, "container_id": container_for(item["kind"], "", catalog)["id"]}
        if not blocked_reason(item, target, catalog, allow):
            writable.append({key: item[key] for key in ("local_id", "kind", "title", "categories")})
    return writable, len(related)


def plan_categories(db, changes, allow):
    if not changes:
        raise ValueError("请先修改分类")
    catalog = metadata(db)
    existing = {row["id"]: row for row in catalog["categories"] if row["id"]}
    names = {name.casefold() for name in catalog["pending_categories"]}
    names.update(row["name"].casefold() for row in catalog["categories"])
    items = list_items(db)
    touched = set()
    rows = []
    for change in changes:
        operation = change["operation"]
        before = None
        if operation != "create":
            identifier = change["id"]
            if identifier in touched:
                raise ValueError("同一分类只能操作一次")
            touched.add(identifier)
            before = existing.get(identifier)
            if not before:
                raise ValueError("找不到所选主分类，请先拉取 Outlook")
        after = None
        if operation in ("create", "rename"):
            name = change["name"].strip()
            if not name:
                raise ValueError("请填写主分类名称")
            if name.casefold() in names:
                raise ValueError(f"分类「{name}」已存在或正在排队创建")
            names.add(name.casefold())
            after = {"name": name}
        elif operation == "color":
            after = before.copy()
        if after is not None:
            color = category_color(change.get("color") or (before or {}).get("color"))
            if color not in COLORS:
                raise ValueError("请选择 Outlook 支持的分类颜色")
            after["color"] = color
        if operation == "color" and category_color(before.get("color")) == after["color"]:
            continue
        affected, total = (references(items, before["name"], catalog, allow)
                           if operation in ("rename", "delete") else ([], 0))
        rows.append(dict(operation=operation, before=before, after=after,
                         items=affected if operation == "rename" else [], references=total))
    if not rows:
        raise ValueError("没有主分类改动")
    return rows


def remote_problem(row, current, names):
    before, after = row["before"], row["after"]
    if before:
        actual = current.get(before["id"])
        if (not actual or actual["name"] != before["name"]
                or category_color(actual.get("color")) != category_color(before.get("color"))):
            return "Outlook 中的主分类已变化，请拉取后重新预览"
    if row["operation"] in ("create", "rename") and after["name"].casefold() in names:
        return "Outlook 中已有同名主分类，请拉取后重新预览"
    return None


def category_request(connector, row):
    operation = row["operation"]
    if operation == "delete":
        return connector.request_for("category_delete", row["before"])
    return connector.request_for("category_color" if operation == "color" else "category", row["after"])


def outcome(row, result, checked):
    operation = row["operation"]
    desired = row["after"]
    if operation == "delete":
        identifier = row["before"]["id"]
        return (result.ok or (checked is not None and identifier not in checked)), None
    if operation == "color":
        identifier = desired["id"]
        actual = (checked or {}).get(identifier)
        applied = actual and category_color(actual.get("color")) == desired["color"]
        return (result.ok or applied), desired
    if result.ok and result.data.get("id"):
        return True, {**desired, "id": result.data["id"]}
    actual = next((entry for entry in (checked or {}).values() if entry["name"] == desired["name"]
                   and category_color(entry.get("color")) == desired["color"]), None)
    return actual is not None, actual


def push_categories(store, connector, rows):
    with store.transaction() as db:
        bind_account(db, connector)
        current = {row["id"]: row for row in connector.master_categories()}
    names = {row["name"].casefold() for row in current.values()}
    results = [dict(row, error=remote_problem(row, current, names), queued=0) for row in rows]
    work = [row for row in results if not row["error"]]
    with store.transaction() as db:
        backup = [{"kind": "category", "outlook": row["before"]} for row in work if row["before"]]
        if backup:
            snapshot(db, backup)
        refresh_metadata(db, {"categories": list(current.values())})

    for group in chunks(work):
        responses = write(connector, [category_request(connector, row) for row in group])
        checked = None
        if any(result.uncertain or (result.ok and row["operation"] in ("create", "rename")
                                   and not result.data.get("id"))
               for row, result in zip(group, responses, strict=True)):
            try:
                checked = {row["id"]: row for row in connector.master_categories()}
                current = checked.copy()
            except ConnectorError:
                pass
        with store.transaction() as db:
            catalog = metadata(db)
            edits = {}
            for row, result in zip(group, responses, strict=True):
                verified = checked if result.ok or result.uncertain else None
                success, entry = outcome(row, result, verified)
                if not success:
                    row["error"] = result.explanation if not result.ok else "缺少主分类写入回执，请拉取确认"
                    continue
                if row["operation"] == "delete":
                    current.pop(row["before"]["id"], None)
                else:
                    current[entry["id"]] = entry
                if row["operation"] == "rename":
                    old = row["before"]["name"]
                    for ref in row["items"]:
                        item = get_item(db, ref["local_id"])
                        edits.setdefault(item["local_id"], item)
                        labels = [entry["name"] if value == old else value for value in item["categories"]]
                        edit(db, item.copy(), {"categories": labels}, catalog)
                        row["queued"] += 1
            refresh_metadata(db, {"categories": list(current.values())})
            record_undo(db, edits)
    with store.transaction() as db:
        log(db, "categories", f"主分类同步成功 {sum(not row['error'] for row in results)} 项")
    return results
