// 默认 is a choice: the engine decides. It is neither filled in from the preference for new chats nor
// lost by sending, and only a chat that has no choice of its own yet starts from the preference.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createChatSelection } from '../src/routes-chat-selection.js';
import { client, makeDirs, startApp } from './helpers.js';

const rt = { provider: 'claude', account: null };
const { selection } = createChatSelection({
  runtimeOf: () => rt, resolveRuntime: () => rt, serviceOf: () => null, defaultSel: () => ({ model: 'default', effort: 'high' }),
  catalog: { validate: () => ({ value: 'default', efforts: ['low', 'high'] }), find: () => true },
});
const effort = (own, body = {}) => selection({ model: 'default', ...body }, { settings: { ...rt, model: 'default', ...own } }).effort;

test('what a chat runs on: asked for, else its own, else the preference', () => {
  assert.equal(effort({ effort: 'low' }, { effort: 'high' }), 'high');
  assert.equal(effort({ effort: 'low' }, { effort: null }), '', '默认, asked for');
  assert.equal(effort({ effort: null }, { effort: null }), '');
  assert.equal(effort({ effort: 'low' }), 'low');
  assert.equal(effort({ effort: null }), '', '默认, its own: a page from before this version leaves it out');
  assert.equal(effort({}), 'high', 'a new chat');
  assert.throws(() => effort({}, { effort: 'unknown' }), { status: 400 });
});

let dirs;
let ctx;
let c;
before(async () => { dirs = await makeDirs(); ctx = await startApp(dirs); c = await client(ctx); });
after(async () => { await ctx.app.close(); await dirs.cleanup(); });

test('a chat on 默认 stays there after a message, a new answer and an edit, whatever new chats start with', async () => {
  await ctx.app.catalog.probing;
  const { runtimes } = await c.api('GET', '/api/models');
  const model = runtimes[0].models.find((m) => m.efforts.includes('high')).value;
  await c.api('PUT', '/api/prefs', { model, effort: 'high' });
  const { conversation } = await c.api('POST', '/api/conversations', { model, effort: null });
  assert.equal(conversation.settings.effort, null);
  const ask = async (path, body) => {
    const res = await c.api('POST', `/api/conversations/${conversation.id}${path}`, { model, effort: null, ...body });
    assert.equal(res.assistantMessage.requested.effort || null, null, path);
    await c.follow(conversation.id, res.run.id);
    return res;
  };
  const first = await ask('/messages', { text: 'echo 一', parentId: null });
  await ask('/regenerate', { userMessageId: first.userMessage.id });
  await ask('/messages', { text: 'echo 二', parentId: null });
  const { conversation: now } = await c.api('GET', `/api/conversations/${conversation.id}`);
  assert.equal(now.settings.effort, null);
});
