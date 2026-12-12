// Dual-source monotonic user lifecycle & maturity stage engine.
// Combines zero-PII conversation history metrics (from ConversationStore) with persistent
// behavioral milestones (from behavior-state.json) so scaffolding naturally fades over time
// (onboarding -> familiar -> veteran) without ever misclassifying upgrading veterans as newbies.
// Pure domain module with zero HTTP-layer imports.

export const LIFECYCLE_STAGES = ['onboarding', 'familiar', 'veteran'];
export const GUIDANCE_MODES = ['auto', 'always', 'quiet'];

const DAY_MS = 24 * 60 * 60 * 1000;

export function defaultLifecycleState() {
  return {
    firstSeenAt: 0,
    peakActiveDays: 0,
    peakConversations: 0,
    peakUserMessages: 0,
    milestones: {
      customizedUi: false,
      usedSlash: false,
      steerCount: 0,
      editCount: 0,
      clickedStarters: [],
    },
  };
}

export function normalizeLifecycleState(raw) {
  const def = defaultLifecycleState();
  if (!raw || typeof raw !== 'object') return def;
  const m = raw.milestones && typeof raw.milestones === 'object' ? raw.milestones : {};
  return {
    firstSeenAt: Number.isFinite(raw.firstSeenAt) && raw.firstSeenAt > 0 ? Math.round(raw.firstSeenAt) : 0,
    peakActiveDays: Number.isFinite(raw.peakActiveDays) && raw.peakActiveDays > 0 ? Math.round(raw.peakActiveDays) : 0,
    peakConversations: Number.isFinite(raw.peakConversations) && raw.peakConversations > 0 ? Math.round(raw.peakConversations) : 0,
    peakUserMessages: Number.isFinite(raw.peakUserMessages) && raw.peakUserMessages > 0 ? Math.round(raw.peakUserMessages) : 0,
    milestones: {
      customizedUi: Boolean(m.customizedUi),
      usedSlash: Boolean(m.usedSlash),
      steerCount: Number.isFinite(m.steerCount) && m.steerCount > 0 ? Math.round(m.steerCount) : 0,
      editCount: Number.isFinite(m.editCount) && m.editCount > 0 ? Math.round(m.editCount) : 0,
      clickedStarters: Array.isArray(m.clickedStarters) ? [...new Set(m.clickedStarters.filter((x) => typeof x === 'string'))].slice(0, 20) : [],
    },
  };
}

