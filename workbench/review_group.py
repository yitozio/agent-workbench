"""组合审核: several delivered tasks merged into one temporary ``review/<YYMMDD-HHMM>`` branch.

The main checkout switches to that branch so the person sees every change at once.
「一起通过」 merges the branch into the integration branch and cleans up each task branch
the same way a single 审核通过 does; 「一起结束」 restores the checkout and deletes the
temporary branch. The branch stays local and is never pushed.
"""

from datetime import datetime
from pathlib import Path

from core.models import CHINA
from workbench import review
from workbench import tasks as T
from workbench.review import MergeConflict, git, head_branch, require_clean, resolve_commit


def ordered(selected):
    """Dependencies inside the selection first, otherwise by task id."""
    by_id = {task["id"]: task for task in selected}
    result, seen = [], set()

    def visit(identifier, path=()):
        if identifier in seen or identifier in path:
            return
        for dependency in T.dependency_ids(by_id[identifier]["depends"]):
            if dependency in by_id:
                visit(dependency, path + (identifier,))
        seen.add(identifier)
        result.append(by_id[identifier])

    for identifier in sorted(by_id):
        visit(identifier)
    return result


def group_branch(repo):
    base = "review/" + datetime.now(CHINA).strftime("%y%m%d-%H%M")
    name, number = base, 2
    while review.branch_exists(repo, name):
        name, number = f"{base}-{number}", number + 1
    return name


def reviewing_in(project, repo):
    for other in T.list_tasks(project):
        delivery = other["review_delivery"]
        if (other["status"] == "reviewing" and delivery and other["review_base"]
                and Path(delivery["repository"]).resolve() == repo):
            return other
    return None


def busy_message(other):
    if other["review_group"]:
        return f"{other['review_group']} 正在组合审核（含 {other['id']}），请先结束当前审核"
    return f"{other['id']} 正在审核，请先结束当前审核"


def restore(repo, original):
    branch, _, commit = original.rpartition("@")
    args = ("--detach", commit) if branch == "detached" else ("--", branch)
    git(repo, "switch", *args, mutate=True)


def drop_group_branch(repo, name):
    # The temporary branch only holds merges of task branches that still exist, so it is
    # deleted even though it was never merged (「一起结束」).
    if review.branch_exists(repo, name) and name.startswith("review/"):
        git(repo, "branch", "-D", "--", name, mutate=True, check=False)


def update_task(project, identifier, change):
    path = T.task_path(project, identifier)
    text = path.read_text(encoding="utf-8-sig")
    text = T.set_field(change(text), "updated", T.stamp())
    T.write_atomic(path, text)
    return T.read_task(path)


def open_summary(tasks):
    """A stand-in task for the review launcher: open items of every task in the group."""
    summary = "\n".join(task["sections"].get("执行总结", "") for task in tasks)
    return {"id": tasks[0]["review_group"] or tasks[0]["id"], "sections": {"执行总结": summary}}


def start_group(project, identifiers, schedule=None):
    identifiers = list(dict.fromkeys(identifiers))
    if len(identifiers) < 2:
        raise ValueError("组合审核至少选择两个任务")
    selected = []
    for identifier in identifiers:
        task = T.read_task(T.task_path(project, identifier))
        if not task or task["archived"] or task["status"] != "review" or not task["review_delivery"]:
            raise ValueError(f"{identifier} 不是有交付记录的待审核任务，不能组合审核")
        selected.append(task)
    repos = {review.review_repository(project, task["review_delivery"]) for task in selected}
    if len(repos) != 1:
        raise ValueError("组合审核的任务必须交付在同一个仓库")
    repo = repos.pop()
    if other := reviewing_in(project, repo):
        raise ValueError(busy_message(other))
    require_clean(repo, "请先处理主目录中已跟踪文件的修改")
    selected = ordered(selected)
    for task in selected:
        try:
            review.verify_delivery(repo, task["review_delivery"])
        except ValueError as error:
            raise ValueError(f"{task['id']}：{error}") from error
    current = head_branch(repo)
    main = review.integration_branch(repo, selected[0]["review_delivery"], T.merge_target(project), current)
    original = f"{current}@{resolve_commit(repo, 'HEAD')}"
    name = group_branch(repo)
    git(repo, "switch", "-c", name, "refs/heads/" + main, mutate=True)
    merged, skipped = [], []
    try:
        for task in selected:
            # Rebase the delivery onto the group branch (detached, the task branch is untouched),
            # then add it as one squashed commit: the group branch stays linear.
            group_head = resolve_commit(repo, "HEAD")
            git(repo, "switch", "--detach", resolve_commit(repo, task["review_delivery"]["commit"]), mutate=True)
            try:
                review.rebase_keeping_progress(repo, "refs/heads/" + name, main)
            except MergeConflict as conflict:
                skipped.append((task, conflict.files))
                git(repo, "switch", "--", name, mutate=True)
                continue
            rebased = resolve_commit(repo, "HEAD")
            git(repo, "switch", "--", name, mutate=True)
            review.squash_commit(repo, rebased, review.squash_message(repo, task, group_head, rebased))
            merged.append(task)
    except Exception:
        if review.rebase_in_progress(repo):
            git(repo, "rebase", "--abort", mutate=True, check=False)
        restore(repo, original)
        drop_group_branch(repo, name)
        raise
    skipped_text = "；".join(f"{task['id']}（冲突文件 {'、'.join(files)}）" for task, files in skipped)
    if not merged:
        restore(repo, original)
        drop_group_branch(repo, name)
        raise ValueError("没有可以组合的任务，跳过 " + skipped_text)
    now = T.stamp()
    members = "、".join(task["id"] for task in merged)
    saved = []
    for task in merged:
        def start(text):
            for key, value in (("status", "reviewing"), ("review_base", original),
                               ("review_group", name), ("review_conflict", "")):
                text = T.set_field(text, key, value)
            return T.append_section(text, "执行记录", f"- {now} 组合审核 {name}，同组：{members}")
        saved.append(update_task(project, task["id"], start))
    for task, files in skipped:
        update_task(project, task["id"],
                    lambda text, files=files: T.set_field(text, "review_conflict", f"{main}: " + ", ".join(files)))
    message = f"已组合 {len(merged)} 个到 {name}"
    if skipped:
        message += "，跳过 " + skipped_text
    if schedule is not None:
        review.after_review_switch(project, open_summary(saved), "start", schedule)
    return {"group": name, "branch": main, "merged": [task["id"] for task in merged],
            "skipped": [{"id": task["id"], "files": files} for task, files in skipped], "message": message}


