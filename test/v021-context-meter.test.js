import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeContextMeter,
  createMeterEmitter,
  extractClaudeStepTokens,
  extractCodexLastTokens,
  extractGeminiContext,
} from '../src/context-meter.js';
import { StreamTranslator } from '../src/stream.js';

function makeConv(messages, settings = {}) {
  const list = messages.map((m, i) => ({
    id: m.id || `m${i + 1}`,
    parentId: i === 0 ? null : (m.parentId ?? `m${i}`),
    role: m.role,
    text: m.text || '',
    ...m,
  }));
  return {
    id: 'conv-test',
    leafId: list[list.length - 1]?.id || null,
    settings,
    messages: list,
  };
}

test('Antigravity (gemini) context meter reads totalTokens/maxTokens & legacy used/size without fake 100%', () => {
  assert.deepEqual(extractGeminiContext({ totalTokens: 48200, maxTokens: 1000000 }), {
    totalTokens: 48200, maxTokens: 1000000, compacted: false,
  });
  assert.deepEqual(extractGeminiContext({ used: 200000, size: 1000000 }), {
    totalTokens: 200000, maxTokens: 1000000, compacted: false,
  });

  const conv = makeConv([
    { role: 'user', text: 'hi' },
    {
      role: 'assistant',
      provider: 'gemini',
      model: 'gemini-3.1-pro',
      usage: { inputTokens: 1500000, outputTokens: 20000 },
      geminiContext: { totalTokens: 82000, maxTokens: 1048576 },
    },
  ], { provider: 'gemini', model: 'gemini-3.1-pro' });

  const meter = computeContextMeter(conv, { runtime: { provider: 'gemini', account: null, machine: null } });
  assert.equal(meter.state, 'ready');
  assert.equal(meter.usedTokens, 82000);
  assert.equal(meter.maxTokens, 1048576);
  assert.equal(meter.usedPct, 8);
  assert.equal(meter.displayMetric, 'used');
  assert.equal(meter.compactKind, 'summary_handoff');
  assert.equal(meter.canCompact, true);
  assert.equal(meter.tone, 'ok');
});

test('Claude context meter uses single-step claudeContext and NEVER falls through to cumulative billing usage', () => {
  const legacy = makeConv([
    { role: 'user', text: 'do 20 tool calls' },
    {
      role: 'assistant',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      sessionId: 'sess-1',
      usage: { inputTokens: 900000, cacheReadTokens: 800000, outputTokens: 25000 },
    },
  ], { provider: 'claude' });
  const legacyMeter = computeContextMeter(legacy, { runtime: { provider: 'claude', account: null, machine: null } });
  assert.equal(legacyMeter.state, 'probe_needed');
  assert.equal(legacyMeter.usedPct, null);

  const fresh = makeConv([
    { role: 'user', text: 'hello' },
    {
      role: 'assistant',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      sessionId: 'sess-2',
      usage: { inputTokens: 900000, outputTokens: 25000 },
      claudeContext: { totalTokens: 74000, maxTokens: 200000, source: 'stream' },
    },
  ], { provider: 'claude' });
  const freshMeter = computeContextMeter(fresh, { runtime: { provider: 'claude', account: null, machine: null } });
  assert.equal(freshMeter.state, 'ready');
  assert.equal(freshMeter.usedTokens, 74000);
  assert.equal(freshMeter.maxTokens, 200000);
  assert.equal(freshMeter.usedPct, 37);
  assert.equal(freshMeter.displayMetric, 'used');
  assert.equal(freshMeter.compactKind, 'native');
});

