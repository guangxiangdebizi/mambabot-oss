import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { codexUsage, consumeCodexReset } from '../src/codex-resets.js';
import { client, makeDirs, startApp } from './helpers.js';

const email = 'codex@example.test';
const card = { id: 'opaque-sample', resetType: 'codexRateLimits', status: 'available', title: 'Full reset (Weekly + 5 hr)', expiresAt: 2200000000 };
const raw = { rateLimitResetCredits: { availableCount: 1, credits: [card] } };
const args = { email, left: 1, ref: codexUsage(raw, email).resets.cards[0].ref };

test('reset cards are distinct from paid usage, quota windows and missing data', () => {
  assert.equal(codexUsage(null, email).resets.state, 'failed');
  assert.equal(codexUsage({ rateLimits: { credits: { hasCredits: true } } }, email).resets.state, 'unreported');
  assert.equal(codexUsage({ rateLimitResetCredits: { availableCount: 0, credits: null } }, email).resets.left, 0);
  const usage = codexUsage(raw, email);
  assert.equal(usage.available, false);
  assert.equal(usage.resets.left, 1);
  assert.equal(usage.resets.cards[0].status, 'available');
  assert.ok(!JSON.stringify(usage).includes(card.id));
  for (const patch of [{ expiresAt: 1 }, { paused: true }, { status: 'redeeming' }, { resetType: 'unknown' }]) {
    const data = { rateLimitResetCredits: { availableCount: 1, credits: [{ ...card, ...patch }] } };
    assert.equal(codexUsage(data, email).resets.cards[0].ref, null);
  }
});

test('server rechecks account, card and count; retries use one key and timeouts only re-read', async () => {
  const calls = [];
  const keys = new Set();
  let outcome = 'reset';
  const mock = { async request(method, params) {
    calls.push(method);
    if (method === 'account/read') return { account: { type: 'chatgpt', email }, workspaceRouting: { chatgptAccountId: 'team-1' } };
    if (method === 'account/rateLimits/read') return raw;
    assert.equal(method, 'account/rateLimitResetCredit/consume');
    assert.equal(params.creditId, card.id);
    keys.add(params.idempotencyKey);
    if (outcome === 'uncertain') throw new Error('timeout');
    return { outcome };
  } };
  assert.equal(await consumeCodexReset(mock, { ...args, email: 'different@example.test' }), 'accountChanged');
  assert.equal(await consumeCodexReset(mock, { ...args, accountId: 'team-2' }), 'accountChanged');
  assert.equal(await consumeCodexReset(mock, { ...args, left: 2 }), 'changed');
  assert.equal(await consumeCodexReset(mock, { ...args, ref: 'other' }), 'changed');
  assert.equal(keys.size, 0);
  for (outcome of ['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed', 'uncertain']) assert.equal(await consumeCodexReset(mock, args), outcome);
  assert.equal(keys.size, 1);
  assert.equal(calls.at(-1), 'account/rateLimits/read');
  assert.equal(calls.filter((s) => s.endsWith('consume')).length, 5);
});

test('only a confirmed request reaches the simulated account, concurrent redemption cannot race', async (t) => {
  const dirs = await makeDirs();
  await writeFile(join(dirs.root, 'fake-reset.json'), JSON.stringify(raw));
  const ctx = await startApp(dirs, {
    codexBin: process.execPath, codexHome: dirs.root,
    codexPrefixArgs: [fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))],
  });
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const c = await client(ctx);
  const post = (body) => c.api('POST', '/api/account/reset-credit', { ...args, runtime: 'codex', ...body });
  const usage = async () => (await c.api('GET', '/api/account?runtime=codex')).usage;
  await assert.rejects(post({}), /400/);
  await assert.rejects(post({ runtime: 'claude', confirm: true }), /400/);
  assert.equal((await usage()).resets.left, 1);
  const outcomes = await Promise.all([post({ confirm: true }), post({ confirm: true })]);
  assert.deepEqual(outcomes.map((o) => o.outcome).sort(), ['busy', 'reset']);
  assert.equal((await usage()).resets.left, 0);
  assert.equal((await post({ confirm: true })).outcome, 'noCredit');
});
