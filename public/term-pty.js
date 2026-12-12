// Real interactive PTY terminal mode inside #term-panel:
// Multi-tab local/SSH-remote sessions over WebSocket (/api/pty/:id/ws), zero-dependency ANSI
// color/cursor rendering, live resize, desktop direct keystrokes, and mobile virtual keybar.
import { icon } from './icons.js';
import { el } from './dom.js';

const $ = (id) => document.getElementById(id);

const ANSI_COLORS = {
  30: '#555', 31: '#e5484d', 32: '#10a37f', 33: '#d97706', 34: '#3b82f6', 35: '#a855f7', 36: '#06b6d4', 37: '#e5e7eb',
  90: '#888', 91: '#f87171', 92: '#34d399', 93: '#fbbf24', 94: '#60a5fa', 95: '#c084fc', 96: '#22d3ee', 97: '#ffffff',
};

const VK_KEYS = [
  ['Tab', '\t'], ['Ctrl+C', '\x03'], ['Ctrl+D', '\x04'], ['Esc', '\x1b'],
  ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['Ctrl+L', '\x0c'],
];

let h = null; // { api, toast, getRootKey, isRemoteProject }
let activeMode = 'log'; // 'log' | 'pty'
let sessions = [];
let activeId = null;
let ws = null;
let rawBuf = '';
let renderRaf = null;

/** Lightweight ANSI SGR + carriage-return / clear-screen renderer into safe DOM spans. */
function renderAnsi(raw, container) {
  // Handle clear-screen ESC[2J / ESC[H resets by keeping tail after last full clear
  const clearIdx = Math.max(raw.lastIndexOf('\x1b[2J'), raw.lastIndexOf('\x1bc'));
  let text = clearIdx >= 0 ? raw.slice(clearIdx + 4) : raw;
  text = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ''); // strip OSC
  if (text.length > 65536) text = text.slice(-65536);

  const frag = document.createDocumentFragment();
  let color = '';
  let bold = false;
  const re = /\x1b\[([0-9;?]*)([A-Za-z])/g;
  let last = 0;
  let m;
  const pushChunk = (str) => {
    if (!str) return;
    // Normalize \r\n and standalone \r overwrite
    const cleaned = str.replace(/\r\n/g, '\n').split('\n').map((l) => {
      const i = l.lastIndexOf('\r');
      return i >= 0 ? l.slice(i + 1) : l;
    }).join('\n');
    if (!color && !bold) { frag.append(document.createTextNode(cleaned)); return; }
    const sp = document.createElement('span');
    if (color) sp.style.color = color;
    if (bold) sp.style.fontWeight = '600';
    sp.textContent = cleaned;
    frag.append(sp);
  };

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) pushChunk(text.slice(last, m.index));
    last = re.lastIndex;
    if (m[2] === 'm') {
      const codes = (m[1] || '0').split(';').map(Number);
      for (const c of codes) {
        if (c === 0) { color = ''; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c === 39) color = '';
        else if (ANSI_COLORS[c]) color = ANSI_COLORS[c];
      }
    }
  }
  if (last < text.length) pushChunk(text.slice(last));
  container.replaceChildren(frag);
  container.scrollTop = container.scrollHeight;
}

function scheduleDraw() {
  if (renderRaf) return;
  renderRaf = requestAnimationFrame(() => {
    renderRaf = null;
    const scr = $('pty-screen');
    if (scr) renderAnsi(rawBuf, scr);
  });
}

function disconnectWs() {
  if (ws) { try { ws.close(); } catch { /* ignore */ } }
  ws = null;
}

function sendInput(data) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'in', data }));
}

function computeSize() {
  const scr = $('pty-screen');
  if (!scr) return { cols: 100, rows: 28 };
  const cols = Math.max(40, Math.min(220, Math.floor((scr.clientWidth - 20) / 7.8) || 100));
  const rows = Math.max(10, Math.min(80, Math.floor((scr.clientHeight - 16) / 18) || 26));
  return { cols, rows };
}

function sendResize() {
  if (ws?.readyState !== WebSocket.OPEN) return;
  const { cols, rows } = computeSize();
  ws.send(JSON.stringify({ type: 'resize', cols, rows }));
}