test('StreamTranslator captures single-step assistant.message.usage and compact_boundary post_tokens', () => {
  assert.equal(extractClaudeStepTokens({
    input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 50000, output_tokens: 500,
  }), 53500);

  const msg = { parts: [] };
  const events = [];
  let notedWin = null;
  const tr = new StreamTranslator(msg, (ev) => events.push(ev), {
    initialContextWindow: 200000,
    onContextWindow: (m, w) => { notedWin = { m, w }; },
  });
  tr.handle({
    type: 'assistant',
    message: {
      id: 'msg_1',
      model: 'claude-opus-4-6',
      usage: { input_tokens: 1200, cache_creation_input_tokens: 3000, cache_read_input_tokens: 60000, output_tokens: 800 },
      content: [{ type: 'text', text: 'step 1' }],
    },
  });
  assert.equal(msg.claudeContext.totalTokens, 65000);
  assert.equal(msg.claudeContext.maxTokens, 200000);
  assert.ok(events.some((e) => e.type === 'meta' && e.contextMeter?.usedPct === 33));

  tr.handle({
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'manual', pre_tokens: 180000, post_tokens: 14000 },
  });
  assert.equal(msg.claudeContext.totalTokens, 14000);
  assert.equal(msg.claudeContext.source, 'compact_boundary');

  tr.handle({
    type: 'result',
    total_cost_usd: 0.12,
    modelUsage: { 'claude-opus-4-6': { contextWindow: 1000000 } },
    usage: { input_tokens: 500000, output_tokens: 5000 },
  });
  assert.deepEqual(notedWin, { m: 'claude-opus-4-6', w: 1000000 });
  assert.equal(msg.claudeContext.maxTokens, 1000000);
});

test('Codex context meter does NOT double-count cachedInputTokens and reports remaining % with effective window', () => {
  const tokens = extractCodexLastTokens({
    last: { inputTokens: 80000, cachedInputTokens: 60000, outputTokens: 2000 },
  });
  assert.equal(tokens, 82000);

  const conv = makeConv([
    { role: 'user', text: 'check repo' },
    {
      role: 'assistant',
      provider: 'codex',
      model: 'gpt-5.4',
      codexThreadId: 'th-1',
      codexPersistent: true,
      codexUsage: {
        modelContextWindow: 258400,
        last: { inputTokens: 64000, cachedInputTokens: 50000, outputTokens: 1600, totalTokens: 65600 },
      },
    },
  ], { provider: 'codex' });

  const meter = computeContextMeter(conv, { runtime: { provider: 'codex', account: null, machine: null } });
  assert.equal(meter.state, 'ready');
  assert.equal(meter.usedTokens, 65600);
  assert.equal(meter.maxTokens, 258400);
  assert.equal(meter.usedPct, 25);
  assert.equal(meter.remainingPct, 75);
  assert.equal(meter.displayMetric, 'remaining');
  assert.equal(meter.windowKind, 'effective');
  assert.equal(meter.canCompact, true);
});

test('Strict session-lineage isolation on provider switch and remote unsupported runtimes', () => {
  const conv = makeConv([
    { role: 'user', text: 'hello' },
    {
      role: 'assistant',
      provider: 'claude',
      claudeContext: { totalTokens: 120000, maxTokens: 200000, source: 'stream' },
    },
  ], { provider: 'claude' });

  const switched = computeContextMeter(conv, { runtime: { provider: 'codex', account: null, machine: null } });
  assert.equal(switched.state, 'pending_switch');
  assert.equal(switched.usedPct, null);
  assert.equal(switched.previousProvider, 'claude');

  const remote = computeContextMeter(conv, {
    runtime: { provider: 'claude', account: null, machine: 'thinkpad' },
    features: { context: false, compact: false },
    machineName: 'ThinkPad',
  });
  assert.equal(remote.state, 'unsupported');
  assert.equal(remote.canCompact, false);
  assert.match(remote.reason, /ThinkPad/);
});

test('createMeterEmitter deduplicates tiny deltas and emits on meaningful pct/token/state shifts', () => {
  const sent = [];
  const emit = createMeterEmitter((ev) => sent.push(ev));
  emit({ state: 'ready', provider: 'claude', maxTokens: 200000, live: true, usedPct: 30, usedTokens: 60000 });
  assert.equal(sent.length, 1);

  // Tiny token jitter (<2000) and same pct -> suppressed
  emit({ state: 'ready', provider: 'claude', maxTokens: 200000, live: true, usedPct: 30, usedTokens: 60500 });
  assert.equal(sent.length, 1);

  // Pct changes by >= 1% -> emits
  emit({ state: 'ready', provider: 'claude', maxTokens: 200000, live: true, usedPct: 31, usedTokens: 62000 });
  assert.equal(sent.length, 2);

  // Live settles to false -> emits even with same pct
  emit({ state: 'ready', provider: 'claude', maxTokens: 200000, live: false, usedPct: 31, usedTokens: 62000 });
  assert.equal(sent.length, 3);
});
