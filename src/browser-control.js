// Native BrowserOS CDP control bridge (separate from src/browser.js to stay within its 700-line cap):
// Lists open page tabs, navigates URLs, triggers back/forward/reload, activates/creates/closes tabs,
// and captures active tab PNG screenshots saved cleanly into UploadStore for 1-click chat attach!
import { createHash } from 'node:crypto';
import net from 'node:net';
import { Readable } from 'node:stream';
import { FrameParser, encodeFrame } from './ws.js';

const CDP_BASE = 'http://127.0.0.1:9222';
const SAFE_URL_RE = /^https?:\/\/.{1,2000}$/i;

function cdpCall(wsUrl, method, params = {}, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const sock = net.connect(Number(u.port || 9222), u.hostname);
    const key = createHash('sha1').update(`${Date.now()}-${Math.random()}`).digest('base64');
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('CDP 命令超时')); }, timeoutMs);
    let upgraded = false;
    let buf = Buffer.alloc(0);

    const finish = (err, val) => {
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(val);
    };

    const sendMasked = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const mask = Buffer.from([1, 2, 3, 4]);
      const len = payload.length;
      const head = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, (len >> 8) & 255, len & 255]);
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3];
      sock.write(Buffer.concat([head, mask, masked]));
    };

    // Minimal unmasked server-frame reader (RFC 6455 server->client frames are unmasked)
    const parseServerFrames = () => {
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const body = buf.subarray(off, off + len).toString('utf8');
        buf = buf.subarray(off + len);
        try {
          const msg = JSON.parse(body);
          if (msg.id === 1) {
            if (msg.error) return finish(new Error(msg.error.message || 'CDP error'));
            return finish(null, msg.result || {});
          }
        } catch { /* ignore */ }
      }
    };

    sock.on('connect', () => {
      sock.write([
        `GET ${u.pathname}${u.search} HTTP/1.1`, `Host: ${u.host}`,
        'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', '', '',
      ].join('\r\n'));
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        upgraded = true;
        buf = buf.subarray(idx + 4);
        sendMasked({ id: 1, method, params });
      }
      parseServerFrames();
    });
    sock.on('error', (err) => finish(err));
  });
}

async function fetchJson(path, opts = {}) {
  const res = await fetch(`${CDP_BASE}${path}`, { signal: AbortSignal.timeout(4000), ...opts });
  if (!res.ok) throw Object.assign(new Error(`浏览器调试端口返回 ${res.status}`), { status: 502 });
  return res.json();
}

export async function listBrowserTabs() {
  const targets = await fetchJson('/json/list');
  return targets
    .filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    .map((t) => ({ id: t.id, title: t.title || '新标签页', url: t.url || '', ws: t.webSocketDebuggerUrl }));
}

export async function activateBrowserTab(targetId) {
  await fetch(`${CDP_BASE}/json/activate/${encodeURIComponent(targetId)}`, { signal: AbortSignal.timeout(3000) });
  return { ok: true };
}

export async function closeBrowserTab(targetId) {
  await fetch(`${CDP_BASE}/json/close/${encodeURIComponent(targetId)}`, { signal: AbortSignal.timeout(3000) });
  return { ok: true };
}

export async function newBrowserTab(rawUrl = 'about:blank') {
  const url = rawUrl && rawUrl !== 'about:blank' ? String(rawUrl).trim() : 'about:blank';
  if (url !== 'about:blank' && !SAFE_URL_RE.test(url)) throw Object.assign(new Error('仅支持 http:// 或 https:// 网址'), { status: 400 });
  const res = await fetch(`${CDP_BASE}/json/new?${encodeURIComponent(url)}`, { method: 'PUT', signal: AbortSignal.timeout(4000) });
  const data = await res.json().catch(() => ({}));
  return { tab: { id: data.id, title: data.title || '', url: data.url || url } };
}

export async function navigateBrowserTab(targetId, rawUrl) {
  const url = String(rawUrl || '').trim();
  const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  if (!SAFE_URL_RE.test(normalized)) throw Object.assign(new Error('网址格式无效'), { status: 400 });
  const tabs = await listBrowserTabs();
  const t = (targetId && tabs.find((x) => x.id === targetId)) || tabs[0];
  if (!t) throw Object.assign(new Error('没有打开的浏览器标签页'), { status: 409 });
  await cdpCall(t.ws, 'Page.navigate', { url: normalized });
  return { ok: true, url: normalized, tabId: t.id };
}

export async function historyNavBrowserTab(targetId, action) {
  const tabs = await listBrowserTabs();
  const t = (targetId && tabs.find((x) => x.id === targetId)) || tabs[0];
  if (!t) throw Object.assign(new Error('没有打开的浏览器标签页'), { status: 409 });
  if (action === 'reload') {
    await cdpCall(t.ws, 'Page.reload', {});
  } else if (action === 'back' || action === 'forward') {
    const hist = await cdpCall(t.ws, 'Page.getNavigationHistory', {});
    const nextIdx = hist.currentIndex + (action === 'back' ? -1 : 1);
    const entry = hist.entries?.[nextIdx];
    if (entry) await cdpCall(t.ws, 'Page.navigateToHistoryEntry', { entryId: entry.id });
  } else {
    throw Object.assign(new Error('不支持的导航动作'), { status: 400 });
  }
  return { ok: true };
}

export async function captureBrowserScreenshot(targetId, uploads) {
  const tabs = await listBrowserTabs();
  const t = (targetId && tabs.find((x) => x.id === targetId)) || tabs[0];
  if (!t) throw Object.assign(new Error('没有可截图的浏览器标签页'), { status: 409 });
  const res = await cdpCall(t.ws, 'Page.captureScreenshot', { format: 'png' }, 10000);
  if (!res?.data) throw Object.assign(new Error('截屏失败'), { status: 502 });
  const stamp = new Date().toISOString().replace(/[:.T]/g, '-').slice(0, 19);
  const { item, error } = await uploads.save(Readable.from([Buffer.from(res.data, 'base64')]), { name: `browser-${stamp}.png`, type: 'image/png' });
  if (!item) throw Object.assign(new Error(error), { status: 502 });
  return { upload: uploads.publicView(item), tab: { id: t.id, title: t.title, url: t.url } };
}

export { FrameParser, encodeFrame };
