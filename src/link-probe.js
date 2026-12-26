import { connect } from 'node:net';
import { failureOf, sshFailure } from './ssh-diagnostics.js';

// One look at a line to a computer: does an SSH server answer at its end? An open port is no
// proof of that (the port of a dead tunnel still accepts), so what counts is the greeting every
// SSH server sends first. Nobody logs in for it, and nothing is read on the computer.
//
// A line is one of (link-watch.js):
//   { ssh }              an alias of ~/.ssh/config
//   { via, host, port }  an address as seen from another connected computer, e.g. a standby route
//
// An alias may lead over several lines, of which ssh takes the first that answers
// (scripts/link/link-path.py as its ProxyCommand). Then each is looked at: the answer has `paths`,
// and is up while one of them is.

const BANNER_MS = 10 * 1000;
const VIA_MS = 45 * 1000;
const ENDPOINT_TTL_MS = 10 * 60 * 1000;
const UP = { up: true };
const down = (stage) => ({ up: false, ...failureOf(stage) });

const STAGE_OF = { ECONNREFUSED: 'refused', ETIMEDOUT: 'timeout', EHOSTUNREACH: 'network', ENETUNREACH: 'network', ENOTFOUND: 'dns', EAI_AGAIN: 'dns', ECONNRESET: 'closed' };

/** The ports of a ProxyCommand that chooses among lines, in its order; null for any other. */
export function pathPorts(proxyCommand) {
  const [, ports] = /link-path(?:\.py)?['"]?((?:\s+\d{1,5})+)\s*$/.exec(proxyCommand) || [];
  return ports ? ports.trim().split(/\s+/).map(Number) : null;
}

export function readBanner({ host, port }, timeoutMs = BANNER_MS) {
  return new Promise((resolve) => {
    let connected = false;
    let head = '';
    const sock = connect({ host, port });
    const done = (res) => { clearTimeout(timer); sock.destroy(); resolve(res); };
    const timer = setTimeout(() => done(down(connected ? 'handshakeTimeout' : 'timeout')), timeoutMs);
    sock.once('connect', () => { connected = true; });
    sock.on('data', (c) => {
      head = (head + c.toString('latin1')).slice(0, 4096);
      if (/^SSH-/m.test(head)) done(UP);
    });
    sock.once('error', (err) => done(down(STAGE_OF[err.code] || 'unknown')));
    sock.once('end', () => done(down('closed')));
  });
}

/** The same look, taken from another computer: `node -e <this> host port` prints one word. */
const FROM_THERE = [
  'const [host, port] = process.argv.slice(1);',
  'const s = require("net").connect({ host, port: Number(port) });',
  'let on = false, head = "";',
  'const say = (w) => { process.stdout.write("LINE " + w + "\\n", () => process.exit(0)); };',
  's.on("connect", () => { on = true; });',
  's.on("data", (c) => { head += c.toString("latin1"); if (/^SSH-/m.test(head)) say("up"); });',
  's.on("error", (e) => say(e.code || "unknown"));',
  's.on("end", () => say("ECONNRESET"));',
  `setTimeout(() => say(on ? "silent" : "ETIMEDOUT"), ${BANNER_MS});`,
].join('\n');

function collect(child, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const finish = (code, timedOut = false) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(-1, true); }, timeoutMs);
    child.stdout.on('data', (c) => { stdout = (stdout + c).slice(-8192); });
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-8192); });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code));
  });
}

/** @param hosts  RemoteHosts (its ssh command and its way to run something on a computer) */
export function createLineProbe({ hosts, now = Date.now, bannerMs = BANNER_MS }) {
  const endpoints = new Map(); // alias → { at, host, port, proxied }

  async function endpointOf(alias) {
    const known = endpoints.get(alias);
    if (known && now() - known.at < ENDPOINT_TTL_MS) return known;
    const res = await collect(hosts.spawnImpl(hosts.sshBin, [...hosts.sshPrefixArgs, '-G', '--', alias], { stdio: ['ignore', 'pipe', 'pipe'] }), 5000);
    const get = (k) => (res.stdout.match(new RegExp(`^${k} (.+)$`, 'm')) || [])[1]?.trim() || '';
    if (res.code !== 0 || !get('hostname')) return null;
    const via = [get('proxycommand'), get('proxyjump')].some((v) => v && v !== 'none');
    const found = { at: now(), host: get('hostname'), port: Number(get('port')) || 22, proxied: via, ports: pathPorts(get('proxycommand')) };
    endpoints.set(alias, found);
    return found;
  }

  return async function probe(line) {
    if (line.via) {
      const child = hosts.spawn(line.via, 'node', ['--input-type=commonjs', '-e', FROM_THERE, line.host, String(line.port)]);
      child.stdin.end();
      const res = await collect(child, VIA_MS);
      const word = (res.stdout.match(/^LINE (\S+)/m) || [])[1];
      if (word === 'up') return UP;
      if (word) return down(word === 'silent' ? 'handshakeTimeout' : STAGE_OF[word] || 'unknown');
      return down('via'); // the computer in between did not answer: this way is closed as well
    }
    const at = await endpointOf(line.ssh);
    if (!at) return down('unknown');
    if (at.ports) {
      const paths = await Promise.all(at.ports.map(async (port) => ({ port, ...await readBanner({ host: '127.0.0.1', port }, bannerMs) })));
      const { port, ...best } = paths.find((p) => p.up) || paths[0];
      return { ...best, paths };
    }
    if (!at.proxied) return readBanner(at, bannerMs);
    const child = hosts.spawnImpl(hosts.sshBin, hosts.sshArgs(line.ssh, 'exit 0'), { stdio: ['ignore', 'pipe', 'pipe'] });
    const res = await collect(child, VIA_MS);
    if (res.timedOut) return down('timeout');
    const failure = sshFailure(res);
    return failure ? { up: false, ...failure } : UP;
  };
}
