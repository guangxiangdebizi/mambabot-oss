import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunWatchdog, DEFAULT_TASK_TIMEOUT_SEC, DEFAULT_STALL_TIMEOUT_SEC, formatTimeoutError } from '../src/run-watchdog.js';
import { failoverCause } from '../src/failover.js';
import { BehaviorStore } from '../src/behavior.js';
import { defaultUiConfig } from '../src/ui-config.js';
import { makeDirs, startApp, login, request, readEvents, textOf, finalStatus, until } from './helpers.js';

const waitForSlowTool = (ctx, id) => until(() =>
  ctx.app.runs.active.get(id)?.msg.parts.some(p => p.type === 'tool' && p.state === 'running'), 'steer fixture is running');

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const FAKE_GEMINI = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));

test('Pillar 1: RunWatchdog distinguishes silent stalls from active progress, pauses on approvals/link-down, and survives snapshot restore', async () => {
  // 1. Active progress survives past stallMs and only hits hardMs
  const hits1 = [];
  const wd1 = new RunWatchdog({
    hardMs: 320,
    stallMs: 120,
    onTimeout: (info) => hits1.push(info),
  });
  const keepAlive = setInterval(() => wd1.touch(), 40);
  await new Promise((r) => setTimeout(r, 430));
  clearInterval(keepAlive);
  wd1.dispose();
  assert.equal(hits1.length, 1);
  assert.equal(hits1[0].reason, 'hard_cap');
  assert.match(formatTimeoutError(hits1[0]), /最长运行上限/);
  assert.equal(failoverCause(formatTimeoutError(hits1[0])), null);

  // 2. Silent hang triggers stall timeout well before hardMs
  const hits2 = [];
  const wd2 = new RunWatchdog({
    hardMs: 5000,
    stallMs: 120,
    onTimeout: (info) => hits2.push(info),
  });
  await new Promise((r) => setTimeout(r, 240));
  wd2.dispose();
  assert.equal(hits2.length, 1);
  assert.equal(hits2[0].reason, 'stall');
  assert.match(formatTimeoutError(hits2[0]), /无输出响应/);
  assert.equal(failoverCause(formatTimeoutError(hits2[0])), null);

  // 3. Pending approval / link-down pauses stall timer cleanly
  const hits3 = [];
  let paused = true;
  const wd3 = new RunWatchdog({
    hardMs: 5000,
    stallMs: 110,
    isPaused: () => paused,
    onTimeout: (info) => hits3.push(info),
  });
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(hits3.length, 0, 'stall timer must pause while waiting on approval/reconnect');
  paused = false;
  await new Promise((r) => setTimeout(r, 220));
  wd3.dispose();
  assert.equal(hits3.length, 1);
  assert.equal(hits3[0].reason, 'stall');

  // 4. Snapshot + restore preserves hard elapsed time across restart
  const hits4 = [];
  const wd4a = new RunWatchdog({ hardMs: 260, stallMs: 0, onTimeout: () => {} });
  await new Promise((r) => setTimeout(r, 130));
  const snap = wd4a.snapshot();
  wd4a.dispose();
  const wd4b = RunWatchdog.restore(snap, { onTimeout: (info) => hits4.push(info) });
  await new Promise((r) => setTimeout(r, 230));
  wd4b.dispose();
  assert.equal(hits4.length, 1);
  assert.equal(hits4[0].reason, 'hard_cap');
});

