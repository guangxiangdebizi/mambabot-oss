// Quota warnings: a limit that crosses 85% and then 95% is announced once per reset window, as soon
// as a reading of the plan says so (plan-usage.js; most come with the replies themselves). What was
// announced survives restarts (<dataDir>/quota-alerts.json) and is forgotten once its window has reset.
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { usagePlace } from './notify.js';

export const QUOTA_THRESHOLDS = [85, 95];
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

const when = (iso) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export class QuotaWatch {
  constructor({ dataDir, notifications = null, log = console, now = () => Date.now() }) {
    Object.assign(this, { notifications, log, now });
    this.file = join(dataDir, 'quota-alerts.json');
    this.alerts = {}; // `<runtime>|<limit>` → { level, resetsAt, at }
    this.saving = Promise.resolve();
  }

  async load() {
    const data = await readJson(this.file, {});
    this.alerts = data?.alerts && typeof data.alerts === 'object' ? data.alerts : {};
    return this;
  }

  /** A reading came in: `id` and `name` are the first runtime on that account. */
  seen({ id, name, limits }) {
    const now = this.now();
    let changed = this.prune(now);
    for (const l of limits) changed = this.check({ id, name }, l, now) || changed;
    if (changed) {
      this.saving = this.saving.then(() => writeJsonAtomic(this.file, { alerts: this.alerts }))
        .catch((err) => this.log.warn('额度提醒记录保存失败', err.message));
    }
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
      kind: 'quota_warning', severity: level >= 95 ? 'high' : 'normal', until: limit.resetsAt || null,
      title: `${src.name} ${brand && label.startsWith(`${brand} `) ? label.slice(brand.length + 1) : label}已用 ${Math.round(percent)}%`,
      body: `${limit.resetsAt ? `${when(limit.resetsAt)} 重置。` : ''}可在「额度与用量」查看。`,
      open: usagePlace(src.id),
    }).catch(() => {});
    this.log.info(`额度提醒 ${key} ${Math.round(percent)}%`);
    return true;
  }
}