function connectSession(id) {
  disconnectWs();
  activeId = id;
  rawBuf = '';
  renderTabs();
  const scr = $('pty-screen');
  if (scr) scr.textContent = '连接交互终端中…';
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}/api/pty/${encodeURIComponent(id)}/ws`);
  ws = sock;
  sock.addEventListener('open', () => {
    if (ws !== sock) return;
    rawBuf = '';
    sendResize();
    scr?.focus();
  });
  sock.addEventListener('message', (e) => {
    if (ws !== sock) return;
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.type === 'out') {
      rawBuf += ev.data;
      if (rawBuf.length > 120000) rawBuf = rawBuf.slice(-100000);
      scheduleDraw();
    } else if (ev.type === 'exit') {
      rawBuf += `\r\n[进程已退出，代码 ${ev.code ?? 0}]\r\n`;
      scheduleDraw();
      const s = sessions.find((x) => x.id === id);
      if (s) s.alive = false;
      renderTabs();
    }
  });
  sock.addEventListener('close', () => { if (ws === sock) ws = null; });
}

async function refreshSessions({ autoCreate = false } = {}) {
  const rootKey = h.getRootKey?.() || 'default';
  try {
    const res = await h.api(`/api/pty?root=${encodeURIComponent(rootKey)}`);
    sessions = res.sessions || [];
    if (!sessions.length && autoCreate) {
      await createTab();
      return;
    }
    if (activeId && !sessions.some((s) => s.id === activeId)) activeId = null;
    if (!activeId && sessions.length) connectSession(sessions[0].id);
    else renderTabs();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

async function createTab() {
  const rootKey = h.getRootKey?.() || 'default';
  const { cols, rows } = computeSize();
  try {
    const { session } = await h.api('/api/pty', { method: 'POST', body: { rootKey, cols, rows } });
    sessions.push(session);
    connectSession(session.id);
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

async function closeTab(id) {
  try {
    await h.api(`/api/pty/${encodeURIComponent(id)}`, { method: 'DELETE' });
    sessions = sessions.filter((s) => s.id !== id);
    if (activeId === id) {
      disconnectWs();
      activeId = null;
      if (sessions.length) connectSession(sessions[0].id);
      else {
        rawBuf = '';
        const scr = $('pty-screen');
        if (scr) scr.textContent = '点上方“+ 新建”打开新的交互式终端。';
      }
    }
    renderTabs();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

function renderTabs() {
  const strip = $('pty-tabs');
  if (!strip) return;
  strip.replaceChildren();
  for (const s of sessions) {
    const tab = el('div', `pty-tab${s.id === activeId ? ' active' : ''}${s.alive ? '' : ' dead'}`);
    const btn = el('button', 'pty-tab-btn', s.label || '终端');
    btn.type = 'button';
    btn.title = s.remoteHost ? `SSH: ${s.remoteHost}` : s.cwd;
    btn.addEventListener('click', () => { if (activeId !== s.id) connectSession(s.id); });
    const x = el('button', 'pty-tab-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', `关闭 ${s.label}`);
    x.addEventListener('click', (e) => { e.stopPropagation(); closeTab(s.id); });
    tab.append(btn, x);
    strip.append(tab);
  }
  const add = el('button', 'pty-tab-add', '+ 新建');
  add.type = 'button';
  add.addEventListener('click', createTab);
  strip.append(add);
}

export function setPtyMode(mode) {
  activeMode = mode === 'pty' ? 'pty' : 'log';
  const box = $('pty-box');
  const feed = $('tm-feed');
  const form = $('tm-form');
  const filter = $('tm-filter');
  if (!box) return;
  const isPty = activeMode === 'pty';
  box.hidden = !isPty;
  if (feed) feed.hidden = isPty;
  if (form) form.hidden = isPty;
  if (filter) filter.hidden = isPty;
  for (const b of document.querySelectorAll('#tm-mode button')) {
    b.setAttribute('aria-checked', String(b.dataset.tmode === activeMode));
  }
  if (isPty) refreshSessions({ autoCreate: true });
  else disconnectWs();
}

export function onPtyRootChanged() {
  if (activeMode === 'pty') {
    disconnectWs();
    activeId = null;
    refreshSessions({ autoCreate: false });
  }
}

export function onPtyPanelClosed() {
  disconnectWs();
}

export function initPtyTerminal(hooks) {
  h = hooks;
  const modeSeg = $('tm-mode');
  modeSeg?.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tmode]');
    if (b) setPtyMode(b.dataset.tmode);
  });

  const vkbd = $('pty-vkbd');
  if (vkbd) {
    vkbd.replaceChildren(...VK_KEYS.map(([label, seq]) => {
      const b = el('button', 'pty-vk', label);
      b.type = 'button';
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); sendInput(seq); });
      return b;
    }));
  }

  const scr = $('pty-screen');
  scr?.addEventListener('keydown', (e) => {
    if (e.metaKey || e.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey && e.key.length === 1) {
      const code = e.key.toLowerCase().charCodeAt(0) - 96;
      if (code >= 1 && code <= 26) { e.preventDefault(); sendInput(String.fromCharCode(code)); return; }
    }
    const map = {
      Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b',
      ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
      Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~',
    };
    if (map[e.key]) { e.preventDefault(); sendInput(map[e.key]); return; }
    if (e.key.length === 1 && !e.altKey) { e.preventDefault(); sendInput(e.key); }
  });
  scr?.addEventListener('paste', (e) => {
    const txt = e.clipboardData?.getData('text/plain');
    if (txt) { e.preventDefault(); sendInput(txt); }
  });

  const lineForm = $('pty-line-form');
  const lineIn = $('pty-line-input');
  lineForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!lineIn) return;
    sendInput(`${lineIn.value}\r`);
    lineIn.value = '';
  });

  window.addEventListener('resize', () => { if (activeMode === 'pty') sendResize(); });
}
