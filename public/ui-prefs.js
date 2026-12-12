// Client-side declarative UI preferences, lifecycle maturity state, live SSE sync (/api/events),
// and minimalist topbar workspace controller. Drives data-* attributes on <html> so every surface
// updates reactively from one source of truth with zero FOUC.
import { openLive } from './live.js';
import { icon } from './icons.js';
import { el } from './dom.js';

export const PRESET_LIST = [
  { id: 'simple', name: '极简对话', desc: '只留干净聊天与文档阅读，隐藏进阶工作台' },
  { id: 'standard', name: '标准工作台', desc: '默认人体工学：右上角折叠为一颗按钮，能力齐全' },
  { id: 'pro', name: '专业极客', desc: '高密度宽屏 + 右上角纯图标快切' },
];

export const TOPBAR_TOOL_META = [
  { id: 'files', btn: 'files-btn', dot: null, icon: 'folder', label: '文件与阅读器', short: '文件' },
  { id: 'terminal', btn: 'term-btn', dot: 'term-dot', icon: 'terminal', label: '终端', short: '终端' },
  { id: 'browser', btn: 'browser-btn', dot: 'browser-dot', icon: 'globe', label: '云端浏览器', short: '浏览器' },
  { id: 'side', btn: 'side-btn', dot: 'side-dot', icon: 'question', label: '旁路提问', short: '提问' },
];

export const MODULE_CATALOG = [
  { id: 'files', title: '文件与阅读器', group: 'workspace', desc: '浏览项目与远程目录，在线阅读 PDF/Word/Excel/代码' },
  { id: 'terminal', title: '终端面板', group: 'workspace', desc: '运行命令行并查看 AI 执行过的命令输出' },
  { id: 'browser', title: '云端浏览器', group: 'workspace', requires: 'browser', desc: '实时观看与接管服务器浏览器（扫码/验证）' },
  { id: 'side', title: '旁路提问', group: 'workspace', desc: '回复进行中随时插话提问（/btw），不打断主线' },
  { id: 'daily', title: '每日任务', group: 'center', requires: 'planner', desc: '今日时间块计划、逐项打卡与备注' },
  { id: 'todos', title: '待办清单', group: 'center', desc: '永不过期的长期 Todo List，AI 也能帮你记' },
  { id: 'memory', title: '共享记忆与蒸馏', group: 'center', desc: '跨电脑与多 AI 厂商共享协作记忆，定期自动蒸馏近期对话与提问' },
  { id: 'tasks', title: '定时任务', group: 'center', desc: '按日程自动触发 AI 任务，各自固定服务与模型' },
  { id: 'monitor', title: '设备监控', group: 'center', requires: 'monitor', desc: '查看多台电脑在线状态和运行中的 AI 进程' },
];

const DEFAULT_UI = {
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
  guidance: { mode: 'auto', stageOverride: null },
  telemetry: { enabled: true, proactiveDays: 3 },
  memory: { enabled: true, autoInject: true, autoDistill: true, distillDays: 3, shareAcrossAgents: true, remoteSync: true },
};

const DEFAULT_LIFECYCLE = {
  inferredStage: 'onboarding',
  effectiveStage: 'onboarding',
  mode: 'auto',
  stageOverride: null,
  reason: '初次上手期，保留清晰的操作与功能引导',
  metrics: { firstSeenAt: null, accountAgeDays: 0, activeDays: 0, totalConversations: 0, totalMessages: 0 },
  milestones: { customizedUi: false, usedSlash: false, steerCount: 0, editCount: 0, clickedStarters: [] },
  effective: {
    showComposerHint: true,
    showEmptyStarters: true,
    showEmptySubtitle: true,
    showSteerHint: true,
    showEditBranchNote: true,
    allowProactiveNudge: false,
    nudgeHighOnly: false,
  },
};

const CACHE_KEY = 'aw.uiConfigCache';
const LIFECYCLE_CACHE_KEY = 'aw.lifecycleCache';
const LEGACY_UC_KEY = 'aw.ucPrefs';
const $ = (id) => document.getElementById(id);

let current = loadCached();
let lifecycle = loadCachedLifecycle();
let serverFeatures = { browser: true, planner: true, monitor: true };
let hooks = {};
let es = null;
let dotObserver = null;
const listeners = new Set();
const lifecycleListeners = new Set();

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object') return structuredClone(base);
  const out = structuredClone(base);
  if (typeof patch.preset === 'string') out.preset = patch.preset;
  if (typeof patch.density === 'string') out.density = patch.density;
  for (const key of ['topbar', 'modules', 'center', 'sidebar', 'composer', 'chat', 'guidance', 'telemetry', 'memory']) {
    if (patch[key] && typeof patch[key] === 'object') Object.assign(out[key], patch[key]);
  }
  return out;
}

