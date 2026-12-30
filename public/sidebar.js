// The sidebar: pinned chats (drag to reorder), projects (pinned first, drag to reorder) with
// their chats, then the ungrouped
// chats by date, search, and the project menu. Shares the page's `state`; the page passes in
// what it owns (dialogs, opening a chat, the chat menu) through initSidebar.
import { isConnectionError, reportLost, whenOnline } from './live.js';
import { icon } from './icons.js';
import { el, iconButton } from './dom.js';
import { checkMachine } from './machines.js';
import { titleLine } from './sidebar-title.js';
import { makeSortable } from './sortable.js';
import { getUiConfig } from './ui-prefs.js';
import { createProjectFoldStore, selectVisibleProjectChats, selectVisibleProjects } from './sidebar-collapse.js';
import { activeProjects, archivedProjects, outsideArchive } from './sidebar-archive.js';
import { createProjectMenu } from './sidebar-project-menu.js';
import { appendWorkspaces } from './workspace-mounts.js';
import { createScheduledSection } from './sidebar-scheduled.js';

const $ = (id) => document.getElementById(id);
const ui = {
  groups: $('conv-groups'), convEmpty: $('conv-empty'), search: $('search'),
  filters: $('sb-filters'), batch: $('sb-batch'),
};
const FILTERS = [
  ['', '全部'], ['running', '运行中'], ['approval', '待审批'], ['unread', '未读'],
];
// The fold store's key for the project list itself (project ids never start with '*').
const PROJECT_LIST_KEY = '*projects';
let batchMode = false;
const selectedIds = new Set();

// Set by initSidebar.
let state;
let api;
let toast;
let showBanner;
let updateChrome;
let store;
let hooks = {};
let sorter = null;
let renderLater = false; // a re-render asked for during a drag, done when it ends
let foldStore = null;
let projectMenu = null;
let scheduled = null;

const LIST_PAGE = 40;
// Without a search or filter the main list holds ungrouped active chats; projects list their own,
// and scheduled runs are rows of their own (`scheduled`, sidebar-scheduled.js).
const listQuery = (extra) => {
  const p = new URLSearchParams({ limit: String(extra.limit || LIST_PAGE) });
  const f = state.listFilter || '';
  if (f === 'archived') p.set('archived', '1');
  else if (f) p.set('state', f);
  if (state.query.trim()) p.set('q', state.query.trim());
  else if (!f) { p.set('project', 'none'); p.set('pinned', '0'); p.set('scheduled', 'tasks'); }
  if (extra.before) p.set('before', extra.before);
  return `/api/conversations?${p}`;
};
// Pinned chats and scheduled runs have their own sections, except those of an archived project:
// they are listed in it.
const projectChats = (p) => api(`/api/conversations?project=${encodeURIComponent(p.id)}${p.archived ? '' : '&pinned=0&scheduled=0'}`).then((d) => d.conversations);

export function findConv(id) {
  return state.conversations.find((c) => c.id === id) || (state.pinnedConvs || []).find((c) => c.id === id)
    || [...state.projectConvs.values()].flat().find((c) => c.id === id) || scheduled?.chats().find((c) => c.id === id) || null;
}
export const findProject = (id) => (id && state.projects.find((p) => p.id === id)) || null;
/** Project of the open chat (or of the new chat being drafted). */
export const currentProject = () => findProject(state.conv ? state.conv.projectId : state.draftProject);

/** Reloads the top of the history, keeping as many rows as are already loaded. */
export async function refreshList() {
  const seq = (state.listSeq = (state.listSeq || 0) + 1);
  try {
    const limit = Math.min(200, Math.max(LIST_PAGE, state.conversations.length));
    const [data, proj, pins] = await Promise.all([api(listQuery({ limit })), api('/api/projects'), api('/api/conversations?pinned=1')]);
    const open = state.query.trim() ? [] : proj.projects.filter((p) => state.openProjects.has(p.id));
    const [showRuns, ...lists] = await Promise.all([scheduled.reload(), ...open.map(async (p) => [p.id, await projectChats(p)])]);
    if (seq !== state.listSeq) return;
    showRuns();
    if (data.scheduledTasks || !(state.query.trim() || state.listFilter)) state.scheduledTasks = data.scheduledTasks || [];
    state.conversations = data.conversations;
    state.pinnedConvs = pins.conversations;
    state.listCursor = data.nextCursor;
    state.projects = proj.projects;
    state.mounts = proj.mounts || [];
    state.defaultDir = proj.defaultDir;
    state.projectConvs = new Map(lists);
  } catch (err) {
    if (isConnectionError(err)) {
      reportLost();
      whenOnline().then(refreshList);
    } else if (err.status !== 401) showBanner(err.message, 'error');
  }
  renderList();
  updateChrome();
  checkRemoteProjects();
}

