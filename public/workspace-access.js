// One copyable code carries the issuer so a different instance can redeem it.
// The same secret in a URL fragment lets a visitor open the host directly.
import { el } from './dom.js';
import { button } from './team-view.js';

export const roles = [['viewer', '只读'], ['editor', '读写'], ['manager', '空间管理员']];
export const roleName = (value) => roles.find(([id]) => value === id)?.[1] || '';
export const until = (time) => time ? new Date(time).toLocaleString('zh-CN', { hour12: false }) + (time <= Date.now() ? ' 已过期' : ' 截止') : '长期有效';

export function parseInvitation(value, local = false) {
  try {
    const raw = value.trim();
    const parts = /^MB1\.([a-zA-Z0-9_-]+)\.((?:(?:admin|visit)\.)?[a-zA-Z0-9_-]{43})$/.exec(raw);
    const url = parts ? new URL(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')) + '/team#' + parts[2])
      : local && /^(?:(?:admin|visit)\.)?[\w-]{43}$/.test(raw) ? new URL('/team#' + raw, location.origin) : new URL(raw);
    if (url.username || url.password || url.pathname !== '/team' || url.search || !/^#(?:(?:admin|visit)\.)?[\w-]{43}$/.test(url.hash)) throw Error();
    if (local && url.origin !== location.origin) throw Error();
    if (!local && (url.protocol !== 'https:' || url.hash.includes('.'))) throw Error();
    return url;
  } catch {
    throw new Error(local ? '请粘贴本站的邀请码或邀请链接' : '请使用对方 HTTPS 站点的工作空间邀请码或链接。实例管理员邀请只能在邀请方登录。');
  }
}

export function inviteBox(link, message, toast) {
  const box = el('div', 'jt-link');
  box.append(el('p', '', message));
  const field = el('input');
  const url = location.origin + '/team#' + link;
  const code = 'MB1.' + btoa(location.origin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + '.' + link;
  field.readOnly = true;
  field.value = url;
  field.setAttribute('aria-label', '邀请链接');
  field.addEventListener('focus', () => field.select());
  const copy = (label, value) => button(label, 'btn btn-primary btn-sm', async () => {
    field.value = value;
    try { await navigator.clipboard.writeText(value); toast('已复制'); }
    catch { field.focus(); field.select(); toast('请长按或按 Ctrl+C 复制'); }
  });
  const row = el('div', 'jt-link-row');
  row.append(copy('复制邀请码', code), copy('复制链接', url));
  box.append(field, row);
  return box;
}

export function deadlinePicker(current) {
  const host = el('div', 'jt-deadline');
  const label = el('label', 'jt-hint', '访问期限');
  const select = el('select');
  select.setAttribute('aria-label', '访问期限');
  for (const [key, text] of [['1', '1 小时'], ['24', '1 天'], ['168', '7 天'], ['720', '30 天'], ['custom', '指定时间'], ['none', '长期']]) {
    select.append(new Option(text, key));
  }
  const input = el('input');
  input.type = 'datetime-local';
  input.step = '1';
  input.setAttribute('aria-label', '截止时间');
  select.value = current === undefined ? '24' : current ? 'custom' : 'none';
  if (current) input.value = new Date(current - new Date(current).getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  const update = () => { input.hidden = select.value !== 'custom'; input.required = !input.hidden; };
  select.addEventListener('change', update);
  update();
  label.append(select);
  host.append(label, input);
  return {
    host,
    read() {
      if (select.value === 'none') return null;
      if (select.value !== 'custom') return Date.now() + Number(select.value) * 3600000;
      const time = new Date(input.value).getTime();
      if (!(time > Date.now())) throw new Error('请选择将来的截止时间');
      return time;
    },
  };
}

export function sheet(title, cls = '') {
  const dlg = el('dialog', 'dialog jt-form ' + cls);
  dlg.setAttribute('aria-label', title);
  const head = el('div', 'jt-about-head');
  head.append(el('h2', 'dialog-title', title), button('关闭', 'btn btn-ghost btn-sm', () => dlg.close()));
  const body = el('div', 'jt-sheet');
  dlg.append(head, body);
  dlg.addEventListener('close', () => { dlg.remove(); dlg.replaceChildren(); });
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, body };
}
