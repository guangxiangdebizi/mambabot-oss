// 定时任务 in the sidebar: what the owner's scheduled tasks ran, one row per task, folded away
// until asked for. The server decides which runs belong here (src/scheduled-runs.js): once the
// owner writes in one, it is listed with the other chats.
import { icon } from './icons.js';
import { el, iconButton } from './dom.js';
import { clock, dayLabel, shortTime } from './time.js';
import { isRunTitle } from './sidebar-title.js';
import { getUiConfig, onUiConfigChange } from './ui-prefs.js';

// The fold store's key for the group (project ids never start with '*').
const GROUP_KEY = '*scheduled';
const HISTORY_PAGE = 20;
const PAGE_MAX = 200; // what the server returns, and takes in one batch, at most

/** A chat shown under its task rather than in the lists. */
export function isFoldedRun(conv) {
  return Boolean(conv?.scheduledTask && !conv.scheduledTask.taken && !conv.pinned && !conv.archived && getUiConfig().sidebar?.groupScheduled !== false);
}

const runTime = (at) => `${dayLabel(at)} ${clock(at)}`;

function dot(cls, text) {
  const d = el('span', cls);
  d.title = text;
  return [d, el('span', 'sr-only', text)];
}

/**
 * @param h.state / api / toast / foldStore / refreshList / renderList  as in sidebar.js
 * @param h.hooks    the page's dialogs (openMenu, openTasks)
 * @param h.convRow  draws one chat
 * @param h.selecting  () => whether chats are being picked for a batch
 */
