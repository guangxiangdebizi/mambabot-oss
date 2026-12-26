// How much of a plan is used: one reading per account, asked for only when somebody needs it
// (plan-usage.js), and what the pages are told when the service gives no numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlanUsage } from '../src/plan-usage.js';
import { AccountService, normalizeUsage, usageOfEvent } from '../src/account.js';
import { client, makeDirs, request, startApp, until } from './helpers.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const quiet = { info() {}, warn() {}, error() {} };
const fake = (name) => [fileURLToPath(new URL(`./fixtures/fake-${name}.mjs`, import.meta.url))];

/** A store over made-up services, on a clock of its own. */
async function store(t, services, options = {}) {
  const dirs = await makeDirs();
  await mkdir(dirs.dataDir, { recursive: true });
  t.after(() => dirs.cleanup());
  const clock = { now: Date.parse('2026-12-26T08:00:00Z') };
  const seen = [];
  const told = [];
  const lines = [];
  const make = () => new PlanUsage({
    dataDir: dirs.dataDir, now: () => clock.now, log: { info: (l) => lines.push(l), warn: (l) => lines.push(l) },
    service: (id) => services[id] || null, runtimes: () => Object.keys(services).map((id) => ({ id, name: id.toUpperCase(), available: true })),
    onReading: (r) => seen.push(r), onChange: (g) => told.push(g), ...options,
  }).load();
  return { usage: await make(), again: make, clock, seen, told, lines, later: (ms) => { clock.now += ms; } };
}

/** A service that counts how often it is asked; `say` is what it answers (a function may throw). */
function service(who, say) {
  const svc = { who, asked: 0, say, readUsage: async () => { svc.asked += 1; return typeof svc.say === 'function' ? svc.say() : svc.say; } };
  return svc;
}
const refuse = () => { throw Object.assign(new Error('服务没有给出额度'), { refused: true }); };
const plan = (session, week, at = Date.parse('2026-12-26T12:00:00Z')) => ({
  available: true, plan: 'pro', extraUsage: { enabled: false }, resets: null,
  limits: [
    { kind: 'session', group: 'session', percent: session, severity: 'normal', resetsAt: new Date(at).toISOString(), windowMins: 300 },
    { kind: 'weekly_all', group: 'weekly', percent: week, severity: 'normal', resetsAt: '2026-12-29T08:00:00.000Z', windowMins: 10080 },
  ],
});
const percents = (view) => view.limits.map((l) => l.percent);

test('one reading serves everybody until a twentieth of the window has gone by', async (t) => {
  const claude = service('claude|a@example.test', plan(20, 40));
  const { usage, clock, later, lines } = await store(t, { claude });
  const [phone, desk] = await Promise.all([usage.read('claude', { trigger: 'page' }), usage.read('claude', { trigger: 'list' })]);
  assert.deepEqual([percents(phone), percents(desk), claude.asked], [[20, 40], [20, 40], 1]);
  later(14 * MIN);
  await usage.look();
  await usage.read('claude', { trigger: 'page' });
  assert.equal(claude.asked, 1, 'the picker and the page within the interval');
  later(2 * MIN);
  await usage.look();
  assert.equal(claude.asked, 2);
  assert.equal(usage.view('claude').at, new Date(clock.now).toISOString());
  // One line for each time the service was asked, with the account and the reason.
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^额度读取 claude（打开(额度页|服务列表)） session 20%，weekly_all 40%$/);
  assert.equal(await usage.read('nobody'), null);
});

test('numbers that come with the replies keep an account up to date without asking', async (t) => {
  const claude = service('claude|a@example.test', plan(20, 40));
  const { usage, clock, later } = await store(t, { claude });
  await usage.read('claude');
  for (let i = 0; i < 24; i += 1) {
    later(10 * MIN);
    usage.note('claude', usageOfEvent({ status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.21 + i / 100, resetsAt: (clock.now + HOUR) / 1000, status: 'allowed' },
      seven_day: { utilization: 0.41, resetsAt: (clock.now + 50 * HOUR) / 1000, status: 'allowed' },
    } }));
    await usage.read('claude', { trigger: 'page' });
    await usage.read('claude', { trigger: 'reply' });
  }
  assert.equal(claude.asked, 1, 'four hours in use');
  assert.deepEqual(percents(usage.view('claude')), [44, 41]);
  // What no reply names (other windows, reset cards) is asked for like a weekly window: after 8.4 hours.
  later(5 * HOUR);
  usage.note('claude', usageOfEvent({ rateLimitType: 'five_hour', status: 'rejected', resetsAt: (clock.now + HOUR) / 1000 }));
  assert.deepEqual([percents(usage.view('claude'))[0], usage.view('claude').limits[0].exhausted], [100, true]);
  await usage.read('claude', { trigger: 'page' });
  assert.equal(claude.asked, 2);
});