def finish_group(project, task, action, feedback="", schedule=None):
    """「一起通过」(accept)、「一起结束」(stop_review) or 退回 one member (reject)."""
    name = task["review_group"]
    members = [other for other in T.list_tasks(project)
               if other["review_group"] == name and other["status"] == "reviewing"]
    repo = review.review_repository(project, task["review_delivery"])
    require_clean(repo, "审核期间改动了这些文件，切回会失败或丢失")
    if head_branch(repo) != name:
        raise ValueError(f"主目录已离开组合审核分支 {name}，请先切回")
    original = task["review_base"]
    original_branch = original.rpartition("@")[0]
    now = T.stamp()
    if action == "accept":
        main = review.integration_branch(repo, members[0]["review_delivery"], T.merge_target(project),
                                         original_branch)
        before = resolve_commit(repo, "refs/heads/" + main)
        rebased = not review.is_ancestor(repo, before, "refs/heads/" + name)
        if rebased:
            # The integration branch moved: replay the group's commits on top (no merge commit).
            review.rebase_keeping_progress(repo, "refs/heads/" + main, main)
        git(repo, "switch", "--", main, mutate=True)
        git(repo, "merge", "--ff-only", "refs/heads/" + name, mutate=True)
        merged = review.short(repo, "HEAD")
        landed = {}
        for line in git(repo, "log", "--format=%H%x09%s", f"{before}..HEAD").stdout.splitlines():
            commit, _, subject = line.partition("\t")
            for member in members:
                if f" {member['id']} " in f" {subject} ":
                    landed.setdefault(member["id"], commit)
        warnings = []
        for member in members:
            delivery = member["review_delivery"]
            commit = landed.get(member["id"], "")
            records = [f"合并：{main} {review.short(repo, commit) if commit else merged}"
                       f"（工作台，组合审核 {name}，rebase 后压缩为 1 个提交）"]
            # Its squashed commit is on the integration branch, so the task branch may go.
            removed, warned = review.remove_task_branch(repo, delivery["branch"],
                                                        resolve_commit(repo, delivery["commit"]),
                                                        squashed=bool(commit))
            warnings += warned

            def accept(text, records=records + removed):
                for key, value in (("status", "done"), ("review_base", ""), ("review_group", ""),
                                   ("completed", now)):
                    text = T.set_field(text, key, value)
                for record in records:
                    text = T.append_section(text, "执行记录", "- " + record)
                return text
            update_task(project, member["id"], accept)
        if git(repo, "branch", "-d", "--", name, mutate=True, check=False).returncode:
            warnings.append(f"已保留临时分支 {name}")
        saved = T.read_task(T.task_path(project, task["id"]))
        saved["review_message"] = (f"已一起通过 {len(members)} 个任务，合并到 {main}，提交 {merged}"
                                   + ("（先 rebase 到最新的 " + main + "）" if rebased else "（快进）"))
        if warnings:
            saved["review_warning"] = "；".join(warnings)
        if schedule is not None:
            review.after_review_switch(project, saved, "accept", schedule)
        return saved
    restore(repo, original)
    drop_group_branch(repo, name)
    for member in members:
        def stop(text):
            for key, value in (("status", "review"), ("review_base", ""), ("review_group", "")):
                text = T.set_field(text, key, value)
            return T.append_section(text, "执行记录", f"- {now} 结束组合审核 {name}")
        update_task(project, member["id"], stop)
    if action == "reject":
        # Now an ordinary 待审核 task: the usual 退回 writes the feedback and returned_from.
        saved = T.change_status(project, task["id"], "reject", feedback)
        others = [member["id"] for member in members if member["id"] != task["id"]]
        if others:
            saved["review_message"] = "、".join(others) + " 已回到待审核，可以重新组合审核"
    else:
        saved = T.read_task(T.task_path(project, task["id"]))
        saved["review_message"] = f"已结束组合审核 {name}，{len(members)} 个任务回到待审核"
    if schedule is not None:
        review.after_review_switch(project, saved, "stop", schedule)
    return saved
