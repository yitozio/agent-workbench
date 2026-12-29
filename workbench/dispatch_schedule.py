"""Persistent one-shot CLI dispatch reservations."""
import json
from datetime import datetime, timedelta
from uuid import uuid4

from workbench.tasks import write_atomic


class ScheduleStore:
    def __init__(self, path, clock=None):
        self.path = path
        self.clock = clock or (lambda: datetime.now().astimezone())

    def read(self):
        return json.loads(self.path.read_text(encoding="utf-8")) if self.path.exists() else []

    def save(self, rows):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        write_atomic(self.path, json.dumps(rows, ensure_ascii=False, indent=2))

    def future(self, value):
        try:
            due = datetime.fromisoformat(value)
        except (TypeError, ValueError):
            raise ValueError("预约时间格式不正确") from None
        if due.tzinfo is None:
            raise ValueError("预约时间必须带时区")
        if due <= self.clock():
            raise ValueError("预约时间必须晚于当前时间")
        return due.isoformat()

    def replacement_rows(self, rows, project_id, tasks, identifiers):
        selected = set(tasks)
        found = set()
        for row in rows:
            if row["id"] not in identifiers:
                continue
            if (row["status"] != "pending" or row["source"] != "manual" or
                    row["dispatch"]["project_id"] != project_id or not selected.intersection(row["dispatch"]["tasks"])):
                raise ValueError("所选预约已变化，无法替换")
            found.add(row["id"])
            row["dispatch"]["tasks"] = [key for key in row["dispatch"]["tasks"] if key not in selected]
            row["snapshots"] = {key: value for key, value in row["snapshots"].items() if key not in selected}
            if not row["dispatch"]["tasks"]:
                row["status"] = "cancelled"
        if found != set(identifiers):
            raise ValueError("所选预约已变化，无法替换")
        return rows

    def replace_tasks(self, project_id, tasks, identifiers):
        self.save(self.replacement_rows(self.read(), project_id, tasks, identifiers))

    def create(self, dispatch, due, snapshots, source="manual", previous_run=None, cycle=None, validate=None, replace=(), retry=None):
        rows = self.read()
        due = self.future(due)
        if replace:
            self.replacement_rows(rows, dispatch["project_id"], dispatch["tasks"], replace)
        dispatch = dict(dispatch)
        dispatch.pop("replace_schedules", None)
        for row in rows:
            if previous_run and row.get("previous_run") == previous_run:
                raise ValueError("该运行已预约续跑")
            if row["status"] in {"pending", "starting"} and row["dispatch"]["project_id"] == dispatch["project_id"]:
                if set(row["dispatch"]["tasks"]) & set(dispatch["tasks"]):
                    raise ValueError("任务已有预约")
        row = dict(id=uuid4().hex, dispatch=dispatch, due=due, snapshots=snapshots,
                   source=source, previous_run=previous_run, status="pending", results=[], cycle=cycle)
        if retry:
            row["retry"] = retry
        rows.append(row)
        if validate:
            validate(rows, row)
        self.save(rows)
        return row

    def cancel_auto(self, enabled_agents):
        rows = self.read()
        for row in rows:
            if row["source"] == "quota" and row["status"] == "pending" and row["dispatch"]["agent"] not in enabled_agents:
                row["status"] = "cancelled"
                row["results"].append({"reason": "自动续跑已关闭"})
        self.save(rows)

    def edit(self, identifier, *, due=None, remove=None, cancel=False, delete=False):
        rows = self.read()
        index = next((position for position, item in enumerate(rows) if item["id"] == identifier), None)
        if index is None:
            raise ValueError("找不到定时任务")
        row = rows[index]
        if delete:
            if row["status"] in {"pending", "starting"}:
                raise ValueError("请先取消定时后再删除")
            rows.pop(index)
            self.save(rows)
            return row
        if row["status"] not in {"pending", "missed"}:
            raise ValueError("预约已结束或正在启动")
        if due is not None:
            if row.get("cycle"):
                target = self.future(due)
                row["cycle"] = {**row["cycle"], "target": target}
                due = cycle_start(target, row["cycle"]["minutes"])
            row.update(due=self.future(due), status="pending")
        if remove is not None:
            if remove not in row["dispatch"]["tasks"]:
                raise ValueError("任务不在该定时包中")
            row["dispatch"]["tasks"] = [key for key in row["dispatch"]["tasks"] if key != remove]
            if not row["dispatch"]["tasks"]:
                row["status"] = "cancelled"
        if cancel:
            row["status"] = "cancelled"
        self.save(rows)
        return row

    def batch(self, targets, *, due=None, due_by_id=None, mode=None, cancel=False, delete=False, validate=None):
        """Apply reschedule, cancel/remove or delete to several reservations at once."""
        if not isinstance(targets, list) or not targets:
            raise ValueError("请选择定时任务")
        if sum(bool(flag) for flag in (due is not None or due_by_id is not None, cancel, delete)) != 1:
            raise ValueError("请选择一种定时任务操作")
        rows = self.read()
        by_id = {row["id"]: row for row in rows}
        new_due = self.future(due) if due is not None else None
        removed = set()
        if mode is None and new_due is not None:
            cycle_types = {bool(by_id.get(item.get("id") if isinstance(item, dict) else item, {}).get("cycle")) for item in targets}
            if len(cycle_types) > 1:
                raise ValueError("混选普通和倒推预约，请明确改期方式")
        for target in targets:
            if isinstance(target, dict):
                identifier, task_id = target.get("id"), target.get("task_id")
            else:
                identifier, task_id = target, None
            if not isinstance(identifier, str) or identifier not in by_id:
                raise ValueError("找不到定时任务")
            if identifier in removed:
                continue
            row = by_id[identifier]
            if delete:
                if row["status"] in {"pending", "starting"}:
                    raise ValueError("请先取消定时后再删除")
                removed.add(identifier)
                continue
            if row["status"] not in {"pending", "missed"}:
                raise ValueError("预约已结束或正在启动，无法修改")
            if cancel:
                if task_id is not None:
                    if task_id not in row["dispatch"]["tasks"]:
                        raise ValueError("任务不在该定时包中")
                    row["dispatch"]["tasks"] = [key for key in row["dispatch"]["tasks"] if key != task_id]
                    if not row["dispatch"]["tasks"]:
                        row["status"] = "cancelled"
                else:
                    row["status"] = "cancelled"
            elif new_due is not None or due_by_id is not None:
                if mode in {"fixed", "window"}:
                    row.update(due=self.future(due_by_id[identifier]) if due_by_id is not None else new_due, status="pending")
                    if row.get("cycle"):
                        row.update(cycle=None, source="manual")
                        row.pop("cycle_result", None)
                elif due_by_id is not None:
                    row.update(due=self.future(due_by_id[identifier]), status="pending")
                elif row.get("cycle"):
                    row["cycle"] = {**row["cycle"], "target": new_due}
                    row.update(due=self.future(cycle_start(new_due, row["cycle"]["minutes"])), status="pending")
                else:
                    row.update(due=new_due, status="pending")
        if removed:
            rows = [row for row in rows if row["id"] not in removed]
        if validate:
            validate(rows)
        self.save(rows)
        return rows

    def regroup(self, targets, *, destination=None, due=None, append=None, snapshots=None, validate=None):
        """Apply a proposed manual package change atomically."""
        rows = self.read()
        by_id = {row["id"]: row for row in rows}
        selected = {}
        for target in targets:
            row = by_id.get(target["id"])
            if not row or row["status"] not in {"pending", "missed"} or row["source"] != "manual" or row.get("cycle"):
                raise ValueError("预约不可重组")
            ids = set(row["dispatch"]["tasks"])
            chosen = {target["task_id"]} if target.get("task_id") else ids
            if not chosen <= ids:
                raise ValueError("任务不在该定时包中")
            selected.setdefault(row["id"], set()).update(chosen)
        target = by_id.get(destination) if destination else None
        if destination and (not target or target["status"] != "pending" or target["source"] not in {"manual", "cycle"} or (target.get("cycle") and selected)):
            raise ValueError("目标预约不可用")
        if target is None and not selected:
            raise ValueError("请选择定时任务")
        base = target or by_id[next(iter(selected))]
        keys = ("project_id", "stage", "agent")
        if any(any(by_id[key]["dispatch"][field] != base["dispatch"][field] for field in keys) for key in selected):
            raise ValueError("项目、阶段或 Agent 不兼容")
        if target and datetime.fromisoformat(target["due"]) <= self.clock():
            raise ValueError("目标预约已过期")
        if destination and destination in selected:
            raise ValueError("来源不能是目标")
        if target is None:
            if len(selected) != 1:
                raise ValueError("拆分时请选择一个来源包")
            target = dict(base, id=uuid4().hex, due=self.future(due), status="pending",
                          dispatch=dict(base["dispatch"], tasks=[]), snapshots={}, results=[])
            rows.append(target)
        for key, ids in selected.items():
            row = by_id[key]
            for task_id in row["dispatch"]["tasks"]:
                if task_id in ids:
                    target["dispatch"]["tasks"].append(task_id)
                    target["snapshots"][task_id] = row["snapshots"][task_id]
            row["dispatch"]["tasks"] = [task_id for task_id in row["dispatch"]["tasks"] if task_id not in ids]
            row["snapshots"] = {k: v for k, v in row["snapshots"].items() if k not in ids}
            if not row["dispatch"]["tasks"]:
                row["status"] = "cancelled"
        for task_id in append or []:
            if any(task_id in row["dispatch"]["tasks"] and row["status"] in {"pending", "starting"} and
                   row["dispatch"]["project_id"] == base["dispatch"]["project_id"] for row in rows):
                raise ValueError("任务已有预约")
            target["dispatch"]["tasks"].append(task_id)
            target["snapshots"][task_id] = snapshots[task_id]
        if validate:
            validate(rows, target)
        self.save(rows)
        return target

    def recover(self):
        rows = self.read()
        for row in rows:
            if row["status"] == "starting" or (row["status"] == "pending" and not row.get("retry") and datetime.fromisoformat(row["due"]) <= self.clock()):
                row["status"] = "missed"
                row["results"].append({"reason": "服务离线或启动中断，请检查运行记录后手动补跑"})
        self.save(rows)

    def scan(self, dispatch):
        rows = self.read()
        for candidate in list(rows):
            if candidate["status"] != "pending" or datetime.fromisoformat(candidate["due"]) > self.clock():
                continue
            # Re-read before claiming so another scan or a concurrent cancel cannot double-fire it.
            fresh = self.read()
            row = next((item for item in fresh if item["id"] == candidate["id"]), None)
            if not row or row["status"] != "pending" or datetime.fromisoformat(row["due"]) > self.clock():
                continue
            row.update(status="starting", actual=self.clock().isoformat())
            self.save(fresh)
            try:
                row["results"] = dispatch(row)
                if row["status"] == "starting":
                    row["status"] = "finished"
            except Exception as error:
                row["results"] = [{"reason": str(error)}]
                row["status"] = "failed"
            latest = self.read()
            for index, item in enumerate(latest):
                if item["id"] == row["id"]:
                    latest[index] = row
                    break
            else:
                latest.append(row)
            self.save(latest)


