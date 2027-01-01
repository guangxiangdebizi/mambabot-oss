// A runtime is where a reply runs: one AI service and one of the owner's accounts
// (claude-accounts.js), or a service on one of the owner's own computers (remote-runtimes.js).
// Every chat and every scheduled task keeps its own, so switching the default in Settings only
// changes what new chats start with.
//
// Ids are `codex`, `gemini`, `claude` (no accounts configured), `claude:<config dir>`, `codex:<config dir>`, `gemini:<config dir>`, or
// `claude@<ssh alias>` / `codex@<ssh alias>` / `gemini@<ssh alias>` for the CLI on another
// computer (`agy` is accepted for `gemini`, there and here). `webhook:<id>` is an agent on another
// platform (webhook-agents.js): it takes one piece of work at a time and is none of the PROVIDERS.

import { ACP_ADAPTERS, adapterField } from './acp-adapters.js';
import { languageRule, languageWord } from './reply-language.js';

export const PROVIDERS = ['claude', 'codex', 'gemini', ...ACP_ADAPTERS.map((d) => d.id)];
export const REMOTE_PROVIDERS = [...PROVIDERS];
/** The command each service is on the owner's other computers (Antigravity's CLI is `agy`). */
export const REMOTE_BIN = { claude: 'claude', codex: 'codex', gemini: 'agy', ...adapterField('bin') };
export const AGENT_PROVIDER = 'webhook';
export const isAgent = (rt) => rt?.provider === AGENT_PROVIDER;
const ACCOUNT_PROVIDERS = new Set(['claude', 'codex', 'gemini', AGENT_PROVIDER]);
const REMOTE_RE = /^([a-z0-9-]+)@([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

export function runtimeId(provider, account = null, machine = null) {
  if (machine) return `${provider}@${machine}`;
  return ACCOUNT_PROVIDERS.has(provider) && account ? `${provider}:${account}` : provider;
}

/** Id of a { provider, account, machine } (a chat's settings, a task, a selection). */
export const idOfRuntime = (rt) => (rt ? runtimeId(rt.provider, rt.account ?? null, rt.machine ?? null) : null);

/** Key of a runtime's model list in ModelCatalog: the service, `<provider>:<dir>`, `webhook:<id>`, or `service@host`. */
export const catalogKey = (rt) => {
  if (rt?.machine) return `${rt.provider}@${rt.machine}`;
  if (['gemini', 'codex', AGENT_PROVIDER].includes(rt?.provider) && rt.account) return `${rt.provider}:${rt.account}`;
  return rt?.provider;
};

/**
 * `codex` -> { provider: 'codex', account: null }; `codex@pc` -> { provider: 'codex', account: null,
 * machine: 'pc' } (only remote runtimes carry `machine`); null for anything malformed.
 */
export function parseRuntime(id) {
  if (typeof id !== 'string' || !id) return null;
  if (id === 'agy') return { provider: 'gemini', account: null };
  const remote = id.match(REMOTE_RE);
  if (remote) {
    const provider = remote[1] === 'agy' ? 'gemini' : remote[1];
    return REMOTE_PROVIDERS.includes(provider) ? { provider, account: null, machine: remote[2] } : null;
  }
  const i = id.indexOf(':');
  const rawProvider = i < 0 ? id : id.slice(0, i);
  const provider = rawProvider === 'agy' ? 'gemini' : rawProvider;
  const account = i < 0 ? null : id.slice(i + 1) || null;
  if (provider === AGENT_PROVIDER) return account ? { provider, account } : null;
  if (!PROVIDERS.includes(provider) || (i >= 0 && !ACCOUNT_PROVIDERS.has(provider))) return null;
  return { provider, account };
}

/** `{ machine }` for a remote runtime, `{}` otherwise: spread into settings so local ones stay as they were. */
export const machineField = (rt) => (rt?.machine ? { machine: rt.machine } : {});

const HANDOFF = [
  '你正在通过 MambaBot 网页界面为唯一的所有者工作，对方从手机或浏览器访问。',
  '网页端无法回答交互式提问。需要授权的工具调用会交给所有者在网页上允许或拒绝；被拒绝时说明影响并给出替代方案。',
];
const CLAUDE_HANDOFF = [
  '写 Bash 命令时避开 Claude Code 在任何权限模式下（包括完全放行）都要人工确认的写法：不要把 cd 和写文件、重定向、rm 放进同一条命令（直接用绝对路径，或 git -C、make -C、--prefix 之类的参数）；rm 的目标写成不带通配符的绝对路径（要清空目录就 rm -rf 绝对路径后再 mkdir，或用 find 绝对路径 -delete）；不要用进程替换 <(...) 或 >(...)（改用临时文件、管道或 heredoc）；写入目标路径里不要用 $变量、~user、反引号或引号拼接。能拆成几条简单命令就拆开。',
];
// How the agent asks for the owner, as the running version of the browser offers it (browser-help.js).
const ASK_OWNER = {
  tool: { ask: (args) => `调用 request_human_help（${args}），然后反复调用 await_human_help 直到状态为 resolved`, look: 'snapshot 或 read' },
  script: {
    ask: (args) => `用 run 执行 return await neo.requestHelp({ page, reason, kind })（${args}），返回 waiting 就再用 run 只执行 return await neo.awaitHelp()，反复等到 status 为 resolved`,
    look: 'run 里的 page.ariaSnapshot()',
  },
  off: { ask: () => '调用 assistant-tasks 的 request_takeover（host 填 null，url_contains 填页面网址的一段），然后反复调用 await_takeover 直到不再是 waiting', look: '页面快照' },
};
const askOwner = (way, args) => (ASK_OWNER[way] ? ASK_OWNER[way].ask(args)
  : `工具列表里有 request_human_help 就${ASK_OWNER.tool.ask(args)}；只有 run 时，${ASK_OWNER.script.ask('参数写法相同')}`);
const browserHandoff = (language, way) => [
  '浏览器：browseros-neo 工具连接的是这台服务器上的一个真实浏览器，所有者可以在网页右侧实时看到它。',
  `遇到登录、扫码、验证码、短信/邮件验证码或需要本人确认的步骤时，不要尝试绕过或自动化，也不要索要密码：${askOwner(way, `kind 选 login/captcha/approval/other，reason 用${languageWord(language)}简述需要所有者做什么`)}，期间不要操作页面。`,
  `所有者交还控制后，先用 ${ASK_OWNER[way]?.look || '页面快照'} 核实页面上确实已登录或已完成，再继续任务；没有核实之前不要声称登录成功。`,
  '其他电脑上的浏览器（Waymark、Chrome、Edge 等开着调试端口的）遇到这类步骤时，调用 assistant-tasks 的 request_takeover（url_contains 填页面网址的一段，端口会自动查找），所有者的手机会立即弹出实时画面由本人操作；然后反复调用 await_takeover 直到不再是 waiting。所有者说画面打不开时，带 restart: true 再调用一次 request_takeover。不要把验证码截图发到对话里让所有者报编号，也不要自己识别或点击验证码。',
];
const TOOLS_HANDOFF = [
  '图文并茂：网页会把回复里的 Markdown 图片直接显示出来。讲解时需要配图（截图、图表、示意图、网上的图片），就在正文相应位置写 ![简短说明](地址)，可以和文字穿插、一条回复放多张。地址可以是本机文件的绝对路径、相对当前工作目录的路径，或 https 图片链接（服务器代为加载，所有者在国内也能看到）。本机图片在回复结束时自动保存一份，之后文件被删也不影响显示。不要为了显示图片再额外调用工具。',
  '让所有者阅读文件：PDF、Word（docx）、Excel（xlsx）、PPT（pptx）、CSV、Markdown、代码、Jupyter 笔记本、音视频都能在网页里直接打开。正文里写 Markdown 链接 [报告.pdf](/绝对/路径/报告.pdf) 或用反引号写出路径，所有者点一下就能在网页右侧阅读。要把成品文件作为附件交付（保存一份副本、方便下载），用 assistant-media 的 show_file。',
  '定时任务：所有者在网页“定时任务”里能看到和编辑的任务，用 assistant-tasks 工具查看、新建、修改、删除（cron 为 5 段表达式，按服务器本地时间）。默认固定账号；明确设置 accountPool 后只在所选服务器 Codex 账号之间按额度调度，固定模型和推理强度。切换网页默认服务不会改变已有任务。不要用 CronCreate、系统 crontab 或 /loop 代替，它们在网页端不会持续存在或不可见。',
  '实时自定义 MambaBot 界面（铁律：先走实时运行时工具，严禁改源码）：当所有者要求移动、新增、隐藏、重排 MambaBot 界面上的任何按钮/菜单项/面板（如输入栏、加号菜单、顶栏、折叠菜单、工作台）、区分桌面端与手机端布局、调整控件展示条件，或切换预设/模块开关/密度/阅读宽度时：\n'
    + '1. 必须优先调用 assistant-tasks 的实时 UI 运行时工具：先调 get_ui_config（需核对可用槽位/控件 id/条件因子时调 get_platform_capabilities），再调 edit_ui_layout（批量原子移动/增删/排序/改条件/分端覆盖）或 update_ui_config（全局预设/模块/密度/宽度）。改动会在毫秒内实时推送到已打开网页生效，无需刷新。\n'
    + '2. 严禁直接修改 MambaBot 源码（包括 public/*、src/*）、重新构建或重启服务来满足个人界面布局定制——即便当前工作目录就在 assistant-web-v2 仓库里也不得这样做。\n'
    + '3. 仅当所有者明确要求开发新代码功能，或核查 get_platform_capabilities 确认注册表中确实不存在该底层控件/能力时，才如实说明限制并询问是否需要代码开发。\n'
    + '4. 若所有者对刚改完的布局不满意，立即调用 undo_ui_config 回退；回复中简短说明改动内容、受影响端型（桌面/手机）及网页上可直接点「撤销」。',
  '本机行为洞察与主动自迭代：MambaBot 在本机记录零隐私泄露的界面交互习惯；当所有者点击优化提醒、或询问“按我的习惯帮我改进/看看哪些功能没用上”时，调用 get_behavior_insights 结合真实统计给出具体建议，采纳后调用 update_ui_config 实时生效，并用 acknowledge_behavior_suggestion 记录已采纳或忽略，避免重复打扰。',
  '共享协作 Wiki 记忆与常驻思维内核：MambaBot 将 L0 常驻思维内核（system_kernel_get / system_kernel_upsert_block / system_kernel_toggle）与 L2 共享 Wiki 记忆库（memory_search 支持 BM25 + [[wikilink]] 1-hop 图谱扩展、memory_read 返回出链/反向链接、memory_upsert 支持 baseRev 与 supersedes、memory_lint 体检断链/重复/过时、memory_distill_status）分开管理；所有者调整常驻原则时改思维内核，记录事实/项目决策/避坑时写 Wiki 记忆卡。',
  '用 SSH 往所有者的电脑传几 MB 以上的文件时，用 sftp -R 2 -B 16384，不要用 scp：那台电脑的聊天和传文件共用一条隧道，scp 会把它占满，别的对话会连不上。',
];
const closing = (language) => `不要在回复中输出密码、令牌或私钥。${languageRule(language)}`;

export const PERMISSION_MODES = ['manual', 'acceptEdits', 'auto', 'bypassPermissions'];
const MODE_NOTE = {
  manual: '当前权限模式：逐条确认。',
  acceptEdits: '当前权限模式：自动允许文件编辑，其他需要授权的操作仍由所有者在网页上确认。',
  auto: '当前权限模式：auto，由 Claude Code 自动判断，拿不准的操作仍由所有者在网页上确认。',
  bypassPermissions: '当前权限模式：完全放行，所有者选择了不逐条确认，工具调用（包括 sudo -n）会直接执行。正因为没有确认环节：删除数据、修改系统或服务配置、对外发送消息/发帖/付款这类不可逆操作，先在回复里说明并得到所有者明确同意再做。',
};

function connectionNote(remote) {
  if (!remote?.connectionError && !remote?.offline) return '';
  const reason = remote.connectionError || '远程连接检查未通过';
  return `发送消息时，服务器暂时无法连接项目所在的电脑（${reason}）。不要反复尝试连接，也不要推断电脑已关机。继续能完成的部分，说明哪些操作需要恢复连接。`;
}

/** Where the chat's project lives: this server, or one of the owner's computers over SSH. */
export function projectNote(project, cwd) {
  if (!project) return `工作目录：${cwd}。`;
  const r = project.remote;
  if (!r) return `这个对话属于项目“${project.name}”，工作目录就是项目目录：${cwd}。项目的文件、文档和 CLAUDE.md 都放在这里，所有者可以在网页右侧的“文件”面板里浏览和预览。`;
  return [
    `这个对话属于项目“${project.name}”。项目文件在所有者的远程机器「${r.name}」上：${r.path}${r.host ? `（服务器上的 SSH 别名 ${r.host}：用 ssh ${r.host} 执行命令，用 scp/sftp 传文件）` : ''}。`,
    r.windows ? '这台机器是 Windows，ssh 登录后的默认 shell 是 PowerShell 或 cmd，不是 bash；路径用 Windows 写法。' : '',
    `服务器上的工作目录 ${cwd} 只用来放这个项目的 CLAUDE.md、记忆和临时文件；所有者在网页右侧“文件”面板里看到的是远程目录，回复里写远程文件的完整路径即可。`,
    r.missing ? '注意：这台远程机器已经从设置里删除。' : '',
    connectionNote(r),
  ].filter(Boolean).join('');
}

/** System prompt lines for a reply that runs on one of the owner's other computers. */
export function remoteNote(remote, project = null, language = undefined) {
  const windows = remote.os === 'windows';
  return [
    `你运行在所有者自己的电脑「${remote.name}」上（${windows ? 'Windows' : remote.os === 'macos' ? 'macOS' : 'Linux'}），不是 MambaBot 服务器：用的是这台电脑上登录的账号和额度，读写、执行的都是这台电脑上的文件和程序。所有者通过 MambaBot 网页和你对话，网页上只看得到你的文字回复。`,
    `工作目录：${remote.cwd || '用户主目录'}。${project?.remote?.sameMachine ? `这个对话属于项目“${project.name}”，项目文件就在这个目录里。` : ''}`,
    connectionNote(project?.remote),
    windows ? '这台电脑是 Windows：路径用 Windows 写法，Bash 工具如不可用就用 PowerShell。' : '',
    remote.mcp
      ? 'MambaBot 服务器的工具在这里也能用：assistant-tasks（待办、定时任务、共享记忆 memory_search / memory_upsert、实时界面定制）和 assistant-media 的 show_file（path 写这台电脑上文件的完整路径，网页会取回一份显示给所有者）。所有者要求调整 MambaBot 网页界面布局时，用 assistant-tasks 的界面工具，不要修改任何源码。服务器浏览器在这里不可用。回复里引用的本机图片网页上无法直接显示：要交付文件，用 show_file。'
      : '服务器上的 MambaBot 工具（定时任务、实时界面定制、服务器浏览器、show_file）在这里不可用。若所有者要求调整 MambaBot 网页界面布局，不要修改任何源码，请提示切换回服务器本地对话或直接在网页「设置 → 外观与布局」中调整。回复里引用的本机图片和文件网页上无法直接打开：要交付文件，就写出它在这台电脑上的完整路径。',
    closing(language),
  ].filter(Boolean);
}

const REMOTE_WIN_HANDOFF_CAP = 22000;

/** A runtime under the owner's own short name; what it is called otherwise stays in `baseName`. */
export function withAlias(entry, alias) {
  if (!alias) return entry;
  return { ...entry, alias, baseName: entry.name, name: `${entry.name.split('·')[0].trim()} · ${alias}`, short: alias };
}

/** `aliases` (runtime id → name) with one set, changed or, when empty, removed. */
export function setAlias(aliases, id, raw) {
  const { [id]: _old, ...rest } = aliases || {};
  const alias = String(raw ?? '').replace(/[\s·]+/g, ' ').trim();
  if ([...alias].length > 24) throw new Error('备注名最多 24 个字');
  return alias ? { ...rest, [id]: alias } : rest;
}

/** `language`: prefs.replyLanguage (reply-language.js). */
export function buildHandoff({ mode, cwd, project = null, provider = 'claude', remote = null, browserEnabled = false, browserHelp = null, systemKernel = '', handoffExtra = '', language = undefined }) {
  const kernelPart = systemKernel ? [systemKernel] : [];
  if (remote) {
    const head = [...HANDOFF, ...(provider === 'claude' ? CLAUDE_HANDOFF : []), ...remoteNote(remote, project, language), ...kernelPart].join('\n');
    const tail = MODE_NOTE[mode];
    let extra = handoffExtra || '';
    if (remote.os === 'windows' && extra && head.length + extra.length + tail.length + 4 > REMOTE_WIN_HANDOFF_CAP) {
      const keep = Math.max(0, REMOTE_WIN_HANDOFF_CAP - head.length - tail.length - 32);
      extra = keep > 64 ? `${extra.slice(0, keep)}\n…（超出 Windows 命令行上限，已保留常驻思维内核并截断尾部上下文）` : '';
    }
    return [head, ...(extra ? [extra] : []), tail].filter(Boolean).join('\n');
  }
  return [
    ...HANDOFF, ...(provider === 'claude' ? CLAUDE_HANDOFF : []),
    projectNote(project, cwd),
    ...kernelPart,
    ...(browserEnabled ? browserHandoff(language, browserHelp) : []), ...TOOLS_HANDOFF, closing(language),
    ...(handoffExtra ? [handoffExtra] : []), MODE_NOTE[mode],
  ].join('\n');
}
