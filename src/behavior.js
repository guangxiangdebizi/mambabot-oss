// Local-first, zero-PII user behavior telemetry & adaptive UX insights store.
// Records strictly allowlisted UI interaction signals on the owner's own host (<dataDir>/behavior.jsonl)
// — never chat text, file paths, URLs or credentials — and delegates time-decay, habit-drift &
// dual-surface Layout v2 suggestion scoring to src/behavior-engine.js.
import { appendFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeAtomic, writeJsonAtomic } from './fsutil.js';
import { computeLifecycle, defaultLifecycleState, normalizeLifecycleState } from './lifecycle.js';
import {
  DAY_MS, PRUNABLE_MODS, buildSuggestions, computePromptState, summarizeBehavior,
} from './behavior-engine.js';

export { buildSuggestions, summarizeBehavior };

const MAX_EVENTS = 12000;
const RETENTION_MS = 30 * DAY_MS;
const MAX_BATCH = 50;
const REVERT_WINDOW_MS = 24 * 60 * 60 * 1000;
const REVERT_BACKOFF_MS = 45 * DAY_MS;
const SUPPRESS_UNUSED_TTL_MS = 30 * DAY_MS;
const SLUG_RE = /^[a-z0-9_.:-]{1,40}$/i;

export const ALLOWED_EVENT_TYPES = new Set([
  'session_start', 'panel_open', 'panel_close', 'workspace_menu_open', 'workspace_menu_pick',
  'center_open', 'center_module', 'plus_menu_pick', 'slot_click', 'slash_use', 'model_switch',
  'reply_stop', 'reply_followup', 'reply_steer', 'message_edit', 'message_regen',
  'file_preview', 'sidebar_toggle', 'ui_change', 'starter_click', 'quick_dismiss',
  'usage_open', 'settings_tab', 'settings_sub', 'version_view',
]);

const DEVICES = new Set(['desktop', 'mobile', 'tablet']);
const POINTERS = new Set(['fine', 'coarse']);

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
  const ts = Number.isFinite(tsRaw) && Math.abs(nowMs - tsRaw) < 7 * DAY_MS ? Math.round(tsRaw) : nowMs;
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

