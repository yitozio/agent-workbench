from dataclasses import dataclass
from typing import Protocol


class ConnectorError(Exception):
    def __init__(self, message, status=None, uncertain=False):
        super().__init__(message)
        self.status = status
        self.uncertain = uncertain


@dataclass
class ChangePage:
    records: list[dict]
    cursor: str | None
    full: bool


@dataclass
class WriteResult:
    status: int
    data: dict
    uncertain: bool = False

    @property
    def ok(self):
        return 200 <= self.status < 300

    @property
    def explanation(self):
        error = self.data.get("error", {})
        return f"HTTP {self.status} {error.get('code', '')} {error.get('message', '')}".strip()


class Connector(Protocol):
    def principal(self) -> str: ...
    def catalog(self) -> dict: ...
    def master_categories(self) -> list[dict]: ...
    def changes(self, kind, container, window, cursor) -> ChangePage: ...
    def decode(self, kind, container, record) -> dict: ...
    def current(self, item) -> dict | None: ...
    def move_blocker(self, item, record) -> str | None: ...
    def request_for(self, operation, item) -> dict: ...
    def write(self, requests) -> list[WriteResult]: ...