/** Online state of the machines remote projects live on (each checked at most once a minute). */
function checkRemoteProjects() {
  const ids = [...new Set(state.projects.filter((p) => p.remote).map((p) => p.remote.machineId))];
  for (const id of ids) checkMachine(id);
}

/** Next page when the sidebar is scrolled to its end. */
async function loadMoreList() {
  if (!state.listCursor || state.listLoading) return;
  state.listLoading = true;
  const seq = state.listSeq;
  try {
    const data = await api(listQuery({ before: state.listCursor }));
    if (seq !== state.listSeq) return;
    const known = new Set(state.conversations.map((c) => c.id));
    state.conversations.push(...data.conversations.filter((c) => !known.has(c.id)));
    state.listCursor = data.nextCursor;
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  } finally {
    state.listLoading = false;
  }
  renderList();
}

const listObserver = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting)) loadMoreList();
}, { root: document.querySelector('.conv-nav'), rootMargin: '0px 0px 200px 0px' });

function groupOf(iso) {
  const d = new Date(iso);
  const day = new Date(); day.setHours(0, 0, 0, 0);
  const diff = (day - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000;
  if (diff <= 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff < 7) return '过去 7 天';
  if (diff < 30) return '过去 30 天';
  return `${d.getFullYear()}年${d.getMonth() + 1}月`;
}

function pinBadge() {
  const pin = el('span', 'proj-pin');
  pin.title = '已置顶';
  pin.append(icon('pin', 14), el('span', 'sr-only', '已置顶'));
  return pin;
}

function sharedBadge(n, chats) {
  const b = el('span', 'proj-shared');
  b.title = `和 ${n} 位成员共享${chats ? '，他们能看到这里的对话' : ''}`;
  b.append(icon('users', 15), el('span', 'sr-only', b.title));
  return b;
}

/** Pinned chats above the others, in the owner's order (drag to reorder). */
function pinnedSection() {
  // `pinned` is checked here too: a server without pinning ignores ?pinned=1 and lists every chat.
  const chats = outsideArchive((state.pinnedConvs || []).filter((c) => c.pinned), state.projects);
  const box = el('div', `pin-section${chats.length ? '' : ' pin-section-empty'}`);
  const ul = el('ul', 'conv-list pin-list');
  ul.dataset.sortGroup = 'chats';
  if (!chats.length) ul.append(el('li', 'pin-empty', '把对话拖到这里置顶'));
  for (const c of chats) {
    const li = convRow(c);
    li.dataset.sortId = c.id;
    ul.append(li);
  }
  const title = el('h2', 'conv-group-title pin-title');
  title.append(icon('pin', 13), el('span', '', '置顶对话'));
  box.append(title, ul);
  return [box];
}

/** `label` stands in for the title, `note` for the line under it. */
function convRow(c, { inProject = false, label: name = '', note = '' } = {}) {
  const li = el('li', `conv-li${state.conv?.id === c.id ? ' current' : ''}`);
  if (batchMode) {
    const chk = el('input', 'conv-chk');
    chk.type = 'checkbox';
    chk.checked = selectedIds.has(c.id);
    chk.dataset.batchId = c.id;
    chk.setAttribute('aria-label', `选择“${c.title || '新对话'}”`);
    li.append(chk);
  }
  const btn = el('button', 'conv-item');
  btn.type = 'button';
  btn.dataset.id = c.id;
  if (c.matchedMessageId) btn.dataset.around = c.matchedMessageId;
  if (state.conv?.id === c.id) btn.setAttribute('aria-current', 'page');
  const label = el('span', 'conv-text');
  label.append(name ? el('span', 'conv-title', name) : titleLine(c.title || '新对话'));
  // Searching, filtered, or in the pinned section, a chat names its project.
  const project = !inProject && (state.query.trim() || state.listFilter || c.pinned) && findProject(c.projectId);
  if (c.snippet || note || project) label.append(el('span', 'conv-snippet', c.snippet || note || `项目：${project.name}`));
  btn.append(label);
  if (c.pinned) btn.append(pinBadge());
  if (c.waiting) {
    btn.append(el('span', 'conv-snippet', c.waiting === 'queued' ? '排队中' : '待重试'));
  } else if (c.activityState === 'approval') {
    const dot = el('span', 'conv-dot-approval');
    dot.title = `有 ${c.approvals || 1} 项等待授权`;
    btn.append(dot, el('span', 'sr-only', '等待授权'));
  } else if (c.running) {
    const dot = el('span', 'conv-running');
    dot.title = '回复中';
    btn.append(dot, el('span', 'sr-only', '回复中'));
  } else if (c.activityState === 'error') {
    const dot = el('span', 'conv-dot-error');
    dot.title = '最近一条回复出错';
    btn.append(dot, el('span', 'sr-only', '回复出错'));
  } else if (c.unread) {
    const dot = el('span', 'conv-dot-unread');
    dot.title = '有新回复未读';
    btn.append(dot, el('span', 'sr-only', '未读'));
  }
  const more = iconButton('more', `“${c.title || '新对话'}”的选项`, 'icon-btn conv-more');
  more.dataset.id = c.id;
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  li.append(btn, more);
  return li;
}

/** The projects in use, or (in the archive view) the archived ones: no new chats, no sorting. */
function projectSection({ archived = false } = {}) {
  const projects = archived ? archivedProjects(state.projects) : activeProjects(state.projects);
  const heading = archived ? '已归档的项目' : '项目';
  const box = el('section', 'proj-section');
  box.setAttribute('aria-label', heading);
  const head = el('div', 'proj-head');
  head.append(el('h2', 'conv-group-title', heading));
  if (!archived) {
    const add = iconButton('folder-plus', '新建项目', 'icon-btn proj-add');
    add.dataset.action = 'new-project';
    head.append(add);
  }
  box.append(head);
  // Pinned projects first, each group in its own list: dragging reorders within a group.
  const pinned = el('ul', 'conv-list proj-list proj-pinned');
  const ul = el('ul', 'conv-list proj-list');
  if (!projects.length) {
    const li = el('li', 'conv-li');
    const b = el('button', 'conv-item proj-empty');
    b.type = 'button';
    b.dataset.action = 'new-project';
    b.append(icon('folder-plus', 18), el('span', 'conv-text', '新建项目'));
    li.append(b);
    ul.append(li);
  }
  const shown = selectVisibleProjects(projects, {
    expanded: archived || Boolean(foldStore?.isExpanded(PROJECT_LIST_KEY)),
    openIds: state.openProjects,
    currentId: state.conv ? state.conv.projectId : state.draftProject,
  });
  for (const p of shown.visible) {
    const open = state.openProjects.has(p.id);
    const li = el('li', 'proj-li');
    if (!archived) li.dataset.sortId = p.id;
    const row = el('div', `conv-li${!state.conv && state.draftProject === p.id ? ' current' : ''}`);
    const btn = el('button', 'conv-item proj-item');
    btn.type = 'button';
    btn.dataset.project = p.id;
    btn.setAttribute('aria-expanded', String(open));
    btn.title = p.remote ? `${p.remote.machine || '远程机器'}：${p.remote.display}` : p.dir;
    const label = el('span', 'conv-text');
    label.append(el('span', 'conv-title', p.name));
    // A project on one of the owner's computers names the machine, and says when it is offline.
    if (p.remote) label.append(el('span', `conv-snippet proj-machine${p.remote.online === false ? ' offline' : ''}`, `${p.remote.machine || '远程机器（已删除）'}${p.remote.online === false ? ' · 暂时连不上' : ''}`));
    btn.append(icon(open ? 'chevron-down' : 'chevron-right', 14), icon(p.remote ? 'monitor' : 'folder', 18), label);
    if (p.members) btn.append(sharedBadge(p.members, p.chatsShared));
    if (p.pinned) btn.append(pinBadge());
    if (p.running && !open) btn.append(el('span', 'conv-running'));
    const more = iconButton('more', `项目“${p.name}”的选项`, 'icon-btn conv-more proj-more');
    more.dataset.project = p.id;
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    row.append(btn, more);
    li.append(row);
    if (open) {
      const sub = el('ul', 'conv-list proj-chats');
      if (!archived) {
        const nb = el('button', 'conv-item proj-new');
        nb.type = 'button';
        nb.dataset.project = p.id;
        nb.append(icon('compose', 16), el('span', 'conv-text', '新对话'));
        const nli = el('li', 'conv-li');
        nli.append(nb);
        sub.append(nli);
      }
      const chats = state.projectConvs.get(p.id);
      if (!chats) {
        sub.append(el('li', 'conv-empty', '加载中…'));
      } else if (archived && !chats.length) {
        sub.append(el('li', 'conv-empty', '没有对话'));
      } else {
        const limit = getUiConfig().sidebar?.projectChatLimit ?? 5;
        const { visible, hiddenCount, expandable, expanded } = selectVisibleProjectChats(chats, {
          limit,
          expanded: Boolean(foldStore?.isExpanded(p.id)),
          activeConvId: state.conv?.id || null,
          selectedIds: batchMode ? selectedIds : null,
        });
        for (const c of visible) sub.append(convRow(c, { inProject: true }));
        if (expandable) {
          const fli = el('li', 'proj-fold-li');
          const fb = el('button', 'proj-fold-toggle');
          fb.type = 'button';
          fb.dataset.project = p.id;
          fb.setAttribute('aria-expanded', String(expanded));
          fb.append(
            icon(expanded ? 'chevron-up' : 'chevron-down', 14),
            el('span', '', expanded ? '收起更早的对话' : `展开更多（还有 ${hiddenCount} 个）`),
          );
          fli.append(fb);
          sub.append(fli);
        }
      }
      li.append(sub);
    }
    (p.pinned && !archived ? pinned : ul).append(li);
  }
  if (pinned.children.length) box.append(pinned);
  box.append(ul);
  if (shown.expandable && !archived) {
    const all = el('button', 'proj-fold-toggle proj-list-fold');
    all.type = 'button';
    all.dataset.project = PROJECT_LIST_KEY;
    all.setAttribute('aria-expanded', String(shown.expanded));
    all.append(
      icon(shown.expanded ? 'chevron-up' : 'chevron-down', 14),
      el('span', '', shown.expanded ? '收起项目' : `其余 ${shown.hiddenCount} 个项目`),
    );
    box.append(all);
  }
  if (!archived) appendWorkspaces(box, { ...hooks, refreshList });
  return box;
}

function renderFilterBar() {
  if (!ui.filters) return;
  const f = state.listFilter || '';
  const all = [...state.conversations, ...(state.scheduledTasks || []), ...(state.pinnedConvs || []), ...[...state.projectConvs.values()].flat()];
  const hasAny = all.length > 0 || archivedProjects(state.projects).length > 0 || Boolean(f) || batchMode;
  ui.filters.hidden = !hasAny;
  if (!hasAny) return;
  ui.filters.replaceChildren();
  const pill = (label, pressed, run) => {
    const el_ = el('button', 'sb-pill', label);
    el_.type = 'button';
    el_.setAttribute('aria-pressed', String(pressed));
    el_.addEventListener('click', run);
    ui.filters.append(el_);
  };
  // The state filters are exclusive with the archive, so the archive view offers only the way back.
  for (const [id, label] of f === 'archived' ? [FILTERS[0], ['archived', '已归档']] : FILTERS) pill(label, f === id, () => setFilter(id));
  const more = iconButton('more', '归档与多选', 'sb-pill sb-pill-more');
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', () => hooks.openMenu(more, [
    { icon: 'archive', label: f === 'archived' ? '返回全部对话' : '已归档', run: () => setFilter(f === 'archived' ? '' : 'archived') },
    { icon: 'check', label: batchMode ? '完成多选' : '多选对话', run: toggleBatch },
  ]));
  ui.filters.append(more);
}

