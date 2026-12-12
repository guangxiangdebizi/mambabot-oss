// assistant-tasks tools for each AI CLI's own settings (cli-settings.js), so 「以后上下文到 80%
// 就压缩」 works by asking. Both are auto-allowed (ui-mcp.js SAFE list): settings about
// permissions, credentials or programs on the computer are not offered at all, and a change only
// affects MambaBot's next replies.

const TOOL_IDS = ['claude', 'codex', 'antigravity'];
const ID = { claude: 'claude', codex: 'codex', antigravity: 'agy', agy: 'agy', gemini: 'agy' };

export const CLI_SETTINGS_TOOLS = [
  {
    name: 'get_cli_settings',
    description: '读取 MambaBot 给各 AI CLI（Claude Code / Codex / Antigravity）设的 CLI 设置：常用项（自动压缩、压缩时机、默认推理强度…）及当前值；传 search 在该 CLI 自己的全部设置里按名称或说明搜索（设置清单来自各厂商官方，CLI 升级后新选项自动出现）。改设置前先调用。',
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
    description: '修改（或恢复默认）某个 AI CLI 的一项设置，只影响 MambaBot 之后发起的回复，用户自己终端里的 CLI 不变。key 用 get_cli_settings 返回的 key；「上下文用到百分之几就压缩」用 key=compactAt、value=百分比（如 "80"），用户没说哪个 CLI 时 tool 传 all（对所有支持的 CLI 生效）。value 传空字符串恢复默认。',
    inputSchema: {
      type: 'object',
      required: ['tool', 'key', 'value'],
      additionalProperties: false,
      properties: {
        tool: { type: 'string', enum: [...TOOL_IDS, 'all'], description: 'all 仅用于 compactAt。' },
        key: { type: 'string', description: '设置名（如 compactAt、autoCompactEnabled、model_reasoning_effort、env.BASH_DEFAULT_TIMEOUT_MS）。' },
        value: { type: 'string', description: '新值，数字和开关也写成字符串（"80"、"true"、"high"）；空字符串恢复 CLI 默认。' },
      },
    },
  },
];

export const CLI_SETTINGS_TOOL_NAMES = new Set(CLI_SETTINGS_TOOLS.map((t) => t.name));

const brief = (f) => ({
  key: f.key === '@compactAt' ? 'compactAt' : f.key, ...(f.label ? { label: f.label } : {}), type: f.type,
  ...(f.enum ? { enum: f.enum } : {}), ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}),
  ...(f.unit ? { unit: f.unit } : {}), value: f.value ?? null, ...(f.default !== undefined ? { default: f.default } : {}),
  ...(f.description ? { description: f.description.slice(0, 200) } : {}),
});

export async function cliSettingsToolCall(settings, name, args = {}) {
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
    return { cliSettings: out, note: '只影响 MambaBot 发起的回复；从下一条回复起生效。' };
  }
  if (name === 'set_cli_setting') {
    const compact = /^(compactAt|@compactAt|compact_at)$/i.test(String(args.key || ''));
    const targets = args.tool === 'all' ? (compact ? tools : []) : [ID[args.tool]].filter(Boolean);
    if (!targets.length) throw new Error(args.tool === 'all' ? 'tool=all 只能用于 compactAt' : `未知的 CLI：${args.tool}`);
    const done = [];
    const skipped = [];
    for (const t of targets) {
      if (!tools.includes(t)) { skipped.push({ tool: t, reason: '本机没有这个 CLI' }); continue; }
      try { done.push(await settings.set(t, compact ? '@compactAt' : args.key, args.value ?? null)); } catch (err) {
        if (args.tool !== 'all') throw err;
        skipped.push({ tool: t, reason: err.message });
      }
    }
    if (!done.length) throw new Error(skipped.map((s) => s.reason).join('；') || '没有可改的 CLI');
    return { updated: done.map((d) => ({ ...d, key: d.key === '@compactAt' ? 'compactAt' : d.key })), skipped, note: '从下一条回复起生效。' };
  }
  throw new Error(`未知工具 ${name}`);
}
