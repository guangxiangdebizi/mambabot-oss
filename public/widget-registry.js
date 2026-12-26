// Unified declarative Slot x Widget registry, single surface detector, reactive widget-state bus,
// and shared action/focus dispatcher. Zero local dependencies -> guaranteed DAG leaf.

const TOUCH_MQ = window.matchMedia('(hover: none) and (pointer: coarse), (max-width: 767px)');

export const getSurface = () => (TOUCH_MQ.matches ? 'touch' : 'desktop');

export function onSurfaceChange(fn) {
  const sync = () => {
    const s = getSurface();
    document.documentElement.dataset.surface = s;
    fn(s);
  };
  document.documentElement.dataset.surface = getSurface();
  TOUCH_MQ.addEventListener('change', sync);
  return () => TOUCH_MQ.removeEventListener('change', sync);
}

export const PERM_CHOICES = [
  ['manual', '逐条确认', '确认', '每个需授权操作均弹窗确认'],
  ['acceptEdits', '自动允许改文件', '改文件', '读写文件自动放行，命令与联网仍询问'],
  ['auto', '自动判断', '自动', '常规操作自动放行，高风险弹窗询问'],
  ['bypassPermissions', '完全放行', '放行', '工具与命令直接执行（破坏性操作仍需同意）'],
];
export const PERM_LABEL = Object.fromEntries(PERM_CHOICES.map(([v, l]) => [v, l]));
export const PERM_SHORT = Object.fromEntries(PERM_CHOICES.map(([v, , s]) => [v, s]));

export const SLOT_DEFS = [
  { id: 'composer_bar', title: '输入栏快捷区', maxItems: { desktop: 6, touch: 3 }, desc: '输入框底部（+ 与发送键之间）' },
  { id: 'composer_plus', title: '+ 号菜单', maxItems: { desktop: 20, touch: 20 }, desc: '点击输入框左下角 + 展开' },
  { id: 'topbar_tools', title: '顶栏常驻区', maxItems: { desktop: 8, touch: 3 }, desc: '顶部栏右侧直接常驻按钮' },
  { id: 'topbar_menu', title: '右上角折叠菜单', maxItems: { desktop: 20, touch: 20 }, desc: '右上角工作区折叠按钮内' },
];
export const SLOT_IDS = SLOT_DEFS.map((s) => s.id);
export const SLOT_MAP = Object.fromEntries(SLOT_DEFS.map((s) => [s.id, s]));

