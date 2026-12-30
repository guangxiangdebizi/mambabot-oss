// Personal Productivity & Ops Workbench (工作台) with L1 -> L2 -> L3 Drilldown.
// Desktop (wide + fine pointer): 248px left nav rail + right pane (L2 list -> L3 detail).
// Mobile / touch / narrow: clean L1 grouped directory -> L2 module -> L3 detail (zero cramped bottom cards!).
import { initDaily, loadDaily } from './daily.js';
import { initTodos, loadTodos } from './todolist.js';
import { icon } from './icons.js';
import { el } from './dom.js';
import { openFrom } from './dialog-nav.js';
import { drillGroup, drillRow } from './drilldown.js';
import { GROUPS, MODULES, WORKBENCH_IDS, arrange, readPrefs } from './center-modules.js';
import { isModuleEnabled, onUiConfigChange } from './ui-prefs.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 5 * 60 * 1000;
const LOADERS = { daily: loadDaily, todos: loadTodos };
const WIDE = window.matchMedia('(min-width: 900px)');
const FINE = window.matchMedia('(hover: hover) and (pointer: fine)');

let h = null;
let dlg = null;
const center = {
  tab: 'daily', mobileView: 'dir', active: null, detail: null,
  summary: null, tasks: null, counts: {}, prefs: {},
  timer: null, flashTimer: null, loadedAt: 0, leaving: false,
};

/* ---------------- state ---------------- */

const facts = () => ({ summary: center.summary, tasks: center.tasks, counts: center.counts, prefs: h.prefs?.() || {} });

function modules(f = facts()) {
  return arrange(center.prefs).filter((m) => !m.available || m.available(f));
}

function enabledWorkbenchModules() {
  const f = facts();
  return modules(f).filter((m) => WORKBENCH_IDS.includes(m.id) && isModuleEnabled(m.id));
}

function layout() {
  const want = center.prefs.layout;
  if (want === 'compact' || !WIDE.matches) return 'compact';
  return want === 'wide' || FINE.matches ? 'wide' : 'compact';
}

function clearDetail({ restoreScroll = false } = {}) {
  if (!center.detail) return;
  const d = center.detail;
  center.detail = null;
  try { d.cleanup?.(); } catch { /* ignore */ }
  try { d.onPop?.(); } catch { /* ignore */ }
  const host = $('uc-detail');
  if (host) { host.replaceChildren(); host.hidden = true; }
  if (restoreScroll) {
    const body = $('uc-body');
    if (body) requestAnimationFrame(() => { body.scrollTop = d.prevScrollTop || 0; });
  }
}

function pushDetail({ title = '详情', backLabel = '', render: renderFn, onPop = null }) {
  if (!dlg || !renderFn) return;
  clearDetail();
  const body = $('uc-body');
  const prevScrollTop = body?.scrollTop || 0;
  const tabMod = MODULES.find((m) => m.id === center.tab);
  const node = renderFn();
  center.detail = {
    title,
    backLabel: backLabel || tabMod?.title || '返回',
    render: renderFn,
    cleanup: node?._cleanup || null,
    onPop,
    prevScrollTop,
  };
  const host = $('uc-detail');
  if (host) {
    host.replaceChildren(node);
    host.hidden = false;
  }
  render();
  if (body) body.scrollTop = 0;
}

function popDetail() {
  if (!center.detail) return false;
  clearDetail({ restoreScroll: true });
  render();
  return true;
}

function setTab(tab, { focus = false, enterPanel = true } = {}) {
  clearDetail();
  const panels = modules().filter((m) => m.kind === 'panel');
  const m = panels.find((x) => x.id === tab) || panels[0];
  if (!m) return;
  center.tab = m.id;
  if (enterPanel) center.mobileView = 'panel';
  try { localStorage.setItem('aw.ucTab', m.id); } catch { /* private mode */ }
  render();
  if (focus) dlg.querySelector(`[data-module="${m.id}"]`)?.focus();
  LOADERS[m.id]?.();
}

