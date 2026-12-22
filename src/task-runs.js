// Persistent execution history log for Scheduled Tasks (<dataDir>/task-runs.jsonl).
// Tracks every cron/manual trigger from start to final settled status (done / error / timeout /
// stopped), duration, cost, tokens, and conversation link so failures are never masked as "started".
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir } from './fsutil.js';

const MAX_PER_TASK = 50;
const MAX_TOTAL = 1500;

export class TaskRunLog {
  constructor(dataDir) {
    this.dir = dataDir;
    this.path = join(dataDir, 'task-runs.jsonl');
    this.runs = []; // newest last
    this.byRunId = new Map();
    this.writeChain = Promise.resolve();
  }

  async load() {
    await ensurePrivateDir(this.dir);
    const raw = await readFile(this.path, 'utf8').catch(() => '');
    const map = new Map();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row?.runId || !row?.taskId) continue;
      map.set(row.runId, { ...(map.get(row.runId) || {}), ...row });
    }
    this.runs = [...map.values()].sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')));
    this.trim();
    return this;
  }

  trim() {
    const counts = new Map();
    const kept = [];
    for (let i = this.runs.length - 1; i >= 0; i -= 1) {
      const r = this.runs[i];
      const n = counts.get(r.taskId) || 0;
      if (n >= MAX_PER_TASK && r.status !== 'running') continue;
      counts.set(r.taskId, n + 1);
      kept.push(r);
      if (kept.length >= MAX_TOTAL) break;
    }
    this.runs = kept.reverse();
    this.byRunId = new Map(this.runs.map((r) => [r.runId, r]));
    for (const r of this.runs) for (const a of r.aliases || []) this.byRunId.set(a, r);
  }

  append(record) {
    const line = `${JSON.stringify(record)}\n`;
    this.writeChain = this.writeChain.catch(() => {}).then(async () => {
      if (this.runs.length >= MAX_TOTAL + 100) {
        this.trim();
        const body = this.runs.map((r) => JSON.stringify(r)).join('\n');
        await writeFile(this.path, body ? `${body}\n` : '', { mode: 0o600 });
      } else {
        await appendFile(this.path, line, { mode: 0o600 });
      }
    });
    return this.writeChain;
  }

  recordStart({ snapshot = {}, runId, taskId, trigger = 'cron', startedAt = new Date().toISOString(), conversationId = null }) {
    const rec = {
      ...snapshot, runId, taskId, trigger, startedAt, finishedAt: null, durationMs: null,
      status: 'running', error: null, conversationId, costUsd: null, tokens: null,
    };
    this.runs.push(rec);
    this.byRunId.set(runId, rec);
    this.append(rec).catch(() => {});
    return rec;
  }

  recordEnd(runId, {
    status = 'done', error = null, finishedAt = new Date().toISOString(),
    costUsd = null, tokens = null,
  } = {}) {
    const rec = this.byRunId.get(runId);
    if (!rec) return null;
    rec.status = status;
    rec.error = error ? String(error).slice(0, 400) : null;
    rec.finishedAt = finishedAt;
    const ms = Date.parse(finishedAt) - Date.parse(rec.startedAt || '');
    rec.durationMs = Number.isFinite(ms) && ms >= 0 ? ms : null;
    if (costUsd !== null && costUsd !== undefined) rec.costUsd = costUsd;
    if (tokens !== null && tokens !== undefined) rec.tokens = tokens;
    this.append(rec).catch(() => {});
    return rec;
  }

  /** The reply moved to another runtime (failover.js): its result ends this record. */
  alias(runId, nextRunId) {
    const rec = this.byRunId.get(runId);
    if (!rec || !nextRunId) return null;
    rec.aliases = [...(rec.aliases || []), nextRunId];
    this.byRunId.set(nextRunId, rec);
    this.append(rec).catch(() => {});
    return rec;
  }

  recordImmediateFailure({ parentRunId, taskId, trigger = 'cron', error = '启动失败', at = new Date().toISOString() }) {
    const runId = `fail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const rec = {
      runId, taskId, trigger, parentRunId, startedAt: at, finishedAt: at, durationMs: 0,
      status: 'error', error: String(error || '启动失败').slice(0, 400),
      conversationId: null, costUsd: null, tokens: null,
    };
    this.runs.push(rec);
    this.byRunId.set(runId, rec);
    this.append(rec).catch(() => {});
    return rec;
  }

  listForTask(taskId, limit = 20) {
    const out = [];
    for (let i = this.runs.length - 1; i >= 0 && out.length < limit; i -= 1) {
      if (this.runs[i].taskId === taskId) out.push(this.runs[i]);
    }
    return out;
  }

  statsForTask(taskId) {
    let total = 0;
    let done = 0;
    let failed = 0;
    for (const r of this.runs) {
      if (r.taskId !== taskId || r.status === 'running') continue;
      total += 1;
      if (r.status === 'done') done += 1;
      else if (r.status === 'error' || r.status === 'timeout') failed += 1;
    }
    return { total, done, failed, rate: total ? Math.round((done / total) * 100) : null };
  }
}
