// Reaching the browsers of a computer: which of the ports they listen on are debugging ports, and a
// way to those from here, over one SSH connection that stays open while the owner is needed.
// `host` null means this computer.
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { browsersIn, localScan, scanCommand } from './browser-processes.js';
import { listPages } from './takeover-cdp.js';

const DISCOVER_TIMEOUT_MS = 25000;
const FORWARD_TIMEOUT_MS = 20000;
const PROBE_TIMEOUT_MS = 3000;
const SSH_OPTIONS = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];

const run = (execImpl, bin, args) => new Promise((resolve, reject) => {
  execImpl(bin, args, { timeout: DISCOVER_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Why there was no answer: 'refused' (nobody listens here), 'cut' (closed at the other end), 'silent' (too slow, or no sense in it). */
const silence = (err) => (err.cause?.code === 'ECONNREFUSED' ? 'refused' : err.cause ? 'cut' : 'silent');

/** What is behind a port here: 'debug' (a browser's DevTools), 'other', or why there was no answer. */
async function ask(port, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'manual' });
  } catch (err) { return silence(err); }
  const info = await res.json().catch(() => null);
  return res.ok && typeof info?.webSocketDebuggerUrl === 'string' ? 'debug' : 'other';
}

const some = (list, max = 6) => `${list.slice(0, max).join('、')}${list.length > max ? ' 等' : ''}`;
const placeOf = (host) => (host ? `「${host}」` : '服务器');

/** The debugging ports of one computer that answered (`doors`), and the pages behind them. */
export class Reach {
  constructor({ doors, tunnel, fetchImpl }) {
    Object.assign(this, { doors, tunnel, fetchImpl });
  }

  /** Every page once: a browser may show the same one on several of its ports. */
  async pages() {
    const lists = await Promise.all(this.doors.map((door) => listPages(door.local, { fetchImpl: this.fetchImpl }).catch(() => null)));
    const pages = new Map();
    lists.forEach((list, i) => {
      this.doors[i].answered = Boolean(list);
      for (const p of list || []) if (!pages.has(p.id)) pages.set(p.id, { ...p, door: this.doors[i] });
    });
    return [...pages.values()];
  }

  /** 'open', 'closed', or 'unknown': a connection that broke says nothing about the page behind it. */
  async pageState(door, id) {
    try {
      return (await listPages(door.local, { fetchImpl: this.fetchImpl })).some((p) => p.id === id) ? 'open' : 'closed';
    } catch (err) {
      // Nothing listens at the browser's end any more. Through a tunnel that shows as a cut connection.
      return !this.tunnel.exited && silence(err) === (this.tunnel.remote ? 'cut' : 'refused') ? 'closed' : 'unknown';
    }
  }

  /** `chrome（端口 9222）、electron（端口 9792、41480）` */
  describe() {
    const byBrowser = Map.groupBy(this.doors, (d) => d.pid);
    return some([...byBrowser.values()].map((doors) => `${doors[0].name || '浏览器'}（端口 ${doors.map((d) => d.port).join('、')}）`));
  }

  close() { this.tunnel.close(); }
}

export class Tunnels {
  /** @param ssh { bin, prefixArgs, osOf(host) } — the way MambaBot already reaches computers */
  constructor({ ssh, spawnImpl = spawn, execImpl = execFile, fetchImpl = fetch }) {
    Object.assign(this, { ssh, spawnImpl, execImpl, fetchImpl });
  }

  /** The browsers running on a computer with the ports they listen on (browser-processes.js). */
  async discover(host) {
    const scan = (os) => run(this.execImpl, this.ssh.bin, [...this.ssh.prefixArgs, ...SSH_OPTIONS, '--', host, scanCommand(os)]);
    try {
      if (!host) return browsersIn(await run(this.execImpl, ...localScan()));
      const os = this.ssh.osOf?.(host);
      return browsersIn(await (os ? scan(os) : scan('windows').catch(() => scan('linux'))));
    } catch {
      throw new Error(host ? `连不上「${host}」，没法查找它上面的浏览器` : '没法查找本机的浏览器');
    }
  }

  /** @returns {{ ports: Map<number, number>, found: Map<number, string>, close(): void }} port there → port here, and → what answers on it */
  async open(host, remotePorts) {
    const look = async (ports) => new Map(await Promise.all([...ports].map(async ([remote, local]) => [remote, await ask(local, this.fetchImpl)])));
    if (!host) {
      const ports = new Map(remotePorts.map((p) => [p, p]));
      return { ports, found: await look(ports), remote: false, exited: false, close() {} };
    }
    const ports = new Map();
    for (const remote of remotePorts) ports.set(remote, await freePort());
    const forwards = [...ports].flatMap(([remote, local]) => ['-L', `127.0.0.1:${local}:127.0.0.1:${remote}`]);
    const child = this.spawnImpl(this.ssh.bin, [...this.ssh.prefixArgs, ...SSH_OPTIONS, '-o', 'ExitOnForwardFailure=yes', '-N', ...forwards, '--', host], { stdio: 'ignore' });
    const tunnel = { ports, found: new Map(), remote: true, exited: false, close: () => { child.kill('SIGTERM'); } };
    child.on('exit', () => { tunnel.exited = true; });
    child.on('error', () => { tunnel.exited = true; });
    for (const until = Date.now() + FORWARD_TIMEOUT_MS; !tunnel.exited && Date.now() < until;) {
      // Refused only while ssh does not listen yet; whatever comes after that is the other end's answer.
      tunnel.found = await look(ports);
      if (![...tunnel.found.values()].includes('refused')) return tunnel;
      await new Promise((r) => setTimeout(r, 250));
    }
    tunnel.close();
    throw new Error(`到「${host}」的浏览器通道没有建立起来`);
  }

  /** The debugging ports of a computer: the one that was named, or those of every browser that runs there. */
  async reach(host, port = null) {
    const browsers = port ? [{ pid: 0, name: '', ports: [Number(port)] }] : await this.discover(host);
    const wanted = browsers.flatMap((b) => b.ports.map((p) => ({ port: p, pid: b.pid, name: b.name })));
    const tunnel = wanted.length ? await this.open(host, [...new Set(wanted.map((d) => d.port))]) : null;
    const doors = wanted.filter((d) => (port ? ['debug', 'other'] : ['debug']).includes(tunnel.found.get(d.port)))
      .map((d) => ({ ...d, local: tunnel.ports.get(d.port) }));
    if (doors.length) return new Reach({ doors, tunnel, fetchImpl: this.fetchImpl });
    tunnel?.close();
    const none = (text) => Object.assign(new Error(text), { noBrowser: true });
    if (port) throw none(`${placeOf(host)}的 ${port} 端口上没有开着调试的浏览器。核对端口，或者不传 port 自动查找`);
    if (!browsers.length) throw none(`没有找到开着调试端口的浏览器：${placeOf(host)}上没有看到正在运行的浏览器。知道调试端口就用 port 指定`);
    throw none(`没有找到开着调试端口的浏览器：${placeOf(host)}上看到了 ${some([...new Set(browsers.map((b) => b.name))])}，都没有能用的调试端口。知道端口就用 port 指定，否则要带 --remote-debugging-port 重新打开浏览器`);
  }
}