const ALL = [...SLOT_IDS];
export const WIDGET_DEFS = [
  { id: 'upload', label: '上传文件或图片', short: '上传', icon: 'paperclip', category: 'composer', displayKind: 'action', runtimeFeature: 'files', allowedSlots: ALL, keywords: ['附件', '图片', '文件', 'upload'] },
  { id: 'slash', label: '插入指令 (/)', short: '指令', icon: 'slash', category: 'composer', displayKind: 'action', allowedSlots: ALL, keywords: ['斜杠', '命令', 'slash'] },
  { id: 'perm', label: '权限模式', short: '权限', icon: 'shield', category: 'composer', displayKind: 'state', runtimeFeature: 'session', allowedSlots: ALL, slash: ['perm'], keywords: ['权限', '放行', '自动判断', 'permission'] },
  { id: 'context', label: '上下文与花费', short: '上下文', icon: 'gauge', category: 'composer', displayKind: 'metric', runtimeFeature: 'session', allowedSlots: ALL, slash: ['status', 'context'], keywords: ['上下文', 'token', '花费', '窗口', 'context'] },
  { id: 'compact', label: '压缩上下文', short: '压缩', icon: 'collapse', category: 'composer', displayKind: 'action', runtimeFeature: 'compact', supportsRule: true, defaultWhen: 'conditional', defaultConditions: [{ fact: 'context_pct', op: '>=', value: 75 }, { fact: 'can_compact', op: '==', value: true }], allowedSlots: ALL, slash: ['compact'], keywords: ['压缩', '释放上下文', 'compact'] },
  { id: 'handoff', label: '写交接文档', short: '交接', icon: 'file-text', category: 'composer', displayKind: 'action', runtimeFeature: 'session', allowedSlots: ALL, slash: ['handoff'], keywords: ['交接', '交接文档', '接手', '换号', '换模型', 'handoff'] },
  { id: 'model', label: '模型与推理强度', short: '模型', icon: 'sliders', category: 'composer', displayKind: 'state', allowedSlots: ALL, slash: ['model'], keywords: ['切换模型', '服务', 'model'] },
  { id: 'translate', label: '发送前翻译', short: '翻译', icon: 'languages', category: 'composer', displayKind: 'toggle', allowedSlots: ALL, keywords: ['翻译', '译成英语', 'translate', 'language'] },
  { id: 'voice', label: '语音输入', short: '语音', icon: 'mic', category: 'composer', displayKind: 'action', allowedSlots: ALL, keywords: ['语音', '说话', '麦克风', 'voice', 'mic'] },
  { id: 'files', label: '文件与阅读器', short: '文件', icon: 'folder', category: 'panel', displayKind: 'action', module: 'files', allowedSlots: ALL, slash: ['files'], keywords: ['目录', '阅读器', 'files'] },
  { id: 'terminal', label: '终端面板', short: '终端', icon: 'terminal', category: 'panel', displayKind: 'action', module: 'terminal', allowedSlots: ALL, slash: ['terminal', 'term'], keywords: ['命令行', 'pty', 'bash', 'terminal'] },
  { id: 'browser', label: '云端浏览器', short: '浏览器', icon: 'globe', category: 'panel', displayKind: 'action', module: 'browser', requires: 'browser', allowedSlots: ALL, slash: ['browser'], keywords: ['接管', '网页', 'browser'] },
  { id: 'side', label: '旁路提问 (/btw)', short: '提问', icon: 'question', category: 'panel', displayKind: 'action', module: 'side', runtimeFeature: 'btw', allowedSlots: ALL, slash: ['btw'], keywords: ['插话', '旁路', 'btw'] },
  { id: 'git', label: 'Git 与文件快照', short: 'Git', icon: 'git-branch', category: 'panel', displayKind: 'action', allowedSlots: ALL, slash: ['git', 'checkpoints'], keywords: ['回滚', '快照', 'diff', 'checkpoint', 'git'] },
  { id: 'workbench', label: '效率工作台', short: '工作台', icon: 'layers', category: 'workbench', displayKind: 'action', allowedSlots: ALL, slash: ['center'], keywords: ['工作台', 'center', 'workbench'] },
  { id: 'daily', label: '每日任务', short: '每日', icon: 'calendar', category: 'workbench', displayKind: 'action', module: 'daily', requires: 'planner', allowedSlots: ALL, slash: ['today'], keywords: ['日程', '计划', 'daily', 'today'] },
  { id: 'todos', label: '待办清单', short: '待办', icon: 'todo', category: 'workbench', displayKind: 'action', module: 'todos', allowedSlots: ALL, slash: ['todo'], keywords: ['待办', 'todo', '清单'] },
  { id: 'memory', label: '共享协作记忆', short: '记忆', icon: 'sparkles', category: 'workbench', displayKind: 'action', module: 'memory', allowedSlots: ALL, slash: ['memory'], keywords: ['记忆卡', '蒸馏', 'memory'] },
  { id: 'tasks', label: '定时任务', short: '定时', icon: 'clock', category: 'workbench', displayKind: 'action', module: 'tasks', allowedSlots: ALL, slash: ['tasks'], keywords: ['日程', 'cron', 'schedule', 'tasks'] },
  { id: 'monitor', label: '设备监控', short: '监控', icon: 'monitor', category: 'workbench', displayKind: 'action', module: 'monitor', requires: 'monitor', allowedSlots: ALL, slash: ['monitor'], keywords: ['电脑', '设备', '在线', 'monitor'] },
  { id: 'notify', label: '通知中心', short: '通知', icon: 'bell', category: 'system', displayKind: 'action', allowedSlots: ALL, keywords: ['消息', '提醒', 'notify'] },
  { id: 'usage', label: '额度与用量', short: '额度', icon: 'gauge', category: 'system', displayKind: 'action', allowedSlots: ALL, slash: ['usage', 'insights'], keywords: ['配额', '余额', '用量', '账本', '词云', '画像', '时段', '洞察', 'usage', 'insights'] },
  { id: 'settings', label: '系统设置', short: '设置', icon: 'settings', category: 'system', displayKind: 'action', allowedSlots: ALL, slash: ['settings', 'ui'], keywords: ['偏好', '布局', '配置', 'settings'] },
];

export const WIDGET_MAP = Object.fromEntries(WIDGET_DEFS.map((w) => [w.id, w]));

