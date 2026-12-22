import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { CodexClient, CodexRunner } from '../src/codex.js';
import { StreamTranslator } from '../src/stream.js';
import { login, makeDirs, readEvents, request, startApp } from './helpers.js';

function rig() {
  const msg = { parts: [] };
  const run = {
    msg, textByItem: new Map(), translator: new StreamTranslator(msg, () => {}), inTurn: true, approvals: new Map(),
    queued: [], steered: new Map(), items: new Map(), toolIndex: new Map(), compactIndex: new Map(),
  };
  const client = run.client = { threadId: 'main', turnId: 'm1', onNotification: (m, p) => CodexRunner.prototype.update.call({ manager: {} }, run, m, p) };
  return { msg, run, client, send: (method, params) => CodexClient.prototype.onLine.call(client, JSON.stringify({ method, params })) };
}
const texts = (msg) => msg.parts.filter((p) => p.type === 'text').map((p) => p.text);
const agents = (msg) => msg.parts.filter((p) => p.name === 'subAgent');

test('interleaved sub-agents neither write the reply nor touch its turn (mambabot-oss #40)', () => {
  const { msg, run, client, send } = rig();
  send('turn/started', { threadId: 'A', turn: { id: 'a1' } });
  send('turn/started', { threadId: 'B', turn: { id: 'b1' } });
  for (const [threadId, itemId, delta] of [['A', 'a', '[文档甲]('], ['B', 'b', '[文档乙]('], ['A', 'a', 'a.md)'], ['B', 'b', 'b.md)']]) {
    send('item/agentMessage/delta', { threadId, itemId, delta });
  }
  send('turn/completed', { threadId: 'A', turn: { id: 'a1', status: 'completed' } });
  assert.deepEqual(texts(msg), []);
  assert.equal(client.turnId, 'm1');
  assert.equal(run.inTurn, true);
  send('item/started', { threadId: 'main', item: { id: 'x', type: 'subAgentActivity', kind: 'started', agentThreadId: 'A', agentPath: '/root/doc_writer' } });
  assert.equal(agents(msg)[0].summary, 'doc_writer');
  // A message that arrives only whole, without deltas, stays with its agent too.
  send('item/started', { threadId: 'B', item: { id: 'b2', type: 'agentMessage', text: '' } });
  send('item/completed', { threadId: 'B', item: { id: 'b2', type: 'agentMessage', text: '完整的一段' } });
  send('turn/completed', { threadId: 'B', turn: { id: 'b1', status: 'failed' } });
  assert.deepEqual(agents(msg).map((p) => [p.output, p.state]), [['[文档甲](a.md)', 'done'], ['[文档乙](b.md)\n\n完整的一段', 'error']]);
  send('item/completed', { threadId: 'main', item: { id: 'm', type: 'agentMessage', text: '[总结](s.md)' } });
  assert.deepEqual(texts(msg), ['[总结](s.md)']);
  send('turn/completed', { threadId: 'main', turn: { id: 'm1', status: 'completed' } });
  assert.equal(run.inTurn, false);
  assert.equal(msg.codexTurnId, 'm1');
});

test('a reply stays whole while its sub-agents work, live and reloaded; their approvals still reach the owner', async (t) => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [fixture], codexHome: dirs.root });
  t.after(() => ctx.app.close());
  const cookie = await login(ctx.port, ctx.password);
  const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
  assert.equal((await api('PUT', '/api/prefs', { provider: 'codex' })).status, 200);
  const id = (await api('POST', '/api/conversations', {})).json.conversation.id;
  const sent = await api('POST', `/api/conversations/${id}/messages`, { text: 'two agents', parentId: null });
  assert.equal(sent.status, 201, sent.text);
  const parts = [];
  await readEvents(ctx.port, `/api/conversations/${id}/events?run=${sent.json.run.id}&after=0`, cookie, async (ev) => {
    if (ev.type === 'part') parts[ev.index] = ev.part;
    if (ev.type === 'text') parts[ev.index].text += ev.delta;
    if (ev.type === 'part' && ev.part.type === 'approval' && ev.part.state === 'pending') {
      assert.equal((await api('POST', `/api/conversations/${id}/approvals/${ev.part.id}`, { decision: 'allow' })).status, 200);
    }
  });
  const saved = (await api('GET', `/api/conversations/${id}`)).json.conversation.messages.find((m) => m.role === 'assistant');
  assert.equal(saved.status, 'done');
  for (const list of [parts, saved.parts]) {
    assert.deepEqual(list.filter((p) => p.type === 'text').map((p) => p.text), ['[总结](sum.md)']);
    assert.deepEqual(list.filter((p) => p.name === 'subAgent').map((p) => [p.summary, p.state]), [['整理文档甲', 'done'], ['agent-B', 'done']]);
  }
  const detail = await api('GET', `/api/conversations/${id}/messages/${saved.id}?tool=${encodeURIComponent('agent:A')}`);
  assert.equal(detail.json.part.output, '[文档甲](a.md)');
  assert.equal(saved.codexUsage.modelContextWindow, 110000, 'the meter shows the reply, not a sub-agent');
});
