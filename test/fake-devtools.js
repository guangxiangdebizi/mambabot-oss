// A stand-in for a browser with debugging ports, for the takeover tests and scripts/e2e-takeover.mjs.
import http from 'node:http';
import { FrameParser, acceptUpgrade, encodeFrame } from '../src/ws.js';

/**
 * A browser as its debugging ports show it, all of them the same. `pages` are its tabs, `mute` the
 * commands it never answers, `still` whether it pushes no pictures of its own.
 * @param picture (n) → what it sends as its n-th picture (0: the still one)
 */
export async function fakeDevtools({ ports = 1, picture = (n) => Buffer.from(`frame${n}`) } = {}) {
  const b = { calls: [], pages: [{ type: 'page', id: 'P1', url: 'https://example.test/login?x=1', title: 'Sign in' }], mute: new Set(), still: false };
  const sockets = new Set();
  const servers = Array.from({ length: ports }, () => http.createServer((req, res) => {
    const own = `ws://${req.headers.host}/devtools/browser/x`;
    res.end(JSON.stringify(req.url === '/json/version' ? { Browser: 'Chrome/156.0.0.0', webSocketDebuggerUrl: own } : b.pages));
  }));
  for (const server of servers) server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    acceptUpgrade(req, socket);
    const say = (obj) => socket.write(encodeFrame(Buffer.from(JSON.stringify(obj)), 1));
    const frame = (n) => say({ method: 'Page.screencastFrame', params: { sessionId: n, data: picture(n).toString('base64'), metadata: { deviceWidth: 800, deviceHeight: 600 } } });
    const parser = new FrameParser((opcode, payload) => {
      if (opcode !== 1) return;
      const m = JSON.parse(payload.toString());
      b.calls.push({ ...m, page: req.url.split('/').at(-1) });
      if (b.mute.has(m.method)) return;
      const result = m.method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }
        : m.method === 'Page.captureScreenshot' ? { data: picture(0).toString('base64') } : {};
      say({ id: m.id, result });
      if (m.method === 'Page.startScreencast' && !b.still) for (let i = 1; i <= 5; i += 1) frame(i);
    });
    socket.on('data', (c) => parser.push(c));
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  for (const server of servers) await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hangUp = () => { for (const s of sockets) s.destroy(); };
  const did = (method) => b.calls.filter((c) => c.method === method).length;
  return Object.assign(b, {
    port: servers[0].address().port, ports: servers.map((x) => x.address().port), hangUp, did,
    close: () => { hangUp(); for (const x of servers) { x.close(); x.closeAllConnections(); } },
  });
}
