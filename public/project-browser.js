// The browser a project's chats use: its field in the project's settings, the line above which
// messages are typed (is it running, is this chat connected, was it really used), and the note
// under a reply that used it. The server side is project-browser.js.
import { el } from './dom.js';

const RECHECK_MS = 60 * 1000;
const PREFIX = 'mcp__project-browser__';
const $ = (id) => document.getElementById(id);
const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });

let h = null; // { api, toast, openSettings }
let now = { projectId: null, runtime: null, conv: null };
let view = null; // the server's { browser, devices } for now.projectId
let checkedAt = 0;
let checking = false;

/** Calls of the project's browser in a reply: { calls, last: { at, tool } }. */
export function browserUse(msg) {
  const calls = (msg?.parts || []).filter((p) => p.type === 'tool'
    && (p.name?.startsWith(PREFIX) || p.extension?.name === 'project-browser' || /^project-browser · /.test(p.summary || '')));
  const last = calls.at(-1);
  return { calls: calls.length, last: last ? { at: last.at || null, tool: last.name?.startsWith(PREFIX) ? last.name.slice(PREFIX.length) : (last.summary || '').split(' · ').at(-1) } : null };
}

/** Under a reply: which browser it used, on which computer, or why it could not. */
export function replyBrowser(msg) {
  if (!msg.browser) return null;
  const { calls, last } = browserUse(msg);
  const failed = msg.browser.state === 'failed';
  if (!calls && !failed) return null;
  const node = el('span', `reply-browser${failed ? ' is-failed' : ''}`, failed && !calls ? `${msg.browser.label} 未接入` : `${msg.browser.label} · ${calls} 次`);
  node.title = failed ? msg.browser.reason : `这条回复调用了 ${calls} 次${last?.at ? `，最近 ${clock(last.at)}` : ''}`;
  return node;
}

/* ---------- the line at the composer ---------- */

const lastReply = () => {
  const { conv } = now;
  const byId = new Map((conv?.messages || []).map((m) => [m.id, m]));
  for (let m = byId.get(conv?.leafId); m; m = byId.get(m.parentId)) if (m.role === 'assistant') return m;
  return null;
};

function facts() {
  const { browser } = view;
  const reply = lastReply();
  const info = reply?.browser;
  const same = info && info.host === browser.host && info.port === browser.port;
  const use = same ? browserUse(reply) : { calls: 0, last: null };
  const device = checking && !browser.device ? ['wait', '正在检查…']
    : !browser.device ? ['wait', '还没有检查']
      : browser.device.ok ? ['ok', `正在运行${browser.device.version ? `（v${browser.device.version}）` : ''}，${clock(browser.device.checkedAt)} 检查`]
        : ['bad', browser.device.reason];
  const chat = !same ? ['wait', '发出下一条消息时接入']
    : info.state === 'failed' ? ['bad', info.reason || '没有接入']
      : info.state === 'attached' || use.calls ? ['ok', '已接入'] : ['wait', '等待 AI 服务确认'];
  const task = !same ? '最近一次回复没有用到'
    : use.calls ? `最近一次回复调用了 ${use.calls} 次${use.last.at ? `，${clock(use.last.at)}` : ''}（${use.last.tool}）` : '最近一次回复没有调用';
  return { device, chat, task, calls: use.calls };
}

function render() {
  let box = $('browser-line');
  if (!view?.browser || !now.projectId) { box?.remove(); return; }
  if (!box) {
    box = el('details', 'browser-line');
    box.id = 'browser-line';
    $('composer-error')?.before(box);
    document.addEventListener('pointerdown', (e) => { if (box.open && !box.contains(e.target)) box.open = false; });
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape' && box.open) { e.stopPropagation(); box.open = false; box.querySelector('summary').focus(); } });
  }
  const { device, chat, task, calls } = facts();
  const tone = [device[0], chat[0]].includes('bad') ? 'bad' : device[0] === 'ok' ? 'ok' : 'wait';
  const sum = el('summary');
  sum.append(el('span', `browser-dot is-${tone}`), el('span', 'browser-name', view.browser.label),
    el('span', 'browser-state', device[0] === 'bad' ? '连不上' : chat[0] === 'bad' ? '未接入' : chat[0] === 'ok' ? (calls ? `已接入 · 用了 ${calls} 次` : '已接入') : device[0] === 'ok' ? '可用' : '检查中'));
  const panel = el('div', 'browser-panel');
  const list = el('dl');
  for (const [k, [state, text]] of [['电脑上的浏览器', device], ['这个对话', chat], ['实际使用', [calls ? 'ok' : 'wait', task]]]) {
    const dd = el('dd', '', text);
    dd.dataset.state = state;
    list.append(el('dt', '', k), dd);
  }
  const actions = el('div', 'browser-actions');
  const again = el('button', 'btn btn-ghost btn-sm', checking ? '检查中…' : device[0] === 'bad' ? '重新连接' : '重新检查');
  again.type = 'button';
  again.disabled = checking;
  again.addEventListener('click', () => load(true));
  const change = el('button', 'btn btn-ghost btn-sm', '更换浏览器');
  change.type = 'button';
  change.addEventListener('click', () => { box.open = false; h.openSettings(now.projectId); });
  actions.append(again, change);
  panel.append(list, actions);
  box.replaceChildren(sum, panel);
}

