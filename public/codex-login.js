// Adds a Codex / ChatGPT Team workspace from the web page: the server runs standard `codex login`
// (browser OAuth on loopback 127.0.0.1:1455, which works on Team workspaces where `--device-auth`
// is disabled); the owner picks a Team workspace in any browser and pastes the resulting
// `http://127.0.0.1:1455/auth/callback?...` URL back here. Appears in the picker without restart.
import { el, iconButton } from './dom.js';

const POLL_MS = 900;
let dlg = null;
let ctx = null;
let pollTimer = null;
let revision = 0;
const pending = new Set(['starting', 'awaiting_code', 'verifying', 'committing']);
let view = { phase: 'idle' };

const stopPoll = () => { clearTimeout(pollTimer); pollTimer = null; };

function ensureDialog() {
  if (dlg) return dlg;
  dlg = el('dialog', 'dialog sheet glogin-sheet');
  dlg.setAttribute('aria-labelledby', 'clogin-title');
  const head = el('div', 'sheet-head');
  const title = el('h2', 'dialog-title', '添加 Codex 空间 / 账号');
  title.id = 'clogin-title';
  const close = iconButton('x', '关闭', 'icon-btn');
  close.addEventListener('click', () => dlg.close());
  head.append(title, close);
  dlg.append(head, el('div', 'sheet-body glogin-body'));
  dlg.addEventListener('close', onClose);
  document.body.append(dlg);
  return dlg;
}

async function onClose() {
  stopPoll();
  revision++;
  const active = pending.has(view.phase) && view.phase !== 'committing';
  view = { phase: 'idle' };
  dlg.querySelector('.glogin-body').replaceChildren();
  if (active) await ctx.api('/api/codex-accounts/login', { method: 'POST', body: { action: 'cancel' } }).catch(() => {});
}

function step(n, text) {
  const row = el('div', 'glogin-step');
  row.append(el('span', 'glogin-num', String(n)), el('span', 'glogin-step-text', text));
  return row;
}

function render(error = '') {
  const body = dlg.querySelector('.glogin-body');
  const nodes = [];
  if (view.phase === 'starting' || view.phase === 'idle') {
    nodes.push(el('p', 'dialog-text', '正在生成 OpenAI 登录链接…'));
  } else if (view.phase === 'awaiting_code') {
    const targetName = ctx.target?.workspaceName || ctx.target?.name || ctx.target?.email || '原空间';
    nodes.push(step(1, ctx.target
      ? `打开 OpenAI 登录，选中原空间「${targetName}」并同意授权。选错空间不会更改原账号。`
      : '打开 OpenAI 登录，选择要添加的 ChatGPT / Team 工作空间并同意授权（同一邮箱可多次添加不同 Team 空间）。'));
    const open = el('a', 'btn btn-primary glogin-open', '打开 OpenAI 登录');
    open.href = view.url;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    nodes.push(open);
    nodes.push(step(2, '远程访问时，授权后浏览器会跳到无法访问的 http://127.0.0.1:1455/auth/callback?... 页面（正常现象），复制地址栏完整网址，仅粘贴到这里。请勿发到聊天里。本机访问会自动完成。'));
    const form = el('form', 'glogin-form');
    const input = el('input', 'glogin-code');
    input.type = 'password';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = '粘贴 http://127.0.0.1:1455/auth/callback?... 完整网址';
    input.setAttribute('aria-label', '回调网址');
    const submit = el('button', 'btn btn-primary', ctx.target ? '确认授权' : '完成添加');
    submit.type = 'submit';
    form.append(input, submit);
    form.addEventListener('submit', (e) => { e.preventDefault(); sendCallback(input.value); });
    nodes.push(form);
  } else if (view.phase === 'committing') {
    nodes.push(el('p', 'dialog-text', '正在读取工作空间信息并检查连接…'));
  } else if (view.phase === 'verifying') {
    nodes.push(el('p', 'dialog-text', '正在验证授权…'));
  } else if (view.phase === 'done') {
    const added = view.label || view.workspaceName || view.email || '新空间';
    nodes.push(el('p', 'dialog-text', view.message || `已添加「${added}」。在模型菜单里点一下就能切换。`));
    const ok = el('button', 'btn btn-primary', '好的');
    ok.type = 'button';
    ok.addEventListener('click', () => dlg.close());
    nodes.push(ok);
  } else if (view.phase === 'failed') {
    nodes.push(el('p', 'dialog-text glogin-error', view.message || '登录没有完成'));
    const again = el('button', 'btn btn-primary', '重新开始');
    again.type = 'button';
    again.addEventListener('click', () => start());
    nodes.push(again);
  }
  if (error) nodes.push(el('p', 'glogin-error', error));
  body.replaceChildren(...nodes);
}

// Ignore a slow status response if the user submitted a callback or closed the dialog.
async function update(body = null) {
  stopPoll();
  if (!dlg?.open) return;
  const ticket = ++revision;
  let next;
  let error = '';
  try {
    const result = body
      ? await ctx.api('/api/codex-accounts/login', { method: 'POST', body })
      : await ctx.api('/api/codex-accounts');
    next = result.login;
  } catch (err) {
    if (body?.action === 'callback') {
      next = { ...view, phase: 'awaiting_code' };
      error = err.message;
    } else if (body) next = { phase: 'failed', message: err.message };
  }
  if (ticket !== revision || !dlg.open) return;
  // Keep the input intact while the owner is pasting the URL.
  const same = next && next.phase === view.phase && next.url === view.url;
  if (next) view = next;
  if (view.phase === 'idle') view = { phase: 'failed', message: '登录已结束，请重新开始' };
  if (!same || error) render(error);
  if (pending.has(view.phase)) pollTimer = setTimeout(() => update(), POLL_MS);
  if (view.phase === 'done') await ctx.reloadModels?.();
}

function start() {
  view = { phase: 'starting' };
  render();
  return update(ctx.target ? { action: 'renew', account: ctx.target.id } : { action: 'start' });
}

function sendCallback(url) {
  if (!url.trim()) { render('请先粘贴回调网址'); return; }
  view = { ...view, phase: 'verifying' };
  render();
  return update({ action: 'callback', url });
}

/** `hooks`: { api, reloadModels, target? }. Picks up a sign-in already in progress. */
export function openCodexLogin(hooks) {
  ctx = hooks;
  ensureDialog();
  dlg.querySelector('#clogin-title').textContent = hooks.target ? '重新登录 Codex 空间' : '添加 Codex 空间 / 账号';
  if (!dlg.open) dlg.showModal();
  start();
}
