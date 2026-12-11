# Changelog

## 2026-12-11 - v0.13.0: Local-first behavior telemetry & proactive AI self-evolving UX loop

- **本机零隐私行为采集 (`src/behavior.js`, `public/behavior.js`)**: records strictly allowlisted UI interaction signals (`panel_open`, `workspace_menu_pick`, `center_module`, `quick_dismiss`, `reply_stop`, `reply_followup`, coarse device/viewport bucket) locally on the owner's own host (`<dataDir>/behavior.jsonl`, auto-compacted to 30 days / 5,000 events) via batched `fetch` / `sendBeacon`. Never stores chat text, file paths, URLs, or secrets; enabled by default and toggleable/clearable anytime in `用量与设置 › 界面与布局`.
- **确定性洞察引擎与 AI 主动式自迭代闭环**: analyzes local usage patterns to surface concrete, evidence-backed suggestions (pinning frequently picked folded tools to the topbar, hiding unused modules or trying Simple mode, widening the chat column on wide desktops, discovering `/btw` side questions, flagging `<1.5s` quick-dismiss friction).
  - Calm, cooldown-gated proactive card on the blank New Chat screen (`每天 / 每 3 天 / 每周 / 仅手动`) with **和 AI 聊聊优化**, **一键应用**, and **暂不提醒** (synced live across tabs via `/api/events`).
  - Exposed `get_behavior_insights` (pre-approved), `acknowledge_behavior_suggestion`, and `clear_behavior_data` on `assistant-tasks` MCP so the AI inspects real local stats, discusses concrete improvements with the user, applies accepted changes live via `update_ui_config`, and remembers feedback to avoid repeating suggestions.
- **右上角折叠图标区分度优化**: replaced the folded workspace trigger icon with a crisp 2×2 rounded grid (`panels`) distinct from the top-left sidebar icon, dynamically switching to the single tool's own icon (e.g. folder) when only one tool is folded.

## 2026-12-11 - v0.12.0: Minimalist adaptive topbar, conversational AI UI customization, safe logout, Antigravity image fix & backend perf

- **极简顶栏与桌面悬停提示**: the four text-labeled buttons at the top-right (`提问 / 文件 / 终端 / 浏览器`) now collapse by default into a single clean icon button (`#workspace-btn`) with an aggregate live status dot (running / waiting / unread) and quick popover menu. Pinned/icon-only buttons hide Chinese text labels by default and reveal crisp CSS tooltips on mouse hover (`@media (hover: hover) and (pointer: fine)` — never stuck on touch screens). Topbar styles (`collapsed` / `icons` / `labeled`) and pinned tools are customizable.
- **防误触退出登录**: removed the high-salience red Sign Out button from the User Center footer/sidebar foot and relocated it safely to the bottom of `用量与设置 › 会话与账户` as a calm secondary action with confirmation, matching modern AI web ergonomics.
- **对话式自定义界面 + 可视化定制面板 (`src/ui-config.js`, `public/ui-prefs.js`, `public/ui-customizer.js`, `public/ui.css`)**:
  - Single declarative `uiConfig` schema persisted in `ui-config.json` (`GET/PUT /api/ui-config`, `POST /api/ui-config/reset`, `GET /api/capabilities`) with 3 ergonomic presets: **极简对话 (`simple`)**, **标准工作台 (`standard`, default)**, and **专业极客 (`pro`)**, plus granular toggles for every module (`files`, `terminal`, `browser`, `side`, `daily`, `todos`, `tasks`, `monitor`), topbar style/pins, density, chat width, sidebar, composer, and message metadata.
  - **AI 对话驱动配置 + 实时无刷新生效**: exposed `get_platform_capabilities`, `get_ui_config`, `update_ui_config`, and `reset_ui_config` on `assistant-tasks` MCP (read tools pre-approved) plus a shared lightweight SSE channel (`GET /api/events`, `src/events.js`). Asking the AI "这个平台有什么功能" or "帮我关掉待办和终端、切极简模式" inspects live server capabilities and updates every open tab in real time without refreshing.
  - New-chat blank state shows clean starter pills for platform discovery, conversational UI setup, and 1-click preset toggle; in `simple` mode where productivity modules are turned off, the sidebar bottom entry adapts to `设置与外观` and opens Settings directly.
