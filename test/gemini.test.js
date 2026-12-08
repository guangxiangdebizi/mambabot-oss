import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../src/fsutil.js';
import { join } from 'node:path';
import { acpContent, geminiModels, historyText, GeminiService } from '../src/gemini.js';
import { login, makeDirs, readEvents, request, startApp, textOf, finalStatus } from './helpers.js';

test('ACP content conversion refuses unsupported blocks instead of dropping attachments', () => {
  assert.deepEqual(acpContent('hello'), [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(acpContent([{ type: 'image', source: { type: 'base64', data: 'AA==', media_type: 'image/png' } }]), [{ type: 'image', data: 'AA==', mimeType: 'image/png' }]);
  assert.throws(() => acpContent([{ type: 'document' }]), /附件/);
  const listed = geminiModels({ models: { availableModels: [{ modelId: 'claude-other', name: 'Other' }, { modelId: 'gemini-x', name: 'X' }] } });
  assert.deepEqual(listed.map((m) => m.value), ['gemini-x', 'claude-other']);
  assert.match(listed[1].description, /^Anthropic · /);
});

test('history replay follows only the selected branch', () => {
  const conv = { messages: [
    { id: 'a', role: 'user', parts: [{ type: 'text', text: 'root' }] },
    { id: 'b', parentId: 'a', role: 'assistant', parts: [{ type: 'text', text: 'chosen' }] },
    { id: 'c', parentId: 'a', role: 'assistant', parts: [{ type: 'text', text: 'other branch' }] },
  ] };
  assert.equal(historyText(conv, 'b'), 'user: root\n\nassistant: chosen');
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
  } finally { await dirs.cleanup(); }
});

test('Gemini provider switching, streaming, approvals, queued followups, stop, and verification errors', async () => {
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
    assert.equal((await api('GET', '/api/account')).json.account.email, 'gemini@example.test');
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const send = (text) => api('POST', `/api/conversations/${conv}/messages`, { text });
    const eventsFor = async (sent, cb) => {
      assert.equal(sent.status, 201, sent.text);
      return readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie, cb);
    };
    let sent = await send('hello');
    let output = await eventsFor(sent);
    assert.equal(textOf(output.events), 'GEMINI:hello');
    assert.equal(finalStatus(output.events), 'done');
    assert.equal((await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.at(-1).provider, 'gemini');

    sent = await send('ask permission');
    let decided = false;
    output = await eventsFor(sent, async (ev) => {
      if (ev.type === 'part' && ev.part.type === 'approval' && !decided) {
        decided = true;
        const result = await api('POST', `/api/conversations/${conv}/approvals/${ev.part.id}`, { decision: 'allow' });
        assert.equal(result.status, 200, result.text);
      }
    });
    assert.equal(textOf(output.events), 'ALLOWED');

    sent = await send('slow');
    assert.equal((await api('POST', `/api/conversations/${conv}/followups`, { text: 'next' })).status, 201);
    output = await eventsFor(sent);
    assert.match(textOf(output.events), /SLOWGEMINI:next/);
    assert.equal(output.events.filter((e) => e.type === 'part' && e.part.type === 'followup').length, 1);

    sent = await send('verification');
    output = await eventsFor(sent);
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

test('Gemini shows the account and plan the CLI is actually signed in with, not the env labels', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  await writeJsonAtomic(join(dirs.root, 'antigravity-cli', 'antigravity-oauth-token'),
    { token: { access_token: 'secret-access', refresh_token: 'secret-refresh' }, auth_method: 'personal', id_token_email: 'real@example.test' });
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root,
    geminiEmail: 'stale@example.test', geminiPlan: 'Stale Plan' });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const providers = (await api('GET', '/api/providers')).json.providers;
    const g = providers.find((p) => p.id === 'gemini');
    assert.equal(g.email, 'real@example.test');
    assert.match(g.webUrl, /authuser=real%40example\.test/);
    assert.equal((await api('PUT', '/api/prefs', { provider: 'gemini' })).status, 200);
    const account = (await api('GET', '/api/account?refresh=1')).json;
    assert.equal(account.account.email, 'real@example.test');
    assert.equal(account.account.plan, 'Fake Starter Tier');
    assert.doesNotMatch(JSON.stringify(account), /secret-/);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('Gemini lists every model the Antigravity plan offers and runs the chosen Claude model through it', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root, geminiEmail: 'gemini@example.test' });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const switched = await api('PUT', '/api/prefs', { provider: 'gemini' });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.prefs.model, 'gemini-test-high');
    const models = (await api('GET', '/api/models')).json.models;
    assert.deepEqual(models.map((m) => m.value), ['gemini-test-high', 'claude-test-high']);
    const check = await api('POST', '/api/providers/gemini/check', {});
    assert.equal(check.json.availability.state, 'ready', check.text);
    const picked = await api('PUT', '/api/prefs', { provider: 'gemini', model: 'claude-test-high' });
    assert.equal(picked.status, 200, picked.text);
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const sent = await api('POST', `/api/conversations/${conv}/messages`, { text: 'which model' });
    assert.equal(sent.status, 201, sent.text);
    const output = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
    assert.equal(textOf(output.events), 'MODEL:claude-test-high');
    assert.equal(finalStatus(output.events), 'done');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});
