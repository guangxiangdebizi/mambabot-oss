// User center (用户中心): the sidebar's single bottom entry. One sheet holds the owner's daily tasks
// (每日任务, the planner's day plan, see src/planner.js) and todo list (待办清单, src/todos.js), and
// below them the entries that used to fill the bottom of the sidebar: scheduled tasks, device
// monitor, usage and settings, theme and sign out. Those buttons keep their ids, so app.js wires
// them exactly as before; this module only closes the sheet before they open their own.
//
// The sidebar entry carries a one-line summary (today's progress, open todos), refreshed on login,
// every few minutes while the page is visible, and whenever the sheet changes something.
import { initDaily, loadDaily } from './daily.js';
import { initTodos, loadTodos } from './todolist.js';

const $ = (id) => document.getElementById(id);
const TABS = ['daily', 'todos'];
const REFRESH_MS = 5 * 60 * 1000;

let h = null;
const center = { tab: 'daily', summary: null, timer: null, flashTimer: null, loadedAt: 0 };

function tabButtons() {
  return [...document.querySelectorAll('#center-dialog [role="tab"]')];
}

function setTab(tab, { focus = false } = {}) {
  if (!TABS.includes(tab)) return;
  if (tab === 'daily' && center.summary && !center.summary.daily) tab = 'todos';
  center.tab = tab;
  try { localStorage.setItem('aw.ucTab', tab); } catch { /* private mode */ }
  for (const b of tabButtons()) {
    const on = b.dataset.tab === tab;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  }
  $('uc-daily').hidden = tab !== 'daily';
  $('uc-todos').hidden = tab !== 'todos';
  if (tab === 'daily') loadDaily();
  else loadTodos();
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

function summaryText(s) {
  const parts = [];
  const d = s.daily;
  if (d && !d.error) {
    if (!d.planned) parts.push('今日未排');
    else if (d.total && d.done >= d.total) parts.push('今日已全部完成');
    else parts.push(`今日 ${d.done}/${d.total}`);
  }
  if (s.todos) parts.push(s.todos.open ? `待办 ${s.todos.open}` : '待办已清空');
  return parts.join(' · ') || '待办、定时任务和设置';
}

function applySummary(s) {
  center.summary = s;
  $('uc-entry-sub').textContent = summaryText(s);
  const d = s.daily;
  const daily = $('uc-tab-daily');
  daily.hidden = !d;
  $('uc-count-daily').textContent = d?.planned && d.total ? `${d.done}/${d.total}` : '';
  $('uc-count-todos').textContent = s.todos?.open ? String(s.todos.open) : '';
  if (!d && center.tab === 'daily' && $('center-dialog').open) setTab('todos');
}

/** Re-reads the summary for the sidebar entry and the tab counts. */
export async function refreshCenter() {
  try {
    applySummary(await h.api('/api/center'));
    center.loadedAt = Date.now();
  } catch {
    /* the entry keeps its last text; a 401 sends the page to the login screen anyway */
  }
}

export function openCenter(tab) {
  const dlg = $('center-dialog');
  h.closeDrawer();
  if (!dlg.open) dlg.showModal();
  setTab(tab || center.tab);
  refreshCenter();
}

export function initCenter(hooks) {
  h = hooks;
  const dlg = $('center-dialog');
  try { center.tab = TABS.includes(localStorage.getItem('aw.ucTab')) ? localStorage.getItem('aw.ucTab') : 'daily'; } catch { /* default */ }
  const ctx = { api: h.api, confirm: h.confirm, flash, changed: refreshCenter, setCount: (tab, text) => { $(`uc-count-${tab}`).textContent = text; } };
  initDaily(ctx, $('uc-daily'));
  initTodos(ctx, $('uc-todos'));

  $('open-center').addEventListener('click', () => openCenter());
  // The entries at the bottom open sheets of their own: close this one first (capture phase,
  // so it is closed before app.js's handlers open the next one).
  dlg.addEventListener('click', (e) => { if (e.target.closest('[data-go]')) dlg.close(); }, true);
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => refreshCenter());

  const tabs = tabButtons();
  for (const b of tabs) b.addEventListener('click', () => setTab(b.dataset.tab));
  $('uc-tabs').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const shown = tabs.filter((b) => !b.hidden);
    const i = shown.findIndex((b) => b.dataset.tab === center.tab);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? shown.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + shown.length) % shown.length;
    e.preventDefault();
    setTab(shown[next].dataset.tab, { focus: true });
  });

  clearInterval(center.timer);
  center.timer = setInterval(() => { if (!document.hidden && h.isAuthed()) refreshCenter(); }, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && h.isAuthed() && Date.now() - center.loadedAt > 60000) refreshCenter();
  });
}
