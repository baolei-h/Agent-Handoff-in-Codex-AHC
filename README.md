# Agent Handoff in Codex (AHC)

**English** | [简体中文](./README.zh-CN.md)

AHC is a local multi-agent workbench for Codex, based on [Agent Handoff in Antigravity v0.4.5](https://github.com/baolei-h/Agent-Handoff-for-Antigravity/commit/76a0e875f0182aa49ffc34218dfc58716ff5929e). Use Codex to delegate to local coding agents, or select a saved Codex conversation and hand its context over to another agent through the shared workbench.

## Codex host and simulated verification

Run `npm run build` and `npm run verify:codex` to exercise the workbench resources, delegation, approval and conversation handoff with a simulated Codex App Server and ACP agent in a temporary directory.

For a local Codex setup after validation, register the built stdio MCP server using the example below. Call `open_workbench` to open AHC. Delegation uses the existing `aha_list_agents` and `aha_delegate` tools and the workspaces allowed in `task-settings.json`.

```toml
[mcp_servers.ahc]
command = "node"
args = ['C:\path\to\Agent-Handoff-in-Codex-AHC\dist\mcp.mjs']
env = { AHA_HOST = "codex" }
```

The conversation reader uses local `codex app-server` and honors `AHA_CODEX_EXECUTABLE` and `CODEX_HOME`. AHC state defaults to `~/.ahc/data` and can be overridden with `AHA_DATA_DIR`. Update AHC by rebuilding the source.

## Workbench refresh in v0.4.5

- AHA follows the Antigravity theme. The sidebar, session views, handoff, settings and file inspector share the same light and dark styles and line icons.
- Task details show collaboration progress, activity and approvals. The follow-up composer stays at the bottom while task content scrolls.

## Native delegation in v0.4.0

The Antigravity model can delegate to any installed, enabled AHA agent, including custom stdio ACP agents configured in Workbench. Tasks use the existing local logins and follow the Agent/Magpie model when no AHA default or task override is set.

Select **委派任务** (Delegate task) in Workbench. Pick the agent, model, effort and permission mode, and allow the directory from the form if needed. Use **子任务** (Tasks) in the sidebar to inspect the queue, approve work, read results, or select a model for the next turn. Use `/aha` in a native conversation to open the task panel or request delegation.

After updating an existing installation, open Plugins → Installed → Agent Handoff → MCP. Select Restart from the `hub` actions menu, then try `/aha` in a new conversation.

Workspace roots and concurrency are saved in `%USERPROFILE%\.gemini\aha-data\task-settings.json` (or `AHA_DATA_DIR`). AHA runs up to two distinct agent types at once. Any number of tasks may share an active type, with overlapping directories serialized.

```json
{
  "workspaceRoots": ["C:/Projects/Example"],
  "maxConcurrent": 2
}
```

In a native conversation, ask Antigravity to use AHA to delegate a focused task. Include the approved working directory and a stable source conversation identifier. For example, ask for a read-only explanation of a particular module and give the worker only the facts it needs. Tools are asynchronous and return distinct task and session identifiers.

| MCP tool | What it returns or changes |
| --- | --- |
| `aha_list_agents` | Available agents, allowed roots and concurrency limit |
| `aha_delegate` | A new queued task for a registered agent. Supply `requestId`, `agentId`, absolute `cwd`, `prompt`, and either `sourceSessionId` or `parentTaskId`. Optional fields include `context`, `modelId`, `effort` and `timeoutMs`. |
| `aha_task_status`, `aha_task_wait` | A task summary. Wait returns on a pending approval, terminal state or the requested wait limit (up to 20 seconds). |
| `aha_task_message`, `aha_task_withdraw` | Queue an instruction for the same task with `taskId`, `requestId` and `prompt`. Set `mode` to `interrupt` to request a priority turn. Withdraw a queued instruction by `taskId` and `messageId`. |
| `aha_task_observe` | A bounded page of public progress updates, plan and tool activity. Pass `nextCursor` back as `after` for the next page. |
| `aha_task_result` | The terminal answer, stop reason and any error. Pass `nextOffset` as `offset` to read successive pages. |
| `aha_task_cancel` | Cancellation of queued or running work. Wait for the terminal state if the worker is still stopping. |
| `aha_task_continue` | A new task in the same worker session. Supply `taskId`, a new `requestId` and a follow-up `prompt`. The runner uses native session recovery when available and the existing Workbench wake behavior otherwise. |

Reuse the same `requestId` and arguments for a network retry. Tasks with overlapping canonical working directories run one at a time, including parent and child directories. The execution deadline defaults to five minutes and starts when a task gets a slot. Queued work survives a daemon restart. In-flight work whose outcome is unknown is marked `interrupted` for review. The scheduler leaves such work for the caller to reconcile.

Expand **启动默认值** (Launch defaults) on an Agent’s card under **Agent 与连接设置** (Agent and connection settings). Save the model, thinking effort and permission mode for that built-in CLI or custom ACP Agent. Workbench and the local command use these defaults unless you provide a task override. Enable the Antigravity authorization on the card to apply its permission mode to native MCP delegation and collaboration nodes. With the switch off, native delegation uses `ask`. An MCP request can narrow the saved authorization. Collaboration nodes retain the model and permission selected when the run was created. Workbench and the native task panel show pending approvals.

The delegation form also supports parallel analysis followed by synthesis and an implement → review → verify pipeline. Run details show dependencies, approvals and results. You can cancel the run or retry an individual failed, timed-out or interrupted node. Analysis can use distinct approved directories or create independent directories from the workspace's tracked Git files. The `.aha-analysis-` directories remain available for inspection. The pipeline stages share one workspace.

Use the task sidebar to switch between current work and session history. Finished sessions can be archived, restored or deleted. Run dependencies and results remain available after session history is deleted.

Open a running task to queue a follow-up, withdraw it before dispatch, or request an interrupt and send a priority instruction. The priority instruction starts in the same session after the current turn ends. The activity panel shows the plans, tools, approvals and public progress the agent reports. All turns share the task's execution deadline. Dependent stages wait until the node has handled its accepted follow-ups.

In PowerShell, add the installed plugin's `dist` directory to your session's `PATH` to run `aha` directly.

```powershell
$env:Path = "$env:USERPROFILE\.gemini\config\plugins\agent-handoff\dist;$env:Path"
aha --help
aha allow --cwd .
aha delegate --agent codebuddy --cwd . "Explain the test coverage"
aha tasks
```

Commands return JSON. Use `aha status`, `wait`, `result`, `cancel`, `model` or `continue` with the task ID.

Use `aha message <task-id> "Follow-up"` to queue an instruction, `--interrupt` to request a priority turn, and `aha withdraw <task-id> <message-id>` to remove a queued instruction. Use `aha observe <task-id>` for progress.

Run `npm run verify:tasks` after building to exercise dispatch, permission requests, idempotency, failure and timeout, concurrency and restart through a test ACP agent.

## v0.3.4

- A neutral interface with light and dark themes. The file panel starts collapsed and remembers its state. Narrow windows provide a collapsible session sidebar.
- Add images by file selection, screenshot paste, or drag and drop in new conversations, handoffs, and chat. Each message accepts up to five images, up to 10 MiB each, in PNG, JPEG, WebP, or GIF format.
- Original files live in the AHA data directory. Thumbnails provide previews, and clicking an image opens the original with a save action. Attachments persist with drafts, history, queued prompts, interrupts, and hibernated conversations.
- ACP runners send native image blocks when the agent advertises image support. Claude Code uses stream-json image blocks. Model rejections preserve the message and pause automatic retries. Actual image limits also depend on the selected CLI, model, and provider.
- Wake summaries retain image references when native session restoration is unavailable. Image-capable agents also receive recent images again, with a combined limit of five images including the current message.
- `npm run verify:images` checks chunked uploads, original bytes, queues, rejected messages, restart recovery, and both image protocols in an isolated temporary directory.

## Screenshots

The v0.3.4 workbench and agent-picker screenshots use an isolated example conversation and a simulated agent to show the UI and image interactions.

**1. Workbench and image messages** show the session sidebar, image previews, collapsed thoughts, model selection, and composer. The file panel can be opened as needed.

![AHA Workbench overview](./docs/images/workbench-overview.png)

**2. Native Antigravity handoff, shown in an earlier release** supports project filters, search, project names, turn counts, and quota badges. Empty conversations are hidden by default.

![Native Antigravity conversation handoff](./docs/images/native-handoff.png)

**3. New conversation** provides the working directory, agent, model, permission mode, message, and image controls. The example uses a custom ACP agent.

![CLI agent, model and permission picker](./docs/images/agent-picker.png)

## Features

- **Global Full-Page Workbench (`open_workbench`)**: A project-grouped session sidebar, live streaming chat (Markdown, collapsible thoughts, tool call cards, interactive permission approvals, `@file` picker, `/` slash commands), and a collapsible right-hand pane for Files, Git Changes, and Preview (code, rendered Markdown, Git Diff, images) with one-click **Open in Antigravity**.
- **Grouped Models, Thinking Effort & Smart Model Picker**:
  - Automatically groups flat reasoning/effort variants (e.g. `model[low]` / `model[high]`, `model:effort`, ACP `_meta.effortOptions` & `configOptions` including CodeBuddy `thought_level`, and Claude `low / medium / high / max`) under clean base models with a segmented **Thinking Effort** selector.
  - Popover model picker with live search, **Favorites** (`★`), **Recents**, and `Follow agent / Magpie default` always pinned first.
- **In-Session Model & Effort Switching**:
  - Switch model or thinking effort directly from the chat header or composer bar without leaving your conversation (via ACP `session/set_model` + `session/set_config_option`, or Claude `control_request` / atomic `--resume` swap).
  - **Pre-select Queue**: Changing model while a turn is running queues the selection (`⏳ 下一轮使用 …`) and applies it automatically once the turn completes (or cancel anytime with `×`). Failed switches retain the previous model with the exact error message.
- **Custom ACP Agents & Auto-Update Settings (`⚙ 设置`)**:
  - Add, edit, delete, and live-test (`⚡ 测试 ACP 连接`) any custom stdio ACP agent (executable or full path, args, optional process-only `KEY=VALUE` env vars that are never exposed via `/api/agents`, default permission mode) alongside read-only inspection of the 5 built-in CLIs.
  - **Auto-Check & Manual Updates (`🔄 更新`)**: Automatically checks [GitHub](https://github.com/baolei-h/Agent-Handoff-for-Antigravity) on startup and every 6 hours (toggleable in Settings, persisted in SQLite). Supports manual update checks and one-click update (`git pull --ff-only` + `npm run release` + graceful daemon restart when deployed from a clean local Git clone).
- **Built-in Visual Folder Browser (`📁 浏览`)**: Browse drives, quick links (Home, Desktop, Documents, recent workspaces), clickable breadcrumbs, direct path jump, directory filter, and inline `+ 新建文件夹` directly inside Antigravity's sandboxed iframe.
- **Redesigned Antigravity Handoff (`open_handoff_pane` & Workbench Launcher)**:
  - Automatically reads native Antigravity titles and project paths, hides empty 0-turn conversations by default (with a `显示空对话` toggle), prioritizes current-project threads with `当前项目 / 全部项目` filter + search, and flags `Quota Exhausted` sessions.
  - Compact collapsible **Context Preview** card (expands editable `contextText` on demand) paired with a prominent **「接下来做什么（选填）」** input, plus one-click **把结论发回 Antigravity** (`updateModelContext`).
- **Session Organization, Drafts & Polish**:
  - Project-grouped collapsible sidebar (`当前项目 / 全部项目` + instant search), `···` session menu with inline **Rename**, **Archive / Unarchive**, and **6-second Undo-Delete**.
  - **Per-session persistent drafts** (auto-saved to SQLite across session switches and reloads), **Chinese / CJK IME composition safety** (confirming candidates with `Enter` never sends prematurely), and a clear **waiting-approval banner** with `跳至审批 ↑`.
- **Windows Zero-Console-Popup Isolation**: On Windows, AHA automatically generates `~/.gemini/aha-data/win-hide.cjs` and injects it via `NODE_OPTIONS=--require ...` for all spawned agent processes so nested Node CLI wrappers (such as `@agentclientprotocol/codex-acp` -> `@openai/codex`) always spawn subprocesses with `windowsHide: true` and never pop up blank PowerShell / Windows Terminal windows.
- **Automatic Native Session Tracking (`Stop` Hook)**: Lightweight local hook (`dist/hook.mjs`) records session metadata and flags quota/rate-limit errors (`429` / `RESOURCE_EXHAUSTED`) in `< 20ms` without slowing down Antigravity.
- **Local-First Daemon & Security**: HTTP + WebSocket daemon (`dist/daemon.mjs`) binds strictly to `127.0.0.1` with a per-launch random 32-byte Bearer token, SQLite persistence (`node:sqlite`), and zero cloud dependencies.

## Supported CLIs

AHA auto-detects the following 5 built-in CLIs from your `PATH`, plus any custom ACP agents you add in **⚙ 设置**:

| Agent | ID | Protocol | Launch Command |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` | `claude-stream` | `claude` |
| **Codex** | `codex` | `acp` | `codex-acp` |
| **CodeBuddy** | `codebuddy` | `acp` | `codebuddy --acp` |
| **Hermes Agent** | `hermes` | `acp` | `hermes acp` |
| **Pi** | `pi` | `acp` | `pi-acp` |
| **Custom ACP Agents** | *(user-defined)* | `acp` | Configurable command, args & process-only env |

## Magpie & CLI Config Non-Interference

AHA is designed to coexist cleanly with **Magpie** and your existing CLI setups:

- **Strictly read-only**: AHA **never** modifies `~/.claude`, `~/.codex`, `~/.codebuddy`, `~/.hermes`, or `~/.pi`.
- **Default-first model selection**: Every agent keeps `Follow agent / Magpie default` (`id: "default"`) as its first model option so your existing routing and defaults work out of the box.
- **Zero secret exposure**: Read-only model metadata readers strip API keys/tokens, and custom agent `env` variables are stored locally for child processes only — never returned by `/api/agents`, `/api/custom-agents`, or `/api/bootstrap`.

## Build, deploy and verify for Antigravity compatibility

Requires **Node.js 22+** (tested on Node 26 with built-in `node:sqlite`).

```powershell
# 0. Clone from GitHub (for fresh installs or one-click in-app updates)
git clone https://github.com/baolei-h/Agent-Handoff-for-Antigravity.git
cd Agent-Handoff-for-Antigravity

# 1. Install dependencies
npm install --no-audit --no-fund

# 2. Type-check TypeScript
npm run typecheck

# 3. Build single-file UI bundles + Node ESM server bundles + deploy to Antigravity plugin dir
npm run release

# 4. Run end-to-end verification (daemon, win-hide.cjs, model grouping & CodeBuddy thought_level,
#    auto-update API, folder browser, session meta, custom ACP CRUD, live model switch,
#    native handoff, Stop hook, MCP stdio, CLI smoke)
npm run verify
```

Individual scripts:

| Script | Description |
| :--- | :--- |
| `npm run typecheck` | Run `tsc -p tsconfig.json --noEmit` |
| `npm run build:ui` | Build self-contained `dist/workbench.html` and `dist/aux.html` via Vite |
| `npm run build:server` | Bundle `dist/daemon.mjs`, `dist/mcp.mjs`, and `dist/hook.mjs` via esbuild |
| `npm run build` | Run `build:ui` followed by `build:server` |
| `npm run verify:images` | Verify image uploads, persistence, queues, wake recovery, and CLI image protocols with isolated data and no real model requests |
| `npm run deploy:plugin` | Sync plugin manifests, UI bundles, `install-meta.json`, and daemon sidecar into `~/.gemini/config/plugins/agent-handoff` |
| `npm run release` | Full `build` + `deploy:plugin` |
| `npm run verify` | Run `scripts/verify-all.mjs` (pass `-- --skip-smoke` to skip live CLI smoke prompts) |

## Antigravity Plugin Management & Updates

`npm run deploy:plugin` installs the plugin to:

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

- **Auto-Update & Manual Update**: Open **⚙ 设置 → 🔄 更新** inside AHA to toggle automatic update checks against [baolei-h/Agent-Handoff-for-Antigravity](https://github.com/baolei-h/Agent-Handoff-for-Antigravity), manually check for new releases/commits, or trigger a one-click update (when deployed from a clean local Git clone, AHA runs `git pull --ff-only`, rebuilds & deploys via `npm run release`, and gracefully restarts the daemon).
- **Enable / Disable / Inspect**: Open the **Customizations** page in Antigravity (or click `[Agent Handoff (AHA)](customization://agent-handoff)`) to toggle the plugin live — no restart required and no manual edits to `~/.gemini/config/config.json`.
- **Data Directory**: Runtime state (`aha.db`, `daemon.json`, `native-sessions.json`, `model-cache.json`, and Windows `win-hide.cjs`) is stored in `~/.gemini/aha-data` (override with `AHA_DATA_DIR`).
