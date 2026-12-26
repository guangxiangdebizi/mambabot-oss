// Client-side declarative UI preferences, dual-surface Slot x Widget layout config,
// epoch+rev+clientMutationId SSE state machine, 30-step backend Undo bridge & lifecycle state.
import { openLive } from './live.js';
import { onBuild, watchBuild } from './update.js';
import { icon } from './icons.js';
import { el } from './dom.js';
import { DEFAULT_LAYOUTS } from './widget-registry.js';

export const PRESET_LIST = [
  { id: 'simple', name: '极简对话', desc: '只留干净聊天与文档阅读，隐藏进阶工作台' },
  { id: 'standard', name: '标准', desc: '默认人体工学：顶栏折叠、输入栏清爽无误触' },
  { id: 'pro', name: '专业极客', desc: '高密度宽屏 + 桌面顶栏纯图标快切与上下文环' },
];

export const MODULE_CATALOG = [
  { id: 'files', title: '文件与阅读器', group: 'workspace', desc: '浏览项目与远程目录，在线阅读 PDF/Word/Excel/代码' },
  { id: 'terminal', title: '终端面板', group: 'workspace', desc: '交互式终端并实时查看 AI 执行过的命令与输出' },
  { id: 'browser', title: '云端浏览器', group: 'workspace', requires: 'browser', desc: '实时观看与接管服务器浏览器（扫码/验证）' },
  { id: 'side', title: '旁路提问', group: 'workspace', desc: '回复进行中随时右侧插话提问（/btw），不打断主线' },
  { id: 'daily', title: '每日任务', group: 'center', requires: 'planner', desc: '今日时间块计划、逐项打卡与备注' },
  { id: 'todos', title: '待办清单', group: 'center', desc: '永不过期的长期 Todo List，AI 也能帮你记' },
  { id: 'memory', title: '共享记忆与蒸馏', group: 'center', desc: '跨电脑与多 AI 厂商共享协作记忆，定期自动蒸馏' },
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
  sidebar: { defaultCollapsed: false, showProjects: true, showSearch: true, projectChatLimit: 5, groupScheduled: true },
  composer: { showPermChip: false, showModelLabel: false, showHint: 'auto', showStarters: 'auto' },
  chat: { width: 'normal', showTimestamps: true, showModelBadge: true, showToolDetails: true },
  layout: structuredClone(DEFAULT_LAYOUTS.standard),
  guidance: { mode: 'auto', stageOverride: null },
  telemetry: { enabled: true, proactiveDays: 3 },
  memory: { enabled: true, autoInject: true, autoDistill: true, distillDays: 3, shareAcrossAgents: true, remoteSync: true, wikiGraph: true },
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
    showComposerHint: true, showEmptyStarters: true, showEmptySubtitle: true,
    showSteerHint: true, showEditBranchNote: true, allowProactiveNudge: false, nudgeHighOnly: false,
  },
};

const CACHE_KEY = 'aw.uiConfigCache';
const LIFECYCLE_CACHE_KEY = 'aw.lifecycleCache';
const LEGACY_UC_KEY = 'aw.ucPrefs';

let current = loadCached();
let lifecycle = loadCachedLifecycle();
let uiMeta = { epoch: '', rev: 0, canUndo: false, undoDepth: 0 };
let serverFeatures = { browser: true, planner: true, monitor: true };
let hooks = {};
let es = null;
const pendingClientMutations = new Set();
const listeners = new Set();
const lifecycleListeners = new Set();

function isPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function mergeDeep(base, patch) {
  if (!isPlainObj(patch)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isPlainObj(v) && isPlainObj(out[k])) out[k] = mergeDeep(out[k], v);
    else out[k] = structuredClone(v);
  }
  return out;
}

function loadCached() {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (isPlainObj(raw)) return mergeDeep(DEFAULT_UI, raw);
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_UI);
}

function loadCachedLifecycle() {
  try {
    const raw = JSON.parse(localStorage.getItem(LIFECYCLE_CACHE_KEY) || 'null');
    if (isPlainObj(raw) && raw.effective) return { ...DEFAULT_LIFECYCLE, ...raw };
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_LIFECYCLE);
}

function saveCached(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ }
}

function makeMutationId() {
  const id = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  pendingClientMutations.add(id);
  setTimeout(() => pendingClientMutations.delete(id), 15000);
  return id;
}

export function readLegacyCenterPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(LEGACY_UC_KEY) || '{}');
    return isPlainObj(p) ? p : {};
  } catch { return {}; }
}

export function getUiConfig() { return current; }
export function getUiMeta() { return uiMeta; }
export function getLifecycle() { return lifecycle; }
export function getServerFeatures() { return serverFeatures; }

