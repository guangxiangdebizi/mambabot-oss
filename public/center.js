// User center (用户中心): the sidebar's single bottom entry. One sheet holds the owner's daily tasks
// (每日任务, the planner's day plan, see src/planner.js) and todo list (待办清单, src/todos.js), the
// system tools (定时任务, 设备监控, 用量与设置), the theme and signing out.
//
// What it shows is declared in center-modules.js; this file only draws that list, in one of two
// layouts chosen from what the device can do (never from its user agent):
//   wide     a wide screen with a mouse: a ~960px two-column workbench, side navigation on the
//            left (summary, 日常, 系统与工具 with a status line each, theme and sign out at the
//            foot), content on the right. A tool opens over the right pane, so the navigation
//            stays in view and a click on another entry goes straight there.
//   compact  phones, tablets, narrow windows: pill tabs on top, the tools as three cards with a
//            status line near the thumb, and a bottom bar with only the theme (left) and sign
//            out (right), far apart.
// Tools open on top of the center through the dialog navigation stack (dialog-nav.js): ‹ 用户中心,
// Esc or the backdrop come back here, × goes back to the chat.
//
// The sidebar entry carries a one-line summary (today's progress, open todos), refreshed on login,
// every few minutes while the page is visible, and whenever the sheet changes something.
import { initDaily, loadDaily } from './daily.js';
import { initTodos, loadTodos } from './todolist.js';
import { icon } from './icons.js';
import { el } from './dom.js';
import { openFrom } from './dialog-nav.js';
import { GROUPS, MODULES, arrange, readPrefs } from './center-modules.js';
import { isModuleEnabled, onUiConfigChange } from './ui-prefs.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 5 * 60 * 1000;
const LOADERS = { daily: loadDaily, todos: loadTodos };
const THEMES = [['system', '自动'], ['light', '浅色'], ['dark', '深色']];
// Wide layout: room for two columns, and a pointer that can hover (a mouse or trackpad).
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