const it = (id, extra) => (extra ? { id, ...extra } : { id });
// Each widget has one place per preset and surface: Settings and plan usage are reached from the
// sidebar's 设置 row (not the + menu), panels from the top-right menu, and 旁路提问 from the + menu.
export const DEFAULT_LAYOUTS = {
  simple: {
    desktop: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files')],
    },
    touch: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files')],
    },
  },
  standard: {
    desktop: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('perm'), it('side'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files'), it('terminal'), it('browser')],
    },
    touch: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('perm'), it('side'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files'), it('terminal'), it('browser')],
    },
  },
  pro: {
    desktop: {
      composer_bar: [it('perm'), it('context'), it('compact'), it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('handoff')],
      topbar_tools: [it('files'), it('terminal'), it('browser'), it('side'), it('notify')],
      topbar_menu: [it('git'), it('tasks'), it('monitor')],
    },
    touch: {
      composer_bar: [it('context'), it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('perm'), it('compact'), it('handoff'), it('side')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files'), it('terminal'), it('browser'), it('git')],
    },
  },
};

/* ---------------- reactive widget-state bus ---------------- */

const widgetStates = new Map();
const stateListeners = new Set();
let stateRaf = 0;

function flushStateListeners() {
  stateRaf = 0;
  for (const fn of stateListeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function getWidgetState(id) {
  return widgetStates.get(id) || {};
}

export function setWidgetState(id, patch) {
  const prev = widgetStates.get(id) || {};
  const next = { ...prev, ...patch };
  let changed = false;
  for (const k of Object.keys(next)) {
    if (next[k] !== prev[k]) { changed = true; break; }
  }
  if (!changed) return;
  widgetStates.set(id, next);
  if (!stateRaf) stateRaf = requestAnimationFrame(flushStateListeners);
}

export function onWidgetStateChange(fn) {
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}

/* ---------------- runners & focus dispatcher ---------------- */

const runners = new Map();
let focusHandler = null;
let factsProvider = () => ({});

export function registerWidgetRunners(map) {
  for (const [id, fn] of Object.entries(map || {})) runners.set(id, fn);
}

export function runWidget(id, anchor = null, slotId = '') {
  return runners.get(id)?.(anchor, slotId);
}

export function setFocusWidgetHandler(fn) { focusHandler = fn; }
export function focusWidget(id) { focusHandler?.(id); }

export function setFactsProvider(fn) { factsProvider = fn; }
export function getRuntimeFacts() { return factsProvider() || {}; }

/* ---------------- declarative condition evaluation ---------------- */

function evalCond(c, facts) {
  const actual = facts[c.fact];
  if (actual === null || actual === undefined) {
    if (c.op === '!=') return true;
    return false;
  }
  switch (c.op) {
    case '==': return actual === c.value || String(actual) === String(c.value);
    case '!=': return actual !== c.value && String(actual) !== String(c.value);
    case '>=': return Number(actual) >= Number(c.value);
    case '<=': return Number(actual) <= Number(c.value);
    case '>': return Number(actual) > Number(c.value);
    case '<': return Number(actual) < Number(c.value);
    case 'in': return Array.isArray(c.value) ? c.value.includes(String(actual)) : String(c.value).split(',').includes(String(actual));
    default: return true;
  }
}

export function evaluateSlotItemVisible(item, facts = getRuntimeFacts()) {
  const def = WIDGET_MAP[item.id];
  if (!def) return false;
  const st = getWidgetState(item.id);
  if (st.available === false) return false;
  const when = item.when || 'auto';
  if (when === 'always') return true;
  const conds = when === 'conditional' && Array.isArray(item.conditions) && item.conditions.length
    ? item.conditions
    : (when === 'auto' && def.defaultWhen === 'conditional' ? def.defaultConditions : null);
  if (!conds || !conds.length) return true;
  return conds.every((c) => evalCond(c, facts));
}

export function describeItemRule(item) {
  const def = WIDGET_MAP[item.id];
  const when = item.when || 'auto';
  if (when === 'always') return '始终显示';
  const conds = when === 'conditional' && item.conditions?.length
    ? item.conditions
    : (when === 'auto' && def?.defaultWhen === 'conditional' ? def.defaultConditions : null);
  if (!conds?.length) return '';
  const pctCond = conds.find((c) => c.fact === 'context_pct');
  if (pctCond) return `占用 ${pctCond.op}${pctCond.value}%`;
  return `条件 (${conds.length})`;
}
