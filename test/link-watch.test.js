import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LinkWatch, readExtra, summarize } from '../src/link-watch.js';
import { createLineProbe, pathPorts, readBanner } from '../src/link-probe.js';
import { makeDirs } from './helpers.js';

const MIN = 60 * 1000;
const quiet = { info() {}, warn() {} };
const refused = { up: false, stage: 'refused', detail: 'SSH 连接被拒绝' };
const silent = { up: false, stage: 'handshakeTimeout', detail: 'SSH 握手超时' };

/** A watch whose clock and line are played by the test: `isUp(minute)` says how the line is (or what a look gives). */
async function played(isUp, { extra = null, hosts = { items: [{ host: 'pc', name: '电脑' }] }, dirs = null } = {}) {
  const own = dirs || await makeDirs();
  await mkdir(own.dataDir, { recursive: true });
  await mkdir(own.configDir, { recursive: true });
  if (extra) await writeFile(join(own.configDir, 'link-watch.json'), JSON.stringify(extra));
  const clock = { at: Date.UTC(2026, 0, 5, 12) };
  const t0 = clock.at;
  const notices = [];
  const make = () => new LinkWatch({
    dataDir: own.dataDir, configDir: own.configDir, hosts, log: quiet, now: () => clock.at,
    notifications: { dispatch: async (n) => { notices.push({ ...n, minute: Math.round((clock.at - t0) / MIN) }); } },
    probe: async (line) => { const is = isUp((clock.at - t0) / MIN, line); return is?.stage ? is : is ? { up: true } : refused; },
  });
  const watch = await make().load();
  const run = async (minutes, w = watch) => { const end = clock.at + minutes * MIN; while (clock.at < end) { await w.tick(); clock.at += 5000; } };
  return { watch, run, notices, clock, make, dirs: own, cleanup: own.cleanup };
}

test('a line that holds: no notice, no drop, and one failed look is not a drop', async () => {
  const p = await played((m) => !(m > 30 && m < 30.1));
  try {
    await p.run(120);
    const [v] = p.watch.view();
    assert.equal(v.online, true);
    assert.equal(v.drops, 0);
    assert.equal(v.ratio, 1);
    assert.deepEqual(p.notices, []);
    assert.equal(p.watch.patience('pc'), 3 * MIN);
  } finally { await p.cleanup(); }
});

test('a line that is cut every ten minutes is reported, although no single gap is long', async () => {
  const p = await played((m) => m < 120 || m % 10 < 5.5);
  try {
    await p.run(119);
    assert.deepEqual(p.notices, []);
    await p.run(181);
    assert.equal(p.notices.length, 1, 'once, not at every gap');
    assert.match(p.notices[0].title, /时断时续：电脑/);
    assert.equal(p.notices[0].severity, 'high');
    assert.ok(p.notices[0].minute <= 120 + 60, `within the hour (${p.notices[0].minute})`);
    const [v] = p.watch.view();
    assert.equal(v.flaky, true);
    assert.equal(v.cause, 'SSH 连接被拒绝');
    assert.ok(v.drops >= 17 && v.drops <= 19, String(v.drops));
  } finally { await p.cleanup(); }
});

test('a computer that is switched off gets one quiet notice, and none at the next short gap', async () => {
  const p = await played((m) => m < 20 || (m > 40 && m < 60) || m > 67);
  try {
    await p.run(90);
    assert.deepEqual(p.notices.map((n) => [n.severity, n.minute >= 25 && n.minute <= 27]), [['normal', true]]);
    assert.equal(p.watch.view()[0].drops, 2);
  } finally { await p.cleanup(); }
});

