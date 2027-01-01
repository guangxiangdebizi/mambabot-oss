import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { usageOfEvent } from './account.js';
import { claudeEnv } from './claude-accounts.js';
import { buildClaudeArgs } from './claude-args.js';
import { FILE_HOOKS, hookAnswer, hookOf, noteClaudeTools } from './claude-files.js';
import { HeldAnswers } from './held-answers.js';
import { eachLine, killProcessTree, managedSpawnOptions } from './proc.js';
import { Checkpoint, localFailure } from './run-recovery.js';
import { attachRunWatchdog, formatTimeoutError } from './run-watchdog.js';
import { StreamTranslator, approvalDetail, clipError, decisionReason, summarizeTool, toolDiff } from './stream.js';
import { GeminiRunner, splitGeminiModelId } from './gemini.js';
import { ACP_ADAPTERS, runnerKey } from './acp-adapters.js';
import { CodexRunner } from './codex.js';
import { AgentRunner } from './agent-runner.js';
import { PERMISSION_MODES, buildHandoff, catalogKey, projectNote, remoteNote } from './runtimes.js';

export { PERMISSION_MODES, projectNote, remoteNote };

const RECENT_KEEP_MS = 2 * 60 * 1000;
const STDERR_KEEP = 2000;
// After the last background task ends Claude Code normally starts a turn for its notification;
// if none starts within this time the reply is over.
const BACKGROUND_SETTLE_MS = 15 * 1000;
// The CLI ends within a second of its input being closed; its own exit hooks may take longer.
const EXIT_WAIT_MS = 60 * 1000;
const RESULT_SETTLE_MS = 100;
const LET_GO_MS = 5000;

/** One Claude Code process per running reply, driven over the stream-json control channel. */
export class RunManager {
  /** @param localHost  LocalRunHost: this server's replies outlive its restarts; @param stats  LinkStats */
  constructor({ cfg, store, log = console, spawnImpl = spawn, catalog = null, localHost = null, stats = null, uploads = null }) {
    Object.assign(this, { cfg, store, log, spawnImpl, catalog, localHost, stats, uploads });
    // Config directory of the Claude account to run as (see claude-accounts.js); set by the server.
    this.claudeDir = () => undefined;
    this.provider = () => 'claude';
    this.gemini = new GeminiRunner(this);
    for (const descriptor of ACP_ADAPTERS) this[descriptor.id] = new GeminiRunner(this, descriptor);
    this.codex = new CodexRunner(this);
    this.webhook = new AgentRunner(this);
    this.onRunStart = null;
    this.onApprovalChange = null;
    this.onRunSettled = null;
    this.finishing = new Set(); // The CLI exited, but handoff, snapshots or the final save may still be in flight.
    this.onRunEnd = null;
    this.readPlan = null; // (run) => the plan's use as it is now (plan-usage.js)
    this.onPlanUsage = null; // (run, usage): the plan's windows as the reply's own stream names them
    this.beforeSave = null;
    this.handoffExtra = '';
    this.systemKernel = null;
    this.memoryBrief = null;
    this.liveRules = null;
    this.replyLanguage = () => undefined; // prefs.replyLanguage; set by the server
    this.turnFiles = null;
    this.active = new Map();
    this.recent = new Map();
    this.shuttingDown = false;
  }

  get activeCount() {
    return this.active.size;
  }

  isRunning(convId) {
    return this.active.has(convId);
  }

  pendingApprovals(convId) { return this.active.get(convId)?.approvals?.size || 0; }
  publicState(convId) {
    const run = this.active.get(convId);
    return run ? { id: run.id, seq: run.seq, messageId: run.msg.id, approvals: run.approvals.size } : null;
  }

