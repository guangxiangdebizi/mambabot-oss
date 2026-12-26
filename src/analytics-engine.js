// Unified Analytics & Insights Engine:
// - Primary source: ConversationStore (full multi-month history, exact tree-ancestor dedup)
// - Secondary source: UsageLedger tombstones (preserves deleted convs + standalone unit tests)
// - Tier-1 lean per-conversation projection cache (non-blocking chunked warmup, <5MB RAM)
// - Tier-2 query memoization (<15ms hot path, instant invalidation on mutations)
import {
  COST_BASIS_NOTE, buildTokenSummary, modelDisplayName, providerLabel, roundUsd,
} from './analytics-pricing.js';
import { buildWordCloud } from './analytics-text.js';
import { compactionBreakdown } from './compactions.js';
import {
  TOOL_CATEGORY_LABEL, convVersionKey, extractConvFacts, msgFingerprint,
} from './analytics-extract.js';
import {
  DAY_MS, buildPersonaTraits, computeCircadian, computeEngagement,
  localDayKey, localMidnightMs, percentile, summarizeSurfaces,
} from './analytics-habits.js';
import {
  addToBucket, buildProjectDetail, clampTzOffset, finalizeBuckets,
  makeBucket, normalizeOrphanLedgerRuns, pctDelta,
} from './analytics-buckets.js';

const MAX_CACHE_ENTRIES = 12;
const CACHE_TTL_MS = 30_000;
const WARMUP_BATCH = 32;

function serverZoneName() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

export class UnifiedAnalyticsEngine {
  constructor({ store = null, usageLedger = null, projects = null, behavior = null } = {}) {
    this.store = store;
    this.usageLedger = usageLedger;
    this.projects = projects;
    this.behavior = behavior;
    this.convCache = new Map(); // convId -> ConvFacts
    this.summaryCache = new Map(); // key -> { at, data }
    this.mutationEpoch = 1;
    this.warmupTimer = null;
  }

  invalidateConv(convId = null) {
    if (convId) this.convCache.delete(convId);
    this.mutationEpoch += 1;
    this.summaryCache.clear();
  }

  invalidateAll() {
    this.convCache.clear();
    this.mutationEpoch += 1;
    this.summaryCache.clear();
  }

  /** Non-blocking chunked Tier-1 warmup after startup so HTTP requests stay <10ms. */
  scheduleWarmup() {
    if (!this.store?.items || this.warmupTimer) return;
    const ids = [...this.store.items.keys()];
    let idx = 0;
    const step = () => {
      this.warmupTimer = null;
      const forkedSources = this.#forkedSourceFingerprints();
      const end = Math.min(ids.length, idx + WARMUP_BATCH);
      for (; idx < end; idx += 1) {
        const conv = this.store.items.get(ids[idx]);
        if (conv) this.#ensureConvFacts(conv, forkedSources);
      }
      if (idx < ids.length) this.warmupTimer = setImmediate(step);
    };
    this.warmupTimer = setImmediate(step);
  }

  stop() {
    if (this.warmupTimer) { clearImmediate(this.warmupTimer); this.warmupTimer = null; }
  }

