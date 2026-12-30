// 共享项目: the owner's side. Invites people into one project, says what each may do there, and
// follows the shared tasks. What members see themselves is team.html.
import { el, iconButton } from './dom.js';
import { icon } from './icons.js';
import { activityList, ago, askForm, button, createTaskBoard } from './team-view.js';
import { deadlinePicker, inviteBox, roles as ROLES, roleName, sheet, until } from './workspace-access.js';
import { discussion, syncPublished } from './workspace-discussion.js';
import { chatRight, editMemberAccess, memberFields, sharingPanel } from './team-settings.js';

const $ = (id) => document.getElementById(id);
let h = null;
let st = null; // { id, tab, data, dir, link: { personId, url } }
let board = null;

const url = (rest = '') => `/api/projects/${encodeURIComponent(st.id)}/team${rest}`;

export function initTeam(hooks) {
  h = hooks;
  $('team-dialog')?.addEventListener('close', () => { st = null; $('team-body').replaceChildren(); });
  $('team-dialog')?.addEventListener('click', (e) => { if (e.target.closest('[data-close]') || e.target === $('team-dialog')) $('team-dialog').close(); });
  board = createTaskBoard({
    me: () => ({ id: 'owner', owner: true, canEdit: true }),
    members: () => st.data.members,
    openMessage: (ref) => { $('team-dialog').close(); h.openConversation(ref.convId, { around: ref.ref.split(':')[0] }); },
    add: (values) => send('POST', '/tasks', values),
    step: (id, body) => send('PATCH', `/tasks/${id}`, body),
    openFile: (path) => { $('team-dialog').close(); h.openFile(st.id, path); },
    toast: h.toast,
  });
  board.onRedraw(render);
}

/** One request; the answer is the new state of the sheet. Throws, so forms can show what went wrong. */
async function send(method, rest, body) {
  const at = st;
  const seq = ++at.request;
  const res = await h.api(url(rest), { method, body });
  if (st === at && seq > st.received) {
    Object.assign(st, { data: res.team, dir: res.dir, received: seq });
    render();
  }
  return res;
}
const quietly = async (fn) => { try { return await fn(); } catch (err) { if (err.status !== 401) h.toast(err.message); return null; } };

