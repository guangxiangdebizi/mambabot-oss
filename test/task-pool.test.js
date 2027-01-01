import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlanUsage } from '../src/plan-usage.js';
import { codexUsage } from '../src/codex-resets.js';
import { TaskPool, safeToContinue } from '../src/task-pool.js';
import { checkAccountPool } from '../src/task-pool-config.js';
import { taskBudgetKey } from '../src/task-budget.js';
import { parseRuntime } from '../src/runtimes.js';
import { writeJsonAtomic } from '../src/fsutil.js';
import { startApp, makeDirs, until } from './helpers.js';

const now = Date.UTC(2027, 0, 1);
const window = (windowMins, percent) => ({
  name: String(windowMins), windowMins, percent, resetsAt: new Date(now + windowMins * 60000).toISOString(),
});
const usage = (a, b) => ({ limits: [window(300, a), window(10080, b)] });

test('quota reads use the Codex plan rather than whichever feature comes first', () => {
  const feature = { limitId: 'other', primary: { usedPercent: 2 } };
  const codex = { limitId: 'codex', primary: { usedPercent: 100 } };
  const limits = codexUsage({ rateLimits: feature, rateLimitsByLimitId: { feature, codex } }).limits;
  assert.equal(limits[0].percent, 100);
  assert.equal(codexUsage({ rateLimitsByLimitId: { feature } }).available, false);
});

async function fixture(t) {
  const dirs = await makeDirs();
  const ids = ['codex:a', 'codex:b'];
  const task = { id: 'task', provider: 'codex', model: 'example', effort: 'high', updatedAt: 'v1', prompt: 'Report' };
  const services = new Map(ids.map(id => [id, {
    authState: 'ready', who: 'user|' + id, accountId: id.slice(6), chatgptAccountId: id,
    plan: 'team', availability: { state: 'ready' }, readUsage: async () => usage(25, 25),
  }]));
  const rt = {
    serviceOf: id => services.get(id), resolveRuntime: parseRuntime,
    runtimeList: () => ids.map(id => ({ id, name: id })),
  };
  const scheduler = { ...rt, get: () => task, validateModel: value => ({ value, efforts: ['high'] }), runLog: { runs: [], running: () => null } };
  checkAccountPool({ accountPool: ids }, task, null, scheduler);
  const planUsage = new PlanUsage({ dataDir: dirs.dataDir, now: () => now, service: rt.serviceOf, log: { info() {}, warn() {} } });
  const runs = { active: new Map() };
  const pool = new TaskPool({ rt, runs, scheduler, planUsage });
  t.after(async () => { await planUsage.close(); await dirs.cleanup(); });
  const note = (id, a, b, at = now) => planUsage.note(id, usage(a, b), { at, whole: true });
  note(ids[0], 5, 5);
  note(ids[1], 15, 15);
  const pick = (start = c => c.id, tried = []) => pool.dispatch({ ...task }, tried, start);
  return { pool, task, services, scheduler, runs, planUsage, a: ids[0], b: ids[1], pick, note };
}

test('both budgets matter: do not choose the most idle if even one window is short', async t => {
  const { a, b, scheduler, task, pick, note } = await fixture(t);
  note(a, 0, 100);
  assert.equal(await pick(), b);
  note(a, 100, 0);
  assert.equal(await pick(), b);
  note(a, 56, 10);
  note(b, 10, 57);
  assert.equal(await pick(), a);
  scheduler.runLog.runs.push({
    status: 'done', taskId: task.id, model: task.model, effort: task.effort, budgetKey: taskBudgetKey(task),
    tokens: 310, budget: { plan: 'team', windows: [{ windowMins: 300, percent: 45 }, { windowMins: 10080, percent: 10 }] },
  });
  assert.equal(await pick(), b);
  note(b, 10, 91);
  await assert.rejects(pick(), /P90/);
  task.prompt = 'A different job';
  assert.equal(await pick(), a, 'discard the old projection after a prompt edit');
});

test('reservations cover concurrent startups, not only active turns, and release on failure', async t => {
  const { a, b, pick, runs, pool } = await fixture(t);
  const entered = Promise.withResolvers();
  const launch = Promise.withResolvers();
  const first = pick(c => { entered.resolve(c.id); return launch.promise; });
  assert.equal(await entered.promise, a);
  assert.equal(await pick(), b);
  runs.active.set('chat', { msg: { requested: parseRuntime(b) } });
  await assert.rejects(pick(), { retry: true });
  launch.reject(new Error('project access denied'));
  await assert.rejects(first, /access denied/);
  assert.equal(pool.pending.size, 0);
  assert.equal(await pick(), a);
});

test('reject a new exhausted reading before launch; no failover on task edit or uncertain start', async t => {
  const { pick, note, a, b, task } = await fixture(t);
  const calls = [];
  assert.equal(await pick((c, { guard }) => {
    calls.push(c.id);
    note(a, 10, 100);
    guard({ ...c.rt, model: c.model, effort: c.effort });
    return c.id;
  }), b);
  assert.deepEqual(calls, [a, b]);
  note(a, 0, 0);
  await assert.rejects(pick((c, { guard }) => {
    task.updatedAt = 'v2';
    guard({ ...c.rt, model: c.model, effort: c.effort });
  }), /已变化/);
  const launched = [];
  await assert.rejects(pick((c, { note }) => {
    launched.push(c.id);
    note('pending');
    throw Object.assign(new Error('uncertain'), { extra: { unavailable: true } });
  }), /uncertain/);
  assert.deepEqual(launched, [a]);
});