function loadCached() {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (raw && typeof raw === 'object') return mergeDeep(DEFAULT_UI, raw);
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_UI);
}

function loadCachedLifecycle() {
  try {
    const raw = JSON.parse(localStorage.getItem(LIFECYCLE_CACHE_KEY) || 'null');
    if (raw && typeof raw === 'object' && raw.effective) return { ...DEFAULT_LIFECYCLE, ...raw };
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_LIFECYCLE);
}

function saveCached(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ }
}

/** Reads legacy localStorage['aw.ucPrefs'] if present so v0.11.0 overrides keep working seamlessly. */
export function readLegacyCenterPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(LEGACY_UC_KEY) || '{}');
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

export function getUiConfig() { return current; }
export function getLifecycle() { return lifecycle; }
export function getServerFeatures() { return serverFeatures; }

export function setServerFeatures(features) {
  if (!features || typeof features !== 'object') return;
  serverFeatures = { ...serverFeatures, ...features };
  applyUiToDom();
}

export function isModuleAvailable(id) {
  const def = MODULE_CATALOG.find((m) => m.id === id);
  if (!def) return true;
  if (def.requires && serverFeatures[def.requires] === false) return false;
  return true;
}

export function isModuleEnabled(id) {
  if (!isModuleAvailable(id)) return false;
  return current.modules?.[id] !== false;
}

export function onUiConfigChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function onLifecycleChange(fn) {
  lifecycleListeners.add(fn);
  return () => lifecycleListeners.delete(fn);
}

function notifyListeners(source) {
  for (const fn of listeners) {
    try { fn(current, source); } catch { /* ignore */ }
  }
}

function notifyLifecycle() {
  for (const fn of lifecycleListeners) {
    try { fn(lifecycle); } catch { /* ignore */ }
  }
}

/** Applies declarative config + lifecycle stage attributes to <html> and syncs topbar. */
export function applyUiToDom() {
  const root = document.documentElement;
  const c = current;
  const eff = lifecycle.effective || DEFAULT_LIFECYCLE.effective;
  root.dataset.uiPreset = c.preset || 'standard';
  root.dataset.uiDensity = c.density || 'comfortable';
  root.dataset.uiWidth = c.chat?.width || 'normal';
  root.dataset.topbarStyle = c.topbar?.style || 'collapsed';
  root.dataset.uiStage = lifecycle.effectiveStage || 'onboarding';
  root.dataset.guidanceMode = c.guidance?.mode || 'auto';
  root.dataset.uiProjects = c.sidebar?.showProjects === false ? 'off' : 'on';
  root.dataset.uiSearch = c.sidebar?.showSearch === false ? 'off' : 'on';
  root.dataset.uiPerm = c.composer?.showPermChip === false ? 'off' : 'on';
  root.dataset.uiModelLabel = c.composer?.showModelLabel === true ? 'on' : 'off';
  root.dataset.uiHint = eff.showComposerHint ? 'on' : 'off';
  root.dataset.uiStarters = eff.showEmptyStarters ? 'on' : 'off';
  root.dataset.uiTimestamps = c.chat?.showTimestamps === false ? 'off' : 'on';
  root.dataset.uiModelBadge = c.chat?.showModelBadge === false ? 'off' : 'on';
  root.dataset.uiTools = c.chat?.showToolDetails === false ? 'off' : 'on';

  for (const m of MODULE_CATALOG) {
    root.dataset[`mod${m.id[0].toUpperCase()}${m.id.slice(1)}`] = isModuleEnabled(m.id) ? 'on' : 'off';
  }
  syncTopbarTools();
  syncWorkspaceDot();
}

export function setLifecycle(next) {
  if (!next || typeof next !== 'object' || !next.effective) return;
  const merged = { ...DEFAULT_LIFECYCLE, ...next };
  const changed = JSON.stringify(merged) !== JSON.stringify(lifecycle);
  lifecycle = merged;
  saveCached(LIFECYCLE_CACHE_KEY, lifecycle);
  applyUiToDom();
  if (changed) notifyLifecycle();
}

export function setUiConfig(next, { source = 'local', quiet = false, lifecycle: nextLc = null } = {}) {
  const normalized = mergeDeep(DEFAULT_UI, next);
  const changed = JSON.stringify(normalized) !== JSON.stringify(current);
  current = normalized;
  saveCached(CACHE_KEY, current);
  if (nextLc) lifecycle = { ...DEFAULT_LIFECYCLE, ...nextLc };
  if (nextLc) saveCached(LIFECYCLE_CACHE_KEY, lifecycle);
  applyUiToDom();
  if (changed) notifyListeners(source);
  if (nextLc) notifyLifecycle();
  if (changed && source === 'sse' && !quiet) hooks.toast?.('界面布局已更新');
}