- **Antigravity 图片/产物无法显示修复 (`src/hostfiles.js`)**: carved out symlink-safe `antigravity-cli/brain` and `antigravity/brain` artifact subtrees from the denied `geminiDir` / `~/.gemini` credential directories so Markdown images, file previews, `snapshotReplyImages`, and `show_file` work reliably, while keeping OAuth tokens, `.system_generated` internal logs, secret filenames, and symlink escapes strictly blocked (403).
- **后端进程、可靠性与性能全面优化**:
  - **进程树清理 (`src/proc.js`)**: POSIX local CLI children (`claude`, `agy acp` + its `--worker`, `codex app-server`) spawn in isolated process groups and tear down cleanly via process-group `SIGTERM` → `.unref()` `SIGKILL`, preventing orphan high-memory worker leaks on small servers.
  - **打断后不丢上文 (`src/gemini-protocol.js`, `src/codex.js`)**: if the tip turn of a Gemini/Antigravity or Codex conversation was `stopped` / `error` / `interrupted` before completing, the next turn starts fresh with visible branch history instead of resuming an uncommitted CLI session.
  - **更快的启动、静态资源与连接管理 (`src/store.js`, `src/http.js`, `public/browser.js`)**: bounded-concurrency (16x) conversation store loading + cached sorted list; async Brotli (`br`) + gzip compression and signature-cached `index.html` importmap builder (eliminating synchronous `gzipSync` event-loop stalls and redundant disk reads); stopped `/api/browser/events` 404 retry polling when `AW_BROWSER` is disabled.

## 2026-12-11 - v0.11.1: Antigravity no longer disables itself when the model talks about verification

- **误判“账号验证未放行”**: Antigravity reports a blocked Google account as ordinary message text, so MambaBot used to fail the run and grey out the whole service whenever a reply merely mentioned 真人验证 / Verification Required, e.g. a task reporting that Instagram asked for a human check. Such text is now only a hint: MambaBot re-runs the fixed no-tool readiness probe (`check({ force: true })`), and fails the run and marks the account `verification_required` only if Google blocks the probe too.

## 2026-12-10 - v0.11.0: Adaptive user center, explorer-style remote folder picker, per-process time zones