test('a computer that is stuck is told from a line that is cut: that one is silent only at first', async () => {
  const stuck = await played((m) => (m < 20 || m > 35 ? true : silent));
  const cut = await played((m) => (m < 20 || m > 35 ? true : m < 21.5 ? silent : refused));
  try {
    for (const p of [stuck, cut]) await p.run(60);
    assert.deepEqual([stuck, cut].map((p) => p.notices.map((n) => n.title)), [['电脑没有应答：电脑'], ['线路断开：电脑']]);
    assert.match(stuck.notices[0].body, /线路还通着，但电脑 5 分钟没有应答/);
    assert.match(cut.notices[0].body, /^SSH 连接被拒绝，已断 5 分钟。电脑可能关机、休眠或断网/);
    assert.deepEqual([stuck, cut].map((p) => p.watch.view()[0].cause), ['SSH 握手超时', 'SSH 连接被拒绝']);
  } finally { await stuck.cleanup(); await cut.cleanup(); }
});

test('a new reply waits only for a computer that was there just now', async () => {
  const p = await played((m) => m < 10);
  try {
    assert.equal(p.watch.patience('pc'), 0, 'nothing is known yet');
    await p.run(9);
    assert.equal(p.watch.patience('pc'), 3 * MIN);
    await p.run(4);
    assert.equal(p.watch.view()[0].online, false);
    assert.equal(p.watch.patience('pc'), 3 * MIN);
    await p.run(5);
    assert.equal(p.watch.patience('pc'), 0, 'gone for good, as far as anyone can tell');
    assert.equal(p.watch.patience('other'), 0);
  } finally { await p.cleanup(); }
});