function toggleBatch() {
  batchMode = !batchMode;
  selectedIds.clear();
  renderList();
}

function setFilter(id) {
  if (state.listFilter === id) return;
  state.listFilter = id;
  state.conversations = [];
  state.listCursor = null;
  refreshList();
}

function renderBatchBar() {
  if (!ui.batch) return;
  ui.batch.hidden = !batchMode;
  if (!batchMode) return;
  const n = selectedIds.size;
  const runBatch = async (action) => {
    if (!n) return;
    if (action === 'delete' && !(await hooks.confirmDialog('批量删除对话？', `将永久删除已选的 ${n} 个对话（运行中的会自动跳过）。`))) return;
    try {
      const res = await api('/api/conversations/batch', { method: 'POST', body: { ids: [...selectedIds], action } });
      selectedIds.clear();
      batchMode = false;
      await refreshList();
      toast(`已处理 ${res.affected.length} 个对话${res.skipped?.length ? `（跳过 ${res.skipped.length} 个运行中）` : ''}`);
    } catch (err) { if (err.status !== 401) toast(err.message); }
  };
  ui.batch.replaceChildren(
    el('span', 'sb-batch-count', `已选 ${n}`),
    ...(state.listFilter === 'archived'
      ? [Object.assign(el('button', 'link-btn', '取消归档'), { type: 'button', disabled: !n, onclick: () => runBatch('unarchive') })]
      : [Object.assign(el('button', 'link-btn', '归档'), { type: 'button', disabled: !n, onclick: () => runBatch('archive') })]),
    Object.assign(el('button', 'link-btn danger-text', '删除'), { type: 'button', disabled: !n, onclick: () => runBatch('delete') }),
    Object.assign(el('button', 'link-btn', '完成'), { type: 'button', onclick: toggleBatch }),
  );
}

