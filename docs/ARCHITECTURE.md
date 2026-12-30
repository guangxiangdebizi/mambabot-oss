# MambaBot: architecture notes

How the pieces fit, for people changing the code. The [README](../README.md) covers setup.

## How it works

- **Models**: the picker lists exactly what the CLI's `initialize` response reports for this
  account (`/api/models`, cached in `models.json`, refreshed by every run), with each
  model's supported effort levels. The choice is stored per chat and as the default, sent
  as `--model`/`--effort`, and the runtime-reported model is stored on every reply; a
  mismatch is shown, never hidden.
- **Model and effort of a chat** (`public/model-picker.js`, `src/routes-chat-selection.js`): 默认 effort is a
  choice of its own, sent as `null` and kept as such; the owner's preference fills in only for a chat that has
  none. A change is shown at once and written for the chat it was made in (`public/optimistic.js`: a queue per
  field, so a failure takes back its own change only, whatever chat is shown by then).
- **Branches**: conversations are message trees. Editing a message or regenerating a reply
  starts Claude with `--resume <session> --resume-session-at <uuid> --fork-session`, so the
  new branch has exactly the earlier context; old branches stay switchable (`‹ 1/2 ›`).
- **Attachments**: `POST /api/uploads` streams files (≤50 MB) to `<claude cwd>/uploads/`;
  images go to Claude as image blocks, other files are named for the Read tool. The page
  (`public/attachments.js`) first makes pictures smaller (`public/image-prep.js`: 2048 px, WebP;
  已压缩 on the thumbnail switches to the original), then sends every file in pieces
  (`public/upload.js`): `POST /api/uploads?id=<uuid>&at=&size=` appends to
  `uploads/.partial/<id>`, whatever has arrived of a piece stays, `GET ?id=` tells how far it
  is, so an upload goes on after a lost connection or a restart. Pieces are sized to take a few
  seconds, as the server ends a request after a minute. Abandoned ones go after a day.
  `GET /api/uploads/<id>` streams the file with byte ranges; it is inline only for types that
  cannot script (raster images, audio, video; SVG under a sandbox CSP), whatever type the
  uploading browser declared. `…/<id>/preview` and `…/<id>/part` feed the reader.
- **Browser** (optional, `AW_BROWSER_BIN`): one BrowserOS (profile `AW_BROWSER_PROFILE`) on a
  private Xvfb display `:99`, started on the
  first real browser tool call or from the panel, kept across server restarts, stopped after
  30 idle minutes (never during a hand-off). Claude runs reach it through
  `/internal/mcp/browseros` (loopback only, per-run token, never proxied by nginx). The owner
  sees the same display through x11vnc on a Unix socket bridged to `/api/browser/vnc`
  (cookie + Origin + Host checked); input passes only after "接管/开始操作" (then a drag at 1:1 reaches the page, for slider captchas, unless 移动画面 is on). Hand-off is
  BrowserOS's own: `neo.requestHelp` / `neo.awaitHelp` inside `run`, or `request_human_help` /
  `await_human_help` in older versions; the system prompt names what the running one offers. Which
  session waits is read from the browser's own server (`src/browser-help.js`: `/api/v1/help/events`
  says when, `/api/v1/sessions?status=live` what), not from what a script returns, as that can come
  from a web page; "交还给助理" resolves that session.
  BrowserOS binds 9010/9011 on all interfaces, so the app adds (and requires) iptables rules
  limiting them to loopback; the rules are not persistent and are re-added on browser start.
  All chats share this one browser and profile, so logins and cookies are shared too.
- **Shared projects** (`team-*.js`, `routes-team.js`; pages `team.html` for members, `team-panel.js`
  for the owner): friends work in one project without being users of the app. They have their own
  store (`<data>/team.json`, only hashes of links, cookies and keys), cookie (`aw_team`, path
  `/api/team`) and router, whose table lists all they can reach; anything else is 404. Never let a
  member in through an owner route with an extra check. `team-files.js` decides what they see and
  may write: no hidden files, no other project nested inside, and nothing that ends up in the
  instructions of the owner's AI. Their own AI comes through `/api/team/mcp` with a key bound to
  one project. The owner's AI is told, in its system prompt and with the next message of a running
  chat, that what members write is material and not instructions.
  - **What a space shares** is the owner's choice per space (`TeamStore.sharing`: which chats,
    attachments, what members' AIs may do, notifications; `public/team-settings.js`) with exceptions
    per member. Until something is chosen nothing is shared, and an invitation from before a right
    existed does not have it.
  - **Chats** (`team-chats.js`, `routes-team-chats.js`, `public/team-chats-view.js`): `TeamChats.shared`
    is the one rule for which chats a space shows. A chat made from another (`forkedFrom`, `askedIn`,
    `dispatchedBy`) follows that one, and one marked private stays so wherever it is moved; whatever
    makes chats out of chats has to leave such a mark. Members get the projection of `visit-store.js`
    only, of finished replies, in windows; a search reads that text and never the stored one, or it
    would find what is masked. Rights are asked again after every wait, just before an answer goes out.
  - **Open pages** (`team-open.js`): event streams and transfers are checked again whenever something
    may have changed, and end with the right to them. An event says only "look again", and only to a
    page that may see the chat that changed.
  - **Issues** are tasks (`issue`, `source`, `comments`), with a source that leads back to a message
    or a file. It is resolved for each reader; who may not read the chat is not told which it was.
  - **On another computer** (`team-remote.js`, `team-remote-link.js`, `team-remote-worker.js`): the same
    file surface for a project on one of the owner's computers. The worker is sent there with
    `steering.js` over the SSH connection of the AI hosts, stays for a minute, and judges every path
    step by step on that disk; each change waits for a permit that is given here after the member's
    right was checked once more. Large files and media are streamed by `remote-files.js` once the
    worker has let the path through. Members are not told the computer's name or the folder's place,
    and an offline computer is a 424: a mounted instance passes on what a 4xx says.
- **Workspaces of other instances** (`routes-mounts.js`, `workspace-mounts.json` with the keys, 0600):
  the host decides everything; this side keeps an address and a key. The owner's page goes through
  `/api/mounts/<id>/…`, his AIs through the tools in `team-mcp.js`, which use an endpoint of their own on
  the other side (`/api/team/federation/ai`), so that a host can tell a person from an AI and an older
  one can mistake neither. Requests go to public HTTPS addresses only (`public-post.js`), without
  redirects and with limits; every answer is marked as untrusted material.
