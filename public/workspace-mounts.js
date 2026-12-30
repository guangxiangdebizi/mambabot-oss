import { el, iconButton } from './dom.js';
import { icon } from './icons.js';
import { openVisitInvites } from './visit-invites.js';
import { button } from './team-view.js';
import { deadlinePicker, inviteBox, parseInvitation, roleName, sheet, until } from './workspace-access.js';

function mountSheet(m, h) {
  const dlg = el('dialog', 'dialog sheet jt-mounted');
  dlg.setAttribute('aria-label', '共享工作空间');
  const frame = el('iframe');
  frame.src = '/workspace?' + m.id;
  frame.title = '共享工作空间 · ' + m.name;
  const leave = async () => {
    if (frame.contentWindow?.workspaceBusy?.() && !(await h.confirmDialog('离开工作空间？', '仍有文件未保存或正在上传。', '离开'))) return;
    dlg.close();
  };
  const head = el('div', 'jt-host');
  const close = iconButton('x', '关闭工作空间');
  close.onclick = leave;
  const detach = button('移除入口', 'btn btn-ghost btn-sm', async () => {
    if (!(await h.confirmDialog('移除工作空间入口？', '只移除本机的入口，不删除对方的文件或讨论。再次添加需要新邀请码。', '移除'))) return;
    try {
      await h.api('/api/mounts/' + m.id, { method: 'DELETE' });
      dlg.close();
      await h.refreshList();
    } catch (err) { h.toast(err.message); }
  });
  head.append(icon('share', 16), el('span', 'jt-name', new URL(m.origin).host), detach, close);
  dlg.append(head, frame);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); leave(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

function addWorkspace(h) {
  const { body, dlg } = sheet('添加工作空间');
  const form = el('form', 'jt-join');
  const label = el('label', 'field-label', '邀请码或邀请链接');
  const input = el('textarea');
  input.rows = 3;
  input.spellcheck = false;
  input.required = true;
  input.autocomplete = 'off';
  label.append(input);
  const intro = el('p', 'jt-hint', '加入另一台 MambaBot 的工作空间。文件、任务、讨论和共享对话保留在邀请方。');
  const error = el('p', 'form-error');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  const submit = el('button', 'btn btn-primary btn-block', '查看邀请');
  submit.type = 'submit';
  const summary = el('div', 'jt-summary');
  summary.hidden = true;
  const change = button('换一个邀请码', 'link-btn', () => {
    input.disabled = false;
    label.hidden = false;
    error.hidden = summary.hidden = change.hidden = true;
    submit.textContent = '查看邀请';
    input.focus();
  });
  change.hidden = true;
  form.append(intro, label, summary, change, error, submit);
  body.append(form);
  input.focus();
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    change.disabled = true;
    error.hidden = true;
    try {
      const url = parseInvitation(input.value);
      const body = { invitation: url.href };
      if (!label.hidden) {
        const p = await h.api('/api/mounts/preview', { method: 'POST', body });
        summary.replaceChildren(el('strong', '', p.name), el('p', 'jt-text', url.host),
          el('p', 'jt-text', roleName(p.role) + ' · ' + until(p.accessUntil)));
        if (p.replace) summary.append(el('p', 'jt-hint', '将替换本机已有的工作空间授权。'));
        input.disabled = true;
        label.hidden = true;
        summary.hidden = change.hidden = false;
        submit.textContent = p.replace ? '更新授权' : '确认加入';
        return;
      }
      const { mount } = await h.api('/api/mounts', { method: 'POST', body });
      const show = dlg.open;
      dlg.close();
      await h.refreshList();
      if (show) mountSheet(mount, h);
    } catch (err) { error.hidden = false; error.textContent = err.message; }
    finally { submit.disabled = false; change.disabled = false; }
  };
}

function adminForm(h, needCode, refresh) {
  const { dlg, body } = sheet('邀请实例管理员');
  const form = el('form', 'jt-admin-form');
  form.append(el('p', 'jt-text', '仅授予完全信任的人。可访问本实例的私人项目、对话、AI 账号额度、文件和终端。到期只结束访问，不会撤销已执行的操作。最长 30 天，连续 14 天未使用会提前退出。'));
  function field(label, type = 'text') {
    const input = el('input');
    const title = el('label', 'field-label', label);
    input.type = type;
    input.autocomplete = type === 'password' ? 'current-password' : 'off';
    input.required = true;
    title.append(input);
    form.append(title);
    return input;
  }
  const name = field('称呼');
  name.maxLength = 40;
  const picker = deadlinePicker();
  picker.host.querySelector('option[value="none"]').remove();
  form.append(picker.host);
  const password = field('验证你的所有者登录密钥', 'password');
  const code = needCode ? field('所有者两步验证码') : null;
  const agree = el('label', 'jt-hint');
  const checkbox = el('input');
  checkbox.type = 'checkbox';
  checkbox.required = true;
  agree.append(checkbox, ' 我确认授予整个实例的管理权限');
  const submit = el('button', 'btn btn-primary', '生成管理员邀请');
  submit.type = 'submit';
  const error = el('p', 'form-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  form.append(agree, error, submit);
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const data = await h.api('/api/administrators', { method: 'POST', body: {
        name: name.value, confirm: 'instance-admin', password: password.value, accessUntil: picker.read(), code: code?.value,
      } });
      dlg.close();
      refresh(data);
    } catch (err) { error.hidden = false; error.textContent = err.message; submit.disabled = false; }
    finally { password.value = ''; if (code) code.value = ''; }
  };
  body.append(form);
  name.focus();
}

