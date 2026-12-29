# AI Agent 工作台

在本机浏览器里管理自己的项目、让多个 AI Agent（Claude、Codex 等）按规范接力干活，并把 Outlook 日程和待办放在同一页查看。所有数据都在本机，不需要服务器。

![今天](docs/images/today.png)

## 功能概览

- **今天**：今天和未来 7 天的日程、快到期及无截止日期的 Outlook 待办、活动项目的 Agent 任务（按阻塞、待审核、执行中等分组）和项目待办，一页看完。Outlook 待办可按列表筛选，三个面板都能框选后批量操作，支持统一「快速录入」。
- **项目看板**：左侧通栏筛选侧栏（可拖边缘调宽、彩色复选框筛选项目与任务状态）；每个活动项目一行，读取项目里的 `PROGRESS.md` / `progress/*.md` 和 git 状态，显示目标和未完成数；支持任务直接拖拽排序与排序模式切换、任务合并、待办一键转为任务、阻塞任务手动标记状态，单击展开详情，右键批准、审核、退回。
- **项目管理**：左侧通栏筛选侧栏与来源目录手动排序；添加「来源目录」后，其中每个一级子文件夹就是一个项目。项目分「活动 / 休眠 / 存档」（状态可自定义），新项目默认休眠；在这里还能写备注、改审核设置、初始化 Git 仓库、清理分支、配置自定义资源管理器（如 OneCommander）。项目可填开始和结束日期，切换到「甘特图」按年、月、日查看，拖动条形调整计划，右键与列表一样编辑。项目或来源目录在工作台之外被改名、移走时显示「目录不存在」，可以一键重新关联到新目录。
- **Agent 任务流程**：待规划 → 待确认 → 待执行 → 执行中 → 待审核 → 已完成。规划和执行都交给 AI：复制提示词粘贴给它即可（支持 Git 与非 Git 项目安全派发）。执行者遇到需要你处理的事标为「阻塞」并写明要你做什么；不满意的任务可以「退回重新规划」并写上意见。
- **Agent CLI 与运行监控**：在配置页识别本机 CLI，按规划、执行阶段选择模型和备选 Agent；从任务右键菜单直接派发，支持多选打包、实时日志、额度查看、定时执行与额度耗尽自动续跑。详见[派发机制](docs/使用说明.md#agent-cli-派发与底层运行机制)。
- **任务详情与状态操作**：按诉求轮次查看规划、执行和审核记录，支持左侧导航、离线 LaTeX、文件链接点击配置，以及批量中止、重新派发和阻塞恢复；看板在 Agent 实际运行时显示运行标签。
- **交付与审核**：执行者把验证后的单个提交快进到集成分支（默认 `dev`），删除任务分支和工作树，再提交审核；执行者保留主目录当前检出。审核只改状态，工作台按审核设置重启其他项目的服务，并打开验收内容。工作台自身由用户按需重启。
- **日历、待办、到期事项与联系人**：与 Outlook.com 日历、Microsoft To Do 和联系人双向同步。所有改动先存本机，无风险修改可直接推送，存在删除/冲突/移动等情况时先预览确认。Outlook 待办支持批量设置或清除截止日期，同步面板显示连接状态和进度。日历和待办页左侧有可收起、可调宽的侧栏，勾选要显示的日历或待办列表；日、周视图按 24 小时时间网格显示；待办可以安排到日历，已完成的待办和 Agent 任务可以拖入日历或用「整理到日历」记入；「到期事项」独立管理周期性或区间到期事项（支持起止日期、续期确认与每期备注，并在日历显示到期提醒）。
- **工作量**：查看 Agent 额度与 Token 用量趋势，按天、周、月统计完成的任务、待办和参与的日程，支持热图、柱图及明细。
- **工作台更新**：点击顶栏版本号查看上游更新，满足更新条件后确认快进、同步依赖和重启。
- **数据和代码分开**：工作台自己的数据库和设置在用户目录的 `~/AgentWorkbench`（Windows 为 `%USERPROFILE%\AgentWorkbench`），任务文件跟着各项目放在 `.workbench/`，更新代码不影响数据。

## 环境要求

- Windows 10 或 11
- [Python 3.12+](https://www.python.org/downloads/)
- [uv](https://docs.astral.sh/uv/getting-started/installation/)（Python 包管理器）
- [git](https://git-scm.com/download/win)（看板读取项目的 git 状态）
- 可选：[Node.js](https://nodejs.org/)，只有运行前端测试时需要

## 安装与启动

在 PowerShell 中运行：

```powershell
git clone https://github.com/yitozio/agent-workbench.git agent-workbench
cd agent-workbench
uv sync --locked --default-index https://pypi.org/simple
.\start-workbench.ps1
```

浏览器会自动打开 <http://127.0.0.1:28766/>。之后直接双击 `agent-workbench.bat` 即可启动（直接打开 `start-hidden.wsf` 不会闪命令窗口）。重复启动会打开已在运行的页面。

- 第一次启动会在数据目录（默认是用户目录下的 `AgentWorkbench\`，例如 `C:\Users\<你的用户名>\AgentWorkbench\`，见[数据存放位置](#数据存放位置)）创建 `config.json`（复制自 `config.example.json`）和 `data\`。项目文件夹里只有代码。
- PowerShell 提示禁止运行脚本时，改用 `powershell -ExecutionPolicy Bypass -File .\start-workbench.ps1`，或直接双击 `agent-workbench.bat`。
- 停止服务：点网页右上角「退出」。默认关掉所有工作台网页后，服务也会自动退出（见 `auto_exit`）。
- 从桌面启动：右键 `agent-workbench.bat` →「发送到」→「桌面快捷方式」。不要复制 bat 文件本身。
- 开机启动：按 Win+R 输入 `shell:startup` 回车，把上面的快捷方式放进打开的文件夹。
- 不想用脚本时，也可以在项目目录直接运行：

```powershell
uv run --locked --default-index https://pypi.org/simple python -m web.launcher
```

## 使用说明

下面按顺序走一遍完整流程。截图都是演示数据，细节见 [docs/使用说明.md](docs/使用说明.md)。

### 1. 启动

双击 `agent-workbench.bat`，浏览器打开「今天」。还没添加项目时页面是空的，先做第 2 步。顶部标签可以拖动排序，打开网页时进入第一个标签。

### 2. 添加来源目录，把项目设为活动

打开「项目管理」，点右上角「来源目录」，填写存放项目的文件夹（例如 `D:\Projects`），可起一个别名；其中每个一级子文件夹就是一个项目，可以添加多个来源目录。新项目默认「休眠」：选中项目（Ctrl/Shift 多选）后点底部的「设为活动」，或右键改状态。「今天」和「项目看板」默认只显示活动项目，不再做的项目设为「存档」。

项目看板和项目管理显示 Git 分支或「非 git」，并可初始化仓库或补齐 `main` / `dev`。任务从 `dev` 分支交付，`main` 用于稳定版本。

![项目管理与来源目录](docs/images/projects.png)

每个项目可在「开始」「结束」列填写计划日期（保存在项目的 `.workbench/project.json`）。工具栏切换到「甘特图」，按年、月、日查看计划，拖动条形平移或拖两端改日期，右键可编辑项目或批量设置日期，详见[使用说明](docs/使用说明.md)。

![甘特图](docs/images/gantt.png)

### 3. 新建任务

在「项目看板」点「新建任务」，选项目、写一句话标题和想要的效果，保存后是「待规划」。也可以先在项目下记一条待办，之后鼠标移上去点「转为任务」。任务就是项目里的 `.workbench/tasks/<编号>.md`，工作台和 AI 读写同一个文件。

![新建任务](docs/images/new-task.png)

![项目看板](docs/images/board.png)

### 4. 复制规划提示词交给 AI，规划后批准

勾选待规划任务，点「复制选中的规划提示词」（或右键项目「复制规划提示词」），粘贴给用来规划的 AI（例如 Claude Code）。它会结合项目现状补全目标、完成标准和说明，改为「待确认」。回到看板展开任务核对：可以「编辑」，满意就「批准」进入待执行，不满意「退回重新规划」并写意见。不需要事先设定谁是规划者：提示词粘贴给哪个 AI，哪个就承担这一步。

![待确认的任务：批准或退回](docs/images/approve.png)

### 5. 复制执行提示词交给执行者

每次复制或再次复制规划、执行提示词时，工作台都会向当前运行的后端重新生成。同一 AI 对话中若留有旧版工作台提示词，以最新复制的一份为准。

勾选待执行任务，点「复制选中的执行提示词」（或展开任务点「复制执行提示词」），任务变成「已派发」。把提示词粘贴给执行的 AI，它会在独立的 `agent/<编号>` 分支和工作树里逐个完成，写好执行总结和交付记录，改为「待审核」。看板每 10 秒刷新，AI 改了任务文件很快就能看到。 Git 项目默认以本地 dev 为基线；没有 dev 时先从主分支或有效的当前分支创建。审核设置显式指定集成分支时按该分支交付。

![派发菜单：选择 CLI 执行、定时任务或复制提示词](docs/images/execute.png)

也可以在「配置 → CLI」启用 Agent，选择规划、执行阶段的模型和权限，再在看板右键选「用 CLI 执行」。定时派发可选择指定时间或按额度窗口安排，管理预约时可改期、取消或调整任务包。

![CLI 配置](docs/images/agent-config.png)

![定时任务](docs/images/schedule.png)

### 6. 审核通过或退回

展开待审核任务先看「执行总结」。执行者在交付时将任务压缩成一个提交，快进到集成分支（本仓库为 dev）。在待审核任务上直接选择「审核通过」或「退回重新规划」。通过后标为完成；退回后已有提交留在集成分支，修复作为新提交追加。多个待审核任务可多选后批量审核通过。

![待审核任务的执行总结](docs/images/task-detail.png)

![待审核：审核通过或退回](docs/images/review.png)

### 7. 发布

工作台不执行发布。需要发布时，由用户新建并指派发布任务：把 `main` 快进到 `dev`，在 `main` 上打 `vA.B.C` tag 再推送。版本号的改动并进功能提交，不单独写「发布」提交，版本只由 tag 标记。整理提交（把多个提交合成少数几个功能提交）的任务是快进规则的例外，可以在记录旧 hash 后替换本地 `dev`，但不改写已推送的历史。项目审核设置中的「发布到」只标明发布分支，清理分支时会保留它。

### 8. 清理已合并分支

在「项目管理」选中项目点「清理已合并分支…」。对话框先列出将删除的分支和工作树、保留的分支及原因，确认一次后执行；删除前把分支名和完整 hash 写进项目的 `.workbench/branch-cleanup-<时间>.txt`，需要时用 `git branch <名> <hash>` 恢复。未完成任务的分支、`feat`、`dev` 都会保留。

![清理已合并分支](docs/images/cleanup.png)

### 9. （可选）连接 Outlook

不连接 Outlook 也能正常使用项目和任务功能。需要日历、待办和联系人时，按下面[连接 Outlook](#连接-outlook可选)注册一个应用、填好客户端 ID，然后从右上角「Outlook」的 ▾ 菜单打开同步面板并连接。点击 Outlook 主体先拉取再预览推送，也可以从菜单选择「仅拉取」「仅推送…」或调整自动拉取间隔。推送预览会列出新增、修改、删除和冲突，确认后才写入 Outlook。

![Outlook 同步](docs/images/outlook.png)

![日历](docs/images/calendar.png)

日历的「到期事项」子标签可以维护证件、订阅等起止日期、提醒与续期记录。

![到期事项](docs/images/expiries.png)

「工作量」优先显示额度和 Token 统计，向下滚动查看热图及活动明细。

![工作量](docs/images/workload.png)

工作台对项目目录基本只读，只会写这些：项目里的 `.workbench/` 文件夹（任务、备注、待办、审核设置），你确认过的目录重命名，以及「清理已合并分支」时的 git 操作；审核只改任务状态，不动 git。`.workbench/` 只用于交接，可以加进项目的 `.gitignore`。

## 任务文件

任务存放在各项目的 `.workbench/tasks/<编号>.md`。完整的状态流转：待规划 → 规划中 → 待确认 → 待执行 → 已派发 → 执行中 → 待审核 → 已完成；另有「阻塞」和「已放弃」。

格式：

```markdown
---
id: T261206-01
title: 一句话标题
status: approved
planner: Claude
executor: Codex
depends: T261205-03
created: 2026-12-06T17:04+08:00
updated: 2026-12-06T17:09+08:00
dispatched:
archived:
---

## 目标
要解决的问题和期望结果。

## 完成标准
1. 可以检查的条件。

## 说明
范围、约束、背景。

## 执行总结
- 做了什么 / 效果 / 验证 / 未完成 / 风险 / 如何验收

## 阻塞
（只在 status 为 blocked 时出现：原因和需要你做的步骤）

## 执行记录
- 执行者按时间追加的记录，交付行写明仓库、分支和提交。

## 审核意见
- 你在工作台写的意见。
```

- `status` 取值：`todo`、`planning`、`draft`、`approved`、`queued`、`in-progress`、`review`、`done`、`blocked`。
- `planner` 写规划者名称（与 `executor` 对称）；历史任务卡中的 `author` 字段仍兼容读取，编辑旧卡时会自动迁移为 `planner`。
- `depends` 写任务依赖的任务编号，逗号分隔；依赖未完成时执行者会跳过。
- 图片放在同目录 `assets/<编号>/`，用 `![](assets/<编号>/xxx.png)` 引用。

## 连接 Outlook（可选）

不连接 Outlook 也能正常使用项目和任务功能；日历和待办页会提示「未配置 Outlook」。只支持个人 Microsoft 帐户（Outlook.com、Hotmail、Live）。

1. 用 Microsoft 帐户登录 [Azure 门户](https://portal.azure.com/)，进入「Microsoft Entra ID」→「应用注册」→「新注册」。没有可用的目录时，先按提示免费创建 Azure 帐户。
2. 名称随意，例如「我的工作台」；「受支持的帐户类型」选「**仅个人 Microsoft 帐户**」；重定向 URI 平台选「公共客户端/本机(移动和桌面)」，地址填 `http://localhost`。点「注册」。
3. 打开「身份验证」，把「允许公共客户端流」设为「是」，保存。
4. 打开「API 权限」→「添加权限」→「Microsoft Graph」→「委托的权限」，勾选：
   - `User.Read`
   - `Calendars.ReadWrite`
   - `Tasks.ReadWrite`
   - `MailboxSettings.ReadWrite`（管理分类）
   - `Contacts.ReadWrite`（可选，只有使用「联系人」时需要）

   不需要客户端密码。
5. 回到「概述」，复制「应用程序(客户端) ID」，填进数据目录 `%USERPROFILE%\AgentWorkbench\config.json` 的 `outlook_client_id`：

   ```json
   {
     "outlook_client_id": "<你的客户端 ID>",
     "auto_exit": true
   }
   ```

6. 点网页右上角「退出」，再重新启动工作台。在「同步」里点「连接 Outlook」，在浏览器里用你的 Outlook 帐户登录并同意权限，然后点「拉取」。

可以先运行只读检查，确认能读到日历和待办：

```powershell
uv run --locked --default-index https://pypi.org/simple python -m connectors.check
```

## config.json 字段

`config.json` 在数据目录里（默认 `%USERPROFILE%\AgentWorkbench\config.json`，即 `C:\Users\<你的用户名>\AgentWorkbench\config.json`），不在项目文件夹中。

| 字段 | 说明 |
|------|------|
| `outlook_client_id` | Outlook 应用的客户端 ID，留空表示不连接 Outlook。 |
| `auto_exit` | 默认 `true`：收到所有工作台网页关闭通知后，10 分钟（600 秒）后服务自动退出，定时任务仅在服务运行期间触发。`false` 则保持后台常驻，直到主动退出或服务停止。详见[定时规划与定时执行机制](docs/使用说明.md#定时规划与定时执行机制)。 |
| `port` | 服务端口，默认 `28766`。端口被占用时改成其他值，例如 `28800`。 |
| `project_sources` | 项目来源目录，由「来源目录」面板维护：`[{"path": "D:\\Projects", "label": "代码"}]`。 |
| `file_manager` | 在「项目管理 → 文件管理器」设置。对象含 `path`（本机文件管理器的绝对 `.exe` 路径，留空使用 Windows 资源管理器）和可选 `args`（用 `{path}` 指定目录位置，否则将目录追加到参数末尾）。保存后立即生效。 |
| `project_states` | 自定义项目状态，由「状态」面板维护。 |
| `project_extra_paths` | 不在来源目录里、单独加入的项目路径。 |
| `log_level` | 可选，服务端日志 `data\workbench.log` 的记录级别，默认 `"INFO"`，可设为 `"DEBUG"`、`"WARNING"`、`"ERROR"`。 |
| `write_allowlist` | 可选，限制可以写入的 Outlook 日历、待办列表和联系人文件夹：`{"calendars": [...], "todo_lists": [...], "contact_folders": [...]}`，值为 ID 数组。 |

## 数据存放位置

应用和数据分开存放：项目文件夹（git 检出）只放代码，工作台自己的数据和设置放在**数据目录**：

- 默认：用户目录下的 `AgentWorkbench`，Windows 为 `%USERPROFILE%\AgentWorkbench\`（例如 `C:\Users\<你的用户名>\AgentWorkbench\`），其他系统为 `~/AgentWorkbench/`。
- 想放到别处（例如同步盘、另一块硬盘），设置环境变量 `AGENT_WORKBENCH_HOME` 指向那个文件夹，再启动工作台。

| 位置 | 内容 |
|------|------|
| `<数据目录>\config.json` | 上面的设置。 |
| `<数据目录>\data\calendar.sqlite3` | 日程、待办、联系人的本地副本和同步记录、推送前备份。 |
| `<数据目录>\data\workbench.sqlite3` | 项目列表、项目状态。 |
| `<数据目录>\data\board-layout.json` | 看板布局。 |
| `<数据目录>\data\launcher.log` | 启动和退出日志（含首次迁移记录）。 |
| `<数据目录>\data\workbench.log` | 服务端日志：启动结束、接口报错和异常堆栈，超过 1 MB 轮转，最多保留 5 份。 |
| `%LOCALAPPDATA%\TodoCalendar\` | Outlook 登录令牌缓存（目录名沿用旧项目名）。 |
| 各项目的 `.workbench/` | 项目信息：Agent 任务、项目备注 `note.md`、项目待办 `todos.md`、项目日期 `project.json`、审核设置 `review.json`。跟着项目走，不在数据目录。 |

- **旧版本升级**：以前的版本把数据放在 `%LOCALAPPDATA%\AgentWorkbench\`，更早的版本放在项目文件夹的 `config.json` 和 `data\`。新版本第一次启动时，如果数据目录里还没有数据库，会从旧位置（优先 `%LOCALAPPDATA%\AgentWorkbench\`）把 `config.json`、`data\*.sqlite3`、`board-layout.json`、`vault-backups\` **复制**过来，复制了哪些文件写在 `launcher.log`。旧文件原样保留，确认无误后可以自己删除；数据目录里已有的文件不会被覆盖。
- **备份**：退出服务后复制整个数据目录。项目的 `.workbench/` 跟着项目走。
- **卸载**：退出服务，删除项目文件夹、数据目录和 `%LOCALAPPDATA%\TodoCalendar\`。如需撤销 Outlook 授权，在 <https://account.live.com/consent/Manage> 移除你注册的应用。

## 常见问题

### 如何查看版本和更新？

左上角的版本号显示当前应用版本，悬停可查看 Git 分支和提交。工作台启动后检查一次应用仓库的 `origin`，之后每 6 小时检查一次，也可以点击版本号手动检查。看到「有更新」后，点击版本号查看检查结果。工作区满足快进条件时，点击「更新工作台」并确认，程序会同步上游和必要依赖并重启。高级选项提供失败详情与手动更新命令。

**端口被占用 / 提示「端口 28766 无法使用」**
可能已有另一个工作台在运行（例如从另一个文件夹启动的）。先在那个页面点「退出」；或者在数据目录的 `config.json` 里加 `"port": 28800` 换一个端口，再重新启动。

**Outlook 登录失败**

- 提示 `unauthorized_client`：核对 `outlook_client_id` 是「应用程序(客户端) ID」，不是目录 ID 或对象 ID；确认帐户类型是「仅个人 Microsoft 帐户」，并已打开「允许公共客户端流」。
- 浏览器返回 `server_error`：退出工作台后运行
  `uv run --locked --default-index https://pypi.org/simple python -m connectors.check --device-code`，按提示在 Microsoft 页面输入设备代码登录，成功后重新启动工作台。
- 详细排查见 [使用说明](docs/使用说明.md#outlook-登录问题)。

**项目看不到**

- 确认已添加来源目录，并且项目是来源目录下的**一级**子文件夹。
- 新项目默认「休眠」，看板默认只显示「活动」项目：到「项目管理」把它设为活动，或在看板的「项目状态」筛选里勾选其他状态。
- 刚新建的文件夹可以在「项目管理」点「重新扫描目录」。
- 状态显示「目录不存在」：文件夹在工作台之外被改名或移走了。点「修复…」重新关联到新目录，见 [使用说明](docs/使用说明.md#目录不存在的项目)。

**启动没反应**
查看 `%USERPROFILE%\AgentWorkbench\data\launcher.log`。常见原因是没有安装 uv，或网络无法访问 PyPI 下载依赖。

**界面提示「服务器内部错误（HTTP 500）」**
点提示里的「查看日志」，或打开 `%USERPROFILE%\AgentWorkbench\data\workbench.log`，里面记录了出错的请求和堆栈。

## 更多文档

- [使用说明](docs/使用说明.md)：看板操作、审核设置、Outlook 同步与导入的细节。
- [开发说明](docs/开发说明.md)：测试、冒烟检查和演示截图。
- [参与开发](CONTRIBUTING.md)


## 许可证

[MIT](LICENSE)