- **用户中心按设备自适应 (#19)**: the center is now described by one declarative module registry (`public/center-modules.js`: daily tasks, todos, scheduled tasks, device monitor, usage & settings), and every layout renders from it. With a mouse or trackpad on a wide screen it is a two-column workspace: side navigation with today's summary, 日常 / 系统与工具 groups, live status lines (tasks, devices online), a three-way theme switch and sign out at the bottom, and the tools open over the right pane. On phones and touch screens it keeps tabs with counts on top, the three tools as cards with status lines, and only theme (left) and sign out (right) in the bottom bar. The layout is chosen by capability (`hover`/`pointer`/width), never by user agent; `localStorage['aw.ucPrefs']` already accepts an owner arrangement (order, hidden modules, forced layout) for a settings page later.
- **对话框导航栈 (#19)**: `public/dialog-nav.js`. A sheet opened from the center sits on top of it with `‹ 用户中心`: back, Esc or a tap on the backdrop return to the center, × closes everything. Opened from the `+` menu, `/usage`, `/tasks` or the permission chip it behaves as before.
- Sign out asks first, and no longer races a `GET /api/center` refresh. Touch screens get a visible `···` menu on todos, done items lose the empty handle column, the five daily statuses wrap as pills on narrow phones, and the block marked 正在进行 follows the server's clock (`now` in `/api/center` and `/api/daily`) instead of the browser's time zone.
- **远程文件夹资源管理器式选择 (#18, boommelon)**: new projects on an owner computer can pick any folder from the drive list (`GET /api/machines/:id/browse`), not only the configured roots; whole drives and credential folders are refused, the project's own folder joins the machine's scope while the project exists, and hidden-folder checks are case-insensitive (`$RECYCLE.BIN`). The pure path policy moved to `src/remote-paths.js` and the picker to `src/machine-browse.js`, keeping `src/machines.js` under its ratchet.
- **时区与浏览器语言 (#17, boommelon)**: `AW_CLAUDE_TZ` sets (or with `system` drops) `TZ` for Claude CLI children only, so scheduled tasks can stay in the owner's time zone while Claude matches the host region; `AW_BROWSER_LANG` / `AW_BROWSER_TZ` configure the built-in browser's locale and time zone (default `zh-CN`, host zone).

## 2026-12-09 - v0.10.0: User center with daily tasks and a todo list that never expires

- **用户中心 (User center)**: the five rows at the bottom of the sidebar (device monitor, scheduled tasks, usage and settings, theme, sign out) are now one entry, which also shows today's progress and the number of open todos (`今日 3/8 · 待办 5`). It opens one sheet with two tabs and the old entries in a compact bar at the bottom; `/todo` and `/today` open it too, and the `+` menu has it.
- **每日任务 (Daily tasks)**: MambaBot now shows the owner's day plan from their planner service (`AW_PLANNER_URL` + `AW_PLANNER_TOKEN_FILE`, the same API the phone app uses): headline, the minimum to get done, progress, and a timeline of the day's blocks with the current one marked. Tasks are ticked off, set to started / partial / skipped, or given a note for the planner right there, and everything is written back to the planner, so phone and web always show the same day. Earlier and later days are one tap away.
- **待办清单 (Todo list)**: todos with no date, deadline or reminder; the only state is done or not done. New items go on top, the handle reorders them, done ones fold into 已完成 and can be reopened or cleared. Claude reads and adds to the same list through the assistant-tasks MCP tools (`list_todos`, `add_todo`, `update_todo`, `delete_todo`); items it adds are marked AI 记的.
- `src/routes-center.js` now holds the todo, daily-task and device-monitor routes; `src/server.js` is down to 588 lines.

## 2026-12-09 - v0.9.0: Interrupt-and-Steer follow-ups, multi-CLI /btw parity, multi-account Gemini & @google/gemini-cli, timestamps, and faster remote folder browsing

- **Interrupt-and-Steer (`暂停/打断 = 立即发送排队或输入中的新问题`)**:
  - Pressing the Pause/Stop button while follow-up messages (`补充`) are queued — or while typing a new instruction in `补充` mode (or pressing `Ctrl/⌘ + Enter`) — now transforms into **打断并立即发送 (Steer Now)**: atomically pulls unconsumed queued follow-ups (preserving text and uploaded attachments), interrupts the running reply, transfers its concurrency slot without deadlocking when `maxRuns = 1`, and immediately dispatches the new turn (`POST /api/conversations/<id>/steer`).
  - Each queued follow-up bubble also provides inline **立即发送** and **撤回改写** (`DELETE /api/conversations/<id>/followups/<fid>`) actions; **放回输入框** on undelivered items restores both text and attachments.
  - Replaced hardcoded `"Claude"` composer/queue labels with accurate per-runtime status across Claude, Antigravity, Gemini CLI, Codex, and connected remote computers.
- **Upgraded `/btw` (`提问` panel, #8)**:
  - Stop a running side question (`停止`) while keeping the partial answer streamed so far (`status: 'stopped'`).
  - Continuous multi-turn follow-up inside `提问` (carries recent side Q&As automatically, with **新话题** to clear and dividers when the main chat advances).
  - Optional **只读查文件 / 可跑检查命令** toggle: safely runs allowlisted read-only inspection commands (`ps`, `ss`, `lsof`, `df`, `free`, `tail`, `grep`, `git status`, `git diff`, `git log`, etc.) across Claude, Codex (`read-only` sandbox), and Antigravity/Gemini CLI while hard-blocking file writes and destructive commands, showing live tool steps inside the card.
  - Works on empty/new project conversations before the first main message, and adds **转为新对话** to promote a side Q&A thread into a standalone sidebar conversation.
- **Complete Gemini / Antigravity ecosystem support (#12, #13, #14, #15, #16)**:
  - Negotiates `session/set_mode` against `session.modes.availableModes` (`auto` -> `accept-edits` fallback, preventing `-32602` errors) and preserves `ready` state across restarts (#16).
  - Manual context compaction (`/compact`) for Antigravity / Gemini conversations (#13).
  - Multiple Antigravity / Gemini accounts on one host via `AW_GEMINI_ACCOUNTS="Name|dir,..."` (`gemini:<id>`), automatically hiding unauthenticated secondary profile slots (#14).
  - Support for open-source `@google/gemini-cli` (`gemini --experimental-acp`) and optional `AW_GEMINI_API_KEY` / `GEMINI_API_KEY` / Vertex AI authentication in an isolated shadow home (#15).
- **Message timestamps & faster remote folder browsing (#10, #11)**:
  - Every message and follow-up shows its local send time (full date & seconds on hover), day dividers (`今天` / `昨天` / date) separate days, and replies show completion time and duration (`public/time.js`, #10).
  - File-manager-style remote folder picker with breadcrumbs, folder previews, remembered last path, offline retry, and persistent `ssh -MNf` `ControlMaster` reuse bypassing `sftp -oControlMaster no` (#11).

## 2026-12-09 - v0.8.0: Antigravity CLI first-class parity, multi-service usage dashboard, zombie account governance, and modular server architecture

- **Antigravity CLI (`agy` ACP) first-class support**:
  - **Live quota & usage**: reads 5-hour and weekly quota buckets for both Gemini models and Claude/GPT models directly via `agy usage --json` (isolated shadow `HOME`, single-flight, zero token cost), handling untouched 5-hour windows and reset countdowns cleanly.
  - **Base-model + reasoning effort selector**: collapses flat `(model, effort)` ACP variants into clean base models (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`, `Orchestrator`, `Claude Opus 5.5`, `Claude Sonnet 5.5`) with dynamic per-model effort pills (`低` / `中` / `高` / `超高`), nearest-effort preservation on model switches, negative 404 variant filtering, and full backward compatibility for existing chats and scheduled tasks stored with flat variant IDs.
  - **Persistent ACP sessions & native system prompt**: appends MambaBot's system handoff via ACP `_meta.antigravity.systemPrompt.append` instead of polluting user messages, and natively resumes active branch tips via `session/resume` (falling back to `session/new` + visible history when branching from older turns or switching services).
  - **`/status` context window & `/btw` side questions**: `/status` displays the live context window reported by ACP `usage_update`; `/btw` answers side questions in an isolated read-only forked ACP session (`plan` mode, write permissions denied) without mutating the main conversation.
  - **Unified tool calls & per-reply approvals**: normalizes ACP `tool_call` kinds (`execute`, `read`, `edit`, `search`, `fetch`, MCP) to `Bash` / `Read` / `Edit` / `Grep` / `WebFetch` so Antigravity commands appear in the Terminal panel and file paths link to the File panel; supports `本次回复内都允许` strictly within the running reply without writing global `allow_always` rules.
- **Multi-service usage switcher & zombie account governance**:
  - **Service switcher pills in 用量与设置**: inspect live quota bars, reset countdowns, and account details across any active service (`Claude`, `Antigravity · Google AI`, `Codex · ChatGPT`, and connected remote computers) on demand without switching the default service for new chats.
  - **Zombie Claude account filtering**: secondary `AW_CLAUDE_ACCOUNTS` directories that are not signed in (e.g. unauthenticated placeholder configs) are automatically detected and excluded from active runtimes, model pickers, and account radio lists until logged in; single-account setups show the real signed-in email and plan directly in the service list.
- **Modular backend & architectural guardrails**:
  - Split the 2,068-line `src/server.js` monolith into `src/http.js`, `src/routes-account.js`, `src/routes-panels.js`, `src/routes-chat.js`, and `src/server.js` (570 lines), extracted `src/gemini-protocol.js` and `public/tasks.js`, and added `scripts/archscan.mjs` + `test/architecture.test.js` enforcing zero circular dependencies, strict one-way layering, and file-size ratchets (all new/refactored modules <= 600 lines).

## 2026-12-08 - Gemini: the signed-in account, and every model its plan offers

- The Gemini (Antigravity CLI) runtime shows the Google account and plan the CLI is actually signed in with: the email from its saved login, the plan from the ACP session's tier. `AW_GEMINI_EMAIL` / `AW_GEMINI_PLAN` are now only a fallback.
- It lists every model the account's plan offers, Gemini first. On Google AI Ultra that adds Claude Opus/Sonnet (and GPT when offered), each labelled with its vendor, and a reply runs on whichever one the chat picks. The connection check still runs on a Gemini model, so it never spends the plan's Claude/GPT allowance.

## Unreleased - Device monitor (设备监控)

- New 设备监控 panel (sidebar, or "+" menu): every machine this server reaches through `~/.ssh/config` (aliases of one computer grouped by `ssh -G`), plus the server itself — online or not, and which AI tools are running on each: Claude Code, Codex, Gemini CLI, Qwen Code, OpenCode, Copilot CLI, Aider as one row per session; Cursor, Windsurf, Trae, Kiro, Antigravity, ChatGPT/Claude desktop, Ollama, LM Studio, Codex app-server and Copilot in VS Code as one chip per app. Each session shows its working folder, the last task given, what it is doing now (current tool call) or its last reply, and 工作中 / 空闲 from CPU time between scans and the transcript's last write. MambaBot's own replies on the server are labelled with their chat.
- Light on a small server: one fixed read-only script per machine (`ps` / `Get-CimInstance Win32_Process` plus the last 32 KB of Claude Code / Codex transcripts written in the last hour), each machine at most every 2 minutes (`AW_MONITOR_INTERVAL`), two at a time, reusing SSH connections, and only while the panel has been open in the last few minutes. Offline machines are retried every 6 minutes. Text that looks like a key, token or password is masked.
- `AW_MONITOR_EXCLUDE` (comma-separated SSH aliases): hosts never connected to, under any alias that leads to the same address; the panel only says they are excluded. `AW_MONITOR_HOSTS` limits the monitor to some aliases; `AW_MONITOR=0` turns it off. `GET /api/monitor`, `POST /api/monitor/refresh`.

## Unreleased - Pinned and sortable projects, captcha hand-off on phones, limit resets

- Chats can be pinned (chat menu → 置顶): pinned chats sit in their own 置顶 section at the top of the sidebar, in any order you drag them into, and pinning does not move a chat in the history. `PATCH /api/conversations/<id>` with `pinned`, `PUT /api/conversations/order`, `GET /api/conversations?pinned=1|0`.
- Projects in the sidebar can be pinned (project menu → 置顶) and dragged into any order: drag with a mouse, or long-press then drag on a phone. Pinned projects stay on top; the order is stored on the server (`projects.json`), so phone and computer show the same list.
- Browser hand-off: at 1:1 size a drag used to move the view, so slider and drag-to-verify captchas could not be solved on a phone. While you are in control a drag now reaches the page; 移动画面 switches back to moving the view. Frames are sharper while you are in control.
- Sending no longer jumps to the bottom when you are reading further up; the jump button shows where the reply is.
- 用量与设置 shows limit resets (Claude Code's `/limit-reset`: resets left, use-by date, usable now) when the CLI reports them, and says so when it does not.
- Smoother replies: a streaming reply is redrawn at most about 8 times a second instead of every frame, and only the text part still growing is rebuilt (a long reply with dozens of steps took 7-10 ms per redraw).
- The page asks for its scripts and styles as `/<file>?v=<version>` through an import map (its hash in the CSP), cached for good: opening the page again costs one request instead of one revalidation per module.
- Faster and lighter: the usage probe skips the CLI's scan of a week of local transcripts (`skip_behaviors`), large JSON answers are gzipped, the page preloads all its modules in parallel (`modulepreload`) instead of one import level at a time, and project counts are computed in one pass.
- Code: the sidebar (projects, chat list, search, project menu) moved out of `app.js` into `public/sidebar.js`; drag-to-sort is a small reusable `public/sortable.js`; the `el` / `iconButton` helpers copied into nine modules now live in `public/dom.js`.

## 2026-11-30 - v0.7.0: per-chat services and accounts, Codex and Gemini

- Add ChatGPT subscription support through the official Codex app-server, and Gemini through the official Antigravity ACP CLI. Each needs its own official login on the server; MambaBot does not read browser cookies or API keys.
- Pin every chat to its own runtime (service and, for Claude, account), model and effort. The model menu moves only the open chat; the Settings choice is the default for new chats only. Running replies are never moved.
- Pin scheduled tasks to their own runtime too. The task form and the task tools take a runtime; tasks created from a chat default to that chat's. Tasks from earlier versions are assigned by their model once the model lists load.
- Codex chats keep persistent threads: the next reply resumes the thread, a reply to an older message forks it after that message, `/compact` runs Codex compaction, `/btw` answers from an ephemeral read-only fork, and `/status` shows the context window Codex reports. Per-reply token usage counts only that reply's requests.
- The `/` palette lists only what the chat's service supports. Claude Code-specific prompt lines are no longer sent to other services.
- Each chat keeps its own composer (contributed by @boommelon, #7): unsent text, attachments and the 补充 / 提问 mode no longer follow you into another chat. Text is kept on the device across reloads (newest 100 chats); the new-chat page of each project has its own draft too. A send that fails after you moved to another chat puts the text back into that chat's draft.
- Side questions (/btw, 提问) move out of the transcript into a 提问 panel beside files, terminal and browser. The panel has its own input (with its own per-chat draft), lists the chat's side questions with 带入对话 and delete, and a dot on its top-bar chip shows an answer in progress or one that arrived while the panel was closed. 提问 mode and `/btw` in the main composer open the panel.
- The 补充 / 提问 toggle no longer wraps when a side panel narrows the chat column.

## 2026-11-13 - Faster conversation history

- Open conversations with a recent-message window instead of downloading every message body. Earlier messages load when scrolling up. Branch metadata is retained for navigation.
- Limit each window to 30 messages and a 64 KiB message-body target. A single message can exceed the target. Completed assistant text above 16,000 characters is expandable; running replies remain complete for stream continuity.
- Download tool inputs and outputs only when their details or terminal entry are opened. Collapsed activity groups no longer construct hidden tool rows.
- Gzip authenticated conversation reads when accepted by the client. Existing full-history clients and Markdown export remain supported.
- Cancel superseded conversation requests, guard stale completions, and show read-timeout or incomplete-response errors instead of waiting indefinitely.
- Add browser network/render timings and server serialization/compression timings. Stored conversation data is unchanged.