test('a window whose reset has come is empty, and worth one question', async (t) => {
  const codex = service('codex|a', plan(97, 40, Date.parse('2026-12-26T08:05:00Z')));
  const { usage, later } = await store(t, { codex });
  await usage.read('codex');
  later(6 * MIN);
  assert.deepEqual(usage.view('codex').limits.map((l) => [l.percent, Boolean(l.wasReset)]), [[0, true], [40, false]]);
  await usage.look();
  assert.equal(codex.asked, 1, 'still at most one question per interval');
  later(10 * MIN);
  await usage.look();
  assert.equal(codex.asked, 2);
});

test('a refused read: the old numbers stay with their time, and nobody asks until the pause is over', async (t) => {
  const claude = service('claude|a@example.test', plan(83, 23));
  const { usage, clock, later, lines, again } = await store(t, { claude });
  await usage.read('claude');
  const good = usage.view('claude').at;
  claude.say = refuse;
  later(20 * MIN);
  let view = await usage.read('claude', { trigger: 'page' });
  assert.deepEqual([view.failed, view.stale, view.refused, view.at, percents(view)], [true, true, true, good, [83, 23]]);
  assert.equal(view.retryAt, new Date(clock.now + 15 * MIN).toISOString());
  assert.match(lines.at(-1), /^额度读取失败 claude（打开额度页） 服务没有给出额度，\d\d:\d\d 前不再自动读取$/);
  later(10 * MIN);
  for (const how of [{ trigger: 'page' }, { trigger: 'manual', manual: true }, { trigger: 'rerun', within: 0 }]) await usage.read('claude', how);
  await usage.look();
  assert.equal(claude.asked, 2, 'not even by hand');
  // It lasts through a restart, and twice as long after the next refusal, at most an hour.
  await usage.flush();
  const next = await again();
  await next.read('claude', { trigger: 'page' });
  assert.equal(claude.asked, 2);
  for (const pause of [30, 60, 60]) {
    later(61 * MIN);
    view = await next.read('claude', { trigger: 'page' });
    assert.equal(view.retryAt, new Date(clock.now + pause * MIN).toISOString());
  }
  // Numbers from a reply are newer than the failure: nothing is wrong any more.
  next.note('claude', usageOfEvent({ unifiedWindows: { five_hour: { utilization: 0.05, resetsAt: (clock.now + 4 * HOUR) / 1000, status: 'allowed' } } }), { at: clock.now + 1 });
  assert.deepEqual([next.view('claude').failed, percents(next.view('claude'))], [false, [5, 23]]);
  later(2 * HOUR);
  claude.say = plan(6, 24, clock.now + 5 * HOUR);
  view = await next.read('claude', { trigger: 'page' });
  assert.deepEqual([view.failed, view.retryAt, percents(view)], [false, null, [6, 24]]);
});

test('a read that failed for another reason may be repeated by hand, and at once after signing in again', async (t) => {
  const gemini = service('gemini|a', () => { throw new Error('连接超时'); });
  const { usage, clock, later } = await store(t, { gemini });
  let view = await usage.read('gemini', { trigger: 'page' });
  assert.deepEqual([view.available, view.failed, view.stale, view.refused, view.limits], [false, true, false, false, []]);
  later(MIN);
  await usage.look();
  assert.equal(gemini.asked, 1);
  await usage.read('gemini', { manual: true });
  await usage.read('gemini', { manual: true });
  assert.equal(gemini.asked, 2, 'pressed twice is one question');
  gemini.say = plan(1, 2);
  gemini.signedInAt = clock.now + 1;
  later(2);
  view = await usage.read('gemini', { trigger: 'page' });
  assert.deepEqual([gemini.asked, view.failed, percents(view)], [3, false, [1, 2]]);
});