  start(conv, message, content, {
    model = '', effort = '', serviceTier = null, contextLimit = null, resume = null, runId = randomUUID(), extraArgs = [], permissionMode = 'manual',
    cwd = this.cfg.claudeCwd, project = null, mcpServers = [], provider = this.provider(),
    account = null, claudeDir = this.claudeDir(), geminiDir = undefined, geminiService = undefined, geminiAccount = undefined,
    codexHome = undefined, codexService = undefined,
    codexThread = null, compact = false, remote = null, timeoutSec = 0, stallTimeoutSec = 0,
  } = {}) {
    const armTimeout = (run) => attachRunWatchdog(this, run, { timeoutSec, stallTimeoutSec });
    const key = runnerKey(provider, this.cfg, remote);
    if (key === 'webhook') return this.webhook.start(conv, message, { runId, account });
    const backend = key === 'claude' && account && geminiAccount !== undefined ? 'gemini' : key;
    if (!compact && this.liveRules) {
      content = this.liveRules.attach(conv, message, content, { provider, fresh: backend === 'claude' && !resume, projectId: conv.projectId || null });
    }
    if (backend !== 'claude') return armTimeout(this[backend].start(conv, message, content, {
      model, effort, serviceTier, contextLimit, runId, permissionMode, cwd, project, mcpServers, compact, remote, thread: codexThread, account, geminiDir, geminiService, codexHome, codexService,
    }));
    message.provider = 'claude';
    if (account && !remote) message.account = account;
    if (remote) message.machine = remote.host;
    const mode = PERMISSION_MODES.includes(permissionMode) ? permissionMode : 'manual';
    if (this.shuttingDown) throw new Error('服务正在重启');
    const run = this.newRun({ id: runId, conv, msg: message, cwd, remote });

    const args = buildClaudeArgs({
      remote, prefixArgs: this.cfg.claudePrefixArgs, mode,
      handoff: this.handoff(mode, cwd, project, 'claude', remote),
      resume, model, effort, serviceTier, contextLimit, extraArgs,
      cliSettings: this.cliSettings, contextWindow: run.translator.contextWindow || 0,
    });

    const { claudeBin } = this.cfg;
    const env = remote ? null : claudeEnv(claudeDir);
    this.drive(run, remote
      ? remote.spawn(claudeBin, args, { remoteCwd: remote.cwd, stdio: ['pipe', 'pipe', 'pipe'], runId: run.id, autoAck: false })
      : this.localHost
        ? this.localHost.spawn(claudeBin, args, { cwd, env, id: run.id, autoAck: false })
        : this.spawnImpl(claudeBin, args, managedSpawnOptions({ cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })));
    this.send(run, { type: 'control_request', request_id: `init_${run.id}`, request: { subtype: 'initialize', hooks: this.turnFiles && !remote ? FILE_HOOKS : null } });
    this.sendUser(run, randomUUID(), content);
    this.log.info(`回复开始 conv=${conv.id} run=${run.id} pid=${run.child.pid ?? '-'}${remote ? ` host=${remote.host}` : ''}`);
    return armTimeout(run);
  }

  newRun({ id, conv, msg, cwd, remote = null, resumed = false }) {
    const run = {
      id, conv, msg, cwd, resumed, seq: 0, baseSeq: 0, offset: 0, events: [], toolEvents: new Map(), listeners: new Set(),
      approvals: new Map(), stopRequested: false, timedOut: false, timeoutInfo: null, finished: false, steering: false, stderr: '', killTimers: [],
      sent: new Set(), inputClosed: false, pendingStdin: [],
      idle: false, background: 0, announcedTasks: new Set(), settleTimer: null, watchdog: null, remote,
    };
    run.held = new HeldAnswers(run, () => this.turnFiles);
    run.donePromise = new Promise((resolve) => { run._resolveDone = resolve; });
    // A limit chosen for the chat says nothing about the model's own window, nor the other way round.
    const limit = msg.requested?.contextLimit || null;
    const known = [...(conv.messages || [])].reverse().find((m) => m.role === 'assistant' && m.claudeContext?.maxTokens && (m.requested?.contextLimit || null) === limit);
    const priorWin = limit || known?.claudeContext.maxTokens || this.catalog?.contextWindowOf(msg.requested?.model, 'claude');
    run.translator = new StreamTranslator(msg, (ev) => this.emit(run, ev), { initialContextWindow: priorWin, onContextWindow: (mod, win) => { if (!limit) this.catalog?.noteContextWindow(mod, win); } });
    this.active.set(conv.id, run);
    clearTimeout(this.recent.get(conv.id)?.timer);
    this.recent.delete(conv.id);
    this.onRunStart?.(run);
    return run;
  }

