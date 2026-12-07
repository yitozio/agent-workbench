"""Where the workbench keeps its own data and settings, apart from the application folder.

The application folder (the git checkout) holds only code. Runtime data lives in the data home:

    <home>/config.json
    <home>/data/calendar.sqlite3, workbench.sqlite3, board-layout.json, vault-backups/, *.log

The default home is ~/AgentWorkbench (C:\\Users\\<name>\\AgentWorkbench on Windows).

Each project's own ``.workbench/`` (task cards, review settings, attachments) stays in that project.
"""

import os
import shutil
from datetime import datetime
from pathlib import Path

ENV = "AGENT_WORKBENCH_HOME"
DATABASES = ("workbench.sqlite3", "calendar.sqlite3")
SQLITE_SIDECARS = ("", "-wal", "-shm")


def home():
    """The data home: $AGENT_WORKBENCH_HOME, else ~/AgentWorkbench."""
    configured = os.environ.get(ENV, "").strip()
    if configured:
        return Path(configured).expanduser()
    return Path.home() / "AgentWorkbench"


def previous_homes():
    """Default data homes of earlier versions, newest first."""
    found = []
    local = os.environ.get("LOCALAPPDATA", "").strip()
    if local:
        found.append(Path(local) / "AgentWorkbench")
    found.append(Path.home() / ".local" / "share" / "agent-workbench")
    return found


def data_dir(base):
    return Path(base) / "data"


def config_path(base):
    return Path(base) / "config.json"


def legacy_files(app_root):
    """(relative path, is_dir) pairs that older versions kept inside the application folder."""
    app_root = Path(app_root)
    data = app_root / "data"
    found = []
    if (app_root / "config.json").is_file():
        found.append(("config.json", False))
    if data.is_dir():
        for name in sorted(path.name for path in data.glob("*.sqlite3*")):
            if any(name == database + suffix for database in DATABASES for suffix in SQLITE_SIDECARS):
                found.append((f"data/{name}", False))
        if (data / "board-layout.json").is_file():
            found.append(("data/board-layout.json", False))
        if (data / "vault-backups").is_dir():
            found.append(("data/vault-backups", True))
    return found


def copy_missing(source, target):
    """Copy a file or folder without replacing anything that already exists. Returns copied targets."""
    if source.is_file():
        if target.exists():
            return []
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        return [target]
    copied = []
    for path in sorted(source.rglob("*")):
        if path.is_file():
            copied += copy_missing(path, target / path.relative_to(source))
    return copied


def same_folder(first, second):
    try:
        return Path(first).resolve() == Path(second).resolve()
    except OSError:
        return True


def migration_source(app_root, base):
    """Where an older version kept its data: a previous default data home that has a
    database, else the application folder itself. None when nothing is there."""
    candidates = [path for path in previous_homes() if not same_folder(path, base)]
    if not same_folder(app_root, base):
        candidates.append(Path(app_root))
    with_data = [path for path in candidates
                 if any((data_dir(path) / name).is_file() for name in DATABASES)]
    if with_data:
        return with_data[0]
    return next((path for path in candidates if legacy_files(path)), None)


def migrate(app_root, base):
    """First start after an upgrade: copy data an older version kept elsewhere into the data home.

    Runs only while the data home has neither database. Copies, never deletes or edits the old files,
    and never replaces a file that already exists in the data home. Returns (source, target) pairs.
    """
    base = Path(base)
    if any((data_dir(base) / name).exists() for name in DATABASES):
        return []
    source_root = migration_source(app_root, base)
    if source_root is None:
        return []
    copied = []
    for relative, _ in legacy_files(source_root):
        source = source_root / relative
        for target in copy_missing(source, base / relative):
            copied.append((source / target.relative_to(base / relative) if source.is_dir() else source, target))
    return copied


def port_config(base, app_root=None):
    """The config.json that decides the port: the data home's, else (before the first
    migration) the one migration would copy."""
    path = config_path(base)
    if path.exists() or app_root is None:
        return path
    source = migration_source(app_root, base)
    return config_path(source) if source is not None else path


def log(base, lines):
    """Append lines to <home>/data/launcher.log. The hidden launcher may hold that file open as
    this process's stdout, so fall back to printing (which lands in the same file)."""
    if not lines:
        return
    stamp = datetime.now().astimezone().isoformat(timespec="seconds")
    text = "".join(f"{stamp} {line}\n" for line in lines)
    try:
        with (data_dir(base) / "launcher.log").open("a", encoding="utf-8") as stream:
            stream.write(text)
    except OSError:
        print(text, end="", flush=True)


def prepare(app_root, base):
    """Create the data home, copy old data from the application folder, and make config.json
    from config.example.json if there still is none. Must run before any database is opened."""
    app_root, base = Path(app_root), Path(base)
    data_dir(base).mkdir(parents=True, exist_ok=True)
    copied = migrate(app_root, base)
    lines = [f"迁移旧数据：{source} -> {target}" for source, target in copied]
    config = config_path(base)
    example = app_root / "config.example.json"
    if not config.exists() and example.exists():
        shutil.copyfile(example, config)
        lines.append(f"生成配置：{example} -> {config}")
    log(base, lines)
    return copied