test('runtimes signed in to the same account share its reading; another sign-in starts afresh', async (t) => {
  const here = service('claude|a@example.test', plan(86, 23));
  const there = service(null, plan(86, 23));
  const { usage, seen, told, later } = await store(t, { 'claude:/a': here, 'claude@pc': there });
  await usage.read('claude:/a');
  assert.equal(usage.view('claude@pc').at, null, 'not known yet who that is');
  there.who = 'claude|a@example.test';
  assert.deepEqual(percents(await usage.read('claude@pc')), [86, 23]);
  assert.deepEqual([here.asked, there.asked], [1, 0]);
  // The warning is about the account: said once, for the first of them.
  later(MIN);
  usage.note('claude@pc', { limits: [{ ...plan(90, 0).limits[0] }] });
  assert.deepEqual(seen.map((s) => [s.id, s.name, s.limits[0].percent]), [['claude:/a', 'CLAUDE:/A', 86], ['claude:/a', 'CLAUDE:/A', 90]]);
  assert.deepEqual(Object.values(told.at(-1)).map((g) => g.windows.map((w) => w.percent)), [[90, 23], [90, 23]]);
  there.who = 'claude|b@example.test';
  assert.equal(usage.view('claude@pc').at, null);
  assert.deepEqual(percents(usage.view('claude:/a')), [90, 23]);
});

test('what the CLI read by itself since then is taken instead of asking', async (t) => {
  const claude = service('claude|a@example.test', plan(50, 50));
  const { usage, clock } = await store(t, { claude });
  claude.keptUsage = async () => ({ at: clock.now - 5 * MIN, usage: plan(56, 21) });
  const view = await usage.read('claude', { trigger: 'page' });
  assert.deepEqual([claude.asked, percents(view), view.at], [0, [56, 21], new Date(clock.now - 5 * MIN).toISOString()]);
  await usage.read('claude', { manual: true });
  assert.equal(claude.asked, 1, 'by hand it is asked all the same');
});

test('the CLI state file counts only for the account that is signed in', async (t) => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  const dir = join(dirs.root, 'claude-work');
  await mkdir(dir);
  const svc = new AccountService({ cfg: { claudeBin: process.execPath, claudePrefixArgs: fake('claude'), claudeCwd: dirs.root }, log: quiet, dir });
  await svc.get();
  assert.equal(svc.data.account.email, 'claude-work@example.test');
  const write = (state) => writeFile(join(dir, '.claude.json'), JSON.stringify(state));
  const kept = { fetchedAtMs: 1798272000000, accountUuid: 'u-1', utilization: {
    five_hour: { utilization: 56, resets_at: '2026-12-26T10:10:00+00:00' }, seven_day: { utilization: 21, resets_at: '2026-12-28T09:00:00+00:00' }, extra_usage: { is_enabled: false },
  } };
  assert.equal(await svc.keptUsage(), null, 'no file');
  await write({ oauthAccount: { emailAddress: 'claude-work@example.test', accountUuid: 'u-1' }, cachedUsageUtilization: kept });
  const { at, usage } = await svc.keptUsage();
  assert.deepEqual([at, usage.limits.map((l) => [l.kind, l.percent])], [kept.fetchedAtMs, [['session', 56], ['weekly_all', 21]]]);
  await write({ oauthAccount: { emailAddress: 'claude-work@example.test', accountUuid: 'u-2' }, cachedUsageUtilization: kept });
  assert.equal(await svc.keptUsage(), null, 'read for the account before');
  await write({ oauthAccount: { emailAddress: 'other@example.test', accountUuid: 'u-1' }, cachedUsageUtilization: kept });
  assert.equal(await svc.keptUsage(), null, 'another account than the CLI says');
});

test('usageOfEvent reads the two windows a reply names', () => {
  const { limits } = usageOfEvent({ status: 'allowed_warning', resetsAt: 1798297800, rateLimitType: 'five_hour', utilization: 0.9,
    unifiedWindows: { five_hour: { utilization: 0.91, resetsAt: 1798297800, status: 'allowed_warning' }, seven_day: { utilization: 0.234, resetsAt: 1798448400, status: 'allowed' } } });
  assert.deepEqual(limits.map((l) => [l.kind, l.percent, l.severity, l.resetsAt, l.windowMins]), [
    ['session', 91, 'warning', '2026-12-26T15:10:00.000Z', 300], ['weekly_all', 23, 'normal', '2026-12-28T09:00:00.000Z', 10080],
  ]);
  for (const nothing of [undefined, {}, { status: 'allowed' }, { rateLimitType: 'overage', status: 'allowed' }]) assert.deepEqual(usageOfEvent(nothing).limits, []);
  assert.equal(normalizeUsage({ rate_limits_available: false }).available, false);
});

/* ---------- with the real server and the CLIs as the fakes play them ---------- */

const asked = async (file, what) => (existsSync(file) ? (await readFile(file, 'utf8')).split('\n').filter((l) => l.startsWith(what)).length : 0);

