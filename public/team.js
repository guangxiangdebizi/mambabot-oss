// The page of a project's members (/team): sign in with an invite link, then tasks, files and
// activity of the projects they are in. It talks to /api/team only; the owner's app is a
// different page with a different sign-in.
import { el } from './dom.js';
import { icon } from './icons.js';
import { closePops, initPopoverUi, openMenu, toast } from './popover-ui.js';
import { createTeamFiles } from './team-files-view.js';
import { activityList, askForm, button, createTaskBoard } from './team-view.js';
import { parseInvitation, roleName, sheet, until } from './workspace-access.js';
import { createTeamChats, whatYouCan } from './team-chats-view.js';
import { discussion, management } from './workspace-discussion.js';

const $ = (id) => document.getElementById(id);
const TABS = [['tasks', '任务'], ['files', '文件'], ['chats', '对话'], ['discussion', '讨论'], ['activity', '动态']];
const mount = location.pathname === '/workspace' && /^[0-9a-f-]{36}$/.test(location.search.slice(1)) ? location.search.slice(1) : '';
const endpoint = (path) => /^\/(administrators|visit)\//.test(path) ? '/api' + path : (mount ? '/api/mounts' : '/api/team') + path;

const st = { me: null, projects: [], id: null, data: null, tab: 'tasks', aboutOpen: true };
const manager = () => st.data?.me.role === 'manager';
const canEdit = () => st.data?.me.role === 'editor' || manager();
const prefKey = () => 'jt.view:' + (mount || 'local') + ':' + st.data.id + ':' + st.data.me.id;
const preferences = () => {
  try { return JSON.parse(localStorage.getItem(prefKey())) || {}; } catch { return {}; }
};

