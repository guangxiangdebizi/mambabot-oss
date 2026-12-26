// First-principles per-CLI context-window metering with strict same-session-lineage isolation.
// Zero cumulative-usage fallthrough: each CLI reads ONLY its native single-turn window field.
import { pathTo, resumePlan } from './store.js';

export const CLI_CONTEXT_PROFILES = {
  claude: { displayMetric: 'used', windowKind: 'standard', compactKind: 'native', warnPct: 75, critPct: 88 },
  codex: { displayMetric: 'remaining', windowKind: 'effective', compactKind: 'native', warnPct: 75, critPct: 90 },
  gemini: { displayMetric: 'used', windowKind: 'standard', compactKind: 'summary_handoff', warnPct: 75, critPct: 90 },
};

const profileOf = (p) => CLI_CONTEXT_PROFILES[p] || CLI_CONTEXT_PROFILES.claude;
const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex', gemini: 'Antigravity', webhook: '外部智能体' };

/** OpenAI/Codex `inputTokens` ALREADY includes `cachedInputTokens`; never double-count cache. */
export function extractCodexLastTokens(codexUsage) {
  const last = codexUsage?.last;
  if (!last || typeof last !== 'object') return null;
  const total = Number(last.totalTokens);
  if (Number.isFinite(total) && total > 0) return Math.round(total);
  const sum = (Number(last.inputTokens) || 0) + (Number(last.outputTokens) || 0);
  return sum > 0 ? Math.round(sum) : null;
}

/** Antigravity `geminiContext` supports canonical `{ totalTokens, maxTokens }` and legacy `{ used, size }`. */
export function extractGeminiContext(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const max = Number(raw.maxTokens ?? raw.size);
  const used = Number(raw.totalTokens ?? raw.used);
  if (!Number.isFinite(max) || max <= 0 || !Number.isFinite(used) || used < 0) return null;
  return { totalTokens: Math.round(used), maxTokens: Math.round(max), compacted: Boolean(raw.compacted) };
}

/** Single-request Claude context from `assistant.message.usage` or `claudeContext`. */
export function extractClaudeStepTokens(u) {
  if (!u || typeof u !== 'object') return null;
  const total = (Number(u.input_tokens ?? u.inputTokens) || 0)
    + (Number(u.cache_creation_input_tokens ?? u.cacheWriteTokens) || 0)
    + (Number(u.cache_read_input_tokens ?? u.cacheReadTokens) || 0)
    + (Number(u.output_tokens ?? u.outputTokens) || 0);
  return total > 0 ? Math.round(total) : null;
}

export function buildContextMeter({
  state = 'empty', provider = 'claude', machine = null, model = null,
  usedTokens = null, maxTokens = null, canCompact = false, live = false,
  precision = 'none', autocompactBufferTokens = null, previousProvider = null, reason = null,
} = {}) {
  const prof = profileOf(provider);
  const hasNums = (state === 'ready' || state === 'compacted') && Number.isFinite(usedTokens) && Number.isFinite(maxTokens) && maxTokens > 0;
  const used = hasNums ? Math.max(0, Math.round(usedTokens)) : null;
  const max = hasNums ? Math.round(maxTokens) : null;
  const usedPct = hasNums ? Math.max(0, Math.min(100, Math.round((used / max) * 100))) : null;
  const remainingPct = usedPct !== null ? Math.max(0, 100 - usedPct) : null;
  let tone = 'muted';
  if (usedPct !== null) {
    tone = usedPct >= prof.critPct ? 'crit' : usedPct >= prof.warnPct ? 'warn' : 'ok';
  }
  return {
    state,
    provider,
    machine: machine || null,
    model: model || null,
    usedTokens: used,
    maxTokens: max,
    usedPct,
    remainingPct,
    pct: usedPct, // backwards-compatible alias
    displayMetric: prof.displayMetric,
    windowKind: prof.windowKind,
    compactKind: prof.compactKind,
    canCompact: Boolean(canCompact),
    ...(autocompactBufferTokens ? { autocompactBufferTokens: Math.round(autocompactBufferTokens) } : {}),
    tone,
    precision,
    live: Boolean(live),
    ...(previousProvider ? { previousProvider } : {}),
    ...(reason ? { reason } : {}),
  };
}

/** Builds a calibrated ContextMeter from a `/status` probe result (e.g. Claude `ContextProbe`). */
export function meterFromStatusContext(ctx, { provider = 'claude', machine = null, model = null, canCompact = false, live = false, precision = 'exact' } = {}) {
  if (!ctx || !Number.isFinite(ctx.maxTokens) || ctx.maxTokens <= 0) return null;
  const buf = (ctx.categories || []).find((c) => c.id === 'autocompact_buffer' || /autocompact/i.test(c.name || ''))?.tokens || null;
  return buildContextMeter({
    state: 'ready', provider, machine, model: ctx.model || model,
    usedTokens: Number(ctx.totalTokens) || 0, maxTokens: ctx.maxTokens,
    canCompact, live, precision, autocompactBufferTokens: buf,
  });
}

function sameLineage(msg, rt, sharedSessions) {
  const mp = msg.provider || 'claude';
  if (mp !== rt.provider) return false;
  if ((msg.machine || null) !== (rt.machine || null)) return false;
  if (rt.provider === 'gemini' || rt.provider === 'codex') return (msg.account || null) === (rt.account || null);
  if (rt.provider === 'claude' && !rt.machine && sharedSessions) {
    return sharedSessions(msg.account || null, rt.account || null);
  }
  return true;
}

