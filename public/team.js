// The page of a project's members (/team): sign in with an invite link, then tasks, files and
// activity of the projects they are in. It talks to /api/team only; the owner's app is a
// different page with a different sign-in.
import { el } from './dom.js';
import { icon } from './icons.js';
import { closePops, initPopoverUi, openMenu, toast } from './popover-ui.js';
import { createTeamFiles } from './team-files-view.js';
import { activityList, askForm, button, createTaskBoard } from './team-view.js';

const $ = (id) => document.getElementById(id);
const TABS = [['tasks', '任务'], ['files', '文件'], ['activity', '动态']];
const ROLE = { editor: '可编辑', viewer: '可看' };
const EVERY_MS = 15000;

const st = { me: null, projects: [], id: null, data: null, tab: 'tasks', aboutOpen: true };
const canEdit = () => st.data?.me.role === 'editor';

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
async function api(path, { method = 'GET', body, raw, signal } = {}) {
  let res;
  try {
    res = await fetch(`/api/team${path}`, {
      method, signal, credentials: 'same-origin',
      headers: raw ? { 'Content-Type': 'application/octet-stream' } : body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: raw || (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('连不上服务器，请检查网络', 0);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error || `请求失败（${res.status}）`, res.status);
  return data;
}
const at = (rest = '') => `/projects/${st.id}${rest}`;

/* ---------- getting in ---------- */

function gate(title, text, action = null) {
  $('space').hidden = true;
  $('gate').hidden = false;
  const card = el('div', 'login-card');
  const logo = el('img', 'login-logo');
  logo.src = '/icon.svg';
  logo.alt = '';
  logo.width = 44;
  logo.height = 44;
  card.append(logo, el('h1', 'login-title', title), el('p', 'login-hint', text));
  if (action) card.append(action);
  $('gate').replaceChildren(card);
}
const noWayIn = (text = '请用项目主人发给你的邀请链接打开。链接用过或过期了，让对方重新发一个就行。') => gate('还没有加入项目', text);

async function start() {
  const link = location.hash.slice(1);
  if (link) {
    // The link is a key: keep it out of the history and the address bar.
    history.replaceState(null, '', location.pathname);
    try {
      const { name, projects } = await api('/invite', { method: 'POST', body: { link } });
      const go = button('进入项目', 'btn btn-primary btn-block', async () => {
        go.disabled = true;
        try {
          await api('/join', { method: 'POST', body: { link } });
          await enter();
        } catch (err) { go.disabled = false; toast(err.message); }
      });
      gate(`${name}，你好`, `你被邀请一起做「${projects.join('」「')}」。你能看到这个项目的文件、任务和动态。`, go);
      return;
    } catch (err) {
      if (!(await enter())) noWayIn(err.message);
      else toast(err.message);
      return;
    }
  }
  if (!(await enter())) noWayIn();
}

async function enter() {
  try {
    const { me, projects } = await api('/me');
    Object.assign(st, { me, projects });
  } catch (err) {
    if (err.status === 401) return false;
    gate('暂时打不开', err.message, button('重试', 'btn btn-primary', () => start()));
    return true;
  }
  if (!st.projects.length) { noWayIn('你现在不在任何共享项目里。需要的话请联系项目主人。'); return true; }
  const last = localStorage.getItem('jt.project');
  await openProject(st.projects.some((p) => p.id === last) ? last : st.projects[0].id);
  return true;
}

async function openProject(id) {
  if (st.id !== id) files.reset();
  st.id = id;
  st.data = null;
  localStorage.setItem('jt.project', id);
  $('gate').hidden = true;
  $('space').hidden = false;
  render();
  await refresh();
}

/* ---------- inside a project ---------- */

let looking = null;
/** The project as it is now; also how a removed member or a changed role is noticed. */
async function refresh({ quiet = false } = {}) {
  const id = st.id;
  looking?.abort();
  const mine = looking = new AbortController();
  try {
    const data = await api(at(), { signal: mine.signal });
    if (st.id !== id) return;
    const same = quiet && JSON.stringify(data) === JSON.stringify(st.data);
    st.data = data;
    if (!same) render();
  } catch (err) {
    if (err.name === 'AbortError') return;
    if (err.status === 401) noWayIn('登录已经失效，请让项目主人重新发一个链接。');
    else if (err.status === 404) enter().catch(() => {});
    else if (!quiet) toast(err.message);
  }
}

const board = createTaskBoard({
  me: () => ({ id: st.me.id, owner: false, canEdit: canEdit() }),
  add: async (values) => { await api(at('/tasks'), { method: 'POST', body: values }); await refresh(); },
  step: async (id, body) => {
    try { await api(at(`/tasks/${id}`), { method: 'PATCH', body }); } finally { refresh({ quiet: true }); }
    if (body.action === 'submit') files.recent.length = 0;
  },
  openFile: (path) => { st.tab = 'files'; files.open(path); render(); },
  recent: () => files.recent,
  toast,
});
const files = createTeamFiles({
  api, at, toast, askForm, openMenu, canEdit, base: () => `/api/team${at()}`, pick: $('pick'),
  changed: () => { if (st.tab === 'files') render(); },
});
board.onRedraw((id) => { render(); if (id) document.querySelector(`.jt-task-main[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }); });

function aboutBox(text) {
  const box = el('details', 'jt-about-box');
  box.open = st.aboutOpen;
  box.addEventListener('toggle', () => { st.aboutOpen = box.open; });
  box.append(el('summary', '', '项目说明'), el('p', 'jt-text', text));
  return box;
}

let shown = '';
function render() {
  const p = st.projects.find((x) => x.id === st.id);
  document.title = `${p?.name || '共享项目'} · 共享项目`;
  $('project').replaceChildren(el('span', '', p?.name || ''), ...(st.projects.length > 1 ? [icon('chevron-down', 16)] : []));
  $('project').disabled = st.projects.length < 2;
  $('role').textContent = ROLE[st.data?.me.role] || '';
  $('role').hidden = !st.data;
  $('tabs').replaceChildren(...TABS.map(([id, label]) => {
    const b = button(label, '', () => { st.tab = id; files.leave(); render(); });
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(st.tab === id));
    return b;
  }));
  const view = $('view');
  const key = `${st.id}:${st.tab}`;
  const top = shown === key ? view.scrollTop : 0;
  shown = key;
  if (!st.data) { view.replaceChildren(el('p', 'jt-empty', '加载中…')); return; }
  if (st.tab === 'files') { files.render(view); return; }
  const parts = st.tab === 'tasks' ? [...(st.data.about ? [aboutBox(st.data.about)] : []), board.render(st.data.tasks)] : [activityList(st.data.activity)];
  view.replaceChildren(...parts);
  view.scrollTop = top;
}

/* ---------- the member's own things ---------- */

/** Texts to take elsewhere, each with its own copy button. `blocks`: [label, value]. */
function showTexts(title, text, blocks, note) {
  const dlg = el('dialog', 'dialog jt-form');
  dlg.append(el('h2', 'dialog-title', title), el('p', 'dialog-text', text));
  for (const [label, value] of blocks) {
    const box = el('textarea', 'jt-code');
    box.readOnly = true;
    box.rows = Math.min(6, value.split('\n').reduce((n, line) => n + Math.ceil(line.length / 42), 0));
    box.value = value;
    box.setAttribute('aria-label', label);
    const copy = button('复制', 'btn btn-primary btn-sm', async () => {
      try { await navigator.clipboard.writeText(value); toast('已复制'); } catch { box.focus(); box.select(); toast('请长按或按 Ctrl+C 复制'); }
    }, 'copy');
    const head = el('div', 'jt-code-head');
    head.append(el('span', 'field-label', label), copy);
    dlg.append(head, box);
  }
  if (note) dlg.append(el('p', 'jt-hint', note));
  const close = button('关闭', 'btn btn-ghost', () => dlg.close());
  close.autofocus = true;
  const acts = el('div', 'dialog-actions');
  acts.append(close);
  dlg.append(acts);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  dlg.scrollTop = 0;
}

const connect = () => askForm({
  title: '接入我的 AI',
  text: st.data.ai
    ? '你已经生成过接入密钥。重新生成后旧的立即失效，要在自己的 AI 里换成新的。'
    : '让你自己电脑上的 Claude Code 或 Codex 直接读这个项目的文件、认领和交付任务。用的是你自己的 AI 账号和额度。',
  ok: '生成接入命令',
  send: async () => {
    const { key } = await api(at('/key'), { method: 'POST' });
    const url = `${location.origin}/api/team/mcp`;
    refresh({ quiet: true });
    showTexts('接入我的 AI', '选你用的那个。接好后对 AI 说“看看共享项目有什么任务”。', [
      ['Claude Code：在终端运行', `claude mcp add --scope user --transport http mambabot-project ${url} --header "Authorization: Bearer ${key}"`],
      ['Codex：加到 ~/.codex/config.toml 末尾', `[mcp_servers.mambabot-project]\nurl = "${url}"\nhttp_headers = { Authorization = "Bearer ${key}" }`],
    ], '密钥只显示这一次，等同于你在这个项目里的权限，不要发给别人。');
  },
});

$('project').addEventListener('click', () => openMenu($('project'), st.projects.map((p) => ({
  icon: p.id === st.id ? 'check' : 'folder', label: p.name, run: () => openProject(p.id),
}))));
$('more').append(icon('more'));
$('more').addEventListener('click', () => openMenu($('more'), [
  { icon: 'sparkles', label: st.data?.ai ? '重新接入我的 AI' : '接入我的 AI', run: connect },
  ...(st.data?.ai ? [{
    icon: 'x', label: '停用我的 AI 接入', run: async () => {
      try { await api(at('/key'), { method: 'DELETE' }); await refresh(); toast('已停用'); } catch (err) { toast(err.message); }
    },
  }] : []),
  {
    icon: 'monitor', label: '在其他设备打开', run: async () => {
      try {
        const { link } = await api('/device-link', { method: 'POST' });
        showTexts('在其他设备打开', '把链接发到你的手机或电脑上打开，15 分钟内有效，只能用一次。', [['链接', `${location.origin}/team#${link}`]]);
      } catch (err) { toast(err.message); }
    },
  },
  {
    icon: 'logout', label: '退出登录', run: () => askForm({
      title: '退出登录？', text: '退出后要让项目主人重新发链接才能进来。', ok: '退出',
      send: async () => { await api('/logout', { method: 'POST' }); location.reload(); },
    }),
  },
]));
$('pop-scrim').addEventListener('click', () => closePops(true));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('menu-pop').hidden) closePops(true); });
initPopoverUi();

const look = () => { if (!document.hidden && st.id && !$('space').hidden && !document.querySelector('dialog[open]')) refresh({ quiet: true }); };
setInterval(look, EVERY_MS);
document.addEventListener('visibilitychange', look);
window.addEventListener('beforeunload', (e) => { if (files.busy()) e.preventDefault(); });
start();
