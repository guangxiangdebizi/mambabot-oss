import test from 'node:test';
import assert from 'node:assert/strict';
import { client, makeDirs, request, startApp, until } from './helpers.js';

async function setup(t) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { durableRuns: false });
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const c = await client(ctx);
  const first = await c.start('echo first');
  const target = first.assistantMessage.id;
  const path = '/api/conversations/' + first.id;
  const read = () => c.conv(first.id);
  await until(async () => !(await read()).run, 'first answer');
  const next = await c.api('POST', path + '/messages', { text: 'slow', parentId: target });
  const post = (action, body) => request(ctx.port, 'POST', path + '/' + action, { cookie: c.cookie, body });
  return { post, read, target, active: next.assistantMessage.id };
}

for (const action of ['followups', 'stop', 'steer']) {
  test('a delayed request to ' + action + ' cannot affect a later reply in the same chat', async (t) => {
    const { post, read, target, active } = await setup(t);
    const late = await post(action, { replyId: target, text: 'for the previous turn only' });
    assert.equal(late.status, 409);
    assert.equal(late.json.replyChanged, true);
    const now = await read();
    assert.equal(now.run?.messageId, active);
    assert.equal(now.messages.at(-1).status, 'running');
    assert.equal(now.messages.at(-1).queued?.length || 0, 0);
    assert.equal((await post('stop', { replyId: active })).status, 200);
  });
}

test('a targeted queue action that lost its queue cannot stop the active reply', async (t) => {
  const { post, read, active } = await setup(t);
  assert.equal((await post('steer', { replyId: active })).status, 409);
  assert.equal((await read()).run.messageId, active);
  const body = { replyId: active, text: 'one addition', clientId: 'repeat-test-123' };
  const first = await post('followups', body);
  assert.equal(first.status, 201);
  assert.equal((await post('stop', { replyId: active })).status, 200);
  await until(async () => !(await read()).run, 'stopped');
  const replay = await post('followups', body);
  assert.equal(replay.json.followup.id, first.json.followup.id);
});
