// Activity-aware dual timeout watchdog for scheduled task runs.
// Separates "truly stalled with zero output/progress" (stallMs) from "hard wall-clock ceiling"
// (hardMs), pauses stall counting during pending human approvals or remote link-down recovery,
// and supports durable serialization/restoration across server restarts. Zero local imports.

export const DEFAULT_TASK_TIMEOUT_SEC = 3600;
export const MIN_TASK_TIMEOUT_SEC = 60;
export const MAX_TASK_TIMEOUT_SEC = 14400;

export const DEFAULT_STALL_TIMEOUT_SEC = 600;
export const MIN_STALL_TIMEOUT_SEC = 60;
export const MAX_STALL_TIMEOUT_SEC = 3600;

export function normalizeTaskTimeouts({ timeoutSec, stallTimeoutSec } = {}) {
  const rawHard = Number(timeoutSec);
  const hardSec = Number.isFinite(rawHard) && rawHard > 0 ? Math.round(rawHard) : DEFAULT_TASK_TIMEOUT_SEC;
  let stallSec;
  if (stallTimeoutSec === 0 || stallTimeoutSec === '0') {
    stallSec = 0;
  } else {
    const rawStall = Number(stallTimeoutSec);
    stallSec = Number.isFinite(rawStall) && rawStall > 0 ? Math.round(rawStall) : DEFAULT_STALL_TIMEOUT_SEC;
  }
  const hardMs = hardSec * 1000;
  const stallMs = stallSec > 0 ? Math.min(stallSec, hardSec) * 1000 : 0;
  return { hardSec, stallSec, hardMs, stallMs };
}

export function formatDurationZh(ms) {
  const sec = Math.max(1, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return rem ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return remM ? `${hrs} 小时 ${remM} 分` : `${hrs} 小时`;
}

export function formatTimeoutError(info = null) {
  if (!info || typeof info !== 'object') return '任务运行超时已自动终止。';
  const dur = formatDurationZh(info.limitMs || 0);
  if (info.reason === 'stall') return `任务运行超时已自动终止（连续 ${dur} 无输出响应，疑似卡住）。`;
  if (info.reason === 'hard_cap') return `任务运行超时已自动终止（已达最长运行上限 ${dur}）。`;
  return '任务运行超时已自动终止。';
}

export class RunWatchdog {
  constructor({ hardMs = 0, stallMs = 0, startedAt = null, now = () => Date.now(), isPaused = () => false, onTimeout = () => {} } = {}) {
    this.now = now;
    this.isPaused = isPaused;
    this.onTimeout = onTimeout;
    this.hardMs = Math.max(0, Number(hardMs) || 0);
    this.stallMs = Math.max(0, Number(stallMs) || 0);
    if (this.hardMs > 0 && this.stallMs > this.hardMs) this.stallMs = this.hardMs;
    const t = this.now();
    this.startedAt = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : t;
    this.lastActivityAt = t;
    this.fired = false;
    this.disposed = false;
    this.timer = null;
    if (this.hardMs > 0 || this.stallMs > 0) this.arm();
  }

  arm() {
    const shortest = this.hardMs > 0 && this.stallMs > 0
      ? Math.min(this.hardMs, this.stallMs)
      : (this.hardMs || this.stallMs);
    const intervalMs = Math.min(5000, Math.max(50, Math.floor(shortest / 4)));
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref?.();
  }

  /** O(1) heartbeat called on live stdout/protocol/event progress. */
  touch() {
    if (!this.disposed && !this.fired) this.lastActivityAt = this.now();
  }

  check() {
    if (this.disposed || this.fired) return;
    const t = this.now();
    if (this.hardMs > 0 && t - this.startedAt >= this.hardMs) {
      this.fire('hard_cap', this.hardMs, t - this.startedAt);
      return;
    }
    if (this.stallMs > 0) {
      if (this.isPaused()) {
        this.lastActivityAt = t;
      } else if (t - this.lastActivityAt >= this.stallMs) {
        this.fire('stall', this.stallMs, t - this.lastActivityAt);
      }
    }
  }

  fire(reason, limitMs, elapsedMs) {
    if (this.fired || this.disposed) return;
    this.fired = true;
    this.dispose();
    this.onTimeout({ reason, limitMs, elapsedMs });
  }

  snapshot() {
    if (this.disposed || (!this.hardMs && !this.stallMs)) return null;
    return { startedAt: this.startedAt, hardMs: this.hardMs, stallMs: this.stallMs };
  }

  dispose() {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  static restore(snap, opts = {}) {
    if (!snap || (!snap.hardMs && !snap.stallMs)) return null;
    const wd = new RunWatchdog({
      hardMs: snap.hardMs,
      stallMs: snap.stallMs,
      startedAt: snap.startedAt,
      ...opts,
    });
    queueMicrotask(() => wd.check());
    return wd;
  }
}

/** Whether the last thing in a reply is a tool that has not come back yet. */
function waitsForTool(msg) {
  const parts = msg.parts || [];
  for (let i = parts.length - 1; i >= 0 && parts[i].type === 'tool'; i -= 1) if (parts[i].state === 'running') return true;
  return false;
}

/** Attaches an activity-aware watchdog to a live RunManager run (used on start and restart recovery). */
export function attachRunWatchdog(manager, run, { timeoutSec = 0, stallTimeoutSec = 0, snapshot = null } = {}) {
  if (!run || run.watchdog) return run;
  // Silence means stuck only when it is the AI's turn. It is not while the reply waits for the owner,
  // for the line, for its own background command, or for a tool (which has a time limit of its
  // own; `hardMs` ends one that hangs all the same).
  const isPaused = () => run.approvals.size > 0 || Boolean(run.msg.link) || Boolean(run.msg.background) || waitsForTool(run.msg);
  const onTimeout = (info) => manager.stop(run.conv.id, { timeout: true, timeoutInfo: info });
  if (snapshot) {
    run.watchdog = RunWatchdog.restore(snapshot, { isPaused, onTimeout });
    return run;
  }
  const hardMs = Math.max(0, Number(timeoutSec) || 0) * 1000;
  const rawStall = Math.max(0, Number(stallTimeoutSec) || 0) * 1000;
  const stallMs = rawStall > 0 && hardMs > 0 ? Math.min(rawStall, hardMs) : rawStall;
  if (hardMs > 0 || stallMs > 0) {
    run.watchdog = new RunWatchdog({ hardMs, stallMs, isPaused, onTimeout });
  }
  return run;
}
