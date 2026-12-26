// Quota warnings: every half hour the plan usage each service already reports (Claude Code's
// get_usage, Codex's account/rateLimits/read, Antigravity's `usage`; the same reads 「额度与用量」
// shows, cached a minute, no model call) is checked, and a limit that crosses 85% and then 95%
// is announced once per reset window. What was announced survives restarts
// (<dataDir>/quota-alerts.json) and is forgotten once its window has reset.
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { runtimeId } from './runtimes.js';

export const QUOTA_THRESHOLDS = [85, 95];
const PATROL_MS = 30 * 60 * 1000;
const FIRST_PATROL_MS = 3 * 60 * 1000;
// The same window reported twice may differ by a little in its reset time.
const SAME_WINDOW_MS = 10 * 60 * 1000;
// A limit without a reset time counts as one window for a day.
const UNKNOWN_WINDOW_MS = 24 * 60 * 60 * 1000;
const LIMIT_LABEL = { session: '5 小时额度', weekly_all: '每周额度', weekly_opus: '每周 Opus 额度', weekly_sonnet: '每周 Sonnet 额度' };

/** As the usage dialog names a limit (public/usage.js). */
export const limitLabel = (l) => l.name || LIMIT_LABEL[l.kind] || (l.group === 'weekly' ? `每周额度（${l.scope || l.kind}）` : l.kind || '套餐额度');

/** Whether a limit reported now is still in the window an earlier warning was about. */
export function sameWindow(prev, resetsAt, now) {
  const end = Date.parse(prev?.resetsAt || '');
  if (Number.isFinite(end) && end <= now) return false;
  const next = Date.parse(resetsAt || '');
  if (Number.isFinite(end) && Number.isFinite(next)) return Math.abs(end - next) < SAME_WINDOW_MS;
  return now - Date.parse(prev?.at || 0) < UNKNOWN_WINDOW_MS;
}

/** The plan usage a runtime reports about its own account; `force`: not the copy of the last minute. */
export async function readUsage(rt, { provider, account = null, machine = null }, { force = false } = {}) {
  if (machine) return (await rt.remoteSvcs.service(runtimeId(provider, null, machine))?.get({ force }))?.usage;
  if (provider === 'gemini') return (await rt.geminiService(account).get({ force })).usage;
  if (provider === 'codex') return (await rt.codexService(account).get({ force })).usage;
  if (provider === 'claude') return (await rt.accountService(account).get({ force })).usage;
  return null;
}

/** Where usage is read: every runtime that can take replies now (runtime-manager.js). */
export function usageSources(rt) {
  return () => rt.runtimeList().filter((r) => r.available).map((r) => ({ id: r.id, name: r.short || r.name, read: () => readUsage(rt, r) }));
}

const when = (iso) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export class QuotaWatch {
  /** @param rt  runtime-manager.js (or `sources`: () => [{ id, name, read }]) */
  constructor({ dataDir, rt = null, sources = rt ? usageSources(rt) : () => [], notifications = null, log = console, now = () => Date.now(), patrol = false }) {
    Object.assign(this, { sources, notifications, log, now, auto: patrol });
    this.file = join(dataDir, 'quota-alerts.json');
    this.alerts = {}; // `<runtime>|<limit>` → { level, resetsAt, at }
    this.running = null;
    this.timers = [];
  }

  async load() {
    const data = await readJson(this.file, {});
    this.alerts = data?.alerts && typeof data.alerts === 'object' ? data.alerts : {};
    if (this.auto) this.start();
    return this;
  }

  start() {
    const run = () => this.patrol().catch((err) => this.log.warn('额度巡检失败', err.message));
    this.timers.push(setTimeout(run, FIRST_PATROL_MS), setInterval(run, PATROL_MS));
    for (const t of this.timers) t.unref?.();
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** One round over every source, one at a time (each read may start a CLI). */
  patrol() {
    if (this.running) return this.running;
    this.running = (async () => {
      const now = this.now();
      let changed = this.prune(now);
      for (const src of this.sources()) {
        let usage = null;
        try { usage = await src.read(); } catch { continue; }
        for (const l of usage?.limits || []) changed = this.check(src, l, now) || changed;
      }
      if (changed) await writeJsonAtomic(this.file, { alerts: this.alerts });
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /** Drops what was said about windows that have reset. */
  prune(now) {
    let changed = false;
    for (const [key, a] of Object.entries(this.alerts)) {
      if (!sameWindow(a, a.resetsAt, now)) { delete this.alerts[key]; changed = true; }
    }
    return changed;
  }

  check(src, limit, now) {
    const percent = Number(limit.percent);
    if (limit.percent === null || !Number.isFinite(percent)) return false;
    const key = `${src.id}|${limit.kind || limit.name || 'limit'}`;
    let prev = this.alerts[key];
    let changed = false;
    if (prev && !sameWindow(prev, limit.resetsAt, now)) {
      delete this.alerts[key];
      prev = null;
      changed = true;
    }
    const level = QUOTA_THRESHOLDS.filter((t) => percent >= t).at(-1);
    if (!level || (prev && prev.level >= level)) return changed;
    this.alerts[key] = { level, resetsAt: limit.resetsAt || null, at: new Date(now).toISOString() };
    // 「Codex · ChatGPT 主额度」, not 「Codex · ChatGPT Codex 主额度」.
    const brand = String(src.name).split(/[\s·]/)[0];
    const label = limitLabel(limit);
    this.notifications?.dispatch({
      kind: 'quota_warning', severity: level >= 95 ? 'high' : 'normal',
      title: `${src.name} ${brand && label.startsWith(`${brand} `) ? label.slice(brand.length + 1) : label}已用 ${Math.round(percent)}%`,
      body: `${limit.resetsAt ? `${when(limit.resetsAt)} 重置。` : ''}可在「额度与用量」查看。`,
    }).catch(() => {});
    this.log.info(`额度提醒 ${key} ${Math.round(percent)}%`);
    return true;
  }
}
