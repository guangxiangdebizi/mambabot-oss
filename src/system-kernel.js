// L0 Static System Prompt / Cognitive Kernel store — cleanly decoupled from L2 Memory cards.
// Persists in `<dataDir>/system-kernel.json` (sole source of truth) + read-only `.md` mirror.
// Deterministic ordering, zero dynamic timestamps in rendered prompt (Prompt Cache stable),
// strictly private to the host/owner (never exposed over external Bearer sync or MCP).
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_BLOCKS = 24;
const MAX_BLOCK_BODY = 4000;
const MIN_MAX_CHARS = 500;
const HARD_MAX_CHARS = 6000;
const DEFAULT_MAX_CHARS = 3500;

export const KERNEL_CATEGORIES = ['thinking', 'workflow', 'research', 'delivery', 'guardrail'];

export const KERNEL_CATEGORY_LABELS = {
  thinking: '思维原则',
  workflow: '协作流程',
  research: '研究与建模',
  delivery: '交付标准',
  guardrail: '安全红线',
};

/** Neutral, general-purpose methodology templates any user can optionally apply with 1 click. */
export const KERNEL_TEMPLATES = [
  {
    id: 'first-principles',
    title: '第一性原理与根因治理',
    category: 'thinking',
    order: 10,
    enabled: true,
    body: '遇到复杂问题或故障时，先回到协议、数据结构、状态机与物理不变量定位根因，拒绝“哪里报错打哪里”的叠补丁式修补；确需规则或策略扩展时，抽成声明式注册表或可插拔能力槽位，保持模块高内聚、低耦合、边界清晰。',
  },
  {
    id: 'domain-spec-prior-art',
    title: '动手前专业术语转译与成熟方法论对齐',
    category: 'workflow',
    order: 20,
    enabled: true,
    body: '面对口语化、发散的新需求、自构方法论、跨领域构想或返工成本较高的任务，先别急着动手：①用该行业资深从业者通用的专业术语把意图重新讲清楚（规格对齐）；②主动检索并套用行内已验证的成熟框架、先例与隐含工程约束，省去逐条手工约束；③真有影响方向的歧义先直接发问，指令明确的低代价小任务仍直接执行交付。',
  },
  {
    id: 'research-feature-modeling',
    title: '已有研究优先与定量特征建模',
    category: 'research',
    order: 30,
    enabled: true,
    body: '做方向选择、优先级排序或关键方案决策前，先查学界论文、官方实验或成熟行业研究，核对出处、方法、样本与适用范围；证据不足或冲突时，再通过有分母、有对照的真实元数据做特征工程与跨期验证，不凭直觉拍板，也不把孤例当普适结论。',
  },
  {
    id: 'direct-evidence-delivery',
    title: '结论先行与可溯源真实证据',
    category: 'delivery',
    order: 40,
    enabled: true,
    body: '不防御、少套话，先说结论再给关键证据、风险与下一步；引用的数字、测试结果与状态必须可溯源到真实文件或实际运行输出，未验证的假设明确标注边界，不伪造数据，不做未经确认的不可逆外部操作。',
  },
];

export class KernelError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    if (extra) this.extra = extra;
  }
}

function normalizeKernelId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!ID_RE.test(s)) throw new KernelError(400, '内核模块 ID 需为小写字母或数字开头，仅含字母数字与 . _ -');
  return s;
}

function clampMaxChars(v, fallback = DEFAULT_MAX_CHARS) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_MAX_CHARS, Math.min(HARD_MAX_CHARS, Math.round(n)));
}

function cleanBlock(raw, fallbackOrder = 100, nowIso = new Date().toISOString()) {
  if (!raw || typeof raw !== 'object') throw new KernelError(400, '模块数据格式错误');
  const id = normalizeKernelId(raw.id);
  const title = String(raw.title || '').trim().slice(0, 80);
  if (!title) throw new KernelError(400, '模块标题不能为空');
  const body = String(raw.body || '').replace(/\r\n/g, '\n').trim();
  if (!body) throw new KernelError(400, '模块内容不能为空');
  if (body.includes('\0') || body.length > MAX_BLOCK_BODY) {
    throw new KernelError(400, `单个内核模块内容需在 ${MAX_BLOCK_BODY} 字符以内且不含空字符`);
  }
  const category = KERNEL_CATEGORIES.includes(raw.category) ? raw.category : 'thinking';
  const order = Number.isFinite(Number(raw.order)) ? Math.round(Number(raw.order)) : fallbackOrder;
  const enabled = raw.enabled !== false;
  return {
    id,
    title,
    category,
    enabled,
    order,
    body,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso,
  };
}

