import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { login, makeDirs, request, startApp, readEvents, textOf, finalStatus } from './helpers.js';
import { ACP_ADAPTERS, acpConfig, runnerKey } from '../src/acp-adapters.js';
import { parseRuntime } from '../src/runtimes.js';
import { managedSpawnOptions } from '../src/proc.js';
import { computeContextMeter } from '../src/context-meter.js';
import { usageServiceOf } from '../src/plan-usage.js';

const fixture = fileURLToPath(new URL('./fixtures/acp-example.mjs', import.meta.url));

test('ACP without a quota or meter does not inherit the Claude account', async () => {
  const rt = { provider: 'qwen', id: 'qwen', available: true };
  const none = usageServiceOf({ resolveRuntime: () => rt, serviceOf: () => ({ get: async () => ({}) }), accountService: () => assert.fail('wrong account') }, 'qwen');
  assert.equal(none, null);
  const conv = { settings: rt, messages: [] };
  assert.equal(computeContextMeter(conv).state, 'unsupported');
});

test('ACP registry: old aliases, isolated local/remote opt-in and no fallback for unknown ids', () => {
  assert.deepEqual(acpConfig({}), { acpProviders: [], remoteAcpProviders: [] });
  assert.throws(() => acpConfig({ AW_ACP_PROVIDERS: 'unsupported' }), /未知/);
  assert.equal(parseRuntime('agy@pc').provider, 'gemini');
  assert.equal(parseRuntime('other@pc'), null);
  assert.throws(() => runnerKey('other', {}, false));
  for (const { id } of ACP_ADAPTERS) {
    assert.deepEqual(parseRuntime(id), { provider: id, account: null });
    assert.deepEqual(parseRuntime(id + '@pc'), { provider: id, account: null, machine: 'pc' });
    assert.equal(parseRuntime(id + ':unknown'), null);
    const cfg = acpConfig({ AW_REMOTE_ACP_PROVIDERS: id });
    assert.equal(runnerKey(id, cfg, true), id);
    assert.throws(() => runnerKey(id, cfg, false));
  }
});

test('ACP opt-in API: two turns, model selection, default switch, one-shot trace, no replay leakage', async () => {
  const dirs = await makeDirs();
  const calls = [];
  const ctx = await startApp(dirs, {
    acpProviders: ['qwen'], remoteAcpProviders: [],
    acpSpawn(bin, args, opts) {
      calls.push([bin, ...args]);
      return spawn(process.execPath, [fixture], managedSpawnOptions({ ...opts, windowsHide: true }));
    },
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const trace = '/api/acp/diagnostics';
    assert.equal((await request(ctx.port, 'GET', trace)).status, 401);
    assert.equal((await api('GET', trace)).json.state, 'off');
    const ok = await api('POST', '/api/providers/qwen/check', {});
    assert.equal(ok.json.availability?.state, 'ready', ok.text);
    assert.equal((await api('POST', '/api/providers/kimi/check', {})).status, 404);
    const switched = await api('PUT', '/api/prefs', { provider: 'qwen' });
    assert.equal(switched.status, 200, switched.text);
    const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
    const send = async (body) => {
      const sent = await api('POST', '/api/conversations/' + conv + '/messages', body);
      assert.equal(sent.status, 201, sent.text);
      assert.equal(sent.json.assistantMessage.provider, 'qwen');
      const output = await readEvents(ctx.port, '/api/conversations/' + conv + '/events?run=' + sent.json.run.id + '&after=0', cookie);
      assert.equal(finalStatus(output.events), 'done', JSON.stringify(output.events));
      return { id: sent.json.assistantMessage.id, text: textOf(output.events) };
    };
    const first = await send({ text: 'sample', model: 'large' });
    assert.equal(first.text, 'new:large');
    assert.equal((await api('PUT', '/api/prefs', { provider: 'claude' })).status, 200);
    assert.equal((await api('POST', trace, { action: 'start' })).json.state, 'listening');
    const second = await send({ text: 'secret@example.invalid', parentId: first.id });
    assert.equal(second.text, 'restored:large');
    assert.ok(calls.length >= 3 && calls.every((x) => x.join(' ') === 'qwen --acp'));
    const data = await api('GET', trace);
    assert.equal(data.json.state, 'complete', data.text);
    assert.equal(data.json.sample.events.some((e) => e.method === 'session/load'), true);
    assert.doesNotMatch(data.text, /secret|example\.invalid|history replay/);
    assert.equal((await api('POST', trace, { action: 'cancel' })).json.sample, null);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});