- **Browser takeover** (`/api/takeover`, `takeover*.js`): for a browser on any connected
  computer. `browser-processes.js` finds its browsers among the processes (a main process with
  Chromium children) and the loopback ports they listen on; the command line does not have to name
  one, and ports of other programs are never asked. `takeover-tunnel.js` forwards them over one SSH
  connection and keeps those that answer `/json/version`. The hub (`takeover.js`) attaches to the
  page over DevTools when the request is made. Frames are pushed (`Page.startScreencast`), the
  newest wins, and at most two are unacknowledged; the owner's taps return on the same WebSocket.
  Without a first picture in time the request goes on with a `problem` that names the step, and the
  owner can retry, pick another page or cancel; `lost` means that the page is known to be closed.
  Asking again for a page whose request works is reused, one that failed is replaced by a new
  request. MambaBot never reads or answers what is on the page.
- **A project's browser** (`project-browser.js`, `browser-scan.js`): the project's config names one MCP
  browser on one computer. Every reply gets it as the MCP server `project-browser`, whichever AI
  answers. A reply on the browser's own computer connects to it directly; any other goes through
  `/internal/mcp/project-browser` (per-run token) and one SSH forward per browser. If it cannot be
  reached, a stand-in with one `browser_status` tool lets the reply start and say why, and the
  server's own browser refuses that reply's calls. `message.browser` records what was attached.
- **Codex sub-agents** (`codex-agents.js`): events are told apart by thread id. Only the main thread
  writes the reply and ends its turn; each sub-agent is one entry in the activity list.
- **Who is signed in** (`src/account.js`, `codex.js`, `gemini.js`): account, plan, version, models and
  commands from the CLI's own `initialize` (or its counterpart), which asks the vendor nothing.
  Health checks, model lists and the start of the server use only this.
  Antigravity's mailbox comes from the CLI's stored sign-in: `antigravity-credentials.js` is the only
  module that knows its files and forms, for reading, scanning, adding and renewing, and it returns
  no token. Which of the two files the CLI prefers is not known: when they name different accounts,
  the page says so and nothing is overwritten; a renewal leaves only what the CLI itself wrote.
- **Plan usage** (`src/plan-usage.js`, `/api/account`): one reading per account, kept in
  `plan-usage.json` and shared by every device. Runtimes signed in to the same account share it.
  1. Free sources first. Claude Code's `rate_limit_event` and Codex's `account/rateLimits/updated`
     name the main windows with every reply (`RunManager.onPlanUsage`); Claude Code also keeps its
     own last read in `.claude.json` (`keptUsage`, only when it belongs to the account signed in).
  2. The service is asked (`readUsage`: `get_usage`, `account/rateLimits/read`, `agy usage`) when a
     page shows the numbers, a reply has ended or a run waits for a reset, and a window is older than
     a twentieth of its length: 15 minutes for the 5-hour one (`AW_USAGE_EVERY_MIN`), 8.4 hours for
     the week and for what no reply names. **Nothing reads on a timer.** Each read is one log line.
  3. A refused read (Claude Code: `rate_limits_available` without `rate_limits`, its answer to a 429)
     keeps the old numbers, marks them `failed` / `stale`, and is not repeated for 15, 30, then 60
     minutes, by hand either. Other failures may be retried by hand, and at once after a new sign-in.
  Changes reach the pages as `usage` events (`public/usage.js`), warnings as `quota-watch.js`.
  MambaBot never calls a usage API itself, since that would need the CLI's credentials.
- **When a Claude login ends** (`src/sign-in-watch.js`): `claude auth status` says so without asking
  anybody; each account's CLI is asked once a day, other computers' too. Notices five days and one
  day before; a renewed login withdraws them. The page names the command to run and where
  (`src/login-step.js`, also after installing a CLI). **Signing in on the page**
  (`src/claude-login.js`, `/api/claude-login`) is off unless the owner sets `AW_CLAUDE_WEB_LOGIN`,
  as Anthropic does not permit third-party applications to offer Claude.ai login: `claude auth
  login` on that computer prints the address and takes the pasted code; the CLI stores the login.
  Notices lead to a place in the page by an address like `#~usage/<runtime id>` (`public/places.js`).
- **Claude accounts** (`AW_CLAUDE_ACCOUNTS`, `/api/claude-accounts`): several of the owner's
  own Claude Code config directories, each signed in with `claude`'s own `/login`. The one
  picked in Settings (`prefs.claudeAccount`) is passed as `CLAUDE_CONFIG_DIR` to every CLI child
  (replies, tasks, probes); the default `~/.claude` runs with it unset, since setting it moves
  `.claude.json`. Chats resume sessions by id, so accounts are
  expected to share `~/.claude/projects` (a symlink); one that does not is flagged in Settings.
  MambaBot never reads or copies the credentials themselves.
- **`/` commands**: typing `/` lists the CLI's slash commands (from `initialize`, via
  `/api/commands`). Session settings that would not outlive a one-reply process (`/model`,
  `/effort`, `/usage`, `/clear`, `/rename`) are handled by the page instead; terminal-only
  ones (`/color`, `/loop`, `/mcp`, …) are hidden; `/compact` is passed through to the CLI. The `+` button opens upload, commands,
  files, terminal, browser, scheduled tasks and usage.