export async function openTeam(projectId, tab = '') {
  const p = h.findProject(projectId);
  if (!p) return;
  st = { id: projectId, tab, data: null, remote: p.remote, dir: p.dir, link: null, request: 0, received: 0 };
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
  syncPublished(st.data);
  const { members, tasks, activity } = st.data;
  st.tab ||= members.length && tasks.length ? 'tasks' : 'members';
  const focus = document.activeElement?.closest?.('[data-id]')?.dataset.id;
  const top = body.scrollTop;
  const tabs = el('div', 'seg jt-tabs');
  tabs.setAttribute('role', 'radiogroup');
  tabs.setAttribute('aria-label', '共享项目');
  const waiting = tasks.filter((t) => t.status === 'review').length;
  for (const [id, label] of [['tasks', waiting ? `任务（${waiting}）` : '任务'], ['discussion', '讨论'], ['members', '成员'], ['activity', '动态'], ['settings', '设置']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.id = `tab-${id}`;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(st.tab === id));
    b.addEventListener('click', () => {
      if (id !== st.tab && !st.form?.dirty) st.form = null;
      st.tab = id;
      body.scrollTop = 0;
      render();
    });
    tabs.append(b);
  }
  const view = st.tab === 'settings' ? sharingPanel(st, { ...h, send, redraw: render, choices: () => h.api(url('/published')) })
    : st.tab === 'tasks' ? board.render(tasks) : st.tab === 'activity' ? activityList(activity)
    : st.tab === 'discussion' ? discussion(st.data, { read: (rest) => h.api(url(rest)), send, owner: true, confirm: h.confirm, toast: h.toast }) : membersView(st.data);
  body.replaceChildren(tabs, view);
  body.scrollTop = top;
  if (focus) body.querySelector(`[data-id="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

function linkBox() {
  const member = st.data.members.find((x) => x.id === st.link.personId);
  return inviteBox(st.link.secret, `发给${member?.name || '对方'}。可直接打开链接，或在自己的 MambaBot 里点「添加工作空间」粘贴邀请码。二选一，7 天内且须在权限到期前领取。访问权限：${roleName(member?.role)} · ${until(member?.accessUntil)}。`, h.toast);
}

const showLink = (res) => {
  if (!st) return;
  st.link = res?.link ? { personId: res.personId, secret: res.link, at: Date.now() } : null;
  render();
};

function inviteForm({ known }) {
  const form = el('form', 'jt-invite');
  const name = el('input');
  name.id = 'jt-name';
  name.maxLength = 20;
  name.placeholder = '访客称呼';
  name.autocomplete = 'off';
  const label = el('label', 'field-label', '邀请参观或协作');
  label.htmlFor = name.id;
  const role = el('select');
  role.setAttribute('aria-label', '权限');
  for (const [v, t] of ROLES) role.append(new Option(t, v));
  const duration = deadlinePicker();
  const extra = el('details', 'jt-extra');
  const access = memberFields({});
  extra.append(el('summary', '', '单独设置对话和 AI 权限'), access.box);
  const go = el('button', 'btn btn-primary', '生成邀请链接');
  go.type = 'submit';
  const add = (body) => quietly(async () => {
    const accessUntil = duration.read();
    if (access.value().chats === 'media' && st.data.sharing.mode === 'manual') {
      h.toast('请先在「设置」里把对话改为对成员可见');
      return;
    }
    if (st.remote && !(await h.confirm('共享远程项目？', '仅共享「' + st.dir + '」中的普通文件。电脑允许写入时，读写成员保存会直接修改原文件。不会开放终端。', '确认共享'))) return;
    if (role.value === 'manager' && !(await h.confirm('授予空间管理员？', '可以读写文件、验收任务、管理说明和普通成员的读写权限。不会开放实例管理权限。', '授予'))) return;
    go.disabled = true;
    try {
      const res = await send('POST', '/members', { ...body, role: role.value, accessUntil, confirmRemote: Boolean(st.remote), ...access.value() });
      if (!res.link) h.toast('已加入。若要跨域添加，请点成员旁的分享按钮生成邀请码。');
      showLink(res);
      h.refreshList();
    } finally { go.disabled = false; }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!name.value.trim()) { name.focus(); return; }
    name.blur();
    add({ name: name.value });
  });
  const row = el('div', 'jt-invite-row');
  row.append(name, role);
  const foot = el('div', 'jt-talk-actions');
  foot.append(duration.host, go);
  form.append(label, row, extra, foot);
  if (known.length) {
    const chips = el('div', 'jt-known');
    chips.append(el('span', 'jt-hint', '已认识的成员：'));
    for (const p of known) chips.append(button(p.name, 'btn btn-ghost btn-sm', () => add({ personId: p.id }), 'plus'));
    form.append(chips);
  }
  return form;
}

function changeDeadline(m) {
  const { body, dlg } = sheet('调整 ' + m.name + ' 的访问期限');
  const picker = deadlinePicker(m.accessUntil ?? null);
  body.append(picker.host, button('保存期限', 'btn btn-primary', () => quietly(async () => {
    await send('PATCH', '/members/' + m.id, { accessUntil: picker.read() });
    dlg.close();
    h.refreshList();
  })));
}

function membersView(data) {
  const box = el('div', 'jt-members');
  if (!data.members.length) {
    const intro = el('div', 'jt-intro');
    intro.append(
      el('p', '', '访客可以查看本空间的文件、任务、讨论和动态。读写成员还能修改文件、分配任务和发消息。'),
      el('p', '', '对话默认不给成员看，可以在「设置」里开放，开放一次就能看到以后的新回复。AI 账号、终端和其他项目不会开放。'),
      el('p', 'jt-hint', `共享的文件夹：${st.dir}。里面除隐藏文件和密钥外的文件，成员都能看到。`),
    );
    box.append(intro);
  }
  const { mode } = data.sharing;
  box.append(el('p', 'jt-hint', `这个空间里的对话：${({ manual: '对成员不可见', selected: '指定的几个对成员可见', all: '对成员可见' })[mode]}，在「设置」里调整`), inviteForm(data));
  // Opened by now: the link is used up.
  if (st.link && (!data.members.some((m) => m.id === st.link.personId) || Date.parse(data.members.find((m) => m.id === st.link.personId)?.lastSeenAt) > st.link.at)) st.link = null;
  if (st.link) box.append(linkBox());
  if (data.members.length) {
    const ul = el('ul', 'jt-people');
    for (const m of data.members) {
      const li = el('li');
      const who = el('div', 'jt-who');
      const state = !m.joined ? '还没打开邀请链接' : m.lastSeenAt ? `${ago(m.lastSeenAt)}来过` : '已退出登录';
      who.append(el('strong', '', m.name), el('span', 'jt-hint', [state, m.mounted && '已挂载', m.ai && '已接入自己的 AI'].filter(Boolean).join(' · ')),
        button(until(m.accessUntil) + ' · 调整', 'link-btn jt-until', () => changeDeadline(m)),
        button(`对话：${chatRight[m.chats]} · AI：${({ inherit: '跟随空间', off: '停用', read: '只能看', edit: m.role === 'viewer' ? '只能看' : '能改' })[m.aiMode]} · 调整`,
          'link-btn jt-until', () => editMemberAccess(m, send, h.toast)));
      const role = el('select');
      role.setAttribute('aria-label', `${m.name} 的权限`);
      for (const [v, t] of ROLES) role.append(new Option(t, v));
      role.value = m.role;
      role.addEventListener('change', async () => {
        role.blur();
        if (role.value === 'manager' && !(await h.confirm('授予空间管理员？', '可以验收任务和管理普通成员读写权限，不授予实例管理权。', '授予'))) { role.value = m.role; return; }
        if (!(await quietly(() => send('PATCH', `/members/${m.id}`, { role: role.value })))) role.value = m.role;
      });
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