  /** Connects a run to its process, whether just started or found again after a restart. */
  drive(run, child) {
    run.child = child;
    if (child.detach) run.conv.live = new Checkpoint(run);
    child.stdin.on('error', () => {});
    eachLine(child.stdout, (line, bytes) => {
      if (run.detached) return;
      run.offset += bytes;
      run.watchdog?.touch();
      if (line.trim()) this.onLine(run, line);
      if (run.conv.live?.due) this.store.scheduleSave(run.conv);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { run.stderr = (run.stderr + chunk).slice(-STDERR_KEEP); });
    child.on('error', (err) => {
      run.spawnError = err;
      this.finish(run, null, null);
    });
    child.on('close', (code, signal) => this.finish(run, code, signal));
    this.watchLink(run);
  }

  /** Shows a lost connection to the run's computer while it is being restored. */
  watchLink(run) {
    run.child.on('link', ({ state, starting = false }) => {
      const down = state === 'down';
      if (run.finished || run.detached || down === Boolean(run.msg.link)) return;
      if (down) run.msg.link = { downAt: new Date().toISOString(), ...(starting ? { starting } : {}) };
      else { delete run.msg.link; run.watchdog?.touch(); }
      this.emit(run, { type: 'meta', link: run.msg.link || null });
      if (run.remote) this.stats?.note(down ? 'drop' : 'back', run.remote.host);
      this.log.info(`${down ? (starting ? '电脑刚断开，等它回来再开始' : '连接断开，正在重连') : '连接已恢复'} conv=${run.conv.id} run=${run.id}${run.remote ? ` host=${run.remote.host}` : ''}`);
    });
  }

  /** System prompt addition for one run; `provider` drops the lines only Claude Code needs. */
  handoff(mode, cwd = this.cfg.claudeCwd, project = null, provider = 'claude', remote = null) {
    const kernel = this.systemKernel?.(provider, project, remote) || '';
    const mem = this.memoryBrief?.(provider, project) || '';
    // handoff.md describes this server, which is wrong for a run on another computer.
    const extra = [remote ? '' : this.handoffExtra, mem].filter(Boolean).join('\n\n');
    return buildHandoff({
      mode, cwd, project, provider, remote,
      browserEnabled: this.cfg.browserEnabled, browserHelp: this.browserHelp?.(), systemKernel: kernel, handoffExtra: extra, language: this.replyLanguage(),
    });
  }

  /** A reply must never silently come from a different model than the one selected. */
  checkModel(run) {
    const { msg } = run;
    const req = msg.requested ? { provider: msg.requested.provider || msg.provider, account: msg.requested.account, machine: msg.requested.machine } : null;
    const want = req && msg.requested.model && this.catalog?.find(msg.requested.model, catalogKey(req))?.resolvedModel;
    if (!want || !msg.modelUsed || msg.modelUsed === want) return;
    if ((req?.provider || msg.provider) === 'gemini') {
      if (want.includes('orchestrator')) return;
      if (splitGeminiModelId(want).base === splitGeminiModelId(msg.modelUsed).base) return;
    }
    run.translator.pushPart({ type: 'notice', text: `注意：运行时实际使用的是 ${msg.modelUsed}，不是所选的 ${want}。` });
  }

  /** Working directory of a live run (relative paths from its tools resolve against it). */
  cwdOf(runId) {
    return [...this.active.values()].find((r) => r.id === runId)?.cwd || null;
  }

  /** A file Claude chose to show (assistant-media show_file), added to that run's reply. */
  addFile(runId, file) {
    const run = [...this.active.values()].find((r) => r.id === runId);
    if (!run || run.finished || run.stopRequested) return false;
    run.translator.pushPart({ type: 'file', ...file });
    return true;
  }

  /**
   * A message typed while the reply is running. As in the Claude Code terminal, the CLI adds it
   * to the turn after the current step (or starts one more turn if the reply already ended).
   * False once the process can no longer take input.
   */
  followup(convId, entry, content) {
    const run = this.active.get(convId);
    if (run && this.liveRules) content = this.liveRules.attachFollowup(run, entry, content);
    if (run?.backend) return run.backend.followup(run, entry, content);
    if (!run || run.finished || run.stopRequested || run.terminated || run.steering || run.inputClosed || !run.child?.stdin?.writable) return false;
    clearTimeout(run.settleTimer);
    if (run.approvals.size > 0) {
      run.pendingStdin.push({ entry, content });
      run.msg.queued = [...(run.msg.queued || []), entry];
      this.emit(run, { type: 'meta', queued: run.msg.queued });
      return true;
    }
    entry.stdinWritten = true;
    run.msg.queued = [...(run.msg.queued || []), entry];
    this.emit(run, { type: 'meta', queued: run.msg.queued });
    this.sendUser(run, entry.id, content);
    return true;
  }

  /** Pulls all unconsumed queued follow-ups out of a live run so Steer can send them immediately as a new turn. */
  drainQueued(convId) {
    const run = this.active.get(convId);
    if (!run || run.finished) return [];
    if (run.backend?.drainQueued) return run.backend.drainQueued(run);
    run.steering = true;
    run.pendingStdin.splice(0);
    const items = [...(run.msg.queued || [])];
    run.msg.queued = [];
    this.emit(run, { type: 'meta', queued: [] });
    return items;
  }

  /** Withdraws one unconsumed follow-up back to the composer (`null` if missing, `false` if already flushed to Claude stdin). */
  withdrawQueued(convId, followupId) {
    const run = this.active.get(convId);
    if (!run || run.finished) return null;
    if (run.backend?.withdrawQueued) return run.backend.withdrawQueued(run, followupId);
    const pIdx = run.pendingStdin.findIndex((x) => x.entry.id === followupId);
    if (pIdx >= 0) {
      const [{ entry }] = run.pendingStdin.splice(pIdx, 1);
      run.msg.queued = (run.msg.queued || []).filter((q) => q.id !== followupId);
      this.emit(run, { type: 'meta', queued: run.msg.queued });
      return entry;
    }
    const existing = (run.msg.queued || []).find((q) => q.id === followupId);
    if (!existing) return null;
    return false;
  }

  sendUser(run, uuid, content) {
    run.sent.add(uuid);
    this.send(run, { type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, session_id: 'default' });
  }

  /** Claude Code took a queued follow-up in: it moves into the reply where Claude saw it. */
  delivered(run, uuid) {
    const queued = run.msg.queued || [];
    const entry = queued.find((q) => q.id === uuid);
    if (!entry) return;
    run.msg.queued = queued.filter((q) => q !== entry);
    run.translator.pushPart({ type: 'followup', ...entry });
    this.emit(run, { type: 'meta', queued: run.msg.queued });
  }

  send(run, obj) {
    if (run.finished || !run.child?.stdin?.writable) return;
    run.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  emit(run, ev) {
    ev.seq = ++run.seq;
    run.watchdog?.touch();
    // Every update of a tool holds all of it so far: only the latest is kept for pages that join.
    if (ev.type === 'part' && ev.part.type === 'tool') {
      const before = run.toolEvents.get(ev.index);
      if (before) run.events.splice(run.events.lastIndexOf(before), 1);
      run.toolEvents.set(ev.index, ev);
    }
    run.events.push(ev);
    for (const listener of run.listeners) listener(ev);
    if (ev.type !== 'end') this.store.scheduleSave(run.conv);
  }

  setStatus(run, status, error) {
    run.msg.status = status;
    if (error) run.msg.error = error;
    this.emit(run, { type: 'status', status, ...(error ? { error } : {}) });
  }

  onLine(run, line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.type === 'control_request') return this.onControlRequest(run, m);
    if (m.type === 'control_cancel_request') return run.held.drop(m.request_id) || this.resolveApproval(run, this.approvalByRequest(run, m.request_id), 'expired', false);
    if (m.type === 'control_response') {
      // A remote computer's list is its own: it must not replace this server's.
      if (m.response?.request_id === `init_${run.id}`) (run.remote ? run.remote.onModels?.(m.response.response?.models) : this.catalog?.update(m.response.response?.models));
      return undefined;
    }
    if (m.type === 'user' && m.isReplay && run.sent.has(m.uuid)) return this.delivered(run, m.uuid);
    if (m.type === 'rate_limit_event') return this.onPlanUsage?.(run, usageOfEvent(m.rate_limit_info));
    if (m.type === 'assistant') noteClaudeTools(this.turnFiles, run, m.message);
    run.translator.handle(m);
    if (m.parent_tool_use_id) return;
    // A background Bash result can precede BOTH the turn result and the first task-list event.
    // Once stdin is ended it cannot be reopened, even if the child stays alive for that job.
    if (m.type === 'user' && !m.isReplay && Array.isArray(m.message?.content)) {
      const blocks = m.message.content.filter((b) => b.type === 'tool_result' && !b.is_error);
      const ids = [];
      if (blocks.length && typeof m.tool_use_result?.backgroundTaskId === 'string') ids.push(m.tool_use_result.backgroundTaskId);
      for (const b of blocks) {
        const part = run.msg.parts[run.translator.toolIndex.get(b.tool_use_id)];
        if (part?.name !== 'Bash') continue;
        const output = typeof b.content === 'string' ? b.content : b.content?.[0]?.text;
        const match = /^Command running in background with ID: ([\w-]+)\./.exec(output || '');
        if (match) ids.push(match[1]);
      }
      for (const id of ids) if (id) run.announcedTasks.add(id);
    }
    if (m.type === 'system' && m.subtype === 'init') {
      clearTimeout(run.settleTimer);
      clearTimeout(run.exitTimer);
      run.idle = false;
      this.onMcp?.(run, m.mcp_servers);
      this.noteWaiting(run);
    } else if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
      if (!Array.isArray(m.tasks)) return;
      run.announcedTasks.clear();
      run.background = m.tasks.length;
      this.noteWaiting(run);
      if (!run.background && run.idle) {
        clearTimeout(run.settleTimer);
        run.settleTimer = setTimeout(() => this.closeInputIfDone(run), BACKGROUND_SETTLE_MS);
      }
    } else if (m.type === 'system' && m.subtype === 'task_notification' && run.announcedTasks.delete(m.task_id)) {
      this.noteWaiting(run);
      clearTimeout(run.settleTimer);
      run.settleTimer = setTimeout(() => this.closeInputIfDone(run), BACKGROUND_SETTLE_MS);
    } else if (m.type === 'result') {
      run.idle = true;
      this.noteWaiting(run);
      clearTimeout(run.settleTimer);
      if (!run.background && !run.announcedTasks.size) {
        run.settleTimer = setTimeout(() => this.closeInputIfDone(run), RESULT_SETTLE_MS);
      }
    }
    return undefined;
  }