export function createScheduledSection({ state, api, toast, hooks, foldStore, convRow, refreshList, renderList, selecting }) {
  const histories = new Map(); // id of each unfolded task -> { conversations, nextCursor }, null while loading
  const rows = () => state.scheduledTasks || [];
  const failed = (err) => { if (err.status !== 401) toast(err.message); };
  const fetchRuns = (id, limit, before = '') => api(`/api/conversations?task=${encodeURIComponent(id)}&limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`);

  async function allRuns(id) {
    const out = [];
    let cursor = '';
    do {
      const page = await fetchRuns(id, PAGE_MAX, cursor);
      out.push(...page.conversations);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  /** The unfolded histories again, with as many runs as they show now. */
  async function reload() {
    const loaded = await Promise.all([...histories].map(async ([id, h]) => {
      const limit = Math.min(PAGE_MAX, Math.max(HISTORY_PAGE, h?.conversations.length || 0));
      return [id, await fetchRuns(id, limit)];
    }));
    return () => {
      for (const [id, h] of loaded) if (histories.has(id)) histories.set(id, h);
    };
  }

  function taskRow(t) {
    const history = histories.get(t.id);
    const open = histories.has(t.id);
    const li = el('li', 'sched-li');
    const here = !open && isFoldedRun(state.conv) && state.conv.scheduledTask.id === t.id;
    const row = el('div', `conv-li sched-row${here ? ' current' : ''}`);
    const toggle = iconButton(open ? 'chevron-down' : 'chevron-right', `“${t.name}”的历次运行`, 'icon-btn sched-toggle');
    toggle.dataset.task = t.id;
    toggle.setAttribute('aria-expanded', String(open));
    const btn = el('button', 'conv-item sched-open');
    btn.type = 'button';
    btn.dataset.id = t.latest.id;
    btn.dataset.task = t.id;
    if (here && state.conv.id === t.latest.id) btn.setAttribute('aria-current', 'page');
    const label = el('span', 'conv-text');
    label.append(el('span', 'conv-title', t.name));
    const project = t.projectId && state.projects.find((p) => p.id === t.projectId);
    if (project) label.append(el('span', 'conv-snippet', `项目：${project.name}`));
    const time = el('time', 'sched-time', shortTime(t.at));
    time.dateTime = t.at;
    time.title = runTime(t.at);
    btn.append(label, time);
    if (t.approvals) btn.append(...dot('conv-dot-approval', '等待授权'));
    else if (t.running) btn.append(...dot('conv-running', '正在运行'));
    if (t.failed) btn.append(...dot('conv-dot-error', '最近一次运行出错'));
    if (t.unread) btn.append(...dot('conv-dot-unread', `${t.unread} 次运行未读`));
    const more = iconButton('more', `任务“${t.name}”的选项`, 'icon-btn conv-more sched-more');
    more.dataset.task = t.id;
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    row.append(toggle, btn, more);
    li.append(row);
    if (!open) return li;
    const ul = el('ul', 'conv-list sched-runs');
    if (!history) ul.append(el('li', 'conv-empty', '加载中…'));
    for (const c of history?.conversations || []) {
      const at = runTime(c.scheduledTask.at);
      // Every run has its task's name: the time tells them apart, unless the owner renamed one.
      ul.append(isRunTitle(c.title) ? convRow(c, { label: at }) : convRow(c, { note: at }));
    }
    if (history?.nextCursor) {
      const older = el('button', 'proj-fold-toggle sched-older');
      older.type = 'button';
      older.dataset.task = t.id;
      older.append(icon('chevron-down', 14), el('span', '', '更早的运行'));
      const oli = el('li', 'proj-fold-li');
      oli.append(older);
      ul.append(oli);
    }
    li.append(ul);
    return li;
  }

  /** The group, or nothing when no task has run. */
  function section() {
    const list = rows();
    if (!list.length) return [];
    const open = foldStore.isExpanded(GROUP_KEY);
    const box = el('section', 'sched-section');
    box.setAttribute('aria-label', '定时任务');
    const row = el('div', `conv-li${!open && isFoldedRun(state.conv) ? ' current' : ''}`);
    const head = el('button', 'conv-item sched-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(open));
    const label = el('span', 'conv-text');
    label.append(el('span', 'conv-title', '定时任务'));
    head.append(icon(open ? 'chevron-down' : 'chevron-right', 14), icon('clock', 18), label);
    if (list.some((t) => t.approvals)) head.append(...dot('conv-dot-approval', '有任务等待授权'));
    else if (list.some((t) => t.running)) head.append(...dot('conv-running', '有任务正在运行'));
    // A failure the owner has seen stays marked on its task only, or the group would never go quiet.
    if (list.some((t) => t.failed && t.latest.unread)) head.append(...dot('conv-dot-error', '有任务运行出错'));
    if (list.some((t) => t.unread)) head.append(...dot('conv-dot-unread', '有未读的运行'));
    row.append(head);
    box.append(row);
    if (open) {
      const ul = el('ul', 'conv-list sched-list');
      ul.append(...list.map(taskRow));
      box.append(ul);
    }
    return [box];
  }

  const refocus = (selector) => document.querySelector(`#conv-groups ${selector}`)?.focus();

  async function toggleHistory(id) {
    const selector = `.sched-toggle[data-task="${CSS.escape(id)}"]`;
    if (histories.delete(id)) { renderList(); refocus(selector); return; }
    histories.set(id, null);
    renderList();
    refocus(selector);
    try {
      const page = await fetchRuns(id, HISTORY_PAGE);
      if (histories.has(id)) histories.set(id, page);
    } catch (err) {
      histories.delete(id);
      failed(err);
    }
    renderList();
  }

  async function loadOlder(id) {
    const shown = histories.get(id);
    if (!shown?.nextCursor) return;
    try {
      const page = await fetchRuns(id, HISTORY_PAGE, shown.nextCursor);
      if (histories.get(id) !== shown) return; // reloaded meanwhile
      histories.set(id, { conversations: [...shown.conversations, ...page.conversations], nextCursor: page.nextCursor });
      renderList();
    } catch (err) { failed(err); }
  }

  async function markRead(id) {
    try {
      for (const c of await allRuns(id)) {
        if (c.unread) await api(`/api/conversations/${c.id}/read`, { method: 'POST', body: {} });
      }
    } catch (err) { failed(err); }
    await refreshList();
  }

  async function archiveRuns(id) {
    try {
      const ids = (await allRuns(id)).filter((c) => !c.running).map((c) => c.id);
      for (let i = 0; i < ids.length; i += PAGE_MAX) {
        await api('/api/conversations/batch', { method: 'POST', body: { ids: ids.slice(i, i + PAGE_MAX), action: 'archive' } });
      }
      toast(`已归档 ${ids.length} 次运行`);
    } catch (err) { failed(err); }
    await refreshList();
  }

  function menu(anchor, id) {
    const t = rows().find((x) => x.id === id);
    if (!t) return;
    hooks.openMenu(anchor, [
      ...(t.unread ? [{ icon: 'check', label: '全部标为已读', run: () => markRead(id) }] : []),
      ...(t.deleted ? [] : [{ icon: 'clock', label: '任务设置', run: () => { hooks.closeDrawer(); hooks.openTasks({ taskId: id, projectId: t.projectId }); } }]),
      { icon: 'archive', label: '归档全部运行', run: () => archiveRuns(id) },
    ]);
  }

  /** Handles a click inside the group; false for one that is not its business (opening a run). */
  function onClick(e) {
    const hit = (cls) => e.target.closest(cls);
    if (hit('.sched-head')) {
      foldStore.toggle(GROUP_KEY);
      renderList();
      refocus('.sched-head');
      return true;
    }
    const toggle = hit('.sched-toggle') || (selecting() && hit('.sched-open')); // runs are picked one by one
    if (toggle) { toggleHistory(toggle.dataset.task); return true; }
    const older = hit('.sched-older');
    if (older) { loadOlder(older.dataset.task); return true; }
    const more = hit('.sched-more');
    if (more) { menu(more, more.dataset.task); return true; }
    return false;
  }

  /** A task was renamed or deleted. (Its runs announce themselves, as every chat does.) */
  function onTasks(tasks = []) {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    if (rows().some((r) => (byId.has(r.id) ? r.deleted || byId.get(r.id).name !== r.name : !r.deleted))) refreshList();
  }

  let grouped = getUiConfig().sidebar?.groupScheduled;
  onUiConfigChange((cfg) => {
    if (cfg.sidebar?.groupScheduled === grouped) return;
    grouped = cfg.sidebar?.groupScheduled;
    refreshList();
  });

  return {
    section, reload, onClick, onTasks,
    chats: () => [...rows().map((t) => t.latest), ...[...histories.values()].flatMap((h) => h?.conversations || [])],
  };
}
