// The DevTools side of a takeover: one page of a Chromium that listens on a loopback debugging
// port (on this computer, or forwarded from another one). The browser pushes pictures
// (screencast) and the owner's taps go straight back over the same socket.
import { EventEmitter } from 'node:events';

const COMMAND_TIMEOUT_MS = 8000;
const SCREENCAST = { format: 'jpeg', quality: 55, maxWidth: 1600, maxHeight: 1600, everyNthFrame: 1 };
const KEYS = {
  Enter: { windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter', text: '\r' },
  Backspace: { windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' },
  Tab: { windowsVirtualKeyCode: 9, code: 'Tab', key: 'Tab' },
  Escape: { windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' },
};
const unit = (v) => Math.min(1, Math.max(0, Number(v) || 0));

/** The pages a debugging port offers. */
export async function listPages(port, { timeoutMs = 4000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`调试端口返回 ${res.status}`);
  const list = await res.json();
  return list.filter((t) => t.type === 'page' && t.id).map((t) => ({ id: String(t.id), url: String(t.url || ''), title: String(t.title || '') }));
}

export class CdpPage extends EventEmitter {
  static connect(port, targetId) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${encodeURIComponent(targetId)}`);
      const timer = setTimeout(() => { ws.close(); reject(new Error('连接浏览器页面超时')); }, COMMAND_TIMEOUT_MS);
      ws.onopen = () => { clearTimeout(timer); resolve(new CdpPage(ws)); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('连接浏览器页面失败')); };
    });
  }

  constructor(ws) {
    super();
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.casting = false;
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
    this.emit('frame', this.frame);
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== 1) { reject(new Error('浏览器连接已断开')); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时`)); }, COMMAND_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Starts pushing pictures. A still page pushes nothing, so the first one is taken by hand. */
  async startScreencast() {
    if (this.casting) return;
    this.casting = true;
    try {
      await this.send('Page.enable');
      await this.send('Page.bringToFront');
      const view = (await this.send('Page.getLayoutMetrics')).cssVisualViewport;
      this.size = { width: view.clientWidth, height: view.clientHeight };
      const shot = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: SCREENCAST.quality });
      this.publish(shot.data);
      await this.send('Page.startScreencast', SCREENCAST);
    } catch (err) {
      this.casting = false;
      throw err;
    }
  }

  stopScreencast() {
    if (!this.casting) return;
    this.casting = false;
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
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('浏览器连接已断开')); }
    this.pending.clear();
    this.casting = false;
    this.emit('close');
  }

  close() {
    this.stopScreencast();
    this.ws.close();
  }
}
