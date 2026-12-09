import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { codexInput, codexModels, codexPermissions, codexProcessConfig } from '../src/codex.js';
import { login, makeDirs, readEvents, request, startApp, textOf, finalStatus } from './helpers.js';

test('Codex content, dynamic models, permissions, and MCP secrets use native boundaries', () => {
  assert.deepEqual(codexInput('hello'), [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(codexInput([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }]), [{ type: 'image', url: 'data:image/png;base64,AA==' }]);
  assert.throws(() => codexInput([{ type: 'document' }]), /附件/);
  assert.deepEqual(codexModels([{ model: 'test', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] }])[0].efforts, ['ultra']);
  assert.deepEqual(codexPermissions(), { approvalPolicy: 'untrusted', sandbox: 'read-only' });
  assert.equal(codexPermissions('acceptEdits').approvalPolicy, 'untrusted');
  assert.equal(codexPermissions('auto').sandbox, 'workspace-write');
  assert.equal(codexPermissions('bypassPermissions').sandbox, 'danger-full-access');
  // Another computer running Windows: no sandbox (its setup needs that desktop), approvals instead.
  assert.deepEqual(codexPermissions('auto', { noSandbox: true }), { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' });
  assert.equal(codexPermissions('bypassPermissions', { noSandbox: true }).approvalPolicy, 'never');
  const processConfig = codexProcessConfig({ codexHome: '/private' }, [{ name: 'test', url: 'http://127.0.0.1/mcp', headers: [{ name: 'Authorization', value: 'private-mcp-token' }] }]);
  assert.equal(processConfig.env.CODEX_HOME, '/private');
  assert.equal(processConfig.env.AW_CODEX_MCP_0_0, 'private-mcp-token');
  assert.equal(processConfig.args.join(' ').includes('private-mcp-token'), false);
  assert.equal(processConfig.env.OPENAI_API_KEY, undefined);
  assert.match(processConfig.args.join(' '), /env_http_headers/);
});

test('Codex provider supports streamed messages, native approvals, queued turns, and stop without replacing history', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [fixture], codexHome: dirs.root });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    assert.equal((await request(ctx.port, 'POST', '/api/providers/codex/check', { body: {} })).status, 401);
    const switched = await api('PUT', '/api/prefs', { provider: 'codex' });
    assert.equal(switched.status, 200, switched.text);
    assert.equal(switched.json.prefs.model, 'codex-test');
    assert.equal((await api('GET', '/api/account')).json.account.plan, 'plus');
    assert.equal((await api('GET', '/api/account')).json.usage.limits[0].percent, 12);
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    let parentId = null;
    const send = text => api('POST', `/api/conversations/${conv}/messages`, { text, parentId });
    const eventsFor = async (sent, callback) => {
      assert.equal(sent.status, 201, sent.text);
      const result = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie, callback);
      parentId = sent.json.assistantMessage.id;
      return result;
    };
    let output = await eventsFor(await send('hello'));
    assert.equal(textOf(output.events), 'CODEX:hello');
    assert.equal(finalStatus(output.events), 'done');
    const first = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.at(-1);
    assert.equal(first.provider, 'codex');
    assert.equal(first.usage.costUsd, null);
    assert.equal(first.usage.inputTokens, 300);
    // The next reply resumes the same Codex thread instead of resending the history as text.
    output = await eventsFor(await send('history'));
    assert.equal(textOf(output.events), `THREAD:${first.codexThreadId} TURNS:1 FIRST:history`);

    for (const [prompt, decision, expected] of [['permission', 'allow', 'ALLOWED'], ['deny', 'deny', 'DENIED'], ['mcp permission', 'allow', 'ALLOWED'], ['mcp form', 'allow', 'ALLOWED'], ['mcp form deny', 'deny', 'DENIED']]) {
      let decided = false;
      output = await eventsFor(await send(prompt), async event => {
        if (event.type === 'part' && event.part.type === 'approval' && !decided) {
          decided = true;
          assert.equal((await api('POST', `/api/conversations/${conv}/approvals/${event.part.id}`, { decision })).status, 200);
        }
      });
      assert.equal(textOf(output.events), expected);
      assert.equal(decided, true);
    }
    output = await eventsFor(await send('question'));
    assert.equal(textOf(output.events), 'UNANSWERED');
    assert.equal(output.events.some(event => event.type === 'part' && event.part.type === 'notice'), true);

    const slow = await send('slow');
    assert.equal((await api('POST', `/api/conversations/${conv}/followups`, { text: 'next' })).status, 201);
    output = await eventsFor(slow);
    assert.equal(textOf(output.events), 'SLOWCODEX:next');
    assert.equal(output.events.filter(event => event.type === 'part' && event.part.type === 'followup').length, 1);

    const stop = await send('slow');
    assert.equal((await api('POST', `/api/conversations/${conv}/stop`, {})).status, 200);
    output = await eventsFor(stop);
    assert.equal(finalStatus(output.events), 'stopped');
    output = await eventsFor(await send('expired'));
    assert.equal(finalStatus(output.events), 'error');
    assert.equal((await api('GET', '/api/providers')).json.providers.find(p => p.id === 'codex').availability.state, 'authentication_required');
    assert.equal((await api('PUT', '/api/prefs', { provider: 'claude' })).status, 200);
    assert.equal((await api('GET', '/api/providers')).json.active, 'claude');
    const history = (await api('GET', `/api/conversations/${conv}`)).json.conversation;
    assert.equal(history.messages.some(message => message.id === first.id), true);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('A missing Codex login cannot replace the configured Claude provider', async () => {
  const dirs = await makeDirs();
  const fixture = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [fixture, '--logged-out'], codexHome: dirs.root });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const result = await request(ctx.port, 'PUT', '/api/prefs', { body: { provider: 'codex' }, cookie });
    assert.equal(result.status, 409);
    assert.equal((await request(ctx.port, 'GET', '/api/providers', { cookie })).json.active, 'claude');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});
