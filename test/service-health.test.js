import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFile, chmod, copyFile, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sweepTemp, writeJsonAtomic } from '../src/fsutil.js';
import { yieldMemory } from '../src/proc.js';
import { exitNotice, logStamp, parseLastExit, stampedLog, watchDisk, watchHealth } from '../src/service-health.js';
import { Snapshots } from '../src/snapshots.js';
import { client, makeDirs, startApp, until } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };
const inbox = () => { const items = []; return { items, dispatch: async (x) => { items.push(x); } }; };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));

test('a crash is told once, after the service has stayed up; a normal stop is not', async () => {
  assert.equal(parseLastExit(''), null);
  assert.equal(parseLastExit('0x1'), null);
  assert.deepEqual(parseLastExit('137x17'), { code: 137, times: 17 });
  assert.match(exitNotice({ code: 137, times: 17 }).body, /内存不够，连续 17 次/);
  assert.match(exitNotice({ code: 1, times: 1 }).body, /意外退出（代码 1）。/);

  const hub = inbox();
  const died = watchHealth({ lastExit: '137x3', notifications: hub, log: quiet, stableMs: 20 });
  died.stop(); // it died again before it was stable
  watchHealth({ lastExit: '137x4', notifications: hub, log: quiet, stableMs: 20 });
  watchHealth({ lastExit: '', notifications: hub, log: quiet, stableMs: 20 });
  await sleep(80);
  assert.deepEqual(hub.items.map((x) => [x.kind, /连续 4 次/.test(x.body)]), [['service_restarted', true]]);
  watchHealth({ damaged: [{ name: 'todos.json', from: '2026-12-24' }, { name: 'models.json', from: null }], notifications: hub, log: quiet });
  assert.match(hub.items[1].title, /2 个数据文件损坏/);
  assert.match(hub.items[1].body, /快照恢复（2026-12-24）：todos\.json。没有可用的快照，按初始状态继续：models\.json/);
});

