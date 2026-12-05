import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../src/fsutil.js';
import { join } from 'node:path';
import {
  acpContent, geminiContext, geminiModels, geminiSessionPlan, historyText, normalizeGeminiUsage, GeminiService,
} from '../src/gemini.js';
import { login, makeDirs, readEvents, request, startApp, textOf, finalStatus } from './helpers.js';

test('ACP content conversion refuses unsupported blocks instead of dropping attachments', () => {
  assert.deepEqual(acpContent('hello'), [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(acpContent([{ type: 'image', source: { type: 'base64', data: 'AA==', media_type: 'image/png' } }]), [{ type: 'image', data: 'AA==', mimeType: 'image/png' }]);
  assert.throws(() => acpContent([{ type: 'document' }]), /附件/);
  assert.deepEqual(geminiModels({ models: { availableModels: [{ modelId: 'claude-other', name: 'Other' }] } }), []);
});

test('history replay follows only the selected branch', () => {
  const conv = { messages: [
    { id: 'a', role: 'user', parts: [{ type: 'text', text: 'root' }] },
    { id: 'b', parentId: 'a', role: 'assistant', parts: [{ type: 'text', text: 'chosen' }] },
    { id: 'c', parentId: 'a', role: 'assistant', parts: [{ type: 'text', text: 'other branch' }] },
  ] };
  assert.equal(historyText(conv, 'b'), 'user: root\n\nassistant: chosen');
});

test('Gemini usage normalization converts remaining fractions and drops epoch-zero reset times', () => {
  const parsed = normalizeGeminiUsage({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.767, reset_time: '2026-12-11T09:14:27Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.895, reset_time: '2026-12-05T04:12:39Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  assert.equal(parsed.available, true);
  assert.equal(parsed.limits.length, 3);
  assert.deepEqual(parsed.limits[0], {
    kind: 'gemini-5h', group: 'session', name: 'Gemini 5 小时额度', percent: 10, severity: 'normal', resetsAt: '2026-12-05T04:12:39.000Z',
  });
  assert.equal(parsed.limits[1].name, 'Gemini 每周额度');
  assert.equal(parsed.limits[1].percent, 23);
  assert.equal(parsed.limits[2].name, '第三方模型（Claude/GPT） 5 小时额度');
  assert.equal(parsed.limits[2].percent, 0);
  assert.equal(parsed.limits[2].resetsAt, null);
  assert.deepEqual(normalizeGeminiUsage({}), { available: false, limits: [] });
});

test('Gemini session plan resumes only from the active tip and context reports percentage', () => {
  const m = (id, parentId, extra = {}) => ({ id, parentId, role: id.startsWith('a') ? 'assistant' : 'user', ...extra });
  const conv = {
    tips: { 'gemini:s1': 'a2' },
    messages: [
      m('u1', null), m('a1', 'u1', { provider: 'gemini', geminiSessionId: 's1' }),
      m('u2', 'a1'), m('a2', 'u2', { provider: 'gemini', geminiSessionId: 's1' }),
      m('a3', 'u2', { provider: 'claude', sessionId: 'c1' }),
    ],
  };
  assert.deepEqual(geminiSessionPlan(conv, 'a2'), { mode: 'resume', sessionId: 's1' });
  assert.deepEqual(geminiSessionPlan(conv, 'a1'), { mode: 'new' });
  assert.deepEqual(geminiSessionPlan(conv, 'a3'), { mode: 'new' });
  assert.deepEqual(geminiSessionPlan(conv, null), { mode: 'new' });
  assert.deepEqual(geminiContext({ geminiContext: { totalTokens: 2500, maxTokens: 10000 }, modelUsed: 'gemini-test-high' }), {
    totalTokens: 2500, maxTokens: 10000, percentage: 25, model: 'gemini-test-high', categories: [],
  });
  assert.equal(geminiContext({}), null);
});

test('Google validation errors do not diagnose an uncompleted phone scan or an account ban', async () => {
  const dirs = await makeDirs();
  const service = new GeminiService({ configDir: dirs.configDir });
  try {
    for (const message of ['403 VALIDATION_REQUIRED', 'Verification Required', 'Verify your account to continue.']) {
      const state = await service.noteFailure(new Error(message));
      assert.equal(state.state, 'verification_required');
      assert.match(state.message, /VALIDATION_REQUIRED/);
      assert.doesNotMatch(state.message, /要求完成设备验证|封禁/);
    }
    assert.equal((await service.noteFailure(new Error('403 FORBIDDEN'))).state, 'error');
    // Ready state stays persistent across restarts.
    await service.setAvailability('ready', 'ok');
    await writeJsonAtomic(join(dirs.configDir, 'gemini-state.json'), {
      state: 'ready', message: 'ok', checkedAt: new Date(Date.now() - 3600_000).toISOString(),
    });
    const reloaded = new GeminiService({ configDir: dirs.configDir });
    await reloaded.load();
    assert.equal(reloaded.availability.state, 'ready');
  } finally { await dirs.cleanup(); }
});

test('Gemini provider switching, quota/tier, session resume, auto mode fallback, tool formatting, /status, and verification errors', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root, geminiEmail: 'gemini@example.test' });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    assert.equal((await request(ctx.port, 'GET', '/api/providers')).status, 401);
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
    assert.equal((await api('GET', '/api/providers')).json.providers[1].availability.state, 'unknown');
    assert.equal((await api('PUT', '/api/prefs', { provider: 'unknown' })).status, 400);
    const switched = await api('PUT', '/api/prefs', { provider: 'gemini' });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.prefs.model, 'gemini-test-high');
    assert.equal((await api('GET', '/api/models')).json.models[0].value, 'gemini-test-high');

    const acct = (await api('GET', '/api/account')).json;
    assert.equal(acct.account.email, 'gemini@example.test');
    assert.equal(acct.account.plan, 'Google AI Pro');
    assert.equal(acct.usage.available, true);
    assert.equal(acct.usage.limits[0].name, 'Gemini 5 小时额度');
    assert.equal(acct.usage.limits[0].percent, 11);

    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    let parentId = null;
    const send = (text, extra = {}) => api('POST', `/api/conversations/${conv}/messages`, { text, parentId, ...extra });
    const eventsFor = async (sent, cb) => {
      assert.equal(sent.status, 201, sent.text);
      const res = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie, cb);
      parentId = sent.json.assistantMessage.id;
      return res;
    };

    // Default permissionMode is 'auto'; ACP lacks 'auto' and falls back to 'accept-edits' instead of failing.
    let output = await eventsFor(await send('state'));
    assert.match(textOf(output.events), /TURNS:1 MODE:accept-edits HAS_SYS:true FIRST:state/);
    assert.equal(finalStatus(output.events), 'done');
    const msg1 = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.at(-1);
    assert.equal(msg1.provider, 'gemini');
    assert.equal(msg1.usage.inputTokens, 120);
    assert.equal(msg1.usage.outputTokens, 30);

    // Second turn resumes the same ACP session without replaying history text.
    output = await eventsFor(await send('state'));
    assert.match(textOf(output.events), new RegExp(`SID:${msg1.geminiSessionId} TURNS:2 .*FIRST:state`));

    // Tool call output is extracted cleanly instead of raw JSON array.
    output = await eventsFor(await send('tool'));
    assert.equal(textOf(output.events), 'TOOL_OK');
    const toolMsg = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.at(-1);
    const toolPart = toolMsg.parts.find((p) => p.type === 'tool');
    assert.equal(toolPart.output, 'hello file');
    assert.ok(toolPart.at);

    // /status returns context window and accumulated token spend for Gemini.
    const st = (await api('GET', `/api/conversations/${conv}/status`)).json;
    assert.equal(st.provider, 'gemini');
    assert.equal(st.hasSession, true);
    assert.equal(st.context.maxTokens, 1048576);
    assert.ok(st.context.totalTokens > 0);
    assert.equal(st.spend.branch.replies, 3);
    assert.equal(st.spend.branch.inputTokens, 360);

    // Branching from an older message starts a fresh session instead of mutating the newer tip.
    output = await eventsFor(await send('state', { parentId: msg1.id }), undefined);
    assert.match(textOf(output.events), /TURNS:1 /);
    assert.doesNotMatch(textOf(output.events), new RegExp(`SID:${msg1.geminiSessionId}`));

    let decided = false;
    output = await eventsFor(await send('ask permission'), async (ev) => {
      if (ev.type === 'part' && ev.part.type === 'approval' && !decided) {
        decided = true;
        const result = await api('POST', `/api/conversations/${conv}/approvals/${ev.part.id}`, { decision: 'allow' });
        assert.equal(result.status, 200, result.text);
      }
    });
    assert.equal(textOf(output.events), 'ALLOWED');

    const slowSent = await send('slow');
    assert.equal((await api('POST', `/api/conversations/${conv}/followups`, { text: 'next' })).status, 201);
    output = await eventsFor(slowSent);
    assert.match(textOf(output.events), /SLOWGEMINI:next/);
    assert.equal(output.events.filter((e) => e.type === 'part' && e.part.type === 'followup').length, 1);

    output = await eventsFor(await send('verification'));
    assert.equal(finalStatus(output.events), 'error');
    assert.match(output.events.find((e) => e.type === 'status' && e.error).error, /VALIDATION_REQUIRED/);

    assert.equal((await api('POST', `/api/conversations/${conv}/messages`, { text: 'blocked' })).status, 409);
    assert.equal((await api('PUT', '/api/prefs', { provider: 'claude' })).status, 200);
    assert.equal((await api('PUT', '/api/prefs', { provider: 'gemini' })).status, 409);
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('verification-required account is visible but cannot replace Claude or create a broken chat', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  await writeJsonAtomic(join(dirs.configDir, 'gemini-state.json'), { state: 'verification_required', message: 'Google 设备验证未通过', checkedAt: new Date().toISOString() });
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const data = (await api('GET', '/api/providers')).json;
    assert.equal(data.active, 'claude');
    assert.equal(data.providers[1].availability.state, 'verification_required');
    assert.match(data.providers[1].availability.message, /VALIDATION_REQUIRED/);
    assert.doesNotMatch(data.providers[1].availability.message, /Google 设备验证未通过/);
    assert.equal((await api('PUT', '/api/prefs', { provider: 'gemini' })).status, 409);
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
    assert.equal((await api('POST', '/api/providers/gemini/check', {})).json.availability.state, 'verification_required');
    assert.equal((await request(ctx.port, 'POST', '/api/providers/gemini/check', { body: {} })).status, 401);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('Gemini stop keeps the existing Claude route intact', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    await api('PUT', '/api/prefs', { provider: 'gemini' });
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const sent = await api('POST', `/api/conversations/${conv}/messages`, { text: 'slow' });
    assert.equal((await api('POST', `/api/conversations/${conv}/stop`, {})).status, 200);
    const output = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
    assert.equal(finalStatus(output.events), 'stopped');

    assert.equal((await api('PUT', '/api/prefs', { provider: 'claude' })).status, 200);
    assert.equal((await api('GET', '/api/models')).json.models.some((x) => x.value === 'gemini-test-high'), false);
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});
