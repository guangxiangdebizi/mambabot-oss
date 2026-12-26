// The dialog of a sign-in that gives an address and takes back a code: the server runs the CLI's own
// login, the owner signs in on the service's page and pastes the code it shows. Used for Antigravity
// (gemini-login.js) and Claude (claude-login.js).
import { el, iconButton } from './dom.js';

const POLL_MS = 900;
const WAITING = ['starting', 'verifying', 'committing'];

function step(n, text) {
  const row = el('div', 'glogin-step');
  row.append(el('span', 'glogin-num', String(n)), el('span', 'glogin-step-text', text));
  return row;
}

/**
 * @param spec.path     where the sign-in is steered (POST { action }); `spec.status` tells how it stands
 * @param spec.start    (hooks) => the body that starts it
 * @param spec.texts    (hooks) => { title, preparing, first, open, second, placeholder, submit, done(view) }
 * @returns open(hooks): `hooks` { api, reloadModels, … }. Picks up a sign-in already in progress.
 */
export function createCodeLogin({ id, path, status, start: startBody, texts }) {
  let dlg = null;
  let ctx = null;
  let pollTimer = null;
  let view = { phase: 'idle' };

  const stopPoll = () => { clearTimeout(pollTimer); pollTimer = null; };
  const post = async (body) => (await ctx.api(path, { method: 'POST', body })).login;

  function ensureDialog() {
    if (dlg) return;
    dlg = el('dialog', 'dialog sheet glogin-sheet');
    dlg.setAttribute('aria-labelledby', id);
    const head = el('div', 'sheet-head');
    const title = el('h2', 'dialog-title');
    title.id = id;
    const close = iconButton('x', '关闭', 'icon-btn');
    close.addEventListener('click', () => dlg.close());
    head.append(title, close);
    dlg.append(head, el('div', 'sheet-body glogin-body'));
    dlg.addEventListener('close', onClose);
    document.body.append(dlg);
  }

  async function onClose() {
    stopPoll();
    const active = ['starting', 'awaiting_code', 'verifying'].includes(view.phase);
    if (active) await post({ action: 'cancel' }).catch(() => {});
    view = { phase: 'idle' };
  }

  function button(text, onClick) {
    const b = el('button', 'btn btn-primary', text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  function render(error = '') {
    const t = texts(ctx);
    const nodes = [];
    if (view.phase === 'starting' || view.phase === 'idle') {
      nodes.push(el('p', 'dialog-text', t.preparing));
    } else if (view.phase === 'awaiting_code') {
      nodes.push(step(1, t.first));
      const open = el('a', 'btn btn-primary glogin-open', t.open);
      open.href = view.url;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      nodes.push(open);
      nodes.push(step(2, t.second));
      const form = el('form', 'glogin-form');
      const input = el('input', 'glogin-code');
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = t.placeholder;
      input.setAttribute('aria-label', '授权码');
      const submit = el('button', 'btn btn-primary', t.submit);
      submit.type = 'submit';
      form.append(input, submit);
      form.addEventListener('submit', (e) => { e.preventDefault(); sendCode(input.value); });
      nodes.push(form);
      error ||= view.message || '';
    } else if (view.phase === 'committing') {
      nodes.push(el('p', 'dialog-text', '正在更新账号并检查连接…'));
    } else if (view.phase === 'verifying') {
      nodes.push(el('p', 'dialog-text', '正在验证授权码…'));
    } else if (view.phase === 'done') {
      nodes.push(el('p', 'dialog-text', t.done(view)), button('好的', () => dlg.close()));
    } else if (view.phase === 'failed') {
      nodes.push(el('p', 'dialog-text glogin-error', view.message || '登录没有完成'), button('重新开始', () => start()));
    }
    if (error) nodes.push(el('p', 'glogin-error', error));
    dlg.querySelector('.glogin-body').replaceChildren(...nodes);
  }

  async function poll() {
    stopPoll();
    if (!dlg?.open) return;
    try {
      const { login } = await ctx.api(status);
      if (login) view = login;
    } catch { /* keep polling */ }
    render();
    if (WAITING.includes(view.phase)) pollTimer = setTimeout(poll, POLL_MS);
    if (view.phase === 'done') await ctx.reloadModels?.();
  }

  async function start() {
    view = { phase: 'starting' };
    render();
    try {
      view = await post(startBody(ctx));
    } catch (err) {
      view = { phase: 'failed', message: err.message };
    }
    render();
    if (WAITING.includes(view.phase)) poll(); // e.g. already running in another tab
  }

  async function sendCode(code) {
    if (!code.trim()) { render('请先粘贴授权码'); return; }
    try {
      view = await post({ action: 'code', code });
    } catch (err) {
      render(err.message);
      return;
    }
    render();
    poll();
  }

  return (hooks) => {
    ctx = hooks;
    ensureDialog();
    dlg.querySelector('.dialog-title').textContent = texts(ctx).title;
    if (!dlg.open) dlg.showModal();
    start();
  };
}