export function renderList() {
  if (sorter?.active()) { renderLater = true; return; }
  renderLater = false;
  renderFilterBar();
  renderBatchBar();
  const q = state.query.trim();
  const f = state.listFilter || '';
  const flat = Boolean(q || f);
  const list = state.conversations;
  listObserver.disconnect();
  ui.groups.replaceChildren();
  ui.convEmpty.hidden = true;
  if (!flat) ui.groups.append(projectSection(), ...pinnedSection(), ...scheduled.section());
  const away = f === 'archived' && !q && archivedProjects(state.projects).length > 0;
  if (away) ui.groups.append(projectSection({ archived: true }));
  if (!list.length && !away) {
    const msg = q ? '没有匹配的对话' : f === 'archived' ? '没有已归档对话' : f ? '当前筛选下没有对话' : (activeProjects(state.projects).length ? '项目之外还没有对话' : '还没有对话');
    ui.groups.append(el('p', 'conv-empty', msg));
  }
  let group = null;
  let ul = null;
  for (const c of list) {
    const g = groupOf(c.updatedAt);
    if (g !== group) {
      group = g;
      ui.groups.append(el('h2', 'conv-group-title', g));
      ul = el('ul', 'conv-list');
      // Any chat can be dragged up into 置顶对话 (search/filter results stay as found).
      if (!flat) ul.dataset.sortGroup = 'chats';
      ui.groups.append(ul);
    }
    const row = convRow(c);
    if (!flat) row.dataset.sortId = c.id;
    ul.append(row);
  }
  if (state.listCursor) {
    const moreBtn = el('button', 'list-more', state.listLoading ? '加载中…' : '加载更多对话');
    moreBtn.type = 'button';
    moreBtn.addEventListener('click', loadMoreList);
    ui.groups.append(moreBtn);
    listObserver.observe(moreBtn);
  }
}