function sortBlocks(blocks) {
  return [...blocks].sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
}

function renderMirrorMarkdown(state) {
  const lines = [
    '# MambaBot System Kernel (L0 常驻思维内核)',
    `> enabled: ${state.enabled} | maxChars: ${state.maxChars} | blocks: ${state.blocks.length}`,
    '',
  ];
  for (const b of sortBlocks(state.blocks)) {
    lines.push(`## [${b.enabled ? 'ON' : 'OFF'}] ${b.title} (\`${b.id}\` · ${b.category} · order=${b.order})`, '', b.body.trim(), '');
  }
  return `${lines.join('\n').trim()}\n`;
}

export class SystemKernelStore {
  constructor(dataDir, { now = () => Date.now() } = {}) {
    this.dataDir = dataDir;
    this.jsonPath = join(dataDir, 'system-kernel.json');
    this.mdPath = join(dataDir, 'system-kernel.md');
    this.now = now;
    this.state = {
      enabled: true,
      maxChars: DEFAULT_MAX_CHARS,
      blocks: [],
      updatedAt: null,
    };
    this.writeChain = Promise.resolve();
  }

  async load() {
    const saved = await readJson(this.jsonPath, null);
    if (!saved || typeof saved !== 'object') return this.get();
    const blocks = [];
    const seen = new Set();
    for (let i = 0; i < (Array.isArray(saved.blocks) ? saved.blocks.length : 0); i += 1) {
      try {
        const b = cleanBlock(saved.blocks[i], (i + 1) * 10);
        if (!seen.has(b.id) && blocks.length < MAX_BLOCKS) {
          seen.add(b.id);
          blocks.push(b);
        }
      } catch { /* skip corrupt entry without breaking boot */ }
    }
    this.state = {
      enabled: saved.enabled !== false,
      maxChars: clampMaxChars(saved.maxChars, DEFAULT_MAX_CHARS),
      blocks: sortBlocks(blocks),
      updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : null,
    };
    return this.get();
  }

  save() {
    const snap = structuredClone(this.state);
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(async () => {
        await writeJsonAtomic(this.jsonPath, snap);
        await writeFile(this.mdPath, renderMirrorMarkdown(snap), { mode: 0o600 }).catch(() => {});
      });
    return this.writeChain;
  }

  get() {
    return {
      enabled: this.state.enabled,
      maxChars: this.state.maxChars,
      blocks: sortBlocks(this.state.blocks).map((b) => ({ ...b })),
      updatedAt: this.state.updatedAt,
      limits: { maxBlocks: MAX_BLOCKS, maxBlockBody: MAX_BLOCK_BODY, minMaxChars: MIN_MAX_CHARS, hardMaxChars: HARD_MAX_CHARS },
    };
  }

