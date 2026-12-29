# T261227-17 CLI 运行状态诊断

## 结论与操作建议

任务卡状态代表交付阶段，CLI 运行状态代表对应派发的进程和工作台观察结果。写完任务卡后仍可能有回读、最终回复、日志收尾、同批其他任务等工作。待确认或待审核后短暂显示 CLI 运行中属于正常时序，无须修改卡片、杀进程或重启工作台。

可以在待确认时阅读规划并批准，在待审核时阅读交付并审核。若要立即开始执行、退回重派或编辑旧执行者可能继续写的文件，建议先在运行记录确认旧运行已结束，或核实旧运行只剩回复/只读收尾。同批仍有其他任务时，不必等整批退出才能审核已交付的卡，但应避免中止整个批次。系统现有派发检查允许离开原阶段的任务重新派发；这项许可并不能阻止旧 Agent 自行写文件。

本次不改业务代码。建议优先修复已证实的旧规划结果误判，随后优化提示：显示「已交付 · CLI 收尾中」及仍未交付的任务数，并保留实际运行状态。不要因卡片已交付就自动终止进程，也不要把静默时长直接当作卡死。

## 真实现场 T261227-16

所有时间均为北京时间（数据库 UTC 加 8 小时）。只读查询当前工作台数据目录 `data/agent-cli.sqlite3` 的 `cli_runs`，对照同目录 `cli-runs/<运行ID>.raw`、`.log` 及主目录任务卡。未中止或修改现场进程。

| 运行 ID / PID | 阶段 | 时间线 | 结果 |
| --- | --- | --- | --- |
| `2bad17f47f274062ba9f3ae5baddb292` / 24168 | 规划 | 18:34:37 启动；raw 最后写入 18:36:14.135，包含成功写卡并回读 `draft` 的工具调用及 `turn.completed`；18:36:27 执行派发；18:36:38.241 日志写入 `[error] CLI 已退出：T261227-16 未交付（queued）` | 18:36:38 记录 failed，exit_code=0 |
| `0f4ad9a384a74fb9b7b8e20c752feb86` / 7824 | 执行 | 18:36:27 启动；18:43:10.844 卡片 review；18:43:15.657 最终日志 `[completed]`；18:43:36 记录结束 | completed，exit_code=NULL（未取得数字退出码） |

任务卡历史显示 18:36:27.255 批准、18:36:27.826 派发。两个运行记录约有 11 秒重叠，截图中的两组是不同运行。旧规划 raw 在新执行启动前已停止写入，之后的旧日志末行是工作台核验错误。没有发现旧规划在新执行启动后继续写任务卡或文件的工具记录；不能排除未被 CLI 日志捕获的写入。截图本身没有连续页面刷新、精确写卡时刻及 OS 退出时刻，无法还原原现场每一帧。执行 run 已在本次调查期间正常收敛为 completed，并保留交付卡 review，数字退出码缺失不应补猜。

发现实际误判：旧规划的 `reconcile_cli_cards` 只接受 draft/blocked，看到更新派发的 queued 会报告未交付；恢复写入有 dispatched 比对，因此没有把新 queued 恢复为 todo。旧规划明明返回成功却记 failed，值得单独修复历史结果归属。应引入本次派发的交付证据（状态转换记录/交付快照及本次 dispatched），判断后续流转；缺少证据时标明待核实，保留新任务状态，避免仅凭新状态断言旧成功。

## 隔离复现与证据

使用临时目录 `T261227-17-ba133omn` 下的独立 RunStore、SQLite、卡片及 Python 子进程。调用当前 `raw_lines/observe/watch`，子进程先写卡、输出 `turn.completed`、静默两秒，执行批次再写第二张卡后退出。真实 CLI 服务和真实任务卡未参与模拟。日志文件为临时目录的 `cli-runs/plan-fixture.raw/.log`、`exec-batch.raw/.log`，数据库为 `agent-cli.sqlite3`。下表保留控制台采样时间，写卡与最后输出均发生在首次采样之前，精确时刻未单独记录。

| 运行 ID | 采样时间 | 卡片状态 | PID / 最后显示 / 记录 |
| --- | --- | --- | --- |
| plan-fixture | 18:43:12.068 | T261227-81 draft | 存活 / `[completed]` / running |
| plan-fixture | 18:43:13.517 | draft | 已退出 / `[completed]` / running |
| plan-fixture | 18:43:13.572 | draft | 已退出 / `[completed]` / completed，移出 active |
| exec-batch | 18:43:14.188 | T261227-82 review，T261227-83 in-progress | 存活 / `[completed]` / running |
| exec-batch | 18:43:15.636 | 两卡 review | 已退出 / `[completed]` / running |
| exec-batch | 18:43:15.706 | 两卡 review | 已退出 / `[completed]` / completed，移出 active |
| dead-fixture | 18:43:15.719 | 无卡，模拟未被 watcher 管理的已消失 PID | active 查询自动改 unknown，原因「CLI 进程已退出或不在运行，结果未确认（已自动收敛）」 |

隔离进程验证通过：两种正常退出均有短暂的记录滞后；静默且卡片完成期间 PID 仍存活；批次第一张卡离开阶段后 `check_busy` 允许后续派发，第二张仍被锁定；未管理的死 PID 收敛为 unknown 而非伪造 completed。

