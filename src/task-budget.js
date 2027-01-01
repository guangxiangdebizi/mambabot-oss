import { createHash } from 'node:crypto';
import { USAGE_EVERY_MIN } from './plan-usage.js';

// Token counts include cache hits (run-hooks.js). A subscription window is NOT
// a token balance. Learn its usage separately, in observed percentage points.
const timestamp = (value) => typeof value === 'number' ? value : Date.parse(value || '');
const validSize = (n) => Number.isSafeInteger(n) && n > 0;
const percentage = (n) => Number.isFinite(n) && n >= 0 && n <= 100;
const planName = (name) => typeof name === 'string' ? name.trim().toLowerCase() : '';
const effortOf = (value) => value === '' ? null : value;

/** Fingerprint the saved task, not a single rendering of {{date}} or webhook input.
 * Editing a schedule or account pool must not discard observations of the same work. */
export function taskBudgetKey(task) {
  if (typeof task?.prompt !== 'string') return null;
  const fields = [task.prompt, task.target || 'new', task.dynamicPrompt ? task.variables || {} : null];
  const sorted = (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v;
  return createHash('sha256').update(JSON.stringify(fields, sorted)).digest('hex');
}

// Size identifies a Codex plan window only if there is no ambiguity.
function byDuration(limits) {
  const out = new Map();
  for (const l of Array.isArray(limits) ? limits : []) {
    if (!validSize(l?.windowMins)) continue;
    out.set(l.windowMins, out.has(l.windowMins) ? null : l);
  }
  return out;
}

/**
 * Two PlanUsage.view() snapshots. The caller must certify the account stayed
 * the same and no other known run used it during the observation. Out-of-band
 * use and provider rounding are still possible: this is not a billing receipt.
 */
export function measureTaskBudget(before, after, {
  plan, startedAt, exclusive, maxAgeMs = USAGE_EVERY_MIN * 60_000,
} = {}) {
  const start = timestamp(startedAt);
  const name = planName(plan);
  if (!name || exclusive !== true || !Number.isFinite(start) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return null;
  for (const view of [before, after]) {
    if (!view?.available || view.stale || view.failed || (view.plan && planName(view.plan) !== name)) return null;
  }
  const windows = [];
  const end = byDuration(after.limits);
  for (const [windowMins, a] of byDuration(before.limits)) {
    const b = end.get(windowMins);
    if (!a || !b || a.wasReset || b.wasReset || a.name !== b.name || a.scope !== b.scope || a.kind !== b.kind) continue;
    const t0 = timestamp(a.at);
    const t1 = timestamp(b.at);
    const reset = timestamp(a.resetsAt);
    if (!(start - maxAgeMs <= t0 && t0 <= start && start < t1 && t1 < reset && reset === timestamp(b.resetsAt))) continue;
    // Equal readings can mean consumption below display precision, not zero.
    if (!percentage(a.percent) || !percentage(b.percent) || b.percent <= a.percent) continue;
    windows.push({ windowMins, percent: b.percent - a.percent });
  }
  return windows.length ? { plan: name, windows } : null;
}

// Older records lack a model and effort, and may lack tokens after recovery.
// Use the indexed light conversation, never the chat's current settings.
function legacyReply(task, r, store, checkPrompt) {
  if (!r.replyId || !r.conversationId || !store) return null;
  const conv = store.glance ? store.glance(r.conversationId) : store.get?.(r.conversationId);
  const msg = conv?.messages?.find((m) => m.id === r.replyId);
  if (msg?.role !== 'assistant' || msg.scheduledTaskId !== task.id || msg.status !== 'done') return null;
  if ((conv.projectId ?? null) !== (task.projectId ?? null) || (msg.provider || msg.requested?.provider) !== 'codex') return null;
  if (msg.parts?.some((p) => p.type === 'followup' || p.failover?.previous)) return null;
  if ((msg.modelUsed || msg.requested?.model) !== task.model || effortOf(msg.requested?.effort) !== effortOf(task.effort)) return null;
  if (checkPrompt) {
    // Only a static prompt can be verified after a revision without the template key.
    if (task.dynamicPrompt) return null;
    const user = conv.messages.find(m => m.id === msg.parentId && m.role === 'user');
    if (user?.scheduledTask?.id !== task.id || user.parts?.[0]?.text !== task.prompt) return null;
  }
  return msg;
}

function sample(task, r, store, key, outcome) {
  if (r?.taskId !== task.id || (r.projectId ?? null) !== (task.projectId ?? null)) return null;
  // A needs_owner run can be a blocked login; a continuation counts just its final segment.
  if (r.status !== 'done' || r.error || r.handoffSkipped || (r.outcome ?? 'ok') !== outcome) return null;
  if (r.poolEdited || r.poolTransferred || r.aliases?.length || r.rerunOf) return null;
  if (r.budgetKey && r.budgetKey !== key) return null;
  if (r.model != null && r.model !== task.model) return null;
  if (r.effort !== undefined && effortOf(r.effort) !== effortOf(task.effort)) return null;
  const sameRevision = task.updatedAt != null && r.taskUpdatedAt === task.updatedAt;
  const checkPrompt = key && !r.budgetKey && !sameRevision;
  const needsReply = checkPrompt || r.model == null || r.effort === undefined;
  if (!needsReply && validSize(r.tokens)) return r;
  const msg = legacyReply(task, r, store, checkPrompt);
  if (!msg && needsReply) return null;
  if (!msg?.usage || validSize(r.tokens)) return r;
  const { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0 } = msg.usage;
  const counts = [inputTokens, outputTokens, cacheReadTokens];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return r;
  return { ...r, tokens: inputTokens + outputTokens + cacheReadTokens };
}

// Prefer headroom over an average-sized reservation. P90 (nearest rank)
// uses the largest observation for short histories, not an extrapolation.
const p90 = (values) => values.length ? values.sort((a, b) => a - b)[Math.ceil(0.9 * values.length) - 1] : null;

function usageFor(task, runs, outcome, { plan, store } = {}) {
  if (!task?.id || !task.model || task.effort === undefined) return { tokens: null, samples: 0, windows: [] };
  const key = taskBudgetKey(task);
  const name = planName(plan);
  const tokens = [];
  const windows = new Map();
  for (const run of runs || []) {
    const r = sample(task, run, store, key, outcome);
    if (!r) continue;
    if (validSize(r.tokens)) tokens.push(r.tokens);
    if (!name || planName(r.budget?.plan) !== name) continue;
    for (const [windowMins, w] of byDuration(r.budget.windows)) {
      if (!percentage(w?.percent) || !w.percent) continue;
      if (!windows.has(windowMins)) windows.set(windowMins, []);
      windows.get(windowMins).push(w.percent);
    }
  }
  return {
    tokens: p90(tokens), samples: tokens.length,
    windows: [...windows].sort(([a], [b]) => a - b)
      .map(([windowMins, values]) => ({ windowMins, percent: p90(values), samples: values.length })),
  };
}

/** Forecast a matching task. Empty samples mean unknown, never zero cost. */
export function estimateTaskBudget(task, runs, options) {
  return usageFor(task, runs, 'ok', options);
}

/** Reference only: these observations may not cover the whole task. */
export function estimateIncompleteUsage(task, runs, options) {
  return usageFor(task, runs, 'needs_owner', options);
}
