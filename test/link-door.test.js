// The second line of a computer: SSH inside a WebSocket on 443, the choice among lines, and a port
// that a dead connection still holds.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { LinkKeys } from '../src/link-door.js';
import { makeDirs, startApp } from './helpers.js';

const here = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const CLIENT = here('scripts/link/ssh-over-https.mjs');
const run = promisify(execFile);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const LINUX = process.platform === 'linux';
const has = (bin, ...args) => spawnSync(bin, args).status === 0;

let dirs;
let ctx;
let sshd;
let seen; // what the last connection to the stand-in for sshd has received
let key;
let keyFile;

before(async () => {
  dirs = await makeDirs();
  // Greets, then sends everything back.
  sshd = createServer((c) => { seen = { bytes: 0, closed: false }; c.write('SSH-2.0-test\r\n'); c.on('data', (d) => { seen.bytes += d.length; if (!c.write(d)) { c.pause(); c.once('drain', () => c.resume()); } }); c.on('close', () => { seen.closed = true; }); c.on('error', () => {}); });
  sshd.listen(0, '127.0.0.1');
  await once(sshd, 'listening');
  ctx = await startApp(dirs, { sshPort: sshd.address().port });
  key = (await run(process.execPath, [here('scripts/link/key.mjs'), 'add', 'my-pc'], { env: { ...process.env, AW_CONFIG_DIR: dirs.configDir } })).stdout.trim();
  keyFile = join(dirs.root, 'link.key');
  await writeFile(keyFile, `${key}\n`);
});
after(async () => { await ctx.app.close(); sshd.close(); await dirs.cleanup(); });

const client = (file = keyFile) => spawn(process.execPath, [CLIENT, ctx.origin, file], { stdio: ['pipe', 'pipe', 'pipe'] });
const ended = async (p) => { let err = ''; p.stderr.on('data', (d) => { err += d; }); const [code] = await once(p, 'close'); return { code, err }; };
async function until(fn, what) { for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await fn()) return; throw new Error(`timed out: ${what}`); }

test('SSH travels both ways unchanged, in pieces of any size, and both ends close together', async () => {
  const p = client();
  const data = randomBytes(5 * 1024 * 1024 + 17);
  const got = [];
  p.stdout.on('data', (d) => got.push(d));
  let at = 0;
  for (const n of [1, 124, 125, 126, 65535, 65536, 70000]) { p.stdin.write(data.subarray(at, at + n)); at += n; }
  p.stdin.write(data.subarray(at));
  const greeting = 'SSH-2.0-test\r\n'.length;
  await until(() => got.reduce((n, d) => n + d.length, 0) >= data.length + greeting, 'everything back');
  const all = Buffer.concat(got);
  assert.equal(all.subarray(0, greeting).toString(), 'SSH-2.0-test\r\n');
  assert.equal(sha(all.subarray(greeting)), sha(data));
  p.stdin.end();
  assert.equal((await ended(p)).code, 0);
  await until(() => seen.closed, 'the SSH server to see the end');
});

test('the program ends when the SSH server hangs up, and says why it cannot start', async () => {
  const p = client();
  await once(p.stdout, 'data');
  p.kill();
  await until(() => seen.closed, 'a killed client is noticed');
  const wrong = join(dirs.root, 'wrong.key');
  await writeFile(wrong, randomBytes(32).toString('base64url'));
  const no = await ended(client(wrong));
  assert.equal(no.code, 1);
  assert.match(no.err, /key is not accepted/);
  const gone = spawn(process.execPath, [CLIENT, 'http://127.0.0.1:9', keyFile], { stdio: ['pipe', 'pipe', 'pipe'] });
  assert.match((await ended(gone)).err, /Connection refused/);
});

/** The answer to an upgrade request with these headers. */
const knock = (headers, path = '/link') => new Promise((resolve, reject) => {
  const req = http.request(`${ctx.origin}${path}`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'eA==', ...headers } });
  req.on('response', (r) => { r.resume(); resolve(r.statusCode); });
  req.on('upgrade', (r, s) => { s.destroy(); resolve(r.statusCode); });
  req.on('error', reject);
  req.end();
});

test('nobody gets to the SSH server without a key; a browser not even with one; a key can be taken back', async () => {
  assert.equal(await knock({}), 401);
  assert.equal(await knock({ Authorization: 'Bearer nonsense' }), 401);
  assert.equal(await knock({ Authorization: `Bearer ${key}`, Origin: ctx.origin }), 401);
  assert.equal(await knock({ Authorization: `Bearer ${key}` }), 101);
  const file = join(dirs.configDir, 'link-keys.json');
  assert.ok(!(await readFile(file, 'utf8')).includes(key), 'only its hash is kept');
  if (LINUX) assert.equal((await stat(file)).mode & 0o077, 0);
  const keys = new LinkKeys(dirs.configDir);
  const other = await keys.issue('other-pc');
  assert.equal(await knock({ Authorization: `Bearer ${other}` }), 101);
  assert.equal(await keys.revoke('other-pc'), true);
  assert.equal(await knock({ Authorization: `Bearer ${other}` }), 401);
  assert.equal(await knock({ Authorization: `Bearer ${key}` }), 101, 'the others stay');
  await assert.rejects(keys.issue('../x'), /名字/);
});

