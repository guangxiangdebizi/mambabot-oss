import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ContextLimits, codexStops } from '../src/context-limits.js';
import { login, makeDirs, readEvents, request, startApp, textOf, until } from './helpers.js';

const none = () => {};
const store = { getItem: () => null, setItem: none };
Object.assign(globalThis, { window: { matchMedia: () => ({ matches: false, addEventListener: none }), addEventListener: none, localStorage: store }, localStorage: store });
globalThis.document ??= { addEventListener: none, getElementById: () => null, querySelector: () => null, documentElement: { dataset: {} } };
const { limitNote, overWarning } = await import('../public/context-limit.js');

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));

async function withApp(overrides, fn) {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, overrides);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const finished = async (conv, sent) => {
      assert.equal(sent.status, 201, sent.text);
      const { events } = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
      const { conversation } = (await api('GET', `/api/conversations/${conv}`)).json;
      return { text: textOf(events), conversation, msg: conversation.messages.find((x) => x.id === sent.json.assistantMessage.id) };
    };
    const say = async (conv, text, extra = {}) => {
      const { json } = await api('GET', `/api/conversations/${conv}`);
      return finished(conv, await api('POST', `/api/conversations/${conv}/messages`, { text, parentId: json.conversation.leafId, ...extra }));
    };
    const set = (conv, settings) => api('PATCH', `/api/conversations/${conv}`, { settings });
    await fn({ ctx, api, say, set, finished });
  } finally { await ctx.app.close(); await dirs.cleanup(); }
}

test('Codex sizes come from its catalogue; one size leaves nothing to choose', () => {
  const entry = { context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 };
  assert.deepEqual(codexStops(entry), [{ tokens: 272000, usable: 258400, default: true }, { tokens: 872000, usable: 828400 }]);
  assert.deepEqual(codexStops({ ...entry, max_context_window: 272000 }).length, 1);
  // The owner's own config.toml decides what "default" is, within what the model takes.
  assert.deepEqual(codexStops(entry, 400000).map((s) => [s.tokens, Boolean(s.default)]), [[272000, false], [400000, true], [872000, false]]);
  assert.deepEqual(codexStops(entry, 2000000).find((s) => s.default).tokens, 872000);
  assert.deepEqual(codexStops({ slug: 'x' }), []);
  assert.deepEqual(codexStops(undefined), []);
});

test('engines without such a setting say why, and a failed question is asked again', async () => {
  let asked = 0;
  const probe = { get: async ({ settings }) => { asked += 1; if (asked <= 2) throw new Error('读取上下文超时'); return { maxTokens: settings ? 200000 : 1000000 }; } };
  const limits = new ContextLimits({ cfg: { codexProvider: 'mine' }, probe, dirOf: () => null, codexHomeOf: () => null });
  for (const rt of [{ provider: 'gemini' }, { provider: 'claude', machine: 'pc' }, { provider: 'codex' }]) {
    const r = await limits.of(rt, 'm');
    assert.ok(!r.stops.length && r.reason, JSON.stringify(r));
  }
  const rt = { provider: 'claude', account: null };
  await assert.rejects(limits.of(rt, 'opus'), /超时/);
  assert.equal((await limits.of(rt, 'opus')).stops.length, 2);
  assert.equal(asked, 4);
  await limits.of(rt, 'opus');
  assert.equal(asked, 4, 'the answer is kept');
  assert.equal(await limits.check(200000, rt, 'opus'), 200000);
  assert.equal(await limits.check(1000000, rt, 'opus'), null, 'the default is stored as no limit');
  assert.equal(await limits.check(300000, rt, 'opus'), null);
  await assert.rejects(limits.check(300000, rt, 'opus', { strict: true }), { status: 400 });
});

