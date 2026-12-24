// 共享项目: the owner's side. Invites people into one project, says what each may do there, and
// follows the shared tasks. What members see themselves is team.html.
import { el, iconButton } from './dom.js';
import { icon } from './icons.js';
import { activityList, ago, askForm, button, createTaskBoard } from './team-view.js';

const $ = (id) => document.getElementById(id);
const ROLES = [['editor', '可编辑'], ['viewer', '可看']];
let h = null;
let st = null; // { id, tab, data, dir, link: { personId, url } }
let board = null;

const url = (rest = '') => `/api/projects/${encodeURIComponent(st.id)}/team${rest}`;

export function initTeam(hooks) {
  h = hooks;
  $('team-dialog')?.addEventListener('click', (e) => { if (e.target.closest('[data-close]') || e.target === $('team-dialog')) $('team-dialog').close(); });
  board = createTaskBoard({
    me: () => ({ id: 'owner', owner: true, canEdit: true }),
    add: (values) => send('POST', '/tasks', values),
    step: (id, body) => send('PATCH', `/tasks/${id}`, body),
    openFile: (path) => { $('team-dialog').close(); h.openFile(st.id, path); },
    toast: h.toast,
  });
  board.onRedraw(render);
}

/** One request; the answer is the new state of the sheet. Throws, so forms can show what went wrong. */
async function send(method, rest, body) {
  const at = st.id;
  const res = await h.api(url(rest), { method, body });
  if (st?.id === at) { Object.assign(st, { data: res.team, dir: res.dir }); render(); }
  return res;
}
const quietly = async (fn) => { try { return await fn(); } catch (err) { if (err.status !== 401) h.toast(err.message); return null; } };

export async function openTeam(projectId) {
  const p = h.findProject(projectId);
  if (!p) return;
  st = { id: projectId, tab: '', data: null, dir: p.dir, link: null };
  $('team-title').textContent = `共享项目 · ${p.name}`;
  $('team-body').replaceChildren(el('p', 'sheet-muted', '读取中…'));
  $('team-dialog').showModal();
  try {
    await send('GET', '');
  } catch (err) { if (err.status !== 401) $('team-body').replaceChildren(el('p', 'sheet-error', err.message)); }
}

/** Something changed in a shared project: look again, unless the owner is typing in the sheet. */
export function onTeamEvent(e) {
  if (e?.action !== 'team' || e.projectId !== st?.id || !$('team-dialog')?.open) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && $('team-body').contains(document.activeElement)) return;
  quietly(() => send('GET', ''));
}

function render() {
  const body = $('team-body');
  if (!st?.data) return;
  const { members, tasks, activity } = st.data;
  st.tab ||= members.length && tasks.length ? 'tasks' : 'members';
  const focus = document.activeElement?.closest?.('[data-id]')?.dataset.id;
  const top = body.scrollTop;
  const tabs = el('div', 'seg jt-tabs');
  tabs.setAttribute('role', 'radiogroup');
  tabs.setAttribute('aria-label', '共享项目');
  const waiting = tasks.filter((t) => t.status === 'review').length;
  for (const [id, label] of [['tasks', waiting ? `任务（${waiting}）` : '任务'], ['members', '成员'], ['activity', '动态']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.id = `tab-${id}`;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(st.tab === id));
    b.addEventListener('click', () => { st.tab = id; render(); });
    tabs.append(b);
  }
  const view = st.tab === 'tasks' ? board.render(tasks) : st.tab === 'activity' ? activityList(activity) : membersView(st.data);
  body.replaceChildren(...(members.length ? [tabs] : []), view);
  body.scrollTop = top;
  if (focus) body.querySelector(`[data-id="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

function linkBox() {
  const m = st.data.members.find((x) => x.id === st.link.personId);
  const box = el('div', 'jt-link');
  box.append(el('p', '', `把链接发给${m?.name || '对方'}。7 天内有效，打开一次后失效；换手机或电脑时再发一个。`));
  const field = el('input');
  field.readOnly = true;
  field.value = st.link.url;
  field.setAttribute('aria-label', '邀请链接');
  field.addEventListener('focus', () => field.select());
  const copy = button('复制', 'btn btn-primary btn-sm', async () => {
    try {
      await navigator.clipboard.writeText(st.link.url);
      h.toast('已复制邀请链接');
    } catch { field.focus(); h.toast('请长按或按 Ctrl+C 复制'); }
  }, 'copy');
  const row = el('div', 'jt-link-row');
  row.append(field, copy);
  box.append(row);
  return box;
}

const showLink = (res) => {
  st.link = res?.link ? { personId: res.personId, url: `${location.origin}/team#${res.link}`, at: Date.now() } : null;
  render();
};

function inviteForm({ known }) {
  const form = el('form', 'jt-invite');
  const name = el('input');
  name.id = 'jt-name';
  name.maxLength = 20;
  name.placeholder = '怎么称呼，例如：张凯';
  name.autocomplete = 'off';
  const label = el('label', 'field-label', '邀请成员');
  label.htmlFor = name.id;
  const role = el('select');
  role.setAttribute('aria-label', '权限');
  for (const [v, t] of ROLES) role.append(new Option(t, v));
  const go = el('button', 'btn btn-primary', '生成邀请链接');
  go.type = 'submit';
  const add = (body) => quietly(async () => {
    const res = await send('POST', '/members', body);
    if (!res.link) h.toast('已加入，对方打开原来的页面就能看到');
    showLink(res);
    h.refreshList();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!name.value.trim()) { name.focus(); return; }
    name.blur();
    add({ name: name.value, role: role.value });
  });
  const row = el('div', 'jt-invite-row');
  row.append(name, role, go);
  form.append(label, row);
  if (known.length) {
    const chips = el('div', 'jt-known');
    chips.append(el('span', 'jt-hint', '其他项目里的人：'));
    for (const p of known) chips.append(button(p.name, 'btn btn-ghost btn-sm', () => add({ personId: p.id, role: role.value }), 'plus'));
    form.append(chips);
  }
  return form;
}