async function load(force = false) {
  const { projectId } = now;
  if (!projectId || checking || (!force && Date.now() - checkedAt < RECHECK_MS)) return;
  checkedAt = Date.now();
  const path = `/api/projects/${encodeURIComponent(projectId)}/browser`;
  try {
    if (view?.projectId !== projectId) view = { projectId, ...(await h.api(path)) };
    if (now.projectId !== projectId) return;
    if (!view.browser) { render(); return; }
    checking = true;
    render();
    const fresh = await h.api(`${path}?check=1`);
    if (now.projectId === projectId) view = { projectId, ...fresh };
  } catch (err) {
    if (force && err.status !== 401) h.toast(err.message);
  } finally {
    checking = false;
    render();
    if (now.projectId !== projectId) { checkedAt = 0; load(); }
  }
}

/** Called whenever the shown chat, its project or its AI service may have changed. */
export function syncProjectBrowser(project, conv, runtime) {
  const moved = (project?.id || null) !== now.projectId;
  const other = moved || runtime !== now.runtime || (conv?.id || null) !== (now.conv?.id || null);
  now = { projectId: project?.id || null, runtime, conv };
  if (moved) view = null;
  if (!h) return;
  if (moved || (other && Date.now() - checkedAt > 5000)) checkedAt = 0;
  if (view || moved) render();
  load();
}

/** A live reply said something new. */
export function noteBrowserUse(msg) { if (msg?.browser && view?.browser) render(); }

export function initProjectBrowser(hooks) { h = hooks; }

/* ---------- project settings ---------- */

const same = (a, b) => (a?.port === b?.port && (a?.host || null) === (b?.host || null));

/** The field in the project's settings: { node, value() }. */
export function browserField(projectId, current) {
  let chosen = current || null;
  let found = [];
  const node = el('div', 'pb-field');
  const list = el('div', 'perm-list');
  list.setAttribute('role', 'radiogroup');
  list.setAttribute('aria-label', '默认浏览器');
  const bar = el('div', 'pb-find');
  const where = el('select');
  where.setAttribute('aria-label', '在哪台电脑上查找');
  const find = el('button', 'btn btn-ghost btn-sm', '查找浏览器');
  find.type = 'button';
  bar.append(where, find);
  const note = el('p', 'sheet-muted');
  note.setAttribute('role', 'status');
  let names = new Map();
  const hostName = (host) => names.get(host || '') || host || '服务器';

  const draw = () => {
    const rows = [null, ...(current ? [current] : []), ...found.filter((b) => !same(b, current))];
    list.replaceChildren(...rows.map((b) => {
      const opt = el('label', 'perm-opt');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'project-browser';
      radio.checked = b ? same(b, chosen) : !chosen;
      radio.addEventListener('change', () => { if (radio.checked) chosen = b; });
      const seen = b && found.find((f) => same(f, b));
      const text = el('span', 'perm-text');
      text.append(el('span', 'perm-label', b ? `${seen?.label || b.label || b.name} · ${hostName(b.host)}` : '不指定'),
        el('span', 'perm-desc', b ? [`端口 ${b.port}`, seen?.version && `v${seen.version}`, same(b, current) && '当前选择'].filter(Boolean).join(' · ') : '由每个 AI 服务用自己配置的浏览器'));
      opt.append(radio, text);
      return opt;
    }));
  };

  find.addEventListener('click', async () => {
    find.disabled = true;
    note.textContent = `正在「${hostName(where.value)}」上查找…`;
    try {
      ({ browsers: found } = await h.api(`/api/project-browsers?host=${encodeURIComponent(where.value)}`));
      note.textContent = found.length ? `找到 ${found.length} 个。同一台电脑上的多个浏览器登录的账号不同，按端口区分。` : '没有找到正在运行的浏览器。先在那台电脑上打开 Waymark 或 BrowserOS，再查找。';
      draw();
    } catch (err) {
      if (err.status !== 401) note.textContent = err.message;
    } finally { find.disabled = false; }
  });

  node.append(el('span', 'field-label', '默认浏览器（换 AI 服务或新开对话都用它）'), list, bar, note);
  draw();
  h.api(`/api/projects/${encodeURIComponent(projectId)}/browser`).then(({ devices }) => {
    names = new Map(devices.map((d) => [d.host || '', d.name]));
    where.replaceChildren(...devices.map((d) => new Option(d.name, d.host || '')));
    if (current?.host) where.value = current.host;
    draw();
  }).catch((err) => { if (err.status !== 401) note.textContent = err.message; });

  return {
    node,
    value: () => (chosen ? { host: chosen.host || null, port: chosen.port, name: chosen.name } : null),
    saved: () => { checkedAt = 0; view = null; load(); },
  };
}
