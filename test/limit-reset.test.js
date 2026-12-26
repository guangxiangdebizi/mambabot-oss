import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage } from '../src/account.js';
import { codexUsage } from '../src/codex-resets.js';
import { failoverCause } from '../src/failover.js';
import { normalizeGeminiUsage } from '../src/gemini-protocol.js';
import { limitReset, usedUp } from '../src/limit-reset.js';

const at = '2026-12-24T13:00:00.000Z';
const later = '2026-12-28T09:00:00.000Z';
const reset = (usage, model) => limitReset(usage, model)?.toISOString() ?? null;

/** What each service's CLI answers, with this much used: [5 hours, week, one model's week]. */
const claude = (session, week, opus = 0) => normalizeUsage({ rate_limits: { limits: [
  { kind: 'session', group: 'session', percent: session, resets_at: at },
  { kind: 'weekly_all', group: 'weekly', percent: week, resets_at: later },
  { kind: 'weekly_scoped', group: 'weekly', percent: opus, resets_at: later, scope: { model: { display_name: 'Opus' } } },
] } });
const legacyClaude = (session, week, opus = 0) => normalizeUsage({ rate_limits: {
  five_hour: { utilization: session, resets_at: at }, seven_day: { utilization: week, resets_at: later }, seven_day_opus: { utilization: opus, resets_at: later },
} });
const codex = (first, second, minutes = [300, 10080]) => codexUsage({ rateLimits: {
  primary: { usedPercent: first, windowDurationMins: minutes[0], resetsAt: Date.parse(at) / 1000 },
  secondary: { usedPercent: second, windowDurationMins: minutes[1], resetsAt: Date.parse(later) / 1000 },
} });
const antigravity = (gemini, other) => normalizeGeminiUsage({ groups: [['Gemini Models', gemini], ['Claude and GPT Models', other]].map(([name, left]) => ({
  name, buckets: [
    { id: `${name}-weekly`, window: 'weekly', remaining_fraction: left[1], reset_time: later },
    { id: `${name}-5h`, window: '5h', remaining_fraction: left[0], reset_time: at },
  ],
})) });

test('the reset of the short window counts when only that one is used up, for each service', () => {
  for (const usage of [claude(100, 40), legacyClaude(100, 40), codex(100, 40), codex(100, 40, [])]) {
    assert.equal(reset(usage, 'claude-opus-5-6'), at);
  }
  assert.equal(reset(antigravity([0, 0.4], [1, 1]), 'gemini-4-neon'), at);
});

test('no time to wait for: a week is used up, nothing is, or the window does not say', () => {
  for (const usage of [claude(100, 100), claude(40, 100), codex(100, 100), codex(100, 0, [10080]), antigravity([0, 0], [1, 1])]) {
    assert.equal(reset(usage, 'gemini-4-neon'), null);
  }
  for (const usage of [claude(99, 40), codex(12, 0), antigravity([0.004, 1], [1, 1]), null, { available: false, limits: [] }]) {
    assert.equal(reset(usage, 'gemini-4-neon'), null);
  }
  const vague = { limits: [{ percent: 100, windowMins: 300, resetsAt: null }] };
  assert.equal(reset(vague), null, 'no reset time');
  assert.equal(reset({ limits: [{ percent: 100, resetsAt: at }] }), null, 'no length');
});

test('a window counts for the models it names', () => {
  // A used up Opus week does not hold up a Sonnet task whose 5 hours are used up, and the other way round.
  for (const usage of [claude(100, 40, 100), legacyClaude(100, 40, 100)]) {
    assert.equal(reset(usage, 'claude-sonnet-5-6'), at);
    assert.equal(reset(usage, 'claude-opus-5-6'), null);
    assert.equal(reset(usage, 'opus'), null);
    assert.equal(reset(usage, 'default'), null, 'which model that was is not known: every window counts');
  }
  const mixed = antigravity([0, 0.4], [0, 0]);
  assert.equal(reset(mixed, 'gemini-pro-orchestrator'), at);
  assert.equal(reset(mixed, 'claude-opus-5-5'), null);
  assert.equal(usedUp(mixed, 'claude-opus-5-5').length, 2);
});

test('a limit is recognised by whatever name the service gives it', () => {
  for (const text of [
    "You've hit your limit · resets 3pm (Asia/Shanghai)", "You've hit your 5-hour limit · resets 9pm (Asia/Shanghai)",
    "You've hit your weekly limit · resets Dec 28", "You've hit your Sonnet 5 limit", "You've hit your usage limit. Try again at 9:00 PM.",
  ]) assert.equal(failoverCause({ status: 'error', error: text })?.kind, 'limit', text);
  assert.equal(failoverCause({ status: 'error', error: 'Your workspace is out of credits.' }).kind, 'balance');
  assert.equal(failoverCause({ status: 'error', error: 'rate limits of the site you asked about' }), null);
});
