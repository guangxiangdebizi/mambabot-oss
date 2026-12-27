import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LimitRerun } from '../src/limit-rerun.js';
import { wireTaskNotices } from '../src/run-hooks.js';
import { TaskScheduler } from '../src/schedule.js';
import { makeDirs, until } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };
const local = (h, m, day = 24) => new Date(2026, 11, day, h, m);
const REFUSAL = "You've hit your 5-hour limit · resets 9pm (Asia/Shanghai)";
const base = { prompt: '发日报', provider: 'claude', account: null, stallTimeoutSec: 600, notifyMode: 'on_error', target: 'new', projectId: null, enabled: true };
const daily = (extra = {}) => ({ ...base, id: 'a', name: '日报', cron: '30 20 * * *', nextRunAt: local(20, 30).toISOString(), ...extra });

/** Plan usage: how much of the 5 hours and of the week is used, and when the 5 hours reset. */
const plan = (session, week = 40, resetsAt = local(21, 0)) => ({ limits: [
  { kind: 'session', percent: session, windowMins: 300, resetsAt: resetsAt.toISOString() },
  { kind: 'weekly_all', percent: week, windowMins: 10080, resetsAt: local(9, 0, 28).toISOString() },
] });

/** A scheduler at `at` with what an earlier one left on disk, whose replies and usage the test decides. */
async function world(dirs, at, { tasks = null, usage = plan(100), chats = new Map(), clock = { t: at.getTime() } } = {}) {
  await mkdir(dirs.dataDir, { recursive: true });
  if (tasks) await writeFile(join(dirs.dataDir, 'tasks.json'), JSON.stringify({ tasks }));
  const s = new TaskScheduler({ cfg: { dataDir: dirs.dataDir, port: 1 }, log: quiet, now: () => new Date(clock.t) });
  const w = { s, clock, chats, usage, reads: 0, notes: [], fired: [], again: [], refuse: null, lifted: [] };
  wireTaskNotices({ scheduler: s, browser: null, store: null, notifications: { dispatch: async (n) => { w.notes.push([n.kind, n.severity, n.body]); } } });
  let n = 0;
  s.fire = async (task) => {
    if (w.refuse) throw w.refuse;
    const id = `${task.id}-${at.getTime()}-${n += 1}`;
    w.fired.push([task.id, task.prompt]);
    const started = { conversationId: `c-${id}`, runId: `r-${id}` };
    chats.set(started.conversationId, { id: started.conversationId, projectId: null, leafId: `m-${id}`, messages: [
      { id: `u-${id}`, role: 'user', parentId: null, parts: [{ type: 'text', text: task.prompt }] },
      {
        id: `m-${id}`, role: 'assistant', parentId: `u-${id}`, status: 'error', error: REFUSAL, requested: { provider: 'claude', model: 'opus', effort: 'high' },
        parts: [{ type: 'tool', name: 'Bash', detail: 'send-report --to team', state: 'done' }, { type: 'text', text: '已发送' }, { type: 'text', text: REFUSAL }],
      },
    ] });
    task.onStarted(started);
    return started;
  };
  s.reruns = new LimitRerun({
    scheduler: s, lookAgainMs: 1, store: { get: (id) => chats.get(id) || null }, runs: { isRunning: () => Boolean(w.busyChat) },
    chats: { answerAgain: async (conv, body, _client, extra) => {
      if (w.refuse) throw w.refuse;
      w.again.push({ conv: conv.id, body, extra });
      extra.onStarted(`again-${w.again.length}`);
    } },
    readUsage: async () => { w.reads += 1; if (w.usage instanceof Error) throw w.usage; return w.usage; },
    limitOver: async (id) => { w.lifted.push(id); },
  });
  await s.load();
  s.start();
  s.stop(); // ticks are made by hand here
  w.at = async (h, m, day) => { clock.t = local(h, m, day).getTime(); await s.tick(); await w.calm(); };
  /** Until nothing more happens by itself: the usage has been read, a second run has begun. */
  w.calm = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => { setTimeout(r, 3); }); await s.save(); };
  w.end = async (result, taskId = 'a') => {
    const rec = s.runLog.runs.findLast((r) => r.taskId === taskId && r.status === 'running');
    const replyId = chats.get(rec.conversationId)?.leafId;
    await s.recordRunResult(taskId, rec.runId, { replyId, output: '', ...result });
    await w.calm();
    return rec;
  };
  w.hitLimit = (taskId) => w.end({ status: 'error', error: REFUSAL, limit: { runtime: 'claude', model: 'claude-opus-5-6' } }, taskId);
  w.history = (id = 'a') => s.runsFor(id).map((r) => [r.trigger, r.status, ...(r.note ? [r.note] : [])]);
  return w;
}

