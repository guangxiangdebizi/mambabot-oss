import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

// How steady the connections are (设备监控 › 连接健康): counts per day, kept for 30 days.
//   page     a browser's reply stream had to be opened again (with `gapSec`, how long it was away)
//   drop / back   the connection to another computer was lost / restored during a reply
//   resumed  a reply continued after MambaBot restarted
//   repeat   a message that arrived twice was recognised as the same one

const KINDS = ['page', 'drop', 'back', 'resumed', 'repeat'];
const KEEP_DAYS = 30;
const SAVE_DELAY_MS = 5000;

const dayOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

export class LinkStats {
  constructor(dataDir, log = console) {
    this.file = join(dataDir, 'link-stats.json');
    this.log = log;
    this.days = {};
    this.timer = null;
  }

  async load() {
    const data = await readJson(this.file, {});
    if (data.days && typeof data.days === 'object') this.days = data.days;
    return this;
  }

  note(kind, host = null, { gapSec = 0 } = {}) {
    if (!KINDS.includes(kind)) return;
    const day = (this.days[dayOf()] ||= {});
    day[kind] = (day[kind] || 0) + 1;
    if (gapSec > 0) day.gapSec = Math.round((day.gapSec || 0) + gapSec);
    if (host) {
      const h = ((day.hosts ||= {})[host] ||= {});
      h[kind] = (h[kind] || 0) + 1;
    }
    for (const d of Object.keys(this.days)) if (d < dayOf(Date.now() - KEEP_DAYS * 86400000)) delete this.days[d];
    this.timer ||= setTimeout(() => this.save(), SAVE_DELAY_MS);
    this.timer.unref?.();
  }

  save() {
    clearTimeout(this.timer);
    this.timer = null;
    return writeJsonAtomic(this.file, { days: this.days }).catch((err) => this.log.warn('连接统计保存失败', err.message));
  }

  /** Totals of the last `days` days, overall and per computer. */
  view(days = 7) {
    const from = dayOf(Date.now() - (days - 1) * 86400000);
    const sum = { days, hosts: {}, gapSec: 0, ...Object.fromEntries(KINDS.map((k) => [k, 0])) };
    for (const [d, day] of Object.entries(this.days)) {
      if (d < from) continue;
      for (const k of [...KINDS, 'gapSec']) sum[k] += day[k] || 0;
      for (const [host, h] of Object.entries(day.hosts || {})) {
        const t = (sum.hosts[host] ||= { drop: 0, back: 0 });
        t.drop += h.drop || 0;
        t.back += h.back || 0;
      }
    }
    return sum;
  }
}
