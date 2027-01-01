# Changelog

## 2027-01-02 - v0.52.0: 等上一轮做完，再问下一题

- **排队**：回复进行中，在输入框旁选「排队」再发送。每条问题单独开始一轮，按顺序接在上一轮后面，不会插进正在执行的任务。「补充」仍用于修改当前任务，「提问」仍用于旁路问题。
- **查看和撤回**：待发问题保存在服务器，关闭页面也会继续。发送前可撤回，文字和附件会放回输入框。上一轮被停止或出错时，剩余问题暂停，确认后点「继续发送」。需要逐条确认的外部智能体不支持排队。
- **定时任务**：Codex 任务可以单独选择账号池。需要换用账号时，只在所选账号间切换，保留指定的模型和推理强度。

## 2026-12-30 - v0.51.0: 共享空间能看对话、能用自己的 AI，草稿和提醒更可靠

- **共享空间**：空间主人可以在设置里选择「手动分享、指定对话同步、项目同步」，默认不自动分享。开启后成员能看到、搜索本项目对话的脱敏文字和后续回复，可排除个别对话、限制个别成员，撤回立即生效。可以共享已接入电脑上的项目文件夹，读写成员直接改原文件，版本有变化时拒绝覆盖。可以从回复或文件提 Issue，指派、评论并关闭。
- **自己的 AI 进共享空间**：把邀请链接发给 AI，它可以先预览再添加，左侧栏随即出现。之后能查看对方空间的文件、任务和讨论，写入要由对方开放，对方动态会标明是 AI 代办。双方都需要升级。
- **参观邀请**：按内容识别 JSON、表格和正文里的密码，以及身份证号、银行卡号，同一批对话里再次出现的同一个值也会隐藏。签发脚本支持只检查不签发、排除对话和按项目签发，含敏感内容的对话默认不放进去。
- **手机接管浏览器**：不用指定端口也能找到桌面窗口类浏览器（如 Electron）的标签页。暂时拿不到画面时说明原因，可以重试、换页或取消，不再误报「页面已关闭」。失败后重新请求会重新连接。助理在脚本里发出的求助也会提醒你。
- **Antigravity**：支持 CLI 新的 unified 凭据文件，新增和重新登录恢复正常，备用账号不再消失。同一目录里两份凭据属于不同账号时会提示，不会覆盖。登录失败会说明真正的原因。
- **草稿**：待办的「交给 AI 执行」和首页快捷按钮自己开一条对话，不再带走新对话里没发出的文字和附件。改写旧消息时，切换对话或刷新页面后内容还在，发送期间锁定输入。录音已传到服务器但没转成文字时，刷新后仍可重试。
- **待办**：标题、备注或优先级有未保存的修改时，先提示保存，不会按旧内容执行。关联项目已归档时停在原处并说明，不会改到项目外执行。
- **定时任务**：只改名字不会改变执行频率。「每隔 24 小时」、没选星期几这类填法会直接提示，不再悄悄换成别的时间。创建时网络中断再点一次，仍只有一个任务。前一个表单迟到的保存结果不会关掉正在填的下一个。
- **文件编辑**：保存前核对文件内容，大小和修改时间都没变也能发现别处的改动。两个标签页编辑同一文件时各留一份恢复副本。浏览器存储写满时提示，不再删除其他文件的副本。512 KB 到 2 MB 的文本可以载入全文继续编辑。
- **通知**：授权已处理、线路恢复、额度重置或接管结束后，对应提醒自动标为「已结束」，角标随之减少。「清空」改为「清除已读」，未读的不会被删。聊天顶部的提醒横幅可以点 × 收起。
- **界面**：手机侧栏的项目操作并到标题行，首屏能多看到两条对话。桌面设置窗口切换分类时大小和位置不变。新建项目后马上显示项目文件夹。
- **自动换用**：可选的服务数量不再固定为 6 个，以已配置的服务为准。
- **可选的原生读取**：对话摘要、全文搜索和附件引用扫描可以改用随附的 Rust 程序，默认不启用。构建和开启方法见 `native/` 下的说明。

## 2026-12-29 - v0.50.0: 空闲时也能提问，长对话减少重复读写

- **旁路提问**：支持旁路的服务在新对话、空闲和回复中都能切到「提问」。主任务结束或页面刷新后，未发出的问题仍是提问草稿。提问功能不可用时，需手动转为对话草稿才能发往主对话。远程电脑上的对话暂不支持旁路提问。
- **上下文隔离**：Codex 和 Antigravity 只在能定位原分支时从主会话分叉。无法使用原生分支时，按发问时的可见历史补充上下文。若分叉返回主会话本身，则停止提问。
- **长对话与流式回复**：按字段搜索，减少工具预览保留的长文本和分块输出的重复解码。对话只合并尚未开始序列化的保存请求。批量保存时，仍未落盘的写入错误会报告给调用方。
- **文件与附件**：撤销文件改动前再次核对内容，发现并发修改就跳过并提示。Office 图片按需读取，远程附件减少重复复制，每次交付仍有独立文件和编号。

## 2026-12-27 - v0.49.0: 任务接力确认、附件恢复和审计脱敏

- **定时任务**：新增「只有 AI 明确报告完成，才启动下游任务和结果回调」，默认关闭。开启后，任务须运行成功，且最后执行的服务明确报告完成。缺少报告或仍需你处理时，本次跳过接力和回调，详情和执行历史会说明原因。
- **额度补跑**：任务已修改、已取消补跑，或已有更新的手动或定时执行时，迟到的额度错误不会再安排旧任务。等待服务刷新期间，如果对话已继续或下一次执行时间已到，也会跳过补跑。
- **附件恢复**：开启每日快照后，清理前先核对原件和快照副本。无法确认副本可用时保留原件。恢复时先写临时文件，核对大小后再放回原路径。
- **审计摘要**：写入和展示前隐藏常见敏感字段、请求头和链接参数。旧记录在读取时过滤，不会因读取而改写原文件。

## 2026-12-27 - v0.48.4: 重复附件、流式表格和远程影音

- **重复附件**：同一对话多次展示同一路径的本地文件，内容逐字节相同时复用一份副本，各次说明仍保留。旧的清理预览不会删掉后来再次展示的副本；重新确认清理时，同一副本的所有引用会一起标为已清理。
- **流式回复**：后文继续生成时，已完成且内容未变的表格和代码块可保留滚动位置。断线重连时合并写入积压的小事件，不延迟新的实时事件。
- **远程影音**：支持流式读取的远程电脑可按需传输未缓存的视频和音频，不必先复制整个文件。返回目录或切换文件时停止播放并释放播放器。

## 2026-12-27 - v0.48.3: 长对话、跨服务交接和派活重试

- **长对话**：跨窗读取只展开当前页需要的消息。连续输出时复用消息索引，回复结束后重连缓存不再保留整段对话。
- **搜索与用量**：减少搜索时重复解码，修复用「新对话」和正文一起搜索时漏掉未命名对话的问题。Claude 会话费用改为从文件末尾分块读取。
- **切换服务**：交接历史保留中途补充的发言人和图片，排除未送达的内容。跨窗查阅会标明哪些补充未送达。截断长文时不再拆开表情字符。
- **记忆摘要**：「要不要再……」不再被当成「不要再……」的偏好。先去重再选取问题，避免重复提问挤掉其他内容。
- **项目派活**：同一派单编号只能重试原任务。修改任务或模型时请使用新的 `requestId`，避免误启旧任务。旧版失败任务缺少原始参数时，先核对再派发。

## 2026-12-27 - v0.48.2: 弱网和多标签页下的消息与草稿

- 补充、停止和打断只作用于点按时的回复。若新一轮已开始，过期操作不会打断它，未发出的文字和附件会回到输入框。
- 首条消息发送过程中写的下一条草稿随新对话保存，不再出现在其他空白页。用 `/btw` 新建对话时，切到别处不会被自动带回。
- 不同对话、旁路提问和待发送消息分开保存。手机切到后台时立即保存最后一次输入。
- 多个标签页同时恢复发送时重新核对回执；不支持 Web Locks 的浏览器会在等待期结束后自动恢复，不用再次刷新。
- 多开页面时，浏览器和接管状态每次变化只生成一份数据，最后一个页面关闭后停止监听。
- 修正文件时间精度差异，避免改动清单漏掉回复结束那一毫秒内写入的文件。

