import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, rawPost, request, startApp, until } from './helpers.js';
import { fakeFeishu } from './fixtures/fake-feishu.mjs';

const pathOf = (id) => '/api/conversations/' + id;
const queueOf = (id) => pathOf(id) + '/next-turns';
const answer = (msg) => msg.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');

async function fixture(t, config = {}) {
  const dirs = await makeDirs();
  let ctx;
  t.after(async () => { await ctx?.app.close(); await dirs.cleanup(); });
  const restart = async () => {
    await ctx?.app.close();
    ctx = await startApp(dirs, { maxRuns: 2, durableRuns: false, codexHome: dirs.root, ...config });
    const c = await client(ctx);
    return { ...c, port: ctx.port, runs: ctx.app.runs, store: ctx.app.store, uploads: ctx.app.uploads, restart };
  };
  return restart();
}

async function enqueue(c, id, body, expected = 'pending') {
  const res = await request(c.port, 'POST', queueOf(id), { cookie: c.cookie, body });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(res.json, { queued: expected === 'pending', queueStatus: expected });
}

const waitFor = (c, id, what, check) => until(async () => {
  const chat = await c.conv(id);
  return check(chat) && chat;
}, what);

const finished = (c, id, count) => waitFor(c, id, count + ' messages and no active turn', (chat) =>
  !chat.run && chat.messages.length >= count && chat.messages.at(-1).status === 'done');

const approval = (c, id) => until(async () => (await c.reply(id)).parts
  .find((p) => p.type === 'approval' && p.state === 'pending'), 'approval');
const allow = (c, id, card) => c.api('POST', pathOf(id) + '/approvals/' + card.id, { decision: 'allow' });

test('a slow attachment cannot be overtaken by plain text, and queued work cannot change branches', async (t) => {
  const c = await fixture(t);
  const { id, assistantMessage } = await c.start('tool');
  const card = await approval(c, id);
  const replyId = assistantMessage.id;
  const file = await rawPost(c.port, '/api/uploads', Buffer.from('appendix'), {
    Cookie: c.cookie, 'Content-Type': 'text/plain', 'X-File-Name': 'appendix.txt',
  });
  const gate = Promise.withResolvers();
  const exists = c.uploads.exists;
  let checking = false;
  c.uploads.exists = async function (...args) {
    checking = true;
    await gate.promise;
    return exists.apply(this, args);
  };
  const b = enqueue(c, id, { replyId, text: 'echo B', clientId: 'queue-with-file', attachments: [file.json.attachment.id] });
  let later;
  try {
    await until(() => checking, 'checking first file');
    later = enqueue(c, id, { replyId, text: 'echo C', clientId: 'queue-no-file' });
    await finished(c, (await c.start('echo another chat')).id, 2);
    assert.deepEqual((await c.conv(id)).nextTurns, []);
  } finally {
    c.uploads.exists = exists;
    gate.resolve();
  }
  await Promise.all([b, later]);
  assert.deepEqual((await c.conv(id)).nextTurns.map((j) => j.text), ['echo B', 'echo C']);
  await assert.rejects(c.api('PATCH', pathOf(id), { archived: true }), /409/);
  const batch = await c.api('POST', '/api/conversations/batch', { ids: [id], action: 'archive' });
  assert.deepEqual(batch.skipped, [id]);
  await allow(c, id, card);
  const chat = await finished(c, id, 6);
  assert.deepEqual(chat.messages.filter((m) => m.role === 'user').map((m) => m.parts[0].text), ['tool', 'echo B', 'echo C']);
});

