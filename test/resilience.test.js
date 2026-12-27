import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { login, makeDirs, request, startApp } from './helpers.js';

// Sends that are repeated because their answer was lost, and refusals that must stay harmless.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = () => crypto.randomUUID();

// 201 acknowledges the message, not the CLI exit. A durable turn survives app.close()
// and keeps its working directory in use on Windows.
async function finished(ctx, cookie, id, replyId) {
  // A reattached idle run itself waits 15 s for background tasks. Use the
  // completion event rather than racing that interval with another timer.
  await ctx.app.runs.active.get(id)?.donePromise;
  const res = await request(ctx.port, 'GET', '/api/conversations/' + id, { cookie });
  assert.equal(res.status, 200);
  const chat = res.json.conversation;
  assert.ok(!chat.run);
  assert.equal(chat.messages.find((m) => m.id === replyId)?.status, 'done');
}

async function setup(overrides) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, overrides);
  const cookie = await login(ctx.port, ctx.password);
  const call = (method, path, body) => request(ctx.port, method, path, { body, cookie });
  return { dirs, ctx, cookie, call, close: async () => { await ctx.app.close(); await dirs.cleanup(); } };
}

/** Sends a request and hangs up before the answer, as a phone losing its signal does. */
function hangUp(port, path, body, cookie) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: {
      Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: cookie, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data),
    } });
    req.on('error', () => {});
    req.on('close', resolve);
    req.end(data, () => setTimeout(() => req.destroy(), 15));
  });
}

test('a message whose answer was lost is sent once, however often it is asked for', async () => {
  const s = await setup();
  try {
    const id = key();
    const body = { message: { text: 'echo one' }, clientId: id };
    await hangUp(s.ctx.port, '/api/conversations', body, s.cookie);
    const again = await Promise.all([1, 2, 3].map(() => s.call('POST', '/api/conversations', body)));
    assert.deepEqual(again.map((r) => r.status), [201, 201, 201]);
    assert.equal(new Set(again.map((r) => r.json.conversation.id)).size, 1);
    assert.equal(new Set(again.map((r) => r.json.run.messageId)).size, 1);
    const list = (await s.call('GET', '/api/conversations')).json.conversations;
    assert.equal(list.length, 1);
    const conv = async () => (await s.call('GET', `/api/conversations/${list[0].id}`)).json.conversation;
    assert.equal((await conv()).messages.length, 2);
    while ((await conv()).run) await sleep(30);

    // The same in an existing chat, also once the reply to it is already over.
    const next = { text: 'echo two', parentId: (await conv()).leafId, clientId: key() };
    const path = `/api/conversations/${list[0].id}/messages`;
    await hangUp(s.ctx.port, path, next, s.cookie);
    // Observe both conditions in one snapshot: the disconnected POST can start between reads.
    for (;;) {
      const current = await conv();
      if (!current.run && current.messages.length >= 4) break;
      await sleep(30);
    }
    const late = await s.call('POST', path, next);
    assert.equal(late.status, 201, late.text);
    assert.equal((await conv()).messages.length, 4);
    // A refused send is not remembered: asking again is a real second try.
    const bad = { text: '', clientId: key() };
    assert.equal((await s.call('POST', path, bad)).status, 400);
    const good = await s.call('POST', path, { ...bad, text: 'echo three', parentId: (await conv()).leafId });
    assert.equal(good.status, 201, good.text);
    await finished(s.ctx, s.cookie, list[0].id, good.json.assistantMessage.id);
  } finally {
    await s.close();
  }
});

test('a repeated send is still recognised after a restart', async () => {
  const s = await setup();
  let ctx = s.ctx;
  try {
    const body = { message: { text: 'echo one' }, clientId: key() };
    const first = await s.call('POST', '/api/conversations', body);
    await sleep(300);
    await ctx.app.close();
    ctx = await startApp(s.dirs);
    const again = await request(ctx.port, 'POST', '/api/conversations', { body, cookie: s.cookie });
    assert.equal(again.status, 201, again.text);
    assert.equal(again.json.conversation.id, first.json.conversation.id);
    assert.equal(again.json.userMessage.id, first.json.userMessage.id);
    await finished(ctx, s.cookie, first.json.conversation.id, first.json.assistantMessage.id);
  } finally {
    await ctx.app.close();
    await s.dirs.cleanup();
  }
});

test('a follow-up sent twice joins the reply once', async () => {
  const s = await setup();
  try {
    const { json } = await s.call('POST', '/api/conversations', { message: { text: 'steps' } });
    const path = `/api/conversations/${json.conversation.id}/followups`;
    const body = { text: 'more', clientId: key() };
    const [a, b] = await Promise.all([s.call('POST', path, body), s.call('POST', path, body)]);
    assert.deepEqual([a.status, b.status], [201, 201], a.text + b.text);
    assert.equal(a.json.followup.id, b.json.followup.id);
    const conv = async () => (await s.call('GET', `/api/conversations/${json.conversation.id}`)).json.conversation;
    while ((await conv()).run) await sleep(30);
    const reply = (await conv()).messages.at(-1);
    assert.equal(reply.parts.filter((p) => p.type === 'followup').length, 1);
    assert.match(reply.parts.at(-1).text, /^done \+more$/);
  } finally {
    await s.close();
  }
});

test('打断并立即发送 with nothing to interrupt is refused, and the server stays up', async () => {
  const s = await setup();
  try {
    const { conversation } = (await s.call('POST', '/api/conversations', {})).json;
    assert.equal((await s.call('POST', `/api/conversations/${conversation.id}/steer`, {})).status, 409);
    await sleep(50);
    assert.equal((await s.call('GET', '/healthz')).status, 200);
  } finally {
    await s.close();
  }
});

test('connection statistics are counted, kept and shown', async () => {
  const s = await setup({ monitorEnabled: false });
  try {
    const { json } = await s.call('POST', '/api/conversations', { message: { text: 'echo' } });
    await s.call('GET', `/api/conversations/${json.conversation.id}/events?run=${json.run.id}&after=0&gap=12`);
    const { link } = (await s.call('GET', '/api/monitor')).json;
    assert.equal(link.page, 1);
    assert.equal(link.gapSec, 12);
  } finally {
    await s.close();
  }
});