test('a stale weekly reading is refreshed despite a newer partial event, with 429 backoff', async t => {
  const { pick, a, b, planUsage, services, note } = await fixture(t);
  planUsage.expire(a);
  let calls = 0;
  services.get(a).readUsage = async () => { calls++; return usage(2, 100); };
  note(a, 0, 0, now - planUsage.everyMs * 2);
  planUsage.note(a, { limits: [window(300, 1)] });
  assert.equal(await pick(), b);
  assert.equal(calls, 1);
  planUsage.expire(a);
  services.get(a).readUsage = async () => { calls++; throw Object.assign(new Error('429'), { refused: true }); };
  assert.equal(await pick(), b);
  assert.equal(await pick(), b);
  assert.equal(calls, 2);
});

test('a quota rejection invalidates apparently free readings; active users spoil a sample', async t => {
  const { pool, pick, a, b, runs, planUsage } = await fixture(t);
  const msg = { requested: parseRuntime(a), parts: [{ type: 'notice', accountPool: true }] };
  const run = { msg };
  runs.active.set('pooled', run);
  pool.observeStart(run);
  assert.equal(run.poolSample.exclusive, true);
  pool.observeStart({ msg: { requested: parseRuntime(a) } });
  assert.equal(run.poolSample.exclusive, false);
  runs.active.clear();
  pool.refuse(run);
  assert.equal(await pick(), b);
  planUsage.now = () => now + 1000;
  planUsage.note(a, usage(1, 1));
  assert.equal(await pick(), a);
});

test('never reissue a cancelled job, a write, an opaque item or an operation lacking a receipt', () => {
  const ok = (parts = [], extra = {}, more = {}) => safeToContinue({ msg: { parts, ...extra }, ...more });
  assert.ok(ok([{ type: 'notice' }, { type: 'tool', name: 'webSearch', state: 'done' }, { type: 'text' }]));
  assert.ok(!ok([], {}, { stopRequested: true }));
  assert.ok(!ok([], { poolUnsafe: true }));
  assert.ok(!ok([{ type: 'tool', name: 'commandExecution', state: 'done' }]));
  assert.ok(!ok([{ type: 'tool', name: 'mcpToolCall', state: 'running' }]));
  assert.ok(!ok([{ type: 'followup' }]));
});

test('a real scheduler learns a two-window budget and uses it on the next invocation', async t => {
  const dirs = await makeDirs();
  const home = join(dirs.root, 'codex');
  const ids = ['codex'];
  const sec = Math.floor(Date.now() / 1000);
  const limits = (a, b) => ({
    primary: { usedPercent: a, windowDurationMins: 300, resetsAt: sec + 7200 },
    secondary: { usedPercent: b, windowDurationMins: 10080, resetsAt: sec + 300000 },
  });
  for (const [i, dir] of [home, join(home + '-profiles', 'p-b')].entries()) {
    await mkdir(dir, { recursive: true });
    await writeJsonAtomic(join(dir, 'auth.json'), { email: 'user@example.test', plan: 'team', account_id: 'team' + i });
    await writeJsonAtomic(join(dir, 'fake-reset.json'), { rateLimits: i ? limits(15, 15) : limits(5, 5) });
    if (i) ids[i] = 'codex:' + dir;
  }
  await writeJsonAtomic(join(home, 'fake-codex-updated.json'), limits(50, 15));
  const cli = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
  const { app } = await startApp(dirs, { codexHome: home, codexBin: process.execPath, codexPrefixArgs: [cli], codexEmail: '' });
  t.after(async () => { await app.close(); await dirs.cleanup(); });
  const { scheduler } = app;
  await until(() => ids.every(id => scheduler.hasModels(id)), 'model list');
  const job = await scheduler.create({ name: 'History', prompt: 'Report', enabled: false, cron: '0 3 * * *',
    runtime: 'codex', model: 'codex-test', effort: 'high', accountPool: ids });
  const launch = async () => {
    await scheduler.runNow(job.id);
    await until(() => job.lastStatus === 'done', 'job settles');
    return scheduler.runsFor(job.id)[0];
  };
  const first = await launch();
  assert.equal(first.poolRuntime, ids[0]);
  assert.deepEqual(first.budget.windows, [{ windowMins: 300, percent: 45 }, { windowMins: 10080, percent: 10 }]);
  // Keep the second readings in the same live windows as the fake CLI, not
  // the fixed epoch used by the clock-controlled unit tests above.
  app.planUsage.note(ids[0], codexUsage({ rateLimits: limits(56, 10) }), { whole: true });
  app.planUsage.note(ids[1], codexUsage({ rateLimits: limits(10, 57) }), { whole: true });
  const next = await launch();
  assert.equal(next.poolRuntime, ids[1]);
  assert.match(next.poolDecision, /45%.*10%.*405 tokens/);
  assert.equal(scheduler.runsFor(job.id).length, 2);
});