/** Stands in for the end of a tunnel: greets after `delay` (never when null), keeps what it hears. */
async function line(delay) {
  const heard = [];
  const s = createServer((c) => { c.on('error', () => {}); c.on('data', (d) => heard.push(d)); if (delay !== null) setTimeout(() => c.write('SSH-2.0-OpenSSH_9.9\r\n'), delay); });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  return { port, chosen: () => Buffer.concat(heard).toString('latin1').startsWith('SSH-2.0-'), close: () => s.close() };
}

test('ssh is given the first line that answers, the preferred one having a head start', { skip: !LINUX || !has('python3', '--version') || !has('ssh', '-V') }, async () => {
  const cases = [
    ['both answer', [0, 0], 0], ['the preferred one is a little slower', [500, 0], 0], ['much slower', [4000, 0], 1],
    ['dead, though its port accepts', [null, 50], 1], ['three of them', [null, null, 100], 2],
  ];
  await Promise.all(cases.map(async ([what, delays, winner]) => {
    const lines = await Promise.all(delays.map(line));
    const started = Date.now();
    const ssh = spawn('ssh', ['-F', 'none', '-o', `ProxyCommand=python3 ${here('scripts/link/link-path.py')} ${lines.map((l) => l.port).join(' ')}`, '-o', 'ProxyUseFdpass=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', 'x', 'true'], { stdio: 'ignore' });
    try {
      await until(() => lines.some((l) => l.chosen()), what);
      assert.deepEqual(lines.map((l) => l.chosen()), delays.map((_, i) => i === winner), what);
      assert.ok(Date.now() - started < 3500, `${what}: ${Date.now() - started} ms`);
    } finally { ssh.kill('SIGKILL'); for (const l of lines) l.close(); }
  }));
  const none = spawnSync('ssh', ['-F', 'none', '-o', `ProxyCommand=python3 ${here('scripts/link/link-path.py')} 9 10`, '-o', 'ProxyUseFdpass=yes', '-o', 'BatchMode=yes', 'x', 'true'], { encoding: 'utf8' });
  assert.equal(none.status, 255);
  assert.match(none.stderr, /Connection refused/, 'which the page already knows how to explain');
});

test('a port held by a dead connection is freed for the new one; a living one, or another program, is left alone', { skip: !LINUX || !has('python3', '--version') }, async () => {
  const holder = (greet, name) => {
    const p = spawn('bash', ['-c', `exec -a ${name} ${process.execPath} -e 'process.title="${name}";require("net").createServer((c)=>{c.on("error",()=>{});${greet ? 'c.write("SSH-2.0-x\\r\\n")' : ''}}).listen(0,"127.0.0.1",function(){console.log(this.address().port)})'`]);
    return once(p.stdout, 'data').then(([d]) => ({ p, port: Number(d) }));
  };
  const [dead, alive, other] = await Promise.all([holder(false, 'tunnel-x'), holder(true, 'tunnel-x'), holder(false, 'stranger')]);
  try {
    const log = [dead, alive, other].map((h) => `error: channel_setup_fwd_listener_tcpip: cannot listen to port: ${h.port}`).concat('cannot listen to port: 1').join('\n');
    const file = join(dirs.root, 'sshd.log');
    await writeFile(file, `${log}\n`);
    const res = spawnSync('python3', [here('scripts/link/free-port.py'), '--test', 'tunnel-x', `cat ${file}`, ...[dead, alive, other].map((h) => String(h.port))], { encoding: 'utf8' });
    assert.match(res.stdout, new RegExp(`port ${dead.port}: dead connection ended \\(${dead.p.pid}\\)`));
    assert.match(res.stdout, new RegExp(`port ${alive.port}: .*left alone`));
    assert.match(res.stdout, new RegExp(`port ${other.port}: dead connection ended \\(already gone\\)`));
    await until(() => dead.p.signalCode === 'SIGTERM', 'the dead one to end');
    assert.equal(alive.p.exitCode ?? alive.p.signalCode, null);
    assert.equal(other.p.exitCode ?? other.p.signalCode, null);
  } finally { for (const h of [dead, alive, other]) h.p.kill('SIGKILL'); }
});
