// assistant-tasks tools for each AI CLI's own settings (cli-settings.js), so 「以后上下文到 80%
// 就压缩」 works by asking. Both are auto-allowed (ui-mcp.js SAFE list): settings about
// permissions, credentials or programs on the computer are not offered at all, and a change only
// affects MambaBot's next replies. 回复语言 (reply-language.js) is one setting for every CLI and goes
// the same way: tool `all`, key `replyLanguage`.
import { DEFAULT_LANGUAGE, REPLY_LANGUAGES, replyLanguage } from './reply-language.js';
import { langOf } from './translate-meta.js';

const TOOL_IDS = ['claude', 'codex', 'antigravity'];
const ID = { claude: 'claude', codex: 'codex', antigravity: 'agy', agy: 'agy', gemini: 'agy' };

export const CLI_SETTINGS_TOOLS = [
  {
    name: 'get_cli_settings',
    description: '读取 MambaBot 给各 AI CLI（Claude Code / Codex / Antigravity）设的 CLI 设置：常用项（自动压缩、压缩时机、默认推理强度…）及当前值，以及所有 AI 默认用什么语言回复（replyLanguage）；传 search 在该 CLI 自己的全部设置里按名称或说明搜索（设置清单来自各厂商官方，CLI 升级后新选项自动出现）。改设置前先调用。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tool: { type: 'string', enum: TOOL_IDS, description: '哪个 CLI；不传则返回全部已安装 CLI 的常用项。' },
        search: { type: 'string', description: '可选：在该 CLI 全部设置里搜索的关键词（英文设置名或说明，如 compact、effort、timeout）。' },
      },
    },
  },
  {
    name: 'set_cli_setting',
    description: `修改（或恢复默认）某个 AI CLI 的一项设置，只影响 MambaBot 之后发起的回复，用户自己终端里的 CLI 不变。key 用 get_cli_settings 返回的 key；「上下文用到百分之几就压缩」用 key=compactAt、value=百分比（如 "80"），用户没说哪个 CLI 时 tool 传 all（对所有支持的 CLI 生效）；所有 AI 默认用什么语言回复用 tool=all、key=replyLanguage、value=语言代码（${REPLY_LANGUAGES.map(([code, name]) => `${code} ${name}`).join('、')}）。value 传空字符串恢复默认。`,
    inputSchema: {
      type: 'object',
      required: ['tool', 'key', 'value'],
      additionalProperties: false,
      properties: {
        tool: { type: 'string', enum: [...TOOL_IDS, 'all'], description: 'all 仅用于 compactAt 和 replyLanguage。' },
        key: { type: 'string', description: '设置名（如 compactAt、replyLanguage、defaultEffort、autoCompactEnabled、model_reasoning_effort、env.BASH_DEFAULT_TIMEOUT_MS）。' },
        value: { type: 'string', description: '新值，数字和开关也写成字符串（"80"、"true"、"high"）；空字符串恢复 CLI 默认。' },
      },
    },
  },
];

export const CLI_SETTINGS_TOOL_NAMES = new Set(CLI_SETTINGS_TOOLS.map((t) => t.name));

const wireKey = (k) => (k === '@compactAt' ? 'compactAt' : k === '@defaultEffort' ? 'defaultEffort' : k);

const brief = (f) => ({
  key: wireKey(f.key), ...(f.label ? { label: f.label } : {}), type: f.type,
  ...(f.enum ? { enum: f.enum } : {}), ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}),
  ...(f.unit ? { unit: f.unit } : {}), value: f.value ?? null, ...(f.default !== undefined ? { default: f.default } : {}),
  ...(f.description ? { description: f.description.slice(0, 200) } : {}),
});

/** The reply language somebody means: its code, or its name in Chinese or English; '' is the default. */
function languageFrom(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return DEFAULT_LANGUAGE;
  const hit = REPLY_LANGUAGES.find(([code, name]) => [code, name, langOf(code)?.[2]].some((x) => x?.toLowerCase() === v));
  if (!hit) throw new Error(`没有这个回复语言，可选：${REPLY_LANGUAGES.map(([code, name]) => `${code}（${name}）`).join('、')}`);
  return hit[0];
}

/** `language`: { get, set } of prefs.replyLanguage. */
export async function cliSettingsToolCall(settings, name, args = {}, language = null) {
  const tools = ['claude', 'codex', 'agy'].filter((t) => settings.available(t));
  if (name === 'get_cli_settings') {
    const pick = args.tool ? [ID[args.tool]].filter((t) => tools.includes(t)) : tools;
    if (args.tool && !pick.length) throw new Error(`本机没有可用的 ${args.tool}`);
    const out = {};
    for (const t of pick) {
      const v = await settings.view(t, { search: args.search || '' });
      out[t === 'agy' ? 'antigravity' : t] = {
        name: v.name, version: v.version, featured: v.featured.map(brief),
        ...(args.search ? { matches: v.fields.slice(0, 30).map(brief), more: Math.max(0, v.fields.length - 30) } : { otherSettings: v.fields.length }),
      };
    }
    const reply = language && !args.search ? { replyLanguage: { value: replyLanguage(language.get()), options: Object.fromEntries(REPLY_LANGUAGES) } } : {};
    return { cliSettings: out, ...reply, note: '只影响 MambaBot 发起的回复；从下一条回复起生效。' };
  }
  if (name === 'set_cli_setting' && language && /^reply_?language$/i.test(String(args.key || ''))) {
    const value = languageFrom(args.value);
    await language.set(value);
    return { updated: [{ tool: 'all', key: 'replyLanguage', value }], skipped: [], note: '从下一条消息起生效，进行中的对话也是。' };
  }
  if (name === 'set_cli_setting') {
    const compact = /^(compactAt|@compactAt|compact_at)$/i.test(String(args.key || ''));
    const defEff = /^(defaultEffort|@defaultEffort|default_effort)$/i.test(String(args.key || ''));
    const targets = args.tool === 'all' ? (compact ? tools : []) : [ID[args.tool]].filter(Boolean);
    if (!targets.length) throw new Error(args.tool === 'all' ? 'tool=all 只能用于 compactAt 和 replyLanguage' : `未知的 CLI：${args.tool}`);
    const done = [];
    const skipped = [];
    for (const t of targets) {
      if (!tools.includes(t)) { skipped.push({ tool: t, reason: '本机没有这个 CLI' }); continue; }
      const mapped = compact ? '@compactAt' : (defEff && t === 'agy' ? '@defaultEffort' : args.key);
      try { done.push(await settings.set(t, mapped, args.value ?? null)); } catch (err) {
        if (args.tool !== 'all') throw err;
        skipped.push({ tool: t, reason: err.message });
      }
    }
    if (!done.length) throw new Error(skipped.map((s) => s.reason).join('；') || '没有可改的 CLI');
    return { updated: done.map((d) => ({ ...d, key: wireKey(d.key) })), skipped, note: '从下一条回复起生效。' };
  }
  throw new Error(`未知工具 ${name}`);
}