function placeInset(child, on) {
  const inset = on && dlg.open && layout() === 'wide';
  child.classList.toggle('nav-inset', inset);
  for (const p of ['top', 'left', 'width', 'height']) child.style.removeProperty(p);
  if (!inset) return;
  const r = dlg.querySelector('.uc-main').getBoundingClientRect();
  Object.assign(child.style, { top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px` });
}

function go(m, options) {
  if (m.kind === 'panel') { setTab(m.id, { enterPanel: true }); return; }
  clearDetail();
  const child = m.kind === 'dialog' ? $(m.dialog) : null;
  const open = h.open?.[m.open];
  if (!child || !open) return;
  center.active = m.id;
  render();
  openFrom(dlg, child, () => open(options), {
    back: '工作台',
    place: placeInset,
    onBack: () => { center.active = null; render(); refreshCenter(); loadFacts(); },
  });
}

function setCount(tab, text) {
  center.counts[tab] = text;
  for (const n of dlg.querySelectorAll(`[data-count="${tab}"]`)) n.textContent = text;
}

function flash(text, tone = 'error') {
  const n = $('uc-flash');
  n.textContent = text;
  n.dataset.tone = tone;
  n.hidden = false;
  clearTimeout(center.flashTimer);
  center.flashTimer = setTimeout(() => { n.hidden = true; }, 3500);
}

function summaryBadgeText(s) {
  const parts = [];
  const d = s?.daily;
  if (isModuleEnabled('daily') && d && !d.error && d.planned && d.total) parts.push(`${d.done}/${d.total}`);
  if (isModuleEnabled('todos') && s?.todos?.open) parts.push(`待办 ${s.todos.open}`);
  if (!parts.length && isModuleEnabled('memory') && s?.memory?.enabled && s.memory.active) parts.push(`${s.memory.active} 卡`);
  if (!parts.length && isModuleEnabled('monitor') && s?.monitor?.scanned) parts.push(`${s.monitor.online}/${s.monitor.total} 在线`);
  return parts.join(' · ');
}

function updateSidebarEntry() {
  const btn = $('open-center');
  if (!btn) return;
  const activeMods = enabledWorkbenchModules();
  if (!activeMods.length) { btn.hidden = true; return; }
  btn.hidden = false;
  const single = activeMods.length === 1 ? activeMods[0] : null;
  const iconName = single ? single.icon : 'layers';
  const titleEl = $('wb-entry-title');
  const badgeEl = $('uc-entry-sub');
  const icoEl = $('wb-entry-icon');
  if (icoEl && icoEl.dataset.wbIcon !== iconName) {
    icoEl.dataset.wbIcon = iconName;
    icoEl.replaceChildren(icon(iconName, 18));
  }
  if (titleEl) titleEl.textContent = single ? single.title : '工作台';
  if (badgeEl) {
    const txt = single
      ? (single.badge?.(facts()) || single.status?.(facts()) || '')
      : summaryBadgeText(center.summary);
    badgeEl.textContent = txt;
    badgeEl.hidden = !txt;
  }
}

function applySummary(s) {
  center.summary = s;
  updateSidebarEntry();
  if (!dlg.open) return;
  if (modules().some((m) => m.id === center.tab)) render();
  else setTab(center.tab, { enterPanel: center.mobileView === 'panel' });
}

const canRead = () => !center.leaving && h?.isAuthed();

export async function refreshCenter() {
  if (!canRead()) return;
  try {
    applySummary(await h.api('/api/center'));
    center.loadedAt = Date.now();
  } catch { /* keeps last text */ }
}

async function loadFacts() {
  if (!canRead() || !modules().some((m) => m.id === 'tasks')) return;
  try {
    const d = await h.api('/api/tasks');
    const current = h.currentProject?.();
    center.tasks = { list: (d.tasks || []).filter((t) => !current || t.projectId === current.id), timezone: d.timezone || '' };
    if (dlg.open) render();
  } catch { /* keeps last status */ }
}

export function openCenter(tab) {
  h.closeDrawer();
  center.prefs = readPrefs();
  clearDetail();
  const activeMods = enabledWorkbenchModules();
  if (!tab && activeMods.length === 0) return;
  if (!tab && activeMods.length === 1 && activeMods[0].kind === 'dialog') {
    h.open?.[activeMods[0].open]?.();
    return;
  }
  if (!dlg.open) { center.active = null; dlg.showModal(); }
  const wide = layout() === 'wide';
  if (tab) {
    setTab(tab, { enterPanel: true });
  } else if (wide) {
    setTab(center.prefs.defaultTab || center.tab, { enterPanel: true });
  } else if (activeMods.length === 1 && activeMods[0].kind === 'panel') {
    setTab(activeMods[0].id, { enterPanel: true });
  } else {
    center.mobileView = 'dir';
    render();
  }
  refreshCenter();
  loadFacts();
}

/* ---------------- rendering ---------------- */

function count(m, f) {
  const c = el('span', 'uc-count', m.badge?.(f) || '');
  c.dataset.count = m.id;
  return c;
}

function dot(m, f) {
  const level = m.dot?.(f);
  if (!level) return null;
  const d = el('span', 'uc-dot');
  d.dataset.level = level;
  d.setAttribute('aria-hidden', 'true');
  return d;
}

function navItem(m, f) {
  const b = el('button', 'uc-nav-item');
  b.type = 'button';
  b.dataset.module = m.id;
  b.dataset.navForward = '';
  if ((center.active || center.tab) === m.id) b.setAttribute('aria-current', 'page');
  if (m.kind === 'dialog') b.setAttribute('aria-haspopup', 'dialog');
  const text = el('span', 'uc-nav-text');
  text.append(el('span', 'uc-nav-label', m.title));
  const sub = m.status?.(f);
  if (sub) text.append(el('span', 'uc-nav-sub', sub));
  b.append(icon(m.icon, 18), text);
  const d = dot(m, f);
  if (d) b.append(d);
  if (m.kind === 'panel') b.append(count(m, f));
  b.addEventListener('click', () => go(m));
  return b;
}

function renderNav(mods, f) {
  const head = el('div', 'uc-nav-head');
  const avatar = el('span', 'uc-avatar');
  avatar.append(icon('layers', 18));
  const who = el('div', 'uc-nav-who');
  who.append(el('strong', '', '工作台'), el('span', 'uc-nav-summary', summaryBadgeText(center.summary) || '个人计划与 AI 工具'));
  head.append(avatar, who);
  const parts = [head];
  for (const g of GROUPS) {
    const items = mods.filter((m) => m.group === g.id);
    if (!items.length) continue;
    const box = el('div', 'uc-nav-group');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', g.title);
    box.append(el('p', 'uc-nav-title', g.title), ...items.map((m) => navItem(m, f)));
    parts.push(box);
  }
  $('uc-nav').replaceChildren(...parts);
}

function moduleSubtitle(m, f) {
  const st = m.status?.(f);
  if (st) return st;
  if (m.id === 'daily') {
    const d = f.summary?.daily;
    if (d?.planned && d.total) return `今日已完成 ${d.done}/${d.total}`;
    return '查看今日时间块与任务打卡';
  }
  if (m.id === 'todos') {
    const n = f.summary?.todos?.open || 0;
    return n ? `${n} 条未完成，点击查看详情与 AI 联动` : '记录待办事项并随时交给 AI 执行';
  }
  return '';
}

function renderMobileDirectory(mods, f) {
  const dir = $('uc-dir');
  if (!dir) return;
  const groups = [];
  for (const g of GROUPS) {
    const items = mods.filter((m) => m.group === g.id);
    if (!items.length) continue;
    groups.push(drillGroup(g.title, items.map((m) => {
      const level = m.dot?.(f);
      const badge = m.badge?.(f) || '';
      return drillRow({
        iconName: m.icon,
        title: m.title,
        subtitle: moduleSubtitle(m, f),
        badge,
        badgeTone: badge ? 'accent' : '',
        dot: level === 'ok' ? 'ok' : level === 'off' ? 'warn' : '',
        onClick: () => go(m),
      });
    })));
  }
  const wrap = el('div', 'dd-view uc-dir-view');
  if (groups.length) wrap.append(...groups);
  else wrap.append(el('p', 'sheet-muted uc-loading', '工作台模块已全部关闭，可在「设置 › 外观与布局 › 布局密度与功能模块」中重新开启。'));
  dir.replaceChildren(wrap);
}

function render() {
  if (!dlg) return;
  const a = document.activeElement;
  const keep = dlg.contains(a) && !a.closest('.uc-panel') ? (a.dataset.module ? `[data-module="${a.dataset.module}"]` : null) : null;
  const wide = layout() === 'wide';
  const f = facts();
  const mods = modules(f);
  dlg.dataset.layout = wide ? 'wide' : 'compact';
  $('uc-nav').hidden = !wide;

  // Always keep legacy mobile tabs/bottom cards hidden (replaced by clean L1 directory).
  for (const id of ['uc-tabs', 'uc-tools', 'uc-foot']) {
    const n = $(id);
    if (n) { n.hidden = true; n.replaceChildren(); }
  }

  if (wide) renderNav(mods, f);
  else $('uc-nav').replaceChildren();

  const tab = mods.find((m) => m.id === center.tab);
  const inDetail = Boolean(center.detail);
  const showMobileDir = !wide && !inDetail && center.mobileView === 'dir';

  // Header chrome (back button + optical centered title)
  const backBtn = $('center-back');
  const head = dlg.querySelector('.uc-head');
  const showBack = inDetail || (!wide && center.mobileView === 'panel');
  if (backBtn) {
    backBtn.hidden = !showBack;
    const backLbl = inDetail ? center.detail.backLabel : '工作台';
    const sp = backBtn.querySelector('span:last-child');
    if (sp) sp.textContent = backLbl;
    backBtn.setAttribute('aria-label', `返回${backLbl}`);
  }
  if (head) head.classList.toggle('has-back', showBack);

  const titleEl = $('center-title');
  if (inDetail) titleEl.textContent = center.detail.title;
  else if (showMobileDir) titleEl.textContent = '工作台';
  else titleEl.textContent = tab ? tab.title : '工作台';

  // Body panels visibility
  const dirEl = $('uc-dir');
  if (dirEl) {
    dirEl.hidden = !showMobileDir;
    if (showMobileDir) renderMobileDirectory(mods, f);
  }
  const detEl = $('uc-detail');
  if (detEl) detEl.hidden = !inDetail;

  for (const m of MODULES) {
    if (m.kind !== 'panel') continue;
    const p = $(m.panel);
    if (!p) continue;
    p.hidden = inDetail || showMobileDir || !mods.includes(m) || m.id !== center.tab;
    p.setAttribute('role', 'region');
    p.setAttribute('aria-label', m.title);
  }
  if (keep) dlg.querySelector(keep)?.focus();
}

function handleBack() {
  if (popDetail()) return true;
  if (layout() !== 'wide' && center.mobileView === 'panel') {
    center.mobileView = 'dir';
    render();
    return true;
  }
  return false;
}

function navKeys(e) {
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
  const items = [...$('uc-nav').querySelectorAll('.uc-nav-item')];
  const i = items.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next].focus();
}

/* ---------------- wiring ---------------- */

export function initCenter(hooks) {
  h = hooks;
  dlg = $('center-dialog');
  center.prefs = readPrefs();
  try {
    const t = localStorage.getItem('aw.ucTab');
    if (MODULES.some((m) => m.kind === 'panel' && m.id === t)) center.tab = t;
  } catch { /* default */ }
  const ctx = {
    api: h.api, confirm: h.confirm, flash, changed: refreshCenter, setCount,
    pushDetail, popDetail,
    openConversation: (cid) => { dlg.close(); h.openConversation?.(cid); },
    runTodoWithAi: (todo) => {
      const project = todo.projectId && h.projects().find(p => p.id === todo.projectId);
      if (todo.projectId && (!project || project.archived)) {
        flash(project ? '项目已归档，未执行。请先恢复项目。' : '未找到关联项目，未执行。请先核对项目。');
        return;
      }
      dlg.close();
      h.runTodoWithAi?.(todo);
    },
    todoToTask: (todo) => go(MODULES.find((m) => m.id === 'tasks'), { todo, projectId: todo.projectId || null }),
    projects: h.projects,
    openScheduled: (t) => go(MODULES.find((m) => m.id === 'tasks'), { taskId: t.id, projectId: t.projectId }),
  };
  initDaily(ctx, $('uc-daily'));
  initTodos(ctx, $('uc-todos'));

  $('open-center')?.addEventListener('click', () => openCenter());
  $('center-back')?.addEventListener('click', () => handleBack());
  dlg.addEventListener('cancel', (e) => {
    if (handleBack()) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => {
    clearDetail();
    center.active = null;
    refreshCenter();
  });
  $('uc-nav').addEventListener('keydown', navKeys);
  const relayout = () => { center.prefs = readPrefs(); updateSidebarEntry(); if (dlg.open) render(); };
  WIDE.addEventListener('change', relayout);
  FINE.addEventListener('change', relayout);
  onUiConfigChange(relayout);
  updateSidebarEntry();
  render();

  clearInterval(center.timer);
  center.timer = setInterval(() => { if (!document.hidden && h.isAuthed()) refreshCenter(); }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && h.isAuthed() && Date.now() - center.loadedAt > 60000) refreshCenter();
  });
}
