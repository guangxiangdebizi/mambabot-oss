import { el } from './dom.js';
import { ago, askForm, button } from './team-view.js';
import { roleName, sheet } from './workspace-access.js';

/** What members say to each other; for the owner also the fixed copies of chats he handed out. */
export function discussion(data, { read, send, owner, confirm, toast }) {
  const host = el('section', 'jt-discussion');
  const bar = el('div', 'jt-talk-actions');
  const attempt = (fn) => async () => { try { await fn(); } catch (error) { toast(error.message); } };
  if (send) bar.append(button('发消息', 'btn btn-primary btn-sm', () => askForm({
    title: '发送到工作空间', text: '这里的消息只发给成员，不会调用 AI。', ok: '发送',
    fields: [{ name: 'text', label: '消息', rows: 4, required: true }], send: (body) => send('POST', '/discussion', body),
  }), 'plus'));
  if (owner) bar.append(button('分享对话文本', 'btn btn-ghost btn-sm', attempt(async () => {
    const { choices } = await read('/published');
    const { dlg, body } = sheet('选择对话');
    body.append(el('p', 'jt-hint', '只分享所选分支此刻的文字。所有成员可读，不含附件、工具细节和以后的回复。'));
    if (!choices.length) body.append(el('p', 'jt-empty', '这个项目还没有对话'));
    for (const c of choices) {
      body.append(button(c.title, 'jt-chat-pick', attempt(async () => {
        if (!(await confirm('向所有成员分享文字？', '「' + c.title + '」的当前分支会对所有成员可见。请先确认没有敏感信息。', '分享'))) return;
        await send('PUT', '/published/' + c.id, {});
        dlg.close();
      }), 'share'));
    }
  })));
  host.append(bar);
  const published = owner ? data.published || [] : [];
  if (published.length) host.append(el('h3', 'jt-subheading', '固定快照'));
  for (const c of published) {
    const row = el('div', 'jt-about-head');
    const hidden = data.sharing?.exclude.includes(c.convId);
    row.append(button(c.title + (hidden ? ' · 不给成员看' : ''), 'jt-chat-pick', attempt(async () => {
      const { messages, at } = await read('/published/' + c.convId);
      if (!host.isConnected || at !== c.at) return;
      const { body, dlg } = sheet(c.title, 'jt-published');
      dlg.dataset.revision = c.convId + ':' + at;
      body.append(el('p', 'jt-hint', '分享于 ' + new Date(c.at).toLocaleString('zh-CN')));
      for (const m of messages) body.append(el('h3', 'jt-hint', m.role === 'user' ? '提问' : 'AI'), el('p', 'jt-text', m.text));
    }), 'share'));
    row.append(button('收回', 'btn btn-ghost btn-sm', attempt(async () => {
      if (await confirm('收回快照？', '只移除这份固定文字，原对话保留。要停止同步，请在「设置」里把它设为不给成员看。', '收回')) await send('DELETE', '/published/' + c.convId);
    })));
    host.append(row);
  }
  if (published.length) host.append(el('h3', 'jt-subheading', '讨论消息'));
  if (!data.discussion?.length) host.append(el('p', 'jt-empty', '还没有讨论消息'));
  for (const m of data.discussion || []) {
    const post = el('article', 'jt-post');
    post.append(el('strong', '', m.who), el('time', 'jt-hint', ago(m.at)), el('p', 'jt-text', m.text));
    host.append(post);
  }
  return host;
}

export function syncPublished(data) {
  for (const dlg of document.querySelectorAll('dialog.jt-published[open]')) {
    if (!data?.published?.some((item) => item.convId + ':' + item.at === dlg.dataset.revision)) dlg.close();
  }
}

export function management(data, send, toast) {
  const box = el('div', 'jt-sheet');
  box.append(button('修改工作空间说明', 'btn btn-ghost btn-sm', () => askForm({
    title: '工作空间说明', fields: [{ name: 'about', label: '给成员看的说明', value: data.about, rows: 6 }],
    send: (v) => send('PUT', '/manage/about', v),
  })));
  box.append(el('p', 'jt-hint', '你可以验收任务、调整普通成员的读写权限。邀请、授权期限和管理员任免由所有者处理。'));
  const list = el('ul', 'jt-people');
  for (const m of data.members) {
    const row = el('li');
    row.append(el('span', 'jt-text', m.name));
    if (m.role === 'manager') row.append(el('span', 'jt-hint', roleName(m.role)));
    else {
      const role = el('select');
      role.setAttribute('aria-label', m.name + ' 的权限');
      for (const key of ['viewer', 'editor']) role.append(new Option(roleName(key), key));
      role.value = m.role;
      role.onchange = async () => {
        try { await send('PATCH', '/manage/members/' + m.id, { role: role.value }); }
        catch (err) { role.value = m.role; toast(err.message); }
      };
      row.append(role);
    }
    list.append(row);
  }
  box.append(list);
  return box;
}