export async function saveUiPatch(patch, { silent = false } = {}) {
  if (!hooks.api) return current;
  const res = await hooks.api('/api/ui-config', { method: 'PUT', body: patch });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null });
  if (!silent) hooks.toast?.('界面配置已保存');
  return res.uiConfig;
}

export async function resetUiConfig() {
  if (!hooks.api) return current;
  const res = await hooks.api('/api/ui-config/reset', { method: 'POST', body: {} });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null });
  hooks.toast?.('已恢复默认界面布局');
  return res.uiConfig;
}

export async function resetGuidance() {
  if (!hooks.api) return current;
  const res = await hooks.api('/api/ui-config/guidance/reset', { method: 'POST', body: {} });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null });
  hooks.toast?.('已重新开启新手引导提示');
  return res.uiConfig;
}

/* ---------------- topbar workspace controller ---------------- */

function visibleWorkspaceTools() {
  return TOPBAR_TOOL_META.filter((t) => {
    if (!isModuleEnabled(t.id)) return false;
    if (t.id === 'side' && hooks.sideSupported && !hooks.sideSupported()) return false;
    return true;
  });
}

export function syncTopbarTools() {
  const tools = visibleWorkspaceTools();
  const style = current.topbar?.style || 'collapsed';
  const pinnedSet = new Set(Array.isArray(current.topbar?.pinned) ? current.topbar.pinned : []);
  const showAll = style === 'icons' || style === 'labeled';
  let foldedCount = 0;

  for (const t of TOPBAR_TOOL_META) {
    const btn = $(t.btn);
    if (!btn) continue;
    const active = tools.some((x) => x.id === t.id);
    const direct = active && (showAll ? (!pinnedSet.size || pinnedSet.has(t.id)) : pinnedSet.has(t.id));
    btn.dataset.topbarPin = direct ? 'on' : 'off';
    if (style !== 'labeled' && btn.dataset.tip) btn.removeAttribute('title');
    if (active && !direct) foldedCount += 1;
  }

  const wsBtn = $('workspace-btn');
  if (!wsBtn) return;
  wsBtn.hidden = foldedCount === 0;
  let iconName = 'panels';
  if (foldedCount === 1) {
    const only = tools.find((t) => $(t.btn)?.dataset.topbarPin !== 'on');
    if (only) {
      wsBtn.dataset.tip = only.label;
      wsBtn.setAttribute('aria-label', only.label);
      iconName = only.icon;
    }
  } else {
    wsBtn.dataset.tip = '工具面板';
    wsBtn.setAttribute('aria-label', '工具面板');
  }
  if (wsBtn.dataset.wsIcon !== iconName) {
    wsBtn.dataset.wsIcon = iconName;
    wsBtn.querySelector(':scope > svg')?.remove();
    wsBtn.prepend(icon(iconName));
  }
}

export function syncWorkspaceDot() {
  const wsBtn = $('workspace-btn');
  const wsDot = $('workspace-dot');
  if (!wsBtn || !wsDot) return;
  const tools = visibleWorkspaceTools().filter((t) => $(t.btn)?.dataset.topbarPin !== 'on');
  let warn = false;
  let active = false;
  for (const t of tools) {
    const btn = $(t.btn);
    const dot = t.dot ? $(t.dot) : null;
    if (btn?.classList.contains('waiting') || (dot && !dot.hidden && dot.classList.contains('warn'))) warn = true;
    if (dot && !dot.hidden) active = true;
    if (btn?.getAttribute('aria-expanded') === 'true') active = true;
  }
  wsBtn.classList.toggle('waiting', warn);
  wsDot.hidden = !(warn || active);
  wsDot.classList.toggle('warn', warn);
}

function toolStatusTag(t) {
  const btn = $(t.btn);
  const dot = t.dot ? $(t.dot) : null;
  if (btn?.getAttribute('aria-expanded') === 'true') return '已打开';
  if (t.id === 'browser' && btn?.classList.contains('waiting')) return '等待操作';
  if (dot && !dot.hidden) return t.id === 'terminal' ? '运行中' : (t.id === 'side' ? '新回复' : '运行中');
  return '';
}

function openWorkspaceMenu(anchor) {
  const folded = visibleWorkspaceTools().filter((t) => $(t.btn)?.dataset.topbarPin !== 'on');
  if (folded.length === 1) {
    hooks.onWorkspacePick?.(folded[0].id);
    hooks.openPanel?.[folded[0].id]?.();
    return;
  }
  const items = folded.map((t) => {
    const tag = toolStatusTag(t);
    return {
      icon: t.icon,
      label: tag ? `${t.label} · ${tag}` : t.label,
      run: () => { hooks.onWorkspacePick?.(t.id); hooks.openPanel?.[t.id]?.(); },
    };
  });
  items.push({
    icon: 'sliders',
    label: '自定义界面布局…',
    run: () => hooks.openCustomizer?.(),
  });
  hooks.openMenu?.(anchor, items);
}