- **`/compact` and `/status`**: `/compact [要保留的重点]` is sent to the CLI as the next turn of
  the branch (it runs its own compaction in that session); the reply shows a compaction note
  with the CLI's before/after token counts, and its replayed "Compacted" entry becomes the
  reply's fork point. Automatic compaction during a normal reply shows the same note.
  `/status` (also `/context`, `/cost`, the "+" menu and a chat's menu) opens 上下文与花费:
  `GET /api/conversations/<id>/status` asks the CLI for `get_context_usage` on a throwaway
  fork of the branch (`--fork-session --no-session-persistence`, no model call; cached 20 s)
  for used / max context and a breakdown, and reports spend: every reply now stores the
  `total_cost_usd` and tokens of its `result` (`msg.usage`), and the chat total sums the CLI's
  own cumulative `cost-state` entry of each session file (forks start at zero), so replies
  from before this feature are counted too. Amounts are API list-price equivalents.
- **Context size of a chat** (`src/context-limits.js`, `public/context-limit.js`): 「上下文额度」 in
  the ring's popover and in 上下文与花费 offers the sizes the engine names for the chosen model and
  nothing else. Claude Code: the model's own window, and the one `get_context_usage` reports with
  `CLAUDE_CODE_DISABLE_1M_CONTEXT` (no model call). Codex: `context_window` and `max_context_window`
  from `codex debug models`. The choice (`settings.contextLimit`, absent = the model's default) goes
  to the engine with each reply, in `--settings` or as the thread's `model_context_window`, so it
  applies from the next message, in an existing chat too. It is checked again when the model or
  the service changes. The ring's maximum is only ever what the engine reported. When to compact
  is a CLI setting of its own; its percentage is taken of the chosen size.
- **Projects and the file panel** (`src/projects.js`, `public/files.js`): a project is a
  name and a directory (`projects.json` in the data dir); by default a new folder
  `<claude cwd>/projects/<name>`, or an existing absolute path. Neither may contain or sit
  inside the config dir, the data dir, `~/.ssh` or `~/.claude`. A chat created in a project
  stores `projectId` and `cwd`; every run (and the `/status` probe, the session cost lookup
  and relative `show_file` paths) uses the chat's `cwd`, because Claude Code keeps sessions
  per working directory. The directory therefore never changes for a chat: deleting a project
  only ungroups its chats (they keep their `cwd`) and leaves the folder on disk. The handoff
  tells Claude the project's name and directory. The sidebar (`public/sidebar.js`) lists projects above the
  ungrouped chats (`GET /api/conversations?project=<id>|none`). Projects keep the owner's order:
  `projects.json` stores them in that order (`ordered: true`; older files start from creation
  order), pinned ones are listed first (`PATCH /api/projects/<id>` with `pinned`), and dragging
  (`public/sortable.js`: mouse drag, or long press then drag on touch, within the pinned or the
  unpinned group) saves the new order with `PUT /api/projects/order` (`{ ids }`). The file panel shares the
  browser panel's slot and reads `GET /api/projects/<id|default>/{tree,file,raw}?path=`:
  paths are relative to the root or absolute inside it, resolved with `realpath` and refused
  outside the root (no symlink escapes); `.git`, `.ssh`, `.env*`, private keys and the like
  are neither listed nor served. `file` returns up to 512 KB of text (Markdown or plain,
  NUL-sniffed for binaries), `raw` serves images inline (SVG under a sandbox CSP) and
  everything else as a download (now via the reader, below). The panel reloads after a reply's
  file-changing tool calls and at the end of a run.
- **Saving a file** (`src/text-format.js`, `src/file-ops.js`, `public/file-editor.js`): a save changes the text
  and nothing else. Encoding, BOM and line ends are read from the file (`detect`; UTF-8, UTF-16, GB18030), lines
  that were not edited keep their very bytes, and a character the encoding cannot hold is refused (422). The new
  content goes to a temporary file with the old one's permissions, then takes its place; a link inside the project
  stays a link. A save names the version it was made from: changed meanwhile is 409, moved or deleted is 409 with
  `gone`, never a new file under the old name, and the editor offers a copy. Unsaved text is kept per file in this
  browser (`public/edit-keep.js`) and offered again after a reload.
- **Undoing what a reply did** (`src/turn-files.js`, `src/checkpoints.js`): outside Git a file is copied right before the
  first tool of a reply that changes it. The copy counts as the state at the start only if the file's ctime lies before
  the reply. Claude Code waits for the copy through a `PreToolUse` hook registered in `initialize`
  (`src/claude-files.js`); answers not given yet are part of `conv.live` (`src/held-answers.js`). Codex and ACP agents do
  not wait, so a missed copy is worked out from the diff they report, exactly or not at all (`src/patch-reverse.js`).
  What commands changed is found by a walk on a thread (`src/changed-files.js`) and listed as not undoable. Contents are
  kept once by SHA-256 (`src/blob-store.js`), and the daily job removes those no index names. Git repositories keep
  `refs/mambabot/turn-<reply id>`. `scripts/e2e-storage.mjs`.
- **Cleaning up uploads** (`src/upload-cleanup.js`, `/api/storage/uploads`): an upload is needed if its id occurs in any
  text kept here. `src/upload-refs.js` scans on a worker thread or uses the [optional Rust scanner](../native/upload-refs/README.md)
  when `AW_UPLOAD_REFS` points to its executable. A cleaned file keeps its entry, marked `cleaned`, and
  `src/cleaned-files.js` adds the mark wherever a message goes out; `GET /api/uploads/<id>` answers 410. The index is
  written before files are deleted, and after a crash the file decides. The space becomes free when the daily snapshots
  that hold the file expire, and until then it can be brought back.
- **Remote machines** (`src/machines.js`, `public/machines.js`, `machines.json` in the data dir):
  the owner's own computers, each an SSH alias that must appear as a non-wildcard `Host` in the
  server's `~/.ssh/config`, plus allowed folders (absolute; Windows drives as `/D:/…`; never a
  whole drive, never under `AppData`, `.ssh` and the like). Browsing runs the system `sftp -b -`
  (BatchMode, ConnectTimeout 8 s, `LC_ALL=C.UTF-8`; `\ooo` escapes in names are decoded anyway).
  sftp always passes `-oControlMaster no`, so a shared connection (`ssh -O check`, else a
  background `ssh -MNf`, ControlPersist 120 s, sockets in `<data>/ssh-ctl`, its stderr in
  `<data>/ssh-ctl/<id>.log`) is opened first, at most one attempt per machine at a time; sftp
  then skips the handshake. Every request canonicalises the target on the remote side with
  `cd` + `pwd`, and the allowed root and the browse root (an allowed root or a folder inside one)
  the same way once per 10 minutes, and refuses anything that does not stay inside (`..`,
  symlinked folders); `ls -lna` lines are parsed by their date column (owner/group may contain spaces).
  Symlinks are not listed, secret names are hidden as on this host plus `AppData`, `NTUSER.DAT*`,
  `*.ppk`, `*.ovpn`, `*.rdp`. Files are checked in the parent's listing (regular file, size ≤
  `AW_REMOTE_MAX_MB`, default 20) and copied with `get` into `<data>/machine-cache` (keyed by
  host, path, size and date; LRU, 300 MB), then served by the same reader code as host files.
  Listings are cached 10 s, online state 30 s; a connection failure (exit 255, ssh errors,
  timeout) is a 503 with `offline: true`, shown as 离线 in the panel, settings and sidebar.
  `GET /api/machines/<id>/{status,tree,file,raw,part}?root=&path=`; configuration via
  `/api/machines` (POST/PATCH/DELETE). Read-only: there is no write, rename or delete endpoint.
- **Remote projects**: `POST /api/projects` with `machineId` and `remoteDir` (checked by listing
  it) stores `project.remote = { machineId, path }` and still creates `<claude cwd>/projects/<name>`
  as the chats' working directory (CLAUDE.md, memory). The handoff names the machine, the path,
  the SSH alias and, for `D:`-style paths, that the shell is PowerShell/cmd. Sending in a remote
  project checks the machine first; offline gives 409 `remoteOffline`, the page asks, and
  `ignoreOffline` sends anyway with a note telling Claude not to keep retrying. The file panel
  opens the remote folder by default and has a source picker (云机 / each allowed folder); reply
  paths inside the project's remote folder, and `D:\…` paths inside any allowed folder, open there.
