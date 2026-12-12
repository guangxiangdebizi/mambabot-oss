# Changelog

## 2026-12-12 - v0.22.0: AI CLIs Kept on Their Latest Release, So New Models Can Be Used

- **CLI 自动更新（`src/cli-tools.js`, `src/cli-updater.js`, `src/run-host.cjs`, `src/remote-runtimes.js`）**：新模型往往只在新版 CLI 的模型列表里（实测 Codex 0.169 没有 GPT-6.3-Astra，0.177.3 才有）。
  - Every 6 hours, and when the owner taps 刷新列表 in the model menu, MambaBot compares Claude Code, Codex and Antigravity with their latest releases, here and on the connected computers.
  - Claude Code and Codex on the server: the platform's npm package (sha512 checked) is unpacked into `~/.local/opt/mambabot-cli/<tool>/<version>`, started once to read account and models (no model call), and only then used by new replies; running replies keep their binary. The owner's own `~/.local/bin/claude` is left alone.
  - Antigravity updates a copy of itself, which is checked the same way.
  - A version that fails its check is remembered and skipped until a newer one is out; network or login trouble is retried next round. Old versions are removed unless a process still uses them.
  - Other computers: Claude Code's own updater, npm for Codex. A CLI in use there is left for the next round. When the official npm registry cannot be reached (mainland China), npmmirror is tried.
  - CLIs without a configured path are found on PATH.