async function inviteVisitor(h) {
  const { body, dlg } = sheet('邀请与访问管理');
  body.append(button('全部对话 · 领取和管理只读邀请码', 'jt-chat-pick', () => {
    dlg.close();
    openVisitInvites(h);
  }, 'users'));
  const projects = h.state.projects.filter((p) => !p.archived);
  body.append(el('p', 'jt-hint', '选一个工作空间邀请访客。默认只读，可设置读写、空间管理员和访问期限。'));
  for (const p of projects) {
    const item = button(p.remote ? p.name + ' · 远程' : p.name, 'jt-chat-pick', () => { dlg.close(); h.openTeam(p.id); }, 'folder');
    if (p.members) item.append(el('small', 'jt-hint', p.members + ' 位成员'));
    body.append(item);
  }
  if (!projects.length) body.append(button('新建本机项目', 'btn btn-ghost', () => { dlg.close(); h.newProject(); }, 'folder-plus'));
  body.append(el('p', 'jt-hint', '远程项目需要电脑在线并授权项目目录，只共享选定项目。'));
  const details = el('details', 'jt-admins');
  details.append(el('summary', '', '实例管理员（Root）'));
  const panel = el('div');
  details.append(panel);
  body.append(details);
  const refresh = (data) => {
    panel.replaceChildren(el('p', 'jt-hint', '单独授予整个实例的管理权，不是空间管理员。仅在本站登录，退出后需新邀请。'));
    if (data.link) panel.append(inviteBox(data.link, '仅用于本站的实例管理员登录，限用一次。7 天内且须在授权到期前领取。', h.toast));
    for (const entry of data.admins) {
      const row = el('div', 'jt-host');
      const info = el('div', 'jt-who');
      info.append(el('strong', '', entry.name), el('span', 'jt-hint', (entry.pending ? '待领取 · ' : '已登录 · ') + until(entry.expiresAt)));
      row.append(info, button('撤销', 'btn btn-ghost btn-sm', async () => {
        if (!(await h.confirmDialog('撤销管理权？', entry.name + ' 的邀请或登录将失效。', '撤销'))) return;
        try { refresh(await h.api('/api/administrators/' + entry.id, { method: 'DELETE' })); }
        catch (err) { h.toast(err.message); }
      }));
      panel.append(row);
    }
    panel.append(button('邀请实例管理员', 'btn btn-ghost', () => adminForm(h, data.needCode, refresh), 'shield'));
  };
  details.ontoggle = async () => {
    if (!details.open) return;
    try { refresh(await h.api('/api/administrators')); }
    catch (err) { panel.textContent = err.message; }
  };
}

// Keep mounts out of local project sorting, terminal and AI runtime selection.
export function appendWorkspaces(box, h) {
  const open = (fn) => (event) => { event.stopPropagation(); h.closeDrawer(); fn(); };
  for (const m of h.state.mounts || []) {
    const row = el('div', 'conv-li');
    const b = el('button', 'conv-item jt-mount');
    b.type = 'button';
    b.dataset.mount = m.id;
    const label = el('span', 'conv-text');
    const role = m.inactive || (m.accessUntil && m.accessUntil <= Date.now()) ? '授权失效' : roleName(m.role);
    label.append(el('span', 'conv-title', m.name), el('span', 'conv-snippet', new URL(m.origin).host + ' · ' + role));
    b.append(icon('users', 18), label);
    b.onclick = open(() => mountSheet(m, h));
    row.append(b);
    box.append(row);
  }
  const bar = el('div', 'jt-workspace-actions');
  bar.append(button('添加工作空间', 'jt-add-space', open(() => addWorkspace(h)), 'plus'));
  if (!h.state.admin) {
    const invite = button('邀请访客', 'jt-add-space jt-invite-guest', open(() => inviteVisitor(h)), 'share');
    invite.setAttribute('aria-label', '邀请访客与管理访问');
    bar.append(invite);
  } else bar.append(el('span', 'jt-hint', '实例管理员'));
  const head = box.querySelector('.proj-head');
  if (head) head.insertBefore(bar, head.querySelector('.proj-add'));
  else box.append(bar);
}