## 2026-12-26 - v0.48.1: 限时只读参观全部对话

- 独立的对话参观邀请。签发时固定所有已保存对话当前分支的正文，包含未分组、归档对话，不开放后续新消息、工具、附件、工作空间或 AI 服务。
- 所有者在「邀请访客 → 全部对话」中领取或单独撤销。每份邀请只能领取一次，参观仅限领取的浏览器。访客可按标题搜索。

## 2026-12-26 - v0.48.0: 邀请参观和跨站工作空间

- 修复长回复点「展开完整回复」后提示 `node.contains is not a function`、停留在预览的问题。加载完成后更新当前页面中的实际消息节点，无需重新生成回复。
- 从侧栏邀请访客。新邀请默认只读、一天，可调整权限、指定截止时间或撤销。邀请码单次使用，领取后仍按成员期限检查文件、任务、讨论和个人 AI 接入。
- 对方可以直接进入邀请站点，也可以在自己的 MambaBot 中点「添加工作空间」。文件和任务仍由邀请方保存，两个站点共用一份内容。
- 新增成员讨论，项目主人可以发布或收回选定对话的文字快照。其他对话仍然私有。
- 空间管理员可调整普通成员权限、编辑说明和验收任务。实例管理员必须由所有者单独验证并邀请，不随项目邀请授予。

## 2026-12-26 - v0.47.0: 在项目里派活、自动压缩提示和回复排队

- **项目派活（开源仓 #50）**：在「项目设置与指令」开启「允许 AI 在本项目新建对话并派活」。默认关闭。让统筹对话为每项任务指定标题和消息，侧栏就能看到普通项目对话，随时能插话、停止或接手。统筹用 `dispatch_project_chat` 逐项派活，`read_conversation` 查看进度和结果。重试沿用原 `requestId`；已开始的任务不会重复执行，要追加工作就传原对话 `id` 和新的 `requestId`。只可跟进本对话在本项目派出的任务，不支持外部智能体。
- **自动压缩（开源仓 #51）**：对话里显示自动压缩次数，点开可查看上次压缩前的 token 数。一次回复中至少两次、或本对话累计至少三次时，提示可用的上下文设置或交接到新对话。可关闭本对话提示。手动压缩、失败和分叉复制的历史不重复计算。「额度与用量 → 归因账本」按对话和模型列出次数。旧版本已覆盖的记录无法补回。
- **并发和排队（开源仓 #52）**：「设置 → AI 服务与记忆 → 同时进行的回复」输入正整数后点「应用」，不再限于 6。提高到资源建议以上会先确认。自托管可用 `AW_MAX_RUNS_CAP` 另设硬上限，未设时不限制可选值；`AW_MAX_RUNS` 仍是初始值。名额满时普通消息自动排队，可撤回输入框。定时任务仍顺延，外部智能体和手动压缩不自动排队。

## 2026-12-26 - v0.46.1: 分清「电脑卡住了」和「线路断了」

起因：一台电脑的固态硬盘卡住 15 分钟，两条线路其实都通着，提醒却写「可能关机、休眠或断网」，会让人去查网络。

- 线路还通着、电脑却不应答超过 5 分钟时，提醒改为「电脑没有应答」，并说明多半是它自己卡住了。
- 「设备监控 › 线路」里的断开原因，改为记录最后看到的那个。线路被切断时，开头一两分钟看起来也像没有应答，以前会一直记成这个。
- 在网页里重新登录 Claude 时，如果授权码没被接受，新版 Claude Code 的说法也认得出来了；其他原因会原样显示 Claude Code 给出的说明。

## 2026-12-26 - v0.46.0: 额度按需读取，Claude 登录到期前提醒

起因：Claude 的额度接口拒绝了查询，页面却写「暂未返回配额明细」，像是套餐没有额度（#75）；没人在看的时候，后台也一直在查额度（#76）；服务器上的 Claude 登录只剩一天多，没有任何提示（#77）。

**额度只在有人要看时才读**（#76）
- Claude 和 Codex 每次回复都会带上额度和重置时间，现在直接用这些数字，正在用的账号不用另外去查。
- 会去查的只有三种时候：打开额度页或模型列表、一条回复结束、定时任务在等额度重置。没人看也没人用时一次都不查；启动、检查服务、列模型也不再查额度。
- 每个账号只留一份读数，所有设备共用，重启后还在。5 小时额度最多 15 分钟读一次，每周额度约 8 小时一次；间隔可以用 `AW_USAGE_EVERY_MIN` 改。几台电脑登录的是同一个账号，也只读一次。
- 每次查询都会在日志里记一行：哪个账号、为什么查。

**读不到就照实说**（#75）
- 服务拒绝查询时，页面写明这次没有读到，继续显示上次的数和它的时间，不再说「未提供」。
- 被拒绝后先停 15 分钟，再被拒就停 30 分钟、60 分钟，手动点「刷新」也不会在这期间去查。
- 用到 85% 和 95% 的提醒改为一有新数字就判断，不用等半小时一次的巡检。点开提醒会直接到那个账号的额度页。