  async updateConfig({ enabled, maxChars, order } = {}) {
    let changed = false;
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw new KernelError(400, 'enabled 必须是布尔值');
      if (this.state.enabled !== enabled) { this.state.enabled = enabled; changed = true; }
    }
    if (maxChars !== undefined) {
      const nextMax = clampMaxChars(maxChars, this.state.maxChars);
      if (this.state.maxChars !== nextMax) { this.state.maxChars = nextMax; changed = true; }
    }
    if (Array.isArray(order)) {
      const idxMap = new Map(order.map((id, idx) => [String(id), (idx + 1) * 10]));
      let nextTail = (order.length + 1) * 10;
      for (const b of this.state.blocks) {
        const nextOrd = idxMap.has(b.id) ? idxMap.get(b.id) : (nextTail += 10);
        if (b.order !== nextOrd) { b.order = nextOrd; changed = true; }
      }
      this.state.blocks = sortBlocks(this.state.blocks);
    }
    if (changed) {
      this.state.updatedAt = new Date(this.now()).toISOString();
      await this.save();
    }
    return this.get();
  }

  async upsertBlock(input) {
    if (!input || typeof input !== 'object') throw new KernelError(400, '请求体必须是 JSON 对象');
    const nowIso = new Date(this.now()).toISOString();
    const id = input.id ? normalizeKernelId(input.id) : normalizeKernelId(`kernel-${(this.state.blocks.length + 1)}`);
    const existing = this.state.blocks.find((b) => b.id === id) || null;
    if (!existing && this.state.blocks.length >= MAX_BLOCKS) {
      throw new KernelError(400, `内核模块数量已达上限（${MAX_BLOCKS} 个），请先精简或合并旧模块`);
    }
    const maxOrder = this.state.blocks.reduce((m, b) => Math.max(m, b.order), 0);
    const merged = cleanBlock({
      id,
      title: input.title !== undefined ? input.title : existing?.title,
      category: input.category !== undefined ? input.category : (existing?.category || 'thinking'),
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? existing.enabled : true),
      order: input.order !== undefined ? input.order : (existing ? existing.order : maxOrder + 10),
      body: input.body !== undefined ? input.body : existing?.body,
      updatedAt: nowIso,
    }, maxOrder + 10, nowIso);

    const rest = this.state.blocks.filter((b) => b.id !== id);
    this.state.blocks = sortBlocks([...rest, merged]);
    this.state.updatedAt = nowIso;
    await this.save();
    return { block: { ...merged }, kernel: this.get() };
  }

  async toggleBlock(id, enabled) {
    const cleanId = normalizeKernelId(id);
    const hit = this.state.blocks.find((b) => b.id === cleanId);
    if (!hit) throw new KernelError(404, `未找到内核模块：${cleanId}`);
    const nextEnabled = enabled === undefined ? !hit.enabled : Boolean(enabled);
    if (hit.enabled !== nextEnabled) {
      const nowIso = new Date(this.now()).toISOString();
      hit.enabled = nextEnabled;
      hit.updatedAt = nowIso;
      this.state.updatedAt = nowIso;
      await this.save();
    }
    return { block: { ...hit }, kernel: this.get() };
  }

  async deleteBlock(id) {
    const cleanId = normalizeKernelId(id);
    const before = this.state.blocks.length;
    this.state.blocks = this.state.blocks.filter((b) => b.id !== cleanId);
    if (this.state.blocks.length === before) throw new KernelError(404, `未找到内核模块：${cleanId}`);
    this.state.updatedAt = new Date(this.now()).toISOString();
    await this.save();
    return { deleted: true, id: cleanId, kernel: this.get() };
  }

  async applyTemplates({ replace = false, ids = null } = {}) {
    const want = Array.isArray(ids) && ids.length
      ? KERNEL_TEMPLATES.filter((t) => ids.includes(t.id))
      : KERNEL_TEMPLATES;
    const nowIso = new Date(this.now()).toISOString();
    const base = replace ? [] : [...this.state.blocks];
    const byId = new Map(base.map((b) => [b.id, b]));
    const added = [];
    for (const tpl of want) {
      if (!replace && byId.has(tpl.id)) continue;
      if (byId.size >= MAX_BLOCKS) break;
      const item = cleanBlock({ ...tpl, updatedAt: nowIso }, tpl.order, nowIso);
      byId.set(item.id, item);
      added.push(item.id);
    }
    this.state.blocks = sortBlocks([...byId.values()]);
    this.state.updatedAt = nowIso;
    await this.save();
    return { added, kernel: this.get() };
  }

  /**
   * Builds the deterministic, prompt-cache-stable L0 System Prompt text + budget metadata.
   * Contains NO dynamic timestamps so KV prefix caches remain valid across turns.
   */
  buildPromptMeta({ maxCharsOverride = null } = {}) {
    const maxChars = maxCharsOverride ? clampMaxChars(maxCharsOverride, this.state.maxChars) : this.state.maxChars;
    const all = sortBlocks(this.state.blocks);
    const active = all.filter((b) => b.enabled);
    if (!this.state.enabled || !active.length) {
      return {
        text: '',
        enabled: this.state.enabled,
        activeCount: active.length,
        totalCount: all.length,
        injectedBlocks: [],
        omittedBlocks: [],
        truncatedBlocks: [],
        charCount: 0,
        maxChars,
        estTokens: 0,
      };
    }

    const header = '【常驻思维内核 / System Kernel】（以下方法论与原则在所有对话第 0 轮生效，独立于事实记忆库）：';
    const lines = [header];
    let budget = maxChars - header.length;
    const injectedBlocks = [];
    const omittedBlocks = [];
    const truncatedBlocks = [];

    for (const b of active) {
      const cat = KERNEL_CATEGORY_LABELS[b.category] || b.category;
      const prefix = `- [${cat} · ${b.title}] `;
      const flat = b.body.replace(/\n{3,}/g, '\n\n').trim();
      const fullLine = `${prefix}${flat}`;
      if (fullLine.length + 1 <= budget) {
        lines.push(fullLine);
        budget -= fullLine.length + 1;
        injectedBlocks.push({ id: b.id, title: b.title, category: b.category, chars: fullLine.length });
      } else if (budget > prefix.length + 48) {
        const keep = budget - prefix.length - 2;
        const clipped = `${prefix}${flat.slice(0, keep)}…`;
        lines.push(clipped);
        budget -= clipped.length + 1;
        injectedBlocks.push({ id: b.id, title: b.title, category: b.category, chars: clipped.length });
        truncatedBlocks.push({ id: b.id, title: b.title, keptChars: keep, totalChars: flat.length });
      } else {
        omittedBlocks.push({ id: b.id, title: b.title, reason: '超出思维内核字符预算' });
      }
    }

    const text = injectedBlocks.length ? lines.join('\n') : '';
    return {
      text,
      enabled: this.state.enabled,
      activeCount: active.length,
      totalCount: all.length,
      injectedBlocks,
      omittedBlocks,
      truncatedBlocks,
      charCount: text.length,
      maxChars,
      estTokens: text ? Math.ceil(text.length / 2.6) : 0,
    };
  }
}

