// Reaching the debugging ports of a browser on a connected computer: find which ports its
// browsers listen on, and forward them here over one SSH connection that stays open while the
// owner is needed. `host` null means this computer.
import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { listPages } from './takeover-cdp.js';

const DISCOVER_TIMEOUT_MS = 25000;
const FORWARD_TIMEOUT_MS = 20000;
const FLAG = /--remote-debugging-port=(\d{2,5})/;
const WINDOWS_SCRIPT = 'Get-CimInstance Win32_Process | ForEach-Object { if ($_.CommandLine -match \'--remote-debugging-port=\\d+\' -and $_.CommandLine -notmatch \'--type=\') { $_.CommandLine } }';
const SSH_OPTIONS = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];

/** Debugging ports named on browser command lines (child processes excluded). */
export function parsePorts(text) {
  const ports = new Set();
  for (const line of String(text).split('\n')) {
    const m = FLAG.exec(line);
    if (m && !line.includes('--type=') && Number(m[1]) > 0 && Number(m[1]) < 65536) ports.add(Number(m[1]));
  }
  return [...ports].slice(0, 12);
}

const run = (execImpl, bin, args) => new Promise((resolve, reject) => {
  execImpl(bin, args, { timeout: DISCOVER_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

export class Tunnels {
  /** @param ssh { bin, prefixArgs, osOf(host) } — the way MambaBot already reaches computers */
  constructor({ ssh, spawnImpl = spawn, execImpl = execFile, fetchImpl = fetch }) {
    Object.assign(this, { ssh, spawnImpl, execImpl, fetchImpl });
  }

  async discover(host) {
    const sshRun = (command) => run(this.execImpl, this.ssh.bin, [...this.ssh.prefixArgs, ...SSH_OPTIONS, '--', host, command]);
    const unix = 'ps -A -ww -o args=';
    const windows = `powershell -NoProfile -EncodedCommand ${Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')}`;
    try {
      if (!host) return parsePorts(await run(this.execImpl, 'ps', ['-A', '-ww', '-o', 'args=']));
      const os = this.ssh.osOf?.(host);
      if (os === 'windows') return parsePorts(await sshRun(windows));
      if (os) return parsePorts(await sshRun(unix));
      return parsePorts(await sshRun(windows).catch(() => sshRun(unix)));
    } catch {
      throw new Error(host ? `连不上「${host}」，没法查找它上面的浏览器` : '没法查找本机的浏览器');
    }
  }

  /** @returns {{ ports: Map<number, number>, close(): void }} remote port → port here */
  async open(host, remotePorts) {
    if (!host) return { ports: new Map(remotePorts.map((p) => [p, p])), close() {} };
    const ports = new Map();
    for (const remote of remotePorts) ports.set(remote, await freePort());
    const forwards = [...ports].flatMap(([remote, local]) => ['-L', `127.0.0.1:${local}:127.0.0.1:${remote}`]);
    const child = this.spawnImpl(this.ssh.bin, [...this.ssh.prefixArgs, ...SSH_OPTIONS, '-N', ...forwards, '--', host], { stdio: 'ignore' });
    let exited = false;
    child.on('exit', () => { exited = true; });
    child.on('error', () => { exited = true; });
    const close = () => { child.kill('SIGTERM'); };
    const until = Date.now() + FORWARD_TIMEOUT_MS;
    while (!exited && Date.now() < until) {
      // Any one port answering shows the forwards are up.
      const up = await Promise.any([...ports.values()].map((p) => listPages(p, { timeoutMs: 3000, fetchImpl: this.fetchImpl }))).then(() => true, () => false);
      if (up) return { ports, close, child };
      await new Promise((r) => setTimeout(r, 250));
    }
    close();
    throw new Error(`到「${host}」的浏览器通道没有建立起来`);
  }
}