export function saveOpenProjects() {
  store.set('aw.projOpen', JSON.stringify([...state.openProjects]));
}

async function toggleProject(id) {
  if (state.openProjects.delete(id)) {
    saveOpenProjects();
    renderList();
    return;
  }
  state.openProjects.add(id);
  saveOpenProjects();
  renderList();
  try {
    state.projectConvs.set(id, await projectChats(findProject(id) || { id }));
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  }
  renderList();
  ui.groups.querySelector(`.proj-item[data-project="${CSS.escape(id)}"]`)?.focus();
}

/** A drag ended: store the new order (pinned group, then the rest). */
async function saveOrder(list, ids) {
  if (renderLater || !ids) renderList();
  if (!ids) return;
  const moved = new Set(ids);
  const byId = new Map(state.projects.map((p) => [p.id, p]));
  const next = ids.map((id) => byId.get(id)).filter(Boolean);
  state.projects = state.projects.map((p) => (moved.has(p.id) ? next.shift() : p));
  try {
    const res = await api('/api/projects/order', { method: 'PUT', body: { ids: state.projects.map((p) => p.id) } });
    state.projects = res.projects;
  } catch (err) {
    if (err.status !== 401) toast(`排序没有保存：${err.message}`);
    await refreshList();
  }
}

/** The scheduled tasks changed (tasks event). */
export const onSidebarTasks = (tasks) => scheduled?.onTasks(tasks);