const each = (cases, run) => Promise.all(cases.map(async (c) => {
  const dirs = await makeDirs();
  try { await run(dirs, ...c); } finally { await dirs.cleanup(); }
}));

test('a run stopped by a limit goes on after the reset, knowing what is done, and then hands over as usual', () => each([[]], async (dirs) => {
  const child = { ...base, id: 'b', name: '归档', cron: '', scheduleKind: 'after', afterTaskId: 'a', nextRunAt: null };
  const w = await world(dirs, local(20, 30), { tasks: [daily({ permissionMode: 'acceptEdits', timeoutSec: 900 }), child] });
  await w.s.tick();
  const first = await w.hitLimit();
  assert.deepEqual(w.notes, [['task_rerun', 'normal', '额度 21:00 重置，21:02 会再跑一次。']]);
  assert.deepEqual(w.history(), [['cron', 'error', '额度 21:00 重置，21:02 会再跑一次']]);
  assert.equal(w.s.runsFor('a')[0].error, REFUSAL, 'kept as what it was');
  const shown = w.s.list().find((t) => t.id === 'a');
  assert.deepEqual([shown.lastStatus, shown.rerun.text, shown.reruns], ['failed', '额度 21:00 重置，21:02 会再跑一次', undefined]);

  await w.at(21, 1);
  assert.equal(w.again.length, 0, 'not before its time');
  await w.at(21, 2);
  const [{ conv, body, extra }] = w.again;
  assert.equal(conv, first.conversationId, 'the same conversation');
  assert.deepEqual([body.userMessageId, body.runtime, body.model, body.effort], [w.chats.get(conv).messages[0].id, 'claude', 'opus', 'high']);
  assert.deepEqual([extra.scheduledTaskId, extra.permissionModeOverride, extra.timeoutSec, extra.expectedLeaf], ['a', 'acceptEdits', 900, first.replyId]);
  assert.match(extra.continuation, /send-report --to team：成功/);
  assert.match(extra.continuation, /已发送[\s\S]*不要重复/);
  assert.doesNotMatch(extra.continuation, /hit your/, 'the refusal is not part of the work');
  assert.equal(extra.lead.resumed.previous, first.replyId);
  assert.deepEqual(w.lifted, ['claude']);
  assert.deepEqual(w.history(), [['rerun', 'running'], ['cron', 'error', '额度 21:00 重置，21:02 已再跑一次']]);
  assert.equal(w.s.list()[0].rerun, undefined);

  await w.end({ status: 'done', output: '日报' });
  assert.equal(w.s.get('a').lastStatus, 'done');
  assert.deepEqual(w.fired.map(([id]) => id), ['a', 'b'], 'the next task got its turn');
  assert.equal(w.s.runsFor('a')[0].rerunOf, first.runId);
  await w.at(21, 30);
  assert.deepEqual([w.again.length, w.notes.length], [1, 1], 'once, and one notice');
}));

test('told at once, without another try, when waiting would be long or there is no telling', () => each([
  ['the week is used up too', plan(100, 100)],
  ['only the week', plan(30, 100)],
  ['nothing is used up as far as the service says', plan(97)],
  ['no usage', null],
  ['the usage cannot be read', new Error('连不上')],
  ['the next regular time comes first', plan(100), { cron: '0 * * * *', nextRunAt: local(20, 0).toISOString() }, local(20, 0)],
  ['it resets the day after', plan(100, 40, local(20, 40, 25))],
], async (dirs, what, usage, extra = {}, at = local(20, 30)) => {
  const w = await world(dirs, at, { tasks: [daily(extra)], usage });
  await w.s.tick();
  await w.hitLimit();
  assert.deepEqual(w.notes, [['task_failed', 'high', REFUSAL]], what);
  assert.equal(w.s.get('a').reruns, undefined, what);
  await w.at(21, 5);
  assert.deepEqual(w.again, [], what);
}));

