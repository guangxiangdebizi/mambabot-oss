import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codexUsage } from '../src/codex-resets.js';
import { lighten } from '../src/conversation-light.js';
import { PlanUsage, USAGE_EVERY_MIN } from '../src/plan-usage.js';
import { estimateIncompleteUsage, estimateTaskBudget, measureTaskBudget, taskBudgetKey } from '../src/task-budget.js';

const start = Date.parse('2027-01-01T00:00:00Z');
const plan = 'team';
const task = { id: 'job', projectId: 'work', model: 'gpt-6.3-astra', effort: 'high' };
const done = { taskId: task.id, projectId: task.projectId, model: task.model, effort: task.effort, status: 'done', tokens: 120 };
const options = { plan, exclusive: true, startedAt: new Date(start).toISOString() };
const empty = { tokens: null, samples: 0, windows: [] };

// Exercise the real usage translation and view without persisting any fixture.
function view(at, short, week) {
  const usage = new PlanUsage({ dataDir: '.', service: () => ({}), now: () => at });
  const window = (usedPercent, mins) => ({
    usedPercent, windowDurationMins: mins, resetsAt: start / 1000 + mins * 60,
  });
  const limits = codexUsage({ rateLimits: { primary: window(short, 300), secondary: window(week, 10080) } }).limits;
  usage.readings.test = { at, limits: limits.map(l => ({ ...l, at })) };
  return usage.view('test');
}

test('estimates windows by duration, never by position, tokens or assumed window ratios', () => {
  const a = view(start - 1, 21, 2);
  const b = view(start + 60_000, 27, 4);
  b.limits.reverse();
  const budget = measureTaskBudget(a, b, options);
  assert.deepEqual(budget, { plan, windows: [{ windowMins: 300, percent: 6 }, { windowMins: 10080, percent: 2 }] });
  const runs = [{ ...done, budget }, { ...done, tokens: 2020, budget: { plan: 'plus', windows: [{ windowMins: 300, percent: 25 }] } }];
  const estimate = estimateTaskBudget(task, runs, { plan: 'Team' });
  assert.deepEqual(estimate, { tokens: 2020, samples: 2, windows: [
    { windowMins: 300, percent: 6, samples: 1 }, { windowMins: 10080, percent: 2, samples: 1 },
  ] });
  assert.deepEqual(estimateTaskBudget(task, runs), { tokens: 2020, samples: 2, windows: [] });
});

test('requires fresh observations from the same uninterrupted interval and exclusive account', () => {
  const a = view(start - 1000, 1, 3);
  const b = view(start + 1000, 2, 4);
  for (const patch of [{ plan: '' }, { exclusive: false }, { exclusive: undefined }, { startedAt: null }, { maxAgeMs: 999 }]) {
    assert.equal(measureTaskBudget(a, b, { ...options, ...patch }), null);
  }
  for (const patch of [{ available: false }, { failed: true }, { stale: true }, { plan: 'plus' }, { limits: [] }]) {
    assert.equal(measureTaskBudget({ ...a, ...patch }, b, options), null);
    assert.equal(measureTaskBudget(a, { ...b, ...patch }, options), null);
  }
  assert.equal(measureTaskBudget(view(start - USAGE_EVERY_MIN * 60_000 - 1, 1, 3), b, options), null);
  assert.equal(measureTaskBudget(view(start + 1, 1, 3), b, options), null);
  assert.equal(measureTaskBudget(a, view(start, 2, 4), options), null);
  // An update for one window must not refresh the timestamp of the other.
  const partial = view(start + 1000, 3, 5);
  partial.limits[0].at = a.limits[0].at;
  assert.deepEqual(measureTaskBudget(a, partial, options), { plan, windows: [{ windowMins: 10080, percent: 2 }] });
});

