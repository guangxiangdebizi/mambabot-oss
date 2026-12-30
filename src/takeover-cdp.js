// The DevTools side of a takeover: one page of a Chromium that listens on a loopback debugging
// port (on this computer, or forwarded from another one). The browser pushes pictures
// (screencast) and the owner's taps go straight back over the same socket.
import { EventEmitter } from 'node:events';

/** `command`: one answer; `shot`: how long the screencast waits for the still picture; `first`: until there is any picture. */
export const LIMITS = { command: 8000, shot: 3000, first: 12000 };
const SCREENCAST = { format: 'jpeg', quality: 55, maxWidth: 1600, maxHeight: 1600, everyNthFrame: 1 };
const KEYS = {
  Enter: { windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter', text: '\r' },
  Backspace: { windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' },
  Tab: { windowsVirtualKeyCode: 9, code: 'Tab', key: 'Tab' },
  Escape: { windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' },
};
// What is being done until the first picture, as the owner reads it when it stops there.
const STEP = {
  'Page.enable': '连接页面', 'Page.bringToFront': '把标签页切到前台', 'Page.getLayoutMetrics': '读取页面大小',
  'Page.startScreencast': '开始传画面', picture: '等第一张画面',
};
const LOST = '和浏览器的连接断了';
const pause = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); });
const unit = (v) => Math.min(1, Math.max(0, Number(v) || 0));

/** The pages a debugging port offers. */
export async function listPages(port, { timeoutMs = 4000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`调试端口返回 ${res.status}`);
  const list = await res.json();
  return list.filter((t) => t.type === 'page' && t.id).map((t) => ({ id: String(t.id), url: String(t.url || ''), title: String(t.title || '') }));
}

export class CdpPage extends EventEmitter {
  static connect(port, targetId, limits = LIMITS) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${encodeURIComponent(targetId)}`);
      const timer = setTimeout(() => { ws.close(); reject(new Error('连接浏览器页面超时')); }, limits.command);
      ws.onopen = () => { clearTimeout(timer); resolve(new CdpPage(ws, limits)); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('连接浏览器页面失败')); };
    });
  }

  constructor(ws, limits = LIMITS) {
    super();
    this.ws = ws;
    this.limits = limits;
    this.seq = 0;
    this.pending = new Map();
    this.cast = null; // the pictures being sent: { ready, first, arrived(), broke(err) }
    this.frame = null; // the latest picture, for whoever opens the view next
    this.size = null; // the page's viewport in CSS pixels, which taps are measured against
    ws.onmessage = (e) => this.receive(e.data);
    ws.onclose = () => this.shutdown();
    ws.onerror = () => {};
  }

  receive(data) {
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.id) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result || {});
      return;
    }
    if (m.method === 'Page.screencastFrame') {
      this.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {});
      const meta = m.params.metadata || {};
      this.publish(m.params.data, meta.deviceWidth, meta.deviceHeight);
    }
  }

  publish(base64, width, height) {
    if (width && height) this.size = { width, height };
    if (!this.size) return;
    this.frame = { jpeg: Buffer.from(base64, 'base64'), ...this.size };
    this.cast?.arrived();
    this.emit('frame', this.frame);
  }

  send(method, params = {}, ms = this.limits.command) {
    return new Promise((resolve, reject) => {
      if (!this.connected) { reject(new Error(LOST)); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('浏览器没有回应')); }, ms);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  get connected() { return this.ws.readyState === 1; }
  get casting() { return Boolean(this.cast); }

  /**
   * Starts pushing pictures; resolves with the first one. Fails within `limits.first`, naming the
   * step that got no answer, and then nothing is left running.
   */
  startScreencast() {
    if (this.cast) return this.cast.ready;
    const cast = { seen: false };
    cast.first = new Promise((resolve, reject) => { Object.assign(cast, { arrived: () => { cast.seen = true; resolve(); }, broke: reject }); });
    cast.first.catch(() => {});
    this.cast = cast;
    cast.ready = this.beginCast(cast).catch((err) => {
      if (this.cast === cast) this.stopScreencast();
      throw err;
    });
    return cast.ready;
  }

  async beginCast(cast) {
    const until = Date.now() + this.limits.first;
    const left = () => Math.max(1, until - Date.now());
    const step = (method, params) => this.send(method, params, Math.min(this.limits.command, left()))
      .catch((err) => { throw new Error(err.message === LOST ? LOST : `没有拿到画面，停在「${STEP[method]}」这一步：${err.message}`); });
    await step('Page.enable');
    await step('Page.bringToFront');
    const view = (await step('Page.getLayoutMetrics')).cssVisualViewport;
    this.size = { width: view.clientWidth, height: view.clientHeight };
    // A still page pushes nothing, so its first picture is taken by hand. Some browsers never answer
    // that, though they do push: the screencast waits a moment for it, and takes whichever comes first.
    const shot = this.send('Page.captureScreenshot', { format: 'jpeg', quality: SCREENCAST.quality }, left())
      .then(({ data }) => { if (this.cast === cast && !cast.seen) this.publish(data); }, () => {});
    await Promise.race([shot, pause(Math.min(this.limits.shot, left()))]);
    if (this.cast !== cast) throw new Error('画面已经停止');
    await step('Page.startScreencast', SCREENCAST);
    const late = new Error(`没有拿到画面，停在「${STEP.picture}」这一步：页面已连上，浏览器 ${Math.round(this.limits.first / 1000)} 秒内一张画面也没有给`);
    await Promise.race([cast.first, pause(left()).then(() => { throw late; })]);
  }

  stopScreencast() {
    if (!this.cast) return;
    this.cast.broke(new Error('画面已经停止'));
    this.cast = null;
    this.send('Page.stopScreencast').catch(() => {});
  }

  /** Round trip to the browser in milliseconds. */
  async ping() {
    const t = performance.now();
    await this.send('Page.getLayoutMetrics');
    return Math.round(performance.now() - t);
  }

  /** One of the owner's own actions. Coordinates are fractions of the picture. */
  input(msg) {
    if (!this.size) return;
    const fire = (method, params) => { this.send(method, params).catch(() => {}); };
    const x = unit(msg.x) * this.size.width;
    const y = unit(msg.y) * this.size.height;
    if (msg.t === 'down') {
      fire('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      fire('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    } else if (msg.t === 'move') {
      fire('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: msg.held ? 'left' : 'none', buttons: msg.held ? 1 : 0 });
    } else if (msg.t === 'up') {
      fire('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    } else if (msg.t === 'wheel') {
      const dy = Math.max(-2000, Math.min(2000, Number(msg.dy) || 0));
      fire('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy });
    } else if (msg.t === 'text' && typeof msg.text === 'string' && msg.text) {
      fire('Input.insertText', { text: msg.text.slice(0, 2000) });
    } else if (msg.t === 'key' && Object.hasOwn(KEYS, msg.key)) {
      fire('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[msg.key] });
      fire('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[msg.key], text: undefined });
    }
  }

  shutdown() {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(LOST)); }
    this.pending.clear();
    this.cast?.broke(new Error(LOST));
    this.cast = null;
    this.emit('close');
  }

  close() {
    this.stopScreencast();
    this.ws.close();
  }
}