function membersView(data) {
  const box = el('div', 'jt-members');
  if (!data.members.length) {
    const intro = el('div', 'jt-intro');
    intro.append(
      el('p', '', '邀请朋友一起做这个项目。他们只能看到这一个项目的文件、任务和动态。'),
      el('p', '', '你的对话、AI 账号、终端、其他项目都不会共享，他们用自己的 AI。'),
      el('p', 'jt-hint', `共享的文件夹：${st.dir}。里面除隐藏文件和密钥外的文件，成员都能看到。`),
    );
    box.append(intro);
  }
  box.append(inviteForm(data));
  // Opened by now: the link is used up.
  if (st.link && Date.parse(data.members.find((m) => m.id === st.link.personId)?.lastSeenAt) > st.link.at) st.link = null;
  if (st.link) box.append(linkBox());
  if (data.members.length) {
    const ul = el('ul', 'jt-people');
    for (const m of data.members) {
      const li = el('li');
      const who = el('div', 'jt-who');
      const state = !m.joined ? '还没打开邀请链接' : m.lastSeenAt ? `${ago(m.lastSeenAt)}来过` : '已退出登录';
      who.append(el('strong', '', m.name), el('span', 'jt-hint', m.ai ? `${state} · 已接入自己的 AI` : state));
      const role = el('select');
      role.setAttribute('aria-label', `${m.name} 的权限`);
      for (const [v, t] of ROLES) role.append(new Option(t, v));
      role.value = m.role;
      role.addEventListener('change', () => { role.blur(); quietly(() => send('PATCH', `/members/${m.id}`, { role: role.value })); });
      const link = iconButton('share', `重新给${m.name}发链接`);
      link.addEventListener('click', () => quietly(async () => showLink(await send('POST', `/members/${m.id}/link`))));
      const out = iconButton('x', `移除${m.name}`);
      out.addEventListener('click', async () => {
        if (!(await h.confirm('移除成员？', `${m.name} 会马上看不到这个项目，手上的任务放回待认领。已经上传的文件会保留。`, '移除'))) return;
        await quietly(() => send('DELETE', `/members/${m.id}`));
        if (st.link?.personId === m.id) showLink(null);
        h.refreshList();
      });
      const acts = el('div', 'jt-who-acts');
      acts.append(role, link, out);
      li.append(who, acts);
      ul.append(li);
    }
    const about = el('div', 'jt-about');
    const head = el('div', 'jt-about-head');
    head.append(el('h3', '', '给成员看的说明'), button(data.about ? '修改' : '写一段', 'link-btn', () => askForm({
      title: '给成员看的说明',
      fields: [{ name: 'about', label: '说明', value: data.about, rows: 8, placeholder: '这个项目要做什么、素材放在哪个文件夹、有什么约定。成员和他们的 AI 都会先看到这段。' }],
      send: (v) => send('PUT', '', v),
    })));
    about.append(head, el('p', data.about ? 'jt-text' : 'jt-hint', data.about || '还没有写。写清目标和约定，成员和他们的 AI 都会先看到。'));
    const lock = el('p', 'jt-hint jt-lock');
    lock.append(icon('shield', 15), el('span', '', 'CLAUDE.md 等会指挥你 AI 的文件，成员只能看，不能改。成员改掉或删掉的文件，旧版留在项目的回收站里。'));
    box.append(ul, about, lock);
  }
  return box;
}
