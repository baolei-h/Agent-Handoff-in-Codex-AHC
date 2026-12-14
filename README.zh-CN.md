# Agent Handoff in Codex (AHC)

[English](./README.md) | **简体中文**

AHC 是 Codex 的本地多 Agent 工作台，沿用 [Agent Handoff in Antigravity v0.4.5](https://github.com/baolei-h/Agent-Handoff-for-Antigravity/commit/76a0e875f0182aa49ffc34218dfc58716ff5929e) 的界面与调度逻辑。可以在 Codex 对话中委派任务，也可以在工作台选择已保存的 Codex 对话，预览上下文后交给其他本地 Agent 继续。

## Codex 宿主适配与模拟验收

`npm run build` 后运行 `npm run verify:codex`。测试在临时目录启动模拟 Codex App Server、模拟 ACP Agent 和实际 daemon，验证工作台资源、委派审批和结果、原生对话读取和接力。

实机验证时可参考下列配置注册本地 stdio MCP，在对话中调用 `open_workbench` 打开 AHC。委派沿用 `aha_list_agents` 和 `aha_delegate`，工作目录使用 `task-settings.json` 中允许的项目路径。

```toml
[mcp_servers.ahc]
command = "node"
args = ['C:\path\to\Agent-Handoff-in-Codex-AHC\dist\mcp.mjs']
env = { AHA_HOST = "codex" }
```

会话读取使用本地 `codex app-server`。可通过 `AHA_CODEX_EXECUTABLE` 指定可执行文件，也可用 `CODEX_HOME` 指定要读取的本机会话配置。AHC 状态默认保存在 `~/.ahc/data`，可用 `AHA_DATA_DIR` 覆盖。更新 AHC 时重新构建源码。

## v0.4.5 界面更新

- AHA 跟随 Antigravity 的主题。侧栏、新建会话、普通对话、接力、设置和文件 Diff 共用浅色和深色样式及线性图标。
- 子任务详情集中展示协作进度、活动与审批。滚动任务内容时，补充指令栏保持在底部。

## v0.4.0 原生子 Agent 调度

Antigravity 主智能体可通过 MCP 异步派发任务给已安装、启用的 AHA Agent，包括在工作台中注册的自定义 stdio ACP Agent。子任务使用本机已有的登录状态，模型默认跟随 Agent / Magpie 设置。工作台和原生接力面板继续可用。

在工作台点击 **委派任务**，选择 Agent、模型、思考强度和权限。首次使用某目录时可点 **允许此目录**。左侧 **子任务** 显示排队、运行、审批和结果。排队时可换本轮模型，执行期间可预选下一轮模型。原生对话输入 `/aha` 打开子任务面板，也可以跟上委派要求。

覆盖升级后，在 Antigravity 的「插件 → 已安装 → Agent Handoff → MCP」中打开 `hub` 的更多菜单并选择「重新启动」，再在新对话中使用 `/aha`。

工作区与并发设置保存在 `%USERPROFILE%\.gemini\aha-data\task-settings.json`（或 `AHA_DATA_DIR`）。可同时运行最多两种 Agent。同一种 Agent 的子任务数量不受这个上限限制，重叠目录仍需串行。

```json
{
  "workspaceRoots": ["C:/Projects/Example"],
  "maxConcurrent": 2
}
```

在原生对话里告诉 Antigravity 要委派的具体工作和已授权目录，例如「用 AHA 把这个模块的只读分析派给 CodeBuddy，等待完成并收集结论」。主智能体可以先列出可用 Agent，再提交只包含必要上下文的子任务。调用时提供来源会话标识，嵌套派发也可以使用父任务 ID。

| MCP 工具 | 用法 |
| --- | --- |
| `aha_list_agents` | 查看可调度 Agent、允许目录和并发上限 |
| `aha_delegate` | 提供 `requestId`、`agentId`、绝对路径 `cwd`、`prompt`，以及 `sourceSessionId` 或 `parentTaskId`。可选传入少量 `context`、模型、思考强度和超时时间。 |
| `aha_task_status` / `aha_task_wait` | 查询任务状态，或等到待审批、终态或本次等待到期。单次最多等 20 秒。 |
| `aha_task_message` / `aha_task_withdraw` | 向当前任务排队补发指令或请求中断后发送。发消息需 `taskId`、`requestId` 和 `prompt`，可指定 `mode: "interrupt"`。用 `taskId` 和返回的 `messageId` 撤回待发消息。 |
| `aha_task_observe` | 分页查看公开的阶段汇报、执行计划和工具状态。将 `nextCursor` 作为下一次请求的 `after`。 |
| `aha_task_result` | 获取终态的回复、停止原因和错误信息。用 `nextOffset` 继续读取。 |
| `aha_task_cancel` | 取消排队或正在执行的任务。若进程正在退出，可等待取消终态。 |
| `aha_task_continue` | 用原任务 ID、新 `requestId` 和后续 `prompt` 在同一工作会话发起新任务。续接沿用 Runner 的原生会话恢复和工作台唤醒机制。 |

网络重试使用同一个 `requestId` 和相同参数。经过真实路径解析后，相同或互相包含的工作目录会串行执行。默认超时五分钟，从取得执行槽开始计时。守护进程重启后继续处理排队任务，执行结果未知的任务标记为 `interrupted`，由调用方检查工作区再决定是否重试。

主对话历史只在调用方显式摘录进提示或 `context` 时传入。在 **Agent 与连接设置** 中展开内置 CLI 或已注册自定义 ACP 卡片上的 **启动默认值**，即可保存模型、思考强度和权限。工作台和本机命令默认使用这些值，也可临时覆盖。开启 **将此权限用于 Antigravity 自动委派和协作流程** 后，原生对话的委派和协作节点会继承保存的权限。关闭时，原生对话采用 `ask`。MCP 可以主动选择更严格的权限。协作运行创建时记录各节点的模型和权限。待审批请求可在工作台和原生子任务面板处理。

### 协作运行

在委派表单选择「并行分析后汇总」或「实现 → 审查 → 验证」。原生对话也可通过 `/aha` 提出多 Agent 任务。运行详情显示节点依赖、尝试次数、待审批项和结果。可以取消整组，或仅重试失败、超时或中断的节点。重试从新会话运行，已成功的节点会保留。

并行分析可为每个节点传入不同的授权目录，或者由 AHA 在授权的 Git 工作区内，从当前 Git 跟踪文件创建独立副本。副本目录以 `.aha-analysis-` 开头，会保留以供查看。实现、审查、验证共享同一工作目录并按依赖执行。

「当前运行」按来源会话或当前工作区显示进行中的任务。「历史会话」可归档、恢复或删除已结束会话。删除会话会移除会话历史，协作运行保留依赖记录和任务结果。

选中运行中的子任务，在 **补充指令** 中选择 **排队发送** 或 **中断并发送**。排队消息可在发送前撤回。中断请求会等待 Agent 结束当前轮，再在同一会话处理优先指令。**活动与阶段汇报** 实时显示 Agent 上报的计划、工具、审批和公开进度，具体内容随 Agent 的输出而定。补充指令继续使用该任务的执行时间预算。协作节点处理完已接受的补充指令才会推进下游。

### PowerShell 直接调用

```powershell
$env:Path = "$env:USERPROFILE\.gemini\config\plugins\agent-handoff\dist;$env:Path"
aha --help
aha allow --cwd .
aha delegate --agent codebuddy --cwd . "分析测试覆盖率"
aha tasks
```

用 `aha status <任务ID>`、`aha wait <任务ID>`、`aha result <任务ID>`、`aha cancel <任务ID>` 或 `aha continue <任务ID> "后续问题"` 管理任务。用 `aha model <任务ID> --model <模型ID>` 选择排队或下一轮的模型。命令输出 JSON。

用 `aha message <任务ID> "补充要求"` 排队发送，添加 `--interrupt` 可请求中断当前轮。用 `aha withdraw <任务ID> <消息ID>` 撤回待发指令，或用 `aha observe <任务ID>` 查看进度。

构建后可运行 `npm run verify:tasks`，用测试 ACP Agent 验证调度、审批、幂等、失败、超时、并发和守护进程重启。

## v0.3.4 更新

- 简洁的中性色界面，支持浅色和深色主题。右侧文件面板首次默认收起，后续记住展开状态。窄窗口提供可展开的会话侧栏。
- 支持选择图片、粘贴截图和拖入图片，覆盖新建对话、接力与会话内发送。每条消息最多 5 张，每张最多 10 MiB，格式包括 PNG、JPEG、WebP 和 GIF。
- 原图保存在 AHA 数据目录，缩略图供界面预览，点击可查看或保存原图。图片随草稿、历史记录和待发队列持久保存，支持排队、插队和休眠后恢复。
- ACP 根据实际握手声明的图片能力发送原生图片内容块，Claude Code 使用 stream-json 图片内容块。模型拒绝图片时保留消息并暂停自动重试。具体可接受的图片大小和格式还受当前 CLI、模型与服务端限制。
- 不支持原生会话恢复时，唤醒摘要保留图片引用。支持图片输入的 Agent 还会重新收到最近对话中的图片，连同当前消息最多附带 5 张。
- `npm run verify:images` 使用隔离临时目录验证分块上传、原始字节、图片队列、失败保留、重启恢复和两种协议格式。

## 界面预览

工作台与 Agent 选择器截图使用 v0.3.4 的隔离示例会话和模拟 Agent，展示界面与图片交互。

**1. 工作台与图片消息** 展示会话侧栏、图片预览、折叠思考过程、模型选择和输入区域。右侧文件面板可按需展开。

![AHA 工作台总览](./docs/images/workbench-overview.png)

**2. 从 Antigravity 原生对话接力（早期版本截图）** 支持「当前项目 / 全部项目」筛选与搜索，展示项目名、对话轮数、更新时间与 `Quota Exhausted`（额度耗尽）标记，默认隐藏 0 轮空对话，勾选「显示空对话」即可查看。

![从 Antigravity 原生对话接力](./docs/images/native-handoff.png)

**3. 新建对话** 选择工作目录、Agent、模型与权限，输入消息或添加图片。示例使用自定义 ACP Agent。

![CLI Agent、模型与权限选择](./docs/images/agent-picker.png)

## 核心功能

- **全屏工作台（`open_workbench`）**：按项目分组的会话侧栏、实时流式对话（Markdown、可折叠思考过程、工具调用卡片、交互式权限审批、`@文件` 引用、`/` 斜杠命令），右侧可折叠面板含 文件树、Git 变更、预览（代码、渲染后的 Markdown、Git Diff、图片），并支持一键 **在 Antigravity 中打开**。
- **同模型聚合 + 思考强度 + 智能模型选择器**：
  - 自动把平铺的思考强度变体（如 `model[low]` / `model[high]`、`model:effort`、ACP `_meta.effortOptions` 与 `configOptions`，包括 CodeBuddy 的 `thought_level` 以及 Claude 的 `low / medium / high / max`）合并为同一个基础模型，并提供分段式 **思考强度** 选择。
  - 弹出式模型选择器支持实时搜索、**收藏**（`★`）、**最近使用**，且「跟随 Agent / Magpie 默认」始终置顶。
- **会话内切换模型与思考强度**：
  - 在对话顶栏或输入栏即可直接切换，无需离开当前会话（通过 ACP `session/set_model` + `session/set_config_option`，或 Claude 的 `control_request` / 原子化 `--resume` 切换）。
  - **预选队列**：任务执行中切换模型会先排队（提示「⏳ 下一轮使用 …」），本轮结束后自动生效，可随时点 `×` 取消；切换失败则保留原模型并显示具体原因。
- **自定义 ACP Agent 与自动更新设置（`⚙ 设置`）**：
  - 可新增、编辑、删除并一键测试（`⚡ 测试 ACP 连接`）任意基于 stdio 的 ACP Agent（可执行文件或完整路径、启动参数、仅作用于子进程且不会通过 API 暴露的 `KEY=VALUE` 环境变量），也可查看 5 个内置 CLI 的状态并为各 Agent 保存启动默认值。
  - **自动检测与手动更新（`🔄 更新`）**：启动时及每 6 小时自动检查 [GitHub 仓库](https://github.com/baolei-h/Agent-Handoff-for-Antigravity)（可在设置中开关，状态持久化到 SQLite）；支持手动检查更新，以及一键更新（从干净的本地 Git 克隆部署时，自动执行 `git pull --ff-only` + `npm run release` 并平滑重启守护进程）。
- **内置可视化文件夹浏览器（`📁 浏览`）**：在 Antigravity 沙箱 iframe 内即可浏览磁盘驱动器、快速访问（主目录、桌面、文档、最近工作区）、可点击面包屑、路径直达、目录筛选，以及行内 `+ 新建文件夹`。
- **重新设计的 Antigravity 原生对话接力（`open_handoff_pane` 与工作台启动器）**：
  - 自动读取原生对话标题与项目路径，默认隐藏 0 轮空对话（可用「显示空对话」开关查看），优先展示当前项目并支持「当前项目 / 全部项目」筛选与搜索，同时标记 `Quota Exhausted` 会话。
  - 紧凑的可折叠 **上下文预览** 卡片（按需展开编辑完整上下文）搭配醒目的 **「接下来做什么（选填）」** 输入框，并支持一键 **把结论发回 Antigravity**（`updateModelContext`）。
- **会话管理、草稿与细节打磨**：
  - 按项目分组的可折叠侧栏（`当前项目 / 全部项目` + 即时搜索）、`···` 会话菜单支持行内 **重命名**、**归档 / 取消归档** 与 **6 秒内撤销删除**。
  - **按会话持久化草稿**（切换会话或重新加载后自动恢复）、**中文输入法（IME）安全**（用 `Enter` 确认候选词不会误发送）、以及清晰的 **等待审批横幅** 和 `跳至审批 ↑` 按钮。
- **Windows 零弹窗隔离**：在 Windows 上，AHA 会自动生成 `~/.gemini/aha-data/win-hide.cjs`，并通过 `NODE_OPTIONS=--require ...` 注入所有被拉起的 Agent 进程，使嵌套的 Node CLI 包装器（例如 `@agentclientprotocol/codex-acp` → `@openai/codex`）始终以 `windowsHide: true` 创建子进程，不再弹出空白 PowerShell / Windows Terminal 窗口。
- **原生会话自动追踪（`Stop` Hook）**：轻量本地 Hook（`dist/hook.mjs`）在 `< 20ms` 内记录会话元数据，并标记额度 / 限流错误（`429` / `RESOURCE_EXHAUSTED`），不拖慢 Antigravity。
- **本地优先的守护进程与安全**：HTTP + WebSocket 守护进程（`dist/daemon.mjs`）严格只绑定 `127.0.0.1`，每次启动生成随机 32 字节 Bearer Token，使用 SQLite（`node:sqlite`）持久化，零云端依赖。

## 支持的 CLI Agent

AHA 会从 `PATH` 中自动检测下列 5 个内置 CLI，也可在 **⚙ 设置** 中添加任意自定义 ACP Agent：

| Agent | ID | 协议 | 启动命令 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` | `claude-stream` | `claude` |
| **Codex** | `codex` | `acp` | `codex-acp` |
| **CodeBuddy** | `codebuddy` | `acp` | `codebuddy --acp` |
| **Hermes Agent** | `hermes` | `acp` | `hermes acp` |
| **Pi** | `pi` | `acp` | `pi-acp` |
| **自定义 ACP Agent** | （用户自定义） | `acp` | 可配置命令、参数及仅限子进程的环境变量 |

## 与 Magpie 及本地 CLI 配置和平共处

AHA 的设计目标是与 **Magpie** 以及你现有的 CLI 配置干净共存：

- **严格只读**：AHA **绝不会**修改 `~/.claude`、`~/.codex`、`~/.codebuddy`、`~/.hermes`、`~/.pi`。
- **默认优先的模型选择**：每个 Agent 的第一个模型选项始终是「跟随 Agent / Magpie 默认」（`id: "default"`），你现有的路由与默认配置开箱即用。
- **零密钥泄露**：只读的模型元数据读取会剔除 API Key / Token；自定义 Agent 的 `env` 环境变量仅在本地保存并只传给子进程，绝不会通过 `/api/agents`、`/api/custom-agents` 或 `/api/bootstrap` 返回。

## Antigravity 兼容构建、部署与验收

需要 **Node.js 22+**（已在内置 `node:sqlite` 的 Node 26 上测试）。

```powershell
# 0. 从 GitHub 克隆（全新安装，或用于应用内一键更新）
git clone https://github.com/baolei-h/Agent-Handoff-for-Antigravity.git
cd Agent-Handoff-for-Antigravity

# 1. 安装依赖
npm install --no-audit --no-fund

# 2. TypeScript 类型检查
npm run typecheck

# 3. 构建单文件 UI + Node ESM 服务端包，并部署到 Antigravity 插件目录
npm run release

# 4. 运行端到端验收（守护进程、win-hide.cjs、模型聚合与 CodeBuddy thought_level、
#    自动更新 API、文件夹浏览器、会话元数据、自定义 ACP 增删改、会话内切换模型、
#    原生对话接力、Stop Hook、MCP stdio、CLI 冒烟）
npm run verify
```

单独脚本说明：

| 脚本 | 说明 |
| :--- | :--- |
| `npm run typecheck` | 运行 `tsc -p tsconfig.json --noEmit` |
| `npm run build:ui` | 通过 Vite 构建自包含的 `dist/workbench.html` 与 `dist/aux.html` |
| `npm run build:server` | 通过 esbuild 打包 `dist/daemon.mjs`、`dist/mcp.mjs`、`dist/hook.mjs` |
| `npm run build` | 依次运行 `build:ui` 与 `build:server` |
| `npm run verify:images` | 在隔离临时目录验证图片上传、持久化、队列、唤醒和 CLI 图片协议，无需真实模型请求 |
| `npm run deploy:plugin` | 将插件清单、UI 包、`install-meta.json` 与守护进程 sidecar 同步到 `~/.gemini/config/plugins/agent-handoff` |
| `npm run release` | 完整 `build` + `deploy:plugin` |
| `npm run verify` | 运行 `scripts/verify-all.mjs`（加 `-- --skip-smoke` 可跳过真实 CLI 冒烟测试） |

## Antigravity 插件管理与更新

`npm run deploy:plugin` 会把插件安装到：

```text
~/.gemini/config/plugins/agent-handoff/
├── plugin.json
├── mcp_config.json
├── hooks.json
├── assets/logo.svg
├── dist/
│   ├── daemon.mjs
│   ├── mcp.mjs
│   ├── hook.mjs
│   ├── install-meta.json
│   ├── workbench.html
│   └── aux.html
└── sidecars/aha-daemon/
    ├── sidecar.json
    └── daemon.mjs
```

- **自动更新与手动更新**：在 AHA 中打开 **⚙ 设置 → 🔄 更新**，可开关对 [baolei-h/Agent-Handoff-for-Antigravity](https://github.com/baolei-h/Agent-Handoff-for-Antigravity) 的自动检测、手动检查新版本 / 新提交，或触发一键更新（当插件由干净的本地 Git 克隆部署时，AHA 会执行 `git pull --ff-only`，通过 `npm run release` 重新构建并部署，然后平滑重启守护进程）。
- **启用 / 停用 / 查看**：在 Antigravity 的 **自定义（Customizations）** 页面（或点击 `[Agent Handoff (AHA)](customization://agent-handoff)`）实时开关插件，无需重启，也无需手动修改 `~/.gemini/config/config.json`。
- **数据目录**：运行时状态（`aha.db`、`daemon.json`、`native-sessions.json`、`model-cache.json` 以及 Windows 下的 `win-hide.cjs`）保存在 `~/.gemini/aha-data`（可通过 `AHA_DATA_DIR` 覆盖）。
