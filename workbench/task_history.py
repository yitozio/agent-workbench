"""Combine task-card evidence into a chronological view without rewriting the card."""
import json
import re
from datetime import datetime
from textwrap import dedent

from core.models import CHINA

HISTORY_SECTION = "状态变更"
ACTION_LABELS = {
    "approve": "批准", "withdraw": "撤回批准", "plan": "派发规划", "unplan": "撤回规划",
    "register": "登记派发状态", "deliver": "交付 AI", "dispatch": "派发执行", "redispatch": "重新派发", "halt": "中止执行", "undispatch": "撤回派发",
    "accept": "审核通过", "mark_review": "标为待审核", "mark_done": "标为已完成",
    "reject": "退回重新规划", "unreject": "撤销退回", "close": "放弃", "reopen": "重新打开",
    "archive": "存档", "unarchive": "取消存档",
}
STAMP = r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?"
LEADING_STAMP = re.compile(rf"^(?:[-*+] +)?(?:时间[：:]\s*)?({STAMP})(?=$|[\s（(：:·])", re.M)
TRANSITION = re.compile(rf"^- ({STAMP}) · 工作台 · ([a-z_]+) · ([\w-]+) → ([\w-]+)$")
ARCHIVED_BLOCK = re.compile(r"原阻塞说明[：:]\s*\n(?P<block>[\s\S]+)$")
ACTOR = re.compile(r"(?:[（(]|\s|^)(?:操作者|执行者|规划者)[：:]\s*([^）)\n]+)")


def operation_line(at, action, previous, status):
    return f"- {at} · 工作台 · {action} · {previous} → {status}"


def date_order(at):
    if not at or not re.fullmatch(STAMP, at):
        return None
    try:
        instant = datetime.fromisoformat(at)
        return (instant if instant.tzinfo else instant.replace(tzinfo=CHINA)).timestamp()
    except (ValueError, OverflowError):
        return None


def records(text):
    """Split top-level bullets while retaining continuation lines, images and fences."""
    lines = []
    fence = None
    for line in text.strip("\n").splitlines():
        marker = re.match(r"^ {0,3}([\x60~])\1{2,}", line)
        if not fence and re.match(r"^[-*+] +", line) and any(item.strip() for item in lines):
            yield "\n".join(lines).rstrip()
            lines = []
        lines.append(line)
        if marker:
            token = marker[0].strip()
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence) and not line[marker.end():].strip():
                fence = None
    if any(line.strip() for line in lines):
        yield "\n".join(lines).rstrip()


def timeline(meta, sections, statuses):
    dated, undated = [], []
    status_labels = {**statuses, "archived": "已存档"}
    transitions = []
    recoveries = set()

    def add(title, source, at="", text="", actor=""):
        event = {"title": title, "source": source, "time": at, "actor": actor, "text": text}
        order = date_order(at)
        if order is None:
            event["time"] = ""
            undated.append(event)
        else:
            dated.append((order, len(dated), event))

    def block(text):
        match = LEADING_STAMP.search(text)
        actor = ACTOR.search(text)
        add("进入阻塞", "阻塞记录", match[1] if match else "", text, actor[1].strip() if actor else "")

    for raw in records(sections.get(HISTORY_SECTION, "")):
        match = TRANSITION.fullmatch(raw)
        if not match:
            add("状态记录", "状态变更", text=raw)
            continue
        at, action, before, after = match.groups()
        result = f"{status_labels.get(before, before)} → {status_labels.get(after, after)}"
        title = f"{ACTION_LABELS.get(action, action)} · {result}"
        add(title, "工作台", at)
        order = date_order(at)
        transitions.append((action, order))
        if before == "blocked" and after != "blocked":
            recoveries.add(order)

    for source in ("执行记录", "审核意见"):
        for raw in records(sections.get(source, "")):
            first = raw.splitlines()[0]
            match = LEADING_STAMP.match(first)
            actor = ACTOR.search(first)
            at = match[1] if match else ""
            restored = ARCHIVED_BLOCK.search(raw) if "已解除阻塞" in first else None
            if restored:
                block(dedent(restored["block"]))
                if date_order(at) in recoveries:
                    continue
                raw = raw[:restored.start()].rstrip("， \n")
            title = first[match.end():].lstrip(" （：:·-") if match else first.lstrip("-*+ ")
            add(title[:100] or source, source, at, raw, actor[1].strip() if actor else "")

    if meta.get("status") == "blocked" and (current := sections.get("阻塞")):
        block(current)

    for field, label, actions in (
        ("created", "创建任务", ()),
        ("dispatched", "任务卡记载的派发时间", ("plan", "dispatch", "redispatch")),
        ("completed", "任务卡记载的完成时间", ("accept", "mark_done")),
        ("updated", "任务卡更新时间", ()),
    ):
        at = meta.get(field, "")
        order = date_order(at)
        if order is None or (field == "updated" and any(item[0] == order for item in dated)):
            continue
        if any((action, order) in transitions for action in actions):
            continue
        add(label, "任务卡", at)

    dated.sort(key=lambda item: (item[0], item[2]["source"] != "任务卡", item[1]), reverse=True)
    return {"dated": [item[2] for item in dated], "undated": undated}

