// Replies that outlive this server process. While a reply runs, its conversation file carries a
// checkpoint: how far into the process's output the saved reply is, and what the next output
// depends on. A new server process attaches to the same process (run-link.js), continues from
// that byte, and the reply goes on as if nothing had happened.

const CHECKPOINT_BYTES = 2 * 1024 * 1024; // output without visible changes that is worth a save
const LIVE = new Set(['running', 'stopping']);
// Event numbers jump at a restart, so a page that was following asks for the reply afresh.
const SEQ_JUMP = 1e6;

/** Saved as `conv.live`; reads the run's state whenever the conversation is written. */
export class Checkpoint {
  constructor(run) {
    Object.defineProperty(this, 'run', { value: run });
    Object.defineProperty(this, 'savedOffset', { value: run.offset, writable: true });
  }

  get messageId() { return this.run.msg.id; }

  get due() { return this.run.offset - this.savedOffset > CHECKPOINT_BYTES; }

  mark() { return this.run.offset; }

  saved(offset) {
    this.savedOffset = offset;
    this.run.child?.ack?.(offset);
  }

  toJSON() {
    const { run } = this;
    return {
      runId: run.id, messageId: run.msg.id, machine: run.remote?.host || null, version: run.child.link.version,
      offset: run.offset, seq: run.seq, cwd: run.cwd, sent: [...run.sent],
      idle: run.idle, background: run.background, announcedTasks: [...run.announcedTasks], inputClosed: run.inputClosed,
      approvals: [...run.approvals].map(([id, { requestId, index, input, suggestions }]) => ({ id, requestId, index, input, suggestions })),
      pendingStdin: run.pendingStdin, translator: run.translator.snapshot(),
    };
  }
}

/**
 * Attaches to every reply that was running when the last server process ended.
 * @param remoteOf  (conv, msg) → the `remote` of RunManager.start for a reply on another computer
 * @param restoreTools  (runId, convId) → the run's MCP access works again
 */
export async function recoverRuns(manager, { remoteOf, restoreTools = async () => {} }) {
  for (const conv of manager.store.list()) {
    const { live } = conv;
    if (!live) continue;
    const msg = conv.messages.find((m) => m.id === live.messageId);
    if (!msg || !LIVE.has(msg.status)) { delete conv.live; continue; }
    delete msg.link;
    await restoreTools(live.runId, conv.id);
    const remote = live.machine ? remoteOf(conv, msg) : null;
    const run = manager.newRun({ id: live.runId, conv, msg, cwd: live.cwd, remote });
    Object.assign(run, {
      seq: live.seq + SEQ_JUMP, baseSeq: live.seq + SEQ_JUMP, offset: live.offset, sent: new Set(live.sent),
      idle: live.idle, background: live.background, announcedTasks: new Set(live.announcedTasks), inputClosed: live.inputClosed,
      pendingStdin: live.pendingStdin || [],
    });
    run.translator.restore(live.translator);
    for (const { id, ...a } of live.approvals || []) manager.holdApproval(run, id, a);
    const at = { id: live.runId, version: live.version, from: live.offset, autoAck: false };
    manager.drive(run, remote ? remote.attach(at) : manager.localHost.attach(at));
    if (msg.status === 'stopping') {
      run.stopRequested = true;
      manager.terminate(run);
    } else manager.settleIfIdle(run);
    run.child.once('link', ({ state }) => { if (state === 'up') manager.stats?.note('resumed'); });
    manager.log.info(`重新接上回复 conv=${conv.id} run=${run.id}${live.machine ? ` host=${live.machine}` : ''}`);
  }
}

/** Why a process of this server never started or could not be found again, from its host's words. */
export function localFailure(stderr, runtime) {
  if (/MAMBABOT_(GONE|LOST)/.test(stderr)) return { status: 'interrupted', error: '服务在回复过程中重启，这条回复已中断。' };
  if (/MAMBABOT_(SPAWN|NO_BIN|NO_CWD|HOST)/.test(stderr)) return { status: 'error', error: `无法启动 ${runtime}，请检查服务配置。` };
  return null;
}
