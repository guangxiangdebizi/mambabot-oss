import assert from 'node:assert/strict';
import test from 'node:test';
import { computeLifecycle } from '../src/lifecycle.js';
import { VersionService, compareSemver, parseChangelog } from '../src/version.js';
import { sanitizeChildEnv } from '../src/proc.js';
import { parseBlocks } from '../public/markdown.js';
import { login, makeDirs, readEvents, request, startApp } from './helpers.js';

test('lifecycle: dual-source maturity stages, monotonic peaks, and guidance mode precedence', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  const day = 86400 * 1000;

  // Fresh user -> onboarding with scaffolding visible
  const fresh = computeLifecycle({ nowMs: now, uiConfig: { guidance: { mode: 'auto' }, composer: { showHint: 'auto', showStarters: 'auto' } } });
  assert.equal(fresh.inferredStage, 'onboarding');
  assert.equal(fresh.effectiveStage, 'onboarding');
  assert.equal(fresh.effective.showComposerHint, true);
  assert.equal(fresh.effective.showEmptyStarters, true);
  assert.equal(fresh.effective.showEmptySubtitle, true);

  // Familiar user -> scaffolding auto-fades
  const fam = computeLifecycle({
    nowMs: now,
    behaviorState: { lifecycle: { firstSeenAt: now - 4 * day, peakActiveDays: 4, peakConversations: 6, peakUserMessages: 22 } },
    uiConfig: { guidance: { mode: 'auto' }, composer: { showHint: 'auto', showStarters: 'auto' } },
  });
  assert.equal(fam.inferredStage, 'familiar');
  assert.equal(fam.effective.showComposerHint, false);
  assert.equal(fam.effective.showEmptyStarters, false);

  // Veteran user -> veteran stage; guidance.mode='quiet' MUST beat stale composer.showHint=true
  const vetQuiet = computeLifecycle({
    nowMs: now,
    behaviorState: { lifecycle: { firstSeenAt: now - 20 * day, peakActiveDays: 12, peakConversations: 35, peakUserMessages: 90 } },
    uiConfig: { guidance: { mode: 'quiet' }, composer: { showHint: true, showStarters: true } },
  });
  assert.equal(vetQuiet.inferredStage, 'veteran');
  assert.equal(vetQuiet.effectiveStage, 'veteran');
  assert.equal(vetQuiet.effective.showComposerHint, false);
  assert.equal(vetQuiet.effective.showEmptyStarters, false);
  assert.equal(vetQuiet.effective.showEmptySubtitle, false);
  assert.equal(vetQuiet.effective.allowProactiveNudge, false);

  // guidance.mode='always' forces scaffolding back on even if stale showHint=false
  const always = computeLifecycle({
    nowMs: now,
    behaviorState: { lifecycle: { firstSeenAt: now - 20 * day, peakActiveDays: 12, peakConversations: 35, peakUserMessages: 90 } },
    uiConfig: { guidance: { mode: 'always' }, composer: { showHint: false, showStarters: false } },
  });
  assert.equal(always.effectiveStage, 'onboarding');
  assert.equal(always.effective.showComposerHint, true);
  assert.equal(always.effective.showEmptyStarters, true);
});

test('version: semver compare, changelog parser, and background check preserves dismissed/seen state', async () => {
  assert.equal(compareSemver('0.17.0', '0.16.0'), 1);
  assert.equal(compareSemver('0.17.0', '0.17.0'), 0);
  assert.equal(compareSemver('0.17.0-beta.1', '0.17.0'), -1);

  const parsed = parseChangelog([
    '# Changelog',
    '',
    '## 2026-12-12 - v0.17.0: Lifecycle & Settings',
    '- **独立额度面板 (`public/usage.js`)**: 拆分高频配额查看',
    '  - 支持多引擎一键切换',
  ].join('\n'));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].version, '0.17.0');
  assert.equal(parsed[0].highlights[0].title, '独立额度面板');
  assert.deepEqual(parsed[0].highlights[0].files, ['public/usage.js']);
  assert.deepEqual(parsed[0].highlights[0].subItems, ['支持多引擎一键切换']);

  const dirs = await makeDirs();
  try {
    let emitted = [];
    const fakeFetch = async () => ({
      ok: true, status: 200, headers: new Headers({ etag: '"v018"' }),
      json: async () => ({ tag_name: 'v0.18.0', html_url: 'https://example.test/v0.18.0', body: 'New features' }),
    });
    const svc = new VersionService({
      dataDir: dirs.dataDir, current: '0.17.0', enabled: true, fetchImpl: fakeFetch,
      events: { emit: (type, payload) => emitted.push({ type, payload }) },
    });
    await svc.load({ hasPriorInstall: true });
    assert.equal(svc.summary().justUpdated, true);
    assert.equal(svc.summary().seenVersion, '0.16.0');

    // Background check discovers v0.18.0 while preserving justUpdated=true
    const checked = await svc.check({ force: true });
    assert.equal(checked.updateAvailable, true);
    assert.equal(checked.justUpdated, true);

    // Dismiss v0.18.0 -> subsequent background check must NOT resurrect updateAvailable
    await svc.ack({ dismissVersion: '0.18.0' });
    assert.equal(svc.summary().updateAvailable, false);
    const rechecked = await svc.check({ force: false });
    assert.equal(rechecked.updateAvailable, false);
    assert.equal(rechecked.justUpdated, true);

    // Invalid semver rejected
    await assert.rejects(() => svc.ack({ seenVersion: 'not-a-semver' }), /无效/);
  } finally {
    await dirs.cleanup();
  }
});