async function server(t, { env = {}, ...cfg } = {}) {
  const dirs = await makeDirs();
  const log = join(dirs.root, 'claude.log');
  const usage = join(dirs.root, 'claude-usage.json');
  const inHours = (h) => new Date(Date.now() + h * HOUR).toISOString();
  const limits = (session, week) => [
    { kind: 'session', group: 'session', percent: session, resets_at: inHours(2) }, { kind: 'weekly_all', group: 'weekly', percent: week, resets_at: inHours(50) },
  ];
  const say = (value) => writeFile(usage, JSON.stringify(value));
  await say(limits(20, 40));
  const vars = { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_USAGE: usage, ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, join(dirs.root, v)])) };
  Object.assign(process.env, vars);
  const boot = () => startApp(dirs, { durableRuns: false, ...cfg, ...(cfg.geminiDir ? { geminiDir: join(dirs.root, cfg.geminiDir) } : {}) });
  const rig = { dirs, limits, say, asks: (what = 'get_usage') => asked(log, what), inHours };
  rig.ctx = await boot();
  rig.restart = async () => { await rig.ctx.app.close(); rig.ctx = await boot(); };
  t.after(async () => {
    for (const k of Object.keys(vars)) delete process.env[k];
    await rig.ctx.app.close();
    await dirs.cleanup();
  });
  return rig;
}

test('starting, listing models and checking services never ask how much is used', async (t) => {
  const codexLog = 'codex.log';
  const agyLog = 'agy.log';
  const rig = await server(t, { env: { FAKE_CODEX_LOG: codexLog, FAKE_AGY_LOG: agyLog }, codexBin: process.execPath, codexPrefixArgs: fake('codex'), geminiBin: process.execPath, geminiPrefixArgs: fake('gemini'), geminiDir: 'agy' });
  const c = await client(rig.ctx);
  await until(async () => (await c.api('GET', '/api/models')).runtimes.length === 3, 'three services');
  for (const id of ['codex', 'gemini']) await c.api('POST', `/api/providers/${id}/check`, { force: true });
  await c.api('GET', '/api/commands');
  await c.api('GET', '/api/claude-accounts');
  await c.api('POST', '/api/models/refresh', {});
  const none = async (n, what) => assert.deepEqual([await rig.asks(), await asked(join(rig.dirs.root, codexLog), 'rateLimits'), await asked(join(rig.dirs.root, agyLog), 'usage')], [n, n, n], what);
  await none(0, 'nobody looked');
  assert.ok(await rig.asks('initialize') > 0);
  // The list of services on two devices, the page of each service on both: one question per account.
  const looks = await Promise.all([c.api('POST', '/api/account/look', {}), c.api('POST', '/api/account/look', {})]);
  assert.deepEqual(looks.map((l) => typeof l.glances), ['object', 'object']);
  for (const id of ['claude', 'codex', 'gemini', 'claude', 'codex', 'gemini']) await c.api('GET', `/api/account?runtime=${id}&wait=1`);
  await none(1, 'two devices');
  await rig.restart();
  const again = await client(rig.ctx);
  for (const id of ['claude', 'codex', 'gemini']) {
    const { usage, fetchedAt } = await again.api('GET', `/api/account?runtime=${id}`);
    assert.ok(usage.available && fetchedAt, `${id} is still known after a restart`);
  }
  await none(1, 'after a restart');
});

test('a refused read says so and keeps the last numbers; without any there are none to show', async (t) => {
  const rig = await server(t);
  let c = await client(rig.ctx);
  const account = (query = '') => c.api('GET', `/api/account?runtime=claude${query}`);
  await rig.say(null);
  const none = (await account()).usage;
  assert.deepEqual([none.available, none.failed, none.stale, none.limits.length], [false, true, false, 0]);
  assert.ok(Date.parse(none.retryAt) > Date.now());
  await account('&refresh=1');
  assert.equal(await rig.asks(), 1, 'refused: not again, by hand either');

  // Somebody signs in elsewhere, or time goes by: numbers, and then a refusal again.
  rig.ctx.app.planUsage.expire('claude');
  await rig.say(rig.limits(83, 23));
  const good = await account();
  assert.deepEqual(good.usage.limits.map((l) => l.percent), [83, 23]);
  await rig.say(null);
  rig.ctx.app.planUsage.now = () => Date.now() + 16 * MIN;
  const bad = await account('&wait=1');
  assert.deepEqual([bad.usage.failed, bad.usage.stale, bad.usage.available, bad.fetchedAt, bad.usage.limits.map((l) => l.percent)], [true, true, true, good.fetchedAt, [83, 23]]);
  assert.equal(bad.account.email, 'owner@example.test');
  await rig.restart();
  c = await client(rig.ctx);
  const kept = await account();
  assert.deepEqual([kept.usage.failed, kept.usage.stale, kept.fetchedAt], [true, true, good.fetchedAt]);
  assert.equal(await rig.asks(), 3);
});

