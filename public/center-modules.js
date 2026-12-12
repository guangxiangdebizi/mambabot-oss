// Declarative module registry for the personal productivity & ops Workbench (工作台).
// Purely owns daily planning (每日任务, 待办清单) and AI ops tools (共享记忆, 定时任务, 设备监控).
// Account identity, Usage dashboard, Settings, Theme, and Sign-Out live in their own traditional
// Account Menu & Settings surfaces.
import { whenInZone } from './tasks.js';
import { getUiConfig, readLegacyCenterPrefs } from './ui-prefs.js';

/** Groups rendered inside the Workbench (both desktop two-column and mobile one-handed layouts). */
export const GROUPS = [
  { id: 'daily', title: '日常规划' },
  { id: 'tools', title: 'AI 与运维' },
];

export const WORKBENCH_IDS = ['daily', 'todos', 'memory', 'tasks', 'monitor'];

function dailyBadge(f) {
  const d = f.summary?.daily;
  return d?.planned && d.total ? `${d.done}/${d.total}` : '';
}

function tasksStatus(f) {
  const t = f.tasks;
  if (!t) return '';
  if (!t.list.length) return '还没有任务';
  const on = t.list.filter((x) => x.enabled);
  if (!on.length) return `${t.list.length} 个已停用`;
  const next = on.map((x) => x.nextRunAt).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return next ? `下次 ${whenInZone(next, t.timezone).replace(/^今天 /, '')}` : `${on.length} 个已启用`;
}

function monitorStatus(f) {
  const m = f.summary?.monitor;
  if (!m) return '';
  if (!m.enabled) return '已关闭';
  if (!m.total) return '没有设备';
  if (!m.scanned) return `${m.total} 台 · 打开后扫描`;
  return `${m.online}/${m.total} 台在线`;
}

function monitorDot(f) {
  const m = f.summary?.monitor;
  if (!m?.enabled || !m.scanned) return 'unknown';
  return m.online ? 'ok' : 'off';
}

function memoryStatus(f) {
  const m = f.summary?.memory;
  if (!m) return '';
  if (!m.enabled) return '已关闭';
  const base = `${m.active || 0} 张记忆卡`;
  return m.autoDistill ? `${base} · 定时蒸馏` : base;
}

export const MODULES = [
  {
    id: 'daily', title: '每日任务', icon: 'calendar', group: 'daily', kind: 'panel', panel: 'uc-daily',
    available: (f) => !f.summary || Boolean(f.summary.daily),
    badge: (f) => f.counts.daily ?? dailyBadge(f),
  },
  {
    id: 'todos', title: '待办清单', icon: 'todo', group: 'daily', kind: 'panel', panel: 'uc-todos',
    badge: (f) => f.counts.todos ?? (f.summary?.todos?.open ? String(f.summary.todos.open) : ''),
  },
  { id: 'memory', title: '共享记忆', icon: 'layers', group: 'tools', kind: 'dialog', dialog: 'memory-dialog', open: 'memory', status: memoryStatus },
  { id: 'tasks', title: '定时任务', icon: 'clock', group: 'tools', kind: 'dialog', dialog: 'tasks-dialog', open: 'tasks', status: tasksStatus },
  {
    id: 'monitor', title: '设备监控', icon: 'monitor', group: 'tools', kind: 'dialog', dialog: 'monitor-dialog', open: 'monitor',
    status: monitorStatus, dot: monitorDot,
  },
];

export const PREFS_KEY = 'aw.ucPrefs';

export function readPrefs() {
  const ui = getUiConfig();
  const legacy = readLegacyCenterPrefs();
  const hidden = new Set(Array.isArray(legacy.hidden) ? legacy.hidden : []);
  for (const id of WORKBENCH_IDS) {
    if (ui.modules?.[id] === false) hidden.add(id);
  }
  const order = Array.isArray(legacy.order) && legacy.order.length ? legacy.order : (ui.center?.order || []);
  const defaultTab = legacy.defaultTab || (ui.center?.defaultTab && ui.center.defaultTab !== 'auto' ? ui.center.defaultTab : undefined);
  const layout = legacy.layout || ui.center?.layout || 'auto';
  return { order, hidden: [...hidden], defaultTab, layout };
}

export function arrange(prefs = {}) {
  const hidden = new Set(Array.isArray(prefs.hidden) ? prefs.hidden : []);
  const order = Array.isArray(prefs.order) ? prefs.order : [];
  const rank = (m) => { const i = order.indexOf(m.id); return i < 0 ? order.length + MODULES.indexOf(m) : i; };
  return MODULES.filter((m) => !hidden.has(m.id)).sort((a, b) => rank(a) - rank(b));
}