test('a queue survives restart during approval; replay neither duplicates nor resurrects a withdrawal', async (t) => {
  let c = await fixture(t, { durableRuns: true });
  const { id, assistantMessage } = await c.start('tool');
  const replyId = assistantMessage.id;
  await approval(c, id);
  const upload = await rawPost(c.port, '/api/uploads', Buffer.from('notes'), {
    Cookie: c.cookie, 'Content-Type': 'text/plain', 'X-File-Name': 'notes.txt',
  });
  assert.equal(upload.status, 201, upload.text);
  const fileId = upload.json.attachment.id;
  const second = { replyId, text: 'echo second', clientId: 'second-queue', attachments: [fileId],
    translation: { original: 'deuxieme', lang: 'en' } };
  const removed = { replyId, text: 'echo removed', clientId: 'remove-queue' };
  const third = { replyId, text: 'echo third', clientId: 'third-queue' };
  await Promise.all([enqueue(c, id, second), enqueue(c, id, second)]);
  const one = await c.conv(id);
  assert.equal(one.nextTurns.length, 1);
  assert.ok(one.nextRevision);
  await enqueue(c, id, removed);
  await enqueue(c, id, third);
  const three = await c.conv(id);
  assert.notEqual(three.nextRevision, one.nextRevision);
  assert.equal(three.nextTurns.length, 3);
  const dropped = await c.api('DELETE', queueOf(id) + '/' + three.nextTurns[1].id);
  assert.equal(dropped.ok, true);
  await enqueue(c, id, removed, 'withdrawn');
  c = await c.restart();
  const card = await approval(c, id);
  for (const msg of [second, third]) await enqueue(c, id, msg);
  await enqueue(c, id, removed, 'withdrawn');
  const waiting = await c.conv(id);
  assert.equal(waiting.run.messageId, replyId);
  assert.equal(waiting.messages.length, 2);
  assert.deepEqual(waiting.nextTurns.map((j) => j.text), [second.translation.original, third.text]);
  assert.equal(waiting.nextTurns[0].attachments[0].id, fileId);
  assert.notEqual(waiting.nextRevision, three.nextRevision);
  const row = (await c.api('GET', '/api/conversations')).conversations.find((x) => x.id === id);
  assert.equal(row.nextRevision, waiting.nextRevision);
  assert.equal((await c.api('GET', '/api/conversations/sent?clientId=' + third.clientId)).conversationId, id);
  assert.equal((await c.api('GET', '/api/conversations/sent?clientId=' + removed.clientId)).conversationId, id);
  await allow(c, id, card);
  const chat = await finished(c, id, 6);
  await enqueue(c, id, second, 'started');
  assert.equal((await c.conv(id)).messages.length, 6);
  assert.deepEqual(chat.nextTurns, []);
  assert.deepEqual(chat.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  for (const [i, msg] of chat.messages.entries()) {
    assert.equal(msg.status, 'done');
    if (i) assert.equal(msg.parentId, chat.messages[i - 1].id);
  }
  const [, a, qb, b, qc, last] = chat.messages;
  assert.equal(a.parts.some((p) => p.type === 'followup'), false);
  assert.equal(qb.translation.original, second.translation.original);
  assert.equal(qb.attachments[0].id, fileId);
  assert.equal(qb.clientId, second.clientId);
  assert.equal(qc.clientId, third.clientId);
  assert.match(answer(b), /echo:echo second/);
  assert.match(answer(last), /echo:echo third/);
  assert.equal(chat.leafId, last.id);
});

test('a background result is not the end; a live addition and a future question stay separate', async (t) => {
  const c = await fixture(t);
  const { id, assistantMessage } = await c.start('background');
  const replyId = assistantMessage.id;
  await enqueue(c, id, { replyId, text: 'echo future', clientId: 'after-background' });
  await waitFor(c, id, 'background work', (chat) => chat.messages[1].background === 1);
  await c.api('POST', pathOf(id) + '/followups', { replyId, text: 'echo now', clientId: 'live-addition' });
  const chat = await finished(c, id, 4);
  assert.equal(chat.messages.length, 4);
  const [, a, q, b] = chat.messages;
  assert.deepEqual(a.parts.filter((p) => p.type === 'followup').map((p) => p.text), ['echo now']);
  assert.match(answer(a), /waiting.*echo:echo now.*woke/s);
  assert.doesNotMatch(answer(a), /future/);
  assert.equal(q.parentId, a.id);
  assert.match(answer(b), /echo:echo future/);
});

test('a capacity wake during finalization can start a different chat, not the next turn of this one', async (t) => {
  const c = await fixture(t, { maxRuns: 1 });
  const { id, assistantMessage } = await c.start('tool');
  const card = await approval(c, id);
  const replyId = assistantMessage.id;
  await enqueue(c, id, { replyId, text: 'echo after save', clientId: 'finalizing-queue' });
  const other = await c.api('POST', '/api/conversations', { message: { text: 'echo elsewhere' }, enqueue: true });
  assert.equal(other.waiting, true);
  // Keep the interval between CLI exit and the last save open while another wake drains the queue.
  const gate = Promise.withResolvers();
  const save = c.runs.beforeSave;
  let entered = false;
  c.runs.beforeSave = async (run) => {
    if (run.msg.id === replyId) { entered = true; await gate.promise; }
    return save(run);
  };
  try {
    await allow(c, id, card);
    await until(() => entered, 'finalizing before save');
    c.runs.onCapacity();
    await finished(c, other.conversation.id, 2);
    assert.equal((await c.conv(id)).messages.length, 2);
  } finally {
    c.runs.beforeSave = save;
    gate.resolve();
  }
  assert.equal((await finished(c, id, 4)).messages[2].parentId, replyId);
});

test('a just-finished target waits for capacity; a failing queued run pauses its successor', async (t) => {
  const c = await fixture(t, { maxRuns: 1 });
  const { id, assistantMessage } = await c.start('echo first');
  await finished(c, id, 2);
  const other = await c.start('tool');
  const card = await approval(c, other.id);
  const replyId = assistantMessage.id;
  await enqueue(c, id, { replyId, text: 'crash', clientId: 'failure-queue' });
  await enqueue(c, id, { replyId, text: 'echo held', clientId: 'remain-queue' });
  const waiting = await c.conv(id);
  assert.equal(waiting.messages.length, 2);
  assert.equal(waiting.nextTurns.length, 2);
  assert.ok(!waiting.nextTurns[0].error);
  await assert.rejects(c.api('DELETE', pathOf(id) + '/messages/' + replyId), /: 409 /);
  const batch = await c.api('POST', '/api/conversations/batch', { action: 'archive', ids: [id] });
  assert.deepEqual(batch.skipped, [id]);
  await allow(c, other.id, card);
  const paused = await waitFor(c, id, 'pause after error', (chat) => !chat.run && chat.nextTurns[0]?.error);
  assert.equal(paused.messages.length, 4);
  assert.equal(paused.messages.at(-1).status, 'error');
  assert.equal(paused.nextTurns[0].text, 'echo held');
  await assert.rejects(c.api('POST', queueOf(id), { replyId, text: 'stale', clientId: 'stale-queue' }), /: 409 /);
  const resume = queueOf(id) + '/' + paused.nextTurns[0].id;
  await assert.rejects(c.api('POST', resume, { replyId }), /: 409 /);
  assert.equal((await c.conv(id)).messages.length, 4);
});

test('stop leaves a paused queue; only an explicit resume of its head can start another turn', async (t) => {
  const c = await fixture(t);
  const { id, assistantMessage } = await c.start('slow');
  const replyId = assistantMessage.id;
  await until(() => c.text(id), 'streaming');
  await assert.rejects(c.api('POST', queueOf(id), { replyId, text: '/compact', clientId: 'compact-test' }), /: 400 /);
  await enqueue(c, id, { replyId, text: 'echo second', clientId: 'after-stop-one' });
  await enqueue(c, id, { replyId, text: 'echo third', clientId: 'after-stop-two' });
  await c.api('POST', pathOf(id) + '/stop', { replyId });
  const paused = await waitFor(c, id, 'pause after stop', (chat) => !chat.run && chat.nextTurns[0]?.error);
  assert.equal(paused.messages.length, 2);
  assert.equal(paused.messages[1].status, 'stopped');
  assert.equal(paused.nextTurns.length, 2);
  const resume = (job) => c.api('POST', queueOf(id) + '/' + job.id, { replyId });
  await assert.rejects(resume(paused.nextTurns[1]), /: 409 /);
  await resume(paused.nextTurns[0]);
  const chat = await finished(c, id, 6);
  assert.deepEqual(chat.messages.filter((m) => m.role === 'user').map((m) => m.parts[0].text),
    ['slow', 'echo second', 'echo third']);
  assert.equal(chat.messages[2].parentId, replyId);
  assert.equal(chat.messages[4].parentId, chat.messages[3].id);
});

test('automatic handoff completes the same question before the next turn starts', async (t) => {
  const c = await fixture(t, { maxRuns: 1, codexBin: process.execPath,
    codexPrefixArgs: [fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))] });
  await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'codex')?.models.length, 'Codex models');
  await c.api('PUT', '/api/failover', { enabled: true, chain: [{ runtime: 'codex', model: 'codex-test' }] });
  const { id, assistantMessage } = await c.start('tool');
  const card = await approval(c, id);
  const replyId = assistantMessage.id;
  await enqueue(c, id, { replyId, text: 'claude-limit', clientId: 'handoff-one' });
  await enqueue(c, id, { replyId, text: 'echo after', clientId: 'handoff-two' });
  await allow(c, id, card);
  const chat = await finished(c, id, 7);
  assert.equal(chat.messages.length, 7);
  const [, , q, from, to, next, last] = chat.messages;
  assert.equal(from.status, 'transferred');
  assert.equal(from.parentId, q.id);
  assert.equal(to.parentId, q.id);
  assert.equal(to.status, 'done');
  assert.equal(to.provider, 'codex');
  assert.equal(next.parentId, to.id);
  assert.equal(last.provider, 'codex');
  assert.equal(last.parentId, next.id);
});

