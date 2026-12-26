// The backend of a reply that an agent on another platform gives (webhook-agents.js): one text goes
// out, one answer comes back, or none does. There is no process to attach to after a restart and no
// way to ask again what became of it, so what a restart would lose is on disk before anything leaves:
// the conversation with how the reply ends if this server goes away (`ifCut`, read by store.js), and
// the record of a scheduled run, or it would be started a second time.
import { UNSENT_BY_RESTART, callAgent, lostToRestart } from './agent-call.js';
import { AGENT_PROVIDER } from './runtimes.js';

const textOf = (msg) => (msg?.parts || []).map((p) => p.text || '').join('');

export class AgentRunner {
  constructor(manager) {
    this.manager = manager;
    this.agents = null; // WebhookAgents, set by the server
    this.call = {}; // the owner's limit for an answer; tests put something else in place of DNS and TLS
    this.key = AGENT_PROVIDER;
    this.name = '外部智能体';
  }

  /**
   * What is sent is the message as the chat shows it. Whatever else a reply is given (history, rules,
   * memory, notes) is made for the AIs that work here and is not taken from the caller at all.
   */
  start(conv, msg, { runId, account }) {
    const { manager } = this;
    if (manager.shuttingDown) throw new Error('服务正在重启');
    const target = this.agents?.get(account);
    if (!target) throw new Error('这个外部智能体已移除，没有发出去');
    const { label, host, link } = this.agents.view(account);
    Object.assign(msg, {
      provider: this.key, account, delivery: { to: label, host, ...(link ? { link } : {}) },
      ifCut: { status: 'interrupted', error: UNSENT_BY_RESTART },
    });
    const run = manager.newRun({ id: runId, conv, msg, cwd: null });
    Object.assign(run, { backend: this, halt: new AbortController() });
    // How long it may take is set with the agent, for chats and tasks alike: a task's own limits are for
    // an AI that works here, and its form does not show them for this one.
    this.send(run, target).then((out) => this.settle(run, out));
    manager.log.info(`已交给外部智能体 conv=${conv.id} run=${run.id} agent=${account}`);
    return run;
  }

  async send(run, target) {
    const { conv, msg } = run;
    msg.ifCut = { status: 'unknown', error: lostToRestart(target) };
    msg.delivery.sentAt = new Date().toISOString();
    try {
      await this.manager.store.saveNow(conv);
      await run.recorded; // the scheduled run's record (routes-chat.js), which must be there first as well
    } catch {
      return { status: 'error', note: '没有发出去：服务器没能把这次发送记到磁盘上。先清出一些空间再试。', unsent: true };
    }
    return callAgent(target, textOf(conv.messages.find((m) => m.id === msg.parentId)), { stop: run.halt.signal, ...this.call });
  }

  settle(run, { status, note = '', text, taskId, fix, unsent }) {
    const { msg } = run;
    const failed = ['error', 'unknown', 'interrupted'].includes(status);
    delete msg.ifCut;
    if (unsent) delete msg.delivery.sentAt;
    Object.assign(msg.delivery, { ...(taskId ? { taskId } : {}), ...(fix ? { fix } : {}), ...(note && !failed ? { note } : {}) });
    this.manager.emit(run, { type: 'meta', delivery: msg.delivery });
    if (text) run.translator.pushPart({ type: 'text', text });
    run.outcome = { status, error: failed ? note : null };
    this.manager.finish(run, 0, null);
  }

  /** Stopped by the owner, or this server is ending. */
  cancel(run) { run.halt.abort(run.stopRequested ? 'stop' : 'restart'); }

  // One message at a time: nothing can be added to one that is under way, and nobody asks back.
  followup() { return false; }
  drainQueued() { return []; }
  resolveApproval() { return false; }
}
