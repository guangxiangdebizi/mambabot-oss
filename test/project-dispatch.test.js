import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  await assert.rejects(call({ ...more, model: 'changed' }), /requestId/);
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
  await assert.rejects(call({ ...item, requestId: 'revoked', message: 'echo changed' }), /requestId/);
  assert.ok((await c.conv(revoked.id)).waitingSend?.error, 'a different request must not revive the failed job');
  const resumed = await call({ ...item, requestId: 'revoked' });
  assert.equal(resumed.id, revoked.id);
  await until(async () => (await c.reply(revoked.id))?.status === 'done');
  assert.equal((await c.conv(revoked.id)).messages.length, 2);
  await c.api('POST', '/api/conversations/' + parent.id + '/stop', {});
});

test('dispatch binds each requestId to its input, including queued appends and retries after restart', async (t) => {
  const c = await fixture(t);
  const { project } = await c.api('POST', '/api/projects', { name: 'Dispatch' });
  await c.api('PUT', '/api/projects/' + project.id + '/config', { allowChatDispatch: true });
  const parent = await c.start('slow', { projectId: project.id });
  const call = (args) => c.app.taskMcp.call('dispatch_project_chat', args, parent.run.id);
  const item = { requestId: 'new', title: 'Review draft', message: 'echo A' };
  const [child, retry] = await Promise.all([
    call(item), call({ ...item, title: ' Review  draft ', message: ' echo A ' }),
    assert.rejects(call({ ...item, message: 'echo B' }), /requestId/),
  ]);
  assert.equal(child.status, 'queued');
  assert.deepEqual(retry, child);
  for (const change of [{ title: 'Other' }, { runtime: 'codex' }, { model: 'other' }, { effort: 'high' }]) {
    await assert.rejects(call({ ...item, ...change }), /requestId/);
  }
  const blank = { requestId: 'blank', title: 'Notes' };
  const notes = await call(blank);
  await assert.rejects(call({ ...blank, message: 'echo changed' }), /requestId/);
  const append = { requestId: 'append', id: notes.id, message: 'echo more' };
  assert.equal((await call(append)).status, 'queued');
  await assert.rejects(call({ ...append, effort: 'high' }), /requestId/);
  assert.equal((await call(append)).id, notes.id);
  await c.api('PATCH', '/api/conversations/' + child.id, { title: 'Renamed' });
  const next = await c.restart();
  await until(async () => (await next.reply(notes.id))?.status === 'done' && (await next.reply(child.id))?.status === 'done');
  const { run } = await next.api('POST', '/api/conversations/' + parent.id + '/messages', { text: 'slow' });
  const again = (args) => next.app.taskMcp.call('dispatch_project_chat', args, run.id);
  for (const [request, id] of [[item, child.id], [blank, notes.id], [append, notes.id]]) {
    assert.equal((await again(request)).id, id);
    await assert.rejects(again({ ...request, message: 'echo B' }), /requestId/);
    await assert.rejects(again({ ...request, model: 'changed' }), /requestId/);
    assert.equal((await next.conv(id)).messages.length, 2);
  }
  assert.equal(next.app.store.list().length, 3);
});

test('legacy dispatch keys still deduplicate without silently requeuing an unverified failed job', async (t) => {
  const c = await fixture(t);
  const { project } = await c.api('POST', '/api/projects', { name: 'Legacy' });
  await c.api('PUT', '/api/projects/' + project.id + '/config', { allowChatDispatch: true });
  const parent = await c.start('slow', { projectId: project.id });
  const call = (args) => c.app.taskMcp.call('dispatch_project_chat', args, parent.run.id);
  const item = { requestId: 'old', title: 'Review', message: 'echo old' };
  const { id } = await call(item);
  const conv = c.app.store.get(id);
  const oldKey = createHash('sha256').update(JSON.stringify([project.id, parent.id, '', item.requestId])).digest('hex');
  assert.equal(conv.dispatchKey, oldKey);
  delete conv.dispatchDigest;
  const retry = await call(item);
  assert.equal(retry.id, id);
  assert.match(retry.warning, /旧版/);
  await assert.rejects(call({ ...item, message: 'echo changed' }), /requestId/);
  conv.pendingSend.error = 'failed';
  await assert.rejects(call(item), /旧版/);
  assert.equal(conv.pendingSend.error, 'failed');
  assert.equal(c.app.store.list().length, 2);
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
