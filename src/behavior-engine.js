// Time-and-behavior-drift UX recommendation rules, conflict resolution & prompt cadence.
// Pure domain module (zero HTTP or disk I/O imports).
import { SLOT_MAP, WIDGET_MAP } from './ui-layout-schema.js';
import {
  DAY_MS, MOD_LABELS, PRUNABLE_MODS, TOOL_LABELS, WINDOW_MS, analyzeDrift, summarizeBehavior,
} from './behavior-summary.js';

export { DAY_MS, MOD_LABELS, PRUNABLE_MODS, TOOL_LABELS, WINDOW_MS, analyzeDrift, summarizeBehavior };

const DRIFT_FAST_TRACK_MS = 24 * 60 * 60 * 1000;
const REWAKE_MIN_MS = 48 * 60 * 60 * 1000;
const PROTECTED_WIDGETS = new Set(['notify', 'voice']);

const scoreToConfidence = (score) => (score >= 70 ? 'high' : score >= 45 ? 'medium' : 'low');
const surfaceLabel = (surface) => (surface === 'touch' ? '手机端' : surface === 'desktop' ? '桌面端' : '双端');

function suppressedUnusedSet(raw, nowMs) {
  const out = new Set();
  if (Array.isArray(raw)) {
    for (const id of raw) if (typeof id === 'string') out.add(id);
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [id, rec] of Object.entries(raw)) {
      if (rec && (!rec.until || rec.until > nowMs)) out.add(id);
    }
  }
  return out;
}

function isMuted(state, id, currentMetric, nowMs) {
  const dis = state?.dismissed?.[id];
  if (!dis) return false;
  if (dis.until && dis.until <= nowMs) return false;
  // Re-evaluate early if user habits surged >= 2.5x after >= 48h (time + behavior drift trigger).
  if (dis.at && (nowMs - dis.at) >= REWAKE_MIN_MS && dis.baselineMetric > 0 && currentMetric >= dis.baselineMetric * 2.5) {
    return false;
  }
  return true;
}

/** Checks Layout v2 slot placement & capacity before emitting any atomic layout op. */
function layoutHelper(uiConfig) {
  const layout = uiConfig?.layout || {};
  const itemsIn = (surface, slot) => (Array.isArray(layout?.[surface]?.[slot]) ? layout[surface][slot] : []);
  const hasWidget = (surface, slot, widgetId) => itemsIn(surface, slot).some((x) => x.id === widgetId);
  const freeSpace = (surface, slot) => Math.max(0, (SLOT_MAP[slot]?.maxItems?.[surface] ?? 0) - itemsIn(surface, slot).length);
  const placeOp = (surface, widget, slot, swapWidget = null) => {
    if (!WIDGET_MAP[widget] || !SLOT_MAP[slot] || hasWidget(surface, slot, widget)) return null;
    if (freeSpace(surface, slot) > 0) return { surface, ops: [{ op: 'place', widget, slot }] };
    if (swapWidget && hasWidget(surface, slot, swapWidget) && !PROTECTED_WIDGETS.has(swapWidget)) {
      const toSlot = slot === 'topbar_tools' ? 'topbar_menu' : 'composer_plus';
      return { surface, ops: [{ op: 'move', widget: swapWidget, toSlot }, { op: 'place', widget, slot }] };
    }
    return null;
  };
  return { itemsIn, hasWidget, freeSpace, placeOp };
}

/** Names what would be hidden: the owner decides from this line alone. */
function unusedTitle(ids) {
  const names = ids.slice(0, 3).map((id) => MOD_LABELS[id] || id).join('、');
  return `隐藏没用过的${names}${ids.length > 3 ? `等 ${ids.length} 项` : ''}`;
}

