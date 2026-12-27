import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TaskScheduler } from '../src/schedule.js';
import { taskNotice } from '../src/task-notice.js';
import { taskView } from '../src/task-view.js';
import { runState, taskState } from '../public/task-status.js';
import { makeDirs } from './helpers.js';

async function fixture(t, settings = {}) {
  const dirs = await makeDirs();
  let seq = 0;
  const fired = [], sent = [], notices = [];
  async function open() {
    const s = new TaskScheduler({ cfg: dirs });
    await s.load();
    s.fire = async () => {
      const runId = 'r' + ++seq;
      fired.push(runId);
      return { runId, conversationId: 'c' + seq };
    };
    s.deliver = async (_, data) => sent.push(data.runId);
    s.onTaskSettled = (task, rec) => {
      const note = taskNotice(task, rec);
      if (note) notices.push(note);
    };
    return s;
  }
  const s = await open();
  const { id } = await s.create({ name: '收集', prompt: '汇总', cron: '0 9 * * *', ...settings });
  await s.create({ name: '整理', prompt: '排版', scheduleKind: 'after', afterTaskId: id });
  s.hooks[id] = { version: 'fixture' }; // delivery is a counter
  await s.saveHooks();
  t.after(async () => { await s.runLog.writeChain; await dirs.cleanup(); });
  return { s, id, open, fired, sent, notices };
}

test('requireOk: only the final completed result can launch children and send a callback', async t => {
  const { s, id, fired, sent, notices } = await fixture(t, { requireOk: true });
  const run = async (reports, status = 'done') => {
    await s.runNow(id);
    const runId = s.runsFor(id)[0].runId;
    for (const outcome of reports) s.reportOutcome(runId, { outcome, summary: '本次结果' });
    await s.recordRunResult(id, runId, { status });
    await s.recordRunResult(id, runId, { status: 'done' }); // duplicate completion
    return s.runsFor(id)[0];
  };
  const waiting = await run(['ok', 'needs_owner']);
  assert.deepEqual([fired.length, sent.length], [1, 0]);
  assert.deepEqual([waiting.status, waiting.outcome, waiting.handoffSkipped], ['done', 'needs_owner', true]);
  assert.equal(notices.length, 1);
  const unknown = await run([]);
  assert.deepEqual([fired.length, sent.length, notices.length], [2, 0, 2]);
  assert.equal(unknown.outcome, undefined, 'no report is not a report from the model');
  assert.equal(runState(unknown).badge, '未接力');
  assert.equal(taskState(s.list()[0]).badge, '未接力');
  assert.equal(taskView(s.list()[0]).requireOk, true);
  assert.equal(s.list()[0].stats.handoffSkipped, 2);
  await run(['ok'], 'error');
  assert.deepEqual([fired.length, sent.length], [3, 0]);
  const ok = await run(['needs_owner', 'ok']);
  assert.deepEqual([fired.length, sent], [5, [ok.runId]]);
  assert.equal(ok.handoffSkipped, undefined);
});

test('requireOk: on either side of a restart or edit, keep the stricter choice', async t => {
  const { s, id, open, notices } = await fixture(t, { requireOk: true, notifyMode: 'never' });
  await s.runNow(id);
  const run = s.runsFor(id)[0];
  await s.update(id, { requireOk: false });
  await s.runLog.writeChain;
  const next = await open();
  await next.settleLeftovers(() => ({ status: 'done' }));
  assert.equal(next.runsFor(id)[0].handoffSkipped, true);
  await next.runNow(id);
  await next.update(id, { requireOk: true });
  await next.recordRunResult(id, next.runsFor(id)[0].runId, { status: 'done' });
  assert.equal(next.runsFor(id)[0].handoffSkipped, true);
  await next.runLog.writeChain;
  const again = await open();
  assert.equal(again.runsFor(id).find(r => r.runId === run.runId).handoffSkipped, true);
  assert.equal(again.get(id).requireOk, true);
  assert.deepEqual(notices, []);
});

test('requireOk: a previous service cannot confirm on behalf of the service that finishes', async t => {
  const { s, id, fired, sent, open } = await fixture(t, { requireOk: true });
  for (const confirmed of [false, true]) {
    await s.runNow(id);
    const run = s.runsFor(id)[0];
    s.reportOutcome(run.runId, { outcome: 'ok', summary: '原服务' });
    const next = 'backup-' + run.runId;
    s.runLog.alias(run.runId, next);
    if (confirmed) s.reportOutcome(next, { outcome: 'ok', summary: '后备完成' });
    await s.recordRunResult(id, next, { status: 'done' });
    assert.equal(!!run.handoffSkipped, !confirmed);
  }
  assert.deepEqual([fired.length, sent.length], [3, 1]);
  await s.runLog.writeChain;
  const old = (await open()).runsFor(id).find(r => r.handoffSkipped);
  assert.equal(old.outcome, null);
  assert.equal(old.previousReport.summary, '原服务');
});

test('legacy tasks still hand over on done and invalid flags are rejected', async t => {
  const { s, id, fired, sent } = await fixture(t);
  await s.runNow(id);
  const { runId } = s.runsFor(id)[0];
  s.reportOutcome(runId, { outcome: 'needs_owner', summary: '留意通知' });
  await s.recordRunResult(id, runId, { status: 'done' });
  assert.deepEqual([fired.length, sent], [2, [runId]]);
  await assert.rejects(s.update(id, { requireOk: 'false' }), /接力/);
});