test('rejects reset, unknown, ambiguous, negative, and below-resolution changes independently', () => {
  const a = view(start, 3, 4);
  const b = view(start + 1000, 5, 4);
  assert.deepEqual(measureTaskBudget(a, b, options), { plan, windows: [{ windowMins: 300, percent: 2 }] });
  for (const patch of [
    { resetsAt: null }, { resetsAt: new Date(start + 30_000).toISOString() }, { wasReset: true },
    { scope: 'another' }, { percent: null }, { percent: '6' }, { percent: 101 }, { percent: 2 },
  ]) {
    const altered = structuredClone(b);
    Object.assign(altered.limits[0], patch);
    assert.equal(measureTaskBudget(a, altered, options), null);
  }
  b.limits.push({ ...b.limits[0] });
  assert.equal(measureTaskBudget(a, b, options), null);
});

test('cold start and incomplete, split or unrelated histories do not turn into cheap forecasts', () => {
  const runs = [
    { status: 'error' }, { status: 'running' }, { status: 'timeout' }, { status: 'stopped' },
    { projectId: 'other' }, { taskId: 'other' }, { model: 'other' }, { effort: 'medium' },
    { outcome: 'needs_owner' }, { handoffSkipped: true }, { rerunOf: 'earlier' }, { poolTransferred: true }, { poolEdited: true },
    { aliases: ['next'] }, { error: 'failed' },
  ].map(patch => ({ ...done, budget: { plan, windows: [{ windowMins: 300, percent: 5 }] }, ...patch }));
  assert.deepEqual(estimateTaskBudget(task, [], { plan }), empty);
  assert.deepEqual(estimateTaskBudget(task, runs, { plan }), empty);
  assert.deepEqual(estimateTaskBudget(task, [null, ...[0, -1, NaN, '7', null].map(tokens => ({ ...done, tokens }))]), empty);
});

test('needs_owner is a separate reference, never a forecast or a fallback reservation', () => {
  const measured = percent => ({ plan, windows: [{ windowMins: 300, percent }] });
  const partial = Object.freeze({ ...done, outcome: 'needs_owner', tokens: 50, budget: measured(1) });
  const runs = Object.freeze([
    partial, { ...partial, status: 'error', tokens: 800 }, { ...partial, aliases: ['next'] },
    { ...partial, poolEdited: true }, { ...partial, model: 'other' }, { ...partial, handoffSkipped: true },
  ]);
  const reference = { tokens: 50, samples: 1, windows: [{ windowMins: 300, percent: 1, samples: 1 }] };
  assert.deepEqual(estimateIncompleteUsage(task, runs, { plan }), reference);
  assert.deepEqual(estimateTaskBudget(task, runs, { plan }), empty);
  const mixed = [...runs, { ...done, outcome: 'ok', budget: measured(3) }, done];
  assert.deepEqual(estimateIncompleteUsage(task, mixed, { plan }), reference);
  assert.deepEqual(estimateTaskBudget(task, mixed, { plan }), {
    tokens: 120, samples: 2, windows: [{ windowMins: 300, percent: 3, samples: 1 }],
  });
});

test('nearest-rank upper estimate over the retained history has an independent denominator per window', () => {
  const runs = [7, 1, 10, 3, 8, 2, 6, 4, 9, 5].map(n => ({
    ...done, tokens: 100 * n, budget: { plan, windows: [
      { windowMins: 300, percent: n }, ...(n === 10 ? [{ windowMins: 10080, percent: 2 }] : []),
    ] },
  }));
  assert.deepEqual(estimateTaskBudget(task, runs, { plan }), {
    tokens: 900, samples: 10, windows: [
      { windowMins: 300, percent: 9, samples: 10 }, { windowMins: 10080, percent: 2, samples: 1 },
    ],
  });
});

