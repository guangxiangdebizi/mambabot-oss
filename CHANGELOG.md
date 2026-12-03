# Changelog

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
- Remote folder picker (新建项目 on a 远程机器) works like a file manager: a path bar to jump back up, folders with an arrow to open, the folder's files greyed out to recognise it, and "将使用：<folder>" for the folder that will be used. The previous list stays (dimmed) while the next folder loads, folders already seen open instantly, the next dialog starts where the last one ended, and an offline PC gets a 重试 button.
- Faster remote browsing: `sftp` always passes `-oControlMaster no`, so the shared SSH connection the listings were meant to reuse was never opened and every folder paid a fresh SSH handshake. A background `ssh -MNf` master is now opened first (at most one at a time per machine, kept 120 s after the last request), and the real paths of the allowed roots are remembered for 10 minutes, so a listing resolves only its target. Through the reverse tunnel to a PC in China a folder takes about 3.4 s instead of 5.8 s; this also speeds up the file panel and file previews of remote projects.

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