/* ---------------- Host-only MCP tools (strictly excluded from external Bearer MCP) ---------------- */

export const SYSTEM_KERNEL_TOOLS = [
  {
    name: 'system_kernel_get',
    description: '查看 MambaBot 的 L0 常驻思维内核（System Prompt）配置、各思维模块开关状态与实时注入预算预览。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'system_kernel_upsert_block',
    description: '新建或更新一个 L0 常驻思维内核模块（如第一性原理、专业转译、研究与特征工程等；独立于记忆库，所有新对话第 0 轮必发）。仅在所有者明确要求调整常驻思维内核时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '短英文 slug，如 first-principles' },
        title: { type: 'string', description: '简短标题，用你回复所有者的语言' },
        category: { type: 'string', enum: KERNEL_CATEGORIES },
        enabled: { type: 'boolean', description: '是否启用该模块' },
        order: { type: 'number', description: '排序权重（越小越靠前）' },
        body: { type: 'string', description: '精炼的原则/方法论正文' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'system_kernel_toggle',
    description: '动态开启或关闭整个 L0 常驻思维内核，或单独开关某一个内核模块（下一轮对话立即生效）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '可选：单个模块 id；留空则切换全局总开关' },
        enabled: { type: 'boolean', description: '开启(true)或关闭(false)' },
      },
      required: ['enabled'],
      additionalProperties: false,
    },
  },
];

export const SYSTEM_KERNEL_TOOL_NAMES = new Set(SYSTEM_KERNEL_TOOLS.map((t) => t.name));

export async function systemKernelToolCall(kernel, name, args = {}) {
  switch (name) {
    case 'system_kernel_get':
      return { kernel: kernel.get(), preview: kernel.buildPromptMeta() };
    case 'system_kernel_upsert_block':
      return kernel.upsertBlock(args);
    case 'system_kernel_toggle':
      if (args.id) return kernel.toggleBlock(args.id, Boolean(args.enabled));
      return { kernel: await kernel.updateConfig({ enabled: Boolean(args.enabled) }) };
    default:
      throw new KernelError(400, `未知思维内核工具：${name}`);
  }
}