function viewSettings() {
  const { dlg, body } = sheet('我的空间设置');
  const tab = el('select');
  tab.setAttribute('aria-label', '默认打开');
  for (const [value, label] of TABS) tab.append(new Option(label, value));
  const pref = preferences();
  tab.value = pref.tab || 'tasks';
  const about = el('input');
  about.type = 'checkbox';
  about.checked = pref.about !== false;
  const first = el('label', 'jt-option', '默认打开');
  first.append(tab);
  const info = el('label', 'jt-about-pref');
  info.append(about, ' 默认展开项目说明');
  const key = prefKey();
  body.append(first, info, el('p', 'jt-hint', '仅在此浏览器的当前空间生效，不影响其他成员。'),
    button('保存偏好', 'btn btn-primary', () => {
      try { localStorage.setItem(key, JSON.stringify({ tab: tab.value, about: about.checked })); }
      catch { toast('浏览器未允许保存偏好'); return; }
      st.aboutOpen = about.checked;
      dlg.close();
      render();
      toast('已保存，下次进入时打开所选页面');
    }));
}

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
async function api(path, { method = 'GET', body, raw, signal } = {}) {
  let res;
  try {
    res = await fetch(endpoint(path), {
      method, signal, credentials: 'same-origin',
      headers: raw ? { 'Content-Type': 'application/octet-stream' } : body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: raw || (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('连不上服务器，请检查网络', 0);
  }
  const data = await res.json().catch(() => null);
  signal?.throwIfAborted();
  if (!res.ok) throw new ApiError(data?.error || `请求失败（${res.status}）`, res.status);
  return data;
}
const at = (rest = '') => (mount ? '/' + mount : '/projects/' + st.id) + rest;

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
function noWayIn(text = '粘贴工作空间的邀请码或邀请链接，不需要所有者的登录密钥。') {
  stopWatch();
  st.id = null;
  st.data = null;
  files.reset();
  chats.reset();
  closePops();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('view').replaceChildren();
  if (mount) {
    gate('共享工作空间暂不可用', text, button('重试', 'btn btn-primary', enter));
    return;
  }
  const form = el('form', 'jt-entry');
  const input = el('input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = '邀请码或邀请链接';
  input.setAttribute('aria-label', '邀请码');
  const submit = el('button', 'btn btn-primary btn-block', '查看邀请');
  submit.type = 'submit';
  form.append(input, submit);
  form.onsubmit = (e) => {
    e.preventDefault();
    try { preview(parseInvitation(input.value, true).hash.slice(1)); }
    catch (err) { toast(err.message); }
  };
  gate('受邀访问 MambaBot', text, form);
}

async function preview(secret) {
  if (secret.startsWith('visit.')) {
    const { previewVisit } = await import('./visit-reader.js');
    return previewVisit(secret.slice(6), { api, gate, noWayIn, toast });
  }
  const admin = secret.startsWith('admin.');
  const link = admin ? secret.slice(6) : secret;
  const send = (join) => api(admin ? '/administrators/' + (join ? 'join' : 'preview') : join ? '/join' : '/invite',
    { method: 'POST', body: { link, detail: true } });
  try {
    const { name, projects, accessUntil } = await send(false);
    const go = button(admin ? '以实例管理员身份登录' : '进入项目', 'btn btn-primary btn-block', async () => {
      go.disabled = true;
      try {
        const joined = await send(true);
        if (admin) location.replace('/'); else await enter(joined.projectId);
      } catch (err) { go.disabled = false; toast(err.message); }
    });
    const summary = admin ? '实例管理员 · 可使用整个实例，包括私人项目、AI 和终端。' + until(accessUntil)
      : projects.map((p) => '「' + p.name + '」' + roleName(p.role) + ' · ' + until(p.accessUntil)).join('；');
    gate(name + '，你好', summary, go);
  } catch (err) {
    if (!(await enter())) noWayIn(err.message);
    else toast(err.message);
  }
}

async function start() {
  const link = location.hash.slice(1);
  if (link) history.replaceState(null, '', location.pathname + location.search);
  if (link && !mount) return preview(link);
  if (location.pathname === '/visit') {
    const { openVisit } = await import('./visit-reader.js');
    return openVisit({ api, gate });
  }
  if (!(await enter())) noWayIn();
}

async function enter(preferred) {
  if (mount) {
    st.projects = [{ id: mount, name: '共享工作空间' }];
    await openProject(mount);
    return true;
  }
  try {
    const { me, projects } = await api('/me');
    Object.assign(st, { me, projects });
  } catch (err) {
    if (err.status === 401) return false;
    gate('暂时打不开', err.message, button('重试', 'btn btn-primary', () => start()));
    return true;
  }
  if (!st.projects.length) { noWayIn('访问已到期或已撤销，请联系项目主人。'); return true; }
  const last = preferred || localStorage.getItem('jt.project');
  await openProject(st.projects.some((p) => p.id === last) ? last : st.projects[0].id);
  return true;
}

async function openProject(id) {
  stopWatch();
  if (st.id !== id) { files.reset(); chats.reset(); }
  st.id = id;
  st.data = null;
  if (!mount) localStorage.setItem('jt.project', id);
  $('gate').hidden = true;
  $('space').hidden = false;
  render();
  await refresh();
  if (st.id === id) watch();
}

/* ---------- inside a project ---------- */

let looking = null;
let stream, expiry, reconnect;
function stopWatch() {
  looking?.abort();
  stream?.close();
  clearTimeout(expiry);
  clearTimeout(reconnect);
}
function watch() {
  stream?.close();
  stream = new EventSource(endpoint(at('/events')));
  stream.addEventListener('sync', () => refresh({ quiet: true }));
  stream.onerror = () => {
    stream.close();
    if (st.id) reconnect = setTimeout(async () => {
      await refresh({ quiet: true });
      if (st.id) watch();
    }, 5000);
  };
}
/** The project as it is now; also how a removed member or a changed role is noticed. */
async function refresh({ quiet = false } = {}) {
  const id = st.id;
  looking?.abort();
  const mine = looking = new AbortController();
  try {
    const data = await api(at(), { signal: mine.signal });
    if (st.id !== id || looking !== mine) return;
    if (!data?.me) throw new ApiError('工作空间未返回成员信息', 502);
    const same = quiet && JSON.stringify(data) === JSON.stringify(st.data);
    const first = !st.data || st.data.me.id !== data.me.id;
    st.data = data;
    if (first) {
      const pref = preferences();
      st.tab = TABS.some(([value]) => value === pref.tab) ? pref.tab : 'tasks';
      st.aboutOpen = pref.about !== false;
    }
    chats.sync(data);
    st.me = data.me;
    const p = st.projects.find((x) => x.id === id);
    if (p) p.name = data.name;
    clearTimeout(expiry);
    if (data.me.accessUntil) {
      const delay = data.me.accessUntil - Date.now();
      expiry = setTimeout(() => {
        if (data.me.accessUntil <= Date.now()) noWayIn('访问期限已到，请联系邀请方续期。');
        else refresh({ quiet: true });
      }, Math.min(2147483647, Math.max(0, delay)));
    }
    if (!same) render();
  } catch (err) {
    if (err.name === 'AbortError' || looking !== mine || st.id !== id) return;
    if (err.status === 401 || err.status === 410 || (err.status === 404 && mount)) noWayIn(err.message);
    else if (err.status === 404) enter().then((ok) => { if (!ok) noWayIn('访问已撤销。'); });
    else if (!st.data) noWayIn(err.message);
    else if (!quiet) toast(err.message);
  }
}

const chats = createTeamChats({
  api, at, toast, data: () => st.data,
  media: (id, file, name) => endpoint(at(`/media/${encodeURIComponent(id)}/${encodeURIComponent(file)}?download=1&path=${encodeURIComponent(name)}`)),
  issue: () => (canEdit() ? (source) => board.issue(source) : null),
  changed: () => { if (st.tab === 'chats') render(); },
});
const board = createTaskBoard({
  members: () => st.data.members,
  openMessage: (ref) => { st.tab = 'chats'; files.leave(); chats.show(ref.convId, ref.ref); },
  me: () => ({ id: st.me.id, owner: manager(), canEdit: canEdit() }),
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
  issues: () => (st.data?.tasks || []).filter(t => t.issue && t.status !== 'done'),
  issue: source => board.issue(source),
  api, at, toast, askForm, openMenu, canEdit: () => canEdit() && !st.data?.frozen, mayRaise: canEdit, frozen: () => canEdit() && Boolean(st.data?.frozen), base: () => endpoint(at()), pick: $('pick'),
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
  $('role').textContent = roleName(st.data?.me.role);
  $('deadline').textContent = st.data?.me.accessUntil ? until(st.data.me.accessUntil) : '';
  $('deadline').hidden = !$('deadline').textContent;
  $('role').hidden = !st.data;
  $('more').hidden = !st.data;
  if (st.tab === 'manage' && !manager()) st.tab = 'tasks';
  const tabs = manager() ? [...TABS, ['manage', '管理']] : TABS;
  $('tabs').replaceChildren(...tabs.map(([id, label]) => {
    const b = button(label, '', () => { if (st.tab !== id) { st.tab = id; files.leave(); render(); } });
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
  if (st.tab === 'chats') { chats.render(view); return; }
  const send = async (method, path, body) => { await api(at(path), { method, body }); await refresh(); };
  if (st.tab === 'manage') { view.replaceChildren(management(st.data, send, toast)); return; }
  if (st.tab === 'discussion') {
    view.replaceChildren(discussion(st.data, { read: (path) => api(at(path)), send: canEdit() ? send : null, toast }));
    view.scrollTop = top;
    return;
  }
  const parts = st.tab === 'tasks' ? [...(st.data.about ? [aboutBox(st.data.about)] : []), board.render(st.data.tasks)] : [activityList(st.data.activity)];
  if (st.tab === 'tasks' && !st.data.tasks.length) {
    const count = st.data.liveCount || st.data.live?.length || 0;
    const guide = whatYouCan(st.data);
    if (count) guide.append(button(`看主人开放的对话（${count}）`, 'link-btn jt-guide', () => { st.tab = 'chats'; render(); }));
    parts.unshift(guide);
  }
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
    ], '密钥只显示这一次，请勿外传。实际权限由项目所有者设置。');
  },
});

$('project').addEventListener('click', () => openMenu($('project'), st.projects.map((p) => ({
  icon: p.id === st.id ? 'check' : 'folder', label: p.name, run: () => {
    if (p.id === st.id) return;
    if (files.busy()) { toast('请先保存或取消编辑，并等待上传完成'); return; }
    openProject(p.id);
  },
}))));
$('more').append(icon('more'));
$('more').addEventListener('click', () => {
  const options = [{ icon: 'settings', label: '我的空间设置', run: viewSettings }];
  const ai = st.data?.me.aiAccess;
  if (mount) {
    options.push({ icon: 'sparkles', label: '跨站 AI 权限', run: () => {
      const { body } = sheet('跨站 AI 权限');
      body.append(el('p', 'jt-text', ({ off: '邀请方未开放 AI 接入。', read: '你的 AI 可以查看文件、任务和已共享的文字。', edit: '你的 AI 可以读写普通文件、处理任务和参与讨论。' })[ai] || '请邀请方升级 MambaBot 以支持跨站 AI。'));
      if (ai === 'edit' || ai === 'read') body.append(el('p', 'jt-hint', '回到你自己的 MambaBot 对话中说“看看挂载的「' + st.data.name + '」有什么任务”。使用你自己的 AI 和额度。'));
    } });
    return openMenu($('more'), options);
  }
  openMenu($('more'), [
  ...options,
  ...(ai === 'off' ? [] : [{ icon: 'sparkles', label: st.data?.ai ? '重新接入我的 AI' : '接入我的 AI', run: connect }]),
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
  ]);
});
$('pop-scrim').addEventListener('click', () => closePops(true));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('menu-pop').hidden) closePops(true); });
initPopoverUi();

window.addEventListener('pagehide', stopWatch);
window.addEventListener('pageshow', (event) => { if (event.persisted && st.id) watch(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && st.id) refresh({ quiet: true }); });
if (mount) window.workspaceBusy = files.busy;
window.addEventListener('beforeunload', (e) => { if (files.busy()) e.preventDefault(); });
start();
