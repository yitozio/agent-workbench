import hashlib
import json
import os
import socket
import sys
import webbrowser
from pathlib import Path
from datetime import datetime
from threading import Event, Thread
from time import monotonic, sleep

import httpx
import uvicorn

from workbench.home import home as data_home, port_config, prepare as prepare_home
from workbench.tasks import write_atomic

from .app import ROOT, create_app, lifecycle_log

HOST = "127.0.0.1"
# 8766 falls inside the Windows dynamic port range (1024-15000 here), where
# winnat/Hyper-V reserve blocks at boot; stay above that range.
PORT = 28766


def prepare(root, home):
    """Before any database opens: create the data home, copy data an older version kept in the
    application folder, and copy config.example.json to config.json on a fresh install."""
    return prepare_home(root, home)


def configured_port(home, default=PORT, *, root=None):
    """The port set in the data home's config.json ("port"), else the default. Before the first
    migration the data home has no config.json yet, so the one migration would copy is used."""
    path = port_config(home, root)
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return default
    port = raw.get("port") if isinstance(raw, dict) else None
    if port is None:
        return default
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ValueError("config.json 中的 port 必须是 1-65535 的整数")
    return port


def already_running(url, launcher_id):
    # A duplicate launch can arrive while the first process is still starting.
    deadline = monotonic() + 5
    with httpx.Client(timeout=0.5, trust_env=False) as client:
        while monotonic() < deadline:
            try:
                response = client.get(url + "api/runtime")
                return response.is_success and response.json().get("launcher_id") == launcher_id
            except httpx.TransportError:
                sleep(0.1)
            except ValueError:
                return False
    return False


class Lifecycle:
    def __init__(self, path):
        self.path = path
        self.started = datetime.now().astimezone().isoformat(timespec="seconds")
        try:
            self.previous_exit = json.loads(path.read_text(encoding="utf-8"))["reason"]
        except (OSError, ValueError, KeyError, TypeError):
            self.previous_exit = "无上一轮退出记录"
        self.reason = None
        self.write("上一轮进程终止前未记录退出原因")

    def write(self, reason):
        try:
            write_atomic(self.path, json.dumps({"pid": os.getpid(), "reason": reason}, ensure_ascii=False))
        except OSError as error:
            lifecycle_log(f"写入退出记录失败：{error}")

    def __call__(self, reason):
        if self.reason is None:
            self.reason = reason
            self.write(reason)


def launch(root=ROOT, port=None, *, open_page=webbrowser.open, home=None):
    root = Path(root).resolve()
    home = Path(home) if home is not None else data_home()
    if port is None:
        port = configured_port(home, root=root)
    launcher_id = hashlib.sha256(os.fsencode(os.path.normcase(root))).hexdigest()
    url = f"http://{HOST}:{port}/"
    try:
        listener = socket.create_server((HOST, port))
    except OSError as error:
        if not already_running(url, launcher_id):
            raise RuntimeError(f"端口 {port} 无法使用。请先关闭旧版服务窗口或释放此端口。") from error
        open_page(url)
        return

    def request_exit():
        server.should_exit = True

    with listener:
        # Only the process that owns the port migrates, so a duplicate launch never copies files
        # while the running service has the databases open.
        prepare(root, home)
        bound_port = listener.getsockname()[1]
        url = f"http://{HOST}:{bound_port}/"
        lifecycle = Lifecycle(home / "data" / "lifecycle.json")
        app = create_app(root, on_exit=request_exit, launcher_id=launcher_id, home=home, lifecycle=lifecycle)
        server = uvicorn.Server(uvicorn.Config(app, host=HOST, port=bound_port, access_log=False))
        finished = Event()

        def show_page_when_ready():
            while not finished.wait(0.05):
                if server.started:
                    if not open_page(url):
                        print(f"无法自动打开浏览器。可手动访问 {url}", file=sys.stderr)
                    return

        Thread(target=show_page_when_ready, name="open-workbench-browser", daemon=True).start()
        lifecycle_log(f"服务启动（PID {os.getpid()}）")
        try:
            server.run(sockets=[listener])
        finally:
            finished.set()
            if server._captured_signals:
                lifecycle_log("收到结束信号")
                lifecycle("收到结束信号：" + ", ".join(map(str, server._captured_signals)))
            lifecycle(lifecycle.reason or "服务循环结束")
            lifecycle_log(f"服务结束（PID {os.getpid()}，{lifecycle.reason}）")


if __name__ == "__main__":
    launch()