function canCompactBranch(conv, path, rt, features) {
  if (features?.compact === false) return false;
  const leafId = path[path.length - 1]?.id ?? null;
  if (rt.provider === 'claude') return Boolean(resumePlan(conv, leafId).resume);
  if (rt.provider === 'codex') {
    const prior = path.filter((m) => m.role === 'assistant').at(-1);
    if (!prior || !sameLineage(prior, rt)) return false;
    return Boolean(prior.codexThreadId && (prior.codexPersistent || prior.codexTurnId));
  }
  if (rt.provider === 'gemini') return path.some((m) => m.role === 'assistant');
  return false;
}

/**
 * Computes zero-cost context meter for the active conversation branch & runtime.
 * Accepts either `(conv, leafId)` (legacy 2-arg) or `(conv, { leafId, runtime, features, sharedSessions, running, machineName })`.
 */
export function computeContextMeter(conv, optsOrLeaf = {}) {
  const opts = typeof optsOrLeaf === 'string' || optsOrLeaf === null ? { leafId: optsOrLeaf } : (optsOrLeaf || {});
  const leafId = opts.leafId ?? conv?.leafId;
  const rt = opts.runtime || {
    provider: conv?.settings?.provider || 'claude',
    account: conv?.settings?.account || null,
    machine: conv?.settings?.machine || null,
  };
  const features = opts.features || null;
  const live = Boolean(opts.running);
  const path = pathTo(conv, leafId);
  const canCompact = canCompactBranch(conv, path, rt, features);
  const modelHint = conv?.settings?.model || null;

  if (features?.context === false || !Object.hasOwn(CLI_CONTEXT_PROFILES, rt.provider)) {
    const where = opts.machineName ? `「${opts.machineName}」上的 ` : (rt.machine ? `「${rt.machine}」上的 ` : '');
    return buildContextMeter({
      state: 'unsupported', provider: rt.provider, machine: rt.machine, model: modelHint,
      canCompact, live, precision: 'none',
      reason: `${where}${PROVIDER_NAMES[rt.provider] || rt.provider} 暂不支持实时上下文统计`,
    });
  }

  const latest = [...path].reverse().find((m) => m.role === 'assistant');
  if (!latest) {
    return buildContextMeter({ state: 'empty', provider: rt.provider, machine: rt.machine, model: modelHint, canCompact: false, live });
  }

  if (!sameLineage(latest, rt, opts.sharedSessions)) {
    const prev = latest.provider || 'claude';
    return buildContextMeter({
      state: 'pending_switch', provider: rt.provider, machine: rt.machine, model: modelHint,
      canCompact, live, precision: 'none', previousProvider: prev,
      reason: `已切换至 ${PROVIDER_NAMES[rt.provider] || rt.provider}，下条回复将携带前序摘要开启新会话`,
    });
  }

  const model = latest.modelUsed || latest.requested?.model || modelHint;

  if (rt.provider === 'gemini') {
    const gc = extractGeminiContext(latest.geminiContext);
    if (gc) {
      return buildContextMeter({
        state: gc.compacted ? 'compacted' : 'ready', provider: 'gemini', machine: rt.machine, model,
        usedTokens: gc.totalTokens, maxTokens: gc.maxTokens, canCompact, live,
        precision: gc.compacted ? 'estimate' : 'stream',
      });
    }
    return buildContextMeter({
      state: 'empty', provider: 'gemini', machine: rt.machine, model, canCompact, live,
      reason: '等待 Antigravity 上报本轮上下文窗口',
    });
  }

  if (rt.provider === 'codex') {
    const used = extractCodexLastTokens(latest.codexUsage);
    const max = Number(latest.codexUsage?.modelContextWindow || latest.codexUsage?.contextWindow) || 0;
    if (used !== null && max > 0) {
      return buildContextMeter({
        state: 'ready', provider: 'codex', machine: rt.machine, model,
        usedTokens: used, maxTokens: max, canCompact, live, precision: 'stream',
      });
    }
    return buildContextMeter({
      state: 'empty', provider: 'codex', machine: rt.machine, model, canCompact, live,
      reason: '等待 Codex 上报本轮有效上下文窗口',
    });
  }

  // Claude Code: strictly read single-step `claudeContext` (never cumulative billing `m.usage`).
  const cc = latest.claudeContext;
  if (cc && Number.isFinite(cc.totalTokens) && Number.isFinite(cc.maxTokens) && cc.maxTokens > 0) {
    return buildContextMeter({
      state: cc.source === 'compact_boundary' ? 'compacted' : 'ready',
      provider: 'claude', machine: rt.machine, model,
      usedTokens: cc.totalTokens, maxTokens: cc.maxTokens, canCompact, live,
      precision: cc.source === 'probe' ? 'exact' : 'stream',
      autocompactBufferTokens: cc.autocompactBufferTokens || null,
    });
  }

  return buildContextMeter({
    state: 'probe_needed', provider: 'claude', machine: rt.machine, model, canCompact, live,
    precision: 'none', reason: '历史对话未记录单步上下文，点击查看明细可即时探测',
  });
}

/** Throttled emitter helper shared by Claude / Codex / Antigravity runners for smooth live SSE updates. */
export function createMeterEmitter(emit) {
  let lastKey = '';
  let lastPct = -1;
  let lastTokens = -1;
  return (meter, force = false) => {
    if (!meter) return;
    const key = `${meter.state}|${meter.provider}|${meter.maxTokens ?? ''}|${meter.live}`;
    const pctChanged = meter.usedPct !== null && Math.abs(meter.usedPct - lastPct) >= 1;
    const tokChanged = meter.usedTokens !== null && Math.abs(meter.usedTokens - lastTokens) >= 2000;
    if (!force && key === lastKey && !pctChanged && !tokChanged) return;
    lastKey = key;
    if (meter.usedPct !== null) lastPct = meter.usedPct;
    if (meter.usedTokens !== null) lastTokens = meter.usedTokens;
    emit({ type: 'meta', contextMeter: meter });
  };
}