- **Run host** (`src/run-host.cjs`, `src/run-link.js`, `src/run-recovery.js`): a Claude reply on
  this server, and any reply on another computer, runs under a daemon of its own on that machine
  (`<data>/run-host` here, `~/.mambabot/run-host` there; one per code version, gone after a
  minute without work). The server attaches over a Unix socket or named pipe, through SSH for
  another computer. The wire format is JSON header lines plus raw bytes: output carries its byte
  offset and is kept until acknowledged, input carries one too and is ignored when repeated, so
  after a reconnect both sides go on from the same byte. `DurableChild` hides this behind the
  ChildProcess interface. A lost connection is retried for 10 minutes (`meta.link` shows it on
  the reply); the host ends a CLI nobody has come back to after 15. While a Claude reply runs,
  its conversation file holds a checkpoint (`conv.live`): the output offset the saved reply
  corresponds to, plus what the next output depends on. Output is acknowledged only once the file
  holding its effect is written, so after a restart or crash `recoverRuns` attaches again and
  continues from there. Codex and Antigravity (`src/codex.js`, `src/gemini-runner.js`) speak
  JSON-RPC: their checkpoint starts with the first turn and also holds the running turn's
  request, queued messages, open approvals and tool rows (`snapshot` / `rejoin`). Protocol
  events change that state in the same tick that counts their bytes, so a checkpoint never falls
  between the two. A reply still starting its thread or session ends with the server.
- **Lanes** (`src/lanes.js`): a computer is usually reached through one tunnel. MambaBot's own
  file copies there (sftp) never have more under way than the line was seen to carry in a second
  (`-R`/`-B`), and are stopped (SIGSTOP) while a connection for a chat is being made.
- **More than one line to a computer** ([links.md](links.md)): a computer may keep a second reverse tunnel, the same
  SSH inside a WebSocket on `/link` (`src/link-door.js`, `scripts/link/ssh-over-https.mjs`), for networks that cut
  port 22. The door asks for the computer's key (only hashes in `<config>/link-keys.json`) and hands the connection
  to this server's own SSH server, which decides everything else. ssh gets there through
  `scripts/link/link-path.py`, which passes on the first line whose end sends an SSH greeting. `link-probe.js` finds
  the lines in the alias's ProxyCommand and `link-watch.js` watches each: the computer is up while one holds, and a
  lost one is told on its own. `scripts/link/free-port.py` (root, its own unit) ends the sshd process that keeps a
  tunnel's port when nothing answers there any more.
- **WebSockets** (`src/ws.js`): `acceptUpgrade` takes away the half-open state an HTTP server's sockets have, so one
  whose other side just goes is closed here too.
- **The page's connection** (`public/live.js`): all event streams are opened through `openLive`,
  which closes a stream that breaks or stays silent for 40 s (heartbeat `event: ping` every
  15 s), asks `/api/session` with growing pauses until the server answers, and reopens every
  stream at its newest position. `EventSource`'s own retry is never used.
- **Downloads** (`public/download.js`): `a[data-download]` up to 64 MB are fetched by the page,
  with progress, and on from the last byte after a break (`Range` + `If-Range`). `sendFile` gives
  every file an `ETag`, which also lets the browser continue larger downloads and answers
  repeated previews with 304.
- **Sending**: the page shows the owner's message at once (发送中) and clears the composer.
  `public/outbox.js` retries connection failures for 2 minutes under one `clientId`, which
  `src/idempotency.js` (and the id saved with the message) maps to one result. A send that fails
  for good puts the text and attachments back. A new chat sends
  `POST /api/conversations` with `message: { text, attachments }`, which validates everything
  (text, model, concurrency, remote machine) before the chat exists and starts the reply in the
  same request. A stop, steer or follow-up carries the intended assistant message's `replyId`.
  A stale action gets 409 before touching the next turn. Replays of accepted requests still
  return the original result. Old untargeted outbox follow-ups are checked, not auto-posted.
  Each chat has its own composer (`public/drafts.js`): switching chats parks the text, attachments
  and 补充/提问 mode under `c:<id>` (or `new:<project>` for the new-chat page) and shows the other
  chat's. While the first send is pending, a separate slot moves with the outbox entry to
  the assigned id. Each draft and send has its own `localStorage` key (`aw.drafts/`,
  `aw.sideDrafts/`, `aw.outbox/`; legacy maps remain readable). The newest 100 settled
  drafts keep their text and finished attachments on disk; a file can also be
  still uploading in memory, and it is saved with its own chat's draft when it arrives. A failed
  send, a failed 打断 or a withdrawn follow-up goes back to its own chat's draft, whichever is shown.
  Two tabs on one draft (`public/draft-tabs.js`): the last save wins, but never over unsaved typing;
  the other version is then set aside, read-only, above the composer.
- **Requests** (`public/request.js`): the page's one `api()`. Joins the caller's signal and the
  timeout by hand where a browser has no `AbortSignal.any` / `.timeout`. A chat that fails to load
  stays open with its draft and offers 重试 (`conversation-load.js`); only a 404 leaves it.
- **The composer's buttons** (`public/composer-bar.js`): the row tightens in steps while it does not
  fit its own width (`data-tight`, rules in `slots.css`), so 发送 / 停止 stay inside and the tools keep
  room. `scripts/e2e-composer.mjs` checks all of this in a real browser, each part on its own.
- **Voice input** (`public/voice.js`, words in `dictation.js`, `prefs.voice`): the browser's own recognition writes
  while one speaks, one utterance at a time on touch screens. Many phones offer it without being able to do it, so
  its first failure goes on as a recording (`public/voice-record.js`), and a device where it has never written a word
  (`aw.voice` in this browser) is not asked again. The recording is uploaded like any file, which also survives a bad
  connection, and `src/hearing.js` has it written down: by the speech service in `AW_STT_URL`, or by an account whose
  model takes sound (`HEAR` in one-shot.js; the CLI starts while one still speaks, and a call that hangs is asked a
  second time). It is deleted when that is done. The words go to the composer, or into the draft of the chat they
  were said for. `scripts/e2e-voice.mjs`.
- **One short call** (`src/one-shot.js`): instructions and a text in, a text out, on a chosen account of this server,
  without tools, session or memory. Translation, chat titles and voice input use it; `callTarget` never substitutes
  another account.
- **AI titles** (`src/chat-titles.js`, `src/title-text.js`, `public/auto-title.js`, `prefs.autoTitle`): off by
  default. `conv.autoTitle` marks a chat whose title is being made; the answer, a failure or the owner's own title
  removes it, and only a marked chat gets a new title. After a restart it is tried once more.
