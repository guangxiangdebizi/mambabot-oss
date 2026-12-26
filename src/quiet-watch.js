// A reply in a chat may take hours, so nothing ends one for being quiet; but one that hangs looks
// just the same, and used to be noticed only when the owner came back to it (7 Antigravity
// replies sat 8 to 491 minutes before they were stopped by hand). The owner is told once when a
// reply has shown no sign of life for a while. Scheduled runs have limits of their own (run-watchdog.js).

const QUIET_MS = 20 * 60 * 1000; // twice the longest a single command of Claude Code may run
const CHECK_MS = 60 * 1000;

export class QuietWatch {
  constructor({ runs, notifications, log = console, quietMs = QUIET_MS, now = () => Date.now() }) {
    Object.assign(this, { runs, notifications, log, quietMs, now });
    this.seen = new WeakMap(); // run -> { mark, at, told }
  }

  start() {
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref();
    return this;
  }

  stop() { clearInterval(this.timer); }

  check() {
    const at = this.now();
    for (const run of this.runs.active.values()) {
      if (run.finished || run.watchdog || run.scheduledTaskId) continue;
      // Everything the process says moves one of these on.
      const mark = `${run.offset}|${run.seq}`;
      const last = this.seen.get(run);
      // Waiting for the owner, for the line, or for a command it left in the background is not hanging.
      const waits = run.approvals.size > 0 || run.msg.link || run.msg.background;
      if (!last || last.mark !== mark || waits) { this.seen.set(run, { mark, at, told: false }); continue; }
      if (last.told || at - last.at < this.quietMs) continue;
      last.told = true;
      const minutes = Math.round((at - last.at) / 60000);
      this.log.warn(`回复 ${minutes} 分钟没有动静 conv=${run.conv.id} run=${run.id}`);
      this.notifications.dispatch({
        kind: 'run_quiet', severity: 'high', title: `回复 ${minutes} 分钟没有动静：${run.conv.title || '对话'}`,
        body: '可能是一个很久的命令，也可能卡住了。可以打开看看，需要的话停止后重发。', convId: run.conv.id,
      }).catch(() => {});
    }
  }
}