def reset_due(window, minutes):
    if not isinstance(minutes, int) or isinstance(minutes, bool) or minutes <= 0:
        raise ValueError("延迟须为正整数分钟")
    if not window.get("reset"):
        raise ValueError("无可靠重置时间，请改用固定时间")
    return (datetime.fromisoformat(window["reset"]) + timedelta(minutes=minutes)).isoformat()


def quota_recovery_due(quota, delay):
    if quota.get("status") != "ready":
        raise ValueError("额度快照不可用，请人工确认")
    exhausted = [window for window in quota["windows"] if window.get("remaining") == 0]
    if not exhausted or any(not window.get("reset") for window in exhausted):
        raise ValueError("无可靠额度恢复时间，请人工确认")
    return max((reset_due(window, delay) for window in exhausted), key=datetime.fromisoformat)


CYCLE_EPSILON_SECONDS = 60


def cycle_start(target, minutes):
    if type(minutes) is not int or isinstance(minutes, bool) or minutes <= 0:
        raise ValueError("请选择有效额度周期")
    try:
        value = datetime.fromisoformat(target)
    except (TypeError, ValueError):
        raise ValueError("目标重置时间格式不正确") from None
    if value.tzinfo is None:
        raise ValueError("目标重置时间须带时区")
    return (value - timedelta(minutes=minutes)).isoformat()


