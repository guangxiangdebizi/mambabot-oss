import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { parseRuntime, runtimeId } from '../src/runtimes.js';
import { codexContext, codexThreadPlan } from '../src/codex.js';
import { finalStatus, login, makeDirs, readEvents, request, startApp, textOf } from './helpers.js';

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));

test('runtime ids name a service and, for multi-account providers, an account', () => {
  assert.deepEqual(parseRuntime('codex'), { provider: 'codex', account: null });
  assert.deepEqual(parseRuntime('claude:/home/u/.claude-two'), { provider: 'claude', account: '/home/u/.claude-two' });
  assert.deepEqual(parseRuntime('codex:/home/u/.codex-ws2'), { provider: 'codex', account: '/home/u/.codex-ws2' });
  assert.equal(parseRuntime('opencode:x'), null);
  assert.equal(parseRuntime('openai'), null);
  assert.equal(runtimeId('claude', '/a'), 'claude:/a');
  assert.equal(runtimeId('codex', '/a'), 'codex:/a');
});

test('Codex replies continue, fork or start their thread by branch position', () => {
  const m = (id, parentId, extra = {}) => ({ id, parentId, role: id.startsWith('a') ? 'assistant' : 'user', ...extra });
  const conv = {
    tips: { 'codex:t1': 'a2' },
    messages: [m('u1', null), m('a1', 'u1', { provider: 'codex', codexPersistent: true, codexThreadId: 't1', codexTurnId: 'turn1' }),
      m('u2', 'a1'), m('a2', 'u2', { provider: 'codex', codexPersistent: true, codexThreadId: 't1', codexTurnId: 'turn2' }),
      m('a3', 'u2', { provider: 'claude', sessionId: 's' })],
  };
  assert.deepEqual(codexThreadPlan(conv, 'a2'), { mode: 'resume', threadId: 't1' });
  assert.deepEqual(codexThreadPlan(conv, 'a2', null, '/ws-2'), { mode: 'new' });
  assert.deepEqual(codexThreadPlan(conv, 'a1'), { mode: 'fork', threadId: 't1', lastTurnId: 'turn1' });
  assert.deepEqual(codexThreadPlan(conv, 'a3'), { mode: 'new' });
  assert.deepEqual(codexThreadPlan(conv, null), { mode: 'new' });
  assert.equal(codexContext({ codexUsage: { last: { inputTokens: 900, outputTokens: 100 }, modelContextWindow: 10000 } }).percentage, 10);
  assert.equal(codexContext({}), null);
});