test('a reply brings its own numbers to every page, and warns; nothing is asked', async (t) => {
  const rig = await server(t, { env: { FAKE_CLAUDE_RATE: 'rate.json' }, codexBin: process.execPath, codexPrefixArgs: fake('codex') });
  const { app, port } = rig.ctx;
  const sec = (h) => Math.floor((Date.now() + h * HOUR) / 1000);
  await writeFile(join(rig.dirs.root, 'rate.json'), JSON.stringify({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: sec(2),
    unifiedWindows: { five_hour: { utilization: 0.88, resetsAt: sec(2), status: 'allowed' }, seven_day: { utilization: 0.3, resetsAt: sec(50), status: 'allowed' } } }));
  await mkdir(join(rig.dirs.root, 'codex'), { recursive: true });
  await writeFile(join(rig.dirs.root, 'codex', 'fake-codex-updated.json'), JSON.stringify({ limitId: 'codex',
    primary: { usedPercent: 97, windowDurationMins: 300, resetsAt: sec(1) }, secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: sec(70) } }));
  const c = await client(rig.ctx);
  const events = [];
  const http = await import('node:http');
  const stream = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}`, Cookie: c.cookie } }, (res) => {
    let buf = '';
    res.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
        const [, name, data] = /^event: (\w+)\ndata: (.*)$/s.exec(buf.slice(0, i)) || [];
        if (name === 'usage') events.push(JSON.parse(data).glances);
        buf = buf.slice(i + 2);
      }
    });
  });
  stream.on('error', () => {});
  t.after(() => stream.destroy());
  await until(() => events.length, 'the page is told what is known when it connects');
  assert.deepEqual(events[0], {});
  for (const runtime of ['claude', 'codex']) {
    const { id, run } = await c.start('hello', { runtime });
    await c.follow(id, run.id);
  }
  const last = await until(() => (events.at(-1).codex ? events.at(-1) : null), 'both told');
  assert.deepEqual([last.claude.windows.map((w) => w.percent), last.codex.windows.map((w) => w.percent), last.codex.failed], [[88, 30], [97, 12], false]);
  const warned = () => app.notifications.list().items.filter((n) => n.kind === 'quota_warning');
  assert.deepEqual(warned().map((n) => [n.title, n.severity]).sort(), [['Claude 5 小时额度已用 88%', 'normal'], ['Codex · ChatGPT 主额度已用 97%', 'high']]);
  assert.deepEqual(warned().map((n) => n.open).sort(), ['~usage/claude', '~usage/codex']);
  assert.equal(await rig.asks(), 0);
  await c.api('GET', '/api/commands?runtime=claude'); // from here on it is known who is signed in
  // The page shows them at once; reset cards and the like no reply names, so it reads those once.
  const { usage } = await c.api('GET', '/api/account?runtime=claude');
  assert.deepEqual([usage.limits.map((l) => l.percent), usage.reading], [[88, 30], true]);
  const whole = (await c.api('GET', '/api/account?runtime=claude&wait=1')).usage;
  assert.deepEqual([whole.limits.map((l) => l.percent), whole.reading, whole.extraUsage.enabled, await rig.asks()], [[20, 40], false, false, 1]);
  assert.equal((await request(port, 'POST', '/api/account/look', { body: {} })).status, 401);
});

test('a day with no page open and no reply: every timer of the server runs, and nobody is asked', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.now() });
  const rig = await server(t, { env: { FAKE_CODEX_LOG: 'codex.log', FAKE_AGY_LOG: 'agy.log' }, autoCheckServices: true, cliAutoUpdate: false,
    codexBin: process.execPath, codexPrefixArgs: fake('codex'), geminiBin: process.execPath, geminiPrefixArgs: fake('gemini'), geminiDir: 'agy' });
  const step = 5 * MIN;
  for (let at = 0; at < 24 * HOUR; at += step) {
    t.mock.timers.tick(step);
    for (let i = 0; i < 3; i += 1) await new Promise((r) => { setImmediate(r); });
  }
  const count = async () => [await rig.asks(), await asked(join(rig.dirs.root, 'codex.log'), 'rateLimits'), await asked(join(rig.dirs.root, 'agy.log'), 'usage')];
  assert.deepEqual(await count(), [0, 0, 0]);
  t.mock.timers.reset();
  for (const id of ['claude', 'codex', 'gemini']) await rig.ctx.app.planUsage.read(id, { trigger: 'page' });
  assert.deepEqual(await count(), [1, 1, 1], 'the counters do count');
});
