// The owner's screen for a browser that needs them, on whatever computer it runs: opens by itself
// when an assistant asks (a switch turns that off), shows the page live, and sends taps straight
// back. One finger (or the mouse) works the page; two fingers zoom and move the view here. When no
// picture comes, the reason stands in its place with what the owner can do about it.
import { openLive } from './live.js';

const AUTO_KEY = 'mb.takeover.auto';
const DRAG_PX = 6;
const PAGES_MS = 60 * 1000; // finding the browsers of a far computer takes a while
const PHONE_VIEW_PX = 560; // how much of the remote page a phone shows at first
const KIND = { captcha: '人机验证', login: '登录', approval: '确认操作', other: '人工操作' };

let hooks = {};
let es = null;
let items = [];
let ui = null;
let current = null; // { id, ws, pingTimer, failed }
const seen = new Set();
const view = { scale: 1, x: 0, y: 0, fitted: false, width: 0, height: 0 };

const autoOpen = () => { try { return localStorage.getItem(AUTO_KEY) !== '0'; } catch { return true; } };
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const button = (className, text, onClick, label) => {
  const b = el('button', className, text);
  b.type = 'button';
  if (label) b.setAttribute('aria-label', label);
  b.addEventListener('click', onClick);
  return b;
};

export function startTakeover(h) {
  hooks = h;
  es?.close();
  es = openLive(() => '/api/takeover/events', {
    onMessage: (e) => { try { update(JSON.parse(e.data).items || []); } catch { /* ignore */ } },
    wanted: () => hooks.isAuthed?.() !== false,
  });
}

export function stopTakeover() {
  es?.close();
  es = null;
  hide();
  items = [];
  chip();
}

function update(next) {
  items = next;
  const waiting = items.filter((i) => i.state === 'waiting');
  const mine = current && items.find((i) => i.id === current.id);
  if (current && mine?.state !== 'waiting') finished(mine?.state);
  else if (mine) ui.sub.textContent = where(mine);
  const fresh = waiting.filter((i) => !seen.has(i.id));
  for (const i of fresh) seen.add(i.id);
  // The one that takes the place of what was on the screen comes up there, whatever the switch says.
  if (fresh.length && !current && (autoOpen() || mine?.state === 'replaced')) show(fresh[0].id);
  chip();
}

/* ---------- the reminder when the screen is closed ---------- */

function chip() {
  const waiting = items.filter((i) => i.state === 'waiting');
  let node = document.getElementById('tk-chip');
  if (!waiting.length || current) { node?.remove(); return; }
  if (!node) {
    node = button('tk-chip', '', () => show(items.find((i) => i.state === 'waiting')?.id));
    node.id = 'tk-chip';
    document.body.append(node);
  }
  node.textContent = `${KIND[waiting[0].kind] || KIND.other}在等你 · 我来操作`;
}

/* ---------- the screen ---------- */

