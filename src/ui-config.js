// Declarative UI configuration schema, presets, platform capability manifest, and MCP tools.
// Single source of truth shared between the Settings UI, /api/ui-config, /api/capabilities,
// and the AI assistant's conversational UI customization tools.
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { BehaviorStore } from './behavior.js';
import { DISTILL_DAYS_OPTIONS } from './memory-hub.js';
import { GUIDANCE_MODES, LIFECYCLE_STAGES } from './lifecycle.js';

export const UI_PRESET_IDS = ['simple', 'standard', 'pro'];
export const PROACTIVE_DAYS_OPTIONS = [0, 1, 3, 7, 14];
export const TOPBAR_STYLES = ['collapsed', 'icons', 'labeled'];
export const TOPBAR_TOOLS = ['files', 'terminal', 'browser', 'side'];
export const DENSITIES = ['compact', 'comfortable', 'spacious'];
export const CHAT_WIDTHS = ['narrow', 'normal', 'wide', 'full'];
export const CENTER_LAYOUTS = ['auto', 'wide', 'compact'];
export const CENTER_TABS = ['auto', 'daily', 'todos'];
export const CENTER_ORDER_IDS = ['daily', 'todos', 'memory', 'tasks', 'monitor'];

export const MODULE_DEFS = [
  {
    id: 'files', title: '文件与阅读器', category: 'workspace',
    description: '浏览项目与远程机器目录，直接在网页中阅读 PDF、Word、Excel、PPT、代码、Jupyter 和音视频',
  },
  {
    id: 'terminal', title: '终端面板', category: 'workspace',
    description: '在网页里直接运行命令，并实时查看 AI 执行过的命令行与输出',
  },
  {
    id: 'browser', title: '云端浏览器', category: 'workspace', requires: 'browser',
    description: '实时观看并接管服务器上的真实浏览器，完成扫码登录与人机验证',
  },
  {
    id: 'side', title: '旁路提问 (/btw)', category: 'workspace',
    description: '回复进行中随时在右侧插话提问，不打断主线任务、不污染主对话上下文',
  },
  {
    id: 'daily', title: '每日任务', category: 'center', requires: 'planner',
    description: '按时间块查看今日计划、逐项打卡与添加备注（需服务器配置规划服务）',
  },
  {
    id: 'todos', title: '待办清单', category: 'center',
    description: '永不过期的长期 Todo List，支持拖拽排序，AI 也可在对话中帮你记录和更新待办',
  },
  {
    id: 'memory', title: '共享记忆与蒸馏', category: 'center',
    description: '跨电脑与多 AI 厂商（Claude / Codex / Antigravity / 外部 CLI）共享协作记忆，支持定时自动蒸馏近期对话与用户问题',
  },
  {
    id: 'tasks', title: '定时任务', category: 'center',
    description: '按 cron 日程自动执行周期性 AI 任务，每个任务固定自己的 AI 服务和模型',
  },
  {
    id: 'monitor', title: '设备监控', category: 'center', requires: 'monitor',
    description: '查看本机与多台 SSH 电脑的在线状态和正在运行的 AI 工具进程',
  },
];

export const MODULE_IDS = MODULE_DEFS.map((m) => m.id);

export const PRESET_META = {
  simple: {
    id: 'simple', name: '极简对话',
    summary: '像纯粹的聊天窗口一样干净：隐藏终端、浏览器、待办、定时任务和设备监控等进阶模块，右上角折叠成单一按钮，聚焦对话与文件阅读。',
  },
  standard: {
    id: 'standard', name: '标准工作台',
    summary: '默认人体工学布局：开启全部已配置功能，右上角 4 个工具折叠为一个简洁图标按钮（悬停显字），兼顾清爽观感与完整能力。',
  },
  pro: {
    id: 'pro', name: '专业极客',
    summary: '高密度宽屏工作台：右上角以纯图标常驻全部面板（悬停显字）、紧凑间距、宽对话栏与桌面双栏工作台，适合高频多任务操作。',
  },
};