**Claude 登录到期前提醒**（#77）
- 登录到期前 5 天和前 1 天各提醒一次，写明有几个定时任务会受影响；重新登录后提醒自动撤掉。
- 「设置 › 额度与用量」里能看到到期时间。点「怎么重新登录」，会告诉你在哪台电脑上运行哪条命令，可以直接复制。接入的其他电脑也一样。
- 自己部署、自己用的话，可以设 `AW_CLAUDE_WEB_LOGIN=1`，在网页里走完登录：打开 Claude 的页面同意授权，把授权码粘回来。登录由 `claude` 自己完成，MambaBot 不保存。默认关闭，因为 Anthropic [不允许第三方应用提供 Claude.ai 登录](https://code.claude.com/docs/en/legal-and-compliance)。
- 到期时间由那台电脑上的 Claude Code 自己给出，不会去问 Anthropic，也不打开登录凭据。

**Antigravity**
- 登录过期时，回复以前会显示成已完成，正文只有一句英文提示。现在会显示失败，并说明要重新登录。

## 2026-12-26 - v0.45.0: 已报的 17 个问题一次修完

起因：私有库和公开库里还没修的 issue 共 17 个，这一版全部处理（#60、#62、#64–#73，公开库 #43、#45、#46、#48、#49）。

**电脑的两条线路**（#62）
- 有的网络会切断 SSH，办公室电脑因此在线率从 99.8% 掉到 54%。现在电脑可以多开一条走 443 端口的备用线路，从外面看就是在访问这个网站；两条同时开着，哪条能应答就走哪条。做法见 [docs/links.md](docs/links.md)，Windows 也有现成的写法。
- 「设备监控 › 线路」把两条分开显示，断了哪条都会提醒，不会等到两条都断才发现。
- 电脑换了网络，新连接常常报端口被占用，要等一两分钟。现在可以装一个小程序，发现旧连接已经没有回应就让它让位，几秒内接上。
- 对方直接断开时，服务器这边的长连接也会跟着关掉，以前会一直占着。

**改文件不再改坏文件**（#68、#69、#70、#71）
- 保存只改你改的那几行：文件权限、编码（UTF-8、UTF-16、GB18030）、换行符都保持原样。以前改一个字，脚本会失去执行权限，Windows 文件的每一行都会变。
- 编辑期间文件被别处改名或删除时，不会再按旧名字造一个新文件，也不会说保存成功；你写的内容还在，可以另存一份。
- 没保存就刷新或关掉页面会先问一声；真的丢了，再打开这个文件时会问要不要接着改。

**撤销一轮的改动**（#64）
- 文件快照改为只留 AI 动过的文件：改之前先留一份，再大的文件夹也能整轮撤销，发消息不用等。以前只拷贝目录里最先碰到的 300 个文件，和这一轮改了什么基本无关。
- 每轮改动单独一页：新建、修改、删除了哪些文件，点开能看改了什么。撤销前会提示哪些文件后来又改过，撤销后还能改回来。
- 撤不回的会写明原因，比如由命令改动，或可能含有登录信息。
- Git 项目拍快照失败会说明原因；现在的样子没能先留一份时，不会回滚。
- 过期快照占的空间每天自动清理。

**清理上传的文件**（#66）
- 「设置 › 额度与用量 › 上传的文件」：看附件占了多少，按月份和对话列出。
- 可以清理没有对话在用的附件，或按时间和对话清理早先的附件。清理前先列出清单，清理后在页面写明的日期前都能找回。
- 清理掉的文件在对话和分享页里显示「文件已清理」，AI 也会知道文件不在了。

**语音输入**（公开库 #46）
- 很多手机浏览器识别不了语音：没有这个功能、连不上它的语音服务，或者从 iPhone 主屏幕打开。现在会自动改为录音，说完由服务器转成文字，放进输入框，转完就删掉录音。
- 转写用服务器上已经登录的 Antigravity，一般要十几秒；想快一些，可以在 `site.env` 里配一个兼容 OpenAI 的语音服务（`AW_STT_URL`）。
- 识别方式和模型在「设置 › AI 服务与记忆 › 语音输入」里选。

**外部智能体**（公开库 #45）
- 飞书 aily、豆包工作 AI 同事和其他 Webhook 服务，可以像 AI 服务一样在对话和定时任务里选用。在「设置 › AI 服务与记忆」里添加，步骤见 [docs/external-agents.md](docs/external-agents.md)。
- 每次只发这一条消息的文字。对话里第一次发送前，会先显示发给谁、发什么。
- 对方返回结果就直接显示；只是收下时显示「已提交」；没等到回应时说明不确定有没有送到，不会自己重发。
- 地址和令牌只存在服务器上。额度显示「未知」，也不参与自动换用。

**定时任务**（#65、#67，公开库 #48）
- 任务可以自己说「需要你处理」（登录过期、要付款、要你拿主意）：执行结束时给你一条重要通知，写明要做什么；列表、详情和执行历史也会标出来。设为「每次执行完都通知」的任务，通知里直接写结果。
- 碰上额度用完，会在额度重置后自动再跑一次，接着没做完的部分；列表和历史写明「额度 21:00 重置，21:02 会再跑一次」，不想再跑可以点「不用再跑」。每周额度用完、不知道何时重置、第二次又失败，都会马上告诉你。
- 「5 小时额度」等各种说法的额度提示都能认出来，「额度用完时自动换用」不再漏掉；Antigravity 因额度中断的回复不再算作成功。
- 任务多了可以搜索：名称和指令正文都能搜，还能按工作空间、已启用 / 已停用筛选。不再限制 50 个。
- 列表自动刷新时不会打断输入，也不会跳走；看过任务的回复后，对应通知自动变为已读。
- 让助理就能改定时任务什么时候通知你：失败或需要你处理时、每次、从不。

**会话标题和回复语言**（公开库 #49，#60）
- 新增「AI 自动生成会话标题」（设置 › AI 服务与记忆，默认关闭）：新对话发出第一条消息后，后台用一个小模型起短标题，侧栏好认，也能搜到。每个对话一次，多用少量 token，回复不用等它。你自己起的标题、定时任务和已有的对话不会改。用哪个账号和模型由你选，不会悄悄换成别的。
- 新增「回复语言」：默认仍是简体中文，可改为其他 9 种语言或「跟随我的消息」，对所有 AI 和其他电脑上的回复都生效，进行中的对话从下一条消息起生效。也可以直接让 AI 改。你在消息、记忆或规则里另有要求时，以你的要求为准。
- 自动整理的两张记忆卡片跟随回复语言，并保留你改过的标题、标签、共享范围和补充的内容，以前每次整理都会覆盖。

**模型和推理强度**（#72、#73）
- 对话选了「默认」推理强度就一直按默认发送，不会再悄悄用上你给别的新对话选的强度（更费额度，页面上也看不出来）。
- 换模型没有保存成功时，只退回那个对话自己的选择，不再改到你已经切过去的另一个对话。

**其他**
- 输入框悬在屏幕中间（公开库 #43）：0.36.1 已修，这次用 Safari 的引擎把整个应用重新验证了一遍，并加进自动检查。
- `site.env` 里有十几项写在说明里却一直不生效的设置（浏览器语言和时区、CLI 自动更新、同时运行的数量等），现在都生效了。
- 浏览器面板的截图以前存成了坏文件，现在能正常附到对话里。
- 旁路提问在已有对话里也能看到主任务的进度，并遵守只读等要求。
- 编辑使用其他 Codex 或 Antigravity 账号的定时任务时，表单不再显示成第一个账号，保存后任务也不会被换过去。
- 在别处改了对话名、标题或回复语言的设置，已打开的页面会跟着更新。

## 2026-12-26 - v0.44.0: 新消息自动带上最像的几次旧纠正

起因：同样的「你没懂我意思」反复出现，每 100 条消息约 6 次。拿两个月的旧对话考过：只靠常驻规矩，AI 听懂的比例和什么都不写差不多；附上最像的 4 次旧纠正后，又理解错的从 53% 降到 33%（30 道题、一个判卷模型，样本小，#74）。

- 你发的每条消息，包括回复途中补充的，都会附上最像的至多 4 次旧纠正：当时说了什么、AI 当成了什么、真正要的是什么。每个 AI 服务都一样；页面上看不到，也不算你打的字。
- 定时任务、「继续」这类短话、斜杠命令和粘贴的指令不附。
- 记录是一个文件，一行一条，默认 `~/.claude/casebook/cases.jsonl`；没有这个文件就什么也不附。`AW_CASEBOOK` 可以换位置，留空关闭。标为私事的条目不会附。
- 每条回复记下附了几条，方便以后比较有没有用。

## 2026-12-25 - v0.43.0: 底层加固，不再莫名其妙断掉、丢内容、假完成

起因：对两周的日志、1143 个对话和 164 次定时任务做了一次排查。最大的一个原因：服务器内存一满，被系统先结束的总是 MambaBot 自己，12-12 到 12-24 共 61 次，最严重时 8 分钟里连续 32 次。

**不再因为内存被结束**
- 不在使用中的对话，内存里只留概要，工具的输入输出（占 89%）打开时再从磁盘读。同一份数据，占用从约 800 MB 降到约 300 MB（#59）。文件格式没变，可以直接回退。
- 内存不够时，系统先结束 AI 启动的程序，不再先结束 MambaBot。
- 服务异常退出后，恢复正常时会发一条通知说明原因；连续崩溃时重启间隔会逐次拉长。
- 搜索不再让整个服务停住约 2 秒，常见的词约 0.1 秒出结果。

**回复**
- 做到一半被结束或失联的回复不再显示「已完成」，会说明原因。
- 「打断并发送」没能开始时，排队的补充会放回来，可以重发。
- 断线期间写的补充和授权，服务重启后仍会送到。
- 失联太久被放弃的回复，那台电脑一连上就会结束残留的旧任务，不会两个 AI 同时改同一批文件。
- 答完却不退出的进程一分钟后自动结束；对话里的回复 20 分钟没有动静会提醒一次。
- Codex 在较慢的电脑上启动时最多等 2 分钟（原来 30 秒）。

**写的内容**
- 发送途中刷新、更新或手机锁屏，消息会接着发完，而且只发一次。隔了一小时以上的放回输入框，由你决定。
- 登录过期时，登录页会显示在打开的弹窗上面，登录后弹窗和里面写的内容还在。
- 断线时没加载出来的文件面板和待办，连上后自动重新加载。

**定时任务**
- 服务停机时错过的时间，半小时内恢复会补跑，超过则通知你。
- 正在等命令或后台任务的运行不再被误判为卡住。
- 被重启中断的运行会记为失败并提醒，不再一直显示「运行中」。
- 服务器忙时，接力任务会等有空位再开始。
- 「每 45 分钟」这类不能整除的间隔会写明实际时间。

**数据**
- 每天自动做一份数据快照（对话、附件、待办、任务、记忆等），保留 7 天，放在数据目录旁的 `…-snapshots`。没变的对话和附件不重复占空间。`AW_SNAPSHOT_DAYS` 可改天数，0 为关闭。它防误删和损坏，不防整块磁盘丢失。
- 某个数据文件损坏时服务照常启动，自动用最近的快照恢复并通知你；原文件会留着。登录凭据除外。
- 磁盘快满、对话存不进去时会提醒；没存进去的内容留在内存里一直重试。
- 大目录的文件快照会写明只包含一部分文件，回滚时也只说恢复了多少个。
- 部署后只保留最近 3 份备份和旧代码（`KEEP_DEPLOYS`，#63）。
- 日志每一行都带时间。

- 新增浏览器检查 `scripts/e2e-reliability.mjs`，手机和桌面已走通。

## 2026-12-25 - v0.42.0: 看得见电脑为什么掉线，短暂断线不再打断发送

起因：办公室电脑的线路从 12-17 起每 10 分钟被切断一次，在线率从 99.8% 掉到 54%，八天没人发现（#62 的第 1、2 步）。

**看得见**
- 「设备监控」多了「线路」一组：每台接入的电脑近 7 天连通多少、断过几次、最长多久、多半是什么原因。页面没打开时也每分钟检查一次，只看对方有没有应答 SSH，不登录、不读取电脑上的内容。
- 两种提醒：断开满 5 分钟；或者最近 1 小时反复断开又恢复（连通不到 80%）。后一种每次都很短，只看时长发现不了。
- `<配置目录>/link-watch.json` 可以加上没有接入 AI 的电脑，以及经另一台电脑中转的备用线路。备用线路断了也会提醒。

**短暂断线不再打断**
- 电脑刚断开（5 分钟内还连着）时照样可以发消息：回复会显示「正在等它连回来」，最多等 3 分钟，连上就开始，也可以随时停止。早就离线的电脑仍然马上说明原因或换用其他服务。
- 等待期间不会提前换用其他 AI；定时任务也一样。
- 连接断开期间不计入 Codex 和 Antigravity 的请求超时。
- 握手太慢时不再误报「本机 SSH 客户端未能正常运行」，会按连接问题重试。
- 回复中途断线，服务器现在会等到那台电脑自己结束旧任务之后才放弃（18 分钟，原来 10 分钟），避免两个 AI 同时做同一件事。

- 新增浏览器检查 `scripts/e2e-lines.mjs`，两种手机尺寸和桌面已走通。

## 2026-12-25 - v0.41.0: 手机更顺手，写的内容不串不丢，能引用另一个对话

**侧栏和对话**
- 定时任务的历次运行收进侧栏的「定时任务」一组，每个任务一行，默认收起，点开是最近一次，可展开历史；没看过和失败的有圆点。追问过的运行仍在最近对话里。「设置 › 外观与布局」里可以改回平铺。
- 输入 `@` 可以选另一个对话，插入它的链接。AI 用只读工具 `read_conversation` 直接读那个对话的正文，不用再翻服务器文件。直接粘贴对话链接也一样。共享项目的成员读不到任何对话。
- 消息里的对话链接显示成可点的对话标题，复制和编辑时仍是原文。

**手机**
- 按返回先收起最上面的面板、侧栏、菜单或弹窗，都收起后才离开对话。桌面不变。
- 回复进行中写补充时，停止键不再越出输入框，麦克风等工具也不再被挤没（公开库 #47）。
- 语音输入不再重复出字，停一下会接着听；浏览器不支持或没有权限时按钮仍在，点了会说明原因，并提示用键盘自带的听写（公开库 #46）。
- 缺少 `AbortSignal.any` 或 `AbortSignal.timeout` 的浏览器也能打开历史对话。对话读取失败时留在原对话，草稿还在，可以重试。

**写的内容不丢**
- 文件保存期间继续打的字会留在编辑器里，并标明还没保存；再点一次「编辑」不会还原。
- 附件上传失败时，「打断并发送」也会先等你重试或移除。
- 上传时切到别的对话，回来附件还在；打断失败或撤回的内容放回原来的对话。
- 两个标签页同时写一份草稿时，不会替换你正在打的字，另一份放在输入框上方供你取用。

**文件搜索**
- 换项目后立即撤下旧结果。从内容搜索点开文件会滚到命中的那一行并标出，返回时回到原来的结果和位置。

**上下文额度**
- 「上下文与花费」和上下文圆环里可以调当前对话的上下文额度（公开库 #44）。只列引擎支持的档位，例如 Claude 的 200k 和 1M，从下一条消息起生效，可恢复模型默认。只有一档的模型、Antigravity 和其他电脑上的 AI 会写明原因。

- 新增浏览器检查 `scripts/e2e-composer.mjs`、`e2e-scheduled.mjs`、`e2e-mention.mjs`、`e2e-chat-link.mjs`、`e2e-files.mjs`、`e2e-back.mjs`、`e2e-context.mjs`。手机尺寸和桌面都已走通；语音、返回手势在 Android 和 iPhone 真机上待确认。

## 2026-12-24 - v0.40.0: 发送前翻译

- 输入框多了「发送前翻译」开关，默认关闭。开启后显示「译为英语 ▾」，可换目标语言、换翻译模型或关闭。开关按对话记住，新对话不沿用。
- 翻译用的账号、模型和推理强度单独选（第一次开启时弹窗说明，之后在“设置 › AI 服务与记忆 › 发送前翻译”），不改当前对话的模型。只用你选的那个，不自动换。
- 对话里显示你写的原文，点“查看发出的内容”能看到实际发出的译文。搜索、分享、导出、标题也用原文。
- 翻译时原文留在输入框里，可取消；失败时可重试、本次发原文或换模型。中途切到别的对话，仍发到原来那个对话。
- 翻译调用不带工具、不读项目和历史、不保存会话：Claude 和 Codex 发出的请求里工具列表为空；Antigravity 用计划模式，一旦调用工具就中止。
- 运行中追问、打断并发送、编辑消息同样会先翻译。斜杠指令、旁路提问、纯附件不翻译。远程电脑上的账号暂不能用来翻译。
- 新增 `scripts/e2e-translate.mjs`，手机两种尺寸和桌面已走通，iPhone 真机待确认。

## 2026-12-23 - v0.39.0: 共享项目，邀请朋友一起做

- 项目菜单新增「共享项目」：写个称呼、选“可编辑”或“可看”，生成一次性邀请链接（7 天有效）。朋友打开就能用，不需要你的登录密钥。
- 朋友只看得到这一个项目的文件、任务和动态。你的对话、AI 账号、终端、浏览器、定时任务、其他项目都不共享。改权限、移除成员立即生效。
- 任务：新建、认领、交付、验收、退回修改。有人加入或交付时会通知你。对话里也能让助理拆任务、看进度（`project_team`、`update_project_team_task`）。
- 文件：成员页可以预览、下载、上传（单个 300 MB 以内，分块传）、在线改文本、改名、删除。被替换和删除的旧版留在项目回收站。
- 成员用自己的 AI：在成员页点「接入我的 AI」，自己电脑上的 Claude Code 或 Codex 就能读资料、认领和交付任务，用的是各自的账号和额度。
- 安全：成员有单独的登录和接口，默认全部拒绝，只放行共享功能。隐藏文件、密钥、嵌套在里面的其他项目都看不到。CLAUDE.md、AGENTS.md、GEMINI.md、它们引用的文件和项目固定参考文件，成员只能看不能改。你的助理会被告知：成员写的内容是资料，不是指令。
- 上线前做了一轮独立安全审查，发现的问题都已修掉并加了回归测试：成员不能再借 Git 仓库文件让服务器执行命令；任意层级的 CLAUDE.md 引用的文件、hook 和 MCP 会运行的脚本也只读；Office 预览改到单独的线程，限时限内存，恶意文档不会卡住整个服务；下载中断会释放文件；项目回收站满 2 GB 后不再允许成员替换或删除，不会自动清掉旧版本。
- 远程电脑上的项目暂不支持共享。
- 新增 `scripts/e2e-team.mjs`，手机和桌面尺寸都已走通，iPhone 真机和微信内置浏览器待确认。

## 2026-12-23 - v0.38.0: 归档项目

- 项目菜单新增「归档项目」。归档后整个项目从侧栏消失，名下的置顶对话也一起收起；新建任务、移动对话、扩展设置里也不再列出它。文件、对话、定时任务和置顶状态都保留。
- 找回：侧栏 ⋯ › 已归档，展开能看对话，菜单里「取消归档」回到原来的位置。刚归档时提示里可以直接撤销。搜索仍能搜到里面的对话。
- 项目里还有开着的定时任务时，归档前先提醒：归档不会停掉它们。
- 对话里也能让助理归档或恢复项目（`update_project` 的 `archived`）。
- 架构检查按职责看文件：800 行提示、1000 行报错，取消 600 行硬线；循环依赖和跨层引用照旧直接报错。
- 新增浏览器检查 `scripts/e2e-project-archive.mjs`，手机和桌面尺寸都已通过，iPhone 真机待确认。

## 2026-12-23 - v0.37.0: 写的内容不再无提示丢失，键盘和窗口变化时界面跟得上

- 文件编辑器里有没保存的修改时，返回、点文件链接、切项目或 AI 改了同一文件，都不会再直接丢掉。
- 定时任务、待办、记忆卡弹窗里写了字，返回、关闭、按 Esc 或点外面会先问一次。
- 断网时连发两条，两条都留着；另一个标签页打字不再清掉本页的附件；编辑旧消息时加载更早内容不再还原。
- 回复生成中，展开的“查看详情”和选中的文字保留；“发送”连点两次只发一次。
- 弹出键盘、草稿变长、图片晚到时，聊天停在最新消息；菜单和通知跟着按钮走，矮屏幕上也点得到。
- 手机上的英文表格不再把单词从中间掰开，改为横向滚动；代码行号和代码对齐。
- 新增两套浏览器检查：`scripts/e2e-geometry.mjs`（布局）和 `scripts/e2e-keep.mjs`（内容不丢）。
- 已在手机和桌面尺寸的 Chrome 上验证，iPhone 真机和 Safari 待确认。

## 2026-12-23 - v0.36.1: 手机收起键盘后页面停在半空

- 修复：长对话里点输入框再收起键盘，整页可能停在上移的位置，顶栏不见、输入框悬在屏幕中上部、下方大片空白（公开库 #43）。原因是每条消息里给读屏软件用的隐藏标题把整个页面撑高了。消息区现在自己管住这些元素，页面不再能被推走。
- 另加一道兜底：键盘不可见、也没有双指缩放时，页面若仍有偏移会自动归位。已在桌面和手机尺寸的 Chrome 上验证，iPhone 真机待确认。

## 2026-12-22 - v0.36.0: 登录防护与两步验证

- 登录过的浏览器有自己的尝试次数。别人反复试密钥只会锁住他自己，不会把你一起挡在外面。之前全站 15 分钟内输错 20 次，所有人都登不进来。
- 同一来源连续输错 5 次暂停 15 分钟，再犯依次翻倍，最长一天。IPv6 按 /64 网段计数。没登录过的浏览器合计 15 分钟最多错 20 次、一天最多 200 次。
- 新增两步验证（可选）：设置 › 登录与版本 › 登录密钥与已登录的浏览器。用任意验证器 App 扫码，附 8 个一次性恢复码，验证码用过即失效。
- 新浏览器登录、有人反复试密钥、密钥输对但验证码不对，都会发通知。登录成功和失败记入审计日志，不记录输入的内容。
- 让某个浏览器退出时，它已经打开的终端、实时画面和消息流立即断开。
- 新登录密钥至少 12 位，不能是常见密码。用弱密钥登录后，设置里会提醒更换。
- 14 天没用过的浏览器自动退出登录。
- 修复：在设置里输错当前密钥会被踢回登录页，且可以无限次尝试。
- `scripts/reset-login.mjs` 会同时关闭两步验证，手机和恢复码都丢了可以用它。

## 2026-12-22 - v0.35.1: Claude 原生记忆与共享记忆合并

- 启用 `AW_MEMORY_DIR` 后，Claude 自己写的项目笔记可以搜索和阅读，但不占用新对话开场的规矩目录，也不会当成规矩推给其他对话。
- 合并保留每篇笔记的修改时间。索引用笔记的说明代替英文文件名，写明还有多少篇没有列出。
- 部署脚本把站点使用的 Node 放进测试的 PATH，测试未通过时列出是哪几项。

## 2026-12-22 - v0.35.0: 项目默认浏览器、账号备注名与 Codex 子代理

- 项目设置可选默认浏览器和所在电脑（Waymark、BrowserOS 等）。换 AI 服务或新开对话都用同一个，输入栏下方显示它是否在运行、这个对话是否已接入、最近一次回复用了几次。连不上时说明原因并提供重新连接，助理不会自行换用其他浏览器（mambabot-oss #38）。
- 「AI 服务与账号」每一项可以改备注名，顶栏、列表、设置和定时任务统一显示，原始账号和工作区仍可核对。清空即恢复（mambabot-oss #37）。
- Codex 并行子代理的输出不再混进主回复。每个子代理在操作记录里单独一条，内容完整；主回复的链接不会被拆断，轮次和上下文用量只看主线程，子代理的授权请求照常处理（mambabot-oss #40）。
- 模型菜单打开时，额度和模型列表陆续返回不再把页面拉回当前账号（mambabot-oss #42）。
- 实时连接的响应标明编码，Caddy 2.6 等反向代理开启压缩后不再积压心跳、反复提示重连。文档补充了反代排查方法（mambabot-oss #41）。
- 站点经 HTTPS 反代访问时，接入的电脑默认主动拉取 256 KiB 以上的附件，不必再配置 `AW_ATTACHMENT_ORIGIN`；设为 `off` 可关闭。
- SFTP 超时会结束它启动的全部进程，不影响共享连接和其他传输。
- Codex 缺少某个服务时可以报出名称，核对确实没有、且有可用来源后，原回复里才出现补齐入口。支持多个 Codex 账号。

## 2026-12-22 - v0.34.0: 界面整理

- 顶栏先显示模型名。账号和远程电脑只在能区分来源时以灰字附在后面，手机上标题分两行，模型名不再被截断。
- 侧边栏的项目默认列出前 5 个，置顶、运行中、展开着和当前项目照常显示，其余收进「其余 N 个项目」，最近对话不再被挤出屏幕。
- 对话状态筛选保留「全部、运行中、待审批、未读」，已归档和多选移入 ⋯ 按钮。定时任务的对话用时钟图标代替「定时：」前缀。
- 手机上预览文件时收起目录卡片，面板按钮改为关闭，只留一个返回箭头。
- 回复底部显示易读的模型名，手机上与操作按钮分行。输入栏模型按钮显示实际模型，上传改用回形针图标，没有文字时「转成 Markdown 附件」置灰。
- 优化建议写明要隐藏哪些模块，手机上收成一行。
- 撤销提示移到顶部，不再遮住输入栏。修复手机布局编辑器下拉框裁字、记忆页胶囊超出屏幕、待办「高优」缩进、项目路径只见开头、输入栏无故渐隐、多选时复选框单独占一行。

## 2026-12-22 - v0.33.0: 新规矩实时到达每个对话

- 在任何一个对话里立的新规矩，其他对话（包括早就开着的）下一条消息就会收到，不用再提醒「看最新的规矩」。此前续聊时 CLI 沿用会话第一轮的系统提示，之后更新的共享记忆和思维内核一直没有送达老对话。现在改为只把变更随消息带上，不影响提示缓存，页面上不显示。
- 更新前就开着的对话、压缩过上下文的对话，会在下一条消息里收到一次完整目录。回复进行中补充的消息、定时任务和三家 AI 都适用。
- 新对话开场能看到全部规矩的标题目录（此前最多 4 张置顶卡），包括还没合并的最新纠正。
- 立规矩或纠正时不必说「记住」，助理当轮就写进对应卡片。
- 在其他电脑上运行的对话不再收到只适用于服务器的环境说明。

## 2026-12-22 - v0.32.1: 发版后打开着的页面自己更新

- 页面长时间开着时，服务器发了新版本，顶部出现「MambaBot 已更新 · 点此刷新」。离开一分钟以上再回来且没有没发完的内容时自动刷新。此前旧页面一直运行旧代码，新功能（如验证画面弹窗）出不来。

## 2026-12-22 - v0.32.0: 远程浏览器一键接管

- 任意接入电脑上开着调试端口的浏览器（Chrome、Edge、Waymark、BrowserOS），遇到验证或登录时，助理调用 `request_takeover`，所有者的手机和网页立即弹出实时画面，本人直接点按、拖动、输入，点「我弄好了」交还。
- 低延迟：连接在提出请求时就建立好；画面由浏览器推送，只发最新一帧，未画完的最多两帧；点按走同一条连接。右上角显示实时往返耗时。
- 手机上默认放大到页面中部，双指缩放和平移只在本机进行，不会点到页面。可关掉「有验证时自动弹出」，改为顶部提醒。
- 部署需要给 `/api/takeover/<id>/ws` 放行 WebSocket（见 `deploy/nginx.example.conf`）。

## 2026-12-22 - v0.31.0: 定时任务自带后备

- 定时任务可单独指定「额度用完时改用」的服务、模型和推理强度。账号额度用完、余额不足、登录失效或电脑离线时，服务器当场换后备在同一对话接着做，成功后照常接力，不需要另建任务轮询监看。停下任务后在同一对话接着发消息，同样受后备覆盖。
- 助理列出定时任务时长指令只给开头，按 id 可取全文，任务多时不再超出工具返回上限。

## 2026-12-21 - v0.30.2: 远程连接状态与自动换用

- 自动换用根据 SSH 连接与断线续接事件判断连接故障。远程程序的报错、文件操作超时和执行器启动失败不会被当成电脑掉线。
- 同一台电脑的并发连接检查合并执行。手动检查通过独立连接验证，旧请求晚到不会覆盖新结果，刷新远程目录后同步更新项目状态。

## 2026-12-21 - v0.30.1: 远程连接诊断

- 远程项目、文件传输和远程执行区分 SSH 连接被拒绝、握手超时和认证失败。连接失败时不再推断电脑已离线，提示中隐藏原始地址和路径。
- 发送前可取消并保留草稿，或继续处理无需远程文件的部分。重新检查成功后同步更新项目状态。

## 2026-12-21 - v0.30.0: 动态指令、任务接力与 n8n

- 常用 Prompt 模板支持自定义填空，同一字段填一次。定时任务可在运行时填入日期、时间、自定义参数与上游回复，原有指令默认保持原文。
- 在同一工作空间内选择「接力」，上游成功后立即启动下游。支持多级和分支，执行历史标明触发来源，阻止循环接力。
- 任务详情新增 n8n / Webhook。可单独授权外部触发，或在成功后向指定公网 HTTPS 地址发送回复正文。默认关闭。详见 [接入指南](docs/task-workflows.md)。

## 2026-12-21 - v0.29.2: Codex 多账号与 ChatGPT 工作区切换

- 新增「仅 Codex 对话」自动换用范围。只有列表内的本机 Codex 对话在额度耗尽时才会转到列表内其他本机空间，不影响远程电脑、其他服务或定时任务。

- 在模型菜单或设置中添加、重新授权或移除工作区。同一邮箱下的个人与团队空间分别保存登录状态、模型和用量。
- 可手动切换空间，或在「额度用完时自动换用」中指定顺序。切换已有对话会在目标空间新建线程，并发送当前分支的文字和部分附件。仅将允许接收这些内容的空间加入自动换用列表。
- 保留已有单账号配置和定时任务绑定，修复远程登录回调完成后界面仍在等待的问题。感谢 @boommelon 贡献多工作区支持（mambabot-oss #36）。

## 2026-12-18 - v0.29.1: 补齐 2026 全系 Codex / Antigravity / Claude 官方 API 折算牌价与未定价诚实展示

- **补齐 2026 官方 API 牌价表（`src/analytics-pricing.js`）**：此前折算表仅收录 2025 世代模型（`gpt-5` / `gemini-2.5` / `claude-*-4`），导致原生不上报 `costUsd` 的 Codex（`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6-luna`, `gpt-6.1-terra`, `gpt-5.4`, `gpt-5-codex`）与 Antigravity（`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`, `gemini-3.x`, 以及 Antigravity 侧调用的 `claude-opus-5-5` / `claude-sonnet-5-5` / `claude-haiku-5-5` / `claude-fable-5-2`）在「API 折算」口径下全部落入未定价而显示 `$0`。现已按三家官方标准牌价（含缓存命中折扣）完整补齐，并兼容 Antigravity `-max` 推理档位后缀归一化。
- **未定价模型诚实标识与折算覆盖率明示（`src/analytics-buckets.js`, `public/usage-charts.js`）**：按桶追踪 `unpricedRuns`，对无单一公开牌价的混合编排模型（如 `gemini-pro-orchestrator`）或未来新模型，不再误显示为 `$0 · 0%`，改为明确展示 `未定价` 与未折算次数，并在「API 折算」说明栏实时拆分 `CLI 实报` + `官方牌价估算` 金额及覆盖率。

## 2026-12-18 - v0.29.0: 用量与行为洞察中心重构（统一分析引擎、7×24 节律热力图、活跃时长、中英文词云与偏好画像）

- **统一多月分析与归因引擎（`src/analytics-engine.js`, `src/analytics-extract.js`, `src/analytics-buckets.js`, `src/analytics-pricing.js`, `src/usage-analytics.js`, `src/run-hooks.js`, `src/routes-ecosystem.js`）**：
  - 彻底修复旧版历史用量漏计（`usage-ledger.jsonl` 仅覆盖近期）、按 `usage.costUsd` 导致 Codex/Antigravity 费用误显示为 `0`、`branchOf` 对话分支重复累计祖先消息、以及定时任务与人工提问混算等数据准确性问题。
  - 以 `ConversationStore` 全量历史为主数据源、叠加 `UsageLedger` 墓碑保留已删对话，引入树状祖先精确去重与双层缓存（每对话精简投影分批预热 + 30 秒查询缓存，数据变更即时失效）。
  - 统一费用口径：区分支出实计（`measuredUsd`）与按官方目录估算（`estimatedUsd`），并区分人工发起（`human`）、定时任务（`scheduled`）与全部（`all`）三种视角；支持 `7d / 30d / 90d / 全部` 多周期及本地时区对齐（`tzOffset`）。
- **活跃时长、7×24 节律与中英文词云画像引擎（`src/analytics-habits.js`, `src/analytics-text.js`）**：
  - 按 15 分钟空闲切分会话并采用区间并集 + 跨本地午夜拆分算法计算真实活跃使用时长与单次会话分布，避免多对话并行或长等待重复膨胀。
  - 新增 7×24（星期 × 小时）本地时区高频提问节律矩阵、桌面/手机双端使用占比（过滤手机侧栏被动开关干扰），以及基于 `Intl.Segmenter` 与自定义词典/停用词/噪声过滤的零依赖中英文词云（含例句回溯与词频分布）和可溯源证据驱动的用户习惯画像。
- **多样化交互式可视化与多端自适应升级（`public/usage-analytics-ui.js`, `public/usage-charts.js`, `public/usage-insights-views.js`, `public/usage-svg.js`, `public/usage-analytics.css`, `public/usage.js`, `public/settings.js`, `public/palette.js`, `public/ui-customizer.js`, `public/sw.js`）**：
  - 将「设置 › 额度与用量」下半区重构为 4 个可视化子页：**总览与趋势**（KPI 环比 + 柱状/面积趋势切换 + 多引擎环图）、**归因账本**（项目/引擎/模型单轴可展开归因明细，点击可下钻详情）、**时段与时长**（7×24 热力图、24 小时柱图、活跃时长分布与峰值时段）与**词云与画像**（交互式双语词云、词条点击下钻关联提问、工具/偏好条形图与证据卡）。
  - 保留模块级持久化视图状态与 `AbortController` 防并发竞态，同步适配桌面宽屏与手机窄屏深浅双主题；顺带修复未登录状态下 `public/handoff-doc.js` 触发重复 401 请求的问题，并将 Service Worker 缓存版本更新至 `mambabot-shell-v0.29`。
- **完整测试与四视口 E2E 回归（`test/v029-usage-analytics-insights.test.js`, `scripts/e2e-ui-audit.mjs`）**：新增 21 项分析引擎与接口单测/集成测，扩展四视口真实浏览器视觉与几何审计覆盖 4 个洞察子页及暗亮主题。

## 2026-12-18 - v0.28.0: 左侧栏项目对话折叠、一键 AI 写交接文档、工作空间 MCP、编码路径修复与浏览器空闲显示号回退

- **左侧栏每个项目默认折叠最近 5 条对话（`public/sidebar-collapse.js`, `public/sidebar.js`, `src/ui-config.js`, `public/ui-customizer.js`）**（#30）：每个项目下按最近活跃时间默认只显示最近 5 个对话，其余折叠至底部「展开更多（还有 N 个）」按钮，支持收起并按项目持久化展开状态；置顶、运行中、待审批、当前正在看以及多选已勾选的对话始终显示不被折叠；可在「设置 › 外观与布局 › 引导退隐与显示细节」或经 `update_ui_config` 切换每项目默认显示数量（`3 / 5 / 10 / 全部`），桌面端与手机端实时同步生效。
- **一键让当前 AI 写交接文档与续接开场（`src/handoff-doc.js`, `src/routes-handoff.js`, `public/handoff-doc.js`, `public/handoff-settings.js`）**（#29）：新增 `/handoff [主题]` 斜杠命令与可定制控件 `handoff`（默认随 `compact` 放入 `+` 菜单并自动向既有布局滚动释放一次，可在按钮与菜单布局自由移动，同步接入 `Cmd/Ctrl + K`）；点击或输入命令后让当前对话的 AI 按可配置模板写交接文档至项目目录（默认 `docs/handoffs/YYYY-MM-DD-主题.md`），写前强制提醒不包含密码、令牌与私钥；支持在「设置 › AI 服务与记忆 › 交接文档模板」自定义目录与模板、可选顺手写入 1 行共享记忆卡入口，并在新对话空白页（项目内外均可用且不受新手退隐影响）呈现「从交接文档继续」快捷入口。
- **修复 Markdown 百分号编码路径与 CommonMark 链接 404（`src/path-resolve.js`, `src/hostfiles.js`, `src/projects.js`, `public/markdown.js`, `public/reader.js`）**：`HostFiles.locate()` 与 `ProjectStore.locate()` 统一改为先查字面路径（保护文件名本身含 `%20`），仅在 `ENOENT` 时执行一次安全百分号解码与 `#L10-L20` 行号剥离，完整重跑空字节、路径越界与凭据目录门禁并杜绝双解码绕过；修复 `<...>` 含空格相对路径链接、嵌套图片与 `snapshotReplyImages` 对含空格/中文路径图片的识别。
- **工作空间管理 MCP 与统一凭据目录防护（`src/projects-mcp.js`, `src/projects.js`, `src/schedule.js`, `src/task-tool-policy.js`）**：`assistant-tasks` 新增 `list_projects`（只读免审批）、`create_project` 与 `update_project`（需审批），复用水印校验与串行写锁防止并发重名/覆写，创建或更新后通过 SSE `projects` 事件毫秒级刷新侧栏；同时将 `ProjectStore` 根目录防护与 `HostFiles` 完整凭据黑名单对齐。
- **浏览器面板默认显示器 `:99` 占用时自动回退空闲显示号（`src/browser-display.js`, `src/browser.js`, `src/config.js`）**：默认未显式固定 `AW_BROWSER_DISPLAY` 时，若 `:99` 已被独立 Xvfb 或外部套接字占用，自动安全探测空闲显示号并持久化到 `pids.json`（服务重启后无感沿用同一显示号）；显式固定显示号时保留原语义并给出清晰提示；修复 Linux `hidepid=2` 与 `/tmp` sticky bit 下的锁回收误判。
- **可自定义长文本自动转附件字数阈值与一键转为 Markdown 附件（`public/long-paste.js`, `public/chat-actions.js`, `public/slot-renderer.js`, `public/ui-customizer.js`）**（开源 PR #28 / #27）：支持在设置中自定义长文本粘贴自动转附件的字数阈值（`1000–200000`，默认 `18000`），并在输入栏 `+` 菜单支持将当前输入框文字一键转为 `.md` 附件。

## 2026-12-17 - v0.27.0: Antigravity 账号自动发现，网页里点一下就能添加、切换

- **账号从磁盘自动发现（`src/gemini-accounts.js`, `src/runtime-manager.js`）**：一个 Antigravity 账号就是一个带 CLI 登录信息的配置目录。主账号（`AW_GEMINI_DIR`）保持原来的 `gemini` 运行标识，已有对话、定时任务和连接检查状态不受影响；`AW_GEMINI_ACCOUNTS` 仍然有效；`<AW_GEMINI_DIR>-profiles/` 下所有已登录的目录自动出现在模型菜单和设置里，不用改配置、不用重启。同一个 Google 账号自动发现到两次只显示一次，手动配置的账号始终保留。
- **网页内添加账号（`src/routes-gemini-accounts.js`, `public/gemini-login.js`）**：模型菜单和设置里新增「添加 Antigravity 账号」。服务器在新目录里运行 `agy login --no-browser`，点「打开 Google 登录」用要加的账号登录，把页面给出的授权码粘回来即可，新账号立即可选。授权码错误、取消、超时或重复添加的账号都不会留下目录；同时只允许一个登录流程，其他标签页打开会接上同一个。
- **文件访问边界跟随账号列表（`src/hostfiles.js`）**：新增账号的凭据目录同样禁止在网页查看，只放行各账号 `brain/` 下的产物图片。

## 2026-12-16 - v0.26.0: L0 常驻思维内核（与记忆解耦）+ L2 Wiki-RAG 双链图谱检索与结构体检

- **常驻思维内核 L0 System Kernel（`src/system-kernel.js`, `public/memory-kernel.js`）**：将跨任务永远成立的思维方法论与原则（如第一性原理、动手前专业术语转译与成熟方法论对齐、已有研究与特征工程建模、真实证据与红线）与事实记忆库彻底分离，存为独立 `<dataDir>/system-kernel.json`（同步纳入备份白名单并镜像 `.md`）。支持全局与单模块动态启停、实时字符/Token 预算进度条、第 0 轮初始 Prompt 实时预览及一键载入中立推荐模板；确定性稳定输出不破坏 Prompt Cache，自动注入 Claude / Codex / Antigravity / ACP / 远程主机及 `/btw` 旁路提问，远程 Windows 自动按 22K 字符上限优先保留 L0 内核；新增本机专属 MCP 工具 `system_kernel_get` / `system_kernel_upsert_block` / `system_kernel_toggle`（写工具需审批，严格隔离于外部 Bearer 令牌之外）。
- **Wiki-RAG 混合检索与双链图谱（`src/memory-wiki.js`, `src/memory-mcp.js`, `public/memory-wiki.js`）**：升级记忆检索为分字段加权 BM25F（非负平滑 IDF + 中英混合分词 + 修订缓存 + 智能命中上下文摘录）+ 可动态开关的 1-hop `[[wikilink]]` 双向链接图谱召回，并预留带超时熔断的异步语义 Embedding Provider RRF 槽位；自动剥离代码块后解析 `[[slug]]`/`[[slug|alias]]`，内存派生出链/反向链接/断链且不扰动 `rev` 同步版本；严格按调用方可见范围过滤，彻底杜绝外部令牌通过 1-hop 泄露私有卡。
- **Wiki 结构体检与四视口自适应 UI（`public/memory.js`, `public/memory.css`, `public/drilldown.js`）**：新增确定性 `memory_lint`（`/api/memory/lint`），毫秒级扫描断链、待解冲突、超长页、标题/SimHash 内容重复、陈旧页与孤岛页；记忆面板升级为单行可滚动 4 Tab（`Wiki 知识库 / 思维内核 / 定时蒸馏 / 跨端接入`），支持 L3 无环双链跳转、编辑态免后台重绘防丢草稿、工作台与设置页多入口实时联动，并修复 ACP/Gemini 续接轮次重复注入与 `/api/memory/injection-preview` 绕过开关的旧问题。

## 2026-12-16 - v0.25.0: 定时任务不再被固定 10 分钟误杀，界面建议随习惯持续更新，各家 Fast 与 / 命令自适应，运行中发送直接追加

- **定时任务超时改为"卡住才停"（`src/run-watchdog.js`, `src/schedule.js`, `public/task-form.js`）**：此前每个任务固定 600 秒后强制终止，正在干活的长任务也会被掐断（如长耗时定时任务跑满 10 分钟被终止）。现在分成两个限制：连续无输出达到"无响应超时"（默认 600 秒，可设 0 关闭），或总时长达到"最长运行上限"（默认 3600 秒，最多 14400 秒）。等待授权或远程连接断开重连时不计入卡住时间，服务器重启后继续计时。错误提示会写明触发原因。旧任务里的 600 秒是当时的默认值，加载时改用新默认；自己设过的其他值保持不变。
- **界面优化建议随时间和习惯更新（`src/behavior-engine.js`, `src/behavior-summary.js`, `public/behavior.js`）**：原来的建议置信度都只到"中"，而熟练用户只会看到"高"置信度的建议，所以几天都没有弹出。现在按近期和长期频次计算趋势，手机端和桌面端分别给建议。到了提醒周期会再次评估；习惯明显变化时，24 小时内也会提醒。忽略过的建议，相关使用量涨到 2.5 倍以上会重新提出。对话进行中，建议显示在输入框上方的单行提示里。
- **Fast 模式和 / 命令按各家 CLI 自适应（`src/vendor-caps.js`, `src/claude-args.js`, `src/codex-protocol.js`, `src/acp-client.js`, `public/model-picker.js`）**：模型菜单里的速度档位来自各家声明（Codex 模型列表的 serviceTiers、Claude Code 的 fastMode、ACP 的 configOptions），不支持的模型不显示。`/fast` 可直接切换。`/` 菜单合并网页命令和当前 CLI 自带的命令、技能。
- **运行中发送直接追加到当前回复（`src/codex-steer.js`, `src/codex.js`, `src/gemini-runner.js`, `public/steer.js`）**：Codex 用原生 `turn/steer`，Antigravity 1.5.30 及以上并发提交，跟 Claude 一样，发出后在当前步骤结束时就会被读到，不用再点"立即发送"打断。不支持的版本会自动退回排队，本轮结束后接着处理。

## 2026-12-15 - v0.24.0: 工作空间定时任务、跨服务续接和扩展管理

- **工作空间**：在项目菜单管理该空间的定时任务，或在任务中直接创建项目。全部、仅全局、单个空间可切换。待办转任务带入标题、备注与归属。调整归属会开始新对话，旧记录保留。每日任务、详情和预览在异地显示服务器时区。
- **回复与通知**：侧栏看过的回复同步标记为已读；发送前和回复途中按设置换用服务，交接已记录的步骤。修复 Codex 对内置免审批工具的识别。额度页按支持情况显示重置卡；Codex 兑换需再次确认账号和消耗。
- **扩展**：按服务、项目、来源检查。支持本机 Codex 的 MCP 启停校验、受限的 Claude 配置复用、无依赖文本技能包和版本回退。旧版仅按名称记下的开关不会直接套用到同名扩展，请核对后重新选择。
- **运行环境**：修复 ACP 加载历史、协议错误分类与断线恢复。新增限时诊断、离线回放和四种默认关闭的实验性 ACP 适配器。远程 Antigravity 可从安装页发起；本机受管 CLI 保留可校验的旧版后可选择回退并跳过问题版本。上传和下载分别估速。

## 2026-12-12 - v0.23.0: One Way Into Settings, Each CLI's Own Settings, Failover, Web Push, Remote Antigravity and Remote Editing, Math and Diagrams, a Faster First Screen

- **设置只有一个入口，什么都不重复（`public/sidebar-footer.js`, `public/settings.js`, `public/usage.js`, `src/ui-layout-migrate.js`）**：the sidebar's account menu duplicated Settings (two sign-out buttons, two paths to everything). The bottom row is now 设置: one tap opens Settings, and it only speaks when there is news (the default service at 85%+ of its quota first, then a new version), with the same dot on the menu button.
  - 额度与用量 is Settings' first category instead of its own dialog; sign-out lives only in 登录与版本; the AI 服务 list is a readout (the model picker sets the default for new chats); permission mode has one control (the + menu row links to it).
  - Default layouts put each widget in one place per surface; saved layouts lose their duplicates once (undoable), and MCP `place` with `mode: copy` is a move with a `DUPLICATE_MERGED` warning.
  - Onboarding keeps two starters; the layout editor has one name (按钮与菜单布局); 标准工作台 is now 标准; 在线设备 is 已登录的浏览器; backup has its own row.
- **各家 CLI 自己的设置，跟着 CLI 版本自适应（`src/cli-settings.js`, `src/cli-settings-mcp.js`, `src/cli-install.js`, `public/cli-settings.js`）**：
  - The settings come from the CLI itself: the JSON Schema Claude Code and Antigravity publish (bundled fallback, refreshed daily) and the config schema Codex's app-server generates for the installed version, so a setting a new CLI adds shows up without a MambaBot change.
  - Settings › AI 服务 › CLI 设置 per CLI (the few that matter first, the rest searchable), a one-tap 自动压缩 row in the context popover, and MCP `get_cli_settings` / `set_cli_setting` so the owner can just tell the AI. Only MambaBot's own replies change; permission, login, credential, provider/model and self-update settings are never offered.
  - One-tap install of a supported CLI that is missing here or on a connected computer.
- **额度用完时自动换用与额度提醒（`src/failover.js`, `src/quota-watch.js`, `public/failover.js`）**（#24）：an ordered chain under Settings › AI 服务: a reply that fails on quota, login or an unreachable computer moves on to the next runtime (each at most once), carrying the conversation, with a card saying what moved and why; scheduled tasks start on the chain when their service cannot take replies. Warnings at 85% and 95% once per reset window. MCP `get_failover_chain` / `set_failover_chain`.
- **跨服务交接、Prompt 模板与语音输入（`src/handoff.js`, `src/snippets.js`, `public/snippets-settings.js`, `public/voice.js`）**（#25）：a branch that moves to another service, account or computer carries each turn's commands, changed files, errors and recent images (per engine format) within a 120k-character budget. Prompt templates with `{{selection}}` / `{{clipboard}}` / `{{date}}`, inserted with `/p` or Cmd+K, and MCP tools to save them. A mic in the composer where the browser has speech recognition.
- **Web Push 与离线可读（`src/webpush.js`, `public/push-ui.js`, `public/offline-cache.js`, `public/sw.js`）**（#20）：VAPID + RFC 8291 encryption with no dependencies, as a first-class outbound channel (levels, quiet hours, urgent bypass); 「这台设备接收系统通知」 in Settings; tapping a notification opens its chat. Recently opened chats stay readable offline.
- **远程 Antigravity 与反向 MCP 隧道（`src/remote-runtimes.js`, `src/remote-show-file.js`, `src/cli-updater.js`）**（#21）：Antigravity runs on the owner's other computers like Claude Code and Codex; MambaBot's tools reach every remote CLI through a per-run tunnel that keeps its port across reconnects; remote `agy` updates with its own updater, never while it replies.
- **远程文件流式下载与远程编辑（`src/sftp-client.js`, `src/remote-files.js`, `public/file-editor.js`, `public/machines.js`）**（#22）：large and downloaded remote files stream over SFTP straight into the response, paced by the browser and giving way to chats; a machine marked 「允许写入」 can be edited with a date+size check. Credential files, hidden folders, symlinks, escapes and Windows junctions are refused for reads and writes.
- **公式、Mermaid 图与 PDF 目录（`public/md-rich.js`, `public/md-mermaid.js`, `public/pdf-find.js`, `public/vendor/katex`, `public/vendor/mermaid`）**（#23）：KaTeX for `$…$` / `$$…$$` / `\(…\)` / `\[…\]` (prices and shell variables stay text), Mermaid diagrams in a sandboxed frame with source and zoom, a PDF outline and in-document search.
- **首屏更快、部署后缓存不失效（`src/static-assets.js`, `src/http.js`, `src/events.js`）**：content-hash versions, the whole module graph preloaded, boot API reads started from the HTML, and SSE replaying the last minute of conversation changes. Measured on a throttled phone over a 250 ms link (median of 3): cold start usable 4.0 s → 2.9 s, reload 1.9 s → 0.8 s, reload after a deploy 4.0 s → 1.5 s with 74% fewer bytes.
- **修复**：Settings opened again right after closing no longer comes up blank; the prompt-template form no longer takes focus back from a field you are in; 每日任务 lists the day's scheduled tasks in the server's clock like the rest of the day (it mixed in the browser's time zone). README screenshots re-shot on this version (#26).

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