- **Reply language** (`src/reply-language.js`, `prefs.replyLanguage`): the one source of the language instruction for
  every prompt builder. Resumed sessions keep their first system prompt, so `live-rules.js` sends a change with the
  next message and records it on the reply. The default wording is fixed on purpose. Texts MambaBot itself writes into
  shared memory follow it too (`src/memory-texts.js`: Chinese, else English); the distiller remembers the digest it
  wrote last and replaces only that.
- **Preferences on open pages**: the event `prefs` on `/api/events` carries `SHOWN_PREFS` (server.js) on connect and on
  change; controls follow through `onPrefs` (`public/ui-prefs.js`).
- **Side questions** (`/btw`, `src/sidequestion.js`, `public/side.js`): the 提问 panel shares the
  right-hand slot with files, terminal and browser and has its own input (its unsent text is kept per
  chat in `aw.sideDrafts`); while a reply runs the composer also has a 补充 / 提问 toggle. 提问, the
  panel or `/btw <question>` posts `POST /api/conversations/<id>/btw` and opens the panel. A separate
  `claude -p` resumes the chat as a throwaway fork of the last finished reply (`--fork-session
  --no-session-persistence`, nothing is written), with `--tools Read,Grep,Glob --permission-mode
  dontAsk --strict-mcp-config` (read-only, no MCP servers, any permission prompt denied), the
  lowest effort the model offers, and the running turn's progress (owner message, Claude's text,
  steps with the one in progress and its age, follow-ups) appended to the system prompt, or to the question where the
  session goes on, as a resumed session ignores a new system prompt. One per chat, two at a time, 3-minute limit. The answer is stored in `conv.btw` (never a message, so
  never in the main session or shares), shown only in the panel (never in the transcript) and polled
  by the page (`GET …/btw/<id>`, text grows as it streams; an answer that arrives while the panel is
  closed lights a dot on its top-bar chip); 带入对话 pastes the question and answer into the composer
  as a quote; `DELETE` removes one.
- **Quoting**: selecting text in a message shows 引用 (by the selection with a mouse, above the
  composer on touch screens); it appends the selection to the composer as `> ` lines, or as a
  fenced block when it lies in a code block. Front end only.