const DEFAULT_MEMORY_CFG = {
  enabled: true, autoInject: true, autoDistill: true, distillDays: 3, shareAcrossAgents: true, remoteSync: true,
};
const DEFAULT_GUIDANCE_CFG = { mode: 'auto', stageOverride: null };

export const UI_PRESETS = {
  simple: {
    preset: 'simple',
    density: 'comfortable',
    topbar: { style: 'collapsed', pinned: [] },
    modules: {
      files: true, terminal: false, browser: false, side: false,
      daily: false, todos: false, memory: false, tasks: false, monitor: false,
    },
    center: { layout: 'auto', defaultTab: 'auto', order: [] },
    sidebar: { defaultCollapsed: false, showProjects: false, showSearch: true },
    composer: { showPermChip: false, showModelLabel: false, showHint: 'auto', showStarters: 'auto' },
    chat: { width: 'normal', showTimestamps: false, showModelBadge: false, showToolDetails: false },
    guidance: { ...DEFAULT_GUIDANCE_CFG },
    telemetry: { enabled: true, proactiveDays: 3 },
    memory: { ...DEFAULT_MEMORY_CFG },
  },
  standard: {
    preset: 'standard',
    density: 'comfortable',
    topbar: { style: 'collapsed', pinned: [] },
    modules: {
      files: true, terminal: true, browser: true, side: true,
      daily: true, todos: true, memory: true, tasks: true, monitor: true,
    },
    center: { layout: 'auto', defaultTab: 'auto', order: [] },
    sidebar: { defaultCollapsed: false, showProjects: true, showSearch: true },
    composer: { showPermChip: false, showModelLabel: false, showHint: 'auto', showStarters: 'auto' },
    chat: { width: 'normal', showTimestamps: true, showModelBadge: true, showToolDetails: true },
    guidance: { ...DEFAULT_GUIDANCE_CFG },
    telemetry: { enabled: true, proactiveDays: 3 },
    memory: { ...DEFAULT_MEMORY_CFG },
  },
  pro: {
    preset: 'pro',
    density: 'compact',
    topbar: { style: 'icons', pinned: ['files', 'terminal', 'browser', 'side'] },
    modules: {
      files: true, terminal: true, browser: true, side: true,
      daily: true, todos: true, memory: true, tasks: true, monitor: true,
    },
    center: { layout: 'wide', defaultTab: 'auto', order: [] },
    sidebar: { defaultCollapsed: false, showProjects: true, showSearch: true },
    composer: { showPermChip: true, showModelLabel: false, showHint: 'auto', showStarters: 'auto' },
    chat: { width: 'wide', showTimestamps: true, showModelBadge: true, showToolDetails: true },
    guidance: { ...DEFAULT_GUIDANCE_CFG },
    telemetry: { enabled: true, proactiveDays: 3 },
    memory: { ...DEFAULT_MEMORY_CFG },
  },
};

export class UiConfigError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const clone = (v) => structuredClone(v);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function defaultUiConfig() {
  return clone(UI_PRESETS.standard);
}

function detectPreset(cfg) {
  for (const id of UI_PRESET_IDS) {
    const p = UI_PRESETS[id];
    // Guidance, telemetry & memory preferences are orthogonal to visual preset selection.
    const cmp = { ...cfg, preset: id, guidance: p.guidance, telemetry: p.telemetry, memory: p.memory };
    if (sameJson(cmp, p)) return id;
  }
  return 'custom';
}