test('a second failure, whatever it is, is told at once and is the last', () => each([
  [{ status: 'error', error: REFUSAL, limit: { runtime: 'claude', model: 'claude-opus-5-6' } }],
  [{ status: 'timeout', error: '连续 10 分钟没有输出' }],
], async (dirs, result) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily()] });
  await w.s.tick();
  await w.hitLimit();
  await w.at(21, 2);
  await w.end(result);
  assert.deepEqual(w.notes.slice(1), [['task_failed', 'high', result.error]]);
  await w.at(21, 40);
  assert.equal(w.again.length, 1);
  assert.deepEqual(w.history().map((r) => r[0]), ['rerun', 'cron']);
}));

test('what the owner does in the meantime comes first; the history says why it did not run again', () => each([
  ['任务已修改', (w) => w.s.update('a', { prompt: '写周报' })],
  ['任务已停用', (w) => w.s.update('a', { enabled: false })],
  ['已取消', (w) => w.s.update('a', { rerun: null })],
  ['已经手动运行', (w) => w.s.runNow('a')],
  ['对话里已经继续了', (w, { conversationId }) => { w.chats.get(conversationId).leafId = 'next'; }],
  ['对话已删除', (w, { conversationId }) => { w.chats.delete(conversationId); }],
  ['对话已移到别的工作空间', (w, { conversationId }) => { w.chats.get(conversationId).projectId = 'p'; }],
], async (dirs, why, act) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily()] });
  await w.s.tick();
  const rec = await w.hitLimit();
  await act(w, rec);
  await w.at(21, 5);
  assert.deepEqual(w.again, [], why);
  assert.equal(w.s.runsFor('a').find((r) => r.runId === rec.runId).note, `额度 21:00 重置，没有再跑：${why}`);
  assert.equal(w.s.list()[0].rerun, undefined);
  assert.equal(w.notes.length, 1, 'nothing more to tell');
}));

test('a task changed before its run hits a limit does not schedule that old run', () => each([
  [{ enabled: false }], [{ prompt: '改成周报' }], [{ rerun: null }],
], async (dirs, changes) => {
  const at = local(20, 30);
  const w = await world(dirs, at, { tasks: [daily({ updatedAt: at.toISOString() })] });
  await w.s.tick();
  const { updatedAt } = w.s.get('a');
  await w.s.update('a', { ...changes, ifUpdatedAt: updatedAt });
  await w.hitLimit();
  assert.equal(w.s.get('a').reruns, undefined);
  assert.deepEqual(w.notes, [['task_failed', 'high', REFUSAL]]);
  assert.equal(w.reads, 0);
  await w.at(21, 2);
  assert.deepEqual(w.again, []);
}));

test('a new run after an edit, and an automatically disabled one-off task, keep their retry', () => each([
  [daily()], [daily({ scheduleKind: 'once', runAt: local(20, 30).toISOString(), cron: '' })],
], async (dirs, task) => {
  const w = await world(dirs, local(20, 29), { tasks: [task] });
  await w.s.update('a', { name: '新任务' });
  await w.at(20, 30);
  if (task.scheduleKind === 'once') assert.equal(w.s.get('a').enabled, false);
  await w.hitLimit();
  await w.at(21, 2);
  assert.equal(w.again.length, 1);
}));

test('regular runs and chat changes win even while a remote service refresh is pending', () => each([
  ['已到下一次执行的时间', (w) => { w.clock.t = local(21, 3).getTime(); }],
  ['对话里已经继续了', (w, rec) => { w.chats.get(rec.conversationId).leafId = 'next'; }],
  ['对话已删除', (w, rec) => { w.chats.delete(rec.conversationId); }],
], async (dirs, why, change) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily({ cron: '30 20 * * *' })] });
  await w.s.tick();
  const rec = await w.hitLimit();
  w.s.get('a').nextRunAt = local(21, 3).toISOString();
  w.s.reruns.limitOver = async () => { change(w, rec); };
  await w.at(21, 2);
  assert.equal(w.again.length, 0, why);
  assert.deepEqual(w.history(), [['cron', 'error', '额度 21:00 重置，没有再跑：' + why]]);
  assert.equal(w.s.get('a').reruns, undefined);
  assert.equal(w.notes.length, 1);
}));

