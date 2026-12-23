// HTTP & WebSocket upgrade routes for real interactive PTY terminal sessions (/api/pty*).
import { checkHost, checkOrigin } from './auth.js';
import { ID_RE } from './store.js';
import { DEFAULT_ROOT } from './projects.js';
import { PtyError } from './pty-session.js';
import { FrameParser, acceptUpgrade, encodeFrame, rejectUpgrade } from './ws.js';
import { COOKIE, HttpError, readBody, readCookie, sendJson } from './http.js';

export const PTY_PATH = /^\/api\/pty(\/|$)/;

export function createTerminalWsRoutes({ cfg, sessions, projects, machines, pty }) {
  async function api(req, res, url, method) {
    const path = url.pathname;
    try {
      if (path === '/api/pty') {
        if (method === 'GET') {
          const root = url.searchParams.get('root') || null;
          return sendJson(res, 200, { sessions: pty.list(root) });
        }
        if (method === 'POST') {
          const body = await readBody(req);
          const rootKey = String(body.rootKey || DEFAULT_ROOT);
          if (rootKey !== DEFAULT_ROOT && !ID_RE.test(rootKey)) throw new HttpError(400, '无效的项目标识');
          const proj = rootKey === DEFAULT_ROOT ? null : projects.get(rootKey);
          if (rootKey !== DEFAULT_ROOT && !proj) throw new HttpError(404, '项目不存在');
          let remoteHost = body.remoteHost ? String(body.remoteHost).trim() : null;
          let remoteDir = body.remoteDir ? String(body.remoteDir).trim() : null;
          if (!remoteHost && proj?.remote && body.preferLocal !== true) {
            const m = machines.get(proj.remote.machineId);
            if (m?.host) {
              remoteHost = m.host;
              remoteDir = proj.remote.path;
            }
          }
          const cwd = projects.rootDir(rootKey);
          const session = await pty.create({
            rootKey, cwd, remoteHost, remoteDir,
            label: body.label || '', cols: body.cols, rows: body.rows,
          });
          return sendJson(res, 201, { session });
        }
      }
      const m = path.match(/^\/api\/pty\/([^/]+)(?:\/(resize))?$/);
      if (!m || !ID_RE.test(m[1])) throw new HttpError(404, '终端会话不存在');
      if (m[2] === 'resize' && method === 'POST') {
        const body = await readBody(req);
        if (!pty.resize(m[1], body.cols, body.rows)) throw new HttpError(404, '终端会话已结束');
        return sendJson(res, 200, { ok: true });
      }
      if (!m[2] && method === 'DELETE') {
        if (!pty.close(m[1])) throw new HttpError(404, '终端会话不存在');
        return sendJson(res, 200, { ok: true });
      }
      throw new HttpError(405, '不支持的请求方法');
    } catch (err) {
      if (err instanceof PtyError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }

  function handleUpgrade(req, socket) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const m = url.pathname.match(/^\/api\/pty\/([^/]+)\/ws$/);
    if (!m || !ID_RE.test(m[1])) return false;
    if (!checkHost(req.headers.host, cfg.allowedHosts) || !checkOrigin(req.headers)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return true;
    }
    if (!sessions.validate(readCookie(req, COOKIE))) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return true;
    }
    const id = m[1];
    if (!pty.get(id)) {
      rejectUpgrade(socket, 404, 'Not Found');
      return true;
    }
    if (!acceptUpgrade(req, socket)) return true;
    sessions.hold(readCookie(req, COOKIE), socket, () => socket.destroy());

    let closed = false;
    const sendText = (obj) => {
      if (closed || socket.destroyed) return;
      socket.write(encodeFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 1));
    };
    const detach = pty.attach(id, (ev) => sendText(ev));
    const closeWs = (code = 1000) => {
      if (closed) return;
      closed = true;
      detach?.();
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code, 0);
      try { socket.end(encodeFrame(body, 8)); } catch { /* gone */ }
    };

    const parser = new FrameParser((opcode, payload) => {
      if (opcode === 8) return closeWs();
      if (opcode === 9) { socket.write(encodeFrame(payload, 10)); return undefined; }
      if (opcode === 10) return undefined;
      if (opcode === 1) {
        try {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.type === 'in' && typeof msg.data === 'string') pty.write(id, msg.data);
          else if (msg.type === 'resize') pty.resize(id, msg.cols, msg.rows);
        } catch { /* ignore malformed control */ }
      } else if (opcode === 2) {
        pty.write(id, payload);
      }
      return undefined;
    });

    socket.on('data', (chunk) => {
      const err = parser.push(chunk);
      if (err) closeWs(1002);
    });
    socket.on('close', () => closeWs());
    socket.on('error', () => closeWs());
    return true;
  }

  return { api, handleUpgrade };
}
