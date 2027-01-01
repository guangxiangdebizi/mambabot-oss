<div align="center">

<img src="public/icon.svg" width="76" alt="MambaBot">

# MambaBot

**开源、自托管的 AI 工作台**

在一个地方管理记忆、工具、项目和定时任务。<br>
从手机或电脑派活，每个对话和任务都能选择在服务器或已接入电脑上运行的 AI，也能把工作交给外部 Agent。

[![version](https://img.shields.io/github/v/release/guangxiangdebizi/mambabot-oss)](https://github.com/guangxiangdebizi/mambabot-oss/releases/latest)
[![license](https://img.shields.io/badge/license-GPL--3.0-2b7489)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2022-3c873a)](https://nodejs.org)
[![deps](https://img.shields.io/badge/npm%20%E4%BE%9D%E8%B5%96-0-555)](package.json)

**简体中文** · [English](README.en.md)

[电脑端](#电脑端) · [手机端](#手机端) · [快速开始](#快速开始) · [腾讯云实战教程](#实战教程从零在腾讯云上搭一台) · [配置](#配置) · [安全](#安全须知)

</div>

<p align="center">
  <img src="docs/screenshots/release/desktop-hero.png" alt="桌面的路线表和清单" width="920">
</p>
<p align="center"><sub>桌面与手机截图均来自基于 v0.29.1 的实际界面，使用隔离演示数据。</sub></p>

## 为什么是 MambaBot

- **官方 CLI**：Claude Code 与 Antigravity 可用账号登录或 API Key。Codex 默认使用 ChatGPT 订阅，服务器本地的 Codex 也可显式指定兼容 Responses API 的服务商。
- **零依赖**：一个 Node.js 进程，没有 npm 依赖，没有构建步骤。2 核 4G 的小服务器就能跑。
- **跨设备接续**：执行宿主能在短时断线期间继续工作。服务重启后，有检查点的回复可从原进程接续。调度和平台工具仍需要中心服务在线。
- **每一步都看得见**：跑过的命令和输出、改过的文件、正在用的浏览器都在右侧面板里；需要授权的操作变成一张卡片，由你点“允许”。
- **手机优先**：适配手机屏幕，可以添加到主屏幕；关掉网页、锁屏也能收到回复完成或需要授权的系统通知；没网时能看最近打开过的对话；弱网下首屏只要一轮请求，图片先压缩，上传下载都能断点续传。
- **工作空间与账号分开**：服务器保存对话和平台记忆。远端 CLI 使用执行电脑的登录态和额度，项目文件可以留在那台电脑上。共享项目不会把你的 AI 账号分给成员。发给模型或外部 Agent 的内容会传给所选服务。

<details>
<summary><b>和 ChatGPT dots、Grok Bot、Meta Muse 比</b></summary>

<br>

今年几家大厂都在做常驻 Agent：给 AI 一台自己的云电脑和浏览器，你在手机上派活，它在后台跑。这些产品要么要贵的订阅档，要么限地区，数据和电脑都在厂商的云里。MambaBot 把同样的体验放到你自己的服务器上。

| | ChatGPT dots | Grok Bot | Meta Muse | **MambaBot** |
|---|---|---|---|---|
| 形态 | 常驻 Agent，自带云电脑和 Chrome | 一组“AI 同事”，共享云电脑 | 个人 Agent，专属安全虚拟机 | **你自己云主机上常驻的 Claude Code / Codex / Gemini** |
| 定时 / 例行任务 | 主动做只读调研 | 教会一次，存成 routine 自动跑 | 未公开 | **cron 定时任务，每个任务单独选服务和模型** |
| 浏览器 | 云电脑里的 Chrome，可以打开看 | 能登录没有 API 的网站 | 连接器 | **实时浏览器面板，登录、验证码交还给你** |
| 安全把关 | 代码级护栏和自动审查 | — | Sentinel 审批对外操作 | **每个工具调用弹授权卡片，四种权限模式** |
| 数据在哪 | OpenAI 云 | xAI 云 | Meta 虚拟机 | **你自己的服务器** |
| 开源可改 | 否 | 否 | 否 | **是（GPL-3.0）** |

<sub>竞品信息来自公开报道，以官方为准。MambaBot 与这些公司和产品没有任何关联。</sub>

</details>

---

## 电脑端

宽屏是三栏工作台：左边是项目和对话，中间聊天，右边是文件、终端和旁路提问面板，可以拖动调宽，也可以全部收起。右上角的工具默认折叠成一个按钮，常用的可以钉出来。

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/release/desktop-model.png" alt="服务、模型与推理强度"></td>
    <td width="50%"><img src="docs/screenshots/release/desktop-dark.png" alt="深色对话"></td>
  </tr>
  <tr>
    <td><sub><b>模型菜单</b>：每个对话单独选 AI 服务、账号、模型和推理强度。</sub></td>
    <td><sub>深色模式：表格和清单跟随系统主题。</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/release/desktop-palette.png" alt="命令面板"></td>
    <td><img src="docs/screenshots/release/desktop-diff.png" alt="展开文件改动"></td>
  </tr>
  <tr>
    <td><sub>命令面板：用 Ctrl/Cmd+K 找操作或对话。</sub></td>
    <td><sub>文件改动：展开编辑步骤，逐行核对差异。</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/release/desktop-tasks.png" alt="项目定时任务"></td>
    <td><img src="docs/screenshots/release/desktop-appearance.png" alt="外观与引导设置"></td>
  </tr>
  <tr>
    <td><sub><b>定时任务</b>：每个任务可选全局或项目工作空间，独立指定服务和模型。</sub></td>
    <td><sub>外观与布局：按设备调整按钮、密度和引导退隐。</sub></td>
  </tr>
</table>

<details>
<summary><b>对话：像聊天一样用 Claude Code</b></summary>

<br>

- **模型与推理强度**：可选的模型直接来自 CLI（Opus、Sonnet、Haiku……），每个对话单独选。运行时实际用的模型和你选的不一样时，页面会明确提示。
- **CLI 自动跟到最新版**：新模型往往要新版 CLI 才列得出来。MambaBot 每 6 小时检查一次 Claude Code、Codex、Antigravity（包括接入的其他电脑），新版本放在旁边、确认能启动并列出模型后才让新回复用上，不行就继续用旧版。第一次出现的模型在菜单里标「新」；如果你一直用的是 CLI 的默认模型，新对话会跟着换到新的默认模型，已有对话不变。没设置路径的 CLI 会自动在 PATH 里找。
- **各家 CLI 自己的设置**：“设置 › AI 服务 › CLI 设置”里能直接改自动压缩、压缩时机、默认推理强度等。有哪些设置项来自 CLI 自己（Claude Code、Antigravity 官方发布的设置说明，Codex 按装着的版本现场生成），CLI 升级后新出的设置自动出现；也可以直接对 AI 说“以后上下文到 80% 再压缩”。只影响 MambaBot 发起的回复，不动你终端里的配置；权限、登录、密钥类的设置不开放。服务器或接入的电脑上还没装的 CLI，在同一页一键安装。
- **分支**：编辑任何一条消息、重新生成任何一条回复，都会从当时的上下文分叉成新分支（`‹ 1/2 ›`），旧分支随时切回去。
- **附件**：图片和文件（≤ 50 MB）直接拖进对话或粘贴。图片先在网页里压缩再上传（点缩略图上的“已压缩”可改传原图），有进度，断线后从断点接着传。存得多了，在「设置 › 额度与用量 › 上传的文件」里清理。
- **发送不卡顿**：点发送后消息立刻出现，网络断了会自己重试；每条消息带唯一编号，不会重复发送。每个对话有自己的输入框，没发出去的文字和附件跟着对话走，刷新也不丢。
- **补充 / 排队**：默认发到主对话。回复进行中，要改当前任务就用“补充”；要等它做完再问，选“排队”后发送。每条问题单独开始一轮。关掉页面也能继续，开始前可撤回文字和附件。上一轮停止或失败时，队列暂停，点“继续发送”才会接着发。外部智能体不支持排队。
- **提问**：支持旁路提问的服务在新对话、空闲时和回复中都能切到“提问”，也可以输入 `/btw 问题`。回答留在提问面板，点击“带入对话”才会复制到主输入框。远程电脑上的对话暂不支持旁路提问。
- **引用**：选中回复里的一段文字，点“引用”加到输入框，代码块保留为代码块。
- **图文并茂**：回复里的 Markdown 图片直接显示，可以是服务器上的文件或网络图片（由服务器代为加载，手机在国内也能看到海外图片），点开全屏左右切换。
- **交付文件**：报告、表格、压缩包由 AI 用 `show_file` 作为附件卡片交给你，点开即读，也能下载（有进度，可续传）。
- **公式和图表**：回复里的 LaTeX 公式（`$…$`、`$$…$$`）用 KaTeX 排版，Mermaid 流程图、时序图直接画出来，可放大、可看源码；价格里的 `$5`、命令里的 `$HOME` 不会被误当成公式。
- Markdown 表格、代码高亮和一键复制、深色模式、全文搜索、导出 Markdown、只读分享链接。

</details>

<details>
<summary><b>文件阅读器：不用下载，网页里直接看</b></summary>

<br>

| 类型 | 怎么显示 |
|---|---|
| PDF | 内置 pdf.js：中文正常显示，文字可选中复制，缩放、页码，“目录”按书签跳转，全文搜索，长文档按需渲染，带密码的可以输入密码 |
| Word（docx） | 标题、段落格式、编号、表格（含合并单元格）、图片、链接，“目录”按标题跳转 |
| Excel（xlsx） | 多个工作表切换，合并单元格，日期、百分比、千分位等格式 |
| PowerPoint（pptx） | 逐页显示标题、文字层级、图片、表格和演讲者备注 |
| CSV / TSV | 表格显示，自动识别 GBK 编码 |
| Markdown、代码、文本 | Markdown 排版（公式、Mermaid 图，相对路径图片也能显示，可切换源码），代码带行号 |
| Jupyter 笔记本 | Markdown 单元格、代码、文本输出和图表 |
| 图片、音视频 | 图片可全屏，音视频可以拖动进度 |
| HTML | 不运行脚本、不联网的安全预览，可切换源码 |

回复里的文件链接、反引号里的路径、上传的附件、交付的文件卡片、文件面板的目录树，点一下都能打开。凭据和服务数据所在的位置一律打不开。

</details>

<details>
<summary><b>项目、文件面板和终端</b></summary>

<br>

- **项目**：可以选择服务器或已接入电脑上的工作目录。项目里的对话可以复用该目录的文件、项目指令和记忆。
- **文件面板**：显示当前项目的目录树，点文件就用阅读器打开；AI 改完文件后自动刷新。文本文件可以直接改，保存只动你改的那几行，编码和权限不变。`.env`、私钥、`.ssh`、`.git` 等不显示。
- **撤销一轮的改动**：AI 改文件之前先留一份。在「Git 与文件快照」里看每一轮新建、修改、删除了哪些文件，不满意就整轮撤销，撤销后还能改回来。由命令改动的文件会列出来，写明不能撤销。
- **终端面板**：在项目目录里自己跑命令，输出实时显示，`cd` 会保留，可以随时 Ctrl+C。AI 在当前对话里跑过的每条命令也列在这里，点开看完整命令和输出。
- **斜杠指令**：输入 `/` 列出 CLI 自带的和网页专属的指令；`/compact` 压缩上下文，`/status` 看上下文占用和花费。
- **常用 Prompt 模板**：常用的话存成模板，输入 `/p` 加名字或 Ctrl/⌘ + K 搜索就能插入，支持 `{{selection}}`（选中的文字）、`{{clipboard}}`、`{{date}}`；也可以对 AI 说“把这段存成模板”。
- **发送前翻译**：输入框里打开开关，写中文直接发，先用你指定的账号和模型译成英语（或其他语言）再交给当前 AI；对话里显示原文，可展开看实际发出的译文。翻译只看这条消息的正文，不带工具和历史。
- **引用另一个对话**：输入 `@` 选对话，或直接粘贴对话链接，AI 会自己去读那个对话的正文，不用你复制背景。
- **自动起标题**：在「设置 › AI 服务与记忆」里打开后，新对话发出第一条消息，就由你选的小模型起一个短标题。默认关闭。
- **回复语言**：默认简体中文，可以改成其他语言或跟随你的消息，对所有 AI 和接入的电脑都生效。
- **上下文额度**：在「上下文与花费」里给当前对话选更大或更小的上下文，只列引擎真正支持的档位。
- **语音输入**：输入框里的麦克风按钮，边说边出字。很多手机浏览器识别不了（没有这个功能、连不上它的语音服务，或者从 iPhone 主屏幕打开），这时自动改为录音，说完由服务器上的 Antigravity 或你配置的语音服务转成文字，转完就删掉录音。在 设置 › AI 服务与记忆 › 语音输入 里选识别方式和模型。

</details>

<details>
<summary><b>多个 AI 服务和账号</b></summary>

<br>

- **Claude**：服务器上登录了你自己的几个 Claude 账号时，每个对话可以单独选账号，几个账号共用对话记录。
- **Codex · ChatGPT**：通过官方 Codex app-server 接入你的 ChatGPT 订阅，支持续接、分支、`/compact`、`/btw` 和 `/status`。
- **Antigravity / Gemini**：Antigravity CLI（`agy`）或官方 `gemini` CLI，列出套餐里的全部模型。
- **外部智能体**：飞书 aily、豆包工作 AI 同事和其他 Webhook 服务，也能在对话和定时任务里选用。每次只发这一条消息的文字，见 [docs/external-agents.md](docs/external-agents.md)。
- **额度用完自动换用**：在“设置 › AI 服务 › 额度用完时自动换用”排好顺序，某个服务额度用完、登录失效或电脑连不上时，这条回复换下一个服务接着答，回复开头写明换了谁、为什么；可以只对定时任务生效。额度用到 85% 和 95% 时各提醒一次。
- **额度按需读取**：各家的 5 小时额度和每周额度在“设置 › 额度与用量”里一目了然。数字主要来自回复本身，没人看也没人用时不会去查；读不到时会写明，并保留上次的数。
- **登录到期前提醒**：Claude 的登录还剩 5 天和 1 天时各提醒一次，点开能看到在哪台电脑上运行哪条命令重新登录，接入的其他电脑也一样。
- **换服务不丢上下文**：同一个对话中途换到别的服务、账号或电脑时，新的那个会拿到之前每一轮跑过的命令、改过的文件、报错和最近的图片，在固定长度内从最早的轮次开始省略。
- 每个对话、每个定时任务各用各的服务和账号；对话顶部的模型选择器决定新对话从哪里开始。

配置方法见下文[配置](#配置)。

</details>

<details>
<summary><b>远程电脑：操作你家里和公司的电脑</b></summary>

<br>

- 在“设置 › 连接与通知 › 远程机器”里添加服务器 `~/.ssh/config` 里的 SSH 别名（比如通过 Tailscale 或反向隧道连到的家里电脑）和允许浏览的目录，文件面板就能在“云机”和这些目录之间切换，浏览、预览、下载都和服务器上的文件一样。大文件从那台电脑直接流式下载，不占服务器空间。默认只读；给某台机器打开“允许写入”后，可以在网页里直接编辑、新建、重命名，保存前会核对文件有没有被别处改过，不会覆盖。MambaBot 不保存密码，也不生成或导出密钥。
- **远程项目**：新建项目时选一台远程机器上的文件夹，AI 在服务器上运行，但被告知项目文件在哪台电脑、用哪个 SSH 别名操作。机器离线时会先问你。
- **跨电脑运行**：Claude Code、Codex、Antigravity 都可以直接跑在另一台电脑上，回复由那台电脑上的执行宿主托管，断线后按字节接着跑；定时任务、待办、记忆、`show_file` 这些 MambaBot 工具通过隧道照常可用。那台电脑上的 CLI 也会自动更新，但不会在它回复时更新。
- **两条线路**：有的网络会切断 SSH。可以让电脑多开一条走 443 端口的线路，断一条不影响用，见 [docs/links.md](docs/links.md)。
- **设备监控**：一页看全每台电脑是否在线、上面跑着哪些 AI 工具（Claude Code、Codex、Gemini CLI、Cursor……）、各自在做什么。

</details>

<details>
<summary><b>界面随你改：预设、可视化定制和对话式定制</b></summary>

<br>

- 三种预设：**极简对话**、**标准工作台**（默认）、**专业极客**；每个模块（文件、终端、浏览器、提问、待办、定时任务、设备监控、记忆）都能单独开关。
- 顶栏样式、钉出的工具、密度、对话栏宽度都可以在“界面布局”里调。
- 直接对 AI 说“帮我关掉终端，切到极简模式”，所有打开的页面实时生效，不用刷新。
- 本机习惯洞察：只在你自己的服务器上记录界面操作（从不记录聊天内容、路径或网址），发现你常用的折叠工具、从没用过的模块，会在新对话页给出建议，一键应用或交给 AI 讨论。随时可以关掉和清空。

</details>

<details>
<summary><b>可选：实时浏览器面板</b></summary>

<br>

服务器上运行一个真实的 [BrowserOS](https://browseros.com)，AI 操作浏览器时你在右侧实时看着。遇到登录、扫码、验证码，AI 把控制权交给你，你操作完再交还给它。需要 BrowserOS、Xvfb、x11vnc、noVNC，配置见 `AW_BROWSER_BIN`。

</details>

---

## 手机端

手机上是单栏：对话占满屏幕，侧边栏和各个面板从边上滑出来，工作台是一页卡片。按钮都按拇指能点到的位置放，系统的复制菜单不会被挡住。在浏览器里“添加到主屏幕”后就像一个 App。

<p align="center">
  <img src="docs/screenshots/release/mobile-hero.png" alt="路线表和清单" width="24%">
  <img src="docs/screenshots/release/mobile-search.png" alt="对话内查找" width="24%">
  <img src="docs/screenshots/release/mobile-sidebar.png" alt="项目和对话" width="24%">
  <img src="docs/screenshots/release/mobile-slash.png" alt="斜杠指令" width="24%">
</p>
<p align="center">
  <img src="docs/screenshots/release/mobile-center.png" alt="工作台" width="24%">
  <img src="docs/screenshots/release/mobile-ledger.png" alt="额度与归因账本" width="24%">
  <img src="docs/screenshots/release/mobile-dark.png" alt="深色模式" width="24%">
  <img src="docs/screenshots/release/mobile-login.png" alt="登录页" width="24%">
</p>
<p align="center"><sub>对话 · 对话搜索 · 侧边栏 · 斜杠指令 ／ 工作台 · 额度 · 深色模式 · 登录</sub></p>

<details>
<summary><b>手机上按工作空间管理定时任务</b></summary>

<img src="docs/screenshots/release/mobile-tasks.png" alt="按项目查看任务" width="300">

选择「全部任务」查看所有安排，选「仅全局」查看没有绑定项目的任务。打开任务详情，点「编辑 → 任务归属」可更换项目，也能直接新建工作空间。
</details>

<details>
<summary><b>手机上怎么用最顺手</b></summary>

<br>

- **派完活就锁屏**：回复在服务器上跑，和网页连没连着无关。在“设置 › 连接与通知 › 服务端主动推送”里打开“这台设备接收系统通知”，关掉网页、锁屏也能收到回复完成、出错或需要授权的通知（Web Push，iPhone 要先“添加到主屏幕”，再从主屏幕打开），点通知直达对应对话；解锁回来页面自动接上最新进度。
- **没网也能看**：最近打开过的对话存在这台设备上，断网时照样能翻看，联网后自动刷新。
- **授权卡片**：需要授权的操作会把完整命令或文件内容摆在卡片上，“允许”“本次回复内都允许”“拒绝”三个按钮直接点。不想逐条点，可以在设置里换成“自动判断”或“自动允许改文件”。
- **输入框旁的“补充 / 排队 / 提问”**：要改当前任务用“补充”，等它做完再发用“排队”，单独问进度用“提问”。
- **侧边栏**：左上角打开，项目可以折叠，对话可以拖到“置顶对话”；不用的项目可以归档，从侧栏收起，在 ⋯ › 已归档 里找回。点「邀请访客」授权参观或协作，点「添加工作空间」加入对方的项目。定时任务的历次运行每个任务收成一行；正在进行的回复有绿点。
- **弱网**：图片先在手机上压缩再传（4K 截图大约从 6 MB 变成 250 KB），上传下载有进度、断了接着传；发送会自己重试，不会重复。
- **选中文字点“引用”**：按钮出现在输入框上方，不挡系统的复制菜单。

</details>

---

## 快速开始

需要：一台 Linux 服务器、Node.js ≥ 22、已登录的 [Claude Code](https://docs.claude.com/en/docs/claude-code)（`claude` 能正常对话即可，订阅登录或 `ANTHROPIC_API_KEY` 都行）。

```sh
git clone https://github.com/guangxiangdebizi/mambabot-oss.git ~/mambabot
cd ~/mambabot
node src/server.js                # 默认监听 127.0.0.1:3400
```

第一次启动会生成登录密钥，保存在 `~/.config/assistant-web/initial-login-secret`。打开 `http://127.0.0.1:3400`（在你自己电脑上可以用 `ssh -L 3400:127.0.0.1:3400 服务器` 转过来），粘贴密钥登录。

要长期运行、从手机访问，就加上 nginx + HTTPS，见下面的实战教程。

## 实战教程：从零在腾讯云上搭一台

<details>
<summary><b>☁️ 展开：买服务器 → 装环境 → 上线 HTTPS → 手机登录（约 30 分钟）</b></summary>

<br>

我们自己的 MambaBot 就跑在腾讯云**境外轻量应用服务器 2 核 4G · 硅谷**上，下面每一步都在这款机器上走通过。没有域名也行，用 sslip.io 的免费域名就能拿到 HTTPS 证书。

### 1. 买服务器

1. 打开腾讯云官方活动页：<https://cloud.tencent.com/act/pro/double12-2025>，找到**轻量应用服务器**的境外机型（价格以活动页为准）。
2. 地域选**硅谷**（也可以选新加坡、东京等境外地域）。境外地域连 GitHub、npm 和各家 AI 服务都更顺。
3. 配置选 **2 核 4G** 及以上：每条进行中的回复大约占 400 MB 内存，2 核 4G 同时跑 3 个左右很宽裕。
4. 镜像选**系统镜像 → Ubuntu Server 24.04 LTS**。
5. 买好后进[轻量应用服务器控制台](https://console.cloud.tencent.com/lighthouse)，记下**公网 IP**，在实例的“防火墙”页确认放行了 **TCP 22、80、443**（默认规则里一般已经有，没有就添加）。

### 2. 登录服务器

在控制台给实例**重置密码**（或绑定 SSH 密钥），然后在你自己电脑的终端里登录（Windows 10/11 自带 `ssh`）：

```sh
ssh ubuntu@你的公网IP
```

也可以直接点控制台里的“登录”用网页终端。后面所有命令都用这个普通用户执行，不要用 root。

### 3. 装 Node.js 22、Claude Code 和常用工具

```sh
sudo apt update && sudo apt install -y git tmux nginx certbot
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
curl -fsSL https://claude.ai/install.sh | bash     # Claude Code 官方安装脚本，装到 ~/.local/bin
exec bash -l                                       # 让新装的 claude 进入 PATH
node -v && claude --version
```

然后运行 `claude`，按提示用 `/login` 登录你自己的 Claude 账号（会给出一个链接，在手机或电脑浏览器里打开授权，再把代码粘回来）。能正常对话后 `/exit` 退出。

### 4. 下载并配置 MambaBot

先定好访问地址。把公网 IP 里的点换成横杠，后面加 `.sslip.io`，就是一个指向你服务器的免费域名，例如 IP `203.0.113.10` 对应 `203-0-113-10.sslip.io`：

```sh
D=203-0-113-10.sslip.io            # 换成你自己的
git clone https://github.com/guangxiangdebizi/mambabot-oss.git ~/mambabot
mkdir -p ~/.config/assistant-web
cp ~/mambabot/deploy/site.env.example ~/.config/assistant-web/site.env
chmod 600 ~/.config/assistant-web/site.env
sed -i "s/^AW_ALLOWED_HOSTS=.*/AW_ALLOWED_HOSTS=$D/" ~/.config/assistant-web/site.env
```

`site.env` 里默认已经设好 `TZ=Asia/Shanghai`（定时任务按北京时间跑）和放在 nginx 后面需要的 `AW_TRUST_PROXY=1`、`AW_COOKIE_SECURE=1`。其他选项见[配置](#配置)。

### 5. 申请 HTTPS 证书，配置 nginx

```sh
sudo mkdir -p /var/www/certbot
# 先只开 80 端口，让 Let's Encrypt 验证域名
echo "server { listen 80; server_name $D; location ^~ /.well-known/acme-challenge/ { root /var/www/certbot; } }" \
  | sudo tee /etc/nginx/conf.d/mambabot.conf
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/certbot -d $D \
  --agree-tos --register-unsafely-without-email -n --deploy-hook "systemctl reload nginx"
# 证书拿到后换成完整配置（流式输出、上传、浏览器面板都已配好）
sed "s/example.com/$D/g" ~/mambabot/deploy/nginx.example.conf | sudo tee /etc/nginx/conf.d/mambabot.conf >/dev/null
sudo nginx -t && sudo systemctl reload nginx
```

证书 90 天有效，certbot 会自动续期并重载 nginx。

<details>
<summary>用 Caddy 或其他反向代理，页面反复提示「网络断开，正在自动重连」</summary>

页面靠长连接接收更新，每 15 秒一次心跳，超过 40 秒没有收到就会重连。代理如果压缩或缓冲这些响应，心跳会积压。v0.35.0 起响应会标明编码，Caddy 2.6.2 开着 `encode gzip` 也能逐条送达。更早的版本，或自定义了压缩规则时，把实时路径排除在压缩之外，并关闭缓冲：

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

只写 `/api/*/events` 会漏掉对话和终端这类多级路径。

</details>

### 6. 启动，并设置开机自启

```sh
tmux new-session -d -s mambabot -c ~/mambabot scripts/serve.sh
(crontab -l 2>/dev/null; echo "@reboot tmux new-session -d -s mambabot -c $HOME/mambabot scripts/serve.sh") | crontab -
sleep 3 && cat ~/.config/assistant-web/initial-login-secret     # 登录密钥，复制下来
```

`serve.sh` 崩溃后会自动重启，日志在 `~/.local/share/assistant-web/logs/server.log`。

### 7. 手机上打开

<img src="docs/screenshots/release/mobile-login.png" alt="登录页" width="220" align="right">

1. 手机浏览器打开 `https://203-0-113-10.sslip.io`（换成你的），粘贴登录密钥。
2. 浏览器菜单里选“添加到主屏幕”，以后像 App 一样打开。
3. 在“设置 › 连接与通知”里打开系统通知，回复完成或需要授权时会提醒你。
4. 人在国内、服务器在硅谷，网页加载或下载慢的话，可以让服务器改用 BBR：`sudo bash ~/mambabot/scripts/net-tune.sh apply`（影响整台服务器，`revert` 还原，先看脚本开头的说明）。

<br clear="right">

**以后更新**：`cd ~/mambabot && git pull`，然后 `tmux kill-session -t mambabot` 再执行一次第 6 步的第一行。想要测试、备份、失败自动回滚的正式部署，用 `scripts/deploy.sh`（见 `deploy/site.env.example` 里的 `LIVE_DIR`）。

</details>

<details>
<summary><b>✅ 展开：配置好之后，可以让它干什么</b></summary>

<br>

登录以后，直接在输入框里说人话就行。几个上手例子：

| 你说 | 它会 |
|---|---|
| 新建项目“行业研报”，把 `sales.csv`（拖进来）画成柱状图，写三条结论 | 读数据、写脚本、出图，图直接显示在回复里，研报写进项目目录，右侧点开就能看 |
| 每天早上 8 点汇总前一天的行业新闻，写进 `news/` | 建一个定时任务，以后每天自动跑，在“定时任务”里随时暂停或改时间 |
| 服务器磁盘和内存还剩多少？有没有异常进程 | 跑 `df`、`free`、`ps`，整理成表格；命令和输出在终端面板里都能看到 |
| 把研报导出成 PDF 放到 `~/exports` | 弹出授权卡片，写明完整命令，你点了“允许”才执行 |
| `/btw 这个词是什么意思？` | 在提问面板单独回答，空闲时也能用 |
| 记住：以后回复先说结论，用简体中文 | 存成一张共享记忆卡，Claude、Codex、Gemini 以后都按这个来 |
| 帮我把界面切到极简模式，关掉终端 | 直接改界面配置，所有打开的页面立刻生效 |
| 看看我家里那台电脑 `D:\论文` 里的初稿 | 先在“远程机器”里加上 SSH 别名（家里电脑配好 Tailscale 或反向隧道），文件面板就能浏览和预览 |

更多玩法：

- **工作空间定时任务**：侧栏「项目 → … → 工作空间定时任务」只看这个项目。新建时「任务归属」也能直接新建工作空间。选「全局」使用默认目录；选项目会关联项目目录、指令和记忆。换归属后的下一次执行会开新对话，旧对话保留。删除项目前先转移或删除关联任务。待办详情可直接转为定时任务，保存前不会自动执行。
- **定时任务会找你**：登录过期、要付款、要你拿主意时，任务会发通知写明要做什么；固定账号碰上短期额度用完，符合条件时会在重置后自动接着跑一次。任务多了可以按名称、内容、工作空间和是否启用来找。
- **按额度自动选择账号**：在任务编辑页选服务器上的 Codex、模型和推理强度，打开「按额度自动选择账号」，只勾选可以接收该任务和对话历史的订阅账号。模型来源账号也要勾选才会参与。账号池取代指定后备，不用全局换用顺序。接口传 `accountPool`（`poolEligible: true` 的 runtime ID 数组）和 `fallback: null`；`accountPool: null` 恢复固定账号。
- **看调度依据**：任务详情 → 执行历史。系统跳过忙碌或额度不足的账号，优先保留最紧张窗口的余量。可比历史的 token 数（含缓存）和各窗口的用量变化分别取第 90 百分位，不做固定换算。没有可比记录时按余量选择。中途额度用完时，可安全续接的工作在同一对话内换号；执行过命令、写文件或有不明操作时停止，先核对原对话再决定是否重试。
- **定时任务接口**：`GET /api/tasks` 列出全部；用 `?projectId=global` 或 `?projectId=<id>` 筛选。MCP 的 `list_scheduled_tasks` 同时返回 `projects`、`currentProjectId` 和 `timezone`。新建或更新时传 `projectId`；`null` 代表全局，省略时新建默认全局，更新保持原归属。
- **扩展与服务**：在「设置 → AI 服务与记忆」按项目检查本机 Codex MCP、预览支持的 Claude 工具配置或导入纯文本技能包。远端调用记录不代表当前可用。Qwen Code、Kimi、CodeBuddy 和 Qoder 需显式启用，见 [ACP 适配与验证范围](docs/acp-adapters.md)。
- **接入 ChatGPT / Codex 订阅**：在服务器上 `CODEX_HOME=~/.config/mambabot-codex codex login` 登录（`codex` 在 PATH 里就不用填 `AW_CODEX_BIN`），重启后模型菜单里就能选“Codex · ChatGPT”。之后 Codex 的版本由 MambaBot 自动更新。
- **接入 Antigravity / Gemini**：按 [docs/gemini.md](docs/gemini.md) 登录并填写 `~/.config/assistant-web/gemini.env`，重启后选“Antigravity · Google AI”。
- **多个 Claude 账号**：见[配置](#配置)里的“多个 Claude 账号”。
- **写给 AI 的本机说明**：在 `~/.config/assistant-web/handoff.md` 里写这台机器的情况（几核几 G、能不能 `sudo`、SSH 别名指向哪），每次回复都会带上。
- **从别的电脑接入共享记忆**：工作台 › 共享记忆 › 跨端接入，生成令牌，本机的 Claude Code、Codex、Cursor 都能读写同一份记忆。

</details>

---

## 邀请参观和跨站协作

1. 在侧栏点「邀请访客」，选择项目，填写称呼、权限和期限。默认只读、一天，从生成邀请时开始计时。先检查目录内容，普通文件对所有成员可见。
2. 私下发送邀请码或链接。直接打开链接，或在登录页点「使用邀请码参观」。对方也可以在自己的 MambaBot 侧栏点「添加工作空间」，粘贴邀请码或链接，核对域名、项目和权限后加入。两种入口共用一次领取机会，7 天内且须在访问到期前使用。再次领取请在成员旁重新生成。
3. 读写成员可改普通文件、协作任务并发讨论消息。空间管理员还可验收任务、编辑说明、调整普通成员的读写权限。成员在「更多 → 我的空间设置」里可选择进入空间时打开哪一页、是否展开说明，按浏览器、空间和成员分别保存。

4. 点「成员」中期限旁的「调整」可续期。移除成员即收回该空间的权限；受邀方「移除入口」只解除自己实例的挂载。重新加入同一空间会更新授权，不会复制数据。跨站要求双方支持此功能，邀请方提供可达的公网 HTTPS 域名。

**远程电脑项目**：电脑需已接入设备中心，并装有 Node.js 22 或更新版本。确认共享后，成员只能进入这个项目文件夹，可以查找、预览和下载。成员可编辑且电脑已允许写入时，还能直接改原文件、新建、上传（单个文件默认 20 MB）、重命名和删除。保存前会核对原件内容；有冲突时请重新打开合并，旧版本留在项目回收站。电脑离线时会明确提示。不开放终端和其他项目。

**Issue**：读写成员可以在同步消息或文件旁提 Issue。在「任务」里查看来源、指派、评论、跟踪和关闭。编辑文件时可关联 Issue，成功保存后会出现改动记录。

**协作设置**：在项目菜单的「项目设置与指令 → 协作设置」或「共享项目 → 设置」修改。只影响选中的项目。

- 默认仅手动分享：在「讨论」里发布当前分支的固定文字快照。也可以持续同步指定对话，或在「设置」里让这个空间的对话对成员可见（含历史、新建和移入的对话）。从别处来的对话和它的副本跟随原对话，原对话不可见时它们也不可见。同步只读，回复完成后更新，不含工具详情和未发送文字。密码、证件号等会按内容隐藏，但不能保证识别所有写法，分享前仍需确认正文。
- 对话菜单里的「设为私密」或设置里的「私密」同时隐藏对应快照。归档或移出项目会停止同步，但不会撤回另行发布的快照。要永久撤回快照，在「讨论」点「收回」。收回不影响已保存到别处的副本。
- 成员在「讨论」里按标题和正文搜索可见的同步对话。附件默认关闭，可按空间或按成员开放，开放后能拿到附件原件。升级前的旧邀请保留仅快照权限，须在「设置」里勾选或逐人调整。
- 在「成员」里可单独设置对话权限和成员 AI 权限，个人设置优先于空间默认值。AI 最多拥有该成员的普通读写权限，不能代行管理。默认直接接入跟随成员，跨站接入只读。协作双方各用自己的账号和额度。
- 两端都升级后，可让自己的 AI 用 `preview_workspace_invite` 预览、`add_workspace` 加入，用 `list_workspaces` 列出挂载入口，用 `read_workspace` 查看项目、任务、文件、讨论与已共享对话。经授权可用 `update_workspace` 写文本文件、认领和交付任务、发讨论消息。`remove_workspace` 只移除本机入口，不删除对方数据。

**实例管理员**：在「邀请访客」下展开「实例管理员（Root）」。仅所有者可以验证自己的登录密钥和已开启的两步验证后生成专用邀请。该邀请仅在本站兑换，可使用整个实例的对话、文件、AI 额度和终端。它不授予操作系统 root 身份。只给完全信任的人；撤销会结束登录，不能撤销已经执行的操作。

## 配置

所有设置都是环境变量，`scripts/serve.sh` 从 `~/.config/assistant-web/site.env` 读取，改完重启服务生效。

<details>
<summary><b>全部环境变量</b></summary>

<br>

| 变量 | 默认值 | 说明 |
|---|---|---|
| `AW_PORT` / `AW_HOST` | `3400` / `127.0.0.1` | 监听地址，建议只监听本机，由 nginx 对外 |
| `AW_ALLOWED_HOSTS` | — | 对外的域名（逗号分隔），用于 Host 校验 |
| `AW_TRUST_PROXY` / `AW_COOKIE_SECURE` | `0` | 放在 nginx 后面时都设成 `1` |
| `AW_CLAUDE_CWD` | `~/assistant-home` | AI 的工作目录，网页会话和你在终端里用的会话互不干扰 |
| `AW_CLAUDE_ACCOUNTS` | — | 你自己在这台机器上的多个 Claude 账号，格式 `名称\|配置目录`，逗号分隔 |
| `AW_CLAUDE_TZ` | 继承 `TZ` | 单独覆盖 Claude CLI 子进程的时区，填 `system` 则跟随宿主机 |
| `AW_CODEX_BIN` / `AW_CODEX_HOME` | 未启用 / `~/.config/mambabot-codex` | 官方 Codex 可执行文件及其独立配置目录 |
| `AW_ATTACHMENT_ORIGIN` | 自动 | 可信 HTTPS 站点地址，不带路径。`AW_TRUST_PROXY` 和 `AW_COOKIE_SECURE` 都为 `1` 时默认取 `AW_ALLOWED_HOSTS` 里的第一个域名，`off` 关闭。接入的电脑用一次性凭据拉取总计 ≥256 KiB 的附件，失败回退到 SFTP。反代需透传 `/api/attachment-pull` 的 `Authorization` 且禁止缓存。 |
| `AW_CODEX_ACCOUNTS` | — | 多个 Codex 账号或 ChatGPT Team 空间目录，格式 `名称\|目录`，逗号分隔；也可在网页设置里直接添加 |
| `AW_CLI_AUTO_UPDATE` / `AW_CLI_ROOT` | `1` / `~/.local/opt/mambabot-cli` | 自动把 CLI 更新到最新版（`0` 关闭）；MambaBot 自己保存的各版本 CLI 放在哪 |
| `AW_NPM_REGISTRY` / `AW_NPM_MIRRORS` | 官方源 / `https://registry.npmmirror.com` | 下载 CLI 用的 npm 源；官方源连不上时依次换镜像 |
| `AW_CODEX_EMAIL` | — | 可选，校验 Codex 主目录的 ChatGPT 邮箱 |
| `AW_GEMINI_BIN` / `AW_GEMINI_DIR` | 未启用 / `~/.config/mambabot-antigravity` | Antigravity CLI（`agy`）或官方 `gemini` 可执行文件及其配置目录 |
| `AW_GEMINI_ACCOUNTS` | — | 多个 Antigravity / Gemini 账号目录，格式 `名称\|目录` |
| `AW_GEMINI_FLAVOR` / `AW_GEMINI_AUTH` | `auto` / `auto` | `agy` 或 `gemini-cli`；认证 `oauth`、`env` 或 `vertex` |
| `AW_ACCOUNT_LINKS` | — | 你的其他 MambaBot 站点，显示在“设置 › 切换站点”，格式 `名称\|https://域名` |
| `AW_DATA_DIR` / `AW_CONFIG_DIR` | `~/.local/share/assistant-web` / `~/.config/assistant-web` | 对话数据 / 登录凭据 |
| `AW_UPLOAD_REFS` | 未设置 | [Rust 附件引用扫描器](native/upload-refs/README.md)的可信可执行文件绝对路径，未启用或扫描失败时使用 JavaScript 工作线程 |
| `AW_DURABLE_RUNS` | `1` | 回复独立于网页服务和 SSH 连接运行，断线、重启后接着跑；`0` 关闭 |
| `AW_BROWSER_BIN` / `AW_BROWSER_PROFILE` | — | 开启实时浏览器面板（需要 BrowserOS、Xvfb、x11vnc、noVNC 和 `sudo -n iptables`） |
| `AW_BROWSER_LANG` / `AW_BROWSER_TZ` | `zh-CN` / 跟随宿主机 | 内置浏览器的语言和时区 |
| `AW_REMOTE_IMAGES_FAKE_IP` | `0` | 服务器 DNS 走本机代理的 fake-ip 模式（解析到 198.18.x.x）时设成 `1` |
| `AW_REMOTE_MAX_MB` | `20` | 远程机器上单个文件预览/下载的上限（MB） |
| `AW_STT_URL` / `AW_STT_MODEL` / `AW_STT_KEY_FILE` | — / `whisper-1` / — | 语音输入改用自己的语音服务：兼容 OpenAI `/audio/transcriptions` 的地址（如 `https://api.openai.com/v1`）、模型和存放密钥的文件。比让 Antigravity 听写快 |
| `AW_SSH_PORT` | `22` | 本机 SSH 服务的端口，给[走 443 的第二条线路](docs/links.md)用 |
| `AW_AGENT_ANSWER_MB` | `1` | 外部智能体返回内容的读取上限（MB） |
| `AW_MONITOR` / `AW_MONITOR_INTERVAL` | `1` / `120` | 设备监控开关、每台机器扫描间隔（秒，最少 30，只在面板打开时扫描） |
| `AW_MONITOR_HOSTS` / `AW_MONITOR_EXCLUDE` | — | 只监控 / 从不连接的 SSH 别名（逗号分隔） |
| `AW_PLANNER_URL` / `AW_PLANNER_TOKEN_FILE` | — | 工作台 › 每日任务：每日规划服务的地址和 Bearer 令牌文件；不设则不显示 |
| `TZ` | `serve.sh` 中为 `UTC` | 定时任务按这个时区计算 |
| `AW_SNAPSHOT_DAYS` | `7` | 每日数据快照保留几天，放在数据目录旁的 `…-snapshots`；`0` 关闭 |
| `AW_USAGE_EVERY_MIN` | `15` | 同一个账号的 5 小时额度最多每隔几分钟读一次，每周额度按比例放长（默认约 8 小时） |
| `AW_CLAUDE_WEB_LOGIN` | `0` | 设成 `1` 后，可以在网页里走完 `claude auth login`（打开网址授权，再粘回授权码）。只给自己部署、自己用的人，原因见[账号与 Anthropic 条款](#账号与-anthropic-条款) |
| `AW_CHECKPOINTS` | `30` | 每个对话保留最近多少条文件快照，更早的不能再撤销 |
| `AW_CONV_CACHE_MB` | 内存的 1% | 常驻内存的完整对话总量（按磁盘大小计），其余打开时再读 |
| `AW_CONVERSATION_READER` | 关闭 | 可选的 [Rust 对话读取器](native/reader/README.md) 的绝对路径，用于启动加载和历史对话搜索 |
| `AW_CASEBOOK` | `~/.claude/casebook/cases.jsonl` | 你以前怎么纠正 AI 的记录，一行一条；发消息时附上最像的几条，每个 AI 都看得到。没有这个文件就不附，留空关闭 |

</details>

<details>
<summary><b>多个 Claude 账号</b></summary>

<br>

每个账号用一个单独的 Claude Code 配置目录登录，再和默认账号共用对话记录和 skills：

```sh
CLAUDE_CONFIG_DIR=~/.claude-2 claude            # 在交互界面里 /login 登录第二个账号
ln -s ~/.claude/projects ~/.claude-2/projects  # 若已存在，先把里面的内容移到 ~/.claude/projects
ln -s ~/.claude/skills ~/.claude-2/skills
```

然后在 `site.env` 里写 `AW_CLAUDE_ACCOUNTS="主账号|~/.claude,第二个|~/.claude-2"` 并重启。只放你本人的账号，见[账号与 Anthropic 条款](#账号与-anthropic-条款)。

</details>

<details>
<summary><b>ChatGPT / Codex 订阅</b></summary>

<br>

支持官方 Codex app-server 协议。先以服务用户运行 `CODEX_HOME=~/.config/mambabot-codex codex login`，通过官方 ChatGPT 授权页登录自己的账号；然后在 `site.env` 或 `~/.config/assistant-web/codex.env` 里填 `AW_CODEX_BIN` 等配置，重启服务。在设置里检查 Codex 连接，通过后在模型菜单里给对话选“Codex · ChatGPT”。MambaBot 不读取浏览器 Cookie，登录和续期由官方 Codex 管理。

**多个 Codex 账号和 ChatGPT 工作空间**

在模型菜单或「设置 → AI 服务与记忆」点击 **＋ 添加 Codex 空间 / 账号**。每个空间分别通过官方浏览器登录授权，同一邮箱也可以添加不同空间。远程操作时，只把浏览器显示的完整回调网址粘贴进添加窗口，请勿发到聊天里。本机浏览器可以自动完成回调。

每个空间使用自己的 `CODEX_HOME`，分别展示 CLI 返回的额度。网页添加的空间默认保存在 `<AW_CODEX_HOME>-profiles/` 下。也可以在 `site.env` 中设置 `AW_CODEX_ACCOUNTS="主空间|~/.config/mambabot-codex,Team2|~/.config/mambabot-codex-2"`。`AW_CODEX_EMAIL` 只校验主目录。移除已托管的空间会删除该目录的 `auth.json`，保留配置及历史文件。

切换已有对话或按已配置的自动换用顺序切换时，Codex 会新建线程。**当前分支的文字和部分附件会发送到目标空间**。请只在允许共享这些内容的空间间切换。更改默认空间只影响新对话，定时任务保留自己的绑定。

**改用兼容 Responses API 的服务商**（仅服务器本机 Codex）。使用独立的 `$AW_CODEX_HOME/config.toml`，地址写到 `/responses` 之前。仅当目标接口是 `/v1/responses` 时才保留 `/v1`。

```toml
model_provider = "gateway"
model = "example-model"

[model_providers.gateway]
name = "Gateway"
base_url = "https://provider.example/v1"
wire_api = "responses"
env_key = "MAMBABOT_PROVIDER_KEY"
```

在服务用户的 `~/.config/assistant-web/codex.env`（权限 `0600`）中使用相同的服务商 ID 和模型名。移除 `AW_CODEX_EMAIL`，在本机替换占位符。

```sh
AW_CODEX_BIN=/path/to/codex
AW_CODEX_HOME="$HOME/.config/mambabot-gateway"
AW_CODEX_PROVIDER=gateway
AW_CODEX_PROVIDER_MODEL=example-model
AW_CODEX_PROVIDER_KEY='<provider-key>'
```

重启后，在设置 → AI 服务与记忆里检查 Codex。检查会发送一次可能计费的短请求。核对返回的服务商、模型和服务商访问日志中的 `POST /v1/responses`、模型 ID。对话上下文会发送到该服务商。服务只向本地 Codex 注入 `MAMBABOT_PROVIDER_KEY`。不要把密钥写入 URL、仓库或截图。此模式不提供 ChatGPT 额度和重置。

[Codex 官方配置参考](https://developers.openai.com/codex/config-reference/) · [远程会话导入与长作业](docs/remote-work.md) · [记忆迁移与可选自动化](docs/memory-automation.md)

Codex 对话使用持久的 Codex 线程：续接同一线程，从较早的消息分支时用 Codex 自己的 fork；`/compact`、`/btw`、`/status` 都走 Codex 自己的能力。

</details>

<details>
<summary><b>写给 AI 的本机说明</b></summary>

<br>

在 `~/.config/assistant-web/handoff.md` 里写这台机器的情况，例如“这是一台 2 核服务器”“可以用 `sudo -n`”“SSH 别名 xxx 指向哪台机器”，每次回复都会附在系统提示后面。这个文件只在你的服务器上，不进仓库。

</details>

---

## 安全须知

MambaBot 让一个网页登录直接拥有服务器上那个用户的全部能力（终端面板就是一个命令行）。请务必：

- **保管好登录密钥**：拿到密钥的人能做的，和你 SSH 登录这台机器一样多。建议在 设置 › 登录与版本 开启两步验证。换密钥或手机和恢复码都丢了：`node scripts/reset-login.mjs` 后重启服务。
- **对外访问一定走 HTTPS**（参考 `deploy/nginx.example.conf`）。
- **“完全放行”要慎用**：这个模式下工具调用不再逐条确认；如果这个用户还有免密 sudo，就等于网页登录直接拥有 root。
- AI 浏览网页时读到的内容可能含有提示注入，重要操作建议保持“逐条确认”或“自动判断”。

<details>
<summary><b>MambaBot 自身的防护</b></summary>

<br>

- 登录密钥随机生成，只保存 scrypt 哈希；Cookie 设了 `HttpOnly; SameSite=Strict; Secure`，校验 Origin 和 Host（防 DNS rebinding），登录按来源限速并逐次加倍锁定，登录过的浏览器单独计数，可选 TOTP 两步验证。
- CSP 严格，模型输出只当文本渲染；Office 文档在服务器上解析成纯数据再显示，HTML 只在不运行脚本的沙箱里预览。
- 服务器从不替你点“允许”；文件面板、阅读器和 `show_file` 都过一遍凭据黑名单（`~/.ssh`、`~/.claude`、服务配置和数据目录、浏览器配置、`/proc` 等）。
- 回复里的网络图片由服务器代为下载，只连公网地址；有顾虑时在设置里把“外链图片”改成“点击后显示”。
- 行为洞察只记界面操作，不记聊天内容、路径和网址，数据只在你的服务器上。

详细的安全模型见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model)。

</details>

## 账号与 Anthropic 条款

MambaBot 只是官方 Claude Code 的网页前端，用的是你自己的账号，Anthropic 的条款照样适用于你。违反条款可能导致账号被暂停或封禁。

<details>
<summary><b>MambaBot 的做法，和你需要注意的事</b></summary>

<br>

**MambaBot 自己的做法**

- 只调用 Anthropic 发布的原版 `claude` CLI，不修改它，也不替换它的登录方式。
- “多个 Claude 账号”只是切换 `CLAUDE_CONFIG_DIR`，每个账号都要你自己在服务器上用 `/login` 登录。
- Anthropic [不允许第三方应用提供 Claude.ai 登录](https://code.claude.com/docs/en/legal-and-compliance)，所以登录快到期时，页面默认只告诉你该运行哪条命令。你给自己打开 `AW_CLAUDE_WEB_LOGIN` 后，页面会显示 `claude auth login` 给出的网址，并把你粘贴的一次性授权码交给它，不保存也不写日志；登录仍由 `claude` 自己完成。给别人用的站点不要打开。
- 不读取、不保存、不转发你的 Claude 登录凭据；网页登录密钥只用来进 MambaBot，和 Claude 账号无关；`~/.claude` 整个目录在文件面板、阅读器和 `show_file` 里都被禁止访问。

**你在部署和使用时需要注意**

- **一个部署只给你自己用**。不要把登录密钥给别人，也不要用你的订阅给别人提供服务、代跑或收费。想给几个人用，就让每个人各自部署、各自登录自己的账号；要做成面向他人的服务，请改用 Claude Console 的 API Key，并遵守 Commercial Terms。
- **订阅额度按普通的个人使用设计**。定时任务按需设置，不要让 AI 24 小时满负荷空转。
- **一个账号被封后，不要换另一个账号继续用**。“多个 Claude 账号”只放你本人的账号。
- **地区**：Anthropic 只在[支持的国家和地区](https://www.anthropic.com/supported-countries)提供服务。服务器放在支持的地区，并不等于你本人所在的地区也受支持，请自行确认。
- **内容**：遵守 [Usage Policy](https://www.anthropic.com/legal/aup)，不要尝试越狱或绕过模型的安全限制。

以上只是提醒，不构成法律意见，一切以 Anthropic 的最新条款为准：[Consumer Terms](https://www.anthropic.com/legal/consumer-terms)、[Usage Policy](https://www.anthropic.com/legal/aup)、[Claude Code Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)。

</details>

---

## 更多

- [更新日志](CHANGELOG.md) · [架构说明](docs/ARCHITECTURE.md) · [Gemini / Antigravity 接入](docs/gemini.md)
- 有问题或想法，欢迎提 [Issue](https://github.com/guangxiangdebizi/mambabot-oss/issues) 和 PR。

## License

[GPL-3.0](LICENSE)。MambaBot 是独立项目，与 Anthropic 没有关联，也未获其背书。“Claude”和“Claude Code”是 Anthropic 的商标。