test('a newer manual or regular run supersedes a late failure, but a handover has its own input', () => each([
  ['manual', false], ['cron', false], ['after', true],
], async (dirs, trigger, retry) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily()] });
  await w.s.tick();
  const first = w.s.runLog.runs[0];
  await w.s.execute(w.s.get('a'), { trigger });
  await w.end({ status: 'done' }); // newer run settles first
  await w.hitLimit();
  await w.at(21, 2);
  assert.deepEqual(w.again.map(x => x.conv), retry ? [first.conversationId] : [], trigger);
}));

test('an edit made during a run still cancels its retry across a restart', () => each([[]], async (dirs) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily()] });
  await w.s.tick();
  await w.s.update('a', { prompt: '新日报' });
  await w.s.runLog.writeChain;
  const next = await world(dirs, local(20, 40), { chats: w.chats });
  await next.hitLimit();
  await next.at(21, 2);
  assert.deepEqual(next.again, []);
  assert.deepEqual(next.notes, [['task_failed', 'high', REFUSAL]]);
}));

test('a task that was edited while the usage was being read still tells its failure; a deleted one does not', () => each([
  [(w) => w.s.update('a', { prompt: 'y' }), [['task_failed', 'high', REFUSAL]]], [(w) => w.s.remove('a'), []],
], async (dirs, act, told) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily()] });
  let answer;
  w.s.reruns.readUsage = () => new Promise((r) => { answer = r; });
  await w.s.tick();
  await w.hitLimit();
  await act(w);
  answer(plan(100));
  await w.calm();
  assert.deepEqual(w.notes, told);
}));

test('the regular time takes over from a second run that found no room', () => each([[]], async (dirs) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily({ cron: '30 20,21 * * *' })] });
  await w.s.tick();
  await w.hitLimit();
  w.refuse = Object.assign(new Error('同时进行的回复已达上限'), { status: 429 });
  await w.at(21, 2);
  await w.at(21, 20);
  assert.deepEqual([w.notes.length, w.history().length], [1, 1], 'waits, as a task whose time has come does');
  w.refuse = null;
  await w.at(21, 30);
  assert.deepEqual([w.again.length, w.fired.length], [0, 2]);
  assert.deepEqual(w.history(), [['cron', 'running'], ['cron', 'error', '额度 21:00 重置，没有再跑：已到下一次执行的时间']]);
}));

test('a second run that finds no room for half an hour is told', () => each([[]], async (dirs) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily()] });
  await w.s.tick();
  await w.hitLimit();
  w.refuse = Object.assign(new Error('同时进行的回复已达上限'), { status: 429 });
  await w.at(21, 2);
  w.refuse = null;
  w.busyChat = true;
  w.s.reruns.chats.answerAgain = async () => { throw Object.assign(new Error('这个对话正在回复中'), { status: 409 }); };
  await w.at(21, 20);
  assert.equal(w.notes.length, 1);
  await w.at(21, 33);
  assert.deepEqual(w.notes.slice(1), [['task_failed', 'high', '这个对话正在回复中']]);
  assert.deepEqual(w.history().map((r) => r.slice(0, 2)), [['rerun', 'error'], ['cron', 'error']]);
  await w.at(21, 40);
  assert.equal(w.notes.length, 2);
}));

test('a task refused for a limit runs with the instruction it had; one refused for a limit that is over runs right away', () => each([
  [plan(100), local(21, 2), [['task_rerun', 'normal', '额度 21:00 重置，21:02 会再跑一次。']], '额度 21:00 重置，21:02 已再跑一次'],
  [plan(3), local(20, 31), [], '额度已经恢复，20:30 已再跑一次'],
], async (dirs, usage, at, told, note) => {
  const w = await world(dirs, local(20, 30), { tasks: [daily({ dynamicPrompt: true, prompt: '{{time}} 的日报' })], usage });
  w.refuse = Object.assign(new Error('Codex 额度已用完'), { limit: { runtime: 'codex', model: 'gpt' } });
  w.s.reruns.limitOver = async (id) => { w.lifted.push(id); w.refuse = null; }; // refused only for the mark on the service
  await w.s.tick();
  await w.calm();
  assert.deepEqual(w.notes, told);
  await w.at(at.getHours(), at.getMinutes());
  assert.deepEqual(w.fired, [['a', '20:30 的日报']], 'started as any run, not as a reply that goes on');
  assert.deepEqual(w.lifted, ['codex']);
  assert.deepEqual(w.history(), [['rerun', 'running'], ['cron', 'error', note]]);
}));