test('pre-upgrade history uses the exact scheduled reply from the light conversation, not its latest settings', () => {
  const run = { taskId: task.id, projectId: task.projectId, status: 'done', tokens: 130, conversationId: 'conv', replyId: 'reply' };
  const reply = {
    id: run.replyId, role: 'assistant', scheduledTaskId: task.id, status: 'done',
    requested: { provider: 'codex', model: task.model, effort: task.effort },
  };
  const estimate = (patch = {}) => estimateTaskBudget(task, [run], { store: {
    glance: id => id === run.conversationId && lighten({
      projectId: task.projectId, settings: { model: 'different' }, messages: [{ ...reply, ...patch }, { ...reply, id: 'newer' }],
    }),
    get: () => assert.fail('must not reload full conversations'),
  } });
  assert.deepEqual(estimate(), { tokens: 130, samples: 1, windows: [] });
  for (const patch of [
    { id: 'different' }, { scheduledTaskId: 'other' }, { status: 'error' }, { modelUsed: 'switched' },
    { provider: 'claude' }, { requested: { ...reply.requested, effort: 'low' } }, { parts: [{ type: 'followup' }] },
  ]) assert.deepEqual(estimate(patch), empty);
  assert.deepEqual(estimateTaskBudget(task, [{ ...run, aliases: ['newer'] }], { store: {
    glance: () => assert.fail('a split reply never supplies complete usage'),
  } }), empty);
});

test('a model with no effort settings matches an explicit null, not an unknown legacy selection', () => {
  const selected = { ...task, effort: null };
  const exact = { ...done, effort: null };
  assert.deepEqual(estimateTaskBudget(selected, [done, exact, { ...done, effort: undefined }]), {
    tokens: exact.tokens, samples: 1, windows: [],
  });
  assert.deepEqual(estimateTaskBudget({ ...task, effort: undefined }, [exact]), empty);
});

test('template revisions invalidate both measurements; dispatch time and pool edits do not', () => {
  const template = {
    ...task, prompt: 'report {{date}} {{input.topic}}', dynamicPrompt: true, variables: { topic: 'news', filter: { b: 2, a: 1 } },
  };
  const run = { ...done, budgetKey: taskBudgetKey(template), budget: { plan, windows: [{ windowMins: 300, percent: 5 }] } };
  const edit = patch => estimateTaskBudget({ ...template, ...patch }, [run], { plan });
  const unchanged = edit({});
  assert.equal(unchanged.tokens, 120);
  assert.equal(unchanged.windows[0].percent, 5);
  assert.deepEqual(edit({ cron: '* 6 * * *', accountPool: ['other'], updatedAt: 'new' }), unchanged);
  assert.deepEqual(edit({ variables: { filter: { a: 1, b: 2 }, topic: 'news' } }), unchanged);
  assert.deepEqual(edit({ prompt: 'summarize {{date}} {{input.topic}}' }), empty);
  assert.deepEqual(edit({ variables: { ...template.variables, topic: 'history' } }), empty);
  assert.deepEqual(edit({ target: 'same' }), empty);
  assert.deepEqual(edit({ dynamicPrompt: false }), empty);
});

test('pre-upgrade matching survives a pool edit for static prompts and can reconstruct missing tokens', () => {
  const template = { ...task, prompt: 'Report', updatedAt: 'post-pool' };
  const run = { taskId: task.id, projectId: task.projectId, taskUpdatedAt: 'pre-pool', status: 'done', conversationId: 'chat', replyId: 'reply' };
  const user = { id: 'q', role: 'user', scheduledTask: { id: task.id }, parts: [{ type: 'text', text: template.prompt }] };
  const reply = {
    id: run.replyId, role: 'assistant', parentId: 'q', scheduledTaskId: task.id, status: 'done',
    requested: { provider: 'codex', model: task.model, effort: task.effort },
    usage: { inputTokens: 10, cacheReadTokens: 90, outputTokens: 5 },
  };
  const store = { glance: () => lighten({ projectId: task.projectId, messages: [user, reply] }) };
  const edit = patch => estimateTaskBudget({ ...template, ...patch }, [run], { store });
  assert.deepEqual(edit({}), { tokens: 105, samples: 1, windows: [] });
  assert.deepEqual(edit({ prompt: 'New task' }), empty);
  assert.deepEqual(edit({ dynamicPrompt: true }), empty);
  assert.equal(edit({ dynamicPrompt: true, prompt: '{{input.action}}', updatedAt: 'pre-pool' }).tokens, 105);
});
