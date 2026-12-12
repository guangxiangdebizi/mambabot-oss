// Personal Productivity & Ops Workbench (工作台): clean 1-row sidebar entry below Search.
// Dynamically adapts to enabled workbench modules (daily, todos, memory, tasks, monitor):
//   - 0 enabled (e.g. simple preset): entry is completely hidden (zero clutter!).
//   - 1 enabled: entry shows that single tool's icon & title and jumps straight to it.
//   - 2+ enabled: entry shows "工作台" with a subtle right-aligned live summary badge.
import { initDaily, loadDaily } from './daily.js';
import { initTodos, loadTodos } from './todolist.js';
import { icon } from './icons.js';
import { el } from './dom.js';
import { openFrom } from './dialog-nav.js';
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
  tab: 'daily', active: null, summary: null, tasks: null, counts: {}, prefs: {},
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

function setTab(tab, { focus = false } = {}) {
  const panels = modules().filter((m) => m.kind === 'panel');
  const m = panels.find((x) => x.id === tab) || panels[0];
  if (!m) return;
  center.tab = m.id;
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

function go(m) {
  if (m.kind === 'panel') { setTab(m.id); return; }
  const child = m.kind === 'dialog' ? $(m.dialog) : null;
  const open = h.open?.[m.open];
  if (!child || !open) return;
  center.active = m.id;
  render();
  openFrom(dlg, child, open, {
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
  if (isModuleEnabled('daily') && d && !d.error && d.planned && d.total) {
    parts.push(`${d.done}/${d.total}`);
  }
  if (isModuleEnabled('todos') && s?.todos?.open) parts.push(`待办 ${s.todos.open}`);
  if (!parts.length && isModuleEnabled('memory') && s?.memory?.enabled && s.memory.active) {
    parts.push(`${s.memory.active} 卡`);
  }
  if (!parts.length && isModuleEnabled('monitor') && s?.monitor?.scanned) {
    parts.push(`${s.monitor.online}/${s.monitor.total} 在线`);
  }
  return parts.join(' · ');
}

function updateSidebarEntry() {
  const btn = $('open-center');
  if (!btn) return;
  const activeMods = enabledWorkbenchModules();
  if (!activeMods.length) {
    btn.hidden = true;
    return;
  }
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
  else setTab(center.tab);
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
    center.tasks = { list: d.tasks || [], timezone: d.timezone || '' };
    if (dlg.open) render();
  } catch { /* keeps last status */ }
}

export function openCenter(tab) {
  h.closeDrawer();
  center.prefs = readPrefs();
  const activeMods = enabledWorkbenchModules();
  if (!tab && activeMods.length === 0) return;
  if (!tab && activeMods.length === 1 && activeMods[0].kind === 'dialog') {
    h.open?.[activeMods[0].open]?.();
    return;
  }
  if (!dlg.open) { center.active = null; dlg.showModal(); }
  setTab(tab || center.prefs.defaultTab || center.tab);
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

function pill(m, f) {
  const on = m.id === center.tab;
  const b = el('button', 'uc-pill');
  b.type = 'button';
  b.id = `uc-tab-${m.id}`;
  b.dataset.module = m.id;
  b.setAttribute('role', 'tab');
  b.setAttribute('aria-selected', String(on));
  b.setAttribute('aria-controls', m.panel);
  b.tabIndex = on ? 0 : -1;
  b.append(icon(m.icon, 16), el('span', '', m.title), count(m, f));
  b.addEventListener('click', () => setTab(m.id));
  return b;
}

function card(m, f) {
  const b = el('button', 'uc-card');
  b.type = 'button';
  b.dataset.module = m.id;
  b.setAttribute('aria-haspopup', 'dialog');
  const top = el('span', 'uc-card-top');
  top.append(icon(m.icon, 18));
  const d = dot(m, f);
  if (d) top.append(d);
  b.append(top, el('span', 'uc-card-title', m.title), el('span', 'uc-card-sub', m.status?.(f) || '\u00a0'));
  b.addEventListener('click', () => go(m));
  return b;
}

function renderCompact(mods, f) {
  const panels = mods.filter((m) => m.kind === 'panel');
  const tabs = $('uc-tabs');
  tabs.hidden = panels.length < 2;
  tabs.replaceChildren(...panels.map((m) => pill(m, f)));
  const tools = mods.filter((m) => m.kind === 'dialog');
  const grid = $('uc-tools');
  grid.hidden = !tools.length;
  const cols = tools.length === 4 ? 2 : (Math.min(3, tools.length) || 1);
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.replaceChildren(...tools.map((m) => card(m, f)));
  const foot = $('uc-foot');
  if (foot) { foot.hidden = true; foot.replaceChildren(); }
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
  if (wide) {
    for (const id of ['uc-tabs', 'uc-tools', 'uc-foot']) { const n = $(id); if (n) { n.hidden = true; n.replaceChildren(); } }
    renderNav(mods, f);
  } else {
    $('uc-nav').replaceChildren();
    renderCompact(mods, f);
  }
  const tab = mods.find((m) => m.id === center.tab);
  const panels = mods.filter((m) => m.kind === 'panel');
  $('center-title').textContent = wide && tab ? tab.title : '工作台';
  const bodyEl = dlg.querySelector('.uc-body');
  if (bodyEl) bodyEl.hidden = panels.length === 0;
  for (const m of MODULES) {
    if (m.kind !== 'panel') continue;
    const p = $(m.panel);
    p.hidden = !mods.includes(m) || m.id !== center.tab;
    if (wide) { p.setAttribute('role', 'region'); p.setAttribute('aria-label', m.title); p.removeAttribute('aria-labelledby'); }
    else { p.setAttribute('role', 'tabpanel'); p.setAttribute('aria-labelledby', `uc-tab-${m.id}`); p.removeAttribute('aria-label'); }
  }
  if (keep) dlg.querySelector(keep)?.focus();
}

/* ---------------- keyboard ---------------- */

function tabKeys(e) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const tabs = [...$('uc-tabs').querySelectorAll('[role="tab"]')];
  if (!tabs.length) return;
  const i = Math.max(0, tabs.findIndex((b) => b.dataset.module === center.tab));
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  e.preventDefault();
  setTab(tabs[next].dataset.module, { focus: true });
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
    openConversation: (cid) => { dlg.close(); h.openConversation?.(cid); },
    runTodoWithAi: (todo) => { dlg.close(); h.runTodoWithAi?.(todo); },
    todoToTask: (todo) => { dlg.close(); h.todoToTask?.(todo); },
  };
  initDaily(ctx, $('uc-daily'));
  initTodos(ctx, $('uc-todos'));

  $('open-center')?.addEventListener('click', () => openCenter());
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => {
    center.active = null;
    refreshCenter();
  });
  $('uc-tabs').addEventListener('keydown', tabKeys);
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
