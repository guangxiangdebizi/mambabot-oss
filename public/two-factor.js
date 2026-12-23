// Settings › 登录密钥与已登录的浏览器: turning two-step login on (scan, confirm, keep the
// recovery codes) and off.
import { el } from './dom.js';
import { qrSvg } from './qr.js';

function field(type, placeholder, attrs = {}) {
  const input = el('input');
  Object.assign(input, { type, placeholder, required: true, ...attrs });
  input.setAttribute('aria-label', placeholder);
  return input;
}

function button(text, cls = 'btn btn-primary btn-sm', type = 'submit') {
  const b = el('button', cls, text);
  b.type = type;
  return b;
}

async function copy(text, h) {
  try { await navigator.clipboard.writeText(text); h.toast('已复制'); } catch { h.toast('复制失败，请长按选择'); }
}

/** `onAccount` gets the fresh sessions/status whenever the server returns them. */
export function twoFactorCard(status, h, onAccount) {
  const card = el('details', 'sec-card tf-card');
  const summary = el('summary', '', '两步验证');
  summary.append(el('span', `tf-state${status.enabled ? ' is-on' : ''}`, status.enabled ? '已开启' : '未开启'));
  const body = el('div', 'tf-body');
  card.append(summary, body);

  const form = (nodes, run) => {
    const f = el('form', 'sec-form');
    f.append(...nodes);
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const b = f.querySelector('[type=submit]');
      b.disabled = true;
      try { await run(); } catch (err) { if (err.status !== 401) h.toast(err.message); } finally { b.disabled = false; }
    });
    return f;
  };
  const post = (path, data) => h.api(`/api/auth/2fa/${path}`, { method: 'POST', body: data });

  function off() {
    const key = field('password', '当前登录密钥', { autocomplete: 'current-password' });
    body.replaceChildren(
      el('p', 'sheet-muted', '登录时除了密钥，还要输入手机验证器里的 6 位数字。密钥泄露了，别人也登不进来。'),
      form([key, button('开始设置')], async () => scan(await post('begin', { currentPassword: key.value }))),
    );
  }

  function scan({ secret, uri }) {
    const code = field('text', '验证器显示的 6 位数字', { inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 7 });
    const open = el('a', 'btn btn-sm tf-open', '在这台手机的验证器里打开');
    open.href = uri;
    const manual = el('div', 'tf-secret');
    manual.append(el('code', '', secret.match(/.{4}/g).join(' ')));
    const cp = button('复制', 'link-btn', 'button');
    cp.addEventListener('click', () => copy(secret, h));
    manual.append(cp);
    body.replaceChildren(
      el('p', 'sheet-muted', '用验证器 App（Google Authenticator、Microsoft Authenticator、1Password 等）扫码，扫不了就手动输入下面的密钥。'),
      qrSvg(uri, '两步验证二维码'), open, manual,
      form([code, button('确认开启')], async () => {
        const res = await post('enable', { code: code.value });
        codes(res);
      }),
    );
    code.focus({ preventScroll: true });
  }

  function codes(res) {
    const text = res.recoveryCodes.join('\n');
    const list = el('ol', 'tf-codes');
    for (const c of res.recoveryCodes) list.append(el('li', '', c));
    const cp = button('复制全部', 'btn btn-sm', 'button');
    cp.addEventListener('click', () => copy(text, h));
    const done = button('我存好了', 'btn btn-primary btn-sm', 'button');
    done.addEventListener('click', () => onAccount(res));
    const row = el('div', 'tf-actions');
    row.append(cp, done);
    summary.lastChild.textContent = '已开启';
    summary.lastChild.classList.add('is-on');
    body.replaceChildren(
      el('p', 'tf-note', `两步验证已开启${res.revoked ? `，其他 ${res.revoked} 个浏览器已退出` : ''}。把恢复码存到手机以外的地方：手机丢了靠它登录，每个只能用一次，只显示这一次。`),
      list, row,
    );
  }

  function on() {
    const key = field('password', '当前登录密钥', { autocomplete: 'current-password' });
    body.replaceChildren(
      el('p', 'sheet-muted', `恢复码还剩 ${status.recoveryLeft} 个。换手机或补恢复码时，先关闭再重新开启。`),
      form([key, button('关闭两步验证', 'btn btn-sm danger-text')], async () => {
        const res = await post('disable', { currentPassword: key.value });
        h.toast('两步验证已关闭');
        onAccount(res);
      }),
    );
  }

  (status.enabled ? on : off)();
  return card;
}