export function setServerFeatures(features) {
  if (!isPlainObj(features)) return;
  serverFeatures = { ...serverFeatures, ...features };
  applyUiToDom();
  notifyListeners('features', null);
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

function notifyListeners(source, meta) {
  for (const fn of listeners) {
    try { fn(current, source, meta); } catch { /* ignore */ }
  }
}

function notifyLifecycle() {
  for (const fn of lifecycleListeners) {
    try { fn(lifecycle); } catch { /* ignore */ }
  }
}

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
  root.dataset.uiHint = eff.showComposerHint ? 'on' : 'off';
  root.dataset.uiStarters = eff.showEmptyStarters ? 'on' : 'off';
  root.dataset.uiTimestamps = c.chat?.showTimestamps === false ? 'off' : 'on';
  root.dataset.uiModelBadge = c.chat?.showModelBadge === false ? 'off' : 'on';
  root.dataset.uiTools = c.chat?.showToolDetails === false ? 'off' : 'on';
  for (const m of MODULE_CATALOG) {
    root.dataset[`mod${m.id[0].toUpperCase()}${m.id.slice(1)}`] = isModuleEnabled(m.id) ? 'on' : 'off';
  }
}

export function setLifecycle(next) {
  if (!isPlainObj(next) || !next.effective) return;
  const merged = { ...DEFAULT_LIFECYCLE, ...next };
  const changed = JSON.stringify(merged) !== JSON.stringify(lifecycle);
  lifecycle = merged;
  saveCached(LIFECYCLE_CACHE_KEY, lifecycle);
  applyUiToDom();
  if (changed) notifyLifecycle();
}

export function setUiConfig(next, { source = 'local', quiet = false, lifecycle: nextLc = null, meta = null, init = false, mutation = null } = {}) {
  if (meta && typeof meta === 'object') {
    const incomingEpoch = meta.epoch || '';
    const incomingRev = Number(meta.rev) || 0;
    if (incomingEpoch && uiMeta.epoch && incomingEpoch === uiMeta.epoch) {
      if (incomingRev && incomingRev < uiMeta.rev) return;
      if (incomingRev && incomingRev === uiMeta.rev && (source === 'boot' || init)) return;
    }
    uiMeta = {
      epoch: incomingEpoch || uiMeta.epoch,
      rev: incomingRev || uiMeta.rev,
      canUndo: Boolean(meta.canUndo),
      undoDepth: Number(meta.undoDepth) || 0,
    };
  }
  const normalized = mergeDeep(DEFAULT_UI, next);
  const changed = JSON.stringify(normalized) !== JSON.stringify(current);
  current = normalized;
  saveCached(CACHE_KEY, current);
  if (nextLc) {
    lifecycle = { ...DEFAULT_LIFECYCLE, ...nextLc };
    saveCached(LIFECYCLE_CACHE_KEY, lifecycle);
  }
  applyUiToDom();
  if (changed || source === 'sse') notifyListeners(source, { meta: uiMeta, mutation, init });
  if (nextLc) notifyLifecycle();

  const selfEcho = mutation?.clientMutationId && pendingClientMutations.has(mutation.clientMutationId);
  if (selfEcho) { pendingClientMutations.delete(mutation.clientMutationId); return; }

  if (changed && source === 'sse' && !quiet && !init) {
    if (mutation?.actor === 'ai' && Number.isInteger(mutation.prevRev) && uiMeta.canUndo) {
      hooks.toast?.(mutation.reason || 'AI 已实时调整界面布局', {
        duration: 8000,
        actionLabel: '撤销',
        onAction: () => undoUiConfig({ targetRev: mutation.prevRev }).catch((err) => hooks.toast?.(err.message)),
      });
    } else {
      hooks.toast?.(mutation?.reason || '界面布局已同步更新', { duration: 2600 });
    }
  }
}

export async function saveUiPatch(patch, { silent = false, reason = '' } = {}) {
  if (!hooks.api) return current;
  const clientMutationId = makeMutationId();
  const res = await hooks.api('/api/ui-config', {
    method: 'PUT',
    body: { ...patch, _clientMutationId: clientMutationId, ...(reason ? { _reason: reason } : {}) },
  });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null, meta: res });
  if (!silent) hooks.toast?.('界面配置已保存');
  return res.uiConfig;
}

export async function editUiLayout(params, { silent = true } = {}) {
  if (!hooks.api) return current;
  const clientMutationId = makeMutationId();
  const res = await hooks.api('/api/ui-config/layout', {
    method: 'POST',
    body: { ...params, clientMutationId },
  });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null, meta: res });
  if (!silent && res.reason) hooks.toast?.(res.reason);
  return res;
}

export async function undoUiConfig(params = {}) {
  if (!hooks.api) return null;
  const clientMutationId = makeMutationId();
  const res = await hooks.api('/api/ui-config/undo', { method: 'POST', body: { ...params, clientMutationId } });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null, meta: res });
  hooks.toast?.(res.reason || '已撤销界面改动');
  return res;
}

export async function loadUiHistory() {
  if (!hooks.api) return { history: [], canUndo: false, undoDepth: 0 };
  return hooks.api('/api/ui-config/history');
}