- **新模型提示与默认跟随（`src/cli-updater.js`, `src/runtime-manager.js`, `public/model-picker.js`）**：a model seen for the first time is marked 「新」 for a week and noted once in the inbox (no push). When the CLI's default model changes and new chats were on the old default, they follow; explicit choices and existing chats stay.
- **推理强度跟着 CLI 走（`src/models.js`, `src/codex.js`, `public/model-picker.js`, `public/task-form.js`）**：levels a CLI adds (Codex's `persistent`) are kept instead of filtered out, with the CLI's own description and default level.
- **版本可见（`public/settings-sections.js`, `src/routes-account.js`, `src/doctor.js`）**：Settings › AI 服务 shows each service's CLI version and update state; 运行环境 lists them; Doctor reports an update that keeps failing. Fixed the Codex version reading, which never matched newer CLIs.

## 2026-12-12 - v0.21.0: Pluggable Slot × Widget Engine, Realtime AI UI Customization Protocol, First-Principles Per-CLI Context Ring & Master-Detail Drilldown

- **全界面可插拔 Slot × Widget 引擎与 AI 实时运行时定制协议 (`src/ui-layout-schema.js`, `src/ui-mcp.js`, `src/ui-config.js`, `public/widget-registry.js`, `public/slot-renderer.js`, `public/layout-editor.js`, `public/popover-ui.js`)**:
  - Abstracted all 20 UI controls (`upload`, `slash`, `perm`, `context`, `compact`, `model`, `files`, `terminal`, `browser`, `side`, `git`, `workbench`, `daily`, `todos`, `memory`, `tasks`, `monitor`, `notify`, `usage`, `settings`) into a declarative single-source-of-truth registry movable across 4 slots (`composer_bar`, `composer_plus`, `topbar_tools`, `topbar_menu`) or hidden, with independent `desktop` and `touch` layouts and guaranteed `/` & `Cmd+K` reachability.
  - Added flat zero-`oneOf` MCP layout tools (`edit_ui_layout`, `undo_ui_config`, `get_ui_config`, `reset_ui_config`, `get_platform_capabilities`), auto-allowed across Claude/Codex/Antigravity, with atomic transactions, per-surface capacity invariants, 30-step persistent undo stack (`ui-config-history.json`), instant SSE hot-re-rendering, and a Top-Layer (`popover="manual"`) 8-second Undo Toast that stays visible even above open modal dialogs.
  - Shipped a dual-surface visual Layout Editor (`设置 › 外观与布局 › 界面控件与插槽布局`) with live 2-row wireframe preview, `<select>` slot switching, `↑↓` & cross-slot drag-and-drop, conditional rule cycling, and history rollback.
- **第一性原理多引擎上下文计量与动态环形图标 (`src/context-meter.js`, `src/stream.js`, `src/codex.js`, `src/gemini-runner.js`, `public/context-meter.js`, `public/context-meter.css`)**:
  - Eliminated fake `100%` context readings across all 3 engines: Antigravity reads `totalTokens/maxTokens` cleanly without compaction pollution; Claude Code captures true single-step `assistant.message.usage` and `compact_boundary.post_tokens` (never falling through to cumulative billing `m.usage`); Codex drops double-counted `cachedInputTokens` and displays native remaining percentage (`剩 XX%`, effective window); strict same-session-lineage isolation prevents stale cross-engine leakage.
  - Replaced mismatched static icons with a dynamic pure-DOM SVG progress ring (`ctx-ring`) and a zero-latency lightweight Context Popover (`#ctx-pop`) supporting 1-tap compaction (`摘要压缩并续接` / `压缩上下文`) and `/status` drill-in.
- **工作台与系统设置 Master-Detail 多级目录重构 (`public/drilldown.js`, `public/drilldown.css`, `public/center.js`, `public/todolist.js`, `public/daily.js`, `public/memory.js`, `public/memory-detail.js`, `public/tasks.js`, `public/task-form.js`, `public/monitor.js`, `public/settings.js`, `public/ui-customizer.js`)**:
  - Replaced the cramped mobile bottom 3-card bar in Workbench with a clean grouped L1 directory (`日常规划` / `AI 与运维`) drilling into L2 scannable 1–2 line clamped lists and L3 full detail/editor pages (eliminating 15-line inline todo walls of text, inline memory/task/monitor walls, and stacked CLI snippets).
  - Refactored all 5 Settings categories into concise L2 overviews (≤ 1.2 screens) with 13 lazy-loaded L3 sub-pages, Chrome CloseWatcher-safe `cancel` Escape pop, and optically centered overlap-free headers.
- **全站真实浏览器 E2E 几何与深浅色缺陷清零 (`public/usage.css`, `public/usage.js`, `public/settings.css`, `public/palette.css`, `public/wave2.css`, `public/style.css`, `public/ecosystem-ui.js`, `public/version.js`, `scripts/e2e-ui-audit.mjs`)**:
  - Fixed Usage Dashboard tab vertical collapse (`4px` slivers) by moving `.us-body` from CSS Grid to flex column, eliminated 18 CSS Grid implicit-column overflow bombs, replaced 53 undefined `--fg`/`--fg-muted` tokens, fixed `aria-checked` highlight on 7d/30d analytics tabs, rendered inline Markdown in Changelog with zero `**` leakage, fixed `#mention-pop` styling, fixed mobile right-panel headers, and verified all 4 viewports (390/360/1440/1280 light & dark) via automated Playwright + Chrome E2E simulation.

## 2026-12-12 - v0.20.1: Clean Single-Row Mobile & Desktop Composer Bar, "+" Menu Permission Switcher & Mis-Tap Prevention

- **彻底净化输入框底部工具栏（移动端零挤压、零误触）(`public/palette.js`, `public/palette.css`, `public/extras.js`, `public/ui.css`, `src/ui-config.js`)**:
  - Removed the wrapping `上下文 XX%` and accidental-tap `一键压缩` pills from `.composer-bar` (fixing vertical character wrapping next to the Send button on mobile screens); live context percentage (`上下文与花费（已用 XX%）`) and deliberate `/compact` (only when idle, ≥75%, and supported by the active engine) now live safely inside the `+` menu.
  - Moved Permission Mode switching (`逐条确认 / 自动改文件 / 自动判断 / 完全放行`) directly into the `+` menu as an inline 1-tap submenu (`权限模式：… ›`) instead of cluttering the composer bar.
  - Changed the `standard` preset default to `composer.showPermChip: false` and hid both `#perm-chip` and redundant `#composer-model` on mobile/touch viewports (where the active model is already displayed in the top bar), with `flex-wrap: nowrap` / `white-space: nowrap` enforced across all composer bar items.

## 2026-12-12 - v0.20.0: Unified Devices & Watchers, Extensions/MCP/Skills Manager, Doctor Self-Healing, Usage Attribution Ledger, BrowserOS Native Toolbar, Sandboxed Artifacts, Table/Lightbox/Tail Reader & Complete PWA

- **统一设备注册表、SSH Include 支持与离线盯梢提醒 (`src/ssh-config.js`, `src/devices.js`, `src/machines.js`, `src/remote-runtimes.js`, `src/monitor.js`, `public/monitor.js`)**:
  - Replaced plain single-file SSH alias parsing across `machines`, `remote-runtimes`, and `monitor` with a cycle-safe recursive `Include` parser (`src/ssh-config.js`) supporting relative globs and `~` expansion.
  - Built `DeviceRegistry` (`GET /api/devices`, `POST /api/devices/watchers`) unifying SFTP machines, remote AI runtimes, device monitor state, link health, local Antigravity CLI active sessions, 1-click 「掉线提醒」 (dispatched through `NotificationHub`), and 1-click 「AI 诊断」.
- **跨引擎扩展、MCP 服务与技能发现管理 (`src/extensions.js`, `src/routes-ecosystem.js`, `public/ecosystem-ui.js`, `public/settings.js`)**:
  - Auto-discovers builtin and user MCP servers, installed `SKILL.md` skills, and global rule files (`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`) across Claude Code, Codex, and Antigravity with persistent enable/disable toggles (`GET /api/extensions`, `PUT /api/extensions/toggle`) inside Settings › AI 服务与记忆.
- **环境健康体检与首次配置引导 (`src/doctor.js`, `public/ecosystem-ui.js`, `public/settings.js`)**:
  - Added `GET /api/doctor` (also reachable via `/doctor` & `Cmd+K`) inspecting Node.js version, server free memory, ready AI engines (`needsSetup`), `initial-login-secret` hygiene, Python3 PTY support, BrowserOS, push channels, and SSH host discovery, with 1-click 「让 AI 协助排查」.
- **7 天 / 30 天本地用量与花费归因账本 (`src/usage-analytics.js`, `public/ecosystem-ui.js`, `public/usage.js`)**:
  - Persists every settled run's provider, model, project, tokens, costUsd, duration, and scheduled flag into `<dataDir>/usage-ledger.jsonl` (`GET /api/usage/analytics?days=7|30`) and renders KPI cards + provider/model/project attribution bars inside the Usage Dashboard.
- **云端浏览器原生控制条与一键截屏发给 AI (`src/browser-control.js`, `public/browser-toolbar.js`, `public/browser.js`, `public/attachments.js`)**:
  - Added native Back / Forward / Reload / Address bar / Tab switcher / New & Close tab controls over BrowserOS CDP (`/api/browser/control/*`), plus 1-click 「截屏发给 AI」 that captures the active page to PNG and injects it straight into the composer attachment bar.
- **阅读器、隔离沙箱预览、分享与导出增强 (`public/artifact-sandbox.js`, `public/reader-table.js`, `public/reader.js`, `public/reader-lightbox.js`, `src/preview.js`, `src/shares.js`, `public/share.js`, `public/extras.js`)**:
  - Added opaque-origin interactive Artifact Sandbox (`sandbox="allow-scripts allow-forms"`, strictly without `allow-same-origin`) for fenced `html`/`svg` code blocks in chat and HTML/SVG files in the File Reader.
  - Upgraded CSV/TSV & Excel previews with live keyword row filtering and clickable numeric-aware column sorting (`public/reader-table.js`); upgraded `#image-viewer` with zoom (`+`/`-`/wheel/double-click), 90° rotate, and direct download; added `查看尾部 (tail)` 512 KB tail-read toggle for large log files (`?tail=1`).
  - Upgraded read-only shares with expiration (`24h / 7d / 30d / permanent`), strict whitelisted media serving (`/api/share/:token/media/:uploadId`) for inline images and `show_file` attachments, Print/PDF export on `/s/:token`, and full conversation JSON export (`/export-json`).
- **完整 PWA 体验 (`public/icon-192.png`, `public/icon-512.png`, `public/manifest.webmanifest`, `public/sw.js`, `public/chat-actions.js`)**:
  - Added standard + maskable 192px/512px PNG app icons, `apple-touch-icon`, app shortcuts, Web Share Target (`?shared_title=&shared_text=&shared_url=` pre-filling the composer), and static shell caching in `sw.js` (strictly bypassing `/api/*` and live streams).

## 2026-12-12 - v0.19.0: Interactive PTY Terminal, Deep Projects + Git + Turn Checkpoints, Local Daily Planner & Todo Unification, Governed Memory Hub & Auth/Policy/Audit

- **真实交互式 PTY 终端（本机与 SSH 远程）(`src/pty-session.js`, `src/routes-terminal-ws.js`, `public/term-pty.js`)**:
  - Added genuine stateful PTY sessions over WebSocket (`/api/pty/:id/ws`) using a zero-dependency Python3 `pty`/`termios` bridge for local Linux shells (`TERM=xterm-256color`, live resize, persistent `export`/venv) and `ssh -tt` directly into remote projects' real hosts & directories.
  - Built multi-tab PTY management inside the Terminal panel with ANSI color rendering, desktop keyboard capture, and a touch-friendly mobile virtual keybar (`Tab / Ctrl+C / Ctrl+D / Esc / ↑↓←→ / Ctrl+L`).
- **深度项目配置、Git 工作区与 Turn 级文件快照回滚 (`src/project-config.js`, `src/project-git.js`, `src/checkpoints.js`, `src/routes-git.js`, `public/project-settings.js`, `public/git-panel.js`)**:
  - Added per-project cross-engine Custom Instructions, Pinned Reference Files, and default permission mode stored cleanly in `<dataDir>/project-configs/` (zero repo dotfile pollution) and injected automatically across Claude, Codex, and Antigravity.
  - Added Git branch/status/Unified Diff viewer, stage/unstage/discard, commit, and recent commit log directly from the sidebar project menu and `Cmd+K`.
  - Added non-polluting Turn-level Checkpoints (`refs/mambabot/turn-<id>` for Git repos + content-addressed blob snapshots for non-Git folders) with Diff review and 1-click Revert (creating an automatic pre-revert safety backup).
- **个人效率系统四方打通：内置本地日计划 + 增强待办 + 实时同步 (`src/local-planner.js`, `src/todos.js`, `src/routes-center.js`, `public/daily.js`, `public/todolist.js`)**:
  - Shipped a zero-config built-in `LocalPlanner` (`<dataDir>/planner/YYYY-MM-DD.json`) with web time-block creation and `get_daily_plan` / `add_daily_block` / `checkin_daily_task` MCP tools so users without an external `AW_PLANNER_URL` get a complete Daily Planner out of the box; fixed the 60s full-DOM wipe bug in `daily.js` and surfaced same-day scheduled tasks.
  - Upgraded Todos with priority, project/tags, source/linked conversation links, search/filter, 1-click 「交给 AI 执行」 / 「转为定时任务」, and real-time `todos` / `daily` SSE updates.
- **共享协作记忆中心治理升级 (`src/memory-ops.js`, `src/memory-hub.js`, `src/routes-memory.js`, `public/memory.js`)**:
  - Added CJK Bigram hybrid search, project-scoped memory cards, real body snapshots in version history with 1-click rollback, 3-way conflict resolution (`保留本地 / 采纳远端 / 合并`), injection budget visibility & >4-pinned/truncation warnings (surfaced in Memory Hub and `/status`), archived card management (excluded from the 400-card active cap), and `push` support in `memory-bridge.mjs`.
- **认证主权、细粒度权限策略、操作审计与全量备份 (`src/auth.js`, `src/policy.js`, `src/audit.js`, `src/backup.js`, `src/routes-security.js`, `public/security-ui.js`)**:
  - Added web login-secret rotation (`POST /api/auth/password`, automatically removing plaintext `initial-login-secret`), multi-device active session listing & remote kick, portable `.tar.gz` full data backup download (`GET /api/security/backup`), declarative scoped tool permission rules (`allow / ask / deny`), and append-only cross-conversation security audit logging (`audit.jsonl`).

## 2026-12-12 - v0.18.0: Notification & Push Hub, Scheduled Task Observability, Full-Text Search & Cmd+K, Unified Diff, Writable Project Files & Multi-Tab Sync

- **统一通知中心与多通道服务端主动外推 (`src/notify.js`, `src/routes-notify.js`, `public/notify-ui.js`, `public/sw.js`)**:
  - Added Service Worker (`public/sw.js`) notification delivery with click deep-linking (`/#<convId>`) and App Badge support, fixing broken OS notifications on Android Chrome.
  - Built a persistent Notification Inbox (`#notify-btn` / `#notify-pop`) and server-side outbound push channels (**Bark / ntfy / Telegram / 飞书 / 钉钉 / 企业微信 / Webhook**) with severity routing (`urgent` approvals & browser human-help bypass quiet hours), secret masking, and 1-click test push in Settings › 连接与通知.
- **定时任务闭环可观测与单次调度 (`src/task-runs.js`, `src/schedule.js`, `public/tasks.js`)**:
  - Replaced fire-and-forget `ok` status with real settled execution tracking (`running` → `done` / `error` / `timeout` / `stopped`) persisted in `task-runs.jsonl` (duration, cost, tokens, success rate) and viewable in-sheet via `GET /api/tasks/:id/runs` + real-time SSE refresh.
  - Added one-shot scheduled tasks (`scheduleKind: 'once'` with `runAt`, auto-disabling after firing), per-task `projectId`, `permissionMode`, `timeoutSec` hard kill guard, `notifyMode`, and `run_scheduled_task` / `list_task_runs` MCP tools.
- **对话全栈升级：Cmd+K 全局命令面板、对话内搜索、消息级分叉/修剪、实时多端同步 (`src/search.js`, `src/routes-chat-extra.js`, `public/palette.js`, `public/chat-actions.js`, `public/sidebar.js`)**:
  - Upgraded search to multi-term AND across titles, messages, tool inputs/outputs, attachments, and `/btw` (eliminating title short-circuit), with deep-jump `?around=<messageId>` history window loading and in-chat `Cmd/Ctrl+F` search bar.
  - Added zero-cost live Context Meter pill in the composer with 1-click `/compact` at ≥75%, `@file` / `#memory` inline autocomplete, oversized paste (>18KB) auto-upload as `.txt`, one-off switch-model Regenerate menu, message-level Fork to standalone conversation, turn Delete, Archive / Move Project, batch selection actions, and distinct sidebar status indicators (`待审批 / 运行中 / 出错 / 未读`).
  - Decoupled emergency red Stop (always stops without sending draft) from the explicit Steer (`打断并发送`) button; added cross-tab draft & uploaded-attachment persistence (`public/drafts.js`) and generalized selection bar (`[引用]` + `[旁路提问]`) across messages, file reader, and terminal (`public/quote.js`).
  - Wired real-time `conv` SSE events so multiple tabs/devices stay synchronized on titles, creations, deletions, running status, and approvals.
- **工具 Diff 渲染与可读写项目文件工作区 (`public/tool-view.js`, `src/file-ops.js`, `src/file-search.js`, `src/routes-fileops.js`, `public/file-editor.js`)**:
  - Added structured LCS red/green Unified Diff cards for `Edit` / `Write` / `MultiEdit` tool calls and approval cards, plus expandable, line-searchable, copyable tool outputs (removing the dead-end 2000-char slice).
  - Upgraded the File Panel to a writable workspace with inline text/code editing (`Ctrl+S` + `expectedMtimeMs` 409 conflict lock), create file/folder, rename/move, soft-delete to `.mambabot-trash/`, drag-and-drop folder upload, and project filename fuzzy search + `rg`/streaming content grep.

## 2026-12-12 - v0.17.0: Lifecycle-fading UX, split Usage & categorized Settings, traditional Account menu, Version system & core bug fixes

- **时间周期 / 成熟度渐进退隐 × 用户水平层级 (`src/lifecycle.js`, `public/ui-prefs.js`, `public/ui-customizer.js`)**: tracks zero-PII dual-source usage maturity (`onboarding` → `familiar` → `veteran`, monotonic so upgrading veterans are never misclassified as newbies). Composer shortcut hint (using `(hover: hover) and (pointer: fine)` capability detection instead of viewport width), blank-screen subtitle, and consumable onboarding starters automatically fade out as familiarity grows to eliminate visual fatigue, with full user override (`自动退隐 / 始终显示 / 极简静默`) in Settings.
- **彻底拆分独立「额度与用量」与分类分栏「设置」 (`public/usage.js`, `public/settings.js`, `public/settings-sections.js`, `public/settings.css`, `public/usage.css`)**:
  - Separated high-frequency real-time quota monitoring into a dedicated `#usage-dialog` (single-request multi-service switcher, account identity + CLI version strip, quota cards, reset cards, and `/status` link).
  - Rebuilt `#settings-dialog` into 5 clean categories (`外观与布局 / AI 服务与记忆 / 权限与安全 / 连接与通知 / 版本与账户`) with desktop 2-column navigation and mobile drill-down directory, lazy-rendering only the active tab.
- **重构左下角「账户菜单」与「工作台」心智边界 (`public/account-menu.js`, `public/center.js`, `public/center-modules.js`)**: restored a conventional bottom-left Account trigger (avatar, active service/plan, quota/version glance, inline theme switch, Usage, Settings, Version & Updates, and calm Safe Sign-Out), cleanly separated from the personal productivity Workbench (`工作台`: 每日任务 / 待办清单 / 共享记忆 / 定时任务 / 设备监控).
- **平台版本与更新日志体系 (`src/version.js`, `public/version.js`)**: single source of truth from `package.json` + structured `CHANGELOG.md` parsing, non-blocking ETag-cached update check, SemVer-validated read/dismiss persistence (`version-check.json`), and live SSE unread/update badge sync.
- **10 项全平台实锤 Bug 清零与底层卫生 (`public/model-picker.js`, `public/markdown.js`, `src/routes-chat.js`, `src/proc.js`, `src/machines.js`, `src/codex.js`)**:
  - Fixed per-conversation model switches silently overwriting global default `/api/prefs` (now strictly scoped to the open chat, with an explicit `设为新对话默认` link).
  - Fixed dead `copy-code` buttons in `/btw` side panel and File Reader via a unified document-level handler, and enabled syntax highlighting on shared pages (`public/share.js`).
  - Fixed CommonMark nested code fence truncation (`markdown.js` 4-backtick fences).
  - Fixed Codex `commandExecution` being invisible in the Terminal panel and leaking raw English tool names; terminal now displays the real engine name.
  - Fixed remote AI runs skipping SFTP upload for image-only / >5MB image attachments, remote manual refresh hitting the 10s directory cache (`force=1`), and non-Windows (Linux/macOS) remote path links 404ing.
  - Fixed `regenerate` weak-network idempotency (`clientId` dedup), Settings provider connection re-checks bypassing stale caches (`force: true`), and stripped internal `AW_*` management env vars from local CLI and terminal child processes (`sanitizeChildEnv`).
  - Extracted `src/runtime-manager.js` and `public/model-picker.js`, keeping every module well within the 600-line and zero-cycle architectural guardrails.

## 2026-12-11 - v0.16.0: Good on a poor connection: uploads, downloads, every service through a restart

- **图片先压缩再上传 (`public/image-prep.js`, `public/attachments.js`)**: a picture is redrawn in the page (longest side 2048 px, WebP, JPEG where the browser cannot write that) and sent like that when it is smaller; a 5.9 MB 4K screenshot became 250 KB. Long phone screenshots keep their width, so the text stays readable; GIFs and animated pictures are left alone; HEIC photos become a format the models read. A tap on 已压缩 sends the original instead.
- **上传有进度、能续传 (`public/upload.js`, `src/uploads.js`)**: files go in pieces that add up on the server, so a lost connection or a restart costs only what was under way. This also fixes uploads that could never succeed: the server ends any request after 60 seconds, so on a slow line anything above a few MB was cut off every time.
- **下载有进度、能续传 (`public/download.js`)**: downloads from the reader show how far they are and how long they still take, and go on from the last byte after a break. Files now carry an ETag, so a download is never put together from two versions, and opening an unchanged file again sends nothing.
- **Codex 和 Antigravity 的回复也能跨重启 (`src/codex.js`, `src/gemini-runner.js`)**: like Claude's, their replies now run under the run host and continue after MambaBot restarts or crashes, with queued messages and waiting approvals. Deploys no longer wait for them.
- **传文件不再挤占聊天 (`src/lanes.js`)**: copies to the owner's computers are held to what the line carries and pause while a chat connects. On a line of 7 KB/s a chat used to time out during a copy; it now connects as fast as without one. Copies also get the time a slow line needs, and a file wanted twice is fetched once.
- `scripts/net-tune.sh`: switches the server to BBR, for lines that lose packets (owner's decision, it affects the whole machine).

## 2026-12-11 - v0.15.0: Steady connections: replies outlive dropped networks and restarts

- **回复不再因断线或重启中断 (`src/run-host.cjs`, `src/run-link.js`, `src/run-recovery.js`)**: a reply's CLI now belongs to a small run host instead of being a child of the web server or of an SSH session. Output and input are numbered by byte, so a lost connection to another computer is picked up exactly where it was, with nothing missing and nothing twice. The reply shows 正在重连 meanwhile and goes on over there for up to 10 minutes. A Claude reply, on this server or another computer, also continues when MambaBot restarts or crashes, including an approval that was waiting. On Windows the host is started through WMI, because everything else an SSH session starts ends with it. `AW_DURABLE_RUNS=0` turns this off.
- **网页自动恢复 (`public/live.js`)**: every event stream of the page now shares one connection state. A break, a 502 during a restart, or 40 s of silence (a connection that only looks alive, common after a phone sleeps) is noticed, retried with growing pauses and continued from the newest event. Unlocking the phone or getting the network back checks at once. Heartbeats are now real events, as a page cannot see SSE comments.
- **不丢消息、不重复发送 (`public/outbox.js`, `src/idempotency.js`)**: sending waits for the network and tries again by itself for up to 2 minutes. Every message carries its own id, so one whose answer was lost is never taken twice, also across a restart. (Browsers silently repeat a POST on a broken connection, which used to create duplicates.)
- **修复一处会让整个服务崩溃的问题**: tapping 打断并立即发送 just after a reply had ended raised an unhandled rejection that ended the server, and every running reply with it.
- **部署不再等所有回复结束**: `scripts/deploy.sh` waits only for replies that a restart would end (Codex and Antigravity; `scripts/running.mjs`).
- **连接健康**: the device monitor shows how often connections broke in the last 7 days and how they recovered (`src/link-stats.js`).

## 2026-12-11 - v0.14.0: Governed local-first collaborative memory hub & scheduled conversation distillation

- **嵌入式去中心化共享协作记忆中心 (`src/memory-hub.js`, `src/routes-memory.js`, `public/memory.js`, `public/memory.css`)**:
  - Local-first plain Markdown cards with SHA-256 content-addressed revisions (`<dataDir>/memory/cards/*.md`, `index.json`, `oplog.jsonl`), cognitive tiers (`profile` / `project` / `lesson` / `distilled` / `shared`), private-vs-shared isolation, optimistic concurrency (`baseRev` -> `409`), temporal supersession (`supersedes`), and full provenance + version history (informed by CoALA, Mem0, Zep, Collaborative Memory `arXiv:2505.18279`, and MemClaw/ArgusFleet `arXiv:2606.24535`).
  - **跨电脑 / 跨 CLI / 跨 AI 厂商一键快速插拔**: automatically shares memory across MambaBot's Claude Code, Codex, and Antigravity runs (via Letta/MemGPT-style bounded core brief injection + `assistant-tasks` MCP tools `memory_list`, `memory_read`, `memory_search`, `memory_upsert`, `memory_archive`, `memory_distill_status`). External computers & CLIs (Claude Code, Codex, Antigravity, Cursor, peer nodes) plug in via scoped, revocable Bearer tokens (`POST /api/memory/mcp` Streamable HTTP MCP, `GET/POST /api/memory/sync` conflict-preserving bidirectional sync, and `GET /api/memory/bridge.mjs` zero-dependency CLI managed-block sync script).
- **定时对话与用户问题蒸馏 (`src/memory-distill.js`)**: periodically (default every 3 days, configurable `每天 / 每 3 天 / 每周 / 仅手动`) and on-demand distills recent conversations and recurring user questions/preferences into structured shared cards with automatic secret redaction, immutable provenance, and 1-click AI deep semantic consolidation—never modifying raw chats.
- **全部默认开启、全部由用户自由开关 (`src/ui-config.js`, `public/ui-customizer.js`, `public/center-modules.js`)**: added `memory` module and granular `uiConfig.memory` switches (`enabled`, `autoInject`, `autoDistill`, `distillDays`, `shareAcrossAgents`, `remoteSync`), configurable in Settings, User Center, or conversationally via AI. Mobile User Center tools grid adapts cleanly to 2×2 when 4 tools are active.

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