test('Pillar 1: Scheduled tasks default to 3600s hard cap + 600s stall timeout and validate bounds', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, p, body) => request(ctx.port, method, p, { cookie, body });

    await ctx.app.catalog.probing;
    const created = await api('POST', '/api/tasks', { name: '长跑日报', prompt: '汇总今日进展', cron: '0 9 * * *' });
    assert.equal(created.status, 201, created.text);
    const id = created.json.task.id;
    assert.equal(created.json.task.timeoutSec, DEFAULT_TASK_TIMEOUT_SEC);
    assert.equal(created.json.task.stallTimeoutSec, DEFAULT_STALL_TIMEOUT_SEC);

    const updated = await api('PATCH', `/api/tasks/${id}`, { timeoutSec: 7200, stallTimeoutSec: 0 });
    assert.equal(updated.status, 200, updated.text);
    const fetched = (await api('GET', '/api/tasks')).json.tasks.find((t) => t.id === id);
    assert.equal(fetched.timeoutSec, 7200);
    assert.equal(fetched.stallTimeoutSec, 0);

    assert.equal((await api('PATCH', `/api/tasks/${id}`, { timeoutSec: 20000 })).status, 400);
    assert.equal((await api('PATCH', `/api/tasks/${id}`, { stallTimeoutSec: 9999 })).status, 400);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('Pillar 1: tasks saved before the stall watchdog drop the old 600 s default, keep a chosen limit', async () => {
  const { TaskScheduler } = await import('../src/schedule.js');
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-task-mig-'));
  try {
    const base = { prompt: 'p', cron: '0 9 * * *', enabled: true, scheduleKind: 'cron' };
    await fs.writeFile(path.join(dataDir, 'tasks.json'), JSON.stringify({ tasks: [
      { ...base, id: 'old-default', name: 'a', timeoutSec: 600 },
      { ...base, id: 'chosen', name: 'b', timeoutSec: 1800 },
      { ...base, id: 'unset', name: 'c' },
      { ...base, id: 'new-600', name: 'd', timeoutSec: 600, stallTimeoutSec: 0 },
    ] }));
    const s = new TaskScheduler({ cfg: { dataDir }, log: { info() {}, warn() {}, error() {} } });
    await s.load();
    const byId = Object.fromEntries(s.list().map((t) => [t.id, t]));
    assert.equal(byId['old-default'].timeoutSec, DEFAULT_TASK_TIMEOUT_SEC);
    assert.equal(byId['old-default'].stallTimeoutSec, DEFAULT_STALL_TIMEOUT_SEC);
    assert.equal(byId.chosen.timeoutSec, 1800);
    assert.equal(byId.unset.timeoutSec, DEFAULT_TASK_TIMEOUT_SEC);
    assert.equal(byId['new-600'].timeoutSec, 600, 'a 600 set after the watchdog existed is a choice');
    assert.equal(byId['new-600'].stallTimeoutSec, 0);
    const reloaded = new TaskScheduler({ cfg: { dataDir }, log: { info() {}, warn() {}, error() {} } });
    await reloaded.load();
    assert.equal(reloaded.list().find((t) => t.id === 'chosen').timeoutSec, 1800, 'migration runs once');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('Pillar 2: Time-and-behavior drift engine handles recency decay, dual-surface Layout v2 ops, quick-dismiss ratio gate, conflict resolution, and veteran re-wake', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-bh-v025-'));
  const store = new BehaviorStore(dir);
  try {
    const uiConfig = defaultUiConfig('standard');
    const now = Date.now();
    const DAY = 86400_000;
    const rows = [];
    // Veteran baseline 15-18 days ago (decayed)
    for (let i = 0; i < 12; i += 1) {
      rows.push({ type: 'session_start', target: '', ts: now - (18 - (i % 5)) * DAY, meta: { device: 'mobile', pointer: 'coarse', vw: 390 } });
    }
    // Recent 3-day surge on mobile touch: repeatedly opening usage + files from menus
    for (let i = 0; i < 8; i += 1) {
      const t = now - (i % 2) * DAY - i * 3600_000;
      rows.push({ type: 'usage_open', target: 'usage', ts: t, meta: { device: 'mobile', pointer: 'coarse', vw: 390 } });
      rows.push({ type: 'workspace_menu_pick', target: 'files', ts: t - 60_000, meta: { device: 'mobile', pointer: 'coarse', vw: 390 } });
      rows.push({ type: 'panel_open', target: 'files', ts: t - 55_000, meta: { device: 'mobile', pointer: 'coarse', vw: 390 } });
    }
    // 1 quick_dismiss out of 8+ opens -> ratio well below 35%, MUST NOT trigger quick-dismiss friction
    rows.push({ type: 'quick_dismiss', target: 'files', ts: now - 3600_000, meta: { device: 'mobile', pointer: 'coarse', vw: 390 } });
    // Desktop usage surge too (>= 8 opens so desktop promotion rule fires)
    for (let i = 0; i < 9; i += 1) {
      rows.push({ type: 'usage_open', target: 'usage', ts: now - (i % 2) * DAY - i * 3600_000, meta: { device: 'desktop', pointer: 'fine', vw: 1440 } });
    }
    await fs.writeFile(path.join(dir, 'behavior.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);

    await store.load();
    const ins = store.insights({ uiConfig, serverFeatures: { browser: true, planner: true, monitor: true } });

    assert.equal(ins.shouldPrompt, true, 'recent drift burst must trigger dynamic prompt');
    assert.ok(ins.suggestions.some((s) => s.id === 'promote_touch_topbar_usage'), `missing touch usage promotion: ${ins.suggestions.map((s) => s.id)}`);
    assert.ok(ins.suggestions.some((s) => s.id === 'promote_desktop_topbar_usage'), `missing desktop usage promotion: ${ins.suggestions.map((s) => s.id)}`);
    const touchUsage = ins.suggestions.find((s) => s.id === 'promote_touch_topbar_usage');
    assert.equal(touchUsage.surface, 'touch');
    assert.equal(touchUsage.signalType, 'drift');
    assert.ok(Array.isArray(touchUsage.suggestedLayoutOps?.ops) && touchUsage.suggestedLayoutOps.ops.length >= 1);
    assert.ok(touchUsage.score >= 70, `expected high confidence score, got ${touchUsage.score}`);

    // Quick-dismiss ratio gate must filter out the single false-positive quick_dismiss on files
    assert.ok(!ins.suggestions.some((s) => s.id === 'friction_quick_dismiss_files'), '1/9 quick-dismiss must not falsely trigger friction');

    // Undo revert applies 45d backoff to the recently applied suggestion
    await store.acknowledge({ id: touchUsage.id, action: 'applied', appliedRev: 5 });
    await store.onUiMutation({ kind: 'undo', revertedRev: 5 });
    const afterUndo = store.insights({ uiConfig, serverFeatures: { browser: true, planner: true, monitor: true } });
    assert.ok(!afterUndo.suggestions.some((s) => s.id === touchUsage.id), 'reverted suggestion must enter 45d cooldown');

    // One-off dismissal suppresses the suggestion, and explicit UI reset re-enables re-evaluation (while keeping explicit undo reverts respected)
    await store.acknowledge({ id: 'promote_desktop_topbar_usage', action: 'dismissed' });
    const afterDismiss = store.insights({ uiConfig, serverFeatures: { browser: true, planner: true, monitor: true } });
    assert.ok(!afterDismiss.suggestions.some((s) => s.id === 'promote_desktop_topbar_usage'));
    await store.onUiMutation({ kind: 'reset' });
    const afterReset = store.insights({ uiConfig, serverFeatures: { browser: true, planner: true, monitor: true } });
    assert.ok(afterReset.suggestions.some((s) => s.id === 'promote_desktop_topbar_usage'), 'UI reset should re-enable one-off dismissed suggestions');
    assert.ok(!afterReset.suggestions.some((s) => s.id === touchUsage.id), 'explicitly undo-reverted suggestion stays backed off');
  } finally {
    await store.writeChain;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Pillars 3 & 4: Dynamic Fast mode (Claude/Codex/ACP), unified /api/commands, and live mid-turn steering (Codex turn/steer + Antigravity concurrent prompt)', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, {
    codexBin: process.execPath,
    codexHome: dirs.configDir,
    codexPrefixArgs: [FAKE_CODEX, '--enable-steer'],
    geminiBin: process.execPath,
    geminiPrefixArgs: [FAKE_GEMINI, '--enable-steer', '--with-tier'],
    geminiDir: dirs.root,
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, p, body) => request(ctx.port, method, p, { cookie, body });

    // The server accepts requests while the three CLI probes are still in flight.
    await Promise.all([ctx.app.catalog.probing, ctx.app.catalog.codex.probing, ctx.app.catalog.gemini.probing]);
    // 1. Models report schema-driven serviceTiers + liveSteer features dynamically
    const modelsRes = await api('GET', '/api/models');
    assert.equal(modelsRes.status, 200);
    const runtimes = modelsRes.json.runtimes;
    const rtClaude = runtimes.find((r) => r.id === 'claude');
    const rtCodex = runtimes.find((r) => r.id === 'codex');
    const rtGemini = runtimes.find((r) => r.id === 'gemini');
    assert.equal(rtClaude.features.liveSteer, true);
    assert.equal(rtCodex.features.liveSteer, true);
    assert.equal(rtCodex.features.commands, true);
    assert.equal(rtGemini.features.liveSteer, true);
    assert.equal(rtGemini.features.commands, true);
    assert.equal(rtClaude.models.find((m) => m.value === 'default')?.serviceTiers?.[0]?.id, 'fast');
    assert.equal(rtClaude.models.find((m) => m.value === 'haiku')?.serviceTiers, undefined);
    assert.equal(rtCodex.models.find((m) => m.value === 'codex-test')?.serviceTiers?.[0]?.id, 'priority');
    assert.equal(rtGemini.models.find((m) => m.value === 'gemini-test')?.serviceTiers?.[0]?.id, 'fast');

    // 2. Unified /api/commands works across Claude, Codex ($ skills), and Antigravity (available_commands_update)
    const cmdClaude = (await api('GET', '/api/commands?runtime=claude')).json.commands;
    assert.ok(cmdClaude.some((c) => c.name === 'compact'));
    const cmdCodex = (await api('GET', '/api/commands?runtime=codex')).json.commands;
    assert.ok(cmdCodex.some((c) => c.name === 'code-review' && c.prefix === '$' && c.kind === 'skill'), `Codex skills missing: ${JSON.stringify(cmdCodex)}`);
    const cmdGemini = (await api('GET', '/api/commands?runtime=gemini')).json.commands;
    assert.ok(cmdGemini.some((c) => c.name === 'goal' && c.prefix === '/'), `Antigravity commands missing: ${JSON.stringify(cmdGemini)}`);

    // 3. Claude Fast mode merges cleanly into ONE --settings JSON alongside CliSettings; unsupported model returns 400
    assert.equal((await api('PUT', '/api/cli/settings/claude', { key: 'autoCompactEnabled', value: false })).status, 200);
    const badTier = await api('POST', '/api/conversations', { runtime: 'claude', model: 'haiku', serviceTier: 'fast' });
    assert.equal(badTier.status, 400);
    const claudeConv = (await api('POST', '/api/conversations', { runtime: 'claude', model: 'default', serviceTier: 'fast' })).json.conversation.id;
    const claudeTurn = await api('POST', `/api/conversations/${claudeConv}/messages`, { text: 'args-settings' });
    assert.equal(claudeTurn.status, 201, claudeTurn.text);
    const claudeEvs = await readEvents(ctx.port, `/api/conversations/${claudeConv}/events?run=${claudeTurn.json.run.id}&after=0`, cookie);
    const claudeText = textOf(claudeEvs.events);
    assert.match(claudeText, /settingsCount=1/);
    const jsonMatch = claudeText.match(/settings=(\{.*\})/);
    assert.ok(jsonMatch, claudeText);
    const parsedSettings = JSON.parse(jsonMatch[1]);
    assert.equal(parsedSettings.autoCompactEnabled, false);
    assert.equal(parsedSettings.fastMode, true);

    // 4. Codex Fast mode (alias 'fast' -> 'priority') + downgrade back to standard on resume
    const codexConv = (await api('POST', '/api/conversations', { runtime: 'codex', model: 'codex-test', serviceTier: 'fast' })).json.conversation.id;
    const codexT1 = await api('POST', `/api/conversations/${codexConv}/messages`, { text: 'tier?' });
    assert.equal(codexT1.status, 201, codexT1.text);
    assert.equal(codexT1.json.assistantMessage.requested.serviceTier, 'priority');
    const codexE1 = await readEvents(ctx.port, `/api/conversations/${codexConv}/events?run=${codexT1.json.run.id}&after=0`, cookie);
    assert.equal(textOf(codexE1.events), 'TIER:priority/priority');

    const codexT2 = await api('POST', `/api/conversations/${codexConv}/messages`, {
      text: 'tier?', parentId: codexT1.json.assistantMessage.id, serviceTier: null,
    });
    assert.equal(codexT2.status, 201, codexT2.text);
    const codexE2 = await readEvents(ctx.port, `/api/conversations/${codexConv}/events?run=${codexT2.json.run.id}&after=0`, cookie);
    assert.equal(textOf(codexE2.events), 'TIER:standard/standard', 'downgrading Codex to standard must send serviceTier: null');

    // 5. Codex native mid-turn steering (`turn/steer` + clientId echo + 409 withdraw once steered)
    const codexSteerTurn = await api('POST', `/api/conversations/${codexConv}/messages`, {
      text: 'steer-slow', parentId: codexT2.json.assistantMessage.id,
    });
    assert.equal(codexSteerTurn.status, 201, codexSteerTurn.text);
    const codexStream = readEvents(ctx.port, `/api/conversations/${codexConv}/events?run=${codexSteerTurn.json.run.id}&after=0`, cookie);
    await waitForSlowTool(ctx, codexConv);
    const codexFu = await api('POST', `/api/conversations/${codexConv}/followups`, { text: '顺便把日志也查一下' });
    assert.equal(codexFu.status, 201, codexFu.text);
    assert.equal(codexFu.json.followup.injected, true, 'Codex followup should be live-steered immediately');
    const withdrawSteered = await api('DELETE', `/api/conversations/${codexConv}/followups/${codexFu.json.followup.id}`);
    assert.equal(withdrawSteered.status, 409, 'Already-steered Codex followup cannot be withdrawn');
    const codexSteerEvs = await codexStream;
    assert.equal(finalStatus(codexSteerEvs.events), 'done');
    assert.equal(textOf(codexSteerEvs.events), 'STEERED:顺便把日志也查一下');
    const codexConvFull = (await api('GET', `/api/conversations/${codexConv}`)).json.conversation;
    const codexMsg = codexConvFull.messages.find((m) => m.id === codexSteerTurn.json.assistantMessage.id);
    const codexFollowups = codexMsg.parts.filter((p) => p.type === 'followup');
    assert.equal(codexFollowups.length, 1, 'Codex clientId echo must promote followup exactly once');

    // 6. Antigravity dynamic configOption Fast tier + native concurrent session/prompt steering
    const agyConv = (await api('POST', '/api/conversations', { runtime: 'gemini', model: 'gemini-test', serviceTier: 'fast' })).json.conversation.id;
    const agyTierTurn = await api('POST', `/api/conversations/${agyConv}/messages`, { text: 'tier?' });
    assert.equal(agyTierTurn.status, 201, agyTierTurn.text);
    const agyTierEvs = await readEvents(ctx.port, `/api/conversations/${agyConv}/events?run=${agyTierTurn.json.run.id}&after=0`, cookie);
    assert.equal(textOf(agyTierEvs.events), 'ACP_TIER:fast');

    const agySteerTurn = await api('POST', `/api/conversations/${agyConv}/messages`, {
      text: 'steer-slow', parentId: agyTierTurn.json.assistantMessage.id,
    });
    assert.equal(agySteerTurn.status, 201, agySteerTurn.text);
    const agyStream = readEvents(ctx.port, `/api/conversations/${agyConv}/events?run=${agySteerTurn.json.run.id}&after=0`, cookie);
    await waitForSlowTool(ctx, agyConv);
    const agyFu = await api('POST', `/api/conversations/${agyConv}/followups`, { text: '补充约束A' });
    assert.equal(agyFu.status, 201, agyFu.text);
    assert.equal(agyFu.json.followup.injected, true, 'Antigravity >=1.5.30 followup should be steered concurrently');
    const agySteerEvs = await agyStream;
    assert.equal(finalStatus(agySteerEvs.events), 'done');
    assert.equal(textOf(agySteerEvs.events), 'AGY_STEERED:steer-slow+补充约束A');
    const agyFull = (await api('GET', `/api/conversations/${agyConv}`)).json.conversation;
    const agyMsg = agyFull.messages.find((m) => m.id === agySteerTurn.json.assistantMessage.id);
    assert.equal(agyMsg.usage?.inputTokens, 120, 'usage should be counted once on final steered prompt');
    assert.equal(agyMsg.usage?.outputTokens, 25);
    assert.equal(agyMsg.parts.filter((p) => p.type === 'followup').length, 1);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('Pillar 4: Antigravity concurrent prompt rejection falls back cleanly to sequential queueing without aborting the active turn', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, {
    geminiBin: process.execPath,
    geminiPrefixArgs: [FAKE_GEMINI, '--enable-steer', '--reject-steer'],
    geminiDir: dirs.root,
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, p, body) => request(ctx.port, method, p, { cookie, body });
    const conv = (await api('POST', '/api/conversations', { runtime: 'gemini' })).json.conversation.id;
    const t1 = await api('POST', `/api/conversations/${conv}/messages`, { text: 'steer-slow' });
    assert.equal(t1.status, 201, t1.text);
    const stream = readEvents(ctx.port, `/api/conversations/${conv}/events?run=${t1.json.run.id}&after=0`, cookie);
    await waitForSlowTool(ctx, conv);
    const fu = await api('POST', `/api/conversations/${conv}/followups`, { text: 'fallback-next' });
    assert.equal(fu.status, 201, fu.text);
    const evs = await stream;
    assert.equal(finalStatus(evs.events), 'done');
    assert.match(textOf(evs.events), /STEER_SLOW_DONE/);
    assert.match(textOf(evs.events), /GEMINI:fallback-next/);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});
