// Local-first, zero-PII user behavior telemetry & deterministic UX insights engine.
// Records strictly allowlisted UI interaction signals on the owner's own host (<dataDir>/behavior.jsonl)
// — never chat text, file paths, URLs or credentials — and turns real usage patterns & friction
// into actionable, cooldown-gated optimization suggestions for the user and their AI assistant.
import { appendFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { computeLifecycle, defaultLifecycleState, normalizeLifecycleState } from './lifecycle.js';

const MAX_EVENTS = 5000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const SNOOZE_DISMISS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BATCH = 50;
const SLUG_RE = /^[a-z0-9_.:-]{1,40}$/i;

export const ALLOWED_EVENT_TYPES = new Set([
  'session_start', 'panel_open', 'panel_close', 'workspace_menu_open', 'workspace_menu_pick',
  'center_open', 'center_module', 'plus_menu_pick', 'slash_use', 'model_switch',
  'reply_stop', 'reply_followup', 'reply_steer', 'message_edit', 'message_regen',
  'file_preview', 'sidebar_toggle', 'ui_change', 'starter_click', 'quick_dismiss',
  'usage_open', 'settings_tab', 'version_view',
]);

const DEVICES = new Set(['desktop', 'mobile', 'tablet']);
const POINTERS = new Set(['fine', 'coarse']);

const TOOL_LABELS = { files: '文件与阅读器', terminal: '终端面板', browser: '云端浏览器', side: '旁路提问' };
const MOD_LABELS = {
  files: '文件与阅读器', terminal: '终端面板', browser: '云端浏览器', side: '旁路提问',
  daily: '每日任务', todos: '待办清单', memory: '共享记忆', tasks: '定时任务', monitor: '设备监控',
};
const PRUNABLE_MODS = ['terminal', 'browser', 'side', 'daily', 'todos', 'tasks', 'monitor'];

export class BehaviorError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Sanitizes one raw client event to guarantee zero PII or unbounded payloads enter disk. */
export function sanitizeEvent(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  if (!ALLOWED_EVENT_TYPES.has(type)) return null;
  const target = typeof raw.target === 'string' && SLUG_RE.test(raw.target.trim()) ? raw.target.trim() : '';
  const tsRaw = Number(raw.ts);
  const ts = Number.isFinite(tsRaw) && Math.abs(nowMs - tsRaw) < 7 * 86400 * 1000 ? Math.round(tsRaw) : nowMs;
  const m = raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {};
  const meta = {};
  if (DEVICES.has(m.device)) meta.device = m.device;
  if (POINTERS.has(m.pointer)) meta.pointer = m.pointer;
  const w = Number(m.width);
  if (Number.isFinite(w) && w >= 200 && w <= 8000) meta.width = Math.round(w / 40) * 40;
  const ms = Number(m.ms);
  if (Number.isFinite(ms) && ms >= 0 && ms <= 3600000) meta.ms = Math.round(ms);
  if (typeof m.via === 'string' && SLUG_RE.test(m.via.trim())) meta.via = m.via.trim();
  if (typeof m.kind === 'string' && SLUG_RE.test(m.kind.trim())) meta.kind = m.kind.trim();
  return Object.keys(meta).length ? { ts, type, ...(target ? { target } : {}), meta } : { ts, type, ...(target ? { target } : {}) };
}

/** Aggregates raw events in the analysis window into compact counts and ratios. */
export function summarizeBehavior(events, { nowMs = Date.now(), windowMs = WINDOW_MS } = {}) {
  const cutoff = nowMs - windowMs;
  const recent = events.filter((e) => e && e.ts >= cutoff);
  const days = new Set();
  const deviceCounts = { desktop: 0, mobile: 0, tablet: 0 };
  const panelOpens = {};
  const foldedPicks = {};
  const centerModules = {};
  const quickDismisses = {};
  const plusPicks = {};
  const fileKinds = {};
  let sessions = 0;
  let desktopSessions = 0;
  let wideDesktopSessions = 0;
  let replyStops = 0;
  let followups = 0;
  let steers = 0;
  let modelSwitches = 0;
  let slashUses = 0;
  let filePreviews = 0;
  let workspaceMenuOpens = 0;
  let centerOpens = 0;

  const inc = (obj, k) => { if (k) obj[k] = (obj[k] || 0) + 1; };

  for (const e of recent) {
    days.add(new Date(e.ts).toISOString().slice(0, 10));
    const dev = e.meta?.device;
    if (dev && dev in deviceCounts) deviceCounts[dev] += 1;
    switch (e.type) {
      case 'session_start':
        sessions += 1;
        if (dev === 'desktop') {
          desktopSessions += 1;
          if ((e.meta?.width || 0) >= 1360) wideDesktopSessions += 1;
        }
        break;
      case 'panel_open':
        inc(panelOpens, e.target);
        if (e.meta?.via === 'workspace_menu') inc(foldedPicks, e.target);
        break;
      case 'workspace_menu_open':
        workspaceMenuOpens += 1;
        break;
      case 'workspace_menu_pick':
        inc(foldedPicks, e.target);
        break;
      case 'center_open':
        centerOpens += 1;
        break;
      case 'center_module':
        inc(centerModules, e.target);
        break;
      case 'plus_menu_pick':
        inc(plusPicks, e.target);
        break;
      case 'quick_dismiss':
        inc(quickDismisses, e.target);
        break;
      case 'reply_stop': replyStops += 1; break;
      case 'reply_followup': followups += 1; break;
      case 'reply_steer': steers += 1; break;
      case 'model_switch': modelSwitches += 1; break;
      case 'slash_use': slashUses += 1; break;
      case 'file_preview':
        filePreviews += 1;
        if (e.meta?.kind) inc(fileKinds, e.meta.kind);
        break;
      default: break;
    }
  }

  return {
    windowDays: Math.round(windowMs / 86400000),
    totalEvents: recent.length,
    activeDays: days.size,
    sessions,
    wideDesktopRatio: desktopSessions ? Number((wideDesktopSessions / desktopSessions).toFixed(2)) : 0,
    deviceCounts,
    panelOpens,
    foldedPicks,
    centerOpens,
    centerModules,
    plusPicks,
    quickDismisses,
    replyStops,
    followups,
    steers,
    modelSwitches,
    slashUses,
    filePreviews,
    fileKinds,
    workspaceMenuOpens,
  };
}

/** Deterministic, evidence-backed UX optimization suggestions derived from real local usage. */
export function buildSuggestions(summary, { uiConfig, serverFeatures = {}, state = {}, nowMs = Date.now() }) {
  const out = [];
  const mods = uiConfig?.modules || {};
  const pinned = new Set(uiConfig?.topbar?.pinned || []);
  const avail = (id) => (id === 'browser' ? serverFeatures.browser !== false : id === 'daily' ? serverFeatures.planner !== false : id === 'monitor' ? serverFeatures.monitor !== false : true);
  const enabled = (id) => avail(id) && mods[id] !== false;
  const isMuted = (id) => {
    const dis = state.dismissed?.[id];
    if (dis && (!dis.until || dis.until > nowMs)) return true;
    return false;
  };
  const push = (item) => { if (!isMuted(item.id)) out.push(item); };

  // 1. Frequently picked tool from folded workspace menu -> suggest pinning it to topbar (icon-only).
  if (uiConfig?.topbar?.style === 'collapsed') {
    for (const tool of ['files', 'browser', 'terminal', 'side']) {
      if (!enabled(tool) || pinned.has(tool)) continue;
      const count = summary.foldedPicks[tool] || 0;
      if (count >= 4) {
        push({
          id: `pin_topbar_${tool}`,
          category: 'topbar',
          confidence: count >= 8 ? 'high' : 'medium',
          title: `把「${TOOL_LABELS[tool]}」常驻到右上角`,
          reason: `最近 ${summary.windowDays} 天你通过右上角折叠菜单打开了 ${count} 次「${TOOL_LABELS[tool]}」。把它设为纯图标常驻可每次少点一下，悬停依然显示名称。`,
          evidence: { tool, foldedPicks: count },
          suggestedPatch: { topbar: { pinned: [...pinned, tool] } },
        });
      }
    }
  }

  // 2. Unused enabled modules -> suggest decluttering or trying simple preset.
  const enoughHistory = summary.sessions >= 6 || summary.activeDays >= 3 || summary.totalEvents >= 25;
  if (enoughHistory) {
    const usedCount = (id) => (summary.panelOpens[id] || 0) + (summary.centerModules[id] || 0) + (summary.plusPicks[id] || 0);
    const unused = PRUNABLE_MODS.filter((id) => enabled(id) && usedCount(id) === 0);
    const allAdvUnused = ['terminal', 'browser', 'side', 'daily', 'todos', 'tasks', 'monitor'].every((id) => !enabled(id) || usedCount(id) === 0);
    if (uiConfig?.preset === 'standard' && allAdvUnused && unused.length >= 3) {
      push({
        id: 'try_simple_mode',
        category: 'preset',
        confidence: 'high',
        title: '切换为「极简对话」模式',
        reason: `最近 ${summary.windowDays} 天你有 ${summary.sessions} 次使用，但终端、待办、定时任务等进阶模块均未打开过。切到极简模式可收起干扰项，像纯聊天一样清爽。`,
        evidence: { sessions: summary.sessions, unused },
        suggestedPatch: { preset: 'simple' },
      });
    } else if (unused.length >= 2) {
      const suppressed = new Set(Array.isArray(state.suppressedUnused) ? state.suppressedUnused : []);
      const freshUnused = unused.filter((id) => !suppressed.has(id));
      if (freshUnused.length >= 2) {
        const names = freshUnused.map((id) => MOD_LABELS[id]).join('、');
        push({
          id: 'hide_unused_modules',
          category: 'modules',
          confidence: 'medium',
          title: `隐藏长期未用的 ${freshUnused.length} 个模块`,
          reason: `最近 ${summary.windowDays} 天你一直没用过「${names}」，可以先隐藏让界面和菜单更精简，日后随时能在设置里或对 AI 一句话重新打开。`,
          evidence: { unused: freshUnused, sessions: summary.sessions },
          suggestedPatch: { modules: Object.fromEntries(freshUnused.map((id) => [id, false])) },
        });
      }
    }
  }

  // 3. Wide desktop users reading files/long threads -> suggest wider chat column.
  if (uiConfig?.chat?.width === 'normal' && summary.sessions >= 4 && summary.wideDesktopRatio >= 0.7
      && ((summary.filePreviews || 0) + (summary.panelOpens.files || 0) >= 3)) {
    push({
      id: 'widen_chat_column',
      category: 'layout',
      confidence: 'medium',
      title: '将对话阅读栏加宽到「宽」',
      reason: `你 ${Math.round(summary.wideDesktopRatio * 100)}% 的桌面会话都在宽屏下进行，且频繁查看文件/长内容。把对话宽度调为「宽」可以明显减少代码和表格折行。`,
      evidence: { wideDesktopRatio: summary.wideDesktopRatio, fileActivity: summary.filePreviews + (summary.panelOpens.files || 0) },
      suggestedPatch: { chat: { width: 'wide' } },
    });
  }

  // 4. Frequent mid-run stops/follow-ups without ever opening /btw -> feature discovery.
  if (enabled('side') && !(summary.panelOpens.side || 0) && (summary.replyStops + summary.followups) >= 3) {
    push({
      id: 'discover_btw_side',
      category: 'discovery',
      confidence: 'medium',
      title: '试试「旁路提问 (/btw)」减少中途打断',
      reason: `最近你在回复进行中打断或排队补充了 ${summary.replyStops + summary.followups} 次，但还没用过旁路提问。用 /btw 或右侧「提问」可在不打断主任务的前提下马上问问题。`,
      evidence: { replyStops: summary.replyStops, followups: summary.followups },
      suggestedPatch: null,
    });
  }

  // 5. High-frequency power user across multiple panels -> suggest compact density / icon topbar.
  const activePanels = ['files', 'terminal', 'browser', 'side'].filter((id) => (summary.panelOpens[id] || 0) >= 2).length;
  const totalPanelOpens = Object.values(summary.panelOpens).reduce((a, b) => a + b, 0);
  if (uiConfig?.density === 'comfortable' && uiConfig?.preset !== 'pro' && activePanels >= 3 && totalPanelOpens >= 12) {
    push({
      id: 'try_pro_density',
      category: 'preset',
      confidence: 'medium',
      title: '切换为高效率「紧凑密度 + 顶栏纯图标」',
      reason: `你在最近 ${summary.windowDays} 天高频切换了 ${activePanels} 类面板（共 ${totalPanelOpens} 次）。切到紧凑密度与右上角纯图标快切可以减少来回点击。`,
      evidence: { activePanels, totalPanelOpens },
      suggestedPatch: { density: 'compact', topbar: { style: 'icons' } },
    });
  }

  // 6. Repeated quick-dismiss friction (< 1.5s open-then-close).
  for (const [target, count] of Object.entries(summary.quickDismisses)) {
    if (count >= 3) {
      push({
        id: `friction_quick_dismiss_${target}`,
        category: 'friction',
        confidence: 'medium',
        title: `排查「${MOD_LABELS[target] || target}」高频误触/速关`,
        reason: `最近有 ${count} 次打开「${MOD_LABELS[target] || target}」后在 1.5 秒内立即关闭，可能是误触或该入口不符合预期，需要调整它的位置或先隐藏吗？`,
        evidence: { target, quickDismisses: count },
        suggestedPatch: PRUNABLE_MODS.includes(target) ? { modules: { [target]: false } } : null,
      });
    }
  }

  return out;
}

export class BehaviorStore {
  constructor(dataDir, { now = () => Date.now() } = {}) {
    this.dir = dataDir;
    this.logPath = join(dataDir, 'behavior.jsonl');
    this.statePath = join(dataDir, 'behavior-state.json');
    this.now = now;
    this.events = [];
    this.state = { dismissed: {}, applied: {}, suppressedUnused: [], lastPromptedAt: 0, lifecycle: defaultLifecycleState() };
    this.writeChain = Promise.resolve();
  }

  async load() {
    await ensurePrivateDir(this.dir);
    const loadedState = await readJson(this.statePath, {});
    this.state = {
      dismissed: {}, applied: {}, suppressedUnused: [], lastPromptedAt: 0,
      ...(loadedState && typeof loadedState === 'object' ? loadedState : {}),
      lifecycle: normalizeLifecycleState(loadedState?.lifecycle),
    };
    const raw = await readFile(this.logPath, 'utf8').catch(() => '');
    const cutoff = this.now() - RETENTION_MS;
    const loaded = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev && typeof ev.ts === 'number' && ev.ts >= cutoff && ALLOWED_EVENT_TYPES.has(ev.type)) loaded.push(ev);
      } catch { /* skip corrupt line */ }
    }
    this.events = loaded.slice(-MAX_EVENTS);
    if (raw && loaded.length !== raw.split('\n').filter((l) => l.trim()).length) {
      await this.rewriteLog();
    }
  }

  async ingest(batch = []) {
    if (!Array.isArray(batch)) throw new BehaviorError(400, 'events 必须是数组');
    const nowMs = this.now();
    const clean = [];
    for (const raw of batch.slice(0, MAX_BATCH)) {
      const ev = sanitizeEvent(raw, nowMs);
      if (ev) clean.push(ev);
    }
    if (!clean.length) return 0;
    this.events.push(...clean);
    let stateDirty = false;
    const lc = this.state.lifecycle || (this.state.lifecycle = defaultLifecycleState());
    for (const ev of clean) {
      if (!lc.firstSeenAt || ev.ts < lc.firstSeenAt) { lc.firstSeenAt = ev.ts; stateDirty = true; }
      if (ev.type === 'slash_use' && !lc.milestones.usedSlash) { lc.milestones.usedSlash = true; stateDirty = true; }
      if (ev.type === 'reply_steer') { lc.milestones.steerCount += 1; stateDirty = true; }
      if (ev.type === 'message_edit') { lc.milestones.editCount += 1; stateDirty = true; }
      if (ev.type === 'ui_change' && !lc.milestones.customizedUi) { lc.milestones.customizedUi = true; stateDirty = true; }
      if (ev.type === 'starter_click' && ev.target && !lc.milestones.clickedStarters.includes(ev.target)) {
        lc.milestones.clickedStarters = [...lc.milestones.clickedStarters, ev.target].slice(0, 20);
        stateDirty = true;
      }
    }
    const needsCompact = this.events.length > MAX_EVENTS + 400;
    if (needsCompact) {
      const cutoff = nowMs - RETENTION_MS;
      this.events = this.events.filter((e) => e.ts >= cutoff).slice(-MAX_EVENTS);
      await this.rewriteLog();
    } else {
      const lines = `${clean.map((e) => JSON.stringify(e)).join('\n')}\n`;
      this.writeChain = this.writeChain.catch(() => {}).then(() => appendFile(this.logPath, lines, { mode: 0o600 }));
      if (stateDirty) await this.saveState();
      else await this.writeChain;
    }
    return clean.length;
  }

  recordCustomizedUi() {
    const lc = this.state.lifecycle || (this.state.lifecycle = defaultLifecycleState());
    if (!lc.milestones.customizedUi) {
      lc.milestones.customizedUi = true;
      this.saveState().catch(() => {});
    }
  }

  async resetGuidance() {
    const lc = this.state.lifecycle || (this.state.lifecycle = defaultLifecycleState());
    lc.milestones.clickedStarters = [];
    lc.milestones.steerCount = 0;
    lc.milestones.editCount = 0;
    await this.saveState();
  }

  lifecycle({ store = null, uiConfig = {} } = {}) {
    const res = computeLifecycle({
      store,
      behaviorState: this.state,
      behaviorEvents: this.events,
      uiConfig,
      nowMs: this.now(),
    });
    // Monotonic ratchet: persist higher peaks so 30-day log rolling or deletions never regress veterans.
    const lc = this.state.lifecycle || (this.state.lifecycle = defaultLifecycleState());
    let changed = false;
    if (res.metrics.firstSeenAt && (!lc.firstSeenAt || res.metrics.firstSeenAt < lc.firstSeenAt)) { lc.firstSeenAt = res.metrics.firstSeenAt; changed = true; }
    if (res.metrics.activeDays > lc.peakActiveDays) { lc.peakActiveDays = res.metrics.activeDays; changed = true; }
    if (res.metrics.totalConversations > lc.peakConversations) { lc.peakConversations = res.metrics.totalConversations; changed = true; }
    if (res.metrics.totalMessages > lc.peakUserMessages) { lc.peakUserMessages = res.metrics.totalMessages; changed = true; }
    if (changed) this.saveState().catch(() => {});
    return res;
  }

  rewriteLog() {
    const text = this.events.length ? `${this.events.map((e) => JSON.stringify(e)).join('\n')}\n` : '';
    this.writeChain = this.writeChain.catch(() => {}).then(() => writeJsonAtomic(this.statePath, this.state)
      .then(async () => {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(this.logPath, text, { mode: 0o600 });
      }));
    return this.writeChain;
  }

  saveState() {
    this.writeChain = this.writeChain.catch(() => {}).then(() => writeJsonAtomic(this.statePath, this.state));
    return this.writeChain;
  }

  async acknowledge({ id = '', action = 'dismissed', days = 30 } = {}) {
    const nowMs = this.now();
    if (action === 'snooze_prompt') {
      this.state.lastPromptedAt = nowMs;
      await this.saveState();
      return this.state;
    }
    if (!id || !SLUG_RE.test(String(id))) throw new BehaviorError(400, '缺少有效的建议 id');
    if (action === 'applied') {
      this.state.applied[id] = { at: nowMs };
      delete this.state.dismissed[id];
      this.state.lastPromptedAt = nowMs;
    } else if (action === 'dismissed' || action === 'snoozed') {
      const ttl = Math.max(1, Math.min(365, Number(days) || (action === 'snoozed' ? 7 : 30))) * 86400 * 1000;
      this.state.dismissed[id] = { at: nowMs, until: nowMs + ttl };
      if (id === 'hide_unused_modules') {
        const curSummary = summarizeBehavior(this.events, { nowMs });
        const used = (m) => (curSummary.panelOpens[m] || 0) + (curSummary.centerModules[m] || 0) + (curSummary.plusPicks[m] || 0);
        const nowUnused = PRUNABLE_MODS.filter((m) => used(m) === 0);
        this.state.suppressedUnused = [...new Set([...(this.state.suppressedUnused || []), ...nowUnused])];
      }
      this.state.lastPromptedAt = nowMs;
    } else {
      throw new BehaviorError(400, '不支持的处理动作');
    }
    await this.saveState();
    return this.state;
  }

  async clear() {
    this.events = [];
    const keepLifecycle = normalizeLifecycleState(this.state.lifecycle);
    this.state = { dismissed: {}, applied: {}, suppressedUnused: [], lastPromptedAt: 0, lifecycle: keepLifecycle };
    await rm(this.logPath, { force: true }).catch(() => {});
    await this.saveState();
  }

  insights({ uiConfig, serverFeatures = {} }) {
    const nowMs = this.now();
    const enabled = uiConfig?.telemetry?.enabled !== false;
    const proactiveDays = Number.isFinite(uiConfig?.telemetry?.proactiveDays) ? uiConfig.telemetry.proactiveDays : 3;
    const summary = summarizeBehavior(this.events, { nowMs });
    const suggestions = enabled ? buildSuggestions(summary, { uiConfig, serverFeatures, state: this.state, nowMs }) : [];
    const cooldownMs = proactiveDays * 24 * 60 * 60 * 1000;
    const cooledDown = !this.state.lastPromptedAt || (nowMs - this.state.lastPromptedAt) >= cooldownMs;
    const shouldPrompt = Boolean(enabled && proactiveDays > 0 && suggestions.length > 0 && cooledDown);
    return {
      enabled,
      proactiveDays,
      shouldPrompt,
      lastPromptedAt: this.state.lastPromptedAt || null,
      summary,
      suggestions,
    };
  }
}

