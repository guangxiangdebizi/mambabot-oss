// Finds the browsers with an MCP server on a computer: which loopback ports answer an MCP
// `initialize` and call themselves a browser. `scan` runs where the browsers are: here, or as
// `node -e` on one of the owner's computers, so it uses nothing from outside its own body.

/* c8 ignore start: also sent to other computers as text */
export async function scan({ from, to, only = null }) {
  const net = await import('node:net');
  const listening = (port) => new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { s.destroy(); resolve(ok ? port : 0); };
    s.setTimeout(2500, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
  const ask = async (port) => {
    const url = `http://127.0.0.1:${port}/mcp`;
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    try {
      const res = await fetch(url, {
        method: 'POST', headers, signal: AbortSignal.timeout(4000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mambabot', version: '1' } } }),
      });
      const text = await res.text();
      const line = text.trimStart().startsWith('{') ? text : (text.split('\n').find((l) => l.startsWith('data:')) || '').slice(5);
      const info = JSON.parse(line).result.serverInfo;
      const session = res.headers.get('mcp-session-id');
      if (session) await fetch(url, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': session }, signal: AbortSignal.timeout(2000) }).catch(() => {});
      return { port, name: String(info.name || ''), title: String(info.title || ''), version: String(info.version || '') };
    } catch { return null; }
  };
  const ports = only ? [only] : Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const up = (await Promise.all(ports.map(listening))).filter(Boolean);
  return (await Promise.all(up.map(ask))).filter((b) => b && /waymark|browser|playwright|chrome/i.test(`${b.name} ${b.title}`));
}
/* c8 ignore stop */

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** What a project keeps: null, or where the browser is and what it is called. */
export function cleanBrowser(raw) {
  if (!raw) return null;
  const port = Number(raw.port);
  const host = raw.host ? String(raw.host) : null;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (host && !HOST_RE.test(host))) {
    throw Object.assign(new Error('浏览器的电脑或端口无效'), { status: 400 });
  }
  const name = String(raw.name || '').replace(/[^\w .-]/g, '').trim().slice(0, 40) || 'browser';
  return { host, port, name };
}

export const RANGE = { from: 9000, to: 9600 };
const TIMEOUT_MS = 30 * 1000;

/** Runs `scan` on `host` through the connection MambaBot already has to it. */
export function scanOn(remoteHosts, host, options = RANGE) {
  return new Promise((resolve, reject) => {
    const child = remoteHosts.spawn(host, 'node', ['-e', `(${scan.toString()})(${JSON.stringify(options)}).then((r) => { console.log(JSON.stringify(r)); process.exit(0); })`]);
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Object.assign(new Error('查找超时'), { stderr: err })); }, TIMEOUT_MS);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err = (err + c).slice(-4000); });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code) => {
      clearTimeout(timer);
      const line = out.split('\n').map((l) => l.trim()).findLast((l) => l.startsWith('['));
      try { resolve(JSON.parse(line)); } catch { reject(Object.assign(new Error('没有拿到结果'), { stderr: err, code })); }
    });
  });
}