test('by hand, a refusal is told right there and nothing is planned', () => each([[]], async (dirs) => {
  const w = await world(dirs, local(10, 0), { tasks: [daily()] });
  w.refuse = Object.assign(new Error('Codex 额度已用完'), { limit: { runtime: 'codex', model: 'gpt' } });
  await assert.rejects(w.s.runNow('a'), /额度已用完/);
  await w.calm();
  assert.deepEqual([w.reads, w.notes, w.s.get('a').reruns], [0, [], undefined]);
}));

test('a restart changes nothing: before the reset is known, before the time, and after the second run began', () => each([[]], async (dirs) => {
  const { chats, ...one } = await world(dirs, local(20, 30), { tasks: [daily()] });
  one.s.reruns.readUsage = () => new Promise(() => {}); // the service goes down while this is asked
  await one.s.tick();
  await one.hitLimit();
  assert.deepEqual(one.notes, []);

  const two = await world(dirs, local(20, 40), { chats });
  await two.calm();
  assert.deepEqual(two.notes, [['task_rerun', 'normal', '额度 21:00 重置，21:02 会再跑一次。']]);
  await two.s.writes;
  const before = await readFile(join(dirs.dataDir, 'tasks.json'), 'utf8');

  const three = await world(dirs, local(21, 10), { chats });
  await three.at(21, 10);
  assert.deepEqual([three.again.length, three.notes], [1, []], 'a little late, as any task');
  await three.s.runLog.writeChain;

  // The service went down before the task was saved: the record of the second run is what counts.
  await writeFile(join(dirs.dataDir, 'tasks.json'), before);
  const four = await world(dirs, local(21, 11), { chats });
  await four.at(21, 11);
  assert.deepEqual([four.again.length, four.s.get('a').reruns], [0, undefined]);
}));

test('back too late for the second run: that is told', () => each([[]], async (dirs) => {
  const one = await world(dirs, local(20, 30), { tasks: [daily()] });
  await one.s.tick();
  await one.hitLimit();
  const two = await world(dirs, local(22, 0), { chats: one.chats });
  await two.at(22, 0);
  assert.deepEqual([two.again, two.notes], [[], [['task_failed', 'high', '额度重置时服务停机，错过了再跑的时间']]]);
}));

test('reading the usage holds up no other task, and tasks that fail together ask once', () => each([[]], async (dirs) => {
  const tasks = ['a', 'b', 'c'].map((id) => daily({ id, name: id }));
  tasks.push(daily({ id: 'd', name: 'd', cron: '31 20 * * *', nextRunAt: local(20, 31).toISOString() }));
  const w = await world(dirs, local(20, 30), { tasks });
  let answer;
  w.s.reruns.readUsage = () => { w.reads += 1; return new Promise((r) => { answer = r; }); };
  await w.s.tick();
  for (const id of ['a', 'b', 'c']) await w.hitLimit(id);
  await w.at(20, 31);
  assert.deepEqual(w.fired.map(([id]) => id), ['a', 'b', 'c', 'd']);
  answer(plan(100));
  await until(() => w.notes.length === 3, 'three notices');
  assert.equal(w.reads, 1);
}));

test('the time is told with its date when it is not today', () => each([[]], async (dirs) => {
  const w = await world(dirs, local(23, 0), { tasks: [daily({ cron: '0 23 * * *', nextRunAt: local(23, 0).toISOString() })], usage: plan(100, 40, local(1, 0, 25)) });
  await w.s.tick();
  await w.hitLimit();
  assert.deepEqual(w.notes, [['task_rerun', 'normal', '额度 12月25日 01:00 重置，01:02 会再跑一次。']]);
}));
