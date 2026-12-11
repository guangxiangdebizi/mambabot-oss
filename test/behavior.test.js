import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { login, makeDirs, request, startApp } from './helpers.js';
import { buildSuggestions, sanitizeEvent, summarizeBehavior } from '../src/behavior.js';
import { defaultUiConfig } from '../src/ui-config.js';

let dirs;
let ctx;
let cookie;

before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  cookie = await login(ctx.port, ctx.password);
});

after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });

test('sanitizeEvent strips PII/unknown fields and enforces allowlisted event types', () => {
  const now = Date.now();
  assert.equal(sanitizeEvent({ type: 'evil_event', target: 'x' }, now), null);
  const clean = sanitizeEvent({
    ts: now,
    type: 'panel_open',
    target: 'files',
    secretText: 'never store chat text',
    meta: { device: 'desktop', pointer: 'fine', width: 1437, via: 'workspace_menu', url: 'https://secret.example', prompt: 'abc' },
  }, now);
  assert.equal(clean.type, 'panel_open');
  assert.equal(clean.target, 'files');
  assert.equal(clean.secretText, undefined);
  assert.equal(clean.meta.url, undefined);
  assert.equal(clean.meta.prompt, undefined);
  assert.equal(clean.meta.width, 1440);
  // Path-like or free-form targets are dropped.
  const badTarget = sanitizeEvent({ type: 'panel_open', target: '/etc/passwd' }, now);
  assert.equal(badTarget.target, undefined);
});

test('insights engine detects folded-tool pinning, unused modules, wide desktop width, /btw discovery & quick-dismiss friction', () => {
  const now = Date.now();
  const events = [
    ...Array.from({ length: 6 }, (_, i) => ({ ts: now - i * 3600_000, type: 'session_start', meta: { device: 'desktop', width: 1440 } })),
    ...Array.from({ length: 5 }, (_, i) => ({ ts: now - i * 1000, type: 'panel_open', target: 'files', meta: { device: 'desktop', via: 'workspace_menu' } })),
    ...Array.from({ length: 3 }, (_, i) => ({ ts: now - i * 1000, type: 'reply_stop', target: 'composer', meta: { device: 'desktop' } })),
    ...Array.from({ length: 3 }, (_, i) => ({ ts: now - i * 1000, type: 'quick_dismiss', target: 'terminal', meta: { ms: 600 } })),
  ];
  const summary = summarizeBehavior(events, { nowMs: now });
  const suggestions = buildSuggestions(summary, { uiConfig: defaultUiConfig(), serverFeatures: { browser: false, planner: false, monitor: true }, state: {}, nowMs: now });
  const ids = suggestions.map((s) => s.id);
  assert.ok(ids.includes('pin_topbar_files'), `expected pin_topbar_files in ${ids}`);
  assert.ok(ids.includes('try_simple_mode'), `expected try_simple_mode when all advanced modules unused in ${ids}`);
  assert.ok(ids.includes('widen_chat_column'), `expected widen_chat_column in ${ids}`);
  assert.ok(ids.includes('discover_btw_side'), `expected discover_btw_side in ${ids}`);
  assert.ok(ids.includes('friction_quick_dismiss_terminal'), `expected friction_quick_dismiss_terminal in ${ids}`);

  // When at least one advanced module is actively used, suggest selectively hiding the remaining unused ones.
  const partialSummary = summarizeBehavior([...events, { ts: now - 500, type: 'center_module', target: 'todos' }], { nowMs: now });
  const partialIds = buildSuggestions(partialSummary, {
    uiConfig: defaultUiConfig(), serverFeatures: { browser: false, planner: false, monitor: true }, state: {}, nowMs: now,
  }).map((s) => s.id);
  assert.ok(partialIds.some((id) => id.startsWith('hide_unused_')), `expected hide_unused_* in ${partialIds}`);
});

test('behavior HTTP API + MCP tools support ingestion, proactive cooldown, ack, telemetry toggle, and wipe', async () => {
  const now = Date.now();
  const batch = [
    { ts: now, type: 'session_start', meta: { device: 'desktop', width: 1440 } },
    ...Array.from({ length: 5 }, (_, i) => ({ ts: now - i * 500, type: 'panel_open', target: 'files', meta: { via: 'workspace_menu', device: 'desktop' } })),
  ];
  const postRes = await api('POST', '/api/behavior/events', { events: batch });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.json.accepted, 6);

  const insRes = await api('GET', '/api/behavior/insights');
  assert.equal(insRes.status, 200);
  assert.equal(insRes.json.enabled, true);
  assert.equal(insRes.json.shouldPrompt, true);
  assert.ok(insRes.json.suggestions.some((s) => s.id === 'pin_topbar_files'));

  // MCP tool reads identical real insights and acknowledges applied suggestion.
  const [, mcpIns] = await ctx.app.taskMcp.handle({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'get_behavior_insights', arguments: {} },
  });
  const parsed = JSON.parse(mcpIns.result.content[0].text);
  assert.equal(parsed.shouldPrompt, true);
  assert.equal(parsed.summary.foldedPicks.files, 5);

  const [, mcpAck] = await ctx.app.taskMcp.handle({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'acknowledge_behavior_suggestion', arguments: { id: 'pin_topbar_files', action: 'dismissed' } },
  });
  assert.equal(mcpAck.result.isError, undefined);

  const afterAck = await api('GET', '/api/behavior/insights');
  assert.equal(afterAck.json.shouldPrompt, false, 'cooldown suppresses immediate re-prompting');
  assert.ok(!afterAck.json.suggestions.some((s) => s.id === 'pin_topbar_files'));

  // Turning telemetry off stops ingestion cleanly.
  const offRes = await api('PUT', '/api/ui-config', { telemetry: { enabled: false } });
  assert.equal(offRes.status, 200);
  const ignored = await api('POST', '/api/behavior/events', { events: [{ ts: now, type: 'session_start' }] });
  assert.equal(ignored.json.accepted, 0);

  // Clear wipes stored events and restores clean state.
  await api('PUT', '/api/ui-config', { telemetry: { enabled: true } });
  const delRes = await api('DELETE', '/api/behavior');
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.summary.totalEvents, 0);
});