使用隔离 Uvicorn + Headless Edge，复用 `tests/agent_stats_browser.cjs` 的 CDP 驱动，拦截 `/agent-stats` 的返回值为上述阶段样例，不替换页面轮询或渲染代码。记录真实页面 DOM 计数和请求时间（与子进程试验独立，非同一时钟联测）。

| 页面模拟阶段 / ID | 样例切换 | GET 采样 | DOM 计数（规,执） |
| --- | --- | --- | --- |
| planning draft / plan-fixture | 初始 | 18:44:15.892 | 18:44:15.936 `1,0` |
| execution review + in-progress / exec-batch | 18:44:15.938 | 18:44:20.898、21.033 | 18:44:21.102 `0,1` |
| finished / exec-batch | 18:44:21.104 | 18:44:25.899 | 18:44:26.062 `0,0` |

浏览器验证通过，约 5 秒刷新，计数是 CLI 运行数。批量派发两张卡在一个运行中，显示执 1；API 的 `active_task_total` 是跨运行去重任务数，`planning/execution` 是分阶段去重任务数，`process_count` 为运行记录个数（包含 unknown）。同一卡跨两阶段可分别计入两组。应将运行数、涉及任务数、仍未交付数分别呈现。

## 现有机制和排查步骤

- `workbench/agent_dispatch.py`：`raw_lines` 每约 50ms 检查进程和 raw，`observe` 记录 turn 结果但继续读到进程退出，再 `wait()`；`watch` 核对交付并 `finish` 更新 SQLite。完成消息并不意味着 PID 已退出。收尾期间进程已退出但记录仍 running 是正常短窗口。
- `active_runs/recent/has_running` 调用 `converge_stale_running`，未被 watcher/processes 管理的记录在 PID 已消失或身份不匹配后变 unknown。受管理运行由 watcher 收尾；缺 PID 的旧行在查询时跳过，启动 `resume` 对不可续接的旧运行转 unknown。不可依据 PID 数字单独判断，需对照进程身份，防止 PID 复用。
- `web/static/agent-stats.js` 的 `classifyAgentActiveRun` 按 stage 与 result 分组；任务徽标按当前卡状态渲染。`agentRunCounts` 数运行；`fetchAgentStats` 去重并行请求。每 5000ms 在页面可见且处于今天或看板时刷新；后台页面、网络失败或已有请求会延迟。刷新浏览器可验证是否是页面缓存；刷新额度会额外查询额度，排查运行优先打开运行记录。
- 操作时先点 Agents 的运行条目进入运行记录，按运行 ID 核对阶段、任务列表、最后输出和进程状态。若有同批未完成项，先判断其进度。已交付且只剩收尾，可正常审核；准备重派或修改相同文件前，确认旧运行完成或不再写入。
- 如长期无输出，检查最后输出时间、CLI 进程身份、子进程、任务卡 updated、工作树及日志是否有变化。静默可能是工具执行或等待外部服务，不能直接视为卡死。若已确认旧运行无用且无其他待完成任务，才考虑针对该运行使用现有中止入口；避免停整个 Agent。unknown 应先核实结果与工作树，再确认解除锁定。
- 如已退出而面板仍 running，先打开运行记录或刷新页面，对照 `/api/agent-stats` 和 `/api/agent-dispatch/runs`。若记录已完成且页面仍显示，查轮询和网络；若 API 仍 running，查 watcher 管理状态、PID 身份、日志收尾及服务日志，必要时修复回收；不应以重启或直接改数据库代替诊断。

## 后续验收建议

1. 复现旧规划写 draft 后立即批准并执行，旧运行在新 queued 后退出；旧结果应按旧派发交付证据结算，不能误报未交付，且新卡及新工作树保持原样。覆盖旧运行实际上未交付、同批混合、未知结果、更新 dispatched 和真实写冲突。
2. UI 只改变提示语义：单卡 draft/review 且 PID 存活时显示已交付/收尾、其他未交付任务保留执行中；批量显示进程数与任务数，旧新运行 ID 可辨。正常退出后在下一次可见轮询更新，不因静默或卡片状态提前隐藏。
3. PID 死亡/复用、服务重启续接、无 PID、受管理 watcher 异常、后台标签恢复分别测试；真实未知保留 unknown 与核实入口。不要把所有 exit_code=NULL 判成失败或成功。

## 回归验证

初始基线 `1f53af9`：`python -m pytest tests/test_agent_dispatch.py -q -k 'dispatch_lifecycle or stale_running or check_busy or active_counts or live_task_statuses or last_output_at or detached_run_recovery'`，8 passed、2 failed、39 deselected。两例 lifecycle（Git Codex、Claude）在空转重试后预期 failed 实得 unknown，raw 有成功 turn，log 末尾为自动重试；尚未确定是重试读取还是监听异常。故不扩大本次范围修复，保留为另一个待核查异常。针对核心机制在最新基线 `8e7f688` 重验：`python -m pytest tests/test_agent_dispatch.py -q -k 'stale_running or check_busy or active_counts or live_task_statuses or last_output_at or detached_run_recovery or reconcile_mixed_execution'`，7 passed、42 deselected。本文仅为诊断报告。
