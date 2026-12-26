import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { client, makeDirs, startApp } from './helpers.js';
import { isSafeTaskTool } from '../src/task-tool-policy.js';
import { runAdvice } from '../src/run-advice.js';

test('the resource estimate changes with CPU, memory and swap, independently of the policy cap', () => {
  const box = { cpuCount: 2, load1: 0, memTotalMb: 7680, memAvailableMb: 3379, swapTotalMb: 2048, swapFreeMb: 2048 };
  assert.equal(runAdvice(box, 6).suggest, 8);
  assert.equal(runAdvice({ ...box, load1: 4 }, 6).suggest, 6);
  const busy = { ...box, memAvailableMb: 200 };
  assert.ok(runAdvice(busy, 6).suggest < 6);
  assert.ok(runAdvice({ ...busy, swapFreeMb: 0 }, 6).suggest < runAdvice(busy, 6).suggest);
});

async function fixture(t, config = {}) {
  const dirs = await makeDirs();
  let ctx;
  t.after(async () => { await ctx?.app.close(); await dirs.cleanup(); });
  const restart = async () => {
    await ctx?.app.close();
    ctx = await startApp(dirs, { maxRuns: 1, durableRuns: false, ...config });
    return { app: ctx.app, ...await client(ctx), restart };
  };
  return restart();
}

async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await delay(50);
  }
  assert.fail('queue did not settle');
}

test('owner dispatch: opt-in per project, retry one item, read a result and continue the same chat', async (t) => {
  const c = await fixture(t);
  const { project } = await c.api('POST', '/api/projects', { name: 'Research' });
  const parent = await c.start('slow', { projectId: project.id });
  const name = 'dispatch_project_chat';
  assert.equal(isSafeTaskTool('mcp__assistant-tasks__' + name), false);
  const call = (args) => c.app.taskMcp.call(name, args, parent.run.id);
  const item = { requestId: 'area-1', title: 'Methods', message: 'echo compare' };
  await assert.rejects(call(item), /项目设置/);
  const config = (allowChatDispatch) => c.api('PUT', '/api/projects/' + project.id + '/config', { allowChatDispatch });
  await config(true);
  await assert.rejects(call({ ...item, projectId: project.id }), /参数/);
  await assert.rejects(call({ requestId: 'self', id: parent.id, message: 'self' }), /只能/);
  const [a, retry, b, empty] = await Promise.all([item, item, { ...item, title: 'Controls', requestId: 'area-2' },
    { title: 'Notes', requestId: 'area-3' }].map(call));
  assert.equal(a.id, retry.id);
  assert.equal(empty.status, 'created');
  assert.equal(a.status, 'queued');
  assert.equal(b.status, 'queued');
  assert.equal(c.app.store.list().length, 4);
  assert.equal((await c.conv(a.id)).title, item.title);
  const read = () => c.app.taskMcp.call('read_conversation', { id: a.id }, parent.run.id);
  assert.equal((await read()).status, 'queued');
  await c.api('PUT', '/api/prefs', { maxRuns: 2 });
  await until(async () => (await read()).status === 'done');
  assert.match((await read()).messages.at(-1).text, /compare/);
  assert.equal((await call(item)).status, 'completed');
  const more = { requestId: 'revise', id: a.id, message: 'echo revise' };
  await call(more);
  await call(more);
  await until(async () => (await read()).status === 'done');
  assert.equal((await c.conv(a.id)).messages.length, 4);
  await c.api('PATCH', '/api/conversations/' + a.id, { projectId: null });
  await assert.rejects(call({ ...more, requestId: 'again' }), /只能/);
  await c.api('PUT', '/api/prefs', { maxRuns: 1 });
  const revoked = await call({ ...item, requestId: 'revoked' });
  await config(false);
  await c.api('PUT', '/api/prefs', { maxRuns: 2 });
  await until(async () => (await c.conv(revoked.id)).waitingSend?.error);
  assert.equal((await c.conv(revoked.id)).messages.length, 0);
  await config(true);
  const resumed = await call({ ...item, requestId: 'revoked' });
  assert.equal(resumed.id, revoked.id);
  await until(async () => (await c.reply(revoked.id))?.status === 'done');
  assert.equal((await c.conv(revoked.id)).messages.length, 2);
  await c.api('POST', '/api/conversations/' + parent.id + '/stop', {});
});

test('simultaneous admissions never exceed capacity, waiting items can be withdrawn and survive restart', async (t) => {
  const c = await fixture(t, { maxRunsCap: 9 });
  const post = (i) => c.api('POST', '/api/conversations', { message: { text: 'slow ' + i }, enqueue: true, clientId: 'browser-' + i });
  const burst = await Promise.all([1, 2, 3].map(post));
  assert.equal(c.app.runs.activeCount, 1);
  const queued = burst.filter((x) => x.waiting);
  assert.equal(queued.length, 2);
  const [first, second] = queued.map((x) => x.conversation.id);
  const job = (await c.conv(first)).waitingSend;
  await c.api('POST', '/api/conversations/' + first + '/stop', { pendingId: job.id });
  assert.ok(!(await c.conv(first)).waitingSend);
  const key = c.app.store.get(second).pendingSend.clientId;
  assert.equal((await c.api('GET', '/api/conversations/sent?clientId=' + key)).conversationId, second);
  const next = await c.restart();
  await until(() => next.app.runs.isRunning(second));
  assert.equal((await next.conv(second)).messages.length, 2);
  assert.equal((await next.conv(first)).messages.length, 0);
  await assert.rejects(next.api('PUT', '/api/prefs', { maxRuns: 10 }), /400/);
  await next.api('PUT', '/api/prefs', { maxRuns: 8 });
  const end = await next.restart();
  assert.equal((await end.api('GET', '/api/system')).maxRuns, 8);
});
