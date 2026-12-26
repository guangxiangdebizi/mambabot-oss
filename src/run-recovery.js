// Replies that outlive this server process. While a reply runs, its conversation file carries a
// checkpoint: how far into the process's output the saved reply is, and what the next output
// depends on. A new server process attaches to the same process (run-link.js), continues from
// that byte, and the reply goes on as if nothing had happened. Codex and Antigravity keep their
// part of it themselves (`snapshot` and `rejoin` in codex.js and gemini-runner.js).

import { attachRunWatchdog } from './run-watchdog.js';
import { OPEN_ENDS } from './agent-kinds.js';

const CHECKPOINT_BYTES = 2 * 1024 * 1024; // output without visible changes that is worth a save
const LIVE = new Set(['running', 'stopping']);
const SETTLED = new Set(['done', 'stopped', 'error', 'timeout', 'interrupted', ...OPEN_ENDS]);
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
      offset: run.offset, seq: run.seq, cwd: run.cwd, translator: run.translator.snapshot(),
      ...(run.watchdog?.snapshot() ? { watchdog: run.watchdog.snapshot() } : {}),
      ...(run.child.unsent?.() ? { input: run.child.unsent() } : {}),
      ...(run.held.waiting.size ? { held: run.held } : {}),
      ...(run.backend ? { backend: run.backend.key, state: run.backend.snapshot(run) } : claudeState(run)),
    };
  }
}

const claudeState = (run) => ({
  sent: [...run.sent], idle: run.idle, background: run.background, announcedTasks: [...run.announcedTasks], inputClosed: run.inputClosed,
  approvals: [...run.approvals].map(([id, { requestId, index, input, suggestions }]) => ({ id, requestId, index, input, suggestions })),
  pendingStdin: run.pendingStdin,
});

/** From now on the reply outlives this server process, if its own process does. */
export function startCheckpoint(manager, run) {
  if (!run.child.detach || run.finished) return;
  run.conv.live = new Checkpoint(run);
  manager.store.scheduleSave(run.conv);
}

/** Counts a Codex or Antigravity process's output line by line; false once it is no longer ours to read. */
export function followOutput(manager, run) {
  return (bytes) => {
    if (run.detached) return false;
    run.offset += bytes;
    run.watchdog?.touch();
    if (run.conv.live?.due) manager.store.scheduleSave(run.conv);
    return true;
  };
}

/**
 * Attaches to every reply that was running when the last server process ended.
 * @param remoteOf  (conv, msg) → the `remote` of RunManager.start for a reply on another computer
 * @param serviceOf  (msg) → the AI service (its account and state) a reply runs on
 * @param restoreTools  (runId, convId) → the run's MCP access works again
 */
export async function recoverRuns(manager, { remoteOf, serviceOf = () => null, restoreTools = async () => {} }) {
  for (const conv of manager.store.list()) {
    const { live } = conv;
    if (!live) continue;
    const msg = conv.messages.find((m) => m.id === live.messageId);
    if (!msg || !LIVE.has(msg.status)) { delete conv.live; continue; }
    delete msg.link;
    await restoreTools(live.runId, conv.id);
    const remote = live.machine ? remoteOf(conv, msg) : null;
    const backend = live.backend ? manager[live.backend] : null;
    const run = (backend || manager).newRun({ id: live.runId, conv, msg, cwd: live.cwd, remote, resumed: true });
    Object.assign(run, { seq: live.seq + SEQ_JUMP, baseSeq: live.seq + SEQ_JUMP, offset: live.offset });
    run.translator.restore(live.translator);
    const at = { id: live.runId, version: live.version, from: live.offset, input: live.input || null, autoAck: false };
    const child = remote ? remote.attach(at) : manager.localHost.attach(at);
    if (backend) {
      backend.rejoin(run, live.state, child, { service: serviceOf(msg) });
      conv.live = new Checkpoint(run);
    } else {
      Object.assign(run, {
        sent: new Set(live.sent), idle: live.idle, background: live.background, announcedTasks: new Set(live.announcedTasks),
        inputClosed: live.inputClosed, pendingStdin: live.pendingStdin || [],
      });
      for (const { id, ...a } of live.approvals || []) manager.holdApproval(run, id, a);
      manager.drive(run, child);
    }
    for (const { id, paths, answer } of live.held || []) {
      if (backend) backend.giveHeld(run, id, run.held.after(id, paths, answer));
      else manager.goOn(run, { id, paths });
    }
    if (msg.status === 'stopping') {
      run.stopRequested = true;
      manager.terminate(run);
    } else {
      if (live.watchdog) attachRunWatchdog(manager, run, { snapshot: live.watchdog });
      if (!backend) manager.settleIfIdle(run);
    }
    run.child.once('link', ({ state }) => { if (state === 'up') manager.stats?.note('resumed'); });
    manager.log.info(`重新接上回复 conv=${conv.id} run=${run.id}${live.machine ? ` host=${live.machine}` : ''}`);
  }
}

/** How the reply of a scheduled run ended whose record was left open, from its conversation. */
export function leftoverOutcome(conv, rec) {
  // A task may go on in the same chat for weeks: this run's reply is the last made before its record.
  const replies = (conv?.messages || []).filter((m) => m.role === 'assistant' && m.scheduledTaskId === rec.taskId);
  let at = replies.findLastIndex((m) => m.createdAt <= rec.startedAt);
  while (replies[at]?.status === 'transferred' && replies[at + 1]) at += 1; // went on with another service
  const msg = replies[at];
  if (!msg || !SETTLED.has(msg.status)) return { status: 'interrupted', error: '服务在执行过程中重启，这次没有做完。' };
  const output = (msg.parts || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  return { status: msg.status, error: msg.error || null, output, replyId: msg.id };
}

/** Why a process of this server never started or could not be found again, from its host's words. */
export function localFailure(stderr, runtime) {
  if (/MAMBABOT_(GONE|LOST)/.test(stderr)) return { status: 'interrupted', error: '服务在回复过程中重启，这条回复已中断。' };
  if (/MAMBABOT_(SPAWN|NO_BIN|NO_CWD|HOST)/.test(stderr)) return { status: 'error', error: `无法启动 ${runtime}，请检查服务配置。` };
  return null;
}