export async function resetUiConfig(scope = 'all') {
  if (!hooks.api) return current;
  const clientMutationId = makeMutationId();
  const res = await hooks.api('/api/ui-config/reset', {
    method: 'POST',
    body: { ...(scope && scope !== 'all' ? { scope } : {}), clientMutationId },
  });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null, meta: res });
  hooks.toast?.(scope === 'touch' ? '已恢复手机端默认布局' : scope === 'desktop' ? '已恢复桌面端默认布局' : '已恢复默认界面布局');
  return res.uiConfig;
}

export async function resetGuidance() {
  if (!hooks.api) return current;
  const res = await hooks.api('/api/ui-config/guidance/reset', { method: 'POST', body: {} });
  setUiConfig(res.uiConfig, { source: 'local', quiet: true, lifecycle: res.lifecycle || null, meta: res });
  hooks.toast?.('已重新开启新手引导提示');
  return res.uiConfig;
}

/* ---------------- live SSE sync (/api/events) ---------------- */

/** `fn` once a preference that pages show has changed, here or elsewhere (another page, the AI). Returns the way to stop. */
export function onPrefs(fn) {
  window.addEventListener('mambabot:prefs', fn);
  return () => window.removeEventListener('mambabot:prefs', fn);
}

export function startAppEvents() {
  stopAppEvents();
  if (!hooks.isAuthed?.()) return;
  const on = (fn) => (e) => { try { fn(JSON.parse(e.data)); } catch { /* ignore */ } };
  watchBuild();
  es = openLive(() => '/api/events', {
    events: {
      ui: on((p) => {
        if (p?.uiConfig) {
          setUiConfig(p.uiConfig, {
            source: 'sse', lifecycle: p.lifecycle || null,
            meta: p, init: Boolean(p.init), mutation: p.mutation || null,
          });
        }
      }),
      build: on((p) => onBuild(p?.id)),
      lifecycle: on((p) => { if (p?.lifecycle) setLifecycle(p.lifecycle); }),
      version: on((p) => { if (p?.version) hooks.onVersionEvent?.(p.version); }),
      behavior: on((p) => { if (p?.insights) hooks.onBehaviorEvent?.(p.insights); }),
      memory: on((p) => { if (p) hooks.onMemoryEvent?.(p); }),
      notify: on((p) => { if (p) hooks.onNotifyEvent?.(p); }),
      conv: on((p) => { if (p) hooks.onConvEvent?.(p); }),
      tasks: on((p) => { if (p) hooks.onTasksEvent?.(p); }),
      todos: on((p) => { if (p) hooks.onTodosEvent?.(p); }),
      daily: on((p) => { if (p) hooks.onDailyEvent?.(p); }),
      models: on((p) => { if (p) hooks.onModelsEvent?.(p); }),
      usage: on((p) => { if (p?.glances) hooks.onUsageEvent?.(p.glances); }),
      projects: on((p) => { if (p) hooks.onProjectsEvent?.(p); }),
      // model-picker.js, which holds them, listens first; then what shows them (onPrefs).
      prefs: on((p) => { if (p?.prefs) window.dispatchEvent(new CustomEvent('mambabot:prefs', { detail: p.prefs })); }),
      checkpoints: on((p) => { if (p) hooks.onCheckpointsEvent?.(p); }),
      uploads: on((p) => { if (p) hooks.onUploadsEvent?.(p); }),
    },
    wanted: () => hooks.isAuthed?.(),
  });
}

export function stopAppEvents() {
  es?.close();
  es = null;
}

/* ---------------- lifecycle-aware empty-state starters ---------------- */

/** What 「对话定制界面」 and 「AI 帮我配」 both ask, so the two entries behave the same. */
export const CUSTOMIZE_PROMPT = '我想调整 MambaBot 的按钮与菜单布局：先看一下当前配置，问问我的偏好，再用 edit_ui_layout 直接帮我改好。';

export function buildEmptyStarters() {
  const eff = lifecycle.effective || DEFAULT_LIFECYCLE.effective;
  if (!eff.showEmptyStarters) return null;
  const clicked = new Set(lifecycle.milestones?.clickedStarters || []);
  const forceAll = current.guidance?.mode === 'always' || current.composer?.showStarters === true;
  // Two questions a newcomer has and cannot click their way to; the workbench and the files panel
  // already have their own buttons, so they get no second one here.
  const candidates = [
    { id: 'discover', icon: 'sparkles', label: '探索平台功能', run: () => hooks.askAi?.('介绍一下 MambaBot 当前有哪些功能，按日常高频和进阶工具帮我整理一下') },
    { id: 'customize', icon: 'sliders', label: '对话定制界面', run: () => hooks.askAi?.(CUSTOMIZE_PROMPT) },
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

export function initUiPrefs(h) {
  hooks = h;
  applyUiToDom();
}
