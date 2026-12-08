"""Persistent server log: ``<data home>/data/workbench.log`` (UTF-8, rotated by size).

Request bodies are never written, so tokens and passwords sent to the API stay out of the log.
"""

import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path

LOG_NAME = "workbench.log"
MAX_BYTES = 1024 * 1024
BACKUPS = 5
LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}
FORMAT = "%(asctime)s %(levelname)s %(message)s"

logger = logging.getLogger("agent_workbench")
logger.propagate = False


def level_from(raw):
    """The ``log_level`` setting of config.json; unknown or missing values mean INFO."""
    name = str(raw or "INFO").strip().upper()
    return name if name in LEVELS else "INFO"


def log_path(home):
    return Path(home) / "data" / LOG_NAME


def setup(home, level="INFO"):
    """Send the workbench logger to this data home's log file (replacing an earlier file handler)."""
    path = log_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    for handler in list(logger.handlers):
        if isinstance(handler, RotatingFileHandler):
            logger.removeHandler(handler)
            handler.close()
    handler = RotatingFileHandler(path, maxBytes=MAX_BYTES, backupCount=BACKUPS, encoding="utf-8", delay=True)
    handler.setFormatter(logging.Formatter(FORMAT, datefmt="%Y-%m-%dT%H:%M:%S%z"))
    logger.addHandler(handler)
    logger.setLevel(level_from(level))
    return path
