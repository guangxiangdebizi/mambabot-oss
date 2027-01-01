<div align="center">

<img src="public/icon.svg" width="76" alt="MambaBot">

# MambaBot

**An open-source, self-hosted AI workspace**

Manage memory, tools, projects and scheduled tasks in one place.<br>
From your phone or desktop, choose a runtime on the server or a connected computer for each chat or task, or send work to an external agent.

[![version](https://img.shields.io/github/v/release/guangxiangdebizi/mambabot-oss)](https://github.com/guangxiangdebizi/mambabot-oss/releases/latest)
[![license](https://img.shields.io/badge/license-GPL--3.0-2b7489)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2022-3c873a)](https://nodejs.org)
[![deps](https://img.shields.io/badge/npm%20dependencies-0-555)](package.json)

[简体中文](README.md) · **English**

[Desktop](#desktop) · [Phone](#phone) · [Quick start](#quick-start) · [Step-by-step on Tencent Cloud](#step-by-step-a-server-from-scratch-on-tencent-cloud) · [Configuration](#configuration) · [Security](#security)

</div>

<p align="center">
  <img src="docs/screenshots/release/desktop-hero.png" alt="Desktop itinerary and checklist" width="920">
</p>
<p align="center"><sub>Desktop and mobile: real v0.29.1-based UI with isolated demo data. The UI is in Simplified Chinese.</sub></p>

## Why MambaBot

- **Official CLIs**: Claude Code and Antigravity support account login or API keys. Codex defaults to ChatGPT; a local Codex runtime can explicitly select a Responses provider.
- **Zero dependencies**: one Node.js process, no npm packages, no build step. A 2 vCPU / 4 GB server is plenty.
- **Reconnect across devices**: a run host can keep working through short disconnects. After a server restart, checkpointed replies can reattach to their original processes. Scheduling and platform tools still need the central service.
- **Everything in view**: the commands it ran and their output, the files it changed and the browser it is using are all in the right-hand panels. Anything that needs permission becomes a card, and you press Allow.
- **Built for phones**: fits a phone screen and can be added to the home screen; system notifications when a reply finishes or needs approval, even with the page closed and the phone locked; the chats you opened recently stay readable offline; on a poor connection the first screen takes one round of requests, pictures are compressed first and uploads and downloads resume where they broke off.
- **Separate workspaces and accounts**: the server stores conversations and platform memory. Remote CLIs use the connected computer's own login and quota, and project files can stay there. Sharing a project does not share your AI accounts. Model requests and external agent messages go to the selected service.

<details>
<summary><b>Compared with ChatGPT dots, Grok Bot and Meta Muse</b></summary>

<br>

This year the big labs all launched always-on agents: the AI gets its own cloud computer and browser, you hand it work from your phone and it runs in the background. They need expensive plans or are region-locked, and your data and computer live in their cloud. MambaBot gives you the same experience on your own server.

| | ChatGPT dots | Grok Bot | Meta Muse | **MambaBot** |
|---|---|---|---|---|
| What it is | Always-on agent with its own cloud computer and Chrome | A team of "AI coworkers" sharing a cloud computer | Personal agent in a dedicated secure VM | **Claude Code / Codex / Gemini running all the time on your own server** |
| Scheduled / routine work | Proactive read-only research | Teach once, save as a routine | Not disclosed | **cron tasks, each with its own service and model** |
| Browser | Chrome in the cloud computer, viewable | Can sign in to sites without an API | Connectors | **Live browser panel; logins and captchas are handed to you** |
| Guardrails | Code-level guardrails and automated review | — | Sentinel approves outward actions | **An approval card for every tool call, four permission modes** |
| Where the data lives | OpenAI cloud | xAI cloud | Meta VM | **Your own server** |
| Open source | No | No | No | **Yes (GPL-3.0)** |

<sub>Competitor details come from public reports; the vendors' own pages are authoritative. MambaBot is not affiliated with any of these companies or products.</sub>

</details>

---

## Desktop

On a wide screen MambaBot is a three-column workbench: projects and chats on the left, the chat in the middle, and the files, terminal and side-question panels on the right, which you can drag wider or close. The tools at the top right fold into one button by default; pin the ones you use most.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/release/desktop-model.png" alt="Service, model and effort"></td>
    <td width="50%"><img src="docs/screenshots/release/desktop-dark.png" alt="Chat in dark mode"></td>
  </tr>
  <tr>
    <td><sub><b>Model menu</b>: each chat picks its own AI service, account, model and effort.</sub></td>
    <td><sub>Dark mode: tables and lists follow the system theme.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/release/desktop-palette.png" alt="Command palette"></td>
    <td><img src="docs/screenshots/release/desktop-diff.png" alt="Inline file changes"></td>
  </tr>
  <tr>
    <td><sub>Command palette: press Ctrl/Cmd+K to find an action or chat.</sub></td>
    <td><sub>File changes: expand an edit to see its line-by-line diff.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/release/desktop-tasks.png" alt="Scheduled tasks in a project"></td>
    <td><img src="docs/screenshots/release/desktop-appearance.png" alt="Appearance and guidance settings"></td>
  </tr>
  <tr>
    <td><sub><b>Scheduled tasks</b>: choose a global or project workspace, service and model for each task.</sub></td>
    <td><sub>Appearance: choose density, shortcuts and when guidance fades.</sub></td>
  </tr>
</table>

<details>
<summary><b>Chat: Claude Code as a conversation</b></summary>

<br>

- **Model and effort**: the models come straight from the CLI (Opus, Sonnet, Haiku…), chosen per chat. If the model actually used differs from the one you picked, the page says so.
- **CLIs kept on their latest release**: a new model often shows up only in a newer CLI. Every 6 hours MambaBot checks Claude Code, Codex and Antigravity (also on your connected computers), puts a new version beside the old one, and lets new replies use it only after it starts and lists its models; otherwise the old one stays. Models seen for the first time are marked 「新」 in the menu, and if you were on the CLI's default model, new chats follow its new default (existing chats keep theirs). CLIs without a configured path are found on PATH.
- **Each CLI's own settings**: Settings › AI 服务 › CLI 设置 changes auto-compaction, when to compact, the default reasoning effort and more. Which settings exist comes from the CLI itself (the schema Claude Code and Antigravity publish, generated from the installed version for Codex), so settings a new CLI version adds show up on their own; or just tell the AI "from now on compact at 80%". Only MambaBot's replies are affected, not your terminal; permission, login and key settings are not offered. A supported CLI missing here or on a connected computer installs from the same page in one tap.
- **Branches**: editing any message or regenerating any reply forks a new branch from that point (`‹ 1/2 ›`); switch back any time.
- **Attachments**: drag or paste pictures and files (≤ 50 MB). Pictures are compressed in the page before upload (tap 已压缩 to send the original), with progress, resuming after a break. Old ones can be cleaned up under Settings › 额度与用量 › 上传的文件.
- **Instant sending**: your message shows at once and is retried by itself when the network drops; every message carries its own id, so nothing is sent twice. Each chat has its own composer, so unsent text and attachments stay with their chat, even across reloads.
- **Add or Queue (补充 / 排队)**: while a reply runs, use Add to change the current task or Queue to send a separate question after the reply finishes. Queued questions run in order even if you close the page. Withdraw a pending question to return its text and files to the composer. If a reply stops or fails, the queue pauses until you select 继续发送. External agents do not support queuing.
- **Ask (提问)**: on supported runtimes, choose Ask or type `/btw question` in a new, idle or active chat. Answers stay in the side panel unless you copy them into the composer. Remote computer runtimes do not support side questions yet.
- **Quoting**: select text in a reply and press 引用 to add it to the composer as a quote; code stays a code block.
- **Illustrated replies**: Markdown images in replies render inline, from server files or the web (fetched by the server, so a phone in mainland China still sees images hosted abroad), with a swipeable full-screen viewer.
- **Delivered files**: reports, spreadsheets and archives come as attachment cards via `show_file`; open them in place or download (with progress, resumable).
- **Math and diagrams**: LaTeX in replies (`$…$`, `$$…$$`) is typeset with KaTeX, and Mermaid flowcharts and sequence diagrams are drawn, with zoom and source; a `$5` price or a `$HOME` in a command stays text.
- Markdown tables, syntax highlighting with one-click copy, dark mode, full-text search, Markdown export and read-only share links.

</details>

<details>
<summary><b>File reader: read in the page, no download needed</b></summary>

<br>

| Type | Shown as |
|---|---|
| PDF | Bundled pdf.js: CJK text, selectable text, zoom, page numbers, outline (目录) and search, lazy rendering for long files, password prompt |
| Word (docx) | Headings, paragraph styles, numbering, tables (merged cells), images, links, an outline to jump by heading |
| Excel (xlsx) | Sheet switching, merged cells, date / percent / thousands formats |
| PowerPoint (pptx) | Slide by slide: titles, text levels, images, tables and speaker notes |
| CSV / TSV | A table, with GBK encoding detected |
| Markdown, code, text | Rendered Markdown (math, Mermaid, relative images too, source toggle), code with line numbers |
| Jupyter notebooks | Markdown cells, code, text output and charts |
| Images, audio, video | Full-screen images, seekable audio and video |
| HTML | A safe preview with no scripts and no network, source toggle |

File links and back-quoted paths in replies, your attachments, delivered file cards and the file panel's tree all open with one tap. Locations holding credentials or service data never open.

</details>

<details>
<summary><b>Projects, file panel and terminal</b></summary>

<br>

- **Projects**: choose a working directory on the server or a connected computer. Chats in that project can reuse its files, instructions and memory.
- **File panel**: the project's tree; tap a file to open it in the reader. It refreshes after the AI changes files. Text files can be edited in place; saving touches only the lines you changed and keeps encoding and permissions. `.env`, private keys, `.ssh` and `.git` are hidden.
- **Undo what a reply did**: a file is copied right before the AI changes it. Git 与文件快照 lists what each reply made, changed and deleted, and undoes all of it at once; the undo can be undone too. Files changed by commands are listed as not covered.
- **Terminal panel**: run your own commands in the project directory with live output; `cd` sticks, Ctrl+C stops. Every command the AI ran in the chat is listed too, with its full output.
- **Slash commands**: type `/` for the CLI's own commands and the web ones; `/compact` frees context, `/status` shows context use and spend.
- **Prompt templates**: save what you type often, insert it with `/p` plus its name or from Ctrl/⌘ + K, with `{{selection}}`, `{{clipboard}}` and `{{date}}`; or tell the AI "save this as a template".
- **Voice input**: a microphone in the composer types as you speak. Many phone browsers cannot recognise speech (the feature is missing, its service is out of reach, or the page was opened from an iPhone's home screen); then it records instead, and Antigravity on the server, or a speech service you set up, writes it down. The recording is deleted right after. Settings › AI 服务与记忆 › 语音输入 picks the way and the model.
- **Titles by AI**: turned on under Settings › AI 服务与记忆, a small model of your choice gives each new chat a short title after its first message. Off by default.
- **Reply language**: Simplified Chinese by default; pick another language or "follow my message", for every AI and every connected computer.

</details>

<details>
<summary><b>Several AI services and accounts</b></summary>

<br>

- **Claude**: with several of your own Claude accounts signed in on the server, each chat can pick its account; the accounts share chat history.
- **Codex · ChatGPT**: your ChatGPT subscription through the official Codex app-server, with resume, fork, `/compact`, `/btw` and `/status`.
- **Antigravity / Gemini**: the Antigravity CLI (`agy`) or the official `gemini` CLI, listing every model your plan offers.
- **Agents on other platforms**: Feishu aily, Doubao AI coworkers and any other webhook service can be picked in chats and scheduled tasks. Only the text of that one message is sent; see [docs/external-agents.md](docs/external-agents.md) (Chinese).
- **Switch over when a quota runs out**: order your services under Settings › AI 服务 › 额度用完时自动换用. When one runs out of quota, is logged out or its computer cannot be reached, the reply moves on to the next and opens by saying what moved and why; this can be limited to scheduled tasks. You are warned once at 85% and once at 95%.
- **Plan usage, read only when needed**: the 5-hour and weekly limits of every service are under Settings › 额度与用量. Most numbers come with the replies themselves; an account nobody uses or looks at is never asked. When a service gives no numbers, the page says so and keeps the last ones.
- **Told before a sign-in ends**: five days and one day before a Claude login runs out you get a notice. It leads to the command that signs you in again and says where to run it, for connected computers too.
- **Context travels with a switch**: when a chat moves to another service, account or computer, the new one gets the commands run, files changed, errors and recent pictures of each earlier turn, within a fixed budget that drops the oldest turns first.
- Every chat and every scheduled task keeps its own service and account; the model picker at the top of a chat decides where new chats start. Each service's 5-hour and weekly usage is under Settings › 额度与用量.

See [Configuration](#configuration).

</details>

<details>
<summary><b>Remote computers: your machines at home and at work</b></summary>

<br>

- Under Settings › 远程机器, add SSH aliases from the server's `~/.ssh/config` (say, a home PC reached over Tailscale or a reverse tunnel) and the folders you allow. The file panel then switches between the server and those folders, with the same browsing, preview and download; large files stream straight from that computer without filling the server. Read-only until you turn on 允许写入 for a machine; then you can edit, create and rename there, and a save checks first that nobody else changed the file. MambaBot stores no passwords and creates or exports no keys.
- **Remote projects**: a project can live in a folder on one of those machines. The AI runs on the server and is told which computer holds the files and which SSH alias reaches it. You are asked first when the machine is offline.
- **Running on another computer**: Claude Code, Codex and Antigravity can run on another machine, held by a run host there that resumes byte by byte after a dropped connection; MambaBot's tools (scheduled tasks, to-dos, memory, `show_file`) still work through a tunnel. The CLIs there are updated too, never while they reply.
- **Two lines**: some networks cut SSH. A computer can keep a second line over port 443, so that losing one changes nothing; see [docs/links.md](docs/links.md) (Chinese).
- **Device monitor**: one page shows which computers are online, which AI tools run on each (Claude Code, Codex, Gemini CLI, Cursor…) and what they are doing.

</details>

<details>
<summary><b>An interface you can reshape: presets, a visual editor, or just ask</b></summary>

<br>

- Three presets: **Simple chat**, **Standard workbench** (default) and **Pro**; every module (files, terminal, browser, side questions, to-dos, scheduled tasks, device monitor, memory) can be switched on or off.
- Topbar style, pinned tools, density and chat width are in 界面布局 (layout).
- Or tell the AI "turn off the terminal and switch to simple mode": every open tab updates at once, no reload.
- Local usage insights: only interface actions are recorded, on your own server (never chat text, paths or URLs). Tools you keep unfolding or modules you never use turn into suggestions on the new-chat page, applied with one tap or discussed with the AI. Turn it off or clear it any time.

</details>

<details>
<summary><b>Optional: live browser panel</b></summary>

<br>

A real [BrowserOS](https://browseros.com) runs on the server and you watch the AI use it live on the right. For logins, QR codes and captchas the AI hands control to you, and you hand it back when done. Needs BrowserOS, Xvfb, x11vnc and noVNC; see `AW_BROWSER_BIN`.

</details>

---

## Phone

On a phone MambaBot is a single column: the chat fills the screen, the sidebar and panels slide in from the edges, and the workbench is a page of cards. Buttons sit where a thumb reaches them and never cover the system copy menu. Add it to the home screen and it behaves like an app.

<p align="center">
  <img src="docs/screenshots/release/mobile-hero.png" alt="Chat and route table" width="24%">
  <img src="docs/screenshots/release/mobile-search.png" alt="Find text in a conversation" width="24%">
  <img src="docs/screenshots/release/mobile-sidebar.png" alt="Projects and chats" width="24%">
  <img src="docs/screenshots/release/mobile-slash.png" alt="Slash commands" width="24%">
</p>
<p align="center">
  <img src="docs/screenshots/release/mobile-center.png" alt="Workbench" width="24%">
  <img src="docs/screenshots/release/mobile-ledger.png" alt="Usage and attribution" width="24%">
  <img src="docs/screenshots/release/mobile-dark.png" alt="Dark mode" width="24%">
  <img src="docs/screenshots/release/mobile-login.png" alt="Login" width="24%">
</p>
<p align="center"><sub>Chat · in-chat search · sidebar · slash commands / workbench · usage · dark mode · login</sub></p>

<details>
<summary><b>Workspace schedules on a phone</b></summary>

<img src="docs/screenshots/release/mobile-tasks.png" alt="Project schedule" width="300">

Choose 全部任务 for all schedules or 仅全局 for tasks without a project. Open a task and select 编辑 → 任务归属 to change its project or create a workspace without leaving the editor.
</details>

<details>
<summary><b>Getting the most out of it on a phone</b></summary>

<br>

- **Hand off the task and lock the screen**: replies run on the server whether or not the page is connected. Turn on 这台设备接收系统通知 under Settings › 连接与通知 › 服务端主动推送 and you hear when a reply finishes, fails or needs approval even with the page closed (Web Push; on iPhone, add the page to the home screen first and open it from there); a tap opens that chat, and unlock and the page catches up by itself.
- **Readable offline**: the chats you opened recently are kept on the device, readable without a network and refreshed when you are back online.
- **Approval cards** show the full command or file content with three buttons: Allow, Allow for this reply, Deny. To tap less, switch to the "auto" or "accept edits" permission mode in Settings.
- **Ask next to the composer**: ask a separate question while idle or check progress while a task runs. Switch back to Add to give the task more instructions.
- **Sidebar**: open it at the top left; projects fold, chats can be dragged to Pinned; running replies have a green dot.
- **Poor connections**: pictures are compressed on the phone first (a 4K screenshot goes from about 6 MB to 250 KB), uploads and downloads show progress and resume; sending retries by itself and never duplicates.
- **Select text and press 引用 (quote)**: the button sits above the composer, clear of the system copy menu.

</details>

---

## Quick start

You need a Linux server, Node.js ≥ 22 and a signed-in [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude` can chat; a subscription login or `ANTHROPIC_API_KEY` both work).

```sh
git clone https://github.com/guangxiangdebizi/mambabot-oss.git ~/mambabot
cd ~/mambabot
node src/server.js                # listens on 127.0.0.1:3400
```

The first start creates a login secret in `~/.config/assistant-web/initial-login-secret`. Open `http://127.0.0.1:3400` (from your own computer, forward it with `ssh -L 3400:127.0.0.1:3400 your-server`) and paste the secret.

To keep it running and reach it from your phone, add nginx and HTTPS as in the walkthrough below.

## Step by step: a server from scratch on Tencent Cloud

<details>
<summary><b>☁️ Expand: buy a server → install → HTTPS → sign in on your phone (about 30 minutes)</b></summary>

<br>

Our own MambaBot runs on a Tencent Cloud **Lighthouse server, 2 vCPU / 4 GB, Silicon Valley**, and every step below was done on that machine. Any Ubuntu 24.04 server with 2 vCPU / 4 GB works the same way. No domain needed: sslip.io gives you a free host name that can get an HTTPS certificate.

### 1. Buy a server

1. Open Tencent Cloud's official campaign page (Chinese site): <https://cloud.tencent.com/act/pro/double12-2025> and pick an overseas **Lighthouse** (轻量应用服务器) plan; prices are as listed there. Outside mainland China, Tencent Cloud's international site or any other provider is fine.
2. Region: **Silicon Valley** (Singapore, Tokyo and other overseas regions also work). They reach GitHub, npm and the AI services without trouble.
3. Size: **2 vCPU / 4 GB** or more. Each running reply takes about 400 MB, so 2 vCPU / 4 GB comfortably runs about 3 at once.
4. Image: **Ubuntu Server 24.04 LTS**.
5. In the [Lighthouse console](https://console.cloud.tencent.com/lighthouse), note the **public IP** and check that the instance firewall allows **TCP 22, 80 and 443** (the default rules usually do; add them if not).

### 2. Sign in to the server

Reset the instance password in the console (or bind an SSH key), then sign in from your own computer (Windows 10/11 ships `ssh`):

```sh
ssh ubuntu@YOUR_PUBLIC_IP
```

The console's Login button opens a web terminal too. Run everything below as this normal user, not root.

### 3. Install Node.js 22, Claude Code and a few tools

```sh
sudo apt update && sudo apt install -y git tmux nginx certbot
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
curl -fsSL https://claude.ai/install.sh | bash     # official Claude Code installer, into ~/.local/bin
exec bash -l                                       # put the new claude on PATH
node -v && claude --version
```

Then run `claude` and sign in to your own Claude account with `/login` (it prints a link; open it in a browser, authorize, and paste the code back). Once it answers, leave with `/exit`.

### 4. Download and configure MambaBot

Pick the address first. Replace the dots in your public IP with dashes and add `.sslip.io`: that host name points at your server. IP `203.0.113.10` becomes `203-0-113-10.sslip.io`:

```sh
D=203-0-113-10.sslip.io            # use your own
git clone https://github.com/guangxiangdebizi/mambabot-oss.git ~/mambabot
mkdir -p ~/.config/assistant-web
cp ~/mambabot/deploy/site.env.example ~/.config/assistant-web/site.env
chmod 600 ~/.config/assistant-web/site.env
sed -i "s/^AW_ALLOWED_HOSTS=.*/AW_ALLOWED_HOSTS=$D/" ~/.config/assistant-web/site.env
```

`site.env` already sets `TZ=Asia/Shanghai` (the time zone scheduled tasks use; change it to yours) and `AW_TRUST_PROXY=1`, `AW_COOKIE_SECURE=1` for running behind nginx. See [Configuration](#configuration) for the rest.

### 5. Get an HTTPS certificate and set up nginx

```sh
sudo mkdir -p /var/www/certbot
# Port 80 only at first, so Let's Encrypt can check the name
echo "server { listen 80; server_name $D; location ^~ /.well-known/acme-challenge/ { root /var/www/certbot; } }" \
  | sudo tee /etc/nginx/conf.d/mambabot.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/certbot -d $D \
  --agree-tos --register-unsafely-without-email -n --deploy-hook "systemctl reload nginx"
# With the certificate in place, switch to the full config (streaming, uploads and the browser panel are set up)
sed "s/example.com/$D/g" ~/mambabot/deploy/nginx.example.conf | sudo tee /etc/nginx/conf.d/mambabot.conf >/dev/null
sudo nginx -t && sudo systemctl reload nginx
```

The certificate lasts 90 days; certbot renews it and reloads nginx by itself.

<details>
<summary>Behind Caddy or another proxy, the page keeps saying it lost the connection</summary>

The page receives updates over long-lived responses with a heartbeat every 15 seconds and reconnects after 40 seconds of silence. A proxy that compresses or buffers them holds the heartbeats back. Since v0.35.0 these responses name their encoding, so Caddy 2.6.2 delivers them one by one even with `encode gzip`. On older versions, or with compression rules of your own, leave the live paths out and turn buffering off:

```caddyfile
example.com {
    @compressible not path /api/events /api/browser/events /api/takeover/events /api/conversations/*/events /api/terminal/*/events
    encode @compressible gzip
    respond /internal/* 404
    reverse_proxy 127.0.0.1:3400 {
        flush_interval -1
        header_up X-Real-IP {remote_host}
    }
}
```

`/api/*/events` alone misses the nested paths of chats and terminals.

</details>

### 6. Start it, and start it again after a reboot

```sh
tmux new-session -d -s mambabot -c ~/mambabot scripts/serve.sh
(crontab -l 2>/dev/null; echo "@reboot tmux new-session -d -s mambabot -c $HOME/mambabot scripts/serve.sh") | crontab -
sleep 3 && cat ~/.config/assistant-web/initial-login-secret     # the login secret; copy it
```

`serve.sh` restarts the server after a crash; the log is `~/.local/share/assistant-web/logs/server.log`.

### 7. Open it on your phone

<img src="docs/screenshots/release/mobile-login.png" alt="Login page" width="220" align="right">

1. Open `https://203-0-113-10.sslip.io` (yours) in the phone's browser and paste the login secret.
2. Choose "Add to Home Screen" in the browser menu, and open it like an app from now on.
3. Turn on system notifications under Settings › 连接与通知 to hear when a reply finishes or needs approval.
4. If the page or downloads are slow because you are far from the server (for example in China with the server in Silicon Valley), switch the server to BBR: `sudo bash ~/mambabot/scripts/net-tune.sh apply` (it affects the whole server; `revert` undoes it; read the note at the top of the script first).

<br clear="right">

**Updating later**: `cd ~/mambabot && git pull`, then `tmux kill-session -t mambabot` and run the first line of step 6 again. For deploys with tests, a backup and automatic rollback, use `scripts/deploy.sh` (see `LIVE_DIR` in `deploy/site.env.example`).

</details>

<details>
<summary><b>✅ Expand: once it is running, what to ask it</b></summary>

<br>

After signing in, just say what you want. A few to start with:

| You say | It will |
|---|---|
| Make a project "Industry report", chart `sales.csv` (dragged in) as bars and write three takeaways | Read the data, write a script, draw the chart inline in the reply, save the report in the project, open it on the right |
| Every morning at 8, summarize yesterday's industry news into `news/` | Create a scheduled task that runs daily; pause it or change the time under Scheduled tasks |
| How much disk and memory is left? Any odd processes? | Run `df`, `free` and `ps` and sum it up in a table; commands and output are in the terminal panel |
| Export the report as a PDF into `~/exports` | Show an approval card with the full command, and run it only after you press Allow |
| `/btw What does this term mean?` | Get a separate answer in the side panel, even when the chat is idle |
| Remember: lead with the conclusion | Save a shared memory card that Claude, Codex and Gemini all follow from now on |
| Switch the interface to simple mode and hide the terminal | Change the interface settings; every open tab updates at once |
| Show me the draft in `D:\Thesis` on my home PC | First add its SSH alias under 远程机器 (with Tailscale or a reverse tunnel on the home PC); then browse and preview it in the file panel |

More:

- **Workspace schedules**: open a project's sidebar menu and select 工作空间定时任务. You can also create a workspace in the task editor. Global tasks use the default directory. A project supplies its directory, instructions and memory. Moving a task starts a new conversation on its next run and preserves the old history. Move or remove linked tasks before deleting a project. Converting a to-do opens a draft for review.
- **Tasks that call you**: when a sign-in has expired, something has to be paid or you have to decide, the task sends a notification that says what to do. Eligible fixed-account jobs can retry once after a short-term limit resets. Search by name or content and filter by workspace or status.
- **Quota-aware scheduling**: choose server-local Codex, a model and an effort in the task editor. Enable automatic account selection and check only subscriptions allowed to receive the task and its conversation history. The model source is not implicitly included. The pool replaces the task backup and ignores the global chain. Send `accountPool` (an array of runtime IDs with `poolEligible: true`) and `fallback: null` via the API. Set `accountPool: null` to restore fixed routing.
- **Run history** shows the selected account and available headroom. Routing skips busy or underfunded accounts and maximizes headroom in the tightest window. Token counts (including cache hits) and observed usage per window are separate 90th-percentile estimates. Without comparable observations, routing uses remaining quota. On a limit, a safe handoff continues the conversation on another checked account. After commands, edits or unknown actions, check the previous attempt before retrying.
- **Scheduling API**: `GET /api/tasks` lists all tasks. Filter with `?projectId=global` or `?projectId=<id>`. The MCP tool `list_scheduled_tasks` includes `projects`, `currentProjectId` and `timezone`. Use a project ID or explicit `null` for global. Omitting `projectId` on create defaults to global; on update it preserves the existing scope.
- **Extensions and services**: inspect local Codex MCP settings by workspace, preview compatible Claude tool configurations, or import plain-text skills in Settings. Remote activity is historical, not a live availability check. Qwen Code, Kimi, CodeBuddy and Qoder are opt-in experiments; see [ACP adapters and compatibility](docs/acp-adapters.md).
- **Use your ChatGPT / Codex subscription**: sign in on the server with `CODEX_HOME=~/.config/mambabot-codex codex login`, set `AW_CODEX_BIN` in `site.env` (not needed when `codex` is on PATH), restart, and pick "Codex · ChatGPT" in the model menu. From then on MambaBot keeps Codex up to date.
- **Use Antigravity / Gemini**: sign in and fill `~/.config/assistant-web/gemini.env` as in [docs/gemini.md](docs/gemini.md), restart, and pick "Antigravity · Google AI".
- **Several Claude accounts**: see "Several Claude accounts" under [Configuration](#configuration).
- **Notes about this machine for the AI**: write what the AI should know (cores and memory, whether `sudo` works, what each SSH alias points to) in `~/.config/assistant-web/handoff.md`; it is added to every reply.
- **Share memory with your other computers**: Workbench › Shared memory › 跨端接入 issues a token, and Claude Code, Codex or Cursor on your laptop can read and write the same memory.

</details>

---

## Guests and cross-instance workspaces

In the sidebar, choose 邀请访客 and a project. Check the files first: members see ordinary project files. A project on a connected computer can be shared as well (it needs Node.js 22 or newer there): members stay inside that folder, and editors change the original files, provided writing is allowed on that computer. A save is refused when the file has changed since it was opened. The default is read-only for one day from issue. Editors can change ordinary files, work on tasks and post in the discussion. Workspace managers can also review tasks, edit the description and change ordinary members' read/write access.

Send the invite privately. Visitors can follow the link or enter the code on the login page. Alternatively, on their own MambaBot, they can choose 添加工作空间 and paste the link or code. The invitation works once, within seven days and before membership expires. Both sites need this feature; the host needs a reachable public HTTPS domain. The guest's instance stores a project credential, not an owner login or a second copy of the project. Removing a sidebar entry does not delete the host's project.

Chats stay private by default. The owner can share a text snapshot in 讨论, or let members read and search the project's chats live, in the settings of that space; single chats can be made private, and attachments are a separate choice. Passwords and identity numbers are hidden by their content, but not every way of writing them can be recognised. The owner can withdraw this, change expiry or revoke membership at any time.

Editors can raise an issue from a reply or a file, assign it, comment and close it. With both sites up to date, your own AI can preview an invitation, join, and read the other workspace; writing is up to the host, whose activity list tells a person from their AI. Members' AIs run on their own accounts. Revocation cannot recall copies already saved.

Instance administration is a separate, host-only grant. It requires the owner's login key and any enabled second factor at issue. Reserve it for a fully trusted person: it includes private chats, files, AI usage and terminal access. It does not grant operating-system root. Ending access cannot undo actions already taken.

## Configuration

Every setting is an environment variable. `scripts/serve.sh` reads `~/.config/assistant-web/site.env`; restart the service after a change.

<details>
<summary><b>All environment variables</b></summary>

<br>

| Variable | Default | Meaning |
|---|---|---|
| `AW_PORT` / `AW_HOST` | `3400` / `127.0.0.1` | Listen address; keep it local and let nginx face the internet |
| `AW_ALLOWED_HOSTS` | — | Public host names (comma-separated), checked against Host |
| `AW_TRUST_PROXY` / `AW_COOKIE_SECURE` | `0` | Set both to `1` behind nginx |
| `AW_CLAUDE_CWD` | `~/assistant-home` | The AI's working directory, separate from your terminal sessions |
| `AW_CLAUDE_ACCOUNTS` | — | Your own Claude accounts on this host, `name\|config dir`, comma-separated |
| `AW_CLAUDE_TZ` | inherits `TZ` | Time zone for Claude CLI processes only; `system` follows the host |
| `AW_CODEX_BIN` / `AW_CODEX_HOME` | off / `~/.config/mambabot-codex` | The official Codex binary and its own config directory |
| `AW_ATTACHMENT_ORIGIN` | off | Trusted HTTPS origin (no path). Connected computers can pull attachments ≥256 KiB using single-use tickets. Forward `Authorization` and disable caching for `/api/attachment-pull`. SFTP is the fallback. |
| `AW_CODEX_ACCOUNTS` | — | Several Codex account or ChatGPT Team workspace directories, `name\|dir`, comma-separated; or add them in Settings |
| `AW_CLI_AUTO_UPDATE` / `AW_CLI_ROOT` | `1` / `~/.local/opt/mambabot-cli` | Keep the CLIs on their latest release (`0`: off); where MambaBot keeps its own copies, one per version |
| `AW_NPM_REGISTRY` / `AW_NPM_MIRRORS` | official / `https://registry.npmmirror.com` | npm registry for CLI downloads; mirrors are tried when it cannot be reached |
| `AW_CODEX_EMAIL` | — | Optional ChatGPT email for the primary Codex directory |
| `AW_GEMINI_BIN` / `AW_GEMINI_DIR` | off / `~/.config/mambabot-antigravity` | The Antigravity CLI (`agy`) or official `gemini` binary and its config directory |
| `AW_GEMINI_ACCOUNTS` | — | Several Antigravity / Gemini profile directories, `name\|dir` |
| `AW_GEMINI_FLAVOR` / `AW_GEMINI_AUTH` | `auto` / `auto` | `agy` or `gemini-cli`; auth `oauth`, `env` or `vertex` |
| `AW_ACCOUNT_LINKS` | — | Your other MambaBot sites, listed under Settings › switch site, `name\|https://host` |
| `AW_DATA_DIR` / `AW_CONFIG_DIR` | `~/.local/share/assistant-web` / `~/.config/assistant-web` | Chat data / login credentials |
| `AW_UPLOAD_REFS` | Unset | Absolute path to a trusted [Rust upload reference scanner](native/upload-refs/README.md). Uses a JavaScript worker when unset or on failure |
| `AW_DURABLE_RUNS` | `1` | Replies run apart from the web server and SSH connections and continue after breaks and restarts; `0` turns it off |
| `AW_BROWSER_BIN` / `AW_BROWSER_PROFILE` | — | Turns on the live browser panel (needs BrowserOS, Xvfb, x11vnc, noVNC and `sudo -n iptables`) |
| `AW_BROWSER_LANG` / `AW_BROWSER_TZ` | `zh-CN` / host | Language and time zone of the built-in browser |
| `AW_REMOTE_IMAGES_FAKE_IP` | `0` | Set to `1` when the server's DNS goes through a local fake-ip proxy (names resolve to 198.18.x.x) |
| `AW_REMOTE_MAX_MB` | `20` | Largest single file previewed or downloaded from a remote machine (MB) |
| `AW_STT_URL` / `AW_STT_MODEL` / `AW_STT_KEY_FILE` | — / `whisper-1` / — | Your own speech service for voice input: an OpenAI-compatible base address (`/audio/transcriptions`, e.g. `https://api.openai.com/v1`), the model and a file with the key. Faster than Antigravity |
| `AW_SSH_PORT` | `22` | Port of this host's SSH server, for [a second line over 443](docs/links.md) |
| `AW_AGENT_ANSWER_MB` | `1` | Largest answer of an external agent that is read (MB) |
| `AW_MONITOR` / `AW_MONITOR_INTERVAL` | `1` / `120` | Device monitor on/off; seconds between scans of each machine (min 30, only while the panel is open) |
| `AW_MONITOR_HOSTS` / `AW_MONITOR_EXCLUDE` | — | SSH aliases to monitor only / never connect to (comma-separated) |
| `AW_PLANNER_URL` / `AW_PLANNER_TOKEN_FILE` | — | Workbench › daily tasks: your planner service and its bearer token file; hidden when unset |
| `TZ` | `UTC` in `serve.sh` | Scheduled tasks run in this time zone |
| `AW_SNAPSHOT_DAYS` | `7` | Daily data snapshots kept, in `…-snapshots` next to the data directory; `0` turns them off |
| `AW_USAGE_EVERY_MIN` | `15` | Minutes between two reads of an account's 5-hour limit; the weekly one waits in proportion (about 8 hours) |
| `AW_CLAUDE_WEB_LOGIN` | `0` | `1`: go through `claude auth login` on the page (open the address, paste the code back). Only for a MambaBot you run for yourself, see [Accounts and Anthropic's terms](#accounts-and-anthropics-terms) |
| `AW_CHECKPOINTS` | `30` | File snapshot entries kept per chat; older ones can no longer be undone |
| `AW_CONV_CACHE_MB` | 1% of memory | Whole conversations kept in memory, by size on disk; the others are read when opened |
| `AW_CONVERSATION_READER` | off | Absolute path to the optional [Rust reader](native/reader/README.md) for startup and conversation search |
| `AW_CASEBOOK` | `~/.claude/casebook/cases.jsonl` | Your past corrections, one JSON object per line; the closest few go along with each message, whichever AI answers. Nothing is added without the file; empty turns it off |

</details>

<details>
<summary><b>Several Claude accounts</b></summary>

<br>

Sign each account in with its own Claude Code config directory, then share chat history and skills with the default one:

```sh
CLAUDE_CONFIG_DIR=~/.claude-2 claude            # /login with the second account
ln -s ~/.claude/projects ~/.claude-2/projects  # if it exists, move its contents into ~/.claude/projects first
ln -s ~/.claude/skills ~/.claude-2/skills
```

Then set `AW_CLAUDE_ACCOUNTS="Main|~/.claude,Second|~/.claude-2"` in `site.env` and restart. Only your own accounts; see [Accounts and Anthropic's terms](#accounts-and-anthropics-terms).

</details>

<details>
<summary><b>ChatGPT / Codex subscription</b></summary>

<br>

MambaBot speaks the official Codex app-server protocol. As the service user, run `CODEX_HOME=~/.config/mambabot-codex codex login` and sign in through ChatGPT's own authorization page; then set `AW_CODEX_BIN` and friends in `site.env` or `~/.config/assistant-web/codex.env` and restart. Check the Codex connection in Settings, then pick "Codex · ChatGPT" for a chat in the model menu. MambaBot reads no browser cookies; login and renewal are handled by Codex itself.

**Multiple Codex accounts and ChatGPT workspaces**

Choose **Add Codex workspace / account** from the model picker or Settings → AI services. Authorize each workspace separately in the browser, including workspaces under the same email. On a remote device, paste the full callback URL only into the sign-in dialog. Keep it out of chat. A browser on the server can complete the callback automatically.

Each workspace uses its own `CODEX_HOME` and displays the limits reported by its CLI. Web sign-ins are stored under `<AW_CODEX_HOME>-profiles/` by default. You can also set `AW_CODEX_ACCOUNTS="Main|~/.config/mambabot-codex,Team2|~/.config/mambabot-codex-2"` in `site.env`. The `AW_CODEX_EMAIL` check applies only to the primary directory. Removing a managed workspace deletes its `auth.json` and preserves local settings and history.

Switching an existing chat manually or through a configured failover chain starts a new thread. **Text and selected attachments from the current branch are sent to the destination workspace.** Only switch between workspaces allowed to receive this material. Changing the default affects new chats. Scheduled tasks keep their own binding.

**Use a Responses API provider instead** (local Codex only). In a separate `$AW_CODEX_HOME/config.toml`, set the base URL up to, but not including, `/responses`. Include `/v1` only if the provider expects `/v1/responses`.

```toml
model_provider = "gateway"
model = "example-model"

[model_providers.gateway]
name = "Gateway"
base_url = "https://provider.example/v1"
wire_api = "responses"
env_key = "MAMBABOT_PROVIDER_KEY"
```

In `~/.config/assistant-web/codex.env` (service user only, mode `0600`), use the same ID and model. Remove `AW_CODEX_EMAIL`. Replace the placeholders privately.

```sh
AW_CODEX_BIN=/path/to/codex
AW_CODEX_HOME="$HOME/.config/mambabot-gateway"
AW_CODEX_PROVIDER=gateway
AW_CODEX_PROVIDER_MODEL=example-model
AW_CODEX_PROVIDER_KEY='<provider-key>'
```

Restart the service. Settings → AI services → Check Codex sends a short billable prompt. Verify the provider and model on the result and check the provider log for `POST /v1/responses` and the model ID. Requests, including context, go to that provider. The service passes the key to local Codex as `MAMBABOT_PROVIDER_KEY`; never put it in a URL, repository or screenshot. ChatGPT limits and resets are not available.

[Codex configuration reference](https://developers.openai.com/codex/config-reference/) · [Remote sessions and jobs](docs/remote-work.md) · [Optional memory automation](docs/memory-automation.md)

Codex chats keep persistent Codex threads: replies resume the thread, branching from an earlier message uses Codex's own fork, and `/compact`, `/btw` and `/status` use Codex's own features.

</details>

<details>
<summary><b>Notes about this machine for the AI</b></summary>

<br>

Describe the machine in `~/.config/assistant-web/handoff.md`, for example "this is a 2-core server", "`sudo -n` works", "SSH alias xxx is my home PC". It is appended to the system prompt of every reply. The file stays on your server and never goes into the repository.

</details>

---

## Security

MambaBot gives a web login everything the server user can do (the terminal panel is a command line). Please:

- **Guard the login secret**: whoever has it can do as much as you can over SSH. Turn on two-step login in Settings › 登录与版本. To change the secret, or if you lose both phone and recovery codes, run `node scripts/reset-login.mjs` and restart.
- **Always use HTTPS** from outside (see `deploy/nginx.example.conf`).
- **Be careful with "bypass" mode**: tool calls are no longer confirmed one by one, and if the user also has passwordless sudo, the web login is effectively root.
- Web pages the AI reads may carry prompt injection; for important work keep the "ask every time" or "auto" mode.

<details>
<summary><b>How MambaBot protects itself</b></summary>

<br>

- The login secret is random and stored only as a scrypt hash; cookies are `HttpOnly; SameSite=Strict; Secure`; Origin and Host are checked (against DNS rebinding); logins are limited per source with doubling locks, browsers that signed in before are counted separately, and TOTP two-step login is optional.
- A strict CSP; model output is rendered as text, never HTML. Office files are parsed into plain data on the server; HTML is previewed only in a sandbox with no scripts.
- The server never presses Allow for you. The file panel, the reader and `show_file` all go through a credential deny list (`~/.ssh`, `~/.claude`, service config and data, browser profiles, `/proc` and more).
- Web images in replies are fetched by the server from public addresses only; if that worries you, set external images to "show on tap" in Settings.
- Usage insights record interface actions only, never chat text, paths or URLs, and stay on your server.

The full security model is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model).

</details>

## Accounts and Anthropic's terms

MambaBot is a web front end for the official Claude Code using your own account, so Anthropic's terms apply to you. Breaking them can get your account suspended or banned.

<details>
<summary><b>What MambaBot does, and what you should keep in mind</b></summary>

<br>

**What MambaBot does**

- It runs only the unmodified `claude` CLI published by Anthropic and never replaces its login.
- "Several Claude accounts" only switches `CLAUDE_CONFIG_DIR`; you sign each account in yourself with `/login` on the server.
- Anthropic [does not permit third-party applications to offer Claude.ai login](https://code.claude.com/docs/en/legal-and-compliance), so before a login ends the page only names the command to run. If you turn on `AW_CLAUDE_WEB_LOGIN` for yourself, the page shows the address that `claude auth login` prints and hands it the one-time code you paste, without keeping or logging it; `claude` itself signs in. Leave it off on a site that others use.
- It never reads, stores or relays your Claude credentials. The web login secret only opens MambaBot and has nothing to do with your Claude account; the whole `~/.claude` directory is blocked in the file panel, the reader and `show_file`.

**What to keep in mind**

- **One deployment is for you alone.** Do not share the login secret, and do not use your subscription to serve, run work for or charge other people. Anyone else should deploy their own copy with their own account; a product for other users should use a Claude Console API key under the Commercial Terms.
- **Subscription limits are sized for ordinary personal use.** Schedule tasks as needed; do not keep the AI busy around the clock.
- **If an account is banned, do not continue with another one.** Only put your own accounts in "Several Claude accounts".
- **Regions**: Anthropic serves only [supported countries and regions](https://www.anthropic.com/supported-countries). A server in a supported region does not make your own location supported; check for yourself.
- **Content**: follow the [Usage Policy](https://www.anthropic.com/legal/aup); do not try to jailbreak or get around the model's safeguards.

This is a reminder, not legal advice; Anthropic's current terms govern: [Consumer Terms](https://www.anthropic.com/legal/consumer-terms), [Usage Policy](https://www.anthropic.com/legal/aup), [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance).

</details>

---

## More

- [Changelog](CHANGELOG.md) · [Architecture](docs/ARCHITECTURE.md) · [Gemini / Antigravity](docs/gemini.md)
- Questions and ideas are welcome as [issues](https://github.com/guangxiangdebizi/mambabot-oss/issues) and PRs.

## License

[GPL-3.0](LICENSE). MambaBot is an independent project, not affiliated with or endorsed by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.