test('a capacity wake cannot launch an uncommitted enqueue; a failed write can be retried once', async (t) => {
  const c = await fixture(t);
  const { id, run, assistantMessage } = await c.start('echo first');
  await c.follow(id, run.id);
  const body = { replyId: assistantMessage.id, text: 'echo next', clientId: 'retry-after-write' };
  const gate = Promise.withResolvers();
  let writing = false;
  const save = c.store.saveNow;
  c.store.saveNow = async function (chat) {
    if (!writing && chat.id === id && chat.nextTurns) {
      writing = true;
      await gate.promise;
      throw new Error('simulated queue save failure');
    }
    return save.call(this, chat);
  };
  const send = request(c.port, 'POST', queueOf(id), { body, cookie: c.cookie });
  try {
    await until(() => writing, 'queue save started');
    c.runs.onCapacity();
    await finished(c, (await c.start('echo elsewhere')).id, 2);
    assert.equal((await c.conv(id)).messages.length, 2);
  } finally {
    c.store.saveNow = save;
    gate.resolve();
  }
  assert.equal((await send).status, 500);
  assert.deepEqual((await c.conv(id)).nextTurns, []);
  assert.equal((await c.api('GET', '/api/conversations/sent?clientId=' + body.clientId)).conversationId, null);
  await enqueue(c, id, body);
  const chat = await finished(c, id, 4);
  assert.equal(chat.messages.filter((m) => m.clientId === body.clientId).length, 1);
});