function resolveSuggestionConflicts(candidates) {
  const promotedOrDiscovered = new Set();
  for (const s of candidates) {
    if (s.category === 'topbar' || s.category === 'layout_slot' || s.category === 'discovery') {
      if (s.evidence?.tool) promotedOrDiscovered.add(s.evidence.tool);
      if (s.evidence?.widget) promotedOrDiscovered.add(s.evidence.widget);
      if (s.id === 'discover_btw_side') promotedOrDiscovered.add('side');
    }
  }
  const out = [];
  for (const s of candidates) {
    if (s.id === 'hide_unused_modules' && Array.isArray(s.evidence?.unused)) {
      const kept = s.evidence.unused.filter((id) => !promotedOrDiscovered.has(id));
      if (kept.length < 2) continue;
      if (kept.length !== s.evidence.unused.length) {
        const names = kept.map((id) => MOD_LABELS[id] || id).join('、');
        out.push({
          ...s,
          title: unusedTitle(kept),
          reason: `最近 ${s.evidence.windowDays || 14} 天你一直没用过「${names}」，可以先隐藏让界面和菜单更精简，日后随时能在设置里或对 AI 一句话重新打开。`,
          evidence: { ...s.evidence, unused: kept },
          suggestedPatch: { modules: Object.fromEntries(kept.map((id) => [id, false])) },
        });
        continue;
      }
    }
    if (s.category === 'friction' && s.evidence?.target && promotedOrDiscovered.has(s.evidence.target)) continue;
    out.push(s);
  }
  return out;
}