/** Pin or unpin a chat (its menu); pinned chats sit in their own section at the top. */
export async function setChatPinned(id, pinned) {
  try {
    await api(`/api/conversations/${id}`, { method: 'PATCH', body: { pinned } });
    await refreshList();
    toast(pinned ? '已置顶' : '已取消置顶');
  } catch (err) {
    if (err.status !== 401) toast(err.message);
  }
}

/**
 * A chat was dropped. Into 置顶对话: pinned there, at that place. From 置顶对话 into the other chats:
 * unpinned. Among the other chats nothing changes (they are ordered by time).
 */
async function dropChat(list, ids, { id, from }) {
  const toPinned = list.classList.contains('pin-list');
  const wasPinned = from.classList.contains('pin-list');
  if (!ids || (!toPinned && !wasPinned)) { renderList(); return; }
  try {
    if (toPinned !== wasPinned) await api(`/api/conversations/${id}`, { method: 'PATCH', body: { pinned: toPinned } });
    if (toPinned) await api('/api/conversations/order', { method: 'PUT', body: { ids } });
    if (toPinned !== wasPinned) toast(toPinned ? '已置顶' : '已取消置顶');
  } catch (err) {
    if (err.status !== 401) toast(`没有保存：${err.message}`);
  }
  await refreshList();
}

/**
 * @param h.state  the page's shared state
 * @param h.api / toast / showBanner / updateChrome / store  the page's helpers
 * @param h.openMenu / askName / confirmDialog  its dialogs
 * @param h.newChat / openFiles / newProject / openConversation / convMenu / closeDrawer / render
 */
export function initSidebar(h) {
  ({ state, api, toast, showBanner, updateChrome, store } = h);
  hooks = h;
  foldStore = createProjectFoldStore(store);
  projectMenu = createProjectMenu({ state, api, toast, hooks, foldStore, findProject, currentProject, refreshList, renderList, saveOpenProjects });
  scheduled = createScheduledSection({ state, api, toast, hooks, foldStore, convRow, refreshList, renderList, selecting: () => batchMode });
  sorter = makeSortable(ui.groups, {
    handle: '.proj-item, [data-sort-group] .conv-item',
    scroller: document.querySelector('.conv-nav'),
    onEnd: (list, ids, drop) => (list.dataset.sortGroup ? dropChat(list, ids, drop) : saveOrder(list, ids)),
  });
  ui.groups.addEventListener('click', (e) => {
    const chk = e.target.closest('.conv-chk');
    if (chk) {
      const cid = chk.dataset.batchId;
      if (chk.checked) selectedIds.add(cid); else selectedIds.delete(cid);
      renderBatchBar();
      return;
    }
    if (scheduled.onClick(e)) return;
    if (e.target.closest('[data-action="new-project"]')) { hooks.newProject(); return; }
    const pmore = e.target.closest('.proj-more');
    if (pmore) { projectMenu(pmore, pmore.dataset.project); return; }
    const pnew = e.target.closest('.proj-new');
    if (pnew) { hooks.newChat(pnew.dataset.project); return; }
    const pfold = e.target.closest('.proj-fold-toggle');
    if (pfold) {
      const pid = pfold.dataset.project;
      foldStore?.toggle(pid);
      renderList();
      ui.groups.querySelector(`.proj-fold-toggle[data-project="${CSS.escape(pid)}"]`)?.focus();
      return;
    }
    const pitem = e.target.closest('.proj-item');
    if (pitem) { toggleProject(pitem.dataset.project); return; }
    const more = e.target.closest('.conv-more');
    if (more) { hooks.convMenu(more, more.dataset.id); return; }
    const btn = e.target.closest('.conv-item');
    if (!btn) return;
    if (batchMode) {
      const cid = btn.dataset.id;
      if (selectedIds.has(cid)) selectedIds.delete(cid); else selectedIds.add(cid);
      renderList();
      return;
    }
    hooks.closeDrawer();
    const around = btn.dataset.around || null;
    // One that could not be read is not open yet: choosing it is another try.
    if (btn.dataset.id !== state.conv?.id || around || state.conv.failed) hooks.openConversation(btn.dataset.id, around ? { around } : {});
  });
  let searchTimer = null;
  ui.search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = ui.search.value;
      state.conversations = [];
      state.listCursor = null;
      refreshList();
    }, 250);
  });
}