  #forkedSourceFingerprints() {
    if (!this.store?.items) return null;
    const sourceIds = new Set();
    for (const c of this.store.items.values()) {
      if (c?.forkedFrom?.convId) sourceIds.add(c.forkedFrom.convId);
    }
    if (!sourceIds.size) return null;
    const fps = new Set();
    for (const sid of sourceIds) {
      const src = this.store.items.get(sid);
      for (const m of src?.messages || []) fps.add(msgFingerprint(m));
    }
    return fps;
  }

  #ensureConvFacts(conv, forkedFingerprints) {
    const key = convVersionKey(conv);
    const cached = this.convCache.get(conv.id);
    if (cached && cached.versionKey === key) return cached;
    const facts = extractConvFacts(conv, { forkedFingerprints });
    this.convCache.set(conv.id, facts);
    return facts;
  }

  #collectAllFacts() {
    const convFacts = [];
    const liveConvIds = new Set();
    const liveMsgIds = new Set();
    let activeIgnored = 0;
    let forkedDeduped = 0;
    let earliestMs = 0;

    if (this.store?.items) {
      const forkedFingerprints = this.#forkedSourceFingerprints();
      for (const conv of this.store.items.values()) {
        liveConvIds.add(conv.id);
        const f = this.#ensureConvFacts(conv, forkedFingerprints);
        convFacts.push(f);
        activeIgnored += f.activeRuns;
        forkedDeduped += f.forkedDeduped;
        for (const r of f.runs) {
          liveMsgIds.add(r.msgId);
          if (!earliestMs || r.ts < earliestMs) earliestMs = r.ts;
        }
        for (const u of f.utterances) {
          if (!earliestMs || u.ts < earliestMs) earliestMs = u.ts;
        }
      }
      // Prune deleted conversations from Tier-1 cache
      if (this.convCache.size > liveConvIds.size) {
        for (const id of this.convCache.keys()) {
          if (!liveConvIds.has(id)) this.convCache.delete(id);
        }
      }
    }

    const orphanRuns = normalizeOrphanLedgerRuns(this.usageLedger?.records, liveConvIds, liveMsgIds);
    for (const r of orphanRuns) {
      if (!earliestMs || r.ts < earliestMs) earliestMs = r.ts;
    }

    return { convFacts, orphanRuns, activeIgnored, forkedDeduped, earliestMs };
  }

  #projectName(pid) {
    if (!pid) return '普通对话（无项目）';
    return this.projects?.get?.(pid)?.name || pid.slice(0, 8);
  }

  summarize({ days = 30, scope = 'all', tzOffset = null, nowMs = Date.now() } = {}) {
    const t0 = performance.now();
    const tzOffsetMin = clampTzOffset(tzOffset);
    const normScope = scope === 'human' || scope === 'scheduled' ? scope : 'all';
    const isAllRange = days === 0 || days === 'all' || Number(days) === 0;
    const reqDays = isAllRange ? 0 : Math.max(1, Math.min(3650, Number(days) || 30));

    const behEvents = typeof this.behavior?.events === 'function' ? this.behavior.events() : [];
    const todayKey = localDayKey(nowMs, tzOffsetMin);
    const projSize = this.projects?.list ? this.projects.list().length : 0;
    const storeTop = this.store?.list ? (this.store.list()[0]?.updatedAt || '') : '';
    const storeSize = this.store?.items?.size || 0;
    const ledgerLen = this.usageLedger?.records?.length || 0;
    const cacheKey = `${reqDays}|${normScope}|${tzOffsetMin}|${todayKey}|${this.mutationEpoch}|${storeSize}:${storeTop}:${ledgerLen}|${behEvents.length}|${projSize}`;
    const hit = this.summaryCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

    const { convFacts, orphanRuns, activeIgnored, forkedDeduped, earliestMs } = this.#collectAllFacts();
    const todayMid = localMidnightMs(nowMs, tzOffsetMin);
    const historyDays = earliestMs ? Math.max(1, Math.floor((todayMid - localMidnightMs(earliestMs, tzOffsetMin)) / DAY_MS) + 1) : 1;
    const spanDays = isAllRange ? Math.max(7, Math.min(3650, historyDays)) : reqDays;
    const windowStartMs = todayMid - (spanDays - 1) * DAY_MS;
    const prevStartMs = isAllRange || spanDays > 120 ? null : windowStartMs - spanDays * DAY_MS;

    // Flatten runs & human utterances across current window and prior window (for deltas)
    const allWindowRuns = [];
    const humanWindowRuns = [];
    const scopedRuns = [];
    const prevScopedRuns = [];
    const humanTimestamps = [];
    const prevHumanTimestamps = [];
    const scheduledTimestamps = [];
    const wordBags = [];
    const toolCatTotals = Object.create(null);
    const toolNameTotals = Object.create(null);
    const machineRuns = new Map();
    const humanConvTurns = new Map();
    const humanConvTools = new Map();
    const promptCharLens = [];
    const runToolCounts = [];
    let humanFollowups = 0;
    let humanStopped = 0;
    let regenBranches = 0;
    let editBranches = 0;
    let compactCount = 0;
    let approvalCount = 0;
    let inferredSteers = 0;
    let localRuns = 0;
    let remoteRuns = 0;

    const matchScope = (r) => (normScope === 'all' ? true : normScope === 'human' ? !r.scheduled : r.scheduled);

    for (const f of convFacts) {
      let convHasWindowHuman = false;
      const winUttBags = [];
      for (const u of f.utterances) {
        if (u.ts >= windowStartMs && u.ts <= nowMs) {
          convHasWindowHuman = true;
          humanTimestamps.push(u.ts);
          if (u.chars > 0) promptCharLens.push(u.chars);
          if (u.bag) winUttBags.push(u.bag);
        } else if (prevStartMs !== null && u.ts >= prevStartMs && u.ts < windowStartMs) {
          prevHumanTimestamps.push(u.ts);
        }
      }
      if (winUttBags.length) {
        wordBags.push({ convId: f.convId, title: f.title, updatedAt: f.updatedAt, projectId: f.projectId, utterances: winUttBags });
      }

      let convInWindow = false;
      for (const r of f.runs) {
        if (r.ts >= windowStartMs && r.ts <= nowMs) {
          convInWindow = true;
          allWindowRuns.push(r);
          if (r.scheduled) scheduledTimestamps.push(r.ts);
          else {
            humanWindowRuns.push(r);
            humanConvTurns.set(f.convId, (humanConvTurns.get(f.convId) || 0) + 1);
            humanConvTools.set(f.convId, (humanConvTools.get(f.convId) || 0) + r.toolCount);
            runToolCounts.push(r.toolCount);
            humanFollowups += r.followupCount;
            if (r.status === 'stopped') humanStopped += 1;
          }
          if (matchScope(r)) {
            scopedRuns.push(r);
            if (r.machine) {
              remoteRuns += 1;
              machineRuns.set(r.machine, (machineRuns.get(r.machine) || 0) + 1);
            } else localRuns += 1;
          }
        } else if (prevStartMs !== null && r.ts >= prevStartMs && r.ts < windowStartMs) {
          if (matchScope(r)) prevScopedRuns.push(r);
        }
      }

      if (convInWindow || convHasWindowHuman) {
        regenBranches += f.regenBranches;
        editBranches += f.editBranches;
        compactCount += f.compactCount;
        approvalCount += f.approvalCount;
        inferredSteers += f.inferredSteers;
        for (const [cat, n] of Object.entries(f.toolCatCounts)) toolCatTotals[cat] = (toolCatTotals[cat] || 0) + n;
        for (const [k, n] of Object.entries(f.toolCounts)) toolNameTotals[k] = (toolNameTotals[k] || 0) + n;
      }
    }

    for (const r of orphanRuns) {
      if (r.ts >= windowStartMs && r.ts <= nowMs) {
        allWindowRuns.push(r);
        if (r.scheduled) scheduledTimestamps.push(r.ts); else humanWindowRuns.push(r);
        if (matchScope(r)) { scopedRuns.push(r); localRuns += 1; }
      } else if (prevStartMs !== null && r.ts >= prevStartMs && r.ts < windowStartMs) {
        if (matchScope(r)) prevScopedRuns.push(r);
      }
    }

    // Aggregate primary window buckets
    const byProvider = new Map();
    const byModel = new Map();
    const byProject = new Map();
    const byDay = new Map();
    const dailyByProvider = new Map();

    for (let i = 0; i < spanDays; i += 1) {
      const dk = localDayKey(windowStartMs + i * DAY_MS, tzOffsetMin);
      const b = makeBucket(dk, dk);
      b.activeUsageMs = 0;
      b.humanPrompts = 0;
      b.byProvider = {};
      byDay.set(dk, b);
      dailyByProvider.set(dk, b.byProvider);
    }

    let totIn = 0; let totOut = 0; let totCW = 0; let totCR = 0;
    let totalCostUsd = 0; let reportedCostUsd = 0; let estimatedCostUsd = 0;
    let reportedRuns = 0; let estimatedRuns = 0; let unpricedRuns = 0;
    let doneRuns = 0; let stoppedRuns = 0; let failedRuns = 0; let transferredRuns = 0;

    for (const r of scopedRuns) {
      totIn += r.input; totOut += r.output; totCW += r.cacheWrite; totCR += r.cacheRead;
      totalCostUsd = roundUsd(totalCostUsd + r.costUsd);
      if (r.costBasis === 'reported') { reportedCostUsd = roundUsd(reportedCostUsd + r.costUsd); reportedRuns += 1; }
      else if (r.costBasis === 'estimated') { estimatedCostUsd = roundUsd(estimatedCostUsd + r.costUsd); estimatedRuns += 1; }
      else if (r.costBasis === 'unpriced') unpricedRuns += 1;

      if (r.status === 'done') doneRuns += 1;
      else if (r.status === 'stopped') stoppedRuns += 1;
      else if (r.status === 'error' || r.status === 'timeout') failedRuns += 1;
      else if (r.status === 'transferred') transferredRuns += 1;

      addToBucket(byProvider, r.provider, providerLabel(r.provider), r);
      addToBucket(byModel, `${r.provider}:${r.model}`, modelDisplayName(r.model), r).provider = r.provider;
      addToBucket(byProject, r.projectId || '_none', this.#projectName(r.projectId), r);

      const dk = localDayKey(r.ts, tzOffsetMin);
      const dayRec = byDay.get(dk);
      if (dayRec) {
        addToBucket(byDay, dk, dk, r);
        const dp = dailyByProvider.get(dk);
        const curP = dp[r.provider] || { runs: 0, nonCacheReadTokens: 0, aiComputeMs: 0, costUsd: 0 };
        curP.runs += 1;
        curP.nonCacheReadTokens += r.input + r.output + r.cacheWrite;
        curP.aiComputeMs += r.durationMs;
        curP.costUsd = roundUsd(curP.costUsd + r.costUsd);
        dp[r.provider] = curP;
      }
    }

    for (const ts of humanTimestamps) {
      const dk = localDayKey(ts, tzOffsetMin);
      const dayRec = byDay.get(dk);
      if (dayRec) dayRec.humanPrompts += 1;
    }

    const tokens = buildTokenSummary({ input: totIn, output: totOut, cacheWrite: totCW, cacheRead: totCR });
    const engagement = computeEngagement({
      humanTimestamps, humanRuns: humanWindowRuns, allRuns: scopedRuns,
      behaviorEvents: behEvents, windowStartMs, nowMs, tzOffsetMin,
    });
    for (const [dk, ms] of engagement.activeByDay) {
      const dayRec = byDay.get(dk);
      if (dayRec) dayRec.activeUsageMs = ms;
    }
    delete engagement.activeByDay;

    const tzName = tzOffsetMin === -new Date().getTimezoneOffset() ? serverZoneName() : `UTC${tzOffsetMin >= 0 ? '+' : ''}${(tzOffsetMin / 60).toFixed(tzOffsetMin % 60 ? 1 : 0)}`;
    const circadian = computeCircadian({
      humanTimestamps, scheduledTimestamps, windowStartMs, nowMs, tzOffsetMin, timezone: tzName,
    });
    const topics = buildWordCloud(wordBags, { limit: 36 });
    const surfaces = summarizeSurfaces(behEvents, { windowStartMs, nowMs, tzOffsetMin });

    // Tool taxonomy summary
    const totalToolCalls = Object.values(toolCatTotals).reduce((s, n) => s + n, 0);
    const toolsByCat = Object.entries(toolCatTotals)
      .sort((a, b) => b[1] - a[1])
      .map(([key, count]) => ({
        key,
        label: TOOL_CATEGORY_LABEL[key] || key,
        count,
        share: totalToolCalls ? Number((count / totalToolCalls).toFixed(3)) : 0,
      }));
    const topTools = Object.entries(toolNameTotals)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([k, count]) => {
        const [category, name] = k.split('|');
        return { name, category, categoryLabel: TOOL_CATEGORY_LABEL[category] || category, count };
      });

    // Interaction depth & style
    const turnArr = [...humanConvTurns.values()].sort((a, b) => a - b);
    const humanConvs = turnArr.length;
    let deepConvs = 0;
    for (const [cid, turns] of humanConvTurns) {
      if (turns >= 5 || (humanConvTools.get(cid) || 0) >= 20) deepConvs += 1;
    }
    runToolCounts.sort((a, b) => a - b);
    promptCharLens.sort((a, b) => a - b);
    const hRuns = humanWindowRuns.length;
    const interaction = {
      humanConversations: humanConvs,
      avgTurnsPerConv: humanConvs ? Number((hRuns / humanConvs).toFixed(2)) : 0,
      medianTurnsPerConv: percentile(turnArr, 0.5),
      deepConvShare: humanConvs ? Number((deepConvs / humanConvs).toFixed(3)) : 0,
      avgToolsPerRun: hRuns ? Number((runToolCounts.reduce((s, x) => s + x, 0) / hRuns).toFixed(1)) : 0,
      medianToolsPerRun: percentile(runToolCounts, 0.5),
      followupRate: hRuns ? Number((humanFollowups / hRuns).toFixed(3)) : 0,
      stopRate: hRuns ? Number((humanStopped / hRuns).toFixed(3)) : 0,
      steerRate: hRuns ? Number((Math.max(inferredSteers, surfaces.steerEvents) / hRuns).toFixed(3)) : 0,
      regenRate: hRuns ? Number((regenBranches / hRuns).toFixed(3)) : 0,
      editBranchRate: humanTimestamps.length ? Number((editBranches / humanTimestamps.length).toFixed(3)) : 0,
      avgPromptChars: promptCharLens.length ? Math.round(promptCharLens.reduce((s, x) => s + x, 0) / promptCharLens.length) : 0,
      medianPromptChars: percentile(promptCharLens, 0.5),
      compactCount,
      approvalCount,
      slashEvents: surfaces.slashEvents,
      modelSwitchEvents: surfaces.modelSwitchEvents,
    };

    const byProviderArr = finalizeBuckets(byProvider);
    const byModelArr = finalizeBuckets(byModel).slice(0, 14);
    const byProjectArr = finalizeBuckets(byProject).slice(0, 14);
    const persona = buildPersonaTraits({
      humanRuns: hRuns,
      totalRuns: allWindowRuns.length,
      scheduledRuns: allWindowRuns.length - hRuns,
      circadian, engagement, byProvider: byProviderArr, tools: toolsByCat, surfaces, interaction,
    });

    // Period-over-period deltas
    let delta = null;
    if (prevStartMs !== null) {
      const prevRunsCount = prevScopedRuns.length;
      const prevNonCache = prevScopedRuns.reduce((s, r) => s + r.input + r.output + r.cacheWrite, 0);
      const prevCost = prevScopedRuns.reduce((s, r) => s + r.costUsd, 0);
      const prevEng = computeEngagement({
        humanTimestamps: prevHumanTimestamps, humanRuns: prevScopedRuns.filter((r) => !r.scheduled),
        allRuns: prevScopedRuns, behaviorEvents: behEvents, windowStartMs: prevStartMs, nowMs: windowStartMs, tzOffsetMin,
      });
      delta = {
        runsPct: pctDelta(scopedRuns.length, prevRunsCount),
        activeMsPct: pctDelta(engagement.activeUsageMs, prevEng.activeUsageMs),
        nonCacheTokensPct: pctDelta(tokens.nonCacheRead, prevNonCache),
        costPct: pctDelta(totalCostUsd, prevCost),
      };
    }

    const totalAllInWindow = allWindowRuns.length;
    const schedInWindow = totalAllInWindow - hRuns;
    const pricedCount = reportedRuns + estimatedRuns;

    const result = {
      autoCompactions: compactionBreakdown(scopedRuns, (id) => this.store?.items?.get(id)?.title),
      // Legacy top-level keys preserved 100% for backward compatibility
      days: spanDays,
      totalRuns: scopedRuns.length,
      scheduledRuns: normScope === 'human' ? 0 : schedInWindow,
      failedRuns,
      totalTokens: tokens.gross,
      totalCostUsd,
      byProvider: byProviderArr,
      byModel: byModelArr,
      byProject: byProjectArr,
      daily: [...byDay.values()],
      // Rich v2 structured analytics payload
      meta: {
        schemaVersion: 2,
        range: isAllRange ? 'all' : `${spanDays}d`,
        scope: normScope,
        timezone: tzName,
        tzOffsetMin,
        windowStart: localDayKey(windowStartMs, tzOffsetMin),
        windowEnd: todayKey,
        historySince: earliestMs ? localDayKey(earliestMs, tzOffsetMin) : todayKey,
        historyDays,
        sources: {
          storeRuns: scopedRuns.length - orphanRuns.filter((r) => r.ts >= windowStartMs && r.ts <= nowMs && matchScope(r)).length,
          ledgerOrphanRuns: orphanRuns.filter((r) => r.ts >= windowStartMs && r.ts <= nowMs && matchScope(r)).length,
          activeIgnored,
          forkedDeduped,
        },
        computeMs: Number((performance.now() - t0).toFixed(1)),
      },
      runs: {
        total: totalAllInWindow,
        scoped: scopedRuns.length,
        human: hRuns,
        scheduled: schedInWindow,
        done: doneRuns,
        stopped: stoppedRuns,
        failed: failedRuns,
        transferred: transferredRuns,
        active: activeIgnored,
      },
      tokens,
      cost: {
        totalCostUsd,
        reportedCostUsd,
        estimatedCostUsd,
        reportedRuns,
        estimatedRuns,
        unpricedRuns,
        coveragePct: scopedRuns.length ? Number(((pricedCount / scopedRuns.length) * 100).toFixed(1)) : 0,
        pricingBasis: 'api_list_estimate',
        note: COST_BASIS_NOTE,
      },
      delta,
      engagement,
      circadian,
      topics,
      habits: {
        locality: {
          localRuns,
          remoteRuns,
          byMachine: [...machineRuns.entries()].sort((a, b) => b[1] - a[1]).map(([host, runs]) => ({ host, runs })),
        },
        tools: {
          totalCalls: totalToolCalls,
          avgPerRun: interaction.avgToolsPerRun,
          byCategory: toolsByCat,
          topTools,
        },
        surfaces,
        interaction,
        persona,
      },
    };

    if (this.summaryCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.summaryCache.keys().next().value;
      if (oldestKey) this.summaryCache.delete(oldestKey);
    }
    this.summaryCache.set(cacheKey, { at: Date.now(), data: result });
    return result;
  }

  /** L3 project drill-in: returns a single project's engine/model split & top conversations. */
  projectDetail(projectId, opts = {}) {
    const pid = projectId === '_none' || !projectId ? null : String(projectId);
    const { convFacts, earliestMs } = this.#collectAllFacts();
    return buildProjectDetail({
      convFacts,
      earliestMs,
      projectId: pid,
      projectName: this.#projectName(pid),
      ...opts,
    });
  }
}