ROUND_SECTION = "轮次归档"
ROUND_FIELDS = ("目标", "完成标准", "说明", "执行总结", "执行记录", "阻塞")


def round_snapshot(at, feedback, sections):
    return "- " + json.dumps({"time": at, "feedback": feedback,
                             "fields": {key: sections.get(key, "") for key in ROUND_FIELDS}}, ensure_ascii=False)


ROUND_HEADING = re.compile(rf"(?m)^## {ROUND_SECTION}[ \t]*\r?\n")
NEXT_HEADING = re.compile(r"(?m)^## ")


def sync_round_snapshot_feedback(raw, target_time, new_feedback, newline="\n"):
    """Update or clear ``feedback`` in ``## 轮次归档`` snapshots matching ``target_time``."""
    target_order = date_order(target_time)
    if not target_time and target_order is None:
        return raw
    heading = ROUND_HEADING.search(raw)
    if not heading:
        return raw
    start = heading.end()
    next_match = NEXT_HEADING.search(raw, start)
    end = next_match.start() if next_match else len(raw)
    body = raw[start:end]
    lines = body.splitlines(keepends=True)
    changed = False
    out = []
    for line in lines:
        stripped = line.rstrip("\r\n")
        line_ending = line[len(stripped):]
        if stripped.startswith("- {"):
            try:
                item = json.loads(stripped[2:])
            except ValueError:
                out.append(line)
                continue
            item_time = item.get("time", "") if isinstance(item, dict) else ""
            if isinstance(item, dict) and (
                item_time == target_time
                or (target_order is not None and date_order(item_time) == target_order)
            ):
                item["feedback"] = new_feedback
                out.append("- " + json.dumps(item, ensure_ascii=False) + (line_ending or ""))
                changed = True
                continue
        out.append(line)
    if not changed:
        return raw
    return raw[:start] + "".join(out) + raw[end:]


def note_parts(notes):
    marker = re.compile(r"(?m)^### (用户原话|规划回应)[ \t]*$")
    headings = list(marker.finditer(notes))
    parts = {"说明": notes[:headings[0].start()].strip() if headings else notes.strip()}
    for index, heading in enumerate(headings):
        end = headings[index + 1].start() if index + 1 < len(headings) else len(notes)
        value = notes[heading.end():end].strip()
        if value or heading[1] == "用户原话":
            parts[heading[1]] = "\n\n".join(filter(None, (parts.get(heading[1]), value)))
    return parts


def same_request(left, right):
    return bool(left and right) and " ".join(left.split()) == " ".join(right.split())


def legacy_return(sections, original, snapshots):
    """Recover an older return only when its feedback matches the quoted request."""
    cutoff = date_order(snapshots[0]["time"]) if snapshots else None
    returns = []
    for raw in records(sections.get("审核意见", "")):
        entry = re.match(rf"^- ({STAMP})（[^）]+ → 待规划）：([\s\S]+)$", raw)
        undo = re.match(rf"^- ({STAMP})（待规划 → [^）]+）：撤销退回$", raw)
        if undo and returns and (order := date_order(undo[1])) is not None and (cutoff is None or order < cutoff):
            returns.pop()
        if entry:
            stamp, body = entry.groups()
            order = date_order(stamp)
            if order is not None and (cutoff is None or order < cutoff):
                returns.append((stamp, re.sub(r"\n  ", "\n", body)))
    for stamp, body in reversed(returns):
        if same_request(original, body):
            return {"time": stamp, "feedback": body, "fields": {}}
    return None