  /**
   * Stream-json input keeps the process alive for more turns; one reply per process, which ends
   * after a result once no follow-up waits for its turn and no background task can wake it up.
   */
  closeInputIfDone(run) {
    if (!run.idle || run.msg.queued?.length || run.background || run.announcedTasks.size) return;
    if (!run.inputClosed) {
      run.inputClosed = true;
      run.child.stdin.end();
    }
    this.expectExit(run);
  }

  /** The answer is complete and the process has nothing left to do: one that stays is ended. */
  expectExit(run) {
    clearTimeout(run.exitTimer);
    run.exitTimer = setTimeout(() => {
      if (run.finished || run.detached || !run.idle) return;
      // It may have left while the line was down; and a task it announced late is still work.
      if (run.msg.link || run.background || run.announcedTasks.size) { this.expectExit(run); return; }
      this.log.warn(`回复已完成但进程没有退出，结束它 conv=${run.conv.id} run=${run.id}`);
      killProcessTree(run.child, 'SIGTERM');
      run.killTimers.push(setTimeout(() => killProcessTree(run.child, 'SIGKILL'), this.cfg.stopGraceMs).unref());
    }, this.cfg.exitWaitMs ?? EXIT_WAIT_MS);
    run.exitTimer.unref?.();
  }

  /** A reply found again after its last turn ended has nothing left to wait for. */
  settleIfIdle(run) {
    if (run.idle && !run.background) run.settleTimer = setTimeout(() => this.closeInputIfDone(run), BACKGROUND_SETTLE_MS);
  }