test('proc: sanitizeChildEnv strips AW_* internal variables while keeping normal & explicit env', () => {
  const clean = sanitizeChildEnv(
    { PATH: '/usr/bin', HOME: '/home/u', AW_GEMINI_API_KEY: 'secret', AW_DATA_DIR: '/srv/data', CLAUDE_CONFIG_DIR: '/c' },
    { NO_COLOR: '1', AW_CODEX_MCP_0_0: 'tok' },
  );
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.NO_COLOR, '1');
  assert.equal(clean.AW_GEMINI_API_KEY, undefined);
  assert.equal(clean.AW_DATA_DIR, undefined);
  assert.equal(clean.AW_CODEX_MCP_0_0, 'tok');
});

test('markdown: 4-backtick code fence does not prematurely close on nested 3-backtick fence', () => {
  const md = [
    '````markdown',
    'Outer start',
    '```js',
    'console.log("nested");',
    '```',
    'Outer end',
    '````',
  ].join('\n');
  const blocks = parseBlocks(md);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'code');
  assert.equal(blocks[0].lang, 'markdown');
  assert.match(blocks[0].text, /```js[\s\S]*console\.log\("nested"\);[\s\S]*```[\s\S]*Outer end/);
});

test('v0.17 routes: version changelog/ack, guidance reset, regenerate idempotency, and Codex commands index', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);

    // Version endpoints & SemVer validation
    const cl = await request(ctx.port, 'GET', '/api/version/changelog', { cookie });
    assert.equal(cl.status, 200);
    assert.ok(cl.json.version?.current);
    assert.ok(Array.isArray(cl.json.entries) && cl.json.entries.length > 0);

    const badAck = await request(ctx.port, 'POST', '/api/version/ack', { body: { seenVersion: 'bad!' }, cookie });
    assert.equal(badAck.status, 400);
    const okAck = await request(ctx.port, 'POST', '/api/version/ack', { body: { seenVersion: cl.json.version.current }, cookie });
    assert.equal(okAck.status, 200);
    assert.equal(okAck.json.version.justUpdated, false);

    // Guidance reset returns to auto + onboarding (not permanently locked 'always')
    const rst = await request(ctx.port, 'POST', '/api/ui-config/guidance/reset', { body: {}, cookie });
    assert.equal(rst.status, 200);
    assert.equal(rst.json.uiConfig.guidance.mode, 'auto');
    assert.equal(rst.json.uiConfig.guidance.stageOverride, 'onboarding');
    assert.equal(rst.json.lifecycle.effectiveStage, 'onboarding');

    // Regenerate idempotency with clientId
    const created = await request(ctx.port, 'POST', '/api/conversations', { body: { message: { text: '你好' } }, cookie });
    assert.equal(created.status, 201);
    const convId = created.json.conversation.id;
    const userMsgId = created.json.userMessage.id;
    await readEvents(ctx.port, `/api/conversations/${convId}/events?run=${created.json.run.id}&after=0`, cookie);

    const cid = 'regen-idemp-1';
    const r1 = await request(ctx.port, 'POST', `/api/conversations/${convId}/regenerate`, {
      body: { userMessageId: userMsgId, clientId: cid }, cookie,
    });
    assert.equal(r1.status, 201);
    await readEvents(ctx.port, `/api/conversations/${convId}/events?run=${r1.json.run.id}&after=0`, cookie);

    const r2 = await request(ctx.port, 'POST', `/api/conversations/${convId}/regenerate`, {
      body: { userMessageId: userMsgId, clientId: cid }, cookie,
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.json.assistantMessage.id, r1.json.assistantMessage.id);

    // Commands index includes both Bash and Codex commandExecution tools
    const conv = ctx.app.store.get(convId);
    const lastAst = conv.messages.filter((m) => m.role === 'assistant').at(-1);
    lastAst.parts.push({ type: 'tool', id: 'cx-cmd-1', name: 'commandExecution', summary: 'ls -la', state: 'done' });
    const cmds = await request(ctx.port, 'GET', `/api/conversations/${convId}/commands`, { cookie });
    assert.equal(cmds.status, 200);
    assert.ok(cmds.json.commands.some((c) => c.id === 'cx-cmd-1' && c.command === 'ls -la'));
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});