def round_history(meta, sections):
    snapshots = []
    for line in sections.get(ROUND_SECTION, "").splitlines():
        if line == "- 撤销最近退回":
            if snapshots:
                snapshots.pop()
            continue
        try:
            item = json.loads(line.removeprefix("- "))
            if isinstance(item, dict) and isinstance(item.get("fields"), dict):
                snapshots.append(item)
        except ValueError:
            continue
    rounds = []
    first_fields = snapshots[0]["fields"] if snapshots else sections
    first_request = note_parts(first_fields.get("说明", "")).get("用户原话", "")
    if legacy := legacy_return(sections, first_request, snapshots):
        snapshots.insert(0, legacy)
    transitions = []
    for raw in records(sections.get(HISTORY_SECTION, "")):
        if match := TRANSITION.fullmatch(raw):
            at, action, before, after = match.groups()
            order = date_order(at)
            if order is not None:
                transitions.append((order, len(transitions), at, action, before, after))
    transitions.sort(key=lambda item: (item[0], item[1]))

    def in_window(order, start, end, exclude_reject_at_end=True):
        if start is not None and order < start:
            return False
        if end is not None and (order > end if not exclude_reject_at_end else order >= end):
            return False
        return True

    def extract_stamp_actor(text):
        if not text:
            return "", ""
        stamp_match = LEADING_STAMP.search(text)
        actor_match = ACTOR.search(text)
        return (stamp_match[1] if stamp_match else ""), (actor_match[1].strip() if actor_match else "")

    total_rounds = len(snapshots) + 1
    previous = None
    for index, current in enumerate([*(item["fields"] for item in snapshots), sections]):
        def changed(key):
            value = current.get(key, "")
            old = previous.get(key, "") if previous else ""
            if key == "执行记录" and old and value.startswith(old + "\n"):
                return value[len(old):].strip()
            return value if value != old else ""

        notes = note_parts(current.get("说明", ""))
        earlier = note_parts(previous.get("说明", "")) if previous else {}
        plan_text = notes.get("规划回应", "")
        if same_request(plan_text, earlier.get("规划回应", "")):
            plan_text = ""
        original = notes.get("用户原话", notes.get("说明", ""))
        earlier_original = earlier.get("用户原话", earlier.get("说明", ""))
        requirement_changed = index > 0 and original != earlier_original
        request = snapshots[index - 1]["feedback"] if index else original
        background = notes.get("说明", "") if "用户原话" in notes else ""
        if same_request(background, earlier.get("说明", "")) or any(
                same_request(background, item["feedback"]) for item in snapshots):
            background = ""
        goal = changed("目标")
        criteria = changed("完成标准")
        result = changed("执行总结")
        raw_exec = changed("执行记录")
        exec_items = [item for item in records(raw_exec) if "已解除阻塞" not in item.splitlines()[0]]
        block_text = changed("阻塞")

        win_start = date_order(snapshots[index - 1]["time"]) if index else None
        win_end = date_order(snapshots[index]["time"]) if index < len(snapshots) else None
        win_trans = [t for t in transitions if in_window(t[0], win_start, win_end, exclude_reject_at_end=True)]

        # plan_time: when planning finished (approve) or started (plan) in this round
        plan_time = ""
        if plan_text or goal or criteria:
            approve_ts = [t for t in win_trans if t[3] == "approve"]
            plan_ts = [t for t in win_trans if t[3] == "plan"]
            if approve_ts:
                plan_time = approve_ts[0][2]
            elif plan_ts:
                plan_time = plan_ts[0][2]

        # block_time & block_actor
        block_time, block_actor = "", ""
        if block_text:
            block_time, block_actor = extract_stamp_actor(block_text)
            if not block_time:
                for item in records(raw_exec):
                    if "已解除阻塞" in item.splitlines()[0] and (restored := ARCHIVED_BLOCK.search(item)):
                        bt, ba = extract_stamp_actor(dedent(restored["block"]))
                        if bt:
                            block_time = bt
                        if not block_actor and ba:
                            block_actor = ba
                if not block_time:
                    blocked_ts = [t for t in win_trans if t[5] == "blocked"]
                    if blocked_ts:
                        block_time = blocked_ts[-1][2]
        elif total_rounds > 1 and index == len(snapshots) and meta.get("status") == "blocked":
            pass

        # exec_time: latest execution timestamp from records or completion/block transitions
        exec_time = ""
        if result or exec_items or block_text:
            candidates = []
            for item in exec_items:
                first = item.splitlines()[0]
                if m := LEADING_STAMP.match(first):
                    if (order := date_order(m[1])) is not None:
                        candidates.append((order, 2, m[1]))
            for t in win_trans:
                if t[3] in ("accept", "mark_review", "mark_done"):
                    candidates.append((t[0], 3, t[2]))
                elif t[3] in ("halt", "redispatch"):
                    candidates.append((t[0], 1, t[2]))
            if block_time and (order := date_order(block_time)) is not None:
                candidates.append((order, 1, block_time))
            if not candidates:
                for t in win_trans:
                    if t[3] == "dispatch":
                        candidates.append((t[0], 0, t[2]))
            if candidates:
                candidates.sort(key=lambda c: (c[0], c[1]))
                exec_time = candidates[-1][2]

        rounds.append({
            "index": index + 1,
            "time": snapshots[index - 1]["time"] if index else meta.get("created", ""),
            "request": request,
            "requirement_changed": requirement_changed,
            "requirement": original if requirement_changed else "",
            "background": background,
            "goal": goal,
            "criteria": criteria,
            "plan": plan_text,
            "plan_time": plan_time,
            "result": result,
            "execution": "\n".join(exec_items),
            "exec_time": exec_time,
            "block": block_text,
            "block_time": block_time,
            "block_actor": block_actor,
        })
        previous = current
    return list(reversed(rounds))