/* ---------------- MCP tools for AI proactive self-iteration ---------------- */

export const BEHAVIOR_TOOLS = [
  {
    name: 'get_behavior_insights',
    description: '读取本机记录的用户近期 MambaBot 使用习惯统计（无聊天内容，仅交互频次、设备分布、高频折叠路径、未用模块与误触信号）及系统自动生成的界面/功能优化建议。当用户问“结合我的使用习惯帮我优化界面”“有哪些我没用到但好用的功能”，或点击了智能优化提醒卡片时调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'acknowledge_behavior_suggestion',
    description: '记录用户对某条行为优化建议的反馈（applied 已采纳 / dismissed 暂不需要 / snoozed 7天后再看 / snooze_prompt 推迟下次主动提醒），避免重复打扰。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '建议 id（来自 get_behavior_insights）；action=snooze_prompt 时可省略' },
        action: { type: 'string', enum: ['applied', 'dismissed', 'snoozed', 'snooze_prompt'] },
        days: { type: 'number', description: '可选：忽略/延后天数（1–365）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'clear_behavior_data',
    description: '清空本机保存的 MambaBot 使用行为日志与统计记录。仅在用户明确要求清除记录时调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

export const BEHAVIOR_TOOL_NAMES = new Set(BEHAVIOR_TOOLS.map((t) => t.name));

export async function behaviorToolCall(adapter, name, args = {}) {
  switch (name) {
    case 'get_behavior_insights': return adapter.insights();
    case 'acknowledge_behavior_suggestion': return { ok: true, state: await adapter.acknowledge(args) };
    case 'clear_behavior_data': await adapter.clear(); return { ok: true, cleared: true };
    default: throw new Error(`未知工具 ${name}`);
  }
}
