// HTTP and WebSocket routes of browser takeover (/api/takeover*). One WebSocket carries the
// pictures down and the owner's taps up, so a tap costs one round trip and no new connection.
import { checkHost, checkOrigin } from './auth.js';
import { PING, STREAM_HEADERS } from './events.js';
import { COOKIE, HttpError, readCookie, sendJson } from './http.js';
import { FrameParser, acceptUpgrade, encodeFrame, rejectUpgrade } from './ws.js';

export const TAKEOVER_PATH = /^\/api\/takeover(\/|$)/;
// Pictures sent but not yet drawn. More would only queue on a slow network and show the past.
const IN_FLIGHT = 2;
const WS_PATH = /^\/api\/takeover\/([0-9a-f-]{36})\/ws$/;

export function createTakeoverRoutes({ cfg, sessions, hub }) {
  function api(req, res, url, method) {
    const path = url.pathname;
    if (path === '/api/takeover' && method === 'GET') return sendJson(res, 200, { items: hub.list() });
    if (path === '/api/takeover/events' && method === 'GET') {
      res.writeHead(200, STREAM_HEADERS);
      const send = () => { if (!res.writableEnded) res.write(`data: ${JSON.stringify({ items: hub.list() })}\n\n`); };
      send();
      hub.on('change', send);
      const ping = setInterval(() => { if (!res.writableEnded) res.write(PING); }, 15000);
      res.on('close', () => { clearInterval(ping); hub.off('change', send); });
      return undefined;
    }
    const m = path.match(/^\/api\/takeover\/([0-9a-f-]{36})\/(done|cancel)$/);
    if (m && method === 'POST') {
      if (!hub.finish(m[1], m[2] === 'done' ? 'resolved' : 'cancelled')) throw new HttpError(409, '这个请求已经结束');
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(404, '接口不存在');
  }

  /** @returns true when the upgrade was for this feature. */
  function handleUpgrade(req, socket) {
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return false; }
    const m = url.pathname.match(WS_PATH);
    if (!m) return false;
    socket.on('error', () => {});
    const refuse = (status, text) => { rejectUpgrade(socket, status, text); return true; };
    if (!checkHost(req.headers.host, cfg.allowedHosts)) return refuse(421, 'Misdirected Request');
    if (!checkOrigin(req.headers)) return refuse(403, 'Forbidden');
    if (!sessions.validate(readCookie(req, COOKIE))) return refuse(401, 'Unauthorized');
    if (!acceptUpgrade(req, socket)) return true;
    sessions.hold(readCookie(req, COOKIE), socket, () => socket.destroy());
    serve(socket, m[1]);
    return true;
  }

  function serve(socket, id) {
    socket.setNoDelay(true);
    let closed = false;
    let link = null;
    let inFlight = 0;
    let latest = null;
    let size = '';
    const write = (payload, opcode) => { if (!closed && !socket.destroyed) socket.write(encodeFrame(payload, opcode)); };
    const text = (obj) => write(Buffer.from(JSON.stringify(obj)), 1);
    const flush = () => {
      if (!latest || inFlight >= IN_FLIGHT || socket.writableNeedDrain) return;
      const frame = latest;
      latest = null;
      const next = `${frame.width}x${frame.height}`;
      if (next !== size) { size = next; text({ t: 'meta', width: frame.width, height: frame.height }); }
      inFlight += 1;
      write(frame.jpeg, 2);
    };
    const close = (code = 1000) => {
      if (closed) return;
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code, 0);
      write(body, 8);
      closed = true;
      link?.detach();
      socket.end();
    };
    const viewer = {
      frame: (frame) => { latest = frame; flush(); },
      end: (state) => { text({ t: 'end', state }); close(); },
    };
    const queued = [];
    const handle = (msg) => {
      if (msg.t === 'ack') { inFlight = Math.max(0, inFlight - 1); flush(); return; }
      if (msg.t === 'ping') {
        link.ping().then((hop) => text({ t: 'pong', at: msg.at, hop }), () => {});
        return;
      }
      link.input(msg);
    };
    const parser = new FrameParser((opcode, payload) => {
      if (opcode === 8) return close();
      if (opcode === 9) return write(payload, 10);
      if (opcode !== 1) return undefined;
      let msg;
      try { msg = JSON.parse(payload.toString('utf8')); } catch { return undefined; }
      if (!msg || typeof msg !== 'object') return undefined;
      if (link) handle(msg); else if (queued.length < 50) queued.push(msg);
      return undefined;
    });
    socket.on('data', (chunk) => { if (parser.push(chunk)) close(1002); });
    socket.on('drain', flush);
    socket.on('close', () => close());
    hub.attach(id, viewer).then((l) => {
      link = l;
      if (closed) { l.detach(); return; }
      for (const msg of queued.splice(0)) handle(msg);
    }, (err) => { text({ t: 'end', state: 'lost', message: err.message }); close(1011); });
  }

  return { api, handleUpgrade };
}
