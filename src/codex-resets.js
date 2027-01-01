import { createHash } from 'node:crypto';
import { isoOfSec } from './account.js';

// app-server v2: GetAccountRateLimitsResponse.rateLimitResetCredits is independent of
// rateLimits.credits (paid usage). Never expose the backend's opaque credit id.
const signature = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const reference = (email, credit) => signature(email, credit.id, credit.resetType, credit.expiresAt, credit.title, credit.description);
const outcomes = new Set(['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed']);
const granted = (value) => Number.isSafeInteger(value) && value >= 0;

function describe(credit, email, count, now) {
  const end = credit.expiresAt == null ? null : new Date(credit.expiresAt * 1000);
  const validEnd = !end || (Number.isSafeInteger(credit.expiresAt) && Number.isFinite(+end));
  const expired = Boolean(end && +end <= now);
  const supported = credit.resetType === 'codexRateLimits' && validEnd;
  const available = supported && !expired && !credit.paused && count > 0 && credit.status === 'available';
  return {
    label: String(credit.title || 'Codex 额度重置').slice(0, 100),
    scope: String(credit.description || (supported ? '符合条件的 Codex 额度窗口' : '未提供适用范围')).slice(0, 240),
    endsAt: end && validEnd ? end.toISOString() : null,
    status: expired ? 'expired' : credit.paused ? 'paused' : !supported ? 'unsupported'
      : available ? 'available' : ['redeemed', 'redeeming'].includes(credit.status) ? credit.status : 'unknown',
    ref: available && email && typeof credit.id === 'string' && credit.id ? reference(email, credit) : null,
  };
}

export function codexResets(response, email, now = Date.now()) {
  if (response == null) return { state: 'failed' };
  const summary = response.rateLimitResetCredits;
  if (!granted(summary?.availableCount)) return { state: 'unreported' };
  const rows = Array.isArray(summary.credits) ? summary.credits.filter(Boolean) : [];
  return {
    state: 'reported', left: summary.availableCount,
    cards: rows.map((credit) => describe(credit, email, summary.availableCount, now)),
  };
}

export function codexUsage(raw, email) {
  const response = raw || {};
  // The order of feature-specific buckets says nothing about the plan itself.
  const legacy = response.rateLimits;
  const rate = response.rateLimitsByLimitId?.codex || (!legacy?.limitId || legacy.limitId === 'codex' ? legacy : null);
  const limits = ['primary', 'secondary'].filter(k => rate?.[k]).map(k => ({
    name: k === 'primary' ? 'Codex 主额度' : 'Codex 长周期额度', percent: rate[k].usedPercent,
    resetsAt: rate[k].resetsAt ? isoOfSec(rate[k].resetsAt) : null,
    // Before the protocol told the length, the first window was the 5-hour one and the second the weekly.
    windowMins: rate[k].windowDurationMins || (k === 'primary' ? 5 * 60 : 7 * 24 * 60),
  }));
  return { resets: codexResets(raw, email), available: limits.length > 0, limits, extraUsage: { enabled: Boolean(rate?.credits?.hasCredits || rate?.credits?.unlimited), utilization: null } };
}

function attemptKey(email, credit) {
  // Stable across retries, process restarts and two machines logged into the same account.
  const h = signature('mambabot:reset', email, credit.id);
  return [h.slice(0, 8), h.slice(8, 12), '8' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-');
}

export async function consumeCodexReset(client, { email, accountId, ref, left }, configuredEmail = '') {
  const { account, workspaceRouting } = await client.request('account/read');
  if (!email || account?.type !== 'chatgpt' || account.email !== email
    || (configuredEmail && email.toLowerCase() !== configuredEmail.toLowerCase())) return 'accountChanged';
  const before = await client.request('account/rateLimits/read');
  const workspaceId = workspaceRouting?.chatgptAccountId || before?.accountId;
  if (accountId && workspaceId !== accountId) return 'accountChanged';
  const summary = before?.rateLimitResetCredits;
  if (summary?.availableCount === 0) return 'noCredit';
  if (!ref || !granted(left) || left !== summary?.availableCount || !Array.isArray(summary?.credits)) return 'changed';
  const credit = summary.credits.find((c) => c && describe(c, email, left, Date.now()).ref === ref);
  if (!credit) return 'changed';
  try {
    const result = await client.request('account/rateLimitResetCredit/consume', {
      creditId: credit.id, idempotencyKey: attemptKey(email, credit),
    });
    if (outcomes.has(result?.outcome)) return result.outcome;
  } catch { /* A timeout does not prove that a credit was not used. */ }
  // Reconcile without resubmitting. A lower balance alone does not prove what happened.
  const current = await client.request('account/rateLimits/read').catch(() => null);
  const rows = current?.rateLimitResetCredits?.credits;
  return Array.isArray(rows) && rows.some((c) => c?.id === credit.id && c.status === 'redeemed') ? 'alreadyRedeemed' : 'uncertain';
}