/** The modules to show now: the owner's arrangement, minus what this server does not have. */
function modules(f = facts()) {
  return arrange(center.prefs).filter((m) => !m.available || m.available(f));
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

/** Puts a tool's sheet over the right pane in the wide layout (dialog-nav.js `place`). */
function placeInset(child, on) {
  const inset = on && dlg.open && layout() === 'wide';
  child.classList.toggle('nav-inset', inset);
  for (const p of ['top', 'left', 'width', 'height']) child.style.removeProperty(p);
  if (!inset) return;
  const r = dlg.querySelector('.uc-main').getBoundingClientRect();
  Object.assign(child.style, { top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px` });
}

/** Opens a module: a panel in place, a tool on top of the center. */
function go(m) {
  if (m.kind === 'panel') { setTab(m.id); return; }
  const child = m.kind === 'dialog' ? $(m.dialog) : null;
  const open = h.open?.[m.open];
  if (!child || !open) return;
  center.active = m.id;
  render();
  openFrom(dlg, child, open, {
    back: '用户中心',
    place: placeInset,
    onBack: () => { center.active = null; render(); refreshCenter(); loadFacts(); },
  });
}

function customize() {
  if (dlg.open) dlg.close();
  h.open?.settings?.('ui');
}

const ACTIONS = { customize };

/** Counts the panels report themselves (today's progress, open todos). */
function setCount(tab, text) {
  center.counts[tab] = text;
  for (const n of dlg.querySelectorAll(`[data-count="${tab}"]`)) n.textContent = text;
}

/** A short message inside the sheet (the page's toast sits under the modal's backdrop). */
function flash(text, tone = 'error') {
  const n = $('uc-flash');
  n.textContent = text;
  n.dataset.tone = tone;
  n.hidden = false;
  clearTimeout(center.flashTimer);
  center.flashTimer = setTimeout(() => { n.hidden = true; }, 3500);
}

function isMinimalCenter() {
  return !['daily', 'todos', 'tasks', 'monitor'].some((id) => isModuleEnabled(id));
}

function summaryText(s) {
  if (isMinimalCenter()) return '外观、模型与界面定制';
  const parts = [];
  const d = s?.daily;
  if (isModuleEnabled('daily') && d && !d.error) {
    if (!d.planned) parts.push('今日未排');
    else if (d.total && d.done >= d.total) parts.push('今日已全部完成');
    else parts.push(`今日 ${d.done}/${d.total}`);
  }
  if (isModuleEnabled('todos') && s?.todos) parts.push(s.todos.open ? `待办 ${s.todos.open}` : '待办已清空');
  return parts.join(' · ') || '系统工具与设置';
}

function updateSidebarEntry() {
  const titleEl = $('open-center')?.querySelector('.uc-entry-title');
  if (titleEl) titleEl.textContent = isMinimalCenter() ? '设置与外观' : '用户中心';
  $('uc-entry-sub').textContent = summaryText(center.summary);
}

function applySummary(s) {
  center.summary = s;
  updateSidebarEntry();
  if (!dlg.open) return;
  if (modules().some((m) => m.id === center.tab)) render();
  else setTab(center.tab); // 每日任务 went away: fall back to the first panel
}

const canRead = () => !center.leaving && h?.isAuthed();

/** Re-reads the summary for the sidebar entry, the counts and the tools' status lines. */
export async function refreshCenter() {
  if (!canRead()) return;
  try {
    applySummary(await h.api('/api/center'));
    center.loadedAt = Date.now();
  } catch {
    /* the entry keeps its last text; a 401 sends the page to the login screen anyway */
  }
}

/** The scheduled tasks, for the 定时任务 status line (next run). */
async function loadFacts() {
  if (!canRead() || !modules().some((m) => m.id === 'tasks')) return;
  try {
    const d = await h.api('/api/tasks');
    center.tasks = { list: d.tasks || [], timezone: d.timezone || '' };
    if (dlg.open) render();
  } catch { /* keeps the last status */ }
}

export function openCenter(tab) {
  h.closeDrawer();
  center.prefs = readPrefs();
  if (!tab && isMinimalCenter()) { h.open?.settings?.(); return; }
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

function themeControl(m, { label }) {
  const box = el('div', 'uc-theme');
  if (label) box.append(el('span', 'uc-theme-label', m.title));
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', m.title);
  const cur = h.getTheme();
  const pick = (v) => {
    h.setTheme(v);
    for (const b of seg.children) {
      const on = b.dataset.theme === v;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  };
  for (const [v, text] of THEMES) {
    const b = el('button', '', text);
    b.type = 'button';
    b.dataset.theme = v;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(v === cur));
    b.tabIndex = v === cur ? 0 : -1;
    b.addEventListener('click', () => pick(v));
    seg.append(b);
  }
  seg.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const i = THEMES.findIndex(([v]) => v === h.getTheme());
    const next = THEMES[(i + (e.key === 'ArrowRight' ? 1 : THEMES.length - 1)) % THEMES.length][0];
    pick(next);
    seg.querySelector(`[data-theme="${next}"]`)?.focus();
  });
  box.append(seg);
  return box;
}

function actionButton(m) {
  const b = el('button', `uc-action${m.danger ? ' danger' : ''}`);
  b.type = 'button';
  b.dataset.module = m.id;
  b.append(icon(m.icon, 18), el('span', '', m.title));
  b.addEventListener('click', () => ACTIONS[m.action]?.());
  return b;
}

const footItems = (items, opts) => items.map((m) => (m.action === 'theme' ? themeControl(m, opts) : actionButton(m)));

function navItem(m, f) {
  const b = el('button', 'uc-nav-item');
  b.type = 'button';
  b.dataset.module = m.id;
  // A click on this entry while a tool covers the right pane goes on to here (dialog-nav.js).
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
  avatar.append(icon('user', 18));
  const who = el('div', 'uc-nav-who');
  who.append(el('strong', '', '用户中心'), el('span', 'uc-nav-summary', center.summary ? summaryText(center.summary) : '正在读取…'));
  head.append(avatar, who);
  const parts = [head];
  for (const g of GROUPS) {
    const items = mods.filter((m) => m.group === g.id);
    if (!items.length) continue;
    const box = el('div', g.foot ? 'uc-nav-foot' : 'uc-nav-group');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', g.title);
    if (g.foot) box.append(...footItems(items, { label: true }));
    else box.append(el('p', 'uc-nav-title', g.title), ...items.map((m) => navItem(m, f)));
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
  b.append(top, el('span', 'uc-card-title', m.title), el('span', 'uc-card-sub', m.status?.(f) || ' '));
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
  const foot = GROUPS.filter((g) => g.foot).flatMap((g) => mods.filter((m) => m.group === g.id));
  $('uc-foot').hidden = !foot.length;
  $('uc-foot').replaceChildren(...footItems(foot, { label: false }));
}

function render() {
  if (!dlg) return;
  const a = document.activeElement;
  const keep = dlg.contains(a) && !a.closest('.uc-panel') ? (a.dataset.module ? `[data-module="${a.dataset.module}"]` : a.dataset.theme ? `[data-theme="${a.dataset.theme}"]` : null) : null;
  const wide = layout() === 'wide';
  const f = facts();
  const mods = modules(f);
  dlg.dataset.layout = wide ? 'wide' : 'compact';
  $('uc-nav').hidden = !wide;
  if (wide) {
    for (const id of ['uc-tabs', 'uc-tools', 'uc-foot']) { $(id).hidden = true; $(id).replaceChildren(); }
    renderNav(mods, f);
  } else {
    $('uc-nav').replaceChildren();
    renderCompact(mods, f);
  }
  const tab = mods.find((m) => m.id === center.tab);
  const panels = mods.filter((m) => m.kind === 'panel');
  $('center-title').textContent = wide && tab ? tab.title : '用户中心';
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
  const ctx = { api: h.api, confirm: h.confirm, flash, changed: refreshCenter, setCount };
  initDaily(ctx, $('uc-daily'));
  initTodos(ctx, $('uc-todos'));

  $('open-center').addEventListener('click', () => openCenter());
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => {
    center.active = null;
    refreshCenter(); // skipped while signing out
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