test('what was seen survives a restart; the time in between counts as neither', async () => {
  const p = await played((m) => m < 30 || m > 35);
  try {
    await p.run(60);
    await p.watch.close();
    const before = p.watch.view()[0];
    p.clock.at += 8 * 60 * MIN;
    const again = await p.make().load();
    assert.equal(again.view()[0].online, null);
    await p.run(30, again);
    const after = again.view()[0];
    assert.equal(after.drops, 1);
    assert.equal(after.online, true);
    assert.ok(Math.abs(after.seenSec - before.seenSec - 30 * 60) < 120, `${before.seenSec} → ${after.seenSec}`);
    const kept = (await readFile(join(p.dirs.dataDir, 'link-lines.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(kept.map((s) => s.up), [true, false, true]);
    assert.ok(!JSON.stringify(kept).includes('127.0.0.1'), 'no addresses in the record');
  } finally { await p.cleanup(); }
});

test('a standby line is watched too, and stays quiet when the computer it goes through is off', async () => {
  const extra = [{ id: 'far-standby', name: '远处', via: 'pc', host: '100.64.0.9', port: 22, backup: true, everySec: 300 }, { id: 'bad id', ssh: 'x' }];
  const lone = await played((m, line) => !line.via || m < 30, { extra });
  const both = await played((m) => m < 30, { extra });
  try {
    await lone.run(60);
    assert.equal(lone.notices.length, 1);
    assert.match(lone.notices[0].title, /^备用线路断开：远处/);
    assert.equal(lone.notices[0].severity, 'high');
    await both.run(60);
    assert.deepEqual(both.notices.map((n) => n.title), ['线路断开：电脑']);
  } finally { await lone.cleanup(); await both.cleanup(); }
});

test('the summary counts only what lies in the window', () => {
  const s = [{ from: 0, to: 100, up: true }, { from: 100, to: 150, up: false, detail: 'a' }, { from: 150, to: 300, up: true }];
  assert.deepEqual(summarize(s, 120, 220), { seenMs: 100, upMs: 70, drops: 0, longestMs: 30, cause: 'a', ratio: 0.7 });
  assert.equal(summarize([], 0, 100).ratio, null);
  assert.deepEqual(readExtra('nonsense', quiet), []);
});

test('an open port without an SSH greeting is not a line', async () => {
  const serve = async (onSock) => { const s = createServer(onSock); s.listen(0, '127.0.0.1'); await once(s, 'listening'); return s; };
  const ssh = await serve((c) => { c.on('error', () => {}); c.write('SSH-2.0-test\r\n'); });
  const dead = await serve((c) => { c.on('error', () => {}); });
  const at = (s) => ({ host: '127.0.0.1', port: s.address().port });
  try {
    assert.deepEqual(await readBanner(at(ssh)), { up: true });
    assert.equal((await readBanner(at(dead), 200)).stage, 'handshakeTimeout');
    const gone = at(dead);
    dead.close();
    dead.closeAllConnections?.();
    await once(dead, 'close').catch(() => {});
    assert.equal((await readBanner(gone, 2000)).stage, 'refused');
  } finally { ssh.close(); dead.close(); }
});

test('the probe asks ssh where an alias leads, and another computer about a standby line', async () => {
  const { spawn } = await import('node:child_process');
  const server = createServer((c) => { c.on('error', () => {}); c.write('SSH-2.0-test\r\n'); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const hosts = {
    sshBin: process.execPath, sshPrefixArgs: ['-e', `console.log('hostname 127.0.0.1\\nport ${port}')`, '--'], spawnImpl: spawn,
    spawn: (_via, _tool, args) => spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] }),
  };
  try {
    const probe = createLineProbe({ hosts });
    assert.deepEqual(await probe({ ssh: 'pc' }), { up: true });
    assert.deepEqual(await probe({ via: 'pc', host: '127.0.0.1', port }), { up: true });
    server.close();
    assert.equal((await probe({ via: 'pc', host: '127.0.0.1', port })).stage, 'refused');
    hosts.spawn = () => spawn(process.execPath, ['-e', 'process.exit(255)'], { stdio: ['pipe', 'pipe', 'pipe'] });
    assert.equal((await probe({ via: 'pc', host: '127.0.0.1', port })).stage, 'via');
  } finally { server.close(); }
});

test('a computer with two lines is there while one holds, and the loss of the other is told', async () => {
  const p = await played(() => true);
  try {
    let second = true;
    let first = true;
    const path = (port, up) => ({ port, ...(up ? { up } : refused) });
    p.watch.probe = async () => ({ ...(first || second ? { up: true } : refused), paths: [path(23671, first), path(23681, second)] });
    await p.run(10);
    assert.deepEqual(p.watch.view().map((l) => [l.name, l.online]), [['电脑', true], ['电脑 · 主线路', true], ['电脑 · 备用线路', true]]);
    second = false;
    await p.run(7);
    assert.equal(p.notices.length, 1);
    assert.match(p.notices[0].title, /^线路断开：电脑 · 备用线路$/);
    assert.match(p.notices[0].body, /只剩另一条线路/);
    assert.equal(p.notices[0].severity, 'high');
    assert.deepEqual(p.watch.view().map((l) => l.online), [true, true, false]);
    assert.equal(p.watch.patience('pc'), 3 * MIN);
    // Switched off: one notice, about the computer.
    first = false;
    await p.run(10);
    assert.deepEqual(p.notices.slice(1).map((n) => n.title), ['线路断开：电脑']);
  } finally { await p.cleanup(); }
});

test('the lines of a computer are read from its entry in the ssh configuration', async () => {
  assert.deepEqual(pathPorts('/opt/mb/scripts/link/link-path.py 23671 23681'), [23671, 23681]);
  assert.deepEqual(pathPorts("python3 '/opt/my app/link-path.py' 23671"), [23671]);
  assert.equal(pathPorts('nc -X connect proxy 3128'), null);
  assert.equal(pathPorts('none'), null);
  const alive = createServer((c) => c.end('SSH-2.0-test\r\n')).listen(0, '127.0.0.1');
  const dead = createServer(() => {}).listen(0, '127.0.0.1');
  await Promise.all([once(alive, 'listening'), once(dead, 'listening')]);
  try {
    const ports = [dead.address().port, alive.address().port];
    const script = `console.log('hostname 127.0.0.1\\nport 22\\nproxycommand /x/link-path.py ${ports.join(' ')}')`;
    const probe = createLineProbe({ hosts: { sshBin: process.execPath, sshPrefixArgs: ['-e', script, '--'], spawnImpl: (await import('node:child_process')).spawn }, bannerMs: 300 });
    const seen = await probe({ ssh: 'pc' });
    assert.equal(seen.up, true);
    assert.deepEqual(seen.paths.map((x) => [x.port, x.up, x.stage]), [[ports[0], false, 'handshakeTimeout'], [ports[1], true, undefined]]);
  } finally { alive.close(); dead.close(); dead.closeAllConnections?.(); }
});
