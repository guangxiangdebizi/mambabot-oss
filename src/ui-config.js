// Declarative UI configuration schema, presets, platform capability manifest,
// persistent versioned Undo history, and live SSE synchronization.
import crypto from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { BehaviorStore } from './behavior.js';
import { DISTILL_DAYS_OPTIONS } from './memory-hub.js';
import { GUIDANCE_MODES, LIFECYCLE_STAGES } from './lifecycle.js';
import {
  CONDITION_FACTS, DEFAULT_LAYOUTS, SLOT_DEFS, SURFACE_IDS, WIDGET_DEFS, WIDGET_IDS,
  applyLayoutOps, assertLayoutInvariants, bridgeLegacyToLayout, diffLayoutSlots,
  effectiveSlotsSummary, normalizeLayout, syncLegacyProjections,
} from './ui-layout-schema.js';
import { rollOutWidgets } from './widget-rollout.js';
import { LAYOUT_VERSION, migrateLayout } from './ui-layout-migrate.js';

export const UI_PRESET_IDS = ['simple', 'standard', 'pro'];
export const PROACTIVE_DAYS_OPTIONS = [0, 1, 3, 7, 14];
export const TOPBAR_STYLES = ['collapsed', 'icons', 'labeled'];
export const TOPBAR_TOOLS = ['files', 'terminal', 'browser', 'side'];
export const DENSITIES = ['compact', 'comfortable', 'spacious'];
export const CHAT_WIDTHS = ['narrow', 'normal', 'wide', 'full'];
export const CENTER_LAYOUTS = ['auto', 'wide', 'compact'];
export const CENTER_TABS = ['auto', 'daily', 'todos'];
export const CENTER_ORDER_IDS = ['daily', 'todos', 'memory', 'tasks', 'monitor'];
export const PROJECT_CHAT_LIMIT_OPTIONS = [3, 5, 10, 0];

const MAX_HISTORY = 30;

export const MODULE_DEFS = [
  { id: 'files', title: '文件与阅读器', category: 'workspace', description: '浏览项目与远程目录，在线阅读 PDF、Office、代码与音视频' },
  { id: 'terminal', title: '终端面板', category: 'workspace', description: '交互式终端并实时查看 AI 执行过的命令与输出' },
  { id: 'browser', title: '云端浏览器', category: 'workspace', requires: 'browser', description: '实时观看并接管服务器真实浏览器完成扫码或验证' },
  { id: 'side', title: '旁路提问 (/btw)', category: 'workspace', description: '回复进行中随时右侧插话提问，不打断主线任务' },
  { id: 'daily', title: '每日任务', category: 'center', requires: 'planner', description: '按时间块规划今日任务、逐项打卡与记录备注' },
  { id: 'todos', title: '待办清单', category: 'center', description: '永不过期的长期 Todo List，支持拖拽排序与 AI 联动' },
  { id: 'memory', title: '共享记忆与蒸馏', category: 'center', description: '跨电脑与多 AI 厂商共享协作记忆并定时自动蒸馏' },
  { id: 'tasks', title: '定时任务', category: 'center', description: '按日程自动执行周期或单次 AI 任务并记录运行历史' },
  { id: 'monitor', title: '设备监控', category: 'center', requires: 'monitor', description: '监控本机与多台 SSH 电脑在线状态及运行中 AI 进程' },
];
export const MODULE_IDS = MODULE_DEFS.map((m) => m.id);

export const PRESET_META = {
  simple: { id: 'simple', name: '极简对话', summary: '只留干净对话与文档阅读，隐藏进阶工作台与多面板。' },
  standard: { id: 'standard', name: '标准', summary: '默认人体工学布局：开启完整能力，顶栏折叠、输入栏清爽无误触。' },
  pro: { id: 'pro', name: '专业极客', summary: '高密度宽屏工作台：桌面顶栏纯图标常驻、输入栏直出权限与上下文环。' },
};