def check_cycle_window(quota, mode, minutes, target, *, prediction=False, now=None):
    if mode == "fixed":
        raise ValueError("该 Agent 额度窗口为固定周期，不能倒推首次调用，请使用普通定时")
    if mode != "first_use":
        raise ValueError("该 Agent 额度周期机制尚未核实（当前为未知），请先确认由首次调用启动周期，或使用普通定时")
    if quota.get("status") != "ready":
        reason = quota.get("reason") or "额度快照不可用"
        raise ValueError(f"无法核实当前额度窗口（{reason}），请使用普通定时")
    windows = [w for w in quota.get("windows", []) if w.get("window_minutes") == minutes]
    if len(windows) != 1:
        raise ValueError("该周期额度窗口不存在或无法唯一识别，请使用普通定时")
    window = windows[0]
    if window.get("reset"):
        reset = datetime.fromisoformat(window["reset"])
        if prediction or (now is not None and reset <= now):
            return window
        deviation = (reset - datetime.fromisoformat(target)).total_seconds() / 60
        raise ValueError(f"已有活跃周期：实际重置点 {reset.isoformat()}，较目标偏差 {deviation:+.1f} 分钟；无需重设周期，请使用普通定时")
    if window.get("remaining") != 100:
        raise ValueError("周期已启动或额度已有消耗，无法核实首次调用条件；请使用普通定时")
    return window


