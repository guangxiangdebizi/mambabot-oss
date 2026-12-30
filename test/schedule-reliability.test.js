import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { wireTaskNotices } from '../src/run-hooks.js';
import { leftoverOutcome } from '../src/run-recovery.js';
import { attachRunWatchdog } from '../src/run-watchdog.js';
import { TaskScheduler, describeCron, nextRun } from '../src/schedule.js';
import { makeDirs } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };
const MIN = 60_000;
const base = { prompt: 'x', provider: 'claude', account: null, stallTimeoutSec: 600, notifyMode: 'on_error', target: 'new', projectId: null, enabled: true };
const local = (h, m, day = 25) => new Date(2026, 11, day, h, m);

/** A scheduler that starts at `at` with what an earlier one left on disk. `fire` may be replaced. */
async function restart(dirs, at, { tasks, runs = [], waiting } = {}) {
  await mkdir(dirs.dataDir, { recursive: true });
  if (tasks) await writeFile(join(dirs.dataDir, 'tasks.json'), JSON.stringify({ tasks, ...(waiting ? { waiting } : {}) }));
  if (runs.length) await writeFile(join(dirs.dataDir, 'task-runs.jsonl'), runs.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const clock = { t: at.getTime() };
  const s = new TaskScheduler({ cfg: { dataDir: dirs.dataDir, port: 1 }, log: quiet, now: () => new Date(clock.t) });
  const notes = [];
  const fired = [];
  wireTaskNotices({ scheduler: s, browser: null, store: null, notifications: { dispatch: async (n) => { notes.push(n); } } });
  s.fire = async (t) => { fired.push(t.id); const r = { conversationId: `c-${t.id}`, runId: `r-${t.id}-${fired.length}` }; t.onStarted(r); return r; };
  await s.load();
  s.start();
  s.stop(); // ticks are made by hand here
  return { s, clock, notes, fired };
}

test('a time that passed while the service was down is run on return, once; one too long ago is told', async () => {
  const dirs = await makeDirs();
  try {
    const due = local(19, 50).toISOString();
    const early = local(18, 0).toISOString();
    const tasks = [
      { ...base, id: 'once', name: 'once', scheduleKind: 'once', cron: '', runAt: due, nextRunAt: due },
      { ...base, id: 'daily', name: 'daily', cron: '50 19 * * *', nextRunAt: due },
      { ...base, id: 'started', name: 'started', cron: '50 19 * * *', nextRunAt: due },
      { ...base, id: 'old', name: 'old', scheduleKind: 'once', cron: '', runAt: early, nextRunAt: early },
      { ...base, id: 'off', name: 'off', cron: '50 19 * * *', enabled: false, nextRunAt: null },
    ];
    const runs = [{ runId: 'r0', taskId: 'started', trigger: 'cron', startedAt: local(19, 50).toISOString(), status: 'done' }];
    const { s, clock, notes, fired } = await restart(dirs, local(19, 58), { tasks, runs });
    await s.tick();
    clock.t += MIN;
    await s.tick();
    assert.deepEqual(fired, ['once', 'daily'], 'late, but once each; one that had started is not repeated');
    assert.equal(s.get('once').enabled, false);
    for (const id of ['daily', 'started']) assert.equal(s.get(id).nextRunAt, local(19, 50, 26).toISOString());
    assert.deepEqual([s.get('old').enabled, s.get('old').lastStatus], [false, 'failed']);
    assert.deepEqual(notes.map((n) => [n.kind, n.taskId]), [['task_failed', 'old']]);
    assert.match(notes[0].body, /服务停机，错过了/);
    assert.equal(s.runsFor('old')[0].status, 'error', 'and it is in the history');
    await s.writes;
    const again = await restart(dirs, local(20, 5));
    await again.s.tick();
    assert.deepEqual([again.fired, again.notes], [[], []], 'told once, run once');
  } finally { await dirs.cleanup(); }
});

test('a run cut off by a restart ends in the history, is told, and does not count as a success', async () => {
  const dirs = await makeDirs();
  try {
    const at = local(9, 0).toISOString();
    const run = (id, taskId) => ({ runId: id, taskId, trigger: 'cron', startedAt: at, status: 'running', conversationId: `c-${id}` });
    const tasks = ['cut', 'finished', 'alive'].map((id) => ({ ...base, id, name: id, cron: '0 9 * * *', notifyMode: 'always', lastStatus: 'running', lastConversationId: `c-${id}` }));
    tasks.push({ ...base, id: 'next', name: 'next', scheduleKind: 'after', afterTaskId: 'finished', cron: '' });
    const { s, notes, fired } = await restart(dirs, local(10, 0), { tasks, runs: [run('cut', 'cut'), { ...run('finished', 'finished'), projectId: null, nextIds: ['next'] }, run('alive', 'alive')] });
    const reply = (taskId, status) => ({ messages: [{ role: 'user' }, { role: 'assistant', scheduledTaskId: taskId, status, createdAt: at, parts: [{ type: 'text', text: 'result' }] }] });
    const convs = { 'c-cut': reply('cut', 'interrupted'), 'c-finished': reply('finished', 'done') };
    await s.settleLeftovers((rec) => (rec.runId === 'alive' ? null : leftoverOutcome(convs[rec.conversationId], rec)));
    assert.deepEqual(['cut', 'finished', 'alive'].map((id) => s.runsFor(id)[0].status), ['interrupted', 'done', 'running']);
    assert.deepEqual(notes.map((n) => [n.kind, n.taskId]), [['task_failed', 'cut'], ['task_done', 'finished']]);
    assert.deepEqual([s.get('cut').lastStatus, s.get('alive').lastStatus], ['failed', 'running']);
    assert.equal(s.runLog.statsForTask('cut').failed, 1);
    assert.deepEqual(fired, ['next'], 'what was to follow a finished run still does');
    assert.equal(leftoverOutcome(null, { taskId: 'cut' }).status, 'interrupted', 'a conversation deleted since');
    const said = (createdAt, status) => ({ role: 'assistant', scheduledTaskId: 't', status, createdAt, parts: [] });
    const chat = { messages: [said('2026-12-10', 'interrupted'), said('2026-12-20', 'transferred'), said('2026-12-20T01', 'done'), said('2026-12-24', 'done')] };
    const of = (startedAt) => leftoverOutcome(chat, { taskId: 't', startedAt }).status;
    assert.deepEqual([of('2026-12-10T00:01'), of('2026-12-20T00:01'), of('2026-12-24T00:01')], ['interrupted', 'done', 'done'], 'each run by its own reply, not the latest');
  } finally { await dirs.cleanup(); }
});

test('a handover waits for room like a task whose time has come, across a restart too', async () => {
  const dirs = await makeDirs();
  try {
    const tasks = [{ ...base, id: 'a', name: 'a', cron: '0 9 * * *' }, { ...base, id: 'b', name: 'b', scheduleKind: 'after', afterTaskId: 'a', cron: '' }];
    const first = await restart(dirs, local(8, 0), { tasks });
    const start = first.s.fire;
    const full = async (t) => { if (t.id === 'b') throw Object.assign(new Error('同时进行的回复已达上限'), { retry: true }); return start(t); };
    first.s.fire = full;
    await first.s.runNow('a');
    await first.s.recordRunResult('a', first.s.runsFor('a')[0].runId, { status: 'done', output: 'ok' });
    first.clock.t += MIN;
    await first.s.tick();
    assert.deepEqual([first.notes, first.s.runsFor('b')], [[], []], 'nothing has failed yet');
    await first.s.writes;

    const second = await restart(dirs, local(8, 5));
    await second.s.tick();
    assert.deepEqual(second.fired, ['b'], 'there is room now');
    await second.s.writes;
    assert.equal(JSON.parse(await readFile(join(dirs.dataDir, 'tasks.json'), 'utf8')).waiting, undefined);

    second.s.waiting.push({ id: 'b', upstream: { id: 'a' }, since: second.clock.t });
    second.s.fire = full;
    second.clock.t += 31 * MIN;
    await second.s.tick();
    assert.deepEqual(second.notes.map((n) => n.taskId), ['b'], 'given up after half an hour, and told');
    await second.s.tick();
    assert.equal(second.notes.length, 1);
  } finally { await dirs.cleanup(); }
});

test('silence counts as stuck only when it is the turn of the AI', () => {
  const run = (msg) => attachRunWatchdog({ stop() {} }, { approvals: new Map(), conv: { id: 'c' }, msg: { parts: [], ...msg } }, { timeoutSec: 3600, stallTimeoutSec: 600 }).watchdog;
  const tool = (state) => ({ type: 'tool', state });
  const paused = (msg) => { const wd = run(msg); try { return wd.isPaused(); } finally { wd.dispose(); } };
  assert.equal(paused({ background: 1 }), true, 'its own background command');
  assert.equal(paused({ parts: [{ type: 'text' }, tool('running'), tool('done')] }), true, 'one of several tools at once');
  assert.equal(paused({ parts: [tool('done')] }), false);
  assert.equal(paused({ parts: [tool('running'), { type: 'text' }] }), false, 'it went on without that tool');
  assert.equal(paused({}), false);
});

test('a schedule says when it really runs', () => {
  const times = (cron, n) => { let d = local(22, 38, 14); return Array.from({ length: n }, () => { d = nextRun(cron, d); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; }); };
  assert.deepEqual(times('*/45 * * * *', 4), ['22:45', '23:00', '23:45', '0:00']);
  assert.equal(describeCron('*/45 * * * *'), '每小时第 0、45 分');
  assert.equal(describeCron('*/30 * * * *'), '每 30 分钟');
  assert.equal(describeCron('0 */5 * * *'), '每天 0、5、10、15、20 点（第 0 分）');
  assert.equal(describeCron('0 */6 * * *'), '每 6 小时（第 0 分）');
});

test('one request to create makes one task, however often it is asked for', async () => {
  const dirs = await makeDirs();
  try {
    const { s } = await restart(dirs, local(9, 0), { tasks: [] });
    const body = { name: '每日检查', prompt: '清点', cron: '0 9 * * *', permissionMode: 'manual', clientId: 'form-0001' };
    const [a, b] = await Promise.all([s.create(body), s.create({ ...body })]);
    assert.equal(a.id, b.id, 'asked twice at once');
    assert.equal(s.list().length, 1);
    assert.equal('creation' in s.list()[0], false, 'the page is not told the key');

    const later = (await restart(dirs, local(9, 5))).s;
    assert.equal((await later.create({ ...body })).id, a.id, 'after a restart');
    await assert.rejects(later.create({ ...body, permissionMode: 'bypass' }), /已创建任务/, 'other words under the same key are no retry');
    assert.notEqual((await later.create({ ...body, clientId: 'form-0002' })).id, a.id, 'a copy made on purpose');
    const { clientId, ...old } = body;
    await later.create(old);
    await later.create(old);
    assert.equal(later.list().length, 4, 'a page that sends no key works as before');
    assert.equal(clientId, 'form-0001');
  } finally { await dirs.cleanup(); }
});

test('a task whose first save failed is saved by the retry', async () => {
  const dirs = await makeDirs();
  try {
    const { s } = await restart(dirs, local(9, 0), { tasks: [] });
    const save = s.save;
    s.save = async () => { throw new Error('disk full'); };
    const body = { name: '日报', prompt: '写', cron: '0 9 * * *', clientId: 'form-0003' };
    await assert.rejects(s.create(body), /disk full/);
    await assert.rejects(s.create(body), /disk full/, 'not called done while it is not on disk');
    s.save = save;
    await s.create(body);
    assert.deepEqual((await restart(dirs, local(9, 5))).s.list().map((t) => t.name), ['日报']);
  } finally { await dirs.cleanup(); }
});
