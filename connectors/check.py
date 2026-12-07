import argparse
import json
from datetime import datetime, time, timedelta

import httpx

from core.models import CHINA, today
from .base import ConnectorError
from .outlook import CONTACT_SCOPES, Outlook, OutlookAuth


def main():
    from web.app import config
    from workbench.home import home

    parser = argparse.ArgumentParser(description="连接 Outlook 并执行只读检查。")
    parser.add_argument("--device-code", action="store_true", help="使用 Microsoft 设备代码完成登录")
    parser.add_argument("--contacts", action="store_true", help="同时请求联系人权限并检查联系人文件夹")
    args = parser.parse_args()

    client_id, _ = config(home())
    auth = OutlookAuth(client_id)
    day = today()
    monday = day - timedelta(days=day.weekday())
    end = monday + timedelta(days=7)
    window = tuple(datetime.combine(d, time.min, CHINA).isoformat() for d in (monday, end))
    with httpx.Client(timeout=30) as client:
        connector = Outlook(auth, client, include_contacts=args.contacts)
        connector.access_token = auth.token(
            interactive=True, device_prompt=show_device_prompt if args.device_code else None,
            scopes=CONTACT_SCOPES if args.contacts else None,
        )
        catalog = connector.catalog()
        result = dict(catalog, events=[], tasks=[])
        for key, kind, dest in (("calendars", "event", "events"), ("todo_lists", "todo", "tasks")):
            for container in catalog[key]:
                for row in connector.changes(kind, container, window, None).records:
                    if "@removed" in row:
                        continue
                    item = connector.decode(kind, container, row)
                    due = item["due_date"]
                    if kind == "event" or (due and monday.isoformat() <= due < end.isoformat()):
                        result[dest].append(item)
        print(json.dumps(result, indent=2, ensure_ascii=False))


def show_device_prompt(uri, code):
    print(f"请在浏览器打开 {uri}，输入设备代码 {code}，再用个人 Outlook 账号完成登录。", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ConnectorError, ValueError) as error:
        raise SystemExit(f"Outlook 只读检查失败：{error}") from None