/** Deterministic, time-and-drift-aware UX suggestions derived from real local usage. */
export function buildSuggestions(summary, { uiConfig, serverFeatures = {}, state = {}, nowMs = Date.now(), events = null } = {}) {
  const drift = events ? analyzeDrift(events, { nowMs }) : (summary.drift || { metrics: {}, emerging: [], cooling: [] });
  const raw = [];
  const mods = uiConfig?.modules || {};
  const pinned = new Set(uiConfig?.topbar?.pinned || []);
  const lay = layoutHelper(uiConfig);
  const avail = (id) => (id === 'browser' ? serverFeatures.browser !== false : id === 'daily' ? serverFeatures.planner !== false : id === 'monitor' ? serverFeatures.monitor !== false : true);
  const enabled = (id) => avail(id) && mods[id] !== false;
  const driftOf = (surface, key) => drift?.metrics?.[`${surface}:${key}`] || null;

  const push = (item) => {
    const metric = Number(item.metric ?? 0);
    if (isMuted(state, item.id, metric, nowMs)) return;
    const score = Math.max(0, Math.min(100, Math.round(item.score ?? (item.confidence === 'high' ? 76 : 56))));
    const confidence = item.confidence || scoreToConfidence(score);
    raw.push({
      surface: 'both', signalType: 'habit', ...item, score, confidence, metric,
      fingerprint: item.fingerprint || `${item.id}:${Math.round(metric)}`,
    });
  };

  // 1. Folded topbar tool -> pin to topbar (desktop-scoped when touch has its own promotion rule).
  const coveredDesktopTopbar = new Set();
  const touchFilesActive = ((summary.bySurface?.touch?.panelOpens?.files || 0) + (summary.bySurface?.touch?.filePreviews || 0)) >= 12;
  if (uiConfig?.topbar?.style === 'collapsed') {
    for (const tool of ['files', 'browser', 'terminal', 'side']) {
      if (!enabled(tool) || pinned.has(tool)) continue;
      const count = summary.foldedPicks?.[tool] || 0;
      if (count >= 4) {
        const d = driftOf('desktop', tool) || driftOf('touch', tool);
        const emerging = d?.trend === 'emerging';
        const score = Math.min(95, 52 + count * 4 + (emerging ? 14 : 0));
        const surf = tool === 'files' && touchFilesActive ? 'desktop' : 'desktop';
        coveredDesktopTopbar.add(tool);
        push({
          id: `pin_topbar_${tool}`,
          category: 'topbar',
          surface: surf,
          signalType: emerging ? 'drift' : 'habit',
          score,
          confidence: count >= 8 || score >= 74 ? 'high' : 'medium',
          metric: count,
          title: `把「${TOOL_LABELS[tool]}」常驻到右上角`,
          reason: `最近 ${summary.windowDays} 天你通过右上角折叠菜单打开了 ${count} 次「${TOOL_LABELS[tool]}」${emerging ? `（近 ${drift.shortWindowDays} 天频次明显上升）` : ''}。把它设为纯图标常驻可每次少点一下，悬停依然显示名称。`,
          evidence: { tool, foldedPicks: count, trend: d?.trend || 'steady' },
          suggestedPatch: { topbar: { pinned: [...pinned, tool] } },
          suggestedLayoutOps: lay.placeOp('desktop', tool, 'topbar_tools'),
        });
      }
    }
  }

  // 2. Dual-surface (touch / desktop) Layout v2 slot promotions & dormant pruning.
  for (const surface of ['touch', 'desktop']) {
    const s = summary.bySurface?.[surface];
    if (!s || s.total < 8) continue;

    const usageCount = s.usageOpens || 0;
    const usageDrift = driftOf(surface, 'usage');
    if (usageCount >= 8 && !lay.hasWidget(surface, 'topbar_tools', 'usage') && !lay.hasWidget(surface, 'composer_bar', 'usage')) {
      const ops = lay.placeOp(surface, 'usage', 'topbar_tools');
      if (ops) {
        const emerging = usageDrift?.trend === 'emerging';
        push({
          id: `promote_${surface}_topbar_usage`,
          category: 'layout_slot',
          surface,
          signalType: emerging ? 'drift' : 'habit',
          score: Math.min(96, 56 + Math.min(28, usageCount) + (emerging ? 12 : 0)),
          metric: usageCount,
          title: `${surfaceLabel(surface)}顶栏常驻「额度与用量」`,
          reason: `最近 ${summary.windowDays} 天你在${surfaceLabel(surface)}查看了 ${usageCount} 次额度与用量${emerging ? `（近 ${drift.shortWindowDays} 天持续高频）` : ''}，目前需进设置里点开。放一颗图标到${surfaceLabel(surface)}顶栏，一点直达且随时可撤销。`,
          evidence: { widget: 'usage', surface, count: usageCount, recent: usageDrift?.recent || 0, trend: usageDrift?.trend || 'steady' },
          suggestedPatch: null,
          suggestedLayoutOps: ops,
        });
      }
    }

    const fileActivity = (s.panelOpens?.files || 0) + (s.filePreviews || 0);
    const fileDrift = driftOf(surface, 'files');
    if (enabled('files') && fileActivity >= 12 && !lay.hasWidget(surface, 'topbar_tools', 'files')
        && !(surface === 'desktop' && coveredDesktopTopbar.has('files'))) {
      const ops = lay.placeOp(surface, 'files', 'topbar_tools');
      if (ops) {
        const emerging = fileDrift?.trend === 'emerging';
        push({
          id: `promote_${surface}_topbar_files`,
          category: 'layout_slot',
          surface,
          signalType: emerging ? 'drift' : 'habit',
          score: Math.min(94, 58 + Math.min(24, Math.floor(fileActivity / 2)) + (emerging ? 12 : 0)),
          metric: fileActivity,
          title: `${surfaceLabel(surface)}顶栏常驻「文件与阅读器」`,
          reason: `最近 ${summary.windowDays} 天你在${surfaceLabel(surface)}打开文件与阅读器达 ${fileActivity} 次${emerging ? `（近 ${drift.shortWindowDays} 天使用明显增多）` : ''}。放到${surfaceLabel(surface)}右上角常驻可单手一步打开。`,
          evidence: { widget: 'files', surface, fileActivity, recent: fileDrift?.recent || 0, trend: fileDrift?.trend || 'steady' },
          suggestedPatch: null,
          suggestedLayoutOps: ops,
        });
      }
    }

    for (const mod of ['tasks', 'memory', 'todos', 'daily', 'monitor']) {
      if (!enabled(mod)) continue;
      const cnt = s.centerModules?.[mod] || 0;
      const md = driftOf(surface, mod);
      if (cnt >= 5 && !lay.hasWidget(surface, 'topbar_tools', mod) && !lay.hasWidget(surface, 'topbar_menu', mod)) {
        const targetSlot = lay.freeSpace(surface, 'topbar_tools') > 0 && cnt >= 8 ? 'topbar_tools' : 'topbar_menu';
        const ops = lay.placeOp(surface, mod, targetSlot);
        if (ops) {
          const emerging = md?.trend === 'emerging';
          push({
            id: `promote_${surface}_${mod}`,
            category: 'layout_slot',
            surface,
            signalType: emerging ? 'drift' : 'habit',
            score: Math.min(90, 50 + cnt * 3 + (emerging ? 14 : 0)),
            metric: cnt,
            title: `把「${MOD_LABELS[mod]}」放进${surfaceLabel(surface)}${targetSlot === 'topbar_tools' ? '顶栏常驻' : '右上角菜单'}`,
            reason: `最近 ${summary.windowDays} 天你从工作台进入了 ${cnt} 次「${MOD_LABELS[mod]}」${emerging ? `（近 ${drift.shortWindowDays} 天刚成为高频入口）` : ''}，放到${surfaceLabel(surface)}${targetSlot === 'topbar_tools' ? '顶栏' : '右上角菜单'}可少一层跳转。`,
            evidence: { widget: mod, surface, count: cnt, targetSlot, trend: md?.trend || 'steady' },
            suggestedPatch: null,
            suggestedLayoutOps: ops,
          });
        }
      }
    }

    for (const w of ['upload', 'slash', 'compact', 'side', 'context', 'perm']) {
      if (w === 'side' && !enabled('side')) continue;
      const cnt = s.plusPicks?.[w] || 0;
      const wd = driftOf(surface, w);
      if (cnt >= 5 && !lay.hasWidget(surface, 'composer_bar', w)) {
        const ops = lay.placeOp(surface, w, 'composer_bar');
        if (ops) {
          const emerging = wd?.trend === 'emerging';
          push({
            id: `promote_${surface}_composer_${w}`,
            category: 'layout_slot',
            surface,
            signalType: emerging ? 'drift' : 'habit',
            score: Math.min(92, 54 + cnt * 4 + (emerging ? 12 : 0)),
            metric: cnt,
            title: `把「${MOD_LABELS[w] || w}」提到${surfaceLabel(surface)}输入栏`,
            reason: `最近 ${summary.windowDays} 天你在${surfaceLabel(surface)}反复点开 + 菜单使用「${MOD_LABELS[w] || w}」${cnt} 次。提到输入栏快捷区可一键触发。`,
            evidence: { widget: w, surface, plusPicks: cnt, trend: wd?.trend || 'steady' },
            suggestedPatch: null,
            suggestedLayoutOps: ops,
          });
        }
      }
    }

    if (s.activeDays >= 7 && s.total >= 30) {
      for (const slot of ['topbar_tools', 'composer_bar']) {
        for (const item of lay.itemsIn(surface, slot)) {
          if (PROTECTED_WIDGETS.has(item.id) || item.id === 'context') continue;
          const used = (s.panelOpens?.[item.id] || 0) + (s.centerModules?.[item.id] || 0)
            + (s.plusPicks?.[item.id] || 0) + (s.slotClicks?.[item.id] || 0)
            + (item.id === 'usage' ? (s.usageOpens || 0) : 0)
            + (item.id === 'files' ? (s.filePreviews || 0) : 0);
          if (used === 0) {
            const toSlot = slot === 'topbar_tools' ? 'topbar_menu' : 'composer_plus';
            push({
              id: `unpin_dormant_${surface}_${item.id}`,
              category: 'cleanup',
              surface,
              signalType: 'drift',
              score: 68,
              metric: s.activeDays,
              title: `收起${surfaceLabel(surface)}常驻但未用的「${MOD_LABELS[item.id] || item.id}」`,
              reason: `过去 ${summary.windowDays} 天（${s.activeDays} 个活跃日）你在${surfaceLabel(surface)}没有点过常驻的「${MOD_LABELS[item.id] || item.id}」，移回折叠菜单可腾出更宽裕的空间。`,
              evidence: { widget: item.id, surface, fromSlot: slot, toSlot, activeDays: s.activeDays },
              suggestedPatch: null,
              suggestedLayoutOps: { surface, ops: [{ op: 'move', widget: item.id, toSlot }] },
            });
          }
        }
      }
    }
  }

  // 3. Unused enabled modules -> simple preset or selective hiding.
  const enoughHistory = summary.sessions >= 6 || summary.activeDays >= 3 || summary.totalEvents >= 25;
  if (enoughHistory) {
    const usedCount = (id) => (summary.panelOpens?.[id] || 0) + (summary.centerModules?.[id] || 0) + (summary.plusPicks?.[id] || 0) + (summary.slotClicks?.[id] || 0);
    const unused = PRUNABLE_MODS.filter((id) => enabled(id) && usedCount(id) === 0);
    const allAdvUnused = PRUNABLE_MODS.every((id) => !enabled(id) || usedCount(id) === 0);
    if (uiConfig?.preset === 'standard' && allAdvUnused && unused.length >= 3) {
      push({
        id: 'try_simple_mode', category: 'preset', surface: 'both', signalType: 'cleanup',
        score: 80, confidence: 'high', metric: unused.length,
        title: '切换为「极简对话」模式',
        reason: `最近 ${summary.windowDays} 天你有 ${summary.sessions} 次使用，但终端、待办、定时任务等进阶模块均未打开过。切到极简模式可收起干扰项，像纯聊天一样清爽。`,
        evidence: { sessions: summary.sessions, unused },
        suggestedPatch: { preset: 'simple' },
      });
    } else if (unused.length >= 2) {
      const suppressed = suppressedUnusedSet(state.suppressedUnused, nowMs);
      const freshUnused = unused.filter((id) => !suppressed.has(id));
      if (freshUnused.length >= 2) {
        const names = freshUnused.map((id) => MOD_LABELS[id] || id).join('、');
        push({
          id: 'hide_unused_modules', category: 'modules', surface: 'both', signalType: 'cleanup',
          score: Math.min(82, 52 + freshUnused.length * 6 + (summary.activeDays >= 5 ? 10 : 0)),
          metric: freshUnused.length,
          title: unusedTitle(freshUnused),
          reason: `最近 ${summary.windowDays} 天你一直没用过「${names}」，可以先隐藏让界面和菜单更精简，日后随时能在设置里或对 AI 一句话重新打开。`,
          evidence: { unused: freshUnused, sessions: summary.sessions, windowDays: summary.windowDays },
          suggestedPatch: { modules: Object.fromEntries(freshUnused.map((id) => [id, false])) },
        });
      }
    }
  }

  // 4. Wide desktop users reading files -> widen chat column.
  const fileAct = (summary.filePreviews || 0) + (summary.panelOpens?.files || 0);
  if (uiConfig?.chat?.width === 'normal' && summary.sessions >= 4 && summary.wideDesktopRatio >= 0.7 && fileAct >= 3) {
    push({
      id: 'widen_chat_column', category: 'layout', surface: 'desktop', signalType: 'habit',
      score: Math.min(86, 56 + Math.min(20, fileAct * 2) + (summary.wideDesktopRatio >= 0.85 ? 8 : 0)),
      metric: fileAct,
      title: '将对话阅读栏加宽到「宽」',
      reason: `你 ${Math.round(summary.wideDesktopRatio * 100)}% 的桌面会话都在宽屏下进行，且频繁查看文件/长内容。把对话宽度调为「宽」可以明显减少代码和表格折行。`,
      evidence: { wideDesktopRatio: summary.wideDesktopRatio, fileActivity: fileAct },
      suggestedPatch: { chat: { width: 'wide' } },
    });
  }

  // 5. Frequent mid-run stops/follow-ups without using /btw -> feature discovery.
  const midRunFriction = (summary.replyStops || 0) + (summary.followups || 0);
  if (enabled('side') && !(summary.panelOpens?.side || 0) && midRunFriction >= 3) {
    const totalInterrupts = midRunFriction + (summary.steers || 0);
    push({
      id: 'discover_btw_side', category: 'discovery', surface: 'both', signalType: 'discovery',
      score: Math.min(88, 52 + Math.min(28, totalInterrupts * 2)),
      metric: totalInterrupts,
      title: '试试「旁路提问 (/btw)」减少中途打断',
      reason: `最近你在回复进行中打断或补充了 ${totalInterrupts} 次，但还没用过旁路提问。用 /btw 或右侧「提问」可在不打断主任务的前提下马上问问题。`,
      evidence: { replyStops: summary.replyStops, followups: summary.followups, steers: summary.steers || 0 },
      suggestedPatch: null,
    });
  }

  // 6. Power user across multiple panels -> compact density / icon topbar.
  const activePanels = ['files', 'terminal', 'browser', 'side'].filter((id) => (summary.panelOpens?.[id] || 0) >= 2).length;
  const totalPanelOpens = Object.values(summary.panelOpens || {}).reduce((a, b) => a + b, 0);
  if (uiConfig?.density === 'comfortable' && uiConfig?.preset !== 'pro' && activePanels >= 3 && totalPanelOpens >= 12) {
    push({
      id: 'try_pro_density', category: 'preset', surface: 'desktop', signalType: 'habit',
      score: Math.min(86, 56 + Math.min(24, totalPanelOpens)),
      metric: totalPanelOpens,
      title: '切换为高效率「紧凑密度 + 顶栏纯图标」',
      reason: `你在最近 ${summary.windowDays} 天高频切换了 ${activePanels} 类面板（共 ${totalPanelOpens} 次）。切到紧凑密度与右上角纯图标快切可以减少来回点击。`,
      evidence: { activePanels, totalPanelOpens },
      suggestedPatch: { density: 'compact', topbar: { style: 'icons' } },
    });
  }

  // 7. Quick-dismiss friction with ratio gate (>= 35%) to avoid peek false positives.
  for (const [target, count] of Object.entries(summary.quickDismisses || {})) {
    const opens = (summary.panelOpens?.[target] || 0) + (summary.centerModules?.[target] || 0)
      + (target === 'settings' ? Object.values(summary.settingsTabs || {}).reduce((a, b) => a + b, 0) : 0);
    const ratio = opens > 0 ? count / opens : 1;
    if (count >= 3 && ratio >= 0.35) {
      push({
        id: `friction_quick_dismiss_${target}`, category: 'friction', surface: 'both', signalType: 'friction',
        score: Math.min(84, 52 + count * 4 + (ratio >= 0.6 ? 10 : 0)),
        metric: count,
        title: `排查「${MOD_LABELS[target] || target}」高频误触/速关`,
        reason: `最近有 ${count} 次打开「${MOD_LABELS[target] || target}」后在 1.5 秒内立即关闭${opens > 0 ? `（占总打开次数的 ${Math.round(ratio * 100)}%）` : ''}，可能是误触或该入口不符合预期，需要调整它的位置或先隐藏吗？`,
        evidence: { target, quickDismisses: count, opens, ratio: Number(ratio.toFixed(2)) },
        suggestedPatch: PRUNABLE_MODS.includes(target) ? { modules: { [target]: false } } : null,
      });
    }
  }

  const resolved = resolveSuggestionConflicts(raw);
  resolved.sort((a, b) => b.score - a.score || b.metric - a.metric);
  return resolved;
}

/** Computes whether proactive surfacing should fire now (cadence + 24h drift fast-track). */
export function computePromptState({ enabled, proactiveDays, suggestions, state = {}, nowMs = Date.now() }) {
  if (!enabled || proactiveDays <= 0 || !suggestions.length) {
    return { shouldPrompt: false, nextPromptAt: null, trigger: null };
  }
  const lastAt = Number(state.lastPromptedAt) || 0;
  const cooldownMs = proactiveDays * DAY_MS;
  if (!lastAt || (nowMs - lastAt) >= cooldownMs) {
    return { shouldPrompt: true, nextPromptAt: null, trigger: 'cadence' };
  }
  if ((nowMs - lastAt) >= DRIFT_FAST_TRACK_MS) {
    const freshDrift = suggestions.find((s) => s.signalType === 'drift' && s.score >= 78 && s.id !== state.lastPromptedId);
    if (freshDrift) return { shouldPrompt: true, nextPromptAt: null, trigger: 'drift' };
  }
  return { shouldPrompt: false, nextPromptAt: lastAt + cooldownMs, trigger: null };
}
