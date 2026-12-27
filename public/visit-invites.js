import { el } from './dom.js';
import { button } from './team-view.js';
import { inviteBox, sheet, until } from './workspace-access.js';

export async function openVisitInvites({ api, toast, confirmDialog, setChatUrl }) {
  const { dlg, body } = sheet('全部对话 · 只读参观', 'visit-invites');
  const route = (opened) => {
    const url = new URL(location.href);
    if (opened) url.searchParams.set('visits', '1'); else url.searchParams.delete('visits');
    setChatUrl(url.href);
  };
  route(true);
  const render = ({ invitations }) => {
    if (!dlg.open) return;
    body.replaceChildren(el('p', 'jt-hint', '每人一份，请分开发送。链接和邀请码只能二选一，领取后绑定当前浏览器。'));
    if (!invitations.length) body.append(el('p', 'jt-empty', '没有有效的参观邀请'));
    for (const item of invitations) {
      const row = el('section', 'visit-grant');
      const name = el('div', 'jt-about-head');
      const revoke = button('撤销', 'btn btn-ghost btn-sm', async () => {
        if (!await confirmDialog('结束只读参观？', item.name + ' 的邀请码和已登录的参观页面将立即失效。', '撤销')) return;
        try {
          render(await api('/api/visit-invitations/' + item.id, { method: 'DELETE' }));
          toast('已撤销');
        } catch (err) { toast(err.message); }
      });
      name.append(el('strong', '', item.name), revoke);
      row.append(name, el('p', 'jt-hint', item.count + ' 个对话 · ' + until(item.expiresAt)));
      if (item.link) row.append(inviteBox(item.link, '待领取 · 只发给这位访客', toast));
      else row.append(el('p', 'jt-text', '已领取 · ' + new Date(item.joinedAt).toLocaleString('zh-CN')));
      body.append(row);
    }
    if (invitations.length) body.append(el('p', 'jt-hint', '范围：签发时各对话当前分支的已完成正文。含归档和未分组对话，不含附件、工具过程和后续新消息。正文可能含私人内容，访客可以复制或截图。'));
  };
  let revision = 0;
  const refresh = async () => {
    const requested = ++revision;
    body.replaceChildren(el('p', 'jt-hint', '读取邀请中…'));
    if (document.hidden || !dlg.open) return;
    try {
      const data = await api('/api/visit-invitations');
      if (requested === revision && !document.hidden) render(data);
    } catch (err) { if (requested === revision) body.replaceChildren(el('p', 'sheet-error', err.message)); }
  };
  document.addEventListener('visibilitychange', refresh);
  const clear = () => { revision++; body.replaceChildren(); };
  window.addEventListener('pagehide', clear);
  dlg.addEventListener('close', () => {
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('pagehide', clear);
    route(false);
  });
  await refresh();
}