function cleanArray(val, allowed, label, strict) {
  if (!Array.isArray(val)) {
    if (strict) throw new UiConfigError(400, `${label} 需要是数组`);
    return null;
  }
  const out = [];
  for (const item of val) {
    if (typeof item !== 'string' || !allowed.includes(item)) {
      if (strict) throw new UiConfigError(400, `${label} 包含不支持的项：${String(item)}`);
      continue;
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function cleanEnum(val, allowed, label, strict, fallback) {
  if (typeof val === 'string' && allowed.includes(val)) return val;
  if (strict) throw new UiConfigError(400, `${label} 必须是以下之一：${allowed.join(' / ')}`);
  return fallback;
}

function cleanBool(val, label, strict, fallback) {
  if (typeof val === 'boolean') return val;
  if (strict) throw new UiConfigError(400, `${label} 必须是布尔值`);
  return fallback;
}

function cleanTriState(val, label, strict, fallback) {
  if (val === 'auto' || typeof val === 'boolean') return val;
  if (strict) throw new UiConfigError(400, `${label} 必须是 auto、true 或 false`);
  return fallback;
}

function applyPatch(base, patch, { strict = false } = {}) {
  if (!isObj(patch)) {
    if (strict) throw new UiConfigError(400, '界面配置必须是 JSON 对象');
    return base;
  }
  let next = clone(base);
  if (patch.preset !== undefined) {
    if (typeof patch.preset === 'string' && UI_PRESET_IDS.includes(patch.preset)) {
      // Preserve orthogonal guidance, telemetry & memory choices when switching visual presets.
      const keepGuidance = clone(next.guidance);
      const keepTelemetry = clone(next.telemetry);
      const keepMemory = clone(next.memory);
      next = clone(UI_PRESETS[patch.preset]);
      if (keepGuidance) next.guidance = keepGuidance;
      if (keepTelemetry) next.telemetry = keepTelemetry;
      if (keepMemory) next.memory = keepMemory;
    } else if (patch.preset !== 'custom' && strict) {
      throw new UiConfigError(400, `预设必须是 ${UI_PRESET_IDS.join(' / ')} 之一`);
    }
  }
  if (patch.density !== undefined) next.density = cleanEnum(patch.density, DENSITIES, 'density', strict, next.density);

  if (patch.topbar !== undefined) {
    if (!isObj(patch.topbar)) { if (strict) throw new UiConfigError(400, 'topbar 配置格式错误'); }
    else {
      if (patch.topbar.style !== undefined) next.topbar.style = cleanEnum(patch.topbar.style, TOPBAR_STYLES, 'topbar.style', strict, next.topbar.style);
      if (patch.topbar.pinned !== undefined) {
        const p = cleanArray(patch.topbar.pinned, TOPBAR_TOOLS, 'topbar.pinned', strict);
        if (p) next.topbar.pinned = p;
      }
    }
  }

  if (patch.modules !== undefined) {
    if (!isObj(patch.modules)) { if (strict) throw new UiConfigError(400, 'modules 配置格式错误'); }
    else {
      for (const [k, v] of Object.entries(patch.modules)) {
        if (!MODULE_IDS.includes(k)) {
          if (strict) throw new UiConfigError(400, `不支持的模块：${k}`);
          continue;
        }
        next.modules[k] = cleanBool(v, `modules.${k}`, strict, next.modules[k]);
      }
    }
  }

  if (patch.center !== undefined) {
    if (!isObj(patch.center)) { if (strict) throw new UiConfigError(400, 'center 配置格式错误'); }
    else {
      if (patch.center.layout !== undefined) next.center.layout = cleanEnum(patch.center.layout, CENTER_LAYOUTS, 'center.layout', strict, next.center.layout);
      if (patch.center.defaultTab !== undefined) next.center.defaultTab = cleanEnum(patch.center.defaultTab, CENTER_TABS, 'center.defaultTab', strict, next.center.defaultTab);
      if (patch.center.order !== undefined) {
        const o = cleanArray(patch.center.order, CENTER_ORDER_IDS, 'center.order', strict);
        if (o) next.center.order = o;
      }
    }
  }

  if (patch.sidebar !== undefined) {
    if (!isObj(patch.sidebar)) { if (strict) throw new UiConfigError(400, 'sidebar 配置格式错误'); }
    else {
      for (const k of ['defaultCollapsed', 'showProjects', 'showSearch']) {
        if (patch.sidebar[k] !== undefined) next.sidebar[k] = cleanBool(patch.sidebar[k], `sidebar.${k}`, strict, next.sidebar[k]);
      }
    }
  }

  if (patch.composer !== undefined) {
    if (!isObj(patch.composer)) { if (strict) throw new UiConfigError(400, 'composer 配置格式错误'); }
    else {
      for (const k of ['showPermChip', 'showModelLabel']) {
        if (patch.composer[k] !== undefined) next.composer[k] = cleanBool(patch.composer[k], `composer.${k}`, strict, next.composer[k]);
      }
      for (const k of ['showHint', 'showStarters']) {
        if (patch.composer[k] !== undefined) next.composer[k] = cleanTriState(patch.composer[k], `composer.${k}`, strict, next.composer[k]);
      }
    }
  }

  if (patch.guidance !== undefined) {
    if (!isObj(patch.guidance)) { if (strict) throw new UiConfigError(400, 'guidance 配置格式错误'); }
    else {
      if (patch.guidance.mode !== undefined) next.guidance.mode = cleanEnum(patch.guidance.mode, GUIDANCE_MODES, 'guidance.mode', strict, next.guidance.mode);
      if (patch.guidance.stageOverride !== undefined) {
        if (patch.guidance.stageOverride === null || patch.guidance.stageOverride === '') next.guidance.stageOverride = null;
        else next.guidance.stageOverride = cleanEnum(patch.guidance.stageOverride, LIFECYCLE_STAGES, 'guidance.stageOverride', strict, next.guidance.stageOverride);
      }
    }
  }

  if (patch.chat !== undefined) {
    if (!isObj(patch.chat)) { if (strict) throw new UiConfigError(400, 'chat 配置格式错误'); }
    else {
      if (patch.chat.width !== undefined) next.chat.width = cleanEnum(patch.chat.width, CHAT_WIDTHS, 'chat.width', strict, next.chat.width);
      for (const k of ['showTimestamps', 'showModelBadge', 'showToolDetails']) {
        if (patch.chat[k] !== undefined) next.chat[k] = cleanBool(patch.chat[k], `chat.${k}`, strict, next.chat[k]);
      }
    }
  }

  if (patch.telemetry !== undefined) {
    if (!isObj(patch.telemetry)) { if (strict) throw new UiConfigError(400, 'telemetry 配置格式错误'); }
    else {
      if (patch.telemetry.enabled !== undefined) {
        next.telemetry.enabled = cleanBool(patch.telemetry.enabled, 'telemetry.enabled', strict, next.telemetry.enabled);
      }
      if (patch.telemetry.proactiveDays !== undefined) {
        const d = Number(patch.telemetry.proactiveDays);
        if (Number.isInteger(d) && PROACTIVE_DAYS_OPTIONS.includes(d)) next.telemetry.proactiveDays = d;
        else if (strict) throw new UiConfigError(400, `telemetry.proactiveDays 必须是 ${PROACTIVE_DAYS_OPTIONS.join(' / ')} 之一`);
      }
    }
  }

  if (patch.memory !== undefined) {
    if (!isObj(patch.memory)) { if (strict) throw new UiConfigError(400, 'memory 配置格式错误'); }
    else {
      for (const k of ['enabled', 'autoInject', 'autoDistill', 'shareAcrossAgents', 'remoteSync']) {
        if (patch.memory[k] !== undefined) next.memory[k] = cleanBool(patch.memory[k], `memory.${k}`, strict, next.memory[k]);
      }
      if (patch.memory.distillDays !== undefined) {
        const d = Number(patch.memory.distillDays);
        if (Number.isInteger(d) && DISTILL_DAYS_OPTIONS.includes(d)) next.memory.distillDays = d;
        else if (strict) throw new UiConfigError(400, `memory.distillDays 必须是 ${DISTILL_DAYS_OPTIONS.join(' / ')} 之一`);
      }
    }
  }

  next.preset = detectPreset(next);
  return next;
}

/** Tolerant normalisation for persisted data on disk (missing/unknown fields fall back safely). */
export function normalizeUiConfig(raw) {
  return applyPatch(defaultUiConfig(), raw || {}, { strict: false });
}

/** Strict merge for API and MCP mutations (throws UiConfigError 400 on invalid input). */
export function mergeUiConfig(current, patch) {
  return applyPatch(normalizeUiConfig(current), patch, { strict: true });
}

/** Live server-grounded capability manifest for both the page and AI conversational discovery. */
export function buildPlatformCapabilities({ cfg, runtimes = [], uiConfig = defaultUiConfig(), version = '' }) {
  const availability = {
    browser: Boolean(cfg?.browserEnabled),
    planner: Boolean(cfg?.plannerUrl),
    monitor: cfg?.monitorEnabled !== false,
  };
  const cfgNorm = normalizeUiConfig(uiConfig);
  return {
    platform: {
      name: 'MambaBot',
      version,
      description: '自托管多端自适应 AI 工作台，支持多 AI 服务切换、分支对话、文件阅读、终端、云端浏览器接管、定时任务、待办清单与对话式界面定制。',
    },
    serverFeatures: availability,
    presets: Object.values(PRESET_META),
    modules: MODULE_DEFS.map((m) => ({
      id: m.id,
      title: m.title,
      category: m.category,
      description: m.description,
      serverAvailable: m.requires ? availability[m.requires] : true,
      enabled: Boolean(cfgNorm.modules[m.id]),
    })),
    coreCapabilities: [
      { id: 'multi-runtime', title: '多 AI 服务与跨电脑运行', description: '可按对话或定时任务独立固定 Claude / Codex / Antigravity 及远程电脑 CLI，互不干扰' },
      { id: 'branches', title: '消息树与分支编辑', description: '支持编辑任意历史消息、重新生成回复、在多条分支间切换与对比' },
      { id: 'reader', title: '内置多格式阅读器', description: '直接在线阅读 PDF、Word、Excel、PPT、CSV、Markdown、代码、Jupyter 笔记本与音视频' },
      { id: 'steer', title: '流式追加与即时打断', description: 'AI 工作时可排队补充要求、快进打断立即发送，或开启旁路提问 (/btw)' },
      { id: 'conversational-ui', title: '对话式自定义界面', description: '随时用自然语言让 AI 切换极简/标准/专业模式、开关任意模块、调整右上角按钮风格与阅读宽度，实时生效无需刷新' },
      { id: 'self-evolving-ux', title: '本机行为洞察与主动优化', description: '在本机零隐私泄露地记录界面交互频次与摩擦信号，定期由 AI 主动提出个性化界面优化与功能发现建议' },
      { id: 'collaborative-memory', title: '跨端去中心化共享记忆与定时蒸馏', description: '定时自动蒸馏近期对话与用户高频提问，并通过内容寻址 Markdown 卡片与可插拔 MCP/Sync 协议在多电脑与 Claude/Codex/Antigravity 间共享协作记忆，全部开关可自由控制' },
    ],
    runtimes: runtimes.map((r) => ({ id: r.id, name: r.name, provider: r.provider, available: r.available })),
    uiConfig: cfgNorm,
    options: {
      presets: UI_PRESET_IDS,
      topbarStyles: TOPBAR_STYLES,
      topbarTools: TOPBAR_TOOLS,
      densities: DENSITIES,
      chatWidths: CHAT_WIDTHS,
      centerLayouts: CENTER_LAYOUTS,
      centerTabs: CENTER_TABS,
    },
  };
}

/* ---------------- MCP tools for conversational UI customization ---------------- */

export const UI_TOOLS = [
  {
    name: 'get_platform_capabilities',
    description: '查询 MambaBot 平台当前服务器已启用的真实功能清单、可选界面预设（simple 极简对话 / standard 标准工作台 / pro 专业极客）、全部可开关模块及当前界面配置。用户询问“平台有什么功能”“能怎么自定义界面”时优先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_ui_config',
    description: '读取用户当前的 MambaBot 界面布局与功能模块配置（预设、右上角工具栏折叠/图标/文字风格、模块开关、密度、对话宽度、侧边栏与输入栏显示项等）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'update_ui_config',
    description: '按用户意愿修改 MambaBot 界面布局与功能开关（只传需要改动的字段），修改后立即保存并实时推送到已打开的网页生效（无需刷新）。可先选 preset（simple/standard/pro）再叠加局部微调，也可单独开关任意模块（如关闭 todos/daily/terminal/browser/side/tasks/monitor，或把 topbar.style 设为 collapsed/icons/labeled、把常用工具 pin 到右上角、调整 chat.width / density 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        preset: { type: 'string', enum: UI_PRESET_IDS, description: '一键应用预设：simple=极简对话，standard=标准工作台，pro=专业极客' },
        density: { type: 'string', enum: DENSITIES, description: '界面密度：compact 紧凑 / comfortable 舒适 / spacious 宽松' },
        topbar: {
          type: 'object',
          properties: {
            style: { type: 'string', enum: TOPBAR_STYLES, description: '右上角工具栏风格：collapsed 折叠成一个按钮 / icons 纯图标悬停显字 / labeled 图标+文字' },
            pinned: { type: 'array', items: { type: 'string', enum: TOPBAR_TOOLS }, description: '常驻右上角的面板 id（files/terminal/browser/side）' },
          },
          additionalProperties: false,
        },
        modules: {
          type: 'object',
          description: '按模块开关显示与入口（true 开启 / false 隐藏）',
          properties: Object.fromEntries(MODULE_IDS.map((id) => [id, { type: 'boolean' }])),
          additionalProperties: false,
        },
        center: {
          type: 'object',
          properties: {
            layout: { type: 'string', enum: CENTER_LAYOUTS, description: '工作台布局：auto 按设备自动 / wide 桌面双栏 / compact 单手紧凑' },
            defaultTab: { type: 'string', enum: CENTER_TABS, description: '默认打开的标签：auto / daily / todos' },
            order: { type: 'array', items: { type: 'string', enum: CENTER_ORDER_IDS }, description: '工作台模块顺序' },
          },
          additionalProperties: false,
        },
        sidebar: {
          type: 'object',
          properties: {
            defaultCollapsed: { type: 'boolean', description: '桌面端默认收起侧边栏' },
            showProjects: { type: 'boolean', description: '显示侧边栏项目分组' },
            showSearch: { type: 'boolean', description: '显示侧边栏搜索框' },
          },
          additionalProperties: false,
        },
        composer: {
          type: 'object',
          properties: {
            showPermChip: { type: 'boolean', description: '输入栏显示权限模式徽章' },
            showModelLabel: { type: 'boolean', description: '输入栏显示当前模型与推理强度' },
            showHint: { oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['auto'] }], description: '输入框下方快捷键提示：auto(随成熟度自动退隐) / true / false' },
            showStarters: { oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['auto'] }], description: '新对话空白页引导胶囊：auto(随成熟度自动退隐) / true / false' },
          },
          additionalProperties: false,
        },
        guidance: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: GUIDANCE_MODES, description: '引导退隐策略：auto 自动随使用周期退隐 / always 始终显示引导 / quiet 始终极简无打扰' },
            stageOverride: { oneOf: [{ type: 'null' }, { type: 'string', enum: LIFECYCLE_STAGES }], description: '可选：手动锁定成熟度阶段（onboarding/familiar/veteran 或 null 自动）' },
          },
          additionalProperties: false,
        },
        chat: {
          type: 'object',
          properties: {
            width: { type: 'string', enum: CHAT_WIDTHS, description: '对话阅读宽度：narrow / normal / wide / full' },
            showTimestamps: { type: 'boolean', description: '显示消息时间戳' },
            showModelBadge: { type: 'boolean', description: '回复下方显示模型角标' },
            showToolDetails: { type: 'boolean', description: '显示工具调用步骤折叠区' },
          },
          additionalProperties: false,
        },
        telemetry: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: '是否在本机记录零 PII 界面交互行为用于 AI 优化建议' },
            proactiveDays: { type: 'integer', enum: PROACTIVE_DAYS_OPTIONS, description: '主动提醒优化周期（天）：0=仅手动，1/3/7/14' },
          },
          additionalProperties: false,
        },
        memory: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: '是否开启共享协作记忆与对话蒸馏中心（默认开启）' },
            autoInject: { type: 'boolean', description: '是否在每次对话自动注入精炼核心记忆索引' },
            autoDistill: { type: 'boolean', description: '是否定时自动蒸馏近期对话与用户问题' },
            distillDays: { type: 'integer', enum: DISTILL_DAYS_OPTIONS, description: '定时蒸馏周期（天）：0=仅手动，1/3/7/14' },
            shareAcrossAgents: { type: 'boolean', description: '是否在 Claude / Codex / Antigravity 之间自动共享记忆' },
            remoteSync: { type: 'boolean', description: '是否允许外部电脑/CLI 通过可吊销令牌快速插拔接入' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'reset_ui_config',
    description: '将 MambaBot 界面配置恢复为默认（标准工作台），并立即同步到网页端。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export const UI_TOOL_NAMES = new Set(UI_TOOLS.map((t) => t.name));

export async function uiToolCall(adapter, name, args = {}) {
  switch (name) {
    case 'get_platform_capabilities':
      return adapter.capabilities();
    case 'get_ui_config':
      return { uiConfig: adapter.get(), presets: Object.values(PRESET_META) };
    case 'update_ui_config':
      return { uiConfig: await adapter.update(args || {}), appliedLive: true };
    case 'reset_ui_config':
      return { uiConfig: await adapter.reset(), appliedLive: true };
    default:
      throw new Error(`未知工具 ${name}`);
  }
}

/** Coordinates persisted <dataDir>/ui-config.json & local behavior telemetry with live SSE broadcasts. */
export async function createUiAdapter({ cfg, store = null, runtimeList, events, version = '' }) {
  const file = join(cfg.dataDir, 'ui-config.json');
  let current = normalizeUiConfig(await readJson(file, null));
  const behaviorStore = new BehaviorStore(cfg.dataDir);
  await behaviorStore.load();
  const serverFeatures = () => ({ browser: Boolean(cfg.browserEnabled), planner: Boolean(cfg.plannerUrl), monitor: cfg.monitorEnabled !== false });
  const lifecycle = () => behaviorStore.lifecycle({ store, uiConfig: current });
  let writeChain = Promise.resolve();
  const save = (nextUi) => {
    current = nextUi;
    events?.emit('ui', { uiConfig: current, lifecycle: lifecycle() });
    const snapshot = clone(current);
    writeChain = writeChain.catch(() => {}).then(() => writeJsonAtomic(file, snapshot));
    return writeChain.then(() => snapshot);
  };
  const behavior = {
    ingest: async (batch) => {
      if (current.telemetry?.enabled === false) return 0;
      const n = await behaviorStore.ingest(batch);
      if (n > 0) events?.emit('lifecycle', { lifecycle: lifecycle() });
      return n;
    },
    insights: () => ({ ...behaviorStore.insights({ uiConfig: current, serverFeatures: serverFeatures() }), lifecycle: lifecycle() }),
    acknowledge: async (args) => {
      const st = await behaviorStore.acknowledge(args);
      events?.emit('behavior', { insights: behaviorStore.insights({ uiConfig: current, serverFeatures: serverFeatures() }) });
      return st;
    },
    clear: async () => {
      await behaviorStore.clear();
      events?.emit('behavior', { insights: behaviorStore.insights({ uiConfig: current, serverFeatures: serverFeatures() }) });
    },
  };
  return {
    get: () => clone(current),
    lifecycle,
    update: (patch) => { behaviorStore.recordCustomizedUi(); return save(mergeUiConfig(current, patch)); },
    reset: () => save(defaultUiConfig()),
    resetGuidance: async () => {
      await behaviorStore.resetGuidance();
      return save(mergeUiConfig(current, { guidance: { mode: 'auto', stageOverride: 'onboarding' }, composer: { showHint: 'auto', showStarters: 'auto' } }));
    },
    capabilities: () => ({ ...buildPlatformCapabilities({ cfg, runtimes: runtimeList(), uiConfig: current, version }), lifecycle: lifecycle() }),
    behavior,
  };
}
