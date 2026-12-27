// Persistent execution history log for Scheduled Tasks (<dataDir>/task-runs.jsonl).
// Tracks every cron/manual trigger from start to final settled status (done / error / timeout /
// stopped), duration, cost, tokens, and conversation link so failures are never masked as "started".
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OPEN_ENDS } from './agent-kinds.js';
import { ensurePrivateDir, writeAtomic } from './fsutil.js';

const TEXT_CHARS = 400; // of an error or a summary: as much as a notification shows (notify.js)
// As many as the page and list_task_runs ever show of one task. All tasks together have no limit:
// one that runs once a week would lose its history to those that run every hour.
const MAX_PER_TASK = 50;
const MAX_GONE = 1500; // of tasks that were deleted: nothing shows them, and one-off tasks leave some every day
// The file has a line for the start, the report and the end of a run, and those of runs no longer
// kept. It is written anew when it holds twice what is needed; below this it is read in no time.
const SMALL_FILE = 1000;
export const NO_RUNS = { total: 0, done: 0, failed: 0, rate: null };

export class TaskRunLog {
  constructor(dataDir) {
    this.dir = dataDir;
    this.path = join(dataDir, 'task-runs.jsonl');
    this.runs = []; // newest last
    this.byRunId = new Map();
    this.writeChain = Promise.resolve();
    this.isTask = () => true; // whether a task still exists (schedule.js)
    this.lines = 0; // in the file
    this.needed = 0; // of them, when the file was last written anew
  }

  async load() {
    await ensurePrivateDir(this.dir);
    const raw = await readFile(this.path, 'utf8').catch(() => '');
    const map = new Map();
    this.lines = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      this.lines += 1;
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
    let gone = 0;
    for (let i = this.runs.length - 1; i >= 0; i -= 1) {
      const r = this.runs[i];
      const n = counts.get(r.taskId) || 0;
      if (r.status !== 'running') {
        if (n >= MAX_PER_TASK) continue;
        if (!this.isTask(r.taskId) && (gone += 1) > MAX_GONE) continue;
      }
      counts.set(r.taskId, n + 1);
      kept.push(r);
    }
    this.runs = kept.reverse();
    this.needed = this.runs.length;
    this.byRunId = new Map(this.runs.map((r) => [r.runId, r]));
    for (const r of this.runs) for (const a of r.aliases || []) this.byRunId.set(a, r);
  }

  append(record) {
    const line = `${JSON.stringify(record)}\n`;
    this.writeChain = this.writeChain.catch(() => {}).then(async () => {
      if (this.lines >= Math.max(SMALL_FILE, 2 * this.needed)) {
        this.trim();
        const body = this.runs.map((r) => JSON.stringify(r)).join('\n');
        await writeAtomic(this.path, body ? `${body}\n` : '');
        this.lines = this.needed;
      } else {
        // On the disk, not only on its way there: a run that is forgotten is started again (schedule.js).
        await appendFile(this.path, line, { mode: 0o600, flush: true });
        this.lines += 1;
      }
    });
    return this.writeChain;
  }

  recordStart({ snapshot = {}, runId, taskId, trigger = 'cron', startedAt = new Date().toISOString(), conversationId = null, rerunOf = undefined }) {
    const rec = {
      ...snapshot, runId, taskId, trigger, rerunOf, startedAt, finishedAt: null, durationMs: null,
      status: 'running', error: null, conversationId, costUsd: null, tokens: null,
    };
    this.runs.push(rec);
    this.byRunId.set(runId, rec);
    this.append(rec).catch(() => {});
    return rec;
  }

  recordEnd(runId, {
    status = 'done', error = null, finishedAt = new Date().toISOString(),
    costUsd = null, tokens = null, replyId = null,
  } = {}) {
    const rec = this.byRunId.get(runId);
    if (!rec) return null;
    rec.status = status;
    rec.error = error ? String(error).slice(0, TEXT_CHARS) : null;
    rec.finishedAt = finishedAt;
    const ms = Date.parse(finishedAt) - Date.parse(rec.startedAt || '');
    rec.durationMs = Number.isFinite(ms) && ms >= 0 ? ms : null;
    if (costUsd !== null && costUsd !== undefined) rec.costUsd = costUsd;
    if (tokens !== null && tokens !== undefined) rec.tokens = tokens;
    if (replyId) rec.replyId = replyId;
    this.append(rec).catch(() => {});
    return rec;
  }

  /** The record a reply writes to while its run goes on, after a move to another runtime too. */
  running(runId) {
    const rec = this.byRunId.get(runId);
    return rec?.status === 'running' ? rec : null;
  }

  /** What the run itself says of its result (report_task_outcome); the last word counts. */
  report(rec, outcome, summary) {
    Object.assign(rec, { outcome, summary: summary.length > TEXT_CHARS ? `${summary.slice(0, TEXT_CHARS - 1)}…` : summary });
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

  recordImmediateFailure({ parentRunId, rerunOf, taskId, trigger = 'cron', error = '启动失败', at = new Date().toISOString() }) {
    const runId = `fail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const rec = {
      runId, taskId, trigger, parentRunId, rerunOf, startedAt: at, finishedAt: at, durationMs: 0,
      status: 'error', error: String(error || '启动失败').slice(0, TEXT_CHARS),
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

  /**
   * Every task's stats and last run, in one pass over the log: a list shows all tasks at once.
   * `open`: runs of which nobody knows how they went (OPEN_ENDS); the rate is of the others.
   */
  overview() {
    const out = new Map();
    for (const r of this.runs) {
      if (!out.has(r.taskId)) out.set(r.taskId, { stats: { ...NO_RUNS }, last: null });
      const o = out.get(r.taskId);
      o.last = r;
      if (r.status === 'running') continue;
      if (OPEN_ENDS.includes(r.status)) { o.stats.open = (o.stats.open || 0) + 1; continue; }
      o.stats.total += 1;
      if (r.handoffSkipped) o.stats.handoffSkipped = (o.stats.handoffSkipped || 0) + 1;
      if (r.status === 'done') o.stats.done += 1;
      else if (['error', 'timeout', 'interrupted'].includes(r.status)) o.stats.failed += 1;
    }
    for (const { stats } of out.values()) if (stats.total) stats.rate = Math.round((stats.done / stats.total) * 100);
    return out;
  }

  statsForTask(taskId) {
    return this.overview().get(taskId)?.stats || { ...NO_RUNS };
  }
}
