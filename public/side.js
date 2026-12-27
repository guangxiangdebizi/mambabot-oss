// Side-question panel (提问, like /btw): questions about the chat or the running task, answered
// right away in an isolated session (src/sidequestion.js) without interrupting or polluting the
// main conversation. Supports stopping mid-answer (keeping partial output), continuous multi-turn
// follow-up, an optional read-only inspection-command mode (ps/ss/git status/logs), and one-click
// promotion into a standalone sidebar conversation.
import { icon } from './icons.js';
import { renderMarkdown } from './markdown.js';
import { highlight } from './highlight.js';
import { Drafts, draftAutosave, joinTexts } from './drafts.js';
import { el } from './dom.js';
import { fitText, keepEnd } from './geometry.js';
import { focusWidget, setWidgetState } from './widget-registry.js';
import { clock, fullTime } from './time.js';

const $ = (id) => document.getElementById(id);
const ui = {
  panel: $('side-panel'), back: $('sd-back'), close: $('sd-close'),
  feed: $('sd-feed'), form: $('sd-form'), input: $('sd-input'), send: $('sd-send'), error: $('sd-error'),
};
const narrow = window.matchMedia('(max-width: 767px)');
const coarse = window.matchMedia('(pointer: coarse)');

const ALLOW_KEY = 'aw.sideAllowTools';
let hooks = {};
const drafts = new Drafts('aw.sideDrafts');
let flushDraft;
const polls = new Map(); // btw id -> timer
const unread = new Set(); // answered while the panel was closed
const st = {
  draftKey: null,
  sending: false,
  stick: true,
  allowTools: (() => { try { return localStorage.getItem(ALLOW_KEY) === '1'; } catch { return false; } })(),
  bar: null,
  modeBtn: null,
  clearBtn: null,
};

