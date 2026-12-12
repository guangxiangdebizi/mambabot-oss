// Local usage & cost attribution ledger (<dataDir>/usage-ledger.jsonl).
// Records every settled reply's provider, model, project, tokens, costUsd, durationMs, and
// scheduledTaskId so the Usage Dashboard can show 7d/30d attribution trends with zero extra calls.
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir } from './fsutil.js';

const MAX_RECORDS = 5000;

export class UsageLedger {
  constructor(dataDir) {
    this.dir = dataDir;
    this.path = join(dataDir, 'usage-ledger.jsonl');
    this.records = [];
    this.writeChain = Promise.resolve();
  }

  async load() {
    await ensurePrivateDir(this.dir);
    const raw = await readFile(this.path, 'utf8').catch(() => '');
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip */ }
    }
    this.records = out.slice(-MAX_RECORDS);
  }

  async record(entry) {
    const rec = {
      ts: entry.ts || new Date().toISOString(),
      convId: entry.convId || null,
      projectId: entry.projectId || null,
      provider: String(entry.provider || 'claude'),
      model: String(entry.model || 'default'),
      status: String(entry.status || 'done'),
      scheduled: Boolean(entry.scheduledTaskId),
      inputTokens: Number(entry.inputTokens) || 0,
      outputTokens: Number(entry.outputTokens) || 0,
      cacheReadTokens: Number(entry.cacheReadTokens) || 0,
      costUsd: Number(entry.costUsd) || 0,
      durationMs: Number(entry.durationMs) || 0,
    };
    this.records.push(rec);
    if (this.records.length > MAX_RECORDS) {
      this.records = this.records.slice(-MAX_RECORDS);
      const full = `${this.records.map((r) => JSON.stringify(r)).join('\n')}\n`;
      this.writeChain = this.writeChain.catch(() => {}).then(() => writeFile(this.path, full, { mode: 0o600 }));
    } else {
      this.writeChain = this.writeChain.catch(() => {}).then(() => appendFile(this.path, `${JSON.stringify(rec)}\n`, { mode: 0o600 }));
    }
    await this.writeChain;
    return rec;
  }

  flush() {
    return this.writeChain.catch(() => {});
  }

  summarize({ days = 30, projects = null } = {}) {
    const span = Math.max(1, Math.min(365, Number(days) || 30));
    const cutoff = Date.now() - span * 86400 * 1000;
    const rows = this.records.filter((r) => Date.parse(r.ts) >= cutoff);

    const byProvider = new Map();
    const byModel = new Map();
    const byProject = new Map();
    const byDay = new Map();
    let totalCostUsd = 0;
    let totalTokens = 0;
    let scheduledRuns = 0;
    let failedRuns = 0;

    const bump = (map, key, label, r, toks) => {
      const cur = map.get(key) || { key, label, runs: 0, tokens: 0, costUsd: 0 };
      cur.runs += 1;
      cur.tokens += toks;
      cur.costUsd = Math.round((cur.costUsd + r.costUsd) * 1e6) / 1e6;
      map.set(key, cur);
    };

    for (const r of rows) {
      const toks = r.inputTokens + r.outputTokens + r.cacheReadTokens;
      totalCostUsd = Math.round((totalCostUsd + r.costUsd) * 1e6) / 1e6;
      totalTokens += toks;
      if (r.scheduled) scheduledRuns += 1;
      if (r.status === 'error' || r.status === 'timeout') failedRuns += 1;
      bump(byProvider, r.provider, r.provider, r, toks);
      bump(byModel, r.model, r.model, r, toks);
      const pName = r.projectId ? (projects?.get?.(r.projectId)?.name || r.projectId.slice(0, 8)) : '普通对话（无项目）';
      bump(byProject, r.projectId || '_none', pName, r, toks);
      const day = String(r.ts).slice(0, 10);
      bump(byDay, day, day, r, toks);
    }

    const sortDesc = (m) => [...m.values()].sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || b.runs - a.runs);
    return {
      days: span,
      totalRuns: rows.length,
      scheduledRuns,
      failedRuns,
      totalTokens,
      totalCostUsd,
      byProvider: sortDesc(byProvider),
      byModel: sortDesc(byModel).slice(0, 12),
      byProject: sortDesc(byProject).slice(0, 12),
      daily: [...byDay.values()].sort((a, b) => a.key.localeCompare(b.key)),
    };
  }
}