  /** Tells the page the reply is waiting on background tasks (and still takes messages). */
  noteWaiting(run) {
    const background = run.idle ? Math.max(run.background, run.announcedTasks.size) : 0;
    if ((run.msg.background || 0) === background) return;
    if (background) run.msg.background = background;
    else delete run.msg.background;
    this.emit(run, { type: 'meta', background });
  }

  onControlRequest(run, m) {
    const req = m.request || {};
    if (req.subtype === 'hook_callback') { this.goOn(run, hookOf(m)); return; }
    if (req.subtype !== 'can_use_tool') {
      this.send(run, { type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: '网页端不支持这个请求' } });
      return;
    }
    if (run.stopRequested) {
      this.send(run, this.permissionResponse(m.request_id, req.input, 'deny', '所有者已停止这个任务。'));
      return;
    }
    const approvalId = randomUUID();
    // Claude Code's own "don't ask again" suggestions, applied only to this process (one reply).
    const suggestions = (Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [])
      .filter((x) => x && x.type === 'addRules' && x.behavior === 'allow')
      .map((x) => ({ ...x, destination: 'session' }));
    const diff = toolDiff(req.tool_name, req.input);
    const index = run.translator.pushPart({
      type: 'approval', id: approvalId, tool: req.tool_name,
      summary: req.description || summarizeTool(req.tool_name, req.input),
      detail: approvalDetail(req.tool_name, req.input), ...(diff ? { diff } : {}), state: 'pending', canAllowForRun: suggestions.length > 0,
      ...(decisionReason(req) ? { reason: decisionReason(req), safetyCheck: req.decision_reason_type === 'safetyCheck' } : {}),
    });
    this.holdApproval(run, approvalId, { requestId: m.request_id, index, input: req.input, suggestions });
  }

  /** Lets a tool that waits to change files run once they have a copy. */
  async goOn(run, { id, paths }) { this.send(run, hookAnswer(id, await run.held.after(id, paths, {}))); }

  holdApproval(run, id, approval) {
    const timer = setTimeout(() => this.resolveApproval(run, id, 'expired'), this.cfg.approvalTimeoutMs);
    run.approvals.set(id, { ...approval, timer });
    this.onApprovalChange?.(run, id, run.msg.parts[approval.index]);
  }

  approvalByRequest(run, requestId) {
    for (const [id, a] of run.approvals) if (a.requestId === requestId) return id;
    return null;
  }

  permissionResponse(requestId, input, decision, message, updatedPermissions = null) {
    const response = decision === 'allow'
      ? { behavior: 'allow', updatedInput: input, ...(updatedPermissions?.length ? { updatedPermissions } : {}) }
      : { behavior: 'deny', message };
    return { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } };
  }

  resolveApproval(run, approvalId, decision, reply = true) {
    if (run.backend) return run.backend.resolveApproval(run, approvalId, reply ? decision : 'expired');
    const a = approvalId && run.approvals.get(approvalId);
    if (!a) return false;
    run.approvals.delete(approvalId);
    clearTimeout(a.timer);
    const part = run.msg.parts[a.index];
    run.watchdog?.touch();
    part.state = { allow: 'allowed', allow_run: 'allowed_run', deny: 'denied' }[decision] || 'expired';
    run.translator.updatePart(a.index);
    this.onApprovalChange?.(run, approvalId, part);
    if (reply) {
      const message = decision === 'deny' ? '所有者在网页上拒绝了这个操作。' : '授权请求已失效，操作未执行。';
      const allow = decision === 'allow' || decision === 'allow_run';
      this.send(run, this.permissionResponse(a.requestId, a.input, allow ? 'allow' : 'deny', message, decision === 'allow_run' ? a.suggestions : null));
      if (!run.approvals.size && !run.stopRequested && !run.steering && run.pendingStdin.length) {
        for (const item of run.pendingStdin.splice(0)) {
          item.entry.stdinWritten = true;
          this.sendUser(run, item.entry.id, item.content);
        }
      }
    }
    return true;
  }

  decide(convId, approvalId, decision) {
    const run = this.active.get(convId);
    if (!run || run.stopRequested) return false;
    return this.resolveApproval(run, approvalId, ['allow', 'allow_run'].includes(decision) ? decision : 'deny');
  }

  stop(convId, { timeout = false, timeoutInfo = null } = {}) {
    const run = this.active.get(convId);
    if (!run || run.stopRequested || run.detached) return Boolean(run);
    run.stopRequested = true;
    if (timeout) { run.timedOut = true; run.timeoutInfo = timeoutInfo || null; }
    for (const id of [...run.approvals.keys()]) this.resolveApproval(run, id, timeout ? 'expired' : 'deny');
    this.setStatus(run, 'stopping');
    this.terminate(run);
    return true;
  }

  /** Interrupt politely, then escalate; bounded so a stuck process cannot hold a run. */
  terminate(run) {
    if (run.backend) return run.backend.cancel(run);
    run.terminated = true;
    this.send(run, { type: 'control_request', request_id: `stop_${run.id}`, request: { subtype: 'interrupt' } });
    run.child?.stdin?.end();
    const grace = this.cfg.stopGraceMs;
    const t1 = setTimeout(() => killProcessTree(run.child, 'SIGTERM'), grace);
    const t2 = setTimeout(() => killProcessTree(run.child, 'SIGKILL'), grace * 2);
    t1.unref?.(); t2.unref?.();
    run.killTimers.push(t1, t2);
  }

  /**
   * Whether a Claude process ended while it still had work: in the middle of a turn, or killed or
   * lost while its background commands ran. The result it last gave is then that of an earlier turn.
   */
  cutShort(run, signal) {
    if (run.backend || run.stopRequested) return false;
    if (!run.idle) return Boolean(run.translator.result);
    const taken = Boolean(signal) || run.child?.outcome?.kind === 'lost';
    return taken && !run.inputClosed && Boolean(run.background || run.announcedTasks.size);
  }

  finish(run, code, signal) {
    if (run.finished) return;
    const { msg, conv, translator } = run;
    for (const id of [...run.approvals.keys()]) this.resolveApproval(run, id, 'expired', false);
    run.finished = true;
    clearTimeout(run.settleTimer);
    clearTimeout(run.exitTimer);
    const cutShort = this.cutShort(run, signal);
    run.watchdog?.dispose();
    delete msg.background;
    delete msg.link;
    delete conv.live;
    // Nothing of a reply that has ended still runs.
    msg.parts?.forEach((p, i) => { if (p.type === 'tool' && p.state === 'running') { p.state = 'stopped'; translator.updatePart(i); } });
    // Kept in the reply so the text is not lost, marked as never seen by Claude.
    if (msg.queued?.length) {
      for (const entry of msg.queued) translator.pushPart({ type: 'followup', ...entry, undelivered: true });
      delete msg.queued;
      this.emit(run, { type: 'meta', queued: [] });
    }
    run.killTimers.forEach(clearTimeout);
    if (translator.sessionId) {
      msg.sessionId = translator.sessionId;
      // Only a cleanly finished reply is a safe point to fork the session from later.
      if (translator.tailUuid && translator.result && !cutShort && !translator.result.is_error && !run.stopRequested && !run.terminated) {
        msg.tailUuid = translator.tailUuid;
      }
      msg.tipKey = translator.tailUuid || `run:${run.id}`;
      conv.tips = conv.tips || {};
      conv.tips[translator.sessionId] = msg.tipKey;
    }
    this.checkModel(run);

    const result = cutShort ? null : translator.result;
    let status = 'done';
    let error;
    const base = run.backend?.name || (run.backend ? 'Gemini' : 'Claude');
    const runtime = run.remote ? `「${run.remote.name}」上的 ${base}` : base;
    if (run.outcome) {
      ({ status, error } = run.outcome); // how it went is the backend's to say (agent-runner.js)
    } else if (run.timedOut) {
      status = 'error';
      error = formatTimeoutError(run.timeoutInfo);
      if (run.timeoutInfo?.reason) msg.timeoutReason = run.timeoutInfo.reason;
    } else if (run.stopRequested) {
      status = 'stopped';
    } else if (run.terminated) {
      status = 'interrupted';
      error = '服务在回复过程中重启，这条回复已中断。';
    } else if (run.spawnError) {
      status = 'error';
      error = `无法启动 ${runtime}，请检查服务配置。`;
    } else if (!result) {
      const local = run.remote ? null : localFailure(run.stderr, runtime);
      status = local?.status || 'error';
      error = (run.remote && run.remote.explain?.(run.stderr, code, run.child)) || local?.error || (signal === 'SIGKILL' ? `${runtime} 进程被系统强制结束，多半是那台电脑内存不够。` : `${runtime} 进程意外退出（${signal || `代码 ${code}`}）。`);
    } else if (result.is_error || result.subtype !== 'success') {
      status = 'error';
      error = clipError(result.result) || `${runtime} 返回错误（${result.subtype}）。`;
    }
    // An account reason on another computer (no balance, logged out, limit reached): say so in the picker.
    if (run.remote && status === 'error' && error) run.remote.fail?.(error);
    const denials = result?.permission_denials || [];
    if (denials.length && status !== 'stopped') {
      const names = [...new Set(denials.map((d) => d.tool_name))].join('、');
      translator.pushPart({ type: 'notice', text: `以下操作未获授权，没有执行：${names}` });
    }
    if (status !== 'done' && status !== 'stopped' && run.stderr) {
      this.log.warn(`回复失败 conv=${conv.id} run=${run.id} code=${code} signal=${signal}: ${run.stderr.trim().slice(-500)}`);
    }
    msg.finishedAt = new Date().toISOString();
    conv.lastReplyAt = msg.finishedAt;
    this.store.touch(conv);
    msg.status = status;
    this.finishing.add(msg.id);
    this.active.delete(conv.id);
    this.keepReplay(conv.id, run);
    this.log.info(`回复结束 conv=${conv.id} run=${run.id} status=${status}`);
    Promise.resolve(this.onRunEnd?.(run)).catch(() => {});
    // A handoff owns the terminal status: do not broadcast an error before it resolves.
    const moving = this.onRunSettled?.(run, run.timedOut && !run.outcome ? 'timeout' : status, error || null);
    if (!moving) this.setStatus(run, status, error);
    const done = () => {
      this.finishing.delete(msg.id);
      this.emit(run, { type: 'end' });
      run.listeners.clear();
      run.onFinished?.();
      run._resolveDone?.();
      this.onCapacity?.();
    };
    // Last changes to the reply before it is saved (images it shows are copied, see server.js).
    Promise.resolve(moving)
      .then(() => this.beforeSave?.(run))
      .catch((err) => this.log.warn('回复收尾失败', conv.id, err.message))
      .then(() => this.store.saveNow(conv))
      .then(done, (err) => {
        this.log.error('保存对话失败', conv.id, err.message);
        done();
      });
  }

  // Neither the replay nor its timer should keep the run, its process and the whole chat alive.
  // Share the array: the final status and end can arrive after finish returns.
  keepReplay(convId, { id, baseSeq, events }) {
    const replay = { id, baseSeq, events, finished: true };
    replay.timer = setTimeout(() => {
      if (this.recent.get(convId) === replay) this.recent.delete(convId);
    }, RECENT_KEEP_MS);
    replay.timer.unref();
    this.recent.set(convId, replay);
  }

  /**
   * Replays events after `after`, then streams live ones. Returns null when the run is unknown
   * (the client should reload the conversation instead).
   */
  subscribe(convId, runId, after, listener) {
    const run = this.active.get(convId) || this.recent.get(convId);
    if (!run || run.id !== runId || after < (run.baseSeq || 0)) return null;
    for (const ev of run.events) if (ev.seq > after) listener(ev);
    if (run.finished) return { live: false, unsubscribe() {} };
    run.listeners.add(listener);
    return { live: true, unsubscribe: () => run.listeners.delete(listener) };
  }

  /** Ends this process's part: replies that can be attached to again keep running. */
  async shutdown() {
    this.shuttingDown = true;
    await Promise.all([...this.active.values()].map((run) => {
      if (run.conv.live?.mark && !run.stopRequested) return this.letGo(run);
      return new Promise((resolve) => {
        run.onFinished = resolve;
        this.terminate(run);
      });
    }));
  }

  async letGo(run) {
    run.detached = true; // what it says from now on is left for the next server process
    clearTimeout(run.settleTimer);
    run.watchdog?.dispose();
    for (const a of run.approvals.values()) clearTimeout(a.timer);
    await run.child.settled(LET_GO_MS);
    run.child.detach();
    run.listeners.clear();
    this.log.info(`回复继续运行，等待重新接上 conv=${run.conv.id} run=${run.id}`);
    return this.store.saveNow(run.conv);
  }
}