/* ---------------- live SSE sync (/api/events) ---------------- */

export function startAppEvents() {
  stopAppEvents();
  if (!hooks.isAuthed?.()) return;
  const on = (fn) => (e) => {
    try { fn(JSON.parse(e.data)); } catch { /* ignore */ }
  };
  es = openLive(() => '/api/events', {
    events: {
      ui: on((p) => { if (p?.uiConfig) setUiConfig(p.uiConfig, { source: 'sse', lifecycle: p.lifecycle || null }); }),
      lifecycle: on((p) => { if (p?.lifecycle) setLifecycle(p.lifecycle); }),
      version: on((p) => { if (p?.version) hooks.onVersionEvent?.(p.version); }),
      behavior: on((p) => { if (p?.insights) hooks.onBehaviorEvent?.(p.insights); }),
      memory: on((p) => { if (p) hooks.onMemoryEvent?.(p); }),
      notify: on((p) => { if (p) hooks.onNotifyEvent?.(p); }),
      conv: on((p) => { if (p) hooks.onConvEvent?.(p); }),
      tasks: on((p) => { if (p) hooks.onTasksEvent?.(p); }),
      todos: on((p) => { if (p) hooks.onTodosEvent?.(p); }),
      daily: on((p) => { if (p) hooks.onDailyEvent?.(p); }),
    },
    wanted: () => hooks.isAuthed?.(),
  });
}

export function stopAppEvents() {
  es?.close();
  es = null;
}

/* ---------------- lifecycle-aware empty-state starters ---------------- */

/**
 * Returns consumable onboarding pills only when lifecycle/guidance wants starters shown.
 * Automatically fades clicked starters and omits destructive preset-overwriting actions.
 */
export function buildEmptyStarters() {
  const eff = lifecycle.effective || DEFAULT_LIFECYCLE.effective;
  if (!eff.showEmptyStarters) return null;
  const clicked = new Set(lifecycle.milestones?.clickedStarters || []);
  const forceAll = current.guidance?.mode === 'always' || current.composer?.showStarters === true;

  const hasWorkbench = ['daily', 'todos', 'memory', 'tasks', 'monitor'].some((id) => isModuleEnabled(id));
  const candidates = [
    {
      id: 'discover',
      icon: 'sparkles',
      label: '探索平台功能',
      run: () => hooks.askAi?.('介绍一下 MambaBot 当前有哪些功能，按日常高频和进阶工具帮我整理一下'),
    },
    {
      id: 'customize',
      icon: 'sliders',
      label: '对话定制界面',
      run: () => hooks.askAi?.('我想自定义一下 MambaBot 的界面布局，你可以先简单问问我的偏好（极简还是完整工作台、要不要待办清单/终端/浏览器等），再直接帮我改好'),
    },
    hasWorkbench
      ? {
        id: 'workbench',
        icon: 'layers',
        label: '打开今日工作台',
        run: () => hooks.openWorkbench?.(),
      }
      : {
        id: 'reader',
        icon: 'folder',
        label: '打开文件与阅读器',
        run: () => hooks.openPanel?.files?.(),
      },
  ];

  const items = forceAll ? candidates : candidates.filter((x) => !clicked.has(x.id));
  if (!items.length) return null;

  const wrap = el('div', 'empty-starters');
  for (const item of items) {
    const b = el('button', 'starter-pill');
    b.type = 'button';
    b.dataset.starter = item.id;
    b.append(icon(item.icon, 15), el('span', '', item.label));
    b.addEventListener('click', item.run);
    wrap.append(b);
  }
  return wrap;
}

/* ---------------- init ---------------- */

export function initUiPrefs(h) {
  hooks = h;
  applyUiToDom();
  const wsBtn = $('workspace-btn');
  if (wsBtn) wsBtn.addEventListener('click', () => openWorkspaceMenu(wsBtn));
  dotObserver?.disconnect();
  dotObserver = new MutationObserver(() => syncWorkspaceDot());
  for (const t of TOPBAR_TOOL_META) {
    const btn = $(t.btn);
    if (btn) dotObserver.observe(btn, { attributes: true, attributeFilter: ['class', 'aria-expanded', 'hidden'] });
    const dot = t.dot ? $(t.dot) : null;
    if (dot) dotObserver.observe(dot, { attributes: true, attributeFilter: ['class', 'hidden'] });
  }
}
