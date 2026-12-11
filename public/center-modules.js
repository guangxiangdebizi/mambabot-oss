// The modules of the user center (用户中心), declared once. Both layouts (the two-column workbench
// on a wide screen with a mouse, and the one-handed phone sheet) are drawn from this list by
// center.js; neither hard-codes a module, a title or an order.
//
// A module:
//   id, title, icon (an icons.js name), group (one of GROUPS)
//   kind    'panel'  shown in place inside the center (its <section id=panel> is in index.html)
//           'dialog' a sheet of its own (`dialog`), opened on top of the center through the
//                    dialog navigation stack (dialog-nav.js) with the opener hooks.open[`open`]
//           'action' a control in the center's footer (`action`: 'theme' | 'logout')
//   available(f)  false hides it (每日任务 without a planner)
//   badge(f)      short count after the title;  status(f) one-line subtitle;  dot(f) status dot
//   required      cannot be hidden by the owner's settings
// The f ("facts") functions read what center.js has gathered: f.summary (/api/center), f.tasks
// (/api/tasks), f.counts (set by the panels themselves) and f.prefs (the server prefs).
//
// The owner's own arrangement comes from readPrefs(): order, hidden modules, the default tab and
// a forced layout. There is no settings UI yet; a future one only writes PREFS_KEY.
import { whenInZone } from './tasks.js';
import { getUiConfig, readLegacyCenterPrefs } from './ui-prefs.js';

const PERM = { manual: '逐条确认', acceptEdits: '自动改文件', auto: '自动判断', bypassPermissions: '完全放行' };

/** `foot`: drawn at the bottom (the side navigation's foot, or the phone sheet's bottom bar). */
export const GROUPS = [
  { id: 'daily', title: '日常' },
  { id: 'tools', title: '系统与工具' },
  { id: 'account', title: '外观与账户', foot: true },
];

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
  // 今天 goes without saying: the line has to fit a phone's third-width card.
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
  {
    id: 'settings', title: '用量与设置', icon: 'settings', group: 'tools', kind: 'dialog', dialog: 'settings-dialog', open: 'settings',
    status: (f) => { const m = f.prefs?.permissionMode || 'auto'; return `权限 · ${PERM[m] || m}`; },
    required: true,
  },
  { id: 'theme', title: '外观主题', icon: 'theme', group: 'account', kind: 'action', action: 'theme' },
  { id: 'customize', title: '界面布局', icon: 'sliders', group: 'account', kind: 'action', action: 'customize' },
];

export const PREFS_KEY = 'aw.ucPrefs';

/**
 * The owner's arrangement of the center: merges server-synced uiConfig (from Settings or AI)
 * with any per-device localStorage override (`aw.ucPrefs`).
 */
export function readPrefs() {
  const ui = getUiConfig();
  const legacy = readLegacyCenterPrefs();
  const hidden = new Set(Array.isArray(legacy.hidden) ? legacy.hidden : []);
  for (const id of ['daily', 'todos', 'memory', 'tasks', 'monitor']) {
    if (ui.modules?.[id] === false) hidden.add(id);
  }
  const order = Array.isArray(legacy.order) && legacy.order.length ? legacy.order : (ui.center?.order || []);
  const defaultTab = legacy.defaultTab || (ui.center?.defaultTab && ui.center.defaultTab !== 'auto' ? ui.center.defaultTab : undefined);
  const layout = legacy.layout || ui.center?.layout || 'auto';
  return { order, hidden: [...hidden], defaultTab, layout };
}

/** The modules in the owner's order, without the ones they hid (groups keep their own place). */
export function arrange(prefs = {}) {
  const hidden = new Set(Array.isArray(prefs.hidden) ? prefs.hidden : []);
  const order = Array.isArray(prefs.order) ? prefs.order : [];
  const rank = (m) => { const i = order.indexOf(m.id); return i < 0 ? order.length + MODULES.indexOf(m) : i; };
  return MODULES.filter((m) => m.required || !hidden.has(m.id)).sort((a, b) => rank(a) - rank(b));
}