def predict_windows(quota, mode, minutes, target, rows, now):
    """Simulate calls in chronological order using half-open windows."""
    window = check_cycle_window(quota, mode, minutes, target, prediction=True)
    span = timedelta(minutes=minutes)

    def simulate(items):
        end = datetime.fromisoformat(window["reset"]) if window.get("reset") else None
        windows, conflicts = [], []
        if end and end > now:
            windows.append(dict(start=(end-span).isoformat(), end=end.isoformat(),
                                source="current", reservations=[]))
        else:
            end = None
        for row in sorted(items, key=lambda r: (datetime.fromisoformat(r["due"]), bool(r.get("cycle")), r["id"])):
            if row["status"] not in {"pending", "starting"}:
                continue
            due = datetime.fromisoformat(row["due"])
            if due < now:
                continue
            cycle = row.get("cycle")
            if end is not None and due < end:
                if cycle and cycle["minutes"] == minutes:
                    occupied = windows[-1]
                    overlap = (end-due).total_seconds()
                    conflicts.append(dict(id=row["id"], due=due.isoformat(),
                                          source=occupied["source"], start=occupied["start"],
                                          end=occupied["end"], reservations=list(occupied["reservations"]),
                                          reason=f"{row['id']} 首次调用 {due.isoformat()} 与 {occupied['source']} 窗口 "
                                                 f"[{occupied['start']}, {occupied['end']}) 冲突，重叠 {overlap:g} 秒"))
                windows[-1]["reservations"].append(row["id"])
                continue
            end = due + span
            windows.append(dict(start=due.isoformat(), end=end.isoformat(),
                                source="proposed" if row["id"] == "proposed" else "reservation",
                                reservations=[row["id"]]))
        return windows, conflicts

    windows, conflicts = simulate(rows)
    proposed = next((row for row in rows if row["id"] == "proposed"), None)
    if proposed and conflicts:
        existing = [row for row in rows if row is not proposed]
        occupied, existing_conflicts = simulate(existing)
        due = datetime.fromisoformat(proposed["due"])
        # Advance only to boundaries, rounding up to input precision.
        candidate = due
        suggestion = None
        if not existing_conflicts:
            for interval in occupied:
                end = datetime.fromisoformat(interval["end"])
                start = datetime.fromisoformat(interval["start"])
                if candidate < end and candidate + span > start:
                    candidate = end
                    if candidate.second or candidate.microsecond:
                        candidate = candidate.replace(second=0, microsecond=0) + timedelta(minutes=1)
            if candidate > due and not simulate(existing + [dict(proposed, due=candidate.isoformat())])[1]:
                suggestion = candidate
        for conflict in conflicts:
            if suggestion:
                conflict.update(next_due=suggestion.isoformat(), next_target=(suggestion+span).isoformat())
            else:
                conflict["suggestion_reason"] = "无法为拟议调用找到不影响既有预约的时间"
        if not any(w["source"] == "proposed" for w in windows):
            windows.append(dict(start=due.isoformat(), end=(due+span).isoformat(),
                                source="proposed", reservations=["proposed"]))
    return {"windows": windows, "conflicts": conflicts}


def cycle_result(quota, cycle):
    windows = [w for w in quota.get("windows", []) if w.get("window_minutes") == cycle.get("minutes")]
    if quota.get("status") != "ready" or len(windows) != 1 or not windows[0].get("reset"):
        reason = quota.get("reason") or "调用后额度快照未给出新的周期重置点"
        return {"status": "unverified", "reason": reason}
    reset = datetime.fromisoformat(windows[0]["reset"])
    delta = (reset - datetime.fromisoformat(cycle["target"])).total_seconds()
    matched = abs(delta) <= CYCLE_EPSILON_SECONDS
    return {"status": "matched" if matched else "deviated",
            "actual_reset": reset.isoformat(), "deviation_seconds": delta,
            "reason": "实际重置点与目标吻合" if matched else "实际重置点与目标偏离"}


def retry_due(policy, now, due=None):
    """Return the next eligible attempt time, with an exclusive deadline."""
    if policy["mode"] == "count" and policy["attempt"] > policy["count"]:
        raise ValueError("已达到续跑次数上限")
    due = due or now + timedelta(minutes=policy["interval"])
    if policy["mode"] == "deadline" and due >= datetime.fromisoformat(policy["deadline"]):
        raise ValueError("已达到续跑截止时间")
    return due.isoformat()