const where = (item) => `${item.host || '服务器'} · ${pageOf(item.url)}`;
const pageOf = (url) => url.replace(/^https?:\/\//, '').split(/[?#]/)[0];

function build() {
  const root = el('div', 'tk');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.hidden = true;
  const head = el('header', 'tk-head');
  const title = el('div', 'tk-title');
  const name = el('strong', '', '');
  const sub = el('span', 'tk-sub', '');
  title.append(name, sub);
  const delay = el('span', 'tk-delay', '连接中');
  head.append(title, delay, button('tk-icon', '✕', () => hide(), '收起'));

  const stage = el('div', 'tk-stage');
  const canvas = el('canvas', 'tk-canvas');
  const ripple = el('span', 'tk-ripple');
  const note = el('p', 'tk-note', '正在取画面…');
  stage.append(canvas, ripple, note);
  // Beside the stage, not on it: whatever is touched there goes to the page.
  const trouble = el('div', 'tk-trouble');
  trouble.setAttribute('role', 'alert');
  trouble.hidden = true;

  const zoom = el('div', 'tk-row tk-zoom');
  const auto = el('input');
  auto.type = 'checkbox';
  auto.checked = autoOpen();
  auto.addEventListener('change', () => { try { localStorage.setItem(AUTO_KEY, auto.checked ? '1' : '0'); } catch { /* private mode */ } });
  const autoLabel = el('label', 'tk-auto');
  autoLabel.append(auto, document.createTextNode('有验证时自动弹出'));
  zoom.append(autoLabel,
    button('tk-btn', '－', () => zoomBy(1 / 1.4), '缩小'),
    button('tk-btn', '＋', () => zoomBy(1.4), '放大'),
    button('tk-btn', '整页', () => fit(true)));

  const typing = el('form', 'tk-row tk-typing');
  const input = el('input', 'tk-input');
  input.placeholder = '要输入的文字';
  input.autocomplete = 'off';
  input.setAttribute('autocapitalize', 'off');
  const send = el('button', 'tk-btn', '输入');
  send.type = 'submit';
  typing.append(input, send,
    button('tk-btn', '回车', () => emit({ t: 'key', key: 'Enter' })),
    button('tk-btn', '删除', () => emit({ t: 'key', key: 'Backspace' })));
  typing.addEventListener('submit', (e) => {
    e.preventDefault();
    if (input.value) emit({ t: 'text', text: input.value });
    input.value = '';
  });

  const foot = el('div', 'tk-row tk-foot');
  foot.append(button('tk-btn', '取消', () => end('cancel')), button('tk-btn tk-primary', '我弄好了', () => end('done')));
  root.append(head, stage, trouble, zoom, typing, foot);
  document.body.append(root);
  ui = { root, name, sub, delay, stage, canvas, ripple, note, trouble, rows: [stage, zoom, typing] };
  bindGestures(stage, canvas);
  window.addEventListener('resize', () => { if (current) fit(false); });
}

export function show(id) {
  const item = items.find((i) => i.id === id && i.state === 'waiting');
  if (!item) return;
  if (!ui) build();
  if (current?.id === id) return;
  ui.name.textContent = item.reason || KIND[item.kind] || KIND.other;
  ui.sub.textContent = where(item);
  ui.root.hidden = false;
  document.body.classList.add('tk-open');
  begin(id);
  chip();
}

/** Asks for pictures from the start: opening the screen, trying again, another page. */
function begin(id) {
  disconnect();
  current = { id, ws: null, pingTimer: null, failed: false };
  view.fitted = false;
  view.width = 0;
  ui.note.textContent = '正在取画面…';
  ui.note.hidden = false;
  ui.canvas.width = 0;
  ui.delay.textContent = '连接中';
  delete ui.delay.dataset.tone;
  instead(null);
  connect();
}

/* ---------- no picture ---------- */

/** Shows `nodes` where the picture and its controls are; null brings those back. */
function instead(nodes) {
  for (const row of ui.rows) row.hidden = Boolean(nodes);
  ui.trouble.hidden = !nodes;
  ui.trouble.replaceChildren(...(nodes || []));
}

function noPicture(message) {
  const { id } = current;
  ui.delay.textContent = '没有画面';
  ui.delay.dataset.tone = 'slow';
  const choices = el('div', 'tk-choices');
  choices.append(button('tk-btn tk-primary', '重试取画面', () => begin(id)), button('tk-btn', '重新选页', () => choosePage(message)));
  instead([el('strong', '', '暂时没有画面'), el('p', '', message), choices]);
}

async function choosePage(message) {
  const session = current;
  const back = () => button('tk-btn', '返回', () => noPicture(message));
  instead([el('strong', '', '重新选页'), el('p', '', '正在找这台电脑上打开的网页…')]);
  let rows;
  try {
    const { pages } = await hooks.api(`/api/takeover/${session.id}/pages`, { timeoutMs: PAGES_MS });
    rows = pages.map((p) => {
      const row = button('tk-page', '', () => take(session, p, message));
      row.append(el('span', 'tk-page-title', p.title || pageOf(p.url)), el('span', 'tk-page-url', [p.browser, pageOf(p.url)].filter(Boolean).join(' · ')));
      return row;
    });
  } catch (err) {
    rows = [el('p', '', err.message)];
  }
  if (session !== current) return;
  instead([el('strong', '', '重新选页'), ...(rows.length ? rows : [el('p', '', '没有找到打开着的网页')]), back()]);
}

async function take(session, page, message) {
  instead([el('strong', '', '重新选页'), el('p', '', '正在打开…')]);
  try {
    await hooks.api(`/api/takeover/${session.id}/pages`, { method: 'POST', body: { key: page.key }, timeoutMs: PAGES_MS });
    if (session === current) begin(session.id);
  } catch (err) {
    if (session !== current) return;
    hooks.toast?.(err.message);
    noPicture(message);
  }
}

/** 收起: the request goes on waiting, its chip stays. */
export function hide() {
  disconnect();
  current = null;
  if (ui) ui.root.hidden = true;
  document.body.classList.remove('tk-open');
  chip();
}

function finished(state) {
  if (!current) return;
  if (state === 'lost') hooks.toast?.('浏览器页面已关闭');
  if (state === 'expired') hooks.toast?.('这个请求过期了');
  hide();
}

async function end(action) {
  if (!current) return;
  const { id } = current;
  try {
    await hooks.api(`/api/takeover/${id}/${action}`, { method: 'POST', body: {} });
    if (action === 'done') hooks.toast?.('已交还，助理会先核实结果');
    hide();
  } catch (err) {
    hooks.toast?.(err.message);
  }
}

/* ---------- the live connection ---------- */

function connect() {
  const session = current;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/takeover/${session.id}/ws`);
  ws.binaryType = 'blob';
  session.ws = ws;
  ws.onopen = () => {
    const ping = () => emit({ t: 'ping', at: performance.now() });
    session.pingTimer = setInterval(ping, 3000);
    ping();
  };
  ws.onmessage = (e) => {
    if (session !== current) return;
    if (typeof e.data !== 'string') { draw(e.data, session); return; }
    const msg = JSON.parse(e.data);
    if (msg.t === 'pong') {
      const total = Math.round(performance.now() - msg.at);
      ui.delay.textContent = `${total} ms`;
      ui.delay.title = `手机到服务器约 ${Math.max(0, total - msg.hop)} ms，服务器到浏览器 ${msg.hop} ms`;
      ui.delay.dataset.tone = total < 350 ? 'good' : 'slow';
    } else if (msg.t === 'end') finished(msg.state);
    else if (msg.t === 'failed') { session.failed = true; noPicture(msg.message); }
  };
  ws.onclose = () => {
    clearInterval(session.pingTimer);
    if (session !== current || session.failed) return;
    ui.delay.textContent = '重连中';
    setTimeout(() => { if (session === current) connect(); }, 600);
  };
}

function disconnect() {
  if (!current) return;
  clearInterval(current.pingTimer);
  const { ws } = current;
  current.ws = null;
  if (ws) { ws.onclose = null; ws.close(); }
}

function emit(msg) {
  if (current?.ws?.readyState === 1) current.ws.send(JSON.stringify(msg));
}

async function draw(blob, session) {
  try {
    const bitmap = await createImageBitmap(blob);
    if (session !== current) return;
    const { canvas } = ui;
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const changed = view.width !== bitmap.width || view.height !== bitmap.height;
    view.width = bitmap.width;
    view.height = bitmap.height;
    bitmap.close();
    ui.note.hidden = true;
    if (changed || !view.fitted) fit(false);
  } finally {
    if (session === current) emit({ t: 'ack' });
  }
}

/* ---------- view: fit, zoom, move ---------- */

const baseScale = () => Math.min(ui.stage.clientWidth / view.width, ui.stage.clientHeight / view.height);

/** `whole` shows the entire page; otherwise a phone starts zoomed to the middle, where dialogs are. */
function fit(whole) {
  if (!view.width) return;
  const narrow = ui.stage.clientWidth < 700;
  view.scale = !whole && narrow ? Math.max(1, view.width / PHONE_VIEW_PX) : 1;
  const k = baseScale() * view.scale;
  view.x = (ui.stage.clientWidth - view.width * k) / 2;
  view.y = (ui.stage.clientHeight - view.height * k) / 2;
  view.fitted = true;
  place();
}

function place() {
  const k = baseScale() * view.scale;
  const clamp = (pos, size, room) => (size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, pos)));
  view.x = clamp(view.x, view.width * k, ui.stage.clientWidth);
  view.y = clamp(view.y, view.height * k, ui.stage.clientHeight);
  ui.canvas.style.width = `${view.width * k}px`;
  ui.canvas.style.height = `${view.height * k}px`;
  ui.canvas.style.transform = `translate(${view.x}px, ${view.y}px)`;
}

function zoomBy(factor, cx = ui.stage.clientWidth / 2, cy = ui.stage.clientHeight / 2) {
  if (!view.width) return;
  const next = Math.min(8, Math.max(1, view.scale * factor));
  const ratio = next / view.scale;
  view.x = cx - (cx - view.x) * ratio;
  view.y = cy - (cy - view.y) * ratio;
  view.scale = next;
  place();
}

/* ---------- input ---------- */

function bindGestures(stage, canvas) {
  const points = new Map();
  let press = null; // the one finger working the page
  let pinch = null;
  const local = (e) => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const onPage = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const inside = (p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
  const spread = () => {
    const [a, b] = [...points.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };
  const flash = (e) => {
    const p = local(e);
    const { ripple } = ui;
    ripple.style.left = `${p.x}px`;
    ripple.style.top = `${p.y}px`;
    ripple.classList.remove('on');
    void ripple.offsetWidth; // restart the animation
    ripple.classList.add('on');
  };

  stage.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    stage.setPointerCapture(e.pointerId);
    points.set(e.pointerId, local(e));
    if (points.size === 2) {
      if (press?.sent) emit({ t: 'up', ...press.at });
      press = null;
      pinch = spread();
      return;
    }
    const at = onPage(e);
    if (points.size !== 1 || !inside(at) || e.button > 0) return;
    // Sent on release or once it moves, so the first finger of a pinch never clicks anything.
    press = { id: e.pointerId, at, x: e.clientX, y: e.clientY, sent: false };
  });
  stage.addEventListener('pointermove', (e) => {
    if (points.has(e.pointerId)) points.set(e.pointerId, local(e));
    if (pinch && points.size === 2) {
      const now = spread();
      view.x += now.x - pinch.x;
      view.y += now.y - pinch.y;
      zoomBy(now.d / pinch.d, now.x, now.y);
      pinch = now;
      return;
    }
    if (!press || press.id !== e.pointerId) return;
    if (!press.sent && Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_PX) return;
    if (!press.sent) { emit({ t: 'down', ...press.at }); press.sent = true; }
    press.at = onPage(e);
    emit({ t: 'move', held: true, ...press.at });
  });
  const release = (e) => {
    points.delete(e.pointerId);
    if (points.size < 2) pinch = null;
    if (!press || press.id !== e.pointerId) return;
    if (e.type === 'pointerup') {
      if (!press.sent) emit({ t: 'down', ...press.at });
      emit({ t: 'up', ...onPage(e) });
      flash(e);
    } else if (press.sent) emit({ t: 'up', ...press.at });
    press = null;
  };
  stage.addEventListener('pointerup', release);
  stage.addEventListener('pointercancel', release);
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = local(e);
    if (e.ctrlKey) { zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, p.x, p.y); return; }
    emit({ t: 'wheel', dy: e.deltaY, ...onPage(e) });
  }, { passive: false });
}