test('withdrawing the head during preparation leaves only the following question to run', async (t) => {
  const c = await fixture(t);
  const { id, assistantMessage } = await c.start('tool');
  const card = await approval(c, id);
  const replyId = assistantMessage.id;
  await enqueue(c, id, { replyId, text: 'echo removed', clientId: 'remove-during-load' });
  await enqueue(c, id, { replyId, text: 'echo kept', clientId: 'keep-during-load' });
  const [head] = (await c.conv(id)).nextTurns;
  const build = c.uploads.buildContent;
  const gate = Promise.withResolvers();
  let preparing = false;
  c.uploads.buildContent = async function (text, ...args) {
    if (text === head.text) { preparing = true; await gate.promise; }
    return build.call(this, text, ...args);
  };
  try {
    await allow(c, id, card);
    await until(() => preparing, 'building the next question');
    await c.api('DELETE', queueOf(id) + '/' + head.id);
  } finally {
    c.uploads.buildContent = build;
    gate.resolve();
  }
  const chat = await finished(c, id, 4);
  assert.equal(chat.messages.length, 4);
  assert.equal(chat.messages[2].parentId, replyId);
  assert.equal(chat.messages[2].parts[0].text, 'echo kept');
});

test('even a previously confirmed external agent cannot receive a deferred question', async (t) => {
  const local = await fakeFeishu();
  t.after(() => local.close());
  const c = await fixture(t, { agentTransport: local.transport });
  const { url, token } = local.trigger('echo');
  const { agent } = await c.api('POST', '/api/webhook-agents', { kind: 'aily', org: 'Test', name: 'Echo', url, token });
  const { conversation, assistantMessage } = await c.api('POST', '/api/conversations', {
    runtime: agent.runtime, message: { text: 'first' }, confirmed: agent.id + '@' + agent.rev, dontAskAgain: true,
  });
  await finished(c, conversation.id, 2);
  const body = { replyId: assistantMessage.id, text: 'second', clientId: 'agent-future' };
  await assert.rejects(c.api('POST', queueOf(conversation.id), body), /: 400 /);
  assert.deepEqual((await c.conv(conversation.id)).nextTurns, []);
  assert.equal(local.requests.length, 1);
});