test('chats and tasks keep their own service when the default changes; Codex compacts, forks and answers /btw', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: dirs.root, codexEmail: '' });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const reply = async (conv, text, extra = {}) => {
      const sent = await api('POST', `/api/conversations/${conv}/messages`, { text, ...extra });
      assert.equal(sent.status, 201, sent.text);
      const { events } = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
      const msg = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.find((x) => x.id === sent.json.assistantMessage.id);
      return { events, msg, text: textOf(events) };
    };
    const models = (await api('GET', '/api/models')).json;
    assert.deepEqual(models.runtimes.map((r) => r.id), ['claude', 'codex']);
    assert.equal(models.runtimes.find((r) => r.id === 'codex').features.compact, true);

    // A Claude chat, then the default moves to Codex: the Claude chat stays on Claude.
    const claudeChat = (await api('POST', '/api/conversations', {})).json.conversation;
    assert.equal(claudeChat.settings.provider, 'claude');
    const c1 = await reply(claudeChat.id, 'echo one');
    assert.equal(c1.msg.provider, 'claude');
    assert.equal((await api('PUT', '/api/prefs', { runtime: 'codex' })).status, 200);
    const c2 = await reply(claudeChat.id, 'echo two', { parentId: c1.msg.id });
    assert.equal(c2.msg.provider, 'claude');
    assert.equal((await api('GET', `/api/conversations/${claudeChat.id}`)).json.conversation.settings.provider, 'claude');

    // New chats start on the new default.
    const codexChat = (await api('POST', '/api/conversations', {})).json.conversation;
    assert.equal(codexChat.settings.provider, 'codex');
    const x1 = await reply(codexChat.id, 'hello');
    assert.equal(x1.text, 'CODEX:hello');
    assert.ok(x1.msg.codexPersistent && x1.msg.codexThreadId && x1.msg.codexTurnId);
    const x2 = await reply(codexChat.id, 'history', { parentId: x1.msg.id });
    assert.equal(x2.text, `THREAD:${x1.msg.codexThreadId} TURNS:1 FIRST:history`);
    // Per-reply usage on a resumed thread counts this reply only.
    assert.equal(x2.msg.usage.outputTokens, 5);
    // Replying to the older message forks the thread right after it.
    const x3 = await reply(codexChat.id, 'history', { parentId: x1.msg.id });
    assert.notEqual(x3.msg.codexThreadId, x1.msg.codexThreadId);
    assert.match(x3.text, /TURNS:1 FIRST:history$/);

    // /status reads the context Codex reported; /compact runs Codex's own compaction.
    const st = (await api('GET', `/api/conversations/${codexChat.id}/status`)).json;
    assert.equal(st.provider, 'codex');
    assert.equal(st.hasSession, true);
    assert.equal(st.context.maxTokens, 110000);
    assert.ok(st.context.totalTokens > 0);
    const compacted = await reply(codexChat.id, '/compact', { parentId: x3.msg.id });
    assert.equal(finalStatus(compacted.events), 'done');
    assert.equal(compacted.msg.parts.find((p) => p.type === 'compact')?.state, 'done');
    assert.equal(compacted.msg.codexThreadId, x3.msg.codexThreadId);

    // /btw forks the thread without touching it.
    const asked = await api('POST', `/api/conversations/${codexChat.id}/btw`, { text: 'btw side' });
    assert.equal(asked.status, 202, asked.text);
    let side;
    for (let i = 0; i < 50; i += 1) {
      side = (await api('GET', `/api/conversations/${codexChat.id}/btw/${asked.json.btw.id}`)).json.btw;
      if (side.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(side.status, 'done', side.error);
    assert.match(side.answer, /^SIDE:thread-\d+:3$/);
    const after = await reply(codexChat.id, 'history', { parentId: compacted.msg.id });
    assert.match(after.text, new RegExp(`^THREAD:${x3.msg.codexThreadId} TURNS:3 `));

    // Moving one chat moves only that chat; the history goes along as text.
    assert.equal((await api('PATCH', `/api/conversations/${claudeChat.id}`, { settings: { runtime: 'codex', model: 'codex-test' } })).status, 200);
    const moved = await reply(claudeChat.id, 'history', { parentId: c2.msg.id });
    assert.equal(moved.msg.provider, 'codex');
    assert.match(moved.text, /FIRST:以下是当前分支的可见文字历史/);
    assert.equal((await api('PUT', '/api/prefs', { runtime: 'claude' })).status, 200);
    const stay = await reply(codexChat.id, 'hello', { parentId: after.msg.id });
    assert.equal(stay.msg.provider, 'codex');

    // Tasks keep their own service too: one made on Codex runs on Codex with Claude as default.
    const made = await api('POST', '/api/tasks', { name: 'codex task', prompt: 'hello', cron: '0 9 * * *', runtime: 'codex' });
    assert.equal(made.status, 201, made.text);
    const plain = await api('POST', '/api/tasks', { name: 'default task', prompt: 'echo x', cron: '0 9 * * *' });
    assert.equal(plain.json.task.provider, 'claude');
    const ran = await api('POST', `/api/tasks/${made.json.task.id}/run`, {});
    assert.equal(ran.status, 200, ran.text);
    const taskConv = ran.json.task.lastConversationId;
    let msg;
    for (let i = 0; i < 50; i += 1) {
      msg = (await api('GET', `/api/conversations/${taskConv}`)).json.conversation.messages.find((x) => x.role === 'assistant');
      if (msg?.status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(msg.provider, 'codex');
    assert.match(msg.parts.find((p) => p.type === 'text').text, /^CODEX:hello\n\n\[这是一次定时执行/);
    // Another service without a model resets the model to that service's default.
    const switched = await api('PATCH', `/api/tasks/${made.json.task.id}`, { runtime: 'claude' });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.tasks.find((t) => t.id === made.json.task.id).provider, 'claude');
    assert.equal((await api('PATCH', `/api/tasks/${made.json.task.id}`, { runtime: 'claude', model: 'codex-test' })).status, 400);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('tasks from before runtimes are pinned by their model once the lists load', async () => {
  const dirs = await makeDirs();
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await mkdir(dirs.dataDir, { recursive: true });
  const legacy = (id, model) => ({ id, name: id, prompt: 'p', cron: '0 9 * * *', enabled: true, model, effort: null, target: 'new', createdBy: 'owner' });
  await writeFile(join(dirs.dataDir, 'tasks.json'), JSON.stringify({ tasks: [
    legacy('11111111-1111-4111-8111-111111111111', 'codex-test'), legacy('22222222-2222-4222-8222-222222222222', 'haiku'),
    legacy('33333333-3333-4333-8333-333333333333', null)] }));
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: dirs.root, codexEmail: '' });
  try {
    const cookie = await login(ctx.port, ctx.password);
    let tasks;
    for (let i = 0; i < 50; i += 1) {
      tasks = (await request(ctx.port, 'GET', '/api/tasks', { cookie })).json.tasks;
      if (tasks.every((t) => t.provider)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(tasks.map((t) => t.provider), ['codex', 'claude', 'claude']);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});