test('Claude Code gets the limit with every reply; the ring shows its answer; compaction stays separate', async () => {
  await withApp({}, async ({ ctx, api, say, set }) => {
    await ctx.app.catalog.probing;
    const limits = (await api('GET', '/api/cli/context-limits?runtime=claude&model=default')).json;
    assert.deepEqual(limits.stops, [{ tokens: 200000, usable: 200000 }, { tokens: 1000000, usable: 1000000, default: true }]);
    assert.equal((await api('GET', '/api/cli/context-limits?runtime=claude&model=claude-haiku-4-5-20251001')).json.stops.length, 1);
    assert.equal((await api('GET', '/api/cli/context-limits?runtime=claude&model=nope')).status, 400);

    const { id } = (await api('POST', '/api/conversations', { model: 'default' })).json.conversation;
    let r = await say(id, 'args-settings');
    assert.equal(r.text, 'settingsCount=0 settings=');
    assert.equal(r.conversation.contextMeter.maxTokens, 1000000);

    assert.equal((await set(id, { model: 'default', contextLimit: 300000 })).status, 400);
    const patched = await set(id, { model: 'default', contextLimit: 200000 });
    assert.equal(patched.json.conversation.settings.contextLimit, 200000);
    assert.equal(patched.json.contextMeter.maxTokens, 1000000, 'the ring waits for the engine');
    assert.equal((await api('GET', `/api/conversations/${id}/status`)).json.context.maxTokens, 200000, 'asked again, the engine confirms');

    // 80% is of the chosen limit; Fast mode and the CLI settings stay in the same flag.
    await api('PUT', '/api/cli/settings/claude', { key: '@compactAt', value: 80 });
    await api('PUT', '/api/cli/settings/claude', { key: 'env.BASH_DEFAULT_TIMEOUT_MS', value: '300000' });
    r = await say(id, 'args-settings', { serviceTier: 'fast' });
    assert.ok(r.text.startsWith('settingsCount=1 '), r.text);
    assert.deepEqual(JSON.parse(r.text.split('settings=')[1]), {
      fastMode: true, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '160000', BASH_DEFAULT_TIMEOUT_MS: '300000', CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' },
    });
    assert.equal(r.conversation.contextMeter.maxTokens, 200000);
    assert.equal(r.msg.requested.contextLimit, 200000);
    assert.equal(ctx.app.catalog.contextWindowOf('claude-opus-5-5'), 1000000, 'the model\'s own window is not overwritten');

    // An older page that knows nothing of the limit leaves it; a fork takes it along.
    assert.equal((await set(id, { model: 'default', effort: 'high' })).json.conversation.settings.contextLimit, 200000);
    assert.equal((await api('POST', `/api/conversations/${id}/fork`, {})).json.conversation.settings.contextLimit, 200000);

    // Another model: kept where it has this size, dropped where it does not.
    assert.equal((await set(id, { model: 'haiku' })).json.conversation.settings.contextLimit, 200000);
    assert.equal((await set(id, { model: 'claude-haiku-4-5-20251001' })).json.conversation.settings.contextLimit, undefined);

    await set(id, { model: 'default', contextLimit: 200000 });
    assert.equal((await set(id, { model: 'default', contextLimit: null })).json.conversation.settings.contextLimit, undefined);
    r = await say(id, 'args-settings', { contextLimit: null });
    assert.deepEqual(JSON.parse(r.text.split('settings=')[1]).env, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '800000', BASH_DEFAULT_TIMEOUT_MS: '300000' }, '80% of the model\'s own window again');
    assert.equal(r.conversation.contextMeter.maxTokens, 1000000);
  });
});

test('Codex gets it as the thread\'s model_context_window: new, resumed and back to the default', async () => {
  const dirsHome = await makeDirs();
  try {
    await withApp({ codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: dirsHome.root, codexEmail: '' }, async ({ api, say, set, finished }) => {
      let limits = {};
      // Codex is asked for its models after the start; until it has answered there is no such model.
      await until(async () => { limits = (await api('GET', '/api/cli/context-limits?runtime=codex&model=codex-test')).json; return limits.stops; }, 'the models');
      assert.deepEqual(limits.stops, [{ tokens: 110000, usable: 110000, default: true }, { tokens: 400000, usable: 400000 }]);
      const first = { runtime: 'codex', model: 'codex-test', message: { text: '你好', attachments: [] } };
      assert.equal((await api('POST', '/api/conversations', { ...first, contextLimit: 5 })).status, 400);
      const sent = await api('POST', '/api/conversations', { ...first, contextLimit: 400000 });
      const { id } = sent.json.conversation;
      let r = await finished(id, sent);
      assert.equal(r.conversation.contextMeter.maxTokens, 400000);
      assert.equal(r.conversation.settings.contextLimit, 400000);
      r = await say(id, '继续');
      assert.equal(r.conversation.contextMeter.maxTokens, 400000);
      await set(id, { runtime: 'codex', model: 'codex-test', contextLimit: null });
      r = await say(id, '再来');
      assert.equal(r.conversation.contextMeter.maxTokens, 110000);
      // The size is Codex's: Claude Code has none like it.
      await set(id, { runtime: 'codex', model: 'codex-test', contextLimit: 400000 });
      assert.equal((await set(id, { runtime: 'claude', model: 'default' })).json.conversation.settings.contextLimit, undefined);
    });
  } finally { await dirsHome.cleanup(); }
});

test('the panel says what the engine confirmed, from when a change applies, and what going below the used tokens does', () => {
  const stops = [{ tokens: 200000, usable: 200000 }, { tokens: 1000000, usable: 1000000, default: true }];
  const reply = { requested: { model: 'opus' } };
  const at = (limit, max, more = {}) => limitNote({ stops, limit, model: 'opus', meter: { maxTokens: max }, reply, ...more });
  assert.equal(at(null, 1000000), '引擎确认上限 1M');
  assert.equal(at(200000, 1000000), '上一条回复是 1M，下一条消息起改为 200k');
  assert.equal(at(200000, 1000000, { live: true }), '当前回复是 1M，下一条消息起改为 200k');
  // Asked for and not given: never shown as if it were.
  assert.equal(at(200000, 1000000, { reply: { requested: { model: 'opus', contextLimit: 200000 } } }), '引擎实际给的上限是 1M');
  assert.equal(at(200000, null, { reply: null }), '从下一条消息起生效');
  assert.equal(at(500000, 1000000), '选过的 500k 已不在可用档位里');
  assert.equal(limitNote({ stops: [{ tokens: 272000, usable: 258400, default: true }], limit: null, model: 'm', meter: { maxTokens: 258400 } }), '引擎确认上限 258k（272k 档里可用的部分）');

  assert.equal(overWarning({ used: 150000, stop: stops[0], engine: 'Claude Code' }), '');
  assert.match(overWarning({ used: 400000, stop: stops[0], engine: 'Claude Code' }), /已用 400k，超过 200k.*压缩成摘要/);
  assert.match(overWarning({ used: 400000, stop: stops[0], engine: 'Claude Code', autoCompactOff: true }), /自动压缩关着，下一条消息会因为太长而失败/);
});
