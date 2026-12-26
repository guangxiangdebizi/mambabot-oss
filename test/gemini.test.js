import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../src/fsutil.js';
import { join } from 'node:path';
import {
  acpContent, applyGeminiDefaultEffort, geminiModels, historyText, nearestGeminiEffort,
  normalizeAcpTool, normalizeGeminiUsage, resolveGeminiSelection, splitGeminiModelId, GeminiService,
} from '../src/gemini.js';
import { login, makeDirs, readEvents, request, startApp, textOf, finalStatus } from './helpers.js';

test('ACP content conversion, base-model + effort grouping, quota parsing, and tool normalization', () => {
  assert.deepEqual(acpContent('hello'), [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(acpContent([{ type: 'image', source: { type: 'base64', data: 'AA==', media_type: 'image/png' } }]), [{ type: 'image', data: 'AA==', mimeType: 'image/png' }]);
  assert.throws(() => acpContent([{ type: 'document' }]), /附件/);

  assert.deepEqual(splitGeminiModelId('gemini-4-neon-xhigh'), { base: 'gemini-4-neon', effort: 'xhigh' });
  assert.deepEqual(splitGeminiModelId('gemini-pro-orchestrator-neon'), { base: 'gemini-pro-orchestrator-neon', effort: null });

  const listed = geminiModels({ models: { availableModels: [{ modelId: 'claude-other', name: 'Other' }, { modelId: 'gemini-x', name: 'X' }] } });
  assert.deepEqual(listed.map((m) => m.value), ['gemini-x', 'claude-other']);
  assert.match(listed[1].description, /^Anthropic · /);

  const grouped = geminiModels({
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
        { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
        { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
        { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
    ],
  }, { blocked: new Set(['claude-opus-5-5-low']) });
  assert.deepEqual(grouped.map((m) => [m.value, m.efforts]), [
    ['gemini-4-neon', ['low', 'high', 'xhigh']],
    ['gemini-4-carbon', ['medium', 'high']],
    ['gemini-pro-orchestrator', []],
    ['claude-opus-5-5', ['high']],
  ]);
  assert.equal(resolveGeminiSelection(grouped, null, 'gemini-4-neon', 'xhigh').modelId, 'gemini-4-neon-xhigh');
  assert.equal(resolveGeminiSelection(grouped, null, 'gemini-4-neon', null, { defaultEffort: 'xhigh' }).modelId, 'gemini-4-neon-xhigh');
  assert.equal(resolveGeminiSelection(grouped, null, 'gemini-4-carbon', null, { defaultEffort: 'xhigh' }).modelId, 'gemini-4-carbon-high');
  assert.equal(nearestGeminiEffort('xhigh', ['low', 'medium', 'high']), 'high');
  assert.equal(nearestGeminiEffort('low', ['medium', 'high']), 'medium');
  const projected = applyGeminiDefaultEffort(grouped, 'xhigh');
  assert.equal(projected.find((m) => m.value === 'gemini-4-neon').defaultEffort, 'xhigh');
  assert.equal(projected.find((m) => m.value === 'gemini-4-carbon').defaultEffort, 'high');
  assert.equal(projected.find((m) => m.value === 'gemini-pro-orchestrator').defaultEffort, undefined);
  assert.deepEqual(resolveGeminiSelection(grouped, null, 'gemini-4-carbon-medium', null), {
    model: 'gemini-4-carbon', effort: 'medium', modelId: 'gemini-4-carbon-medium',
  });

  const usage = normalizeGeminiUsage('Notice: check ok\n{"command":{"data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.004,"reset_time":"2026-12-09T05:00:00Z"},{"id":"gemini-weekly","window":"weekly","remaining_fraction":0,"reset_time":"2026-12-15T16:00:00Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}', 'Google AI Ultra');
  assert.equal(usage.available, true);
  assert.equal(usage.limits[0].percent, 99, '0.4% left is not 100% exhausted');
  assert.equal(usage.limits[1].percent, 100);
  assert.equal(usage.limits[1].exhausted, true);
  assert.equal(usage.limits[2].resetsAt, null, '1970 sentinel reset_time becomes null');
  assert.equal(usage.limits[2].idle, true);

  assert.deepEqual(normalizeAcpTool({ kind: 'execute', title: 'List files', rawInput: { command: 'ls -la' } }), {
    name: 'Bash', summary: 'List files', detail: 'ls -la',
  });
  assert.equal(normalizeAcpTool({ title: 'assistant-media: show_file', rawInput: { path: '/tmp/a.pdf' } }).name, 'mcp__assistant-media__show_file');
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

test('Antigravity provider switching, grouped models + effort, quota, session resume, /btw, /status, tools, and allow_run', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root, geminiEmail: 'gemini@example.test' });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    assert.equal((await request(ctx.port, 'GET', '/api/providers')).status, 401);
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
    assert.equal((await api('PUT', '/api/prefs', { provider: 'unknown' })).status, 400);

    // Live Antigravity quota can be inspected via ?runtime=gemini even while Claude is the default!
    const peekUsage = (await api('GET', '/api/account?runtime=gemini')).json;
    assert.equal(peekUsage.account.email, 'gemini@example.test');
    assert.equal(peekUsage.usage.available, true);
    assert.equal(peekUsage.usage.limits.length, 4);
    assert.equal(peekUsage.usage.limits[0].percent, 28);
    assert.equal(peekUsage.usage.limits[2].idle, true);

    const switched = await api('PUT', '/api/prefs', { provider: 'gemini' });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.prefs.model, 'gemini-test');
    assert.equal(switched.json.prefs.effort, 'high');
    const modelsData = (await api('GET', '/api/models')).json;
    assert.deepEqual(modelsData.models.map((m) => m.value), ['gemini-test', 'gemini-pro-orchestrator', 'claude-test', 'claude-opus-5-5']);
    assert.deepEqual(modelsData.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(modelsData.models[3].efforts, ['high'], 'claude-opus-5-5-low is filtered out');

    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const send = (text, extra = {}) => api('POST', `/api/conversations/${conv}/messages`, { text, ...extra });
    const eventsFor = async (sent, cb) => {
      assert.equal(sent.status, 201, sent.text);
      return readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie, cb);
    };

    // Turn 1: system prompt appended via _meta (no bloated text prefix), native ACP session persisted.
    let sent = await send('session info');
    let output = await eventsFor(sent);
    const turn1Text = textOf(output.events);
    assert.match(turn1Text, /^SID:fake-agy-[\w-]+ PRIOR:0 SYS:true PARTS:1$/);
    const turn1Id = sent.json.assistantMessage.id;

    // Turn 2 on tip: natively resumes the ACP session (`PRIOR:1`) without re-sending visible history.
    sent = await send('session info', { parentId: turn1Id, effort: 'xhigh' });
    output = await eventsFor(sent);
    assert.match(textOf(output.events), /^SID:fake-agy-[\w-]+ PRIOR:1 SYS:true PARTS:1$/);
    const turn2Id = sent.json.assistantMessage.id;

    // Explicit effort selection resolves to `gemini-test-xhigh` without false model mismatch notices.
    sent = await send('which model', { parentId: turn2Id, model: 'gemini-test', effort: 'xhigh' });
    output = await eventsFor(sent);
    assert.equal(textOf(output.events), 'MODEL:gemini-test-xhigh');
    assert.equal(output.events.some((e) => e.type === 'part' && e.part.type === 'notice'), false);
    const turn3Id = sent.json.assistantMessage.id;

    // Legacy flat variant IDs (e.g. `claude-test-medium`) remain 100% compatible.
    sent = await send('which model', { parentId: turn3Id, model: 'claude-test-medium' });
    output = await eventsFor(sent);
    assert.equal(textOf(output.events), 'MODEL:claude-test-medium');
    const turn4Id = sent.json.assistantMessage.id;

    // Normalized `Bash` tool calls appear in the conversation's `/commands` terminal endpoint.
    sent = await send('run bash tool', { parentId: turn4Id });
    output = await eventsFor(sent);
    assert.equal(textOf(output.events), 'TOOL_OK');
    const cmds = (await api('GET', `/api/conversations/${conv}/commands`)).json.commands;
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0].command, 'List workspace');
    const turn5Id = sent.json.assistantMessage.id;

    // `/status` reports live context window from ACP `usage_update`.
    const st = (await api('GET', `/api/conversations/${conv}/status`)).json;
    assert.equal(st.provider, 'gemini');
    assert.equal(st.hasSession, true);
    assert.equal(st.context.totalTokens, 14200);
    assert.equal(st.context.maxTokens, 1000000);

    // `/btw` side question runs in a read-only forked ACP session (`plan` mode) without touching the main session!
    const asked = await api('POST', `/api/conversations/${conv}/btw`, { text: 'btw side' });
    assert.equal(asked.status, 202, asked.text);
    let side;
    for (let i = 0; i < 60; i += 1) {
      side = (await api('GET', `/api/conversations/${conv}/btw/${asked.json.btw.id}`)).json.btw;
      if (side.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(side.status, 'done', side.error);
    assert.equal(side.answer, 'AGY_SIDE:true:5:plan');

    // Per-run `allow_run` ("本次回复内都允许") auto-approves the 2nd command with `allow_once` (never leaking `allow_always`!).
    sent = await send('ask permission', { parentId: turn5Id });
    let decided = false;
    output = await eventsFor(sent, async (ev) => {
      if (ev.type === 'part' && ev.part.type === 'approval' && !decided) {
        decided = true;
        assert.equal(ev.part.canAllowForRun, true);
        const result = await api('POST', `/api/conversations/${conv}/approvals/${ev.part.id}`, { decision: 'allow_run' });
        assert.equal(result.status, 200, result.text);
      }
    });
    assert.equal(textOf(output.events), 'ALLOWED');
    assert.equal(output.events.filter((e) => e.type === 'part' && e.part.type === 'approval' && e.part.state === 'pending').length, 1);

    sent = await send('slow');
    assert.equal((await api('POST', `/api/conversations/${conv}/followups`, { text: 'next' })).status, 201);
    output = await eventsFor(sent);
    assert.match(textOf(output.events), /SLOWGEMINI:next/);

    sent = await send('mention verification');
    output = await eventsFor(sent);
    assert.equal(finalStatus(output.events), 'done');
    assert.equal((await api('GET', '/api/providers')).json.providers[1].availability.state, 'ready');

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

test('a sign-in that is over ends the reply as failed; an answer that only quotes the notice does not', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root, geminiEmail: 'gemini@example.test' });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    assert.equal((await api('PUT', '/api/prefs', { provider: 'gemini' })).status, 200);
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const ask = async (text) => {
      const sent = await api('POST', `/api/conversations/${conv}/messages`, { text });
      assert.equal(sent.status, 201, sent.text);
      return (await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie)).events;
    };
    assert.equal(finalStatus(await ask('mention sign-out')), 'done');
    const events = await ask('sign-out');
    assert.equal(finalStatus(events), 'error');
    assert.match(events.find((e) => e.type === 'status' && e.error).error, /登录已失效，需要重新登录：Authentication expired/);
    const { availability } = (await api('GET', '/api/providers')).json.providers.find((p) => p.id === 'gemini');
    assert.equal(availability.state, 'authentication_required');
    assert.equal((await api('POST', `/api/conversations/${conv}/messages`, { text: 'again' })).status, 409);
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

test('Antigravity stop keeps the existing Claude route intact', async () => {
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
    assert.equal((await api('GET', '/api/models')).json.models.some((x) => x.value === 'gemini-test'), false);
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('Antigravity shows the account and plan the CLI is actually signed in with, not the env labels', async () => {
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
    assert.match(g.email, /^real@example\.test/);
    assert.match(g.webUrl, /authuser=real%40example\.test/);
    assert.equal((await api('PUT', '/api/prefs', { provider: 'gemini' })).status, 200);
    const account = (await api('GET', '/api/account?refresh=1')).json;
    assert.equal(account.account.email, 'real@example.test');
    assert.equal(account.account.plan, 'Fake Starter Tier');
    assert.doesNotMatch(JSON.stringify(account), /secret-/);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('after a restart Antigravity can be picked and used before any manual check, and checks itself', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  const opts = { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirs.root, geminiEmail: 'gemini@example.test' };
  let ctx = await startApp(dirs, opts);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const rt = (await api('GET', '/api/models')).json.runtimes.find((r) => r.id === 'gemini');
    assert.equal(rt.available, true, rt.message);
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const sent = await api('POST', `/api/conversations/${conv}/messages`, { text: 'hello', runtime: 'gemini' });
    assert.equal(sent.status, 201, sent.text);
    const output = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
    assert.equal(textOf(output.events), 'GEMINI:hello');
  } finally { await ctx.app.close(); }
  ctx = await startApp(dirs, { ...opts, autoCheckServices: true });
  try {
    const cookie = await login(ctx.port, ctx.password);
    let state;
    for (let i = 0; i < 100 && state !== 'ready'; i += 1) {
      state = (await request(ctx.port, 'GET', '/api/providers', { cookie })).json.providers.find((p) => p.id === 'gemini').availability.state;
      if (state !== 'ready') await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(state, 'ready', 'checked in the background after the restart');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('Gemini mode negotiation, /compact, multi-account AW_GEMINI_ACCOUNTS zombie hiding, and @google/gemini-cli env auth', async () => {
  const { buildGeminiEnv, detectGeminiFlavor, resolveGeminiMode } = await import('../src/gemini-protocol.js');
  const { parseGeminiAccounts } = await import('../src/claude-accounts.js');

  // PR #16: `auto` falls back to `accept-edits` when `auto` is absent from `availableModes`
  assert.equal(resolveGeminiMode({ modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] } }, 'auto'), 'accept-edits');
  assert.equal(resolveGeminiMode({ modes: { availableModes: [{ id: 'default' }] } }, 'auto'), 'default');
  assert.equal(resolveGeminiMode({ modes: { availableModes: [{ id: 'default' }, { id: 'accept-edits' }] } }, 'bypassPermissions'), null);

  // Issue #15: `@google/gemini-cli` flavor & API key / Vertex AI env isolation
  assert.equal(detectGeminiFlavor({ geminiBin: '/usr/local/bin/gemini' }), 'gemini-cli');
  assert.equal(detectGeminiFlavor({ geminiBin: '/opt/agy/bin/agy' }), 'agy');
  const agyEnv = buildGeminiEnv({ geminiBin: '/opt/agy' }, {}, { GEMINI_API_KEY: 'leak' });
  assert.equal(agyEnv.GEMINI_API_KEY, undefined);
  const gcliEnv = buildGeminiEnv({ geminiBin: '/usr/bin/gemini', geminiApiKey: 'test-key-123' }, {}, {});
  assert.equal(gcliEnv.GEMINI_API_KEY, 'test-key-123');
  assert.throws(() => buildGeminiEnv({ geminiBin: '/usr/bin/gemini', geminiAuth: 'vertex' }, {}, {}), /GOOGLE_CLOUD_PROJECT/);

  // Issue #14 + #13: multiple Gemini accounts (hiding unauthenticated secondary slot) + `/compact`
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
  const dirA = join(dirs.root, 'gem-ultra');
  const dirB = join(dirs.root, 'gem-logged-in-2');
  const dirZombie = join(dirs.root, 'gem-zombie');
  await writeJsonAtomic(join(dirA, 'antigravity-cli', 'antigravity-oauth-token'), { access_token: 'tok-a', id_token_email: 'ultra@example.test' });
  await writeJsonAtomic(join(dirB, 'antigravity-cli', 'antigravity-oauth-token'), { access_token: 'tok-b', id_token_email: 'second@example.test' });
  const geminiAccounts = parseGeminiAccounts(`Ultra|${dirA},Second|${dirB},Zombie|${dirZombie}`, dirs.root);
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: dirA, geminiAccounts });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const gAccts = (await api('GET', '/api/gemini-accounts')).json.accounts;
    assert.deepEqual(gAccts.map((a) => a.name), ['Ultra', 'Second'], 'unauthenticated Zombie slot stays hidden');

    const models = (await api('GET', '/api/models')).json;
    const gemRts = models.runtimes.filter((r) => r.provider === 'gemini');
    assert.equal(gemRts.length, 2);
    assert.equal(gemRts[0].features.compact, true);

    const conv = (await api('POST', '/api/conversations', { runtime: `gemini:${dirB}` })).json.conversation.id;
    const turn1 = await api('POST', `/api/conversations/${conv}/messages`, { text: 'first turn' });
    assert.equal(turn1.status, 201, turn1.text);
    await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${turn1.json.run.id}&after=0`, cookie);

    const compacted = await api('POST', `/api/conversations/${conv}/messages`, {
      text: '/compact',
      parentId: turn1.json.assistantMessage.id,
    });
    assert.equal(compacted.status, 201, compacted.text);
    const evs = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${compacted.json.run.id}&after=0`, cookie);
    assert.equal(finalStatus(evs.events), 'done');
    const full = (await api('GET', `/api/conversations/${conv}`)).json.conversation;
    const last = full.messages.at(-1);
    const cp = last.parts.find((p) => p.type === 'compact');
    assert.equal(cp?.state, 'done');
    assert.ok(cp?.summary);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});