def attach_feedback_to_rounds(rounds, feedback_items):
    """Assign each feedback entry to its owning round and deduplicate return-request entries.

    Round >= 2 matches its initiating feedback entry by exact timestamp first (preferring
    return/reopen prefixes) so editing the feedback body later never splits it into two boxes;
    exact-text matching is used as a fallback when timestamps don't match.
    """
    if not rounds:
        return rounds
    chronological = list(reversed(rounds))
    for r in chronological:
        r["request_entry"] = None
        r["feedback_entries"] = []

    windows = []
    for idx, r in enumerate(chronological):
        start = date_order(r.get("time", ""))
        end = date_order(chronological[idx + 1].get("time", "")) if idx + 1 < len(chronological) else None
        windows.append((start, end))

    parsed = []
    for entry in feedback_items or []:
        prefix = entry.get("prefix", "")
        text = entry.get("text", "")
        stamp_match = LEADING_STAMP.match(prefix)
        entry_order = date_order(stamp_match[1]) if stamp_match else None
        is_return_prefix = "→ 待规划" in prefix or "重新打开" in prefix
        parsed.append((entry, entry_order, is_return_prefix, text))

    used = set()
    # Pass 1: exact timestamp match to round start (even if body was subsequently edited)
    for r in chronological:
        if r.get("index", 0) <= 1:
            continue
        r_order = date_order(r.get("time", ""))
        if r_order is None:
            continue
        best_i, best_score = None, -1
        for i, (entry, entry_order, is_return_prefix, text) in enumerate(parsed):
            if i in used or entry_order != r_order:
                continue
            score = 2 if is_return_prefix else 1
            if same_request(text, r.get("request", "")):
                score += 1
            if score > best_score:
                best_i, best_score = i, score
        if best_i is not None:
            used.add(best_i)
            entry = parsed[best_i][0]
            r["request_entry"] = entry
            # Always display the latest edited feedback body instead of the stale snapshot text.
            r["request"] = entry.get("text", "")

    # Pass 2: fallback exact text match for legacy rounds without matching timestamp
    for r in chronological:
        if r.get("index", 0) <= 1 or r["request_entry"] is not None:
            continue
        for i, (entry, _order, _is_ret, text) in enumerate(parsed):
            if i in used:
                continue
            if same_request(text, r.get("request", "")):
                used.add(i)
                r["request_entry"] = entry
                break

    # Pass 3: assign remaining entries to the round covering their timestamp
    for i, (entry, entry_order, _is_ret, _text) in enumerate(parsed):
        if i in used:
            continue
        target = chronological[-1]
        if entry_order is not None:
            for idx, r in enumerate(chronological):
                start, end = windows[idx]
                if (start is None or entry_order >= start) and (end is None or entry_order < end):
                    target = r
                    break
        target["feedback_entries"].append(entry)

    return rounds