const DEFAULT_MEMORY_CFG = {
  enabled: true, autoInject: true, autoDistill: true, distillDays: 3, shareAcrossAgents: true, remoteSync: true, wikiGraph: true,
};
const DEFAULT_GUIDANCE_CFG = { mode: 'auto', stageOverride: null };

export const UI_PRESETS = {
  simple: {
    preset: 'simple',
    density: 'comfortable',
    topbar: { style: 'collapsed', pinned: [] },
    modules: { files: true, terminal: false, browser: false, side: false, daily: false, todos: false, memory: false, tasks: false, monitor: false },
    center: { layout: 'auto', defaultTab: 'auto', order: [] },
    sidebar: { defaultCollapsed: false, showProjects: false, showSearch: true, projectChatLimit: 5, groupScheduled: true },
    composer: { showPermChip: false, showModelLabel: false, showHint: 'auto', showStarters: 'auto' },
    chat: { width: 'normal', showTimestamps: false, showModelBadge: false, showToolDetails: false },
    layout: structuredClone(DEFAULT_LAYOUTS.simple),
    guidance: { ...DEFAULT_GUIDANCE_CFG },
    telemetry: { enabled: true, proactiveDays: 3 },
    memory: { ...DEFAULT_MEMORY_CFG },
  },
  standard: {
    preset: 'standard',
    density: 'comfortable',
    topbar: { style: 'collapsed', pinned: [] },
    modules: { files: true, terminal: true, browser: true, side: true, daily: true, todos: true, memory: true, tasks: true, monitor: true },
    center: { layout: 'auto', defaultTab: 'auto', order: [] },
    sidebar: { defaultCollapsed: false, showProjects: true, showSearch: true, projectChatLimit: 5, groupScheduled: true },
    composer: { showPermChip: false, showModelLabel: false, showHint: 'auto', showStarters: 'auto' },
    chat: { width: 'normal', showTimestamps: true, showModelBadge: true, showToolDetails: true },
    layout: structuredClone(DEFAULT_LAYOUTS.standard),
    guidance: { ...DEFAULT_GUIDANCE_CFG },
    telemetry: { enabled: true, proactiveDays: 3 },
    memory: { ...DEFAULT_MEMORY_CFG },
  },
  pro: {
    preset: 'pro',
    density: 'compact',
    topbar: { style: 'icons', pinned: ['files', 'terminal', 'browser', 'side'] },
    modules: { files: true, terminal: true, browser: true, side: true, daily: true, todos: true, memory: true, tasks: true, monitor: true },
    center: { layout: 'wide', defaultTab: 'auto', order: [] },
    sidebar: { defaultCollapsed: false, showProjects: true, showSearch: true, projectChatLimit: 5, groupScheduled: true },
    composer: { showPermChip: true, showModelLabel: false, showHint: 'auto', showStarters: 'auto' },
    chat: { width: 'wide', showTimestamps: true, showModelBadge: true, showToolDetails: true },
    layout: structuredClone(DEFAULT_LAYOUTS.pro),
    guidance: { ...DEFAULT_GUIDANCE_CFG },
    telemetry: { enabled: true, proactiveDays: 3 },
    memory: { ...DEFAULT_MEMORY_CFG },
  },
};

export class UiConfigError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    if (extra) this.extra = extra;
  }
}

const clone = (v) => structuredClone(v);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function wrapErr(err) {
  if (err instanceof UiConfigError) return err;
  return new UiConfigError(err.status || 400, err.message, err.extra || null);
}

export function defaultUiConfig() {
  return clone(UI_PRESETS.standard);
}