function dayStamp(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Extracts zero-PII aggregate maturity facts from ConversationStore in memory. */
export function collectStoreMetrics(store) {
  if (!store?.items || !(store.items instanceof Map)) {
    return { conversations: 0, userMessages: 0, earliestAt: 0, days: new Set() };
  }
  let userMessages = 0;
  let earliestAt = 0;
  const days = new Set();
  for (const conv of store.items.values()) {
    const created = Date.parse(conv.createdAt || '');
    if (Number.isFinite(created) && created > 0) {
      if (!earliestAt || created < earliestAt) earliestAt = created;
      const ds = dayStamp(created);
      if (ds) days.add(ds);
    }
    for (const msg of conv.messages || []) {
      if (msg.role !== 'user') continue;
      userMessages += 1;
      const mts = Date.parse(msg.createdAt || '');
      if (Number.isFinite(mts) && mts > 0) {
        if (!earliestAt || mts < earliestAt) earliestAt = mts;
        const ds = dayStamp(mts);
        if (ds) days.add(ds);
      }
    }
  }
  return { conversations: store.items.size, userMessages, earliestAt, days };
}

/** Computes inferred & effective lifecycle stage and concrete scaffolding flags. */
export function computeLifecycle({
  store = null,
  behaviorState = {},
  behaviorEvents = [],
  uiConfig = {},
  nowMs = Date.now(),
}) {
  const saved = normalizeLifecycleState(behaviorState?.lifecycle);
  const st = collectStoreMetrics(store);
  const allDays = new Set(st.days);
  let earliestEv = 0;
  for (const ev of behaviorEvents || []) {
    if (!ev || !Number.isFinite(ev.ts)) continue;
    if (!earliestEv || ev.ts < earliestEv) earliestEv = ev.ts;
    const ds = dayStamp(ev.ts);
    if (ds) allDays.add(ds);
  }
  const origins = [saved.firstSeenAt, st.earliestAt, earliestEv].filter((t) => Number.isFinite(t) && t > 0);
  const firstSeenAt = origins.length ? Math.min(...origins) : 0;
  const accountAgeDays = firstSeenAt ? Math.max(0, Math.floor((nowMs - firstSeenAt) / DAY_MS)) : 0;
  const activeDays = Math.max(saved.peakActiveDays, allDays.size);
  const totalConversations = Math.max(saved.peakConversations, st.conversations);
  const totalMessages = Math.max(saved.peakUserMessages, st.userMessages);

  const milestones = {
    ...saved.milestones,
    customizedUi: saved.milestones.customizedUi || (uiConfig?.preset && uiConfig.preset !== 'standard'),
  };

  let inferredStage = 'onboarding';
  let reason = '初次上手期，保留清晰的操作与功能引导';
  if (
    (activeDays >= 10 && totalMessages >= 50)
    || (accountAgeDays >= 14 && totalConversations >= 15 && totalMessages >= 40)
    || (totalConversations >= 30 && totalMessages >= 80)
  ) {
    inferredStage = 'veteran';
    reason = `活跃 ${activeDays} 天 · ${totalConversations} 个对话 · ${totalMessages} 条消息`;
  } else if (
    (activeDays >= 3 && totalMessages >= 10)
    || (totalConversations >= 5 && totalMessages >= 20)
    || (milestones.customizedUi && totalMessages >= 5)
  ) {
    inferredStage = 'familiar';
    reason = `活跃 ${activeDays} 天 · ${totalConversations} 个对话 · 已熟悉基础操作`;
  }

  const guidance = uiConfig?.guidance || {};
  const mode = GUIDANCE_MODES.includes(guidance.mode) ? guidance.mode : 'auto';
  const stageOverride = LIFECYCLE_STAGES.includes(guidance.stageOverride) ? guidance.stageOverride : null;

  let effectiveStage = inferredStage;
  if (mode === 'always') effectiveStage = 'onboarding';
  else if (mode === 'quiet') effectiveStage = 'veteran';
  else if (stageOverride) effectiveStage = stageOverride;

  const comp = uiConfig?.composer || {};
  const resolveFlag = (val, autoResult) => {
    if (mode === 'quiet') return false;
    if (mode === 'always') return true;
    return val === true ? true : val === false ? false : autoResult;
  };

  const showComposerHint = resolveFlag(comp.showHint, effectiveStage === 'onboarding');
  const showEmptyStarters = resolveFlag(comp.showStarters, effectiveStage === 'onboarding');
  const showEmptySubtitle = mode === 'quiet' ? false : (mode === 'always' ? true : effectiveStage === 'onboarding');
  const allowProactiveNudge = mode !== 'quiet' && effectiveStage !== 'onboarding';

  return {
    inferredStage,
    effectiveStage,
    mode,
    stageOverride,
    reason,
    metrics: {
      firstSeenAt: firstSeenAt || null,
      accountAgeDays,
      activeDays,
      totalConversations,
      totalMessages,
    },
    milestones,
    effective: {
      showComposerHint,
      showEmptyStarters,
      showEmptySubtitle,
      showSteerHint: mode !== 'quiet' && effectiveStage !== 'veteran' && milestones.steerCount < 2,
      showEditBranchNote: effectiveStage === 'onboarding' || (effectiveStage === 'familiar' && milestones.editCount < 2),
      allowProactiveNudge,
      nudgeHighOnly: effectiveStage === 'veteran',
    },
  };
}