const localId = () => `local-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const list = () => {
  const conv = hooks.conv();
  const since = conv?.btwClearedAt || '';
  return (conv?.btw || []).filter((b) => !since || b.status === 'running' || (b.createdAt || '') > since);
};
const setError = (text) => { ui.error.textContent = text || ''; ui.error.hidden = !text; };
const runtimeSupported = () => (hooks.supported ? hooks.supported() !== false : true);
const serviceLabel = () => hooks.serviceName?.() || 'AI 助理';

export function isSideOpen() { return !ui.panel.hidden; }

export function openSide() {
  hooks.closeOthers?.();
  ui.panel.hidden = false;
  document.body.classList.add('bp-open');
  setWidgetState('side', { active: true });
  syncSide();
  for (const b of list()) unread.delete(b.id);
  renderFeed(true);
  if (!coarse.matches && !ui.input.disabled) ui.input.focus();
  else if (narrow.matches) ui.back.focus();
}

export function closeSide({ focus = true } = {}) {
  if (ui.panel.hidden) return;
  ui.panel.hidden = true;
  document.body.classList.remove('bp-open');
  setWidgetState('side', { active: false });
  if (focus) focusWidget('side');
}

function blocked() {
  if (!runtimeSupported()) return `${serviceLabel()} 暂不支持旁路提问，请在主对话发送`;
  const why = hooks.blockedReason?.();
  if (why) return why;
  if (list().some((b) => b.status === 'running')) return '上一个问题还在回答，可点“停止”或稍等';
  return '';
}

// Keep the original bare conversation ids used by aw.sideDrafts.
const slot = (key) => key.replace(/^c:/, '');
export function adoptSide(from, to) {
  const shown = st.draftKey === slot(from);
  if (shown) flushDraft?.();
  drafts.move(slot(from), slot(to));
  if (shown) st.draftKey = slot(to);
}

export function syncSide() {
  const id = slot(hooks.chatKey());
  if (id !== st.draftKey) {
    flushDraft?.();
    st.draftKey = id;
    ui.input.value = (id && drafts.get(id)?.text) || '';
    autosize();
    setError('');
    st.stick = true;
  }
  for (const b of list()) if (b.status === 'running' && !b.id.startsWith('local-')) poll(b.id);
  if (isSideOpen()) { for (const b of list()) unread.delete(b.id); renderFeed(); } else renderChrome();
}

/** A question that was not asked: back in the field, above what is being written there. */
function giveBack(question) {
  ui.input.value = joinTexts(question, ui.input.value);
  if (st.draftKey) drafts.set(st.draftKey, ui.input.value);
  autosize();
}

export async function askSide(question) {
  if (!isSideOpen()) openSide();
  const why = blocked();
  if (why || st.sending) {
    giveBack(question);
    setError(why || '正在提交上一个问题');
    return;
  }
  setError('');
  st.sending = true;
  renderChrome();
  let conv = hooks.conv();
  if (!conv?.id && hooks.ensureConv) {
    const source = st.draftKey;
    try {
      conv = await hooks.ensureConv();
    } catch (err) {
      st.sending = false;
      if (source !== st.draftKey) {
        drafts.giveBack(source, question);
        renderChrome();
        return;
      }
      giveBack(question);
      if (err.status !== 401) setError(err.message);
      renderChrome();
      return;
    }
  }
  if (!conv?.id) {
    st.sending = false;
    giveBack(question);
    setError('请先创建或打开一个对话');
    renderChrome();
    return;
  }
  const temp = {
    id: localId(), question, answer: '', status: 'running',
    createdAt: new Date().toISOString(), allowTools: st.allowTools, tools: [],
  };
  conv.btw = [...(conv.btw || []), temp];
  if (hooks.conv()?.id === conv.id) { st.stick = true; renderFeed(true); }
  try {
    const { btw } = await hooks.api(`/api/conversations/${conv.id}/btw`, {
      method: 'POST', body: { text: question, allowTools: st.allowTools },
    });
    const cur = hooks.conv();
    if (cur?.id === conv.id) {
      cur.btw = (cur.btw || []).filter((b) => b !== temp && b.id !== btw.id).concat(btw);
      renderFeed();
      poll(btw.id);
    }
  } catch (err) {
    const cur = hooks.conv();
    for (const c of [conv, cur]) if (c?.btw) c.btw = c.btw.filter((b) => b !== temp);
    if (cur?.id !== conv.id) {
      drafts.set(conv.id, joinTexts(question, drafts.get(conv.id)?.text));
      return;
    }
    giveBack(question);
    renderFeed();
    if (err.status !== 401) setError(`${err.message}（问题已放回输入框）`);
  } finally {
    st.sending = false;
    renderChrome();
  }
}

function poll(id) {
  if (polls.has(id)) return;
  const convId = hooks.conv()?.id;
  const stop = () => { clearTimeout(polls.get(id)); polls.delete(id); };
  const tick = async () => {
    if (hooks.conv()?.id !== convId) { stop(); return; }
    try {
      const { btw } = await hooks.api(`/api/conversations/${convId}/btw/${id}`);
      const all = hooks.conv()?.id === convId ? (hooks.conv().btw || []) : [];
      const i = all.findIndex((b) => b.id === id);
      if (i < 0) { stop(); return; }
      const prev = all[i];
      const changed = prev.answer !== btw.answer || prev.status !== btw.status
        || JSON.stringify(prev.tools || []) !== JSON.stringify(btw.tools || []);
      all[i] = btw;
      if (changed) updateCard(btw);
      if (btw.status !== 'running') {
        stop();
        if (!isSideOpen()) {
          unread.add(id);
          if (btw.status === 'done') hooks.toast('旁路提问已回答，点右上角“提问”查看');
        }
        if (btw.status === 'done') hooks.announce('旁路提问已回答');
        renderChrome();
        return;
      }
    } catch (err) {
      if (err.status === 404 || err.status === 401) { stop(); return; }
    }
    polls.set(id, setTimeout(tick, 750));
  };
  polls.set(id, setTimeout(tick, 450));
}

async function stopSide(id) {
  const conv = hooks.conv();
  if (!conv?.id) return;
  try {
    const { btw } = await hooks.api(`/api/conversations/${conv.id}/btw/${id}`, {
      method: 'POST', body: { action: 'stop' },
    });
    const idx = (conv.btw || []).findIndex((b) => b.id === id);
    if (idx >= 0 && btw) conv.btw[idx] = btw;
    if (hooks.conv() === conv) renderFeed();
  } catch (err) {
    if (err.status !== 401) hooks.toast(err.message);
  }
}

async function promoteSide(id) {
  const conv = hooks.conv();
  if (!conv?.id) return;
  try {
    const { conversation } = await hooks.api(`/api/conversations/${conv.id}/btw/${id}`, {
      method: 'POST', body: { action: 'promote' },
    });
    hooks.toast('已转为独立对话');
    if (narrow.matches) closeSide({ focus: false });
    await hooks.onPromoted?.(conversation.id);
  } catch (err) {
    if (err.status !== 401) hooks.toast(err.message);
  }
}

async function clearAllSide() {
  const conv = hooks.conv();
  if (!conv?.id) return;
  try {
    const res = await hooks.api(`/api/conversations/${conv.id}/btw`, { method: 'DELETE' });
    conv.btw = res.btw || [];
    conv.btwClearedAt = new Date().toISOString();
    if (hooks.conv() === conv) renderFeed();
  } catch (err) {
    if (err.status !== 401) hooks.toast(err.message);
  }
}

async function remove(id) {
  const conv = hooks.conv();
  try {
    await hooks.api(`/api/conversations/${conv.id}/btw/${id}`, { method: 'DELETE' });
  } catch (err) {
    if (err.status !== 404) { if (err.status !== 401) hooks.toast(err.message); return; }
  }
  conv.btw = (conv.btw || []).filter((b) => b.id !== id);
  unread.delete(id);
  if (hooks.conv() === conv) renderFeed();
}

/* ---------- rendering ---------- */

const TOOL_TEXT = { Bash: '检查命令', Read: '读文件', Grep: '搜索', Glob: '找文件' };

function card(b) {
  const box = el('section', `btw btw-${b.status}`);
  box.dataset.btw = b.id;
  box.setAttribute('aria-label', '旁路提问');
  const q = el('div', 'btw-q');
  q.append(el('div', 'bubble', b.question));
  box.append(q);
  const ans = el('div', 'btw-a');
  if (Array.isArray(b.tools) && b.tools.length) {
    const tools = el('ul', 'btw-tools');
    for (const t of b.tools) {
      const mark = t.state === 'running' ? '⋯' : t.state === 'error' ? '✕' : '✓';
      const li = el('li', `btw-tool ${t.state}`, `${mark} ${TOOL_TEXT[t.name] || t.name}${t.summary ? `：${t.summary}` : ''}`);
      tools.append(li);
    }
    ans.append(tools);
  }
  if (b.answer) {
    const md = el('div', 'md');
    md.append(renderMarkdown(b.answer, document, { highlight: (code, lang) => highlight(document, code, lang) }));
    ans.append(md);
  }
  if (b.status === 'running') {
    const wait = el('p', 'btw-wait');
    const dots = el('span', 'thinking');
    dots.append(el('i'), el('i'), el('i'));
    wait.append(dots, el('span', '', b.answer ? '' : '正在回答…'));
    ans.append(wait);
  } else if (b.status === 'stopped') {
    ans.append(el('p', 'btw-stopped', b.answer ? '已提前停止（以上为已生成内容）' : '已停止'));
  } else if (b.status === 'error') {
    ans.append(el('p', 'btw-error', `没有回答：${b.error || '未知错误'}`));
  }
  box.append(ans);
  const foot = el('div', 'btw-foot');
  const timeEl = el('span', 'btw-time', clock(b.createdAt));
  if (b.createdAt) timeEl.title = fullTime(b.createdAt);
  foot.append(timeEl);
  if (b.status === 'running' && !b.id.startsWith('local-')) {
    const stopBtn = el('button', 'link-btn danger', '停止');
    stopBtn.type = 'button';
    stopBtn.dataset.action = 'stop';
    stopBtn.title = '停止生成并保留目前已输出的内容';
    foot.append(stopBtn);
  }
  if ((b.status === 'done' || b.status === 'stopped') && b.answer) {
    const bring = el('button', 'link-btn', '带入对话');
    bring.type = 'button';
    bring.dataset.action = 'bring';
    bring.title = '把这条问答放进主对话输入框，作为下一条消息的背景';
    foot.append(bring);
    const promote = el('button', 'link-btn', '转为新对话');
    promote.type = 'button';
    promote.dataset.action = 'promote';
    promote.title = '把这组旁路问答升级为侧边栏里的一条独立对话继续聊';
    foot.append(promote);
  }
  if (!b.id.startsWith('local-')) {
    const x = el('button', 'icon-btn btw-x');
    x.type = 'button';
    x.dataset.action = 'remove';
    x.setAttribute('aria-label', '删除这条旁路问答');
    x.title = '删除这条旁路问答';
    x.append(icon('trash', 16));
    foot.append(x);
  }
  box.append(foot);
  return box;
}

function updateCard(b) {
  if (!isSideOpen()) return;
  const node = ui.feed.querySelector(`[data-btw="${CSS.escape(b.id)}"]`);
  if (!node) { renderFeed(); return; }
  node.replaceWith(card(b));
  if (st.stick) ui.feed.scrollTop = ui.feed.scrollHeight;
}

function renderFeed(toBottom = false) {
  renderChrome();
  if (!isSideOpen()) return;
  const keep = ui.feed.scrollTop;
  ui.feed.replaceChildren();
  const items = [...list()].sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  if (!items.length) {
    const who = serviceLabel();
    const empty = el('div', 'sd-empty');
    empty.append(
      icon('question', 28),
      el('p', '', runtimeSupported() ? '在下面提问，不打断主对话任务。' : `${who} 当前不支持旁路提问。`),
      el('p', 'sd-meta', runtimeSupported()
        ? `由独立的 ${who} 会话回答，支持连续追问、中途停止并保留内容。默认只读查文件；点下方“可跑检查命令”可允许运行 ps / ss / git status / tail 等只读状态检查命令，绝不改动主任务文件。`
        : '跨电脑远程运行的对话请直接在主对话中发送或补充。'),
    );
    ui.feed.append(empty);
  }
  let prevAnchor = null;
  for (const b of items) {
    if (prevAnchor && b.anchorId && b.anchorId !== prevAnchor) {
      const div = el('div', 'day-divider sd-divider');
      div.append(el('span', '', '主对话已更新'));
      ui.feed.append(div);
    }
    if (b.anchorId) prevAnchor = b.anchorId;
    ui.feed.append(card(b));
  }
  const curLeaf = hooks.conv()?.leafId || null;
  if (items.length && prevAnchor && curLeaf && prevAnchor !== curLeaf && !items.some((b) => b.status === 'running')) {
    const div = el('div', 'day-divider sd-divider');
    div.append(el('span', '', '主对话已有新进展，继续追问会自动带上最新上下文'));
    ui.feed.append(div);
  }
  if (toBottom || st.stick) ui.feed.scrollTop = ui.feed.scrollHeight;
  else ui.feed.scrollTop = keep;
}

function renderChrome() {
  const items = list();
  const running = items.some((b) => b.status === 'running');
  const fresh = items.some((b) => unread.has(b.id));
  const supported = runtimeSupported();
  const tip = running ? '提问：正在回答' : (fresh ? '提问：有新的回答' : '旁路提问：不打断主任务');
  setWidgetState('side', {
    available: supported || isSideOpen(),
    active: isSideOpen(),
    dot: running || fresh ? 'info' : 'none',
    pulse: running,
    badge: running ? '回答中' : (fresh ? '新回复' : ''),
    tip,
  });
  if (st.modeBtn) {
    st.modeBtn.textContent = st.allowTools ? '可跑检查命令' : '只读查文件';
    st.modeBtn.setAttribute('aria-pressed', String(st.allowTools));
    st.modeBtn.classList.toggle('active', st.allowTools);
    st.modeBtn.disabled = !supported;
  }
  if (st.clearBtn) {
    st.clearBtn.hidden = !items.some((b) => b.status !== 'running');
  }
  ui.input.disabled = !supported;
  const why = blocked();
  ui.input.placeholder = !supported
    ? '当前服务不支持旁路提问'
    : (why && running ? '回答中，可点上方“停止”后马上追问' : (items.length ? '继续追问，或问新问题…' : '问点什么，不打断当前任务'));
  ui.send.disabled = !supported || st.sending || Boolean(why) || !ui.input.value.trim();
}

const fitInput = fitText(ui.input);
function autosize() { fitInput(); renderChrome(); }

function submit() {
  const question = ui.input.value.trim();
  if (!question || ui.send.disabled) return;
  ui.input.value = '';
  if (st.draftKey) drafts.delete(st.draftKey);
  autosize();
  askSide(question);
}

function mountToolbar() {
  if (st.bar || !ui.form) return;
  const bar = el('div', 'sd-bar');
  const modeBtn = el('button', 'sd-pill', st.allowTools ? '可跑检查命令' : '只读查文件');
  modeBtn.type = 'button';
  modeBtn.setAttribute('aria-pressed', String(st.allowTools));
  modeBtn.title = '切换旁路提问权限：只读查文件 vs 允许运行 ps / ss / git status / tail 等只读检查命令';
  modeBtn.addEventListener('click', () => {
    st.allowTools = !st.allowTools;
    try { localStorage.setItem(ALLOW_KEY, st.allowTools ? '1' : '0'); } catch { /* ignore */ }
    renderChrome();
  });
  const clearBtn = el('button', 'link-btn sd-clear', '新话题');
  clearBtn.type = 'button';
  clearBtn.title = '清空当前旁路问答记录，开启新的旁路话题';
  clearBtn.addEventListener('click', clearAllSide);
  bar.append(modeBtn, clearBtn);
  ui.form.before(bar);
  st.bar = bar;
  st.modeBtn = modeBtn;
  st.clearBtn = clearBtn;
}

export function initSide(h) {
  hooks = h;
  mountToolbar();
  ui.close.addEventListener('click', () => closeSide());
  ui.back.addEventListener('click', () => closeSide());
  ui.form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  ui.input.addEventListener('input', autosize);
  flushDraft = draftAutosave(ui.input, () => { if (st.draftKey) drafts.set(st.draftKey, ui.input.value); });
  ui.input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229 || coarse.matches) return;
    e.preventDefault();
    submit();
  });
  ui.feed.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    const id = btn?.closest('[data-btw]')?.dataset.btw;
    if (!id) return;
    const b = list().find((x) => x.id === id);
    if (!b) return;
    if (btn.dataset.action === 'bring') {
      if (narrow.matches) closeSide({ focus: false });
      hooks.bring(b);
    } else if (btn.dataset.action === 'stop') stopSide(id);
    else if (btn.dataset.action === 'promote') promoteSide(id);
    else if (btn.dataset.action === 'remove') remove(id);
  });
  ui.feed.addEventListener('scroll', () => {
    st.stick = ui.feed.scrollHeight - ui.feed.scrollTop - ui.feed.clientHeight < 40;
  }, { passive: true });
  keepEnd(ui.feed, () => st.stick, () => { ui.feed.scrollTop = ui.feed.scrollHeight; });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isSideOpen() && narrow.matches && !document.querySelector('dialog[open]')) closeSide();
  });
  renderChrome();
}