function detectPreset(cfg) {
  for (const id of UI_PRESET_IDS) {
    const p = UI_PRESETS[id];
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
      if (strict) throw new UiConfigError(400, `${label} 包含不支持的项：${String(item)}`, { code: 'INVALID_ENUM', field: label, allowed });
      continue;
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function cleanEnum(val, allowed, label, strict, fallback) {
  if (typeof val === 'string' && allowed.includes(val)) return val;
  if (strict) throw new UiConfigError(400, `${label} 必须是以下之一：${allowed.join(' / ')}`, { code: 'INVALID_ENUM', field: label, allowed });
  return fallback;
}

function cleanBool(val, label, strict, fallback) {
  if (typeof val === 'boolean') return val;
  if (strict) throw new UiConfigError(400, `${label} 必须是布尔值`);
  return fallback;
}

function cleanTriState(val, label, strict, fallback) {
  if (val === 'auto' || typeof val === 'boolean') return val;
  if (val === 'on') return true;
  if (val === 'off') return false;
  if (strict) throw new UiConfigError(400, `${label} 必须是 auto、on/true 或 off/false`);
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
      const { guidance, telemetry, memory } = next;
      next = clone(UI_PRESETS[patch.preset]);
      if (guidance) next.guidance = clone(guidance);
      if (telemetry) next.telemetry = clone(telemetry);
      if (memory) next.memory = clone(memory);
    } else if (patch.preset !== 'custom' && strict) {
      throw new UiConfigError(400, `预设必须是 ${UI_PRESET_IDS.join(' / ')} 之一`, { code: 'INVALID_ENUM', allowed: UI_PRESET_IDS });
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
          if (strict) throw new UiConfigError(400, `不支持的模块：${k}`, { code: 'UNKNOWN_MODULE', allowedModules: MODULE_IDS });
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
      for (const k of ['defaultCollapsed', 'showProjects', 'showSearch', 'groupScheduled']) {
        if (patch.sidebar[k] !== undefined) next.sidebar[k] = cleanBool(patch.sidebar[k], `sidebar.${k}`, strict, next.sidebar[k]);
      }
      if (patch.sidebar.projectChatLimit !== undefined) {
        const n = Number(patch.sidebar.projectChatLimit);
        if (Number.isInteger(n) && PROJECT_CHAT_LIMIT_OPTIONS.includes(n)) next.sidebar.projectChatLimit = n;
        else if (strict) throw new UiConfigError(400, `sidebar.projectChatLimit 必须是 ${PROJECT_CHAT_LIMIT_OPTIONS.join(' / ')} 之一`);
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
        if (patch.guidance.stageOverride === null || patch.guidance.stageOverride === '' || patch.guidance.stageOverride === 'auto') next.guidance.stageOverride = null;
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
      if (patch.telemetry.enabled !== undefined) next.telemetry.enabled = cleanBool(patch.telemetry.enabled, 'telemetry.enabled', strict, next.telemetry.enabled);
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
      for (const k of ['enabled', 'autoInject', 'autoDistill', 'shareAcrossAgents', 'remoteSync', 'wikiGraph']) {
        if (patch.memory[k] !== undefined) next.memory[k] = cleanBool(patch.memory[k], `memory.${k}`, strict, next.memory[k]);
      }
      if (patch.memory.distillDays !== undefined) {
        const d = Number(patch.memory.distillDays);
        if (Number.isInteger(d) && DISTILL_DAYS_OPTIONS.includes(d)) next.memory.distillDays = d;
        else if (strict) throw new UiConfigError(400, `memory.distillDays 必须是 ${DISTILL_DAYS_OPTIONS.join(' / ')} 之一`);
      }
    }
  }

  try {
    if (patch.layout !== undefined) next.layout = normalizeLayout(patch.layout, next.layout, { strict });
    else bridgeLegacyToLayout(next, patch);
    assertLayoutInvariants(next.layout, { strict });
  } catch (err) {
    throw wrapErr(err);
  }
  syncLegacyProjections(next);
  next.preset = detectPreset(next);
  return next;
}

export function normalizeUiConfig(raw) {
  return applyPatch(defaultUiConfig(), raw || {}, { strict: false });
}

export function mergeUiConfig(current, patch) {
  return applyPatch(normalizeUiConfig(current), patch, { strict: true });
}

export function buildPlatformCapabilities({ cfg, runtimes = [], uiConfig = defaultUiConfig(), version = '' }) {
  const availability = {
    browser: Boolean(cfg?.browserEnabled),
    planner: Boolean(cfg?.plannerUrl) || cfg?.localPlanner !== false,
    monitor: cfg?.monitorEnabled !== false,
  };
  const cfgNorm = normalizeUiConfig(uiConfig);
  return {
    platform: {
      name: 'MambaBot',
      version,
      description: '自托管多端自适应 AI 工作台，支持多 AI 服务切换、分支对话、可插拔界面布局与 AI 毫秒级实时界面定制。',
    },
    serverFeatures: availability,
    presets: Object.values(PRESET_META),
    slots: SLOT_DEFS,
    widgets: WIDGET_DEFS.map((w) => ({
      id: w.id, label: w.label, short: w.short, icon: w.icon, category: w.category,
      displayKind: w.displayKind, allowedSlots: w.allowedSlots,
      ...(w.module ? { module: w.module } : {}),
      ...(w.requires ? { requires: w.requires } : {}),
      ...(w.supportsRule ? { supportsRule: true, defaultWhen: w.defaultWhen, defaultConditions: w.defaultConditions } : {}),
    })),
    conditionFacts: CONDITION_FACTS,
    effectiveSlots: effectiveSlotsSummary(cfgNorm.layout),
    modules: MODULE_DEFS.map((m) => ({
      id: m.id, title: m.title, category: m.category, description: m.description,
      serverAvailable: m.requires ? availability[m.requires] : true,
      enabled: Boolean(cfgNorm.modules[m.id]),
    })),
    coreCapabilities: [
      { id: 'multi-runtime', title: '多 AI 服务与跨电脑运行', description: '可按对话或定时任务独立固定 Claude / Codex / Antigravity 及远程电脑 CLI' },
      { id: 'pluggable-ui', title: '全界面可插拔槽位与 AI 实时定制', description: `${WIDGET_IDS.length} 个控件可在输入栏、+ 菜单、顶栏与折叠菜单间按桌面/手机独立移动排序，AI 经 MCP 毫秒级同步并支持 30 步撤销` },
      { id: 'reader', title: '内置多格式阅读器与交互沙箱', description: '直接在线阅读 PDF、Office、CSV/表格、代码、HTML 沙箱与音视频' },
      { id: 'collaborative-memory', title: '跨端去中心化共享记忆与定时蒸馏', description: '跨设备与多 AI 厂商共享协作记忆，支持历史回滚与冲突解决' },
    ],
    runtimes: runtimes.map((r) => ({ id: r.id, name: r.name, provider: r.provider, available: r.available })),
    uiConfig: cfgNorm,
    options: {
      presets: UI_PRESET_IDS, surfaces: SURFACE_IDS, slots: SLOT_DEFS.map((s) => s.id),
      topbarStyles: TOPBAR_STYLES, topbarTools: TOPBAR_TOOLS, densities: DENSITIES,
      chatWidths: CHAT_WIDTHS, centerLayouts: CENTER_LAYOUTS, centerTabs: CENTER_TABS,
      projectChatLimits: PROJECT_CHAT_LIMIT_OPTIONS,
    },
  };
}

/** Coordinates persisted ui-config.json (versioned v2 envelope), 30-step undo history & live SSE. */
export async function createUiAdapter({ cfg, store = null, runtimeList, events, version = '' }) {
  const file = join(cfg.dataDir, 'ui-config.json');
  const historyFile = join(cfg.dataDir, 'ui-config-history.json');
  const rawDisk = await readJson(file, null);
  const isV2 = isObj(rawDisk) && rawDisk.schemaVersion === 2 && isObj(rawDisk.config);
  let epoch = (isV2 && typeof rawDisk.epoch === 'string' && rawDisk.epoch) || crypto.randomBytes(6).toString('hex');
  let rev = isV2 && Number.isInteger(rawDisk.rev) && rawDisk.rev >= 1 ? rawDisk.rev : 1;
  let lastMutation = isV2 ? { actor: rawDisk.updatedBy || 'system', reason: rawDisk.lastReason || '' } : null;
  const rawCfg = isV2 ? rawDisk.config : rawDisk;
  let current = normalizeUiConfig(rawCfg);
  // Files saved before v0.23 get their duplicate entries removed once (ui-layout-migrate.js)
  // before rolling out widgets added in later versions.
  const migrated = rawDisk && !(isV2 && rawDisk.layoutVersion >= LAYOUT_VERSION)
    ? migrateLayout(current.layout, rawCfg?.preset) : null;
  const recordedWidgets = isV2 ? rawDisk.widgets : null;
  if (!migrated?.changed) {
    const rolled = rollOutWidgets(current.layout, rawCfg?.preset, recordedWidgets);
    if (rolled) current = normalizeUiConfig({ ...current, layout: rolled });
  }
  const rawHist = await readJson(historyFile, []);
  let historyList = Array.isArray(rawHist) ? rawHist.slice(-MAX_HISTORY) : [];

  const behaviorStore = new BehaviorStore(cfg.dataDir);
  await behaviorStore.load();
  const serverFeatures = () => ({ browser: Boolean(cfg.browserEnabled), planner: Boolean(cfg.plannerUrl) || cfg.localPlanner !== false, monitor: cfg.monitorEnabled !== false });
  const lifecycle = () => behaviorStore.lifecycle({ store, uiConfig: current });
  let writeChain = Promise.resolve();
  let lastBehaviorPushAt = 0;
  const behaviorSnapshot = () => ({ ...behaviorStore.insights({ uiConfig: current, serverFeatures: serverFeatures() }), lifecycle: lifecycle() });
  const behaviorSig = (ins) => `${ins.shouldPrompt}:${ins.suggestions.slice(0, 3).map((s) => `${s.id}@${s.confidence}`).join(',')}`;
  let lastBehaviorSig = behaviorSig(behaviorSnapshot());
  const maybePushBehavior = (force = false) => {
    const ins = behaviorSnapshot();
    const sig = behaviorSig(ins);
    const now = Date.now();
    if (force || (sig !== lastBehaviorSig && now - lastBehaviorPushAt >= 10_000) || (ins.shouldPrompt && now - lastBehaviorPushAt >= 60_000)) {
      lastBehaviorSig = sig;
      lastBehaviorPushAt = now;
      events?.emit('behavior', { insights: ins });
    }
    return ins;
  };

  const meta = () => ({ epoch, rev, canUndo: historyList.length > 0, undoDepth: historyList.length });
  const checkRev = (expectedRev) => {
    if (expectedRev !== undefined && expectedRev !== null && Number(expectedRev) !== rev) {
      throw new UiConfigError(409, `配置版本冲突：期望 rev=${expectedRev}，当前为 rev=${rev}`, {
        code: 'REV_CONFLICT', expectedRev: Number(expectedRev), currentRev: rev, lastMutation,
      });
    }
  };

  const commit = (nextUi, { actor = 'owner', reason = '', affectedSurfaces = [...SURFACE_IDS], diffSlots = [], clientMutationId = null, recordHistory = true } = {}) => {
    const prevRev = rev;
    const prevConfig = clone(current);
    const shortReason = String(reason || '').trim().slice(0, 60);
    if (recordHistory && !sameJson(prevConfig, nextUi)) {
      historyList.push({
        rev: prevRev, at: new Date().toISOString(), actor, reason: shortReason,
        affectedSurfaces, diffSlots, config: prevConfig,
      });
      if (historyList.length > MAX_HISTORY) historyList = historyList.slice(-MAX_HISTORY);
    }
    current = nextUi;
    rev += 1;
    lastMutation = { actor, reason: shortReason };
    const snapshot = clone(current);
    const envelope = {
      schemaVersion: 2, layoutVersion: LAYOUT_VERSION, epoch, rev, updatedAt: new Date().toISOString(),
      updatedBy: actor, lastReason: shortReason, config: snapshot, widgets: WIDGET_IDS,
    };
    const histSnap = clone(historyList);
    events?.emit('ui', {
      uiConfig: snapshot, ...meta(), prevRev, lifecycle: lifecycle(), init: false,
      mutation: { actor, reason: shortReason, affectedSurfaces, diffSlots, prevRev, clientMutationId },
    });
    writeChain = writeChain.catch(() => {}).then(async () => {
      await writeJsonAtomic(file, envelope);
      await writeJsonAtomic(historyFile, histSnap);
    });
    if (recordHistory) {
      behaviorStore.onUiMutation({ kind: 'update', rev });
      maybePushBehavior(false);
    }
    return writeChain.then(() => ({ snapshot, prevRev }));
  };

  const behavior = {
    ingest: async (batch) => {
      if (current.telemetry?.enabled === false) return 0;
      const n = await behaviorStore.ingest(batch);
      if (n > 0) {
        events?.emit('lifecycle', { lifecycle: lifecycle() });
        maybePushBehavior(false);
      }
      return n;
    },
    insights: behaviorSnapshot,
    events: () => behaviorStore.events,
    acknowledge: async (args) => {
      const st = await behaviorStore.acknowledge(args);
      maybePushBehavior(true);
      return st;
    },
    clear: async () => {
      await behaviorStore.clear();
      maybePushBehavior(true);
    },
  };

  if (migrated?.changed) {
    const next = clone(current);
    next.layout = rollOutWidgets(migrated.layout, rawCfg?.preset, recordedWidgets) || migrated.layout;
    syncLegacyProjections(next);
    next.preset = detectPreset(next);
    await commit(next, { actor: 'system', reason: '去掉布局里的重复入口' });
  }

  return {
    get: () => clone(current),
    meta,
    lifecycle,
    history: (limit = 30) => historyList.slice(-Math.max(1, Math.min(MAX_HISTORY, Number(limit) || 30))).reverse()
      .map(({ rev: r, at, actor, reason, affectedSurfaces, diffSlots }) => ({ rev: r, at, actor, reason, affectedSurfaces, diffSlots })),
    update: async (patch, opts = {}) => {
      checkRev(opts.expectedRev);
      const next = mergeUiConfig(current, patch);
      const diffSlots = diffLayoutSlots(current.layout, next.layout);
      behaviorStore.recordCustomizedUi();
      const { snapshot } = await commit(next, { ...opts, diffSlots });
      return snapshot;
    },
    updateWithMeta: async (patch, { actor = 'ai', reason = '', expectedRev, dryRun = false, clientMutationId = null } = {}) => {
      checkRev(expectedRev);
      const next = mergeUiConfig(current, patch);
      const diffSlots = diffLayoutSlots(current.layout, next.layout);
      if (dryRun) {
        return { ok: true, appliedLive: false, dryRun: true, ...meta(), uiConfig: next, effectiveSlots: effectiveSlotsSummary(next.layout), diffSlots };
      }
      behaviorStore.recordCustomizedUi();
      const { snapshot, prevRev } = await commit(next, { actor, reason: reason || '已更新界面配置', diffSlots, clientMutationId });
      return { ok: true, appliedLive: true, dryRun: false, ...meta(), prevRev, actor, reason: reason || '已更新界面配置', uiConfig: snapshot, effectiveSlots: effectiveSlotsSummary(snapshot.layout), diffSlots };
    },
    editLayout: async (params = {}, { actor = 'owner', clientMutationId = null } = {}) => {
      checkRev(params.expectedRev);
      let res;
      try {
        res = applyLayoutOps(current, {
          ops: params.ops, surface: params.surface || 'both',
          autoEnableModule: params.autoEnableModule !== false, serverFeatures: serverFeatures(),
        });
      } catch (err) {
        throw wrapErr(err);
      }
      res.nextConfig.preset = detectPreset(res.nextConfig);
      if (params.dryRun) {
        return {
          ok: true, appliedLive: false, dryRun: true, ...meta(),
          affectedSurfaces: res.affectedSurfaces, diff: res.diff, warnings: res.warnings,
          effectiveSlots: effectiveSlotsSummary(res.nextConfig.layout), uiConfig: res.nextConfig,
        };
      }
      behaviorStore.recordCustomizedUi();
      const reason = String(params.reason || (actor === 'ai' ? 'AI 已调整界面布局' : '已调整界面布局')).trim().slice(0, 60);
      const { snapshot, prevRev } = await commit(res.nextConfig, {
        actor, reason, affectedSurfaces: res.affectedSurfaces, diffSlots: res.diffSlots, clientMutationId,
      });
      return {
        ok: true, appliedLive: true, dryRun: false, ...meta(), prevRev, actor, reason,
        affectedSurfaces: res.affectedSurfaces, diff: res.diff, warnings: res.warnings,
        effectiveSlots: effectiveSlotsSummary(snapshot.layout), uiConfig: snapshot,
      };
    },
    undo: async ({ steps = 1, targetRev = null, reason = '' } = {}, { actor = 'owner', clientMutationId = null } = {}) => {
      if (!historyList.length) {
        throw new UiConfigError(400, '当前没有可撤销的界面变更记录', { code: 'NOTHING_TO_UNDO' });
      }
      let idx = historyList.length - Math.max(1, Math.min(historyList.length, Number(steps) || 1));
      if (targetRev !== null && targetRev !== undefined) {
        const hit = historyList.findIndex((h) => h.rev === Number(targetRev));
        if (hit < 0) throw new UiConfigError(404, `找不到可回滚的历史版本 rev=${targetRev}`, { code: 'REV_NOT_FOUND', targetRev });
        idx = hit;
      }
      const target = historyList[idx];
      const restored = normalizeUiConfig(target.config);
      const diffSlots = diffLayoutSlots(current.layout, restored.layout);
      historyList = historyList.slice(0, idx);
      const label = reason || `已撤销至版本 #${target.rev}`;
      behaviorStore.onUiMutation({ kind: 'undo', rev });
      const { snapshot, prevRev } = await commit(restored, { actor, reason: label, diffSlots, clientMutationId, recordHistory: false });
      maybePushBehavior(true);
      return { ok: true, appliedLive: true, ...meta(), prevRev, restoredRev: target.rev, reason: label, uiConfig: snapshot, effectiveSlots: effectiveSlotsSummary(snapshot.layout) };
    },
    reset: async (params = {}, { actor = 'owner', clientMutationId = null } = {}) => {
      const scope = params?.scope || 'all';
      const next = scope === 'all' ? defaultUiConfig() : clone(current);
      if (scope === 'layout') {
        next.layout = clone(DEFAULT_LAYOUTS[next.preset] || DEFAULT_LAYOUTS.standard);
        syncLegacyProjections(next);
        next.preset = detectPreset(next);
      } else if (SURFACE_IDS.includes(scope)) {
        next.layout[scope] = clone((DEFAULT_LAYOUTS[next.preset] || DEFAULT_LAYOUTS.standard)[scope]);
        syncLegacyProjections(next);
        next.preset = detectPreset(next);
      }
      const diffSlots = diffLayoutSlots(current.layout, next.layout);
      const reason = String(params?.reason || (scope === 'all' ? '已恢复默认界面配置' : `已恢复${scope === 'touch' ? '手机端' : scope === 'desktop' ? '桌面端' : ''}默认布局`));
      behaviorStore.onUiMutation({ kind: 'reset', rev });
      const { snapshot, prevRev } = await commit(next, { actor, reason, diffSlots, clientMutationId });
      maybePushBehavior(true);
      return scope === 'all' && !params?.scope && actor === 'owner'
        ? snapshot
        : { ok: true, appliedLive: true, ...meta(), prevRev, scope, reason, uiConfig: snapshot, effectiveSlots: effectiveSlotsSummary(snapshot.layout) };
    },
    resetGuidance: async () => {
      await behaviorStore.resetGuidance();
      const next = mergeUiConfig(current, { guidance: { mode: 'auto', stageOverride: 'onboarding' }, composer: { showHint: 'auto', showStarters: 'auto' } });
      const { snapshot } = await commit(next, { actor: 'owner', reason: '已重置新手引导' });
      return snapshot;
    },
    capabilities: () => ({ ...buildPlatformCapabilities({ cfg, runtimes: runtimeList(), uiConfig: current, version }), ...meta(), lifecycle: lifecycle() }),
    behavior,
  };
}