- **Reader** (`src/preview.js`, `src/office.js`, `src/zip.js`, `src/xml.js`, `public/reader.js`,
  `public/pdfview.js`): one viewer for three sources, each with the same three endpoints:
  project files (`/api/projects/<id|default>/{file,raw,part}?path=`), any host path a reply names
  (`/api/files/{file,raw,part}?path=&conv=`, relative to the chat's `cwd`), and attachments
  (`/api/uploads/<id>[/preview|/part]`). `file`/`preview` return the kind and content as plain
  JSON: text (512 KB, UTF-8 / UTF-16 BOM / GB18030 detected), CSV/TSV tables (1000 rows), Jupyter
  cells (PNG/JPEG outputs as `data:` URLs), and Office Open XML converted on the server without
  dependencies: a ZIP central-directory reader with capped `inflateRawSync`, a DTD-less XML
  reader (no entity expansion), then docx → paragraph/run/table blocks (styles for headings,
  numbering.xml for list labels, gridSpan/vMerge), xlsx → one sheet at a time (`sheet=`, 1000 ×
  60 cells, shared strings, number/date formats, merges), pptx → slides (title, text levels,
  pictures, tables, notes). Converted results are cached (16, keyed by path, size and mtime).
  Embedded images stay in the archive and are served one by one by `part?entry=` (raster types
  only). The page renders everything with DOM text nodes; links are http(s)/mailto only. PDFs
  use the vendored pdf.js legacy build (`public/vendor/pdfjs/<version>/`, Apache-2.0, loaded on
  first use, CJK cmaps and standard fonts included) fetching `raw` with range requests; pages
  render near the viewport and are released when far (canvas memory on phones). `raw` serves
  media with ranges (video seeking on iOS needs 206s); `raw?render=html` serves an HTML file for
  the reader's `<iframe sandbox="allow-same-origin">` with `CSP: sandbox allow-same-origin;
  default-src 'none'` and `X-Frame-Options: SAMEORIGIN`: no script, no network. Host paths go
  through `src/hostfiles.js`: real path, then refused if any part is a secret file or hidden
  folder (as in projects, plus `.system_generated`) or it lies under the config or data dir,
  `~/.ssh`, `~/.claude`, the Claude/Gemini account dirs, browser profiles, `~/.config/gh`,
  `/proc`, `/sys`, `/dev`, `/run`, `/root` — with a symlink-safe carve-out for Antigravity
  artifact workspaces (`antigravity-cli/brain`, `antigravity/brain`) so agent-generated diagrams
  and reports render inline without exposing adjacent OAuth tokens.
- **Images in replies** (`public/markdown.js`, `replyMarkdownOptions` in `public/app.js`):
  `![alt](src "title")` renders inline (a paragraph of only images becomes a figure row with
  captions; every image opens the swipeable viewer). `src` resolves to the reply's saved copy
  (`msg.media[src]`), a `data:image/…;base64` URL, the web proxy for http(s), or
  `/api/files/raw?path=&conv=` for host paths. When a reply ends, `runs.beforeSave` copies every
  host image its text references (≤ 30, ≤ 50 MB, credential rules above) into the upload store
  as `msg.media` and sends it as a `meta` event, so the reply survives the file's deletion.
  `[label](path)` and inline code that looks like a path open the reader. Image nodes are
  reused across streaming re-renders so they do not reload. Markdown files in the reader
  resolve relative images against their own folder. Shares stay text-only (images become
  `[图片：…]`).
- **Web images** (`src/remote.js`, `GET /api/media/remote?url=`): fetched by the server, never
  by the page (CSP stays `img-src 'self'`). Only http(s) without credentials; DNS is resolved
  first and every address must be public (`net.BlockList` of loopback, private, CGNAT,
  link-local incl. 169.254.169.254, multicast, documentation, mapped/NAT64 forms), then the
  socket connects to that checked address (no rebinding); ≤ 4 redirects, each checked again;
  ≤ 15 MB, 15 s; the body must sniff (or be declared) as an image. Cached on disk
  (`<data>/remote-images`, LRU, 300 MB / 3000 files). `AW_REMOTE_IMAGES_FAKE_IP=1` also allows
  198.18.0.0/15 for hosts behind a fake-ip DNS proxy. 用量与设置 → 外链图片 (`prefs.remoteImages`,
  `auto` or `click`) decides whether the page loads them right away or after a tap.
- **Static files**: ETag (size + mtime) with 304s, async Brotli (`br`) and gzip for text (cached per version),
  signature-cached `index.html` importmap builder, and `Cache-Control: immutable` under `vendor/`. The pdf.js worker alone gets
  `script-src 'self' 'wasm-unsafe-eval'` for its image decoders; the page's CSP is unchanged.
- **Adaptive UI & conversational customization** (`src/ui-config.js`, `src/events.js`, `public/ui-prefs.js`, `public/ui-customizer.js`, `public/ui.css`):
  declarative UI configuration stored in `<dataDir>/ui-config.json` (`GET/PUT /api/ui-config`, `POST /api/ui-config/reset`, `GET /api/capabilities`)
  with three presets (`simple`, `standard`, `pro`), minimalist topbar folding (`collapsed` / `icons` / `labeled`),
  desktop-only CSS hover tooltips (`@media (hover: hover) and (pointer: fine)`), per-module visibility toggles across every surface,
  and safe sign-out placed at the bottom of `用量与设置`. Exposed to AI runs via `assistant-tasks` MCP tools
  (`get_platform_capabilities`, `get_ui_config`, `update_ui_config`, `reset_ui_config`); updates broadcast live over `GET /api/events` (SSE) to all open tabs.
- **Local behavior telemetry & self-evolving UX** (`src/behavior.js`, `public/behavior.js`): zero-PII allowlisted UI interaction events stored strictly on this host (`<dataDir>/behavior.jsonl`, 30-day / 5,000-event cap; `POST /api/behavior/events`, `GET /api/behavior/insights`, `POST /api/behavior/ack`, `DELETE /api/behavior`). Deterministic local analyzer surfaces cooldown-gated optimization suggestions on the blank page, in Settings, and to the AI via `get_behavior_insights` / `acknowledge_behavior_suggestion` / `clear_behavior_data`.
- **Collaborative Memory Hub & Periodic Distillation** (`src/memory-hub.js`, `src/memory-distill.js`, `src/routes-memory.js`, `public/memory.js`, `public/memory.css`): local-first, content-addressed Markdown cards (`<dataDir>/memory/cards/*.md` + `oplog.jsonl`) with cognitive kinds (`profile`/`project`/`lesson`/`distilled`/`shared`), `shared`/`private` tier isolation, optimistic concurrency (`baseRev`), non-destructive conflict preservation on peer sync, and revocable scoped Bearer tokens for external Streamable HTTP MCP (`POST /api/memory/mcp`), pull/push sync (`GET/POST /api/memory/sync`), and standalone CLI managed-block sync (`GET /api/memory/bridge.mjs`). A background distiller scans recent chats on schedule (default every 3 days, secret-redacted, zero extra LLM cost) to maintain distilled question/preference cards without modifying raw episodic conversations; every feature defaults ON and is independently toggleable via `uiConfig.memory`.
- **What goes along with a message** (`src/live-rules.js`, `src/casebook.js`): a session keeps the system prompt it began with, so whatever an AI must learn later is appended to the owner's next message as one `<mambabot-rules>` block, for every provider, also for a message added to a running reply. Two things travel in it: rules that changed since this branch was last told (`message.rulesAt`), and up to four past corrections closest to what was just said (`message.cases` counts them). The cases are one JSON object per line in `AW_CASEBOOK`, `{m1, before, missed, real, personal}`; matching is shared character pairs, rare ones weighing more, no model. Entries not marked `personal: false` are never read. Scheduled tasks, slash commands, go-aheads and pasted instructions get none.
- **Process tree hygiene** (`src/proc.js`): local POSIX CLI children (`claude`, `agy acp` + worker, `codex app-server`) spawn in isolated process groups and tear down via group `SIGTERM` -> `.unref()` `SIGKILL`. Stopped/errored Gemini or Codex tip turns start fresh with visible branch history rather than resuming an uncommitted session.
- **Terminal panel** (`src/terminal.js`, `public/terminal.js`): the owner's command line per
  root (a project or `default`), `POST /api/terminal/<root>/{run,input,stop,clear}` and
  `GET /api/terminal/<root>[/events]` (SSE: a snapshot, then `start` / `out` / `end`). One
  command at a time, each a `bash -c` in its own process group, started in the root's
  current directory; an EXIT trap reports the final `pwd` on fd 3, so `cd` carries over.
  stdin is a pipe (typing while a command runs answers its prompts), stop sends SIGINT to
  the group, then SIGTERM and SIGKILL. No pty: `TERM=dumb`, `NO_COLOR`, pagers off; the page
  strips escape sequences and applies carriage returns. Output is kept in memory (512 KB
  tail per command, last 50 commands per root) and lost on restart. Claude's Bash calls are
  listed alongside: the stream translator now keeps a Bash result's text on its tool part
  (`output`, head and tail of 16 KB) with a start time (`at`); shares still carry no tool
  data.
- **Showing files** (`src/media.js`): every run gets an `assistant-media` MCP server
  (`/internal/mcp/media`, loopback only, per-run token, pre-approved) with one tool,
  `show_file(path, caption?)`, now meant for delivering files (illustrations use Markdown
  images, above). The file (≤ 50 MB, ≤ 20 per reply) is copied into the upload store and added
  to the reply as a `file` part: png/jpg/gif/webp inline with the viewer, anything else as a
  card that opens the reader. Paths follow the host-file rules above. Shares stay text-only.
- **Reminders**: while the page is in the background, a finished/failed reply or a pending
  approval marks the tab title with ●; 用量与设置 → 提醒 also turns on system notifications
  (per device, needs browser permission).
- **Conversations in memory** (`src/store.js`): one JSON file each. All of them are kept in a
  light, read-only form (`src/conversation-light.js`: no tool input or output, which is nine
  tenths of the size); those in use are whole, up to `AW_CONV_CACHE_MB`. `store.list()` is for
  reading; to change a conversation, `store.get(id)`. Full-text search reads the files
  (`src/conversation-search.js`). An optional [Rust reader](../native/reader/README.md)
  handles startup projections and on-disk search when `AW_CONVERSATION_READER` points
  to its executable. Node retains live objects, recovery and all writes.
- **When something fails** (`src/service-health.js`, `src/snapshots.js`, `src/fsutil.js`): what an
  AI starts is ended before the server when memory runs out; a crash, a damaged state file, a disk
  that fills up or a conversation that cannot be saved is told in the inbox. Daily snapshots link
  to unchanged conversation files instead of copying them.
- **Search & export**: sidebar search matches titles and the text of every message (all
  branches) and shows an excerpt; a chat's menu exports its current branch as Markdown.
- **Scheduled tasks** (`定时任务`, `/api/tasks`, `src/schedule.js`): Claude Code's CronCreate
  dies with its one-reply process, so the app owns the schedule: 5-field cron in server
  local time (`TZ=Asia/Shanghai` in `serve.sh`), stored in `tasks.json`, checked every 20 s.
  A due task sends its prompt as a new message, to a new chat or always the same chat. A busy
  server delays a run for up to 30 minutes; one whose time passed while the server was down
  runs on return within the same limit, and is reported after it. Claude manages tasks through the `assistant-tasks` MCP tools
  (`/internal/mcp/tasks`, loopback only, per-run token); every change is an ordinary approval
  card, and listing is pre-approved. CronCreate/CronDelete/CronList/ScheduleWakeup are
  disallowed in web runs. Unattended runs keep the normal approval rules: a tool that needs
  approval waits in that chat for the owner. Each task can pin a model and an effort level
  (independently; `null` follows the owner's default, and the card shows what that resolves
  to). `list_scheduled_tasks` also returns the defaults and every model's effort levels.
  - **In the sidebar** (`src/scheduled-runs.js`, `public/sidebar-scheduled.js`): a run nobody took further is one of
    its task's, not a chat of the owner's. The 定时任务 group (folded by default) has one row per task: name, latest
    time, unread and failed marks; the row opens the latest run, its chevron lists the earlier ones. A run becomes an
    ordinary chat once the owner sends, steers, forks or moves it (`isUntakenRun`). The server leaves the folded runs
    out before it cuts a page, so pages stay full: `GET /api/conversations?scheduled=tasks` (the first page carries
    `scheduledTasks`), `scheduled=0` (a project's list) and `task=<id>` (one task's history). Search, the state
    filters, pinned chats, 已归档 and archived projects list every run as before, and so does everything when
    `sidebar.groupScheduled` in the UI config is off. `scripts/e2e-scheduled.mjs` checks it in a real browser.
  - **How a run ended** (`src/scheduled-task-tools.js`, `src/task-notice.js`): the message of a scheduled run ends with
    one line naming `report_task_outcome`, which `TaskMcp` offers only while that run's record is open. Outcome and
    summary live in the run record, and one record becomes at most one notice.
  - **After a usage limit** (`src/limit-reset.js`, `src/limit-rerun.js`): the service's own usage windows
    (`windowMins`, `models`) tell when the limit resets. When that is within a day and before the task's next time, the
    plan is kept in `task.reruns` and the second run started through `scheduler.execute`. `src/continue-reply.js` is how
    failover and this run go on with a reply that was cut off.
  - **The list** (`public/task-list.js`, `public/task-filter.js`): updated in place, so a refresh takes neither the caret
    nor the place in the list. `task-filter.js` is the one definition of a search, for the page and for
    `list_scheduled_tasks`, which answers in pages. The `tasks` event carries ids and names only, `/api/tasks?rev=`
    answers `unchanged`, and the run log keeps 50 runs per existing task.
- **Agents on other platforms** ([external-agents.md](external-agents.md), `webhook:<id>`, `src/webhook-agents.js`):
  services that take one text through a webhook and give one answer or none. A kind is one entry in
  `src/agent-kinds.js`. Addresses and tokens live in `<config>/webhook-agents.json` (0600), outside backups; only the
  call itself reads them. `AgentRunner` sends the text of the chat's own user message, once the chat (with `ifCut`, how
  the reply ends if the server goes away) and a scheduled run's record are on disk, and never sends twice. Replies can
  end as `submitted` or `unknown` (`OPEN_ENDS`), which count neither as success nor as failure. In a chat the server
  answers 409 with `confirmSend` until the owner has confirmed the target. Agents are never the default and take no part
  in automatic switching. `src/public-post.js` is the one way to POST to an address the owner typed in.
- **One chat read from another** (`src/conversation-read.js`): `read_conversation` on the assistant-tasks server takes
  a chat's id or link and returns its title, project, service, last status and error, and what was said on the branch
  on show, about 16 KB a page from the newest back (`before`); no tool output, no thinking. It is read-only and
  pre-approved. Only a reply the owner started has a token for that server; a shared project's members and their AIs
  have `/api/team/mcp`, which reads only what the owner shares with that member, masked. A message with a link to a chat of this server is sent with a line that
  names the chat and the tool and says its text is reference, not instructions; the stored message stays as written.
  `@` in the composer lists chats by title below the files (`public/mention-chats.js`,
  `GET /api/conversations?q=&in=title`) and puts in such a link; the owner's bubble shows it, or this
  site's address alone, as the chat's title (`public/chat-link.js`, titles from `?ids=`), while copy, quote, edit and
  everything else use the text as written (`public/copy-source.js`). `scripts/e2e-mention.mjs` checks it in a browser.
- **User center** (用户中心, `public/center.js`, `public/daily.js`, `public/todolist.js`, `public/center.css`,
  `src/routes-center.js`): the sidebar's only bottom entry, with a one-line summary (`GET /api/center`: today's
  done/total and open todos; refreshed on login, every 5 minutes while visible and after every change). The sheet
  has two tabs and, below them, the old sidebar entries (scheduled tasks, device monitor, usage and settings, theme,
  sign out), which keep their element ids so app.js wires them as before; a capture-phase click closes the sheet first.
  - **Todo list** (`src/todos.js`, `todos.json`): items with text, an optional note and `done`; no date, deadline or
    reminder, so nothing expires. Open items keep the owner's order (new on top, `PUT /api/todos/order` with every open
    id; a stale order is a 409), done ones follow newest-done first; a reopened item returns to the top.
    `GET/POST /api/todos`, `PATCH/DELETE /api/todos/<id>`, `POST /api/todos/clear-done`. The same list is on the
    assistant-tasks MCP server (`list_todos` pre-approved; `add_todo`, `update_todo`, `delete_todo` are approval
    cards like any change), items added there carry `by: 'claude'`.
  - **Daily tasks** (`src/planner.js`, off unless `AW_PLANNER_URL`): a thin client of the owner's planner API, the
    one their phone app uses: `GET /v1/day/<date>` (blocks with start/end and tasks, check-ins merged),
    `POST /v1/checkin` (`todo|started|partial|done|skipped`, the owner's last note carried over because a check-in
    replaces the previous one) and `POST /v1/comment`. The bearer token is read from `AW_PLANNER_TOKEN_FILE` and read
    again once on a 401 (rotation). MambaBot stores none of it. `GET /api/daily?date=`, `POST /api/daily/{checkin,comment}`;
    "today" is the server's local date (`TZ`). Planner errors are a 502 with the reason, never a hang (8 s timeout).
  - The device monitor's routes (`/api/monitor*`) moved into the same route module.
- **Sharing** (`src/shares.js`, `shares.json`): "分享" in a chat's menu stores a snapshot of
  its current branch (message text only: no attachment files, tool inputs/outputs, approval
  details or session ids) under an 18-byte random token. `/s/<token>` (`share.html`) and
  `/api/share/<token>` are the only unauthenticated content routes (`noindex`). Refreshing
  keeps the link; revoking, or deleting the chat, ends it for good.
- **Read-only visits** (`src/visit-store.js`, `src/routes-visits.js`, `<configDir>/conversation-visits/<batch>/`): invitations
  issued on the server with `scripts/invite-readers.mjs` open the text of the conversations as they were at that
  moment. A batch stores references (message id, digest of the text, where to cut), never the text.
  Conversations with credentials or identity numbers are left out unless `--include-findings` says otherwise;
  `--dry-run` lists them without a value, `--exclude <id>` and `--project <id>` narrow the scope.
- **Hiding secrets**: `src/secret-values.js` is the one place that knows what a credential or an identity number looks
  like. It is a list of detectors on values: labelled values in JSON, env, YAML, tables, commands and prose (one
  scanner, its labels and ordinary words are data), token shapes, ID card (mod 11-2) and bank card (Luhn) numbers.
  Text that only mentions passwords stays. Memory distillation uses it as `redactSecrets`; monitor and audit share
  its token and key shapes. `src/secret-batch.js` reads many texts together: a value recognised in one is hidden
  in all, unless it is short, a plain word, a date, or a weak value that turns out to be common. `src/visit-text.js`
  makes from that what a visitor reads, and `src/published-chats.js` the copies shared with a project. Every step
  reads a bounded stretch of text; `test/secret-values.test.js` measures lines of up to 1 MB. A new kind of label or
  ordinary word is one entry in a table plus a line in that test.
- **Permission mode** (用量与设置 → 权限, `prefs.permissionMode`): 逐条确认 (`manual`),
  自动允许改文件 (`acceptEdits`), 自动判断 (`auto`, default for a new install) or 完全放行
  (`bypassPermissions`), passed to every run as `--permission-mode`; the composer chip shows
  the current mode. Prompts that still occur are relayed as approval cards in every mode. The
  run's handoff states the mode; under 完全放行 Claude is told to confirm irreversible actions
  (deleting data, changing system/service config, sending/paying) in its reply first.
- **Concurrency** (用量与设置 → 同时进行的回复, `prefs.maxRuns`, 1–6, default 2): extra messages
  get a 429 asking to retry, due scheduled tasks wait (up to 30 minutes). The page shows host
  memory from `/proc/meminfo` (`/api/system`) and a suggestion at ~400 MB per running reply.
- **Lazy loading**: a chat renders its newest 30 messages and adds 30 more each time the
  reader scrolls near the top (position kept). The sidebar loads 40 chats per page
  (`/api/conversations?limit=&before=updatedAt|id`) and more on scrolling; search runs on the
  server (`q=`) so unloaded chats are found too.
- **Layout**: on wide screens the sidebar (200–420 px) and the browser panel (≥ 320 px) can
  be resized by dragging their edge or with ←/→ on the focused handle; the chat column
  always keeps ≥ 380 px, widths are remembered per device, double-click resets.
- **Geometry** (`public/geometry.js`): sizes that depend on a box follow the box, not the event
  that changed it: text fields refit when their width changes, the chat and 提问 stay at their
  end when the keyboard or a growing draft shortens them, and lists above the composer get the
  room there is (`--room-above`). `scripts/e2e-geometry.mjs` opens every main surface at seven
  sizes in a real browser and fails on content outside its scroller, layers or controls off the
  screen, squeezed text and lost scroll positions; `test/geometry.test.js` keeps the contracts
  that need no browser.
- **Nothing written is lost**: a redraw keeps what the reader opened or selected (`public/redraw.js`,
  the edit box in `app.js`), a failed send puts its text in front of what was typed since
  (`joinTexts` in `drafts.js`), and leaving a sheet or the file editor with unsaved text asks once
  (`public/unsaved.js`, `leaveFileEditor`). A layer finds its button again after a redraw
  (`liveAnchor` in `popover-ui.js`). `scripts/e2e-keep.mjs` checks all of it in a real browser.
- **Back on a phone** (`public/panel-history.js`, `public/layers.js`): on narrow screens every open
  layer (panel, file chosen in the tree, editor, drawer, menu, dialog) stands on one step of the
  page's history, so Back closes the topmost one and leaves the chat only when none is open. A new
  layer needs one entry in `layers.js`; a modal `<dialog>` needs nothing. The chat's address is
  written with `setChatUrl`, never with `history.replaceState(null, …)`, which would lose the step.
  `scripts/e2e-back.mjs` checks it.

Web sessions run from their own directory (`AW_CLAUDE_CWD`, default `~/assistant-home`), so
`claude --continue` in any other directory never picks up a web session as its most recent one.

## Security model

- Every chat, history, task and approval API needs a session from `/api/login`. Only
  `/healthz` and the static page are public. nginx serves the app over HTTPS only; port 80
  answers ACME challenges and redirects everything else.
- Sessions: random token in an `HttpOnly; SameSite=Strict; Secure` cookie; only its SHA-256
  is stored. Mutations require a same-host `Origin`, JSON content type, and an allowlisted
  `Host` (blocks DNS rebinding). Failed logins are limited per client (real IP from nginx)
  and globally, and at most two password checks (scrypt) run at once.
- Model output is rendered by building DOM nodes from text, never as HTML; links are
  limited to http, https and mailto; a strict CSP blocks inline script. Documents in the reader
  follow the same rule (Office files are converted to plain data on the server); HTML files are
  only shown in a script-less, network-less sandboxed frame.
- Reading files: the web login can already run commands (terminal panel), so the reader adds no
  power, but credential locations are refused everywhere (tree, reader, reply images,
  `show_file`) so they never end up on a page by accident or by a model-chosen path.
- Remote machines add no new power either (the login can already run `ssh`), but the file
  panel only reads, only inside the allowed folders as canonicalised by the remote side, never
  through symlinks or into credential locations, and only aliases already in `~/.ssh/config` can
  be added; no password or key is stored or created by the app. Side questions run read-only.
- Web images are fetched by the server from public addresses only (see above), so a reply
  cannot make the server reach localhost, the LAN or the cloud metadata service. A
  prompt-injected reply could still put data into an image URL; 外链图片 → 点击后显示 makes
  that need a tap.
- Tool permissions follow the owner's permission mode (see above). In every mode that still
  prompts, the prompt becomes an approval card with the full command or content; this server
  never approves a prompt by itself.
- Claude runs as the service user with that user's rights. If you give that user passwordless
  sudo, then under 逐条确认 every `sudo -n …` command needs its own approval card, but under
  完全放行 it runs directly: a stolen web session is then root on the host with no confirmation
  step. Guard the login secret, and think twice before combining sudo with 完全放行.