function normalizeSuppressedUnused(raw, nowMs) {
  if (Array.isArray(raw)) {
    return Object.fromEntries(raw.filter((x) => typeof x === 'string').map((id) => [id, { at: nowMs, until: nowMs + SUPPRESS_UNUSED_TTL_MS }]));
  }
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [id, rec] of Object.entries(raw)) {
    if (rec && (!rec.until || rec.until > nowMs)) out[id] = rec;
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
    this.state = { dismissed: {}, applied: {}, suppressedUnused: {}, lastPromptedAt: 0, lastPromptedId: null, lifecycle: defaultLifecycleState() };
    this.writeChain = Promise.resolve();
  }

  async load() {
    await ensurePrivateDir(this.dir);
    const nowMs = this.now();
    const loadedState = await readJson(this.statePath, {});
    this.state = {
      dismissed: {}, applied: {}, lastPromptedAt: 0, lastPromptedId: null,
      ...(loadedState && typeof loadedState === 'object' ? loadedState : {}),
      suppressedUnused: normalizeSuppressedUnused(loadedState?.suppressedUnused, nowMs),
      lifecycle: normalizeLifecycleState(loadedState?.lifecycle),
    };
    const raw = await readFile(this.logPath, 'utf8').catch(() => '');
    const cutoff = nowMs - RETENTION_MS;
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
      // If a previously suppressed-unused module is used again, clear its suppression so future drift stays accurate.
      if (ev.target && this.state.suppressedUnused?.[ev.target]) {
        delete this.state.suppressedUnused[ev.target];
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

  /** Feedback loop when the owner undoes a recently applied suggestion or resets UI to default. */
  onUiMutation({ kind = 'update', rev = 0 } = {}) {
    const nowMs = this.now();
    let dirty = false;
    if (kind === 'undo') {
      for (const [id, rec] of Object.entries(this.state.applied || {})) {
        if (!rec?.revertedAt && rec?.at && (nowMs - rec.at) <= REVERT_WINDOW_MS) {
          rec.revertedAt = nowMs;
          const prev = this.state.dismissed?.[id];
          const count = (prev?.count || 0) + 1;
          this.state.dismissed[id] = { at: nowMs, until: nowMs + REVERT_BACKOFF_MS, count, reason: 'reverted' };
          dirty = true;
        }
      }
    } else if (kind === 'reset') {
      if (Object.keys(this.state.suppressedUnused || {}).length) {
        this.state.suppressedUnused = {};
        dirty = true;
      }
      // Clear one-off dismissals on explicit UI reset so fresh recommendations can re-evaluate against default layout.
      for (const [id, rec] of Object.entries(this.state.dismissed || {})) {
        if ((rec?.count || 1) <= 1 && rec?.reason !== 'reverted') {
          delete this.state.dismissed[id];
          dirty = true;
        }
      }
      if (this.state.lastPromptedAt) {
        this.state.lastPromptedAt = 0;
        this.state.lastPromptedId = null;
        dirty = true;
      }
    } else if (rev > 0) {
      for (const rec of Object.values(this.state.applied || {})) {
        if (rec && !rec.uiRev && (nowMs - (rec.at || 0)) <= 10_000) { rec.uiRev = rev; dirty = true; }
      }
    }
    if (dirty) this.saveState().catch(() => {});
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
      .then(() => writeAtomic(this.logPath, text)));
    return this.writeChain;
  }

  saveState() {
    this.writeChain = this.writeChain.catch(() => {}).then(() => writeJsonAtomic(this.statePath, this.state));
    return this.writeChain;
  }

  async acknowledge({ id = '', action = 'dismissed', days = 0, baselineMetric = null, uiRev = null } = {}) {
    const nowMs = this.now();
    if (action === 'snooze_prompt') {
      this.state.lastPromptedAt = nowMs;
      if (id && SLUG_RE.test(String(id))) this.state.lastPromptedId = String(id);
      await this.saveState();
      return this.state;
    }
    if (!id || !SLUG_RE.test(String(id))) throw new BehaviorError(400, '缺少有效的建议 id');
    if (action === 'applied') {
      this.state.applied[id] = { at: nowMs, ...(uiRev ? { uiRev: Number(uiRev) } : {}) };
      delete this.state.dismissed[id];
      this.state.lastPromptedAt = nowMs;
      this.state.lastPromptedId = id;
    } else if (action === 'dismissed' || action === 'snoozed') {
      const prev = this.state.dismissed[id];
      const count = action === 'dismissed' ? (prev?.count || 0) + 1 : (prev?.count || 0);
      const defaultDays = action === 'snoozed' ? 7 : Math.min(90, 30 * count);
      const ttlDays = Math.max(1, Math.min(365, Number(days) || defaultDays));
      const metricVal = Number.isFinite(Number(baselineMetric)) && Number(baselineMetric) > 0 ? Number(baselineMetric) : null;
      this.state.dismissed[id] = {
        at: nowMs,
        until: nowMs + ttlDays * DAY_MS,
        count,
        action,
        ...(metricVal ? { baselineMetric: metricVal } : {}),
      };
      if (id === 'hide_unused_modules') {
        const curSummary = summarizeBehavior(this.events, { nowMs });
        const used = (m) => (curSummary.panelOpens[m] || 0) + (curSummary.centerModules[m] || 0) + (curSummary.plusPicks[m] || 0) + (curSummary.slotClicks?.[m] || 0);
        const nowUnused = PRUNABLE_MODS.filter((m) => used(m) === 0);
        this.state.suppressedUnused = normalizeSuppressedUnused(this.state.suppressedUnused, nowMs);
        for (const m of nowUnused) this.state.suppressedUnused[m] = { at: nowMs, until: nowMs + SUPPRESS_UNUSED_TTL_MS };
      }
      this.state.lastPromptedAt = nowMs;
      this.state.lastPromptedId = id;
    } else {
      throw new BehaviorError(400, '不支持的处理动作');
    }
    await this.saveState();
    return this.state;
  }

  async clear() {
    this.events = [];
    const keepLifecycle = normalizeLifecycleState(this.state.lifecycle);
    this.state = { dismissed: {}, applied: {}, suppressedUnused: {}, lastPromptedAt: 0, lastPromptedId: null, lifecycle: keepLifecycle };
    await rm(this.logPath, { force: true }).catch(() => {});
    await this.saveState();
  }

  insights({ uiConfig, serverFeatures = {} }) {
    const nowMs = this.now();
    const enabled = uiConfig?.telemetry?.enabled !== false;
    const proactiveDays = Number.isFinite(uiConfig?.telemetry?.proactiveDays) ? uiConfig.telemetry.proactiveDays : 3;
    const summary = summarizeBehavior(this.events, { nowMs });
    const suggestions = enabled ? buildSuggestions(summary, { uiConfig, serverFeatures, state: this.state, nowMs, events: this.events }) : [];
    const promptState = computePromptState({ enabled, proactiveDays, suggestions, state: this.state, nowMs });
    return {
      enabled,
      proactiveDays,
      shouldPrompt: promptState.shouldPrompt,
      promptTrigger: promptState.trigger,
      nextPromptAt: promptState.nextPromptAt,
      lastPromptedAt: this.state.lastPromptedAt || null,
      generatedAt: nowMs,
      summary,
      suggestions,
    };
  }
}

/* ---------------- MCP tools for AI proactive self-iteration ---------------- */

export const BEHAVIOR_TOOLS = [
  {
    name: 'get_behavior_insights',
    description: '读取本机记录的用户近期 MambaBot 使用习惯统计（无聊天内容，仅交互频次、设备分布、时间趋势漂移、高频折叠路径、未用模块与误触信号）及系统动态生成的界面/功能优化建议。当用户问“结合我的使用习惯帮我优化界面”“有哪些我没用到但好用的功能”，或点击了智能优化提醒卡片时调用。',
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