test('every log entry says when, with the offset', () => {
  assert.match(logStamp(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  const at = new Date(2026, 11, 24, 2, 42, 56);
  assert.equal(new Date(logStamp(at)).getTime(), at.getTime());
  const lines = [];
  stampedLog({ log: (...a) => lines.push(a), warn: (...a) => lines.push(a), error: (...a) => lines.push(a) }).error('x', 1);
  assert.deepEqual(lines[0].slice(1), ['x', 1]);
});

test('daily snapshots: one a day, later changes do not reach them, old ones go, unfinished ones do not count', async () => {
  const dirs = await makeDirs();
  try {
    const data = dirs.dataDir;
    const chat = join(data, 'conversations/a.json');
    await writeJsonAtomic(chat, { v: 1 });
    await writeJsonAtomic(join(data, 'todos.json'), ['one']);
    await mkdir(join(data, 'memory/cards'), { recursive: true });
    await writeFile(join(data, 'memory/cards/x.md'), 'card');
    await writeFile(join(data, 'usage-ledger.jsonl'), 'line 1\n');
    for (const d of ['run-host', 'logs', 'checkpoints']) { await mkdir(join(data, d)); await writeFile(join(data, d, 'f'), 'x'); }
    await writeFile(join(data, 'models.json.ab12.tmp'), '');

    let day = 20;
    const snaps = new Snapshots({ dataDir: data, keepDays: 2, log: quiet, now: () => new Date(2026, 11, day, 9) });
    assert.deepEqual(await Promise.all([snaps.tick(), snaps.tick()]), ['2026-12-20', '2026-12-20'], 'one run at a time');
    assert.equal(await snaps.tick(), null, 'once a day');
    const at = (d, ...rest) => join(`${data}-snapshots`, `2026-12-${d}`, ...rest);
    assert.deepEqual((await readdir(at(20))).sort(), ['conversations', 'memory', 'todos.json', 'usage-ledger.jsonl']);
    if (process.platform !== 'win32') assert.equal((await stat(at(20, 'conversations/a.json'))).ino, (await stat(chat)).ino, 'linked, not copied');

    await writeJsonAtomic(chat, { v: 2 });
    await appendFile(join(data, 'usage-ledger.jsonl'), 'line 2\n');
    assert.equal(await readFile(at(20, 'conversations/a.json'), 'utf8'), '{"v":1}');
    assert.equal(await readFile(at(20, 'usage-ledger.jsonl'), 'utf8'), 'line 1\n');

    await mkdir(join(`${data}-snapshots`, '.2026-12-21.partial/conversations'), { recursive: true });
    for (day of [21, 22]) await snaps.tick();
    assert.deepEqual(await readdir(`${data}-snapshots`), ['2026-12-21', '2026-12-22']);
    assert.equal(await readFile(at(21, 'conversations/a.json'), 'utf8'), '{"v":2}');
  } finally { await dirs.cleanup(); }
});

test('a file held before it is deleted can be taken back until the day that is named', async () => {
  const dirs = await makeDirs();
  try {
    const files = join(dirs.root, 'files');
    await mkdir(join(dirs.dataDir, 'conversations'), { recursive: true });
    let day = 27;
    const snaps = new Snapshots({ dataDir: dirs.dataDir, keepDays: 7, linked: { uploads: files }, log: quiet, now: () => new Date(2026, 11, day, 23, 50) });
    assert.equal(await snaps.lastDay(), '2027-01-02', 'of a snapshot still to be made');
    await snaps.tick();
    await mkdir(join(files, 'late'), { recursive: true });
    await writeFile(join(files, 'late/a.txt'), 'came after the snapshot');
    assert.equal(await snaps.find('uploads', 'late/a.txt'), null);
    assert.equal(await snaps.hold('uploads', ['late/a.txt']), '2026-12-27');
    await rm(files, { recursive: true });
    const until = await snaps.lastDay('2026-12-27');
    assert.equal(until, '2027-01-02');
    for (; day <= 33; day += 1) { // 33 December is 2 January
      await snaps.tick();
      assert.equal(await readFile((await snaps.find('uploads', 'late/a.txt')).path, 'utf8'), 'came after the snapshot', `on the ${day}th`);
    }
    await snaps.tick();
    assert.equal(await snaps.find('uploads', 'late/a.txt'), null, 'gone the day after');

    const off = new Snapshots({ dataDir: join(dirs.root, 'none'), keepDays: 0, linked: { uploads: files }, log: quiet });
    assert.deepEqual([await off.lastDay(), await off.hold('uploads', ['x'])], [null, null]);
  } finally { await dirs.cleanup(); }
});

test('a snapshot that fails is told once a day', async () => {
  const dirs = await makeDirs();
  try {
    const hub = inbox();
    const snaps = new Snapshots({ dataDir: join(dirs.root, 'missing'), notifications: hub, log: quiet });
    await assert.rejects(snaps.tick());
    await assert.rejects(snaps.tick());
    assert.deepEqual(hub.items.map((x) => x.kind), ['snapshot_failed']);
  } finally { await dirs.cleanup(); }
});

test('a write that fails leaves nothing behind', async () => {
  const dirs = await makeDirs();
  try {
    const target = join(dirs.root, 'dir.json');
    await mkdir(join(target, 'in-the-way'), { recursive: true });
    await assert.rejects(writeJsonAtomic(target, { a: 1 }));
    assert.deepEqual(await readdir(dirs.root), ['dir.json']);
    assert.equal(await writeJsonAtomic(join(dirs.root, 'ok.json'), { a: 'é' }), 10, 'the size in bytes');
  } finally { await dirs.cleanup(); }
});

test('what an AI starts is ended before the server when memory runs out', { skip: process.platform !== 'linux' }, async () => {
  const child = yieldMemory(spawn('sleep', ['5']));
  try {
    await sleep(100);
    assert.equal((await readFile(`/proc/${child.pid}/oom_score_adj`, 'utf8')).trim(), '500');
  } finally { child.kill(); }
});

test('serve.sh starts again after a crash and tells the next start how the last one ended', { skip: process.platform === 'win32' }, async () => {
  const dirs = await makeDirs();
  try {
    await mkdir(join(dirs.root, 'scripts'));
    await mkdir(join(dirs.root, 'src'));
    await copyFile(script('serve.sh'), join(dirs.root, 'scripts/serve.sh'));
    // Killed the first time, stopped normally the second.
    await writeFile(join(dirs.root, 'src/server.js'), 'const l = process.env.AW_LAST_EXIT; console.log(`last=[${l}]`); if (!l) process.kill(process.pid, "SIGKILL"); setInterval(() => process.exit(0), 50);');
    const res = spawnSync('sh', ['scripts/serve.sh'], { cwd: dirs.root, timeout: 12000, env: { HOME: dirs.root, PATH: process.env.PATH, NODE: process.execPath, AW_DATA_DIR: dirs.dataDir } });
    assert.equal(res.status, 0);
    const log = await readFile(join(dirs.dataDir, 'logs/server.log'), 'utf8');
    assert.match(log, /last=\[\][\s\S]*exited with code 137[\s\S]*last=\[137x1\][\s\S]*exited with code 0/);
  } finally { await dirs.cleanup(); }
});

test('old deploys are cleaned up, the newest and everything made by hand stay', { skip: process.platform === 'win32' }, async () => {
  const dirs = await makeDirs();
  try {
    const backups = join(dirs.root, 'backups');
    const live = join(dirs.root, 'site.x');
    // By time, not by name: 20261225T131453 was made before 20261224T231329, in another time zone.
    const stamps = ['20261220T100000', '20261221T100000', '20261225T131453', '20261224T231329', '20261224T231330'];
    const make = async (path, order) => { await mkdir(path, { recursive: true }); await utimes(path, 1000 + order, 1000 + order); };
    for (const [i, ts] of stamps.entries()) { await make(join(backups, `deploy-${ts}`), i); await make(`${live}.prev-${ts}`, i); }
    for (const [i, name] of ['followup-df85beb', 'deploy-notes', 'memory-merge-20261222T013621'].entries()) await make(join(backups, name), i);
    for (const [i, name] of ['site.x', 'site.x.prev-followup-df85beb5b7', 'siteyx.prev-20261220T100000', 'site.x.failed-20261220T100000'].entries()) await make(join(dirs.root, name), i);
    const run = (keep) => spawnSync('bash', [script('prune-deploys.sh'), backups, live, keep], { encoding: 'utf8' });
    assert.equal(run('0').status, 2);
    // Started where this user cannot be, as a release from another user's shell is.
    const shut = join(dirs.root, 'shut');
    await mkdir(shut);
    const res = spawnSync('bash', ['-c', 'cd "$0" && chmod 000 . && exec bash "$@"', shut, script('prune-deploys.sh'), backups, live, '3'], { encoding: 'utf8' });
    await chmod(shut, 0o700);
    assert.deepEqual([res.status, res.stderr], [0, '']);
    assert.deepEqual((await readdir(backups)).sort(), ['deploy-20261224T231329', 'deploy-20261224T231330', 'deploy-20261225T131453', 'deploy-notes', 'followup-df85beb', 'memory-merge-20261222T013621']);
    assert.deepEqual((await readdir(dirs.root)).filter((n) => n.startsWith('site')).sort(), [
      'site.x', 'site.x.failed-20261220T100000', 'site.x.prev-20261224T231329', 'site.x.prev-20261224T231330', 'site.x.prev-20261225T131453',
      'site.x.prev-followup-df85beb5b7', 'siteyx.prev-20261220T100000']);
    assert.equal(run('3').stdout, '', 'nothing left to do');
    await rm(backups, { recursive: true });
    assert.equal(run('3').status, 0);
  } finally { await dirs.cleanup(); }
});

test('damaged state files do not keep the service down: back from the snapshot, else the defaults, and told', async () => {
  const dirs = await makeDirs();
  let ctx = await startApp(dirs);
  try {
    const { api, cookie } = await client(ctx);
    await api('POST', '/api/todos', { text: 'kept' });
    // The initial probe saves asynchronously. Let it finish before damaging that file.
    await until(async () => (await readdir(dirs.dataDir)).includes('models.json'), 'initial model cache');
    await ctx.app.close();
    const at = (...p) => join(dirs.dataDir, ...p);
    const snapshot = join(`${dirs.dataDir}-snapshots`, '2026-12-24');
    await mkdir(snapshot, { recursive: true });
    await copyFile(at('todos.json'), join(snapshot, 'todos.json'));
    await copyFile(at('sessions.json'), join(snapshot, 'sessions.json'));
    for (const name of ['todos.json', 'sessions.json', 'prefs.json', 'tasks.json', 'projects.json', 'notifications.json', 'models.json']) await writeFile(at(name), name === 'todos.json' ? '{"todos":[{"te' : '');
    await writeFile(at('models.json.f5e7f446.tmp'), '');

    ctx = await startApp(dirs);
    const again = await client(ctx, cookie);
    assert.match(JSON.stringify(await again.api('GET', '/api/todos')), /kept/, 'the snapshot took its place, and the login still holds');
    const notes = (await again.api('GET', '/api/notifications')).items.filter((n) => n.kind === 'data_damaged');
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /7 个/);
    const names = await readdir(dirs.dataDir);
    assert.equal(names.filter((n) => /\.json\.damaged-/.test(n)).length, 7, 'the damaged ones are set aside, not thrown away');
    assert.ok(!names.includes('models.json.f5e7f446.tmp'), 'what a cut-off write left is gone');

    await ctx.app.close();
    ctx = await startApp(dirs);
    const third = await client(ctx, cookie);
    assert.match(JSON.stringify(await third.api('GET', '/api/todos')), /kept/, 'still there after another restart');
    assert.equal((await third.api('GET', '/api/notifications')).items.filter((n) => n.kind === 'data_damaged').length, 1, 'told once');

    await ctx.app.close();
    await writeFile(join(dirs.configDir, 'auth.json'), '');
    await assert.rejects(startApp(dirs), SyntaxError, 'never for credentials');
  } finally { await ctx.app.close().catch(() => {}); await dirs.cleanup(); }
});

test('writes to one file keep their order: the last one asked for stays', async () => {
  const dirs = await makeDirs();
  try {
    const path = join(dirs.root, 'x.json');
    for (let round = 0; round < 20; round += 1) {
      await Promise.all([writeJsonAtomic(path, { big: 'x'.repeat(200_000), n: 1 }), writeJsonAtomic(path, { n: 2 }), writeJsonAtomic(path, { n: 3 })]);
      assert.equal(await readFile(path, 'utf8'), '{"n":3}');
    }
    const sizes = await Promise.all(Array.from({ length: 50 }, (_, i) => writeJsonAtomic(path, { i })));
    assert.deepEqual([sizes.length, await readFile(path, 'utf8')], [50, '{"i":49}'], 'a burst ends with the last one, and all are told');
    await rm(path);
    await mkdir(join(path, 'in-the-way'), { recursive: true });
    const results = await Promise.allSettled([1, 2, 3].map((n) => writeJsonAtomic(path, { n })));
    assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected', 'rejected']);
    await rm(path, { recursive: true });
    assert.equal(await writeJsonAtomic(path, { n: 4 }), 7, 'a failure does not stick');
    await writeFile(`${path}.0123abcd.tmp`, 'left behind');
    await writeFile(join(dirs.root, 'mine.tmp'), 'not ours');
    await sweepTemp(dirs.root);
    assert.deepEqual((await readdir(dirs.root)).sort(), ['mine.tmp', 'x.json']);
  } finally { await dirs.cleanup(); }
});

test('a disk that fills up is told once each time', async () => {
  const hub = inbox();
  let free = 50;
  const GB = 1024 ** 3;
  const disk = watchDisk({ dir: '.', notifications: hub, log: quiet, stat: async () => ({ bsize: GB, bavail: free, blocks: 80 }) });
  try {
    for (free of [2, 1, 9, 2]) await disk.check();
    assert.deepEqual(hub.items.map((n) => [n.kind, n.title]), [['disk_low', '服务器磁盘只剩 2.0 GB'], ['disk_low', '服务器磁盘只剩 2.0 GB']]);
  } finally { disk.stop(); }
});
