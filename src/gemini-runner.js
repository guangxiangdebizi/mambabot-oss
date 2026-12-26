import { randomUUID } from 'node:crypto';
import { isRunReport, isSafeTaskTool } from './task-tool-policy.js';
import { AcpClient } from './acp-client.js';
import { AcpError } from './acp-errors.js';
import { acpDiagnosticsFor } from './acp-diagnostics.js';
import { selectAcpModel } from './acp-service.js';
import { discoverAcpServiceTiers, resolveServiceTier, semverGte } from './vendor-caps.js';
import { buildContextMeter, createMeterEmitter, extractGeminiContext } from './context-meter.js';
import { pathTo } from './store.js';
import {
  VERIFICATION_ERROR, VERIFICATION_REQUIRED, acpContent, acpToolOutput, clipStr, geminiSessionPlan,
  historyText, limitNotice, normalizeAcpTool, resolveGeminiMode, resolveGeminiSelection, safeAcpJson, signedOutNotice,
} from './gemini-protocol.js';
import { usedUp } from './limit-reset.js';
import { killProcessTree } from './proc.js';
import { filesOfCall, noteAcpTool } from './acp-files.js';
import { throughTunnel } from './run-link.js';
import { followOutput, startCheckpoint } from './run-recovery.js';
import { carryOver } from './handoff.js';
import { FOLLOW, languageWord, replyLanguage } from './reply-language.js';

const MODEL_NOT_FOUND = /\b404\b|model.*not found|unsupported model|unknown model/i;
const compactPrompt = (language) => `请将以上对话历史整理为一份精炼、信息无损的${replyLanguage(language) === FOLLOW ? '、和对话同一种语言的' : languageWord(language)}上下文交接摘要（保留目标、已确定结论、关键文件与代码改动、待办事项，禁止调用任何工具），供后续对话直接续接。`;

/** Replies by Antigravity (or the Gemini CLI); part of RunManager. */
export class GeminiRunner {
  constructor(manager, adapter = null) {
    Object.assign(this, { manager, adapter, name: adapter?.name || 'Antigravity', key: adapter?.id || 'gemini' });
  }

  start(conv, message, content, opts = {}) {
    const m = this.manager;
    if (m.shuttingDown) throw new Error('服务正在重启');
    const prompt = acpContent(content);
    const remote = opts.remote || null;
    message.provider = this.key;
    if (opts.account && !remote) message.account = opts.account;
    if (remote) message.machine = remote.host;
    const run = this.newRun({ id: opts.runId || randomUUID(), conv, msg: message, cwd: remote ? remote.cwd : opts.cwd || m.cfg.claudeCwd, remote });
    run.geminiService = remote ? remote.service : opts.geminiService || m.catalog?.serviceFor?.(this.key) || null;
    this.follow(run, this.execute(run, prompt, opts));
    return run;
  }

  newRun(base) {
    return Object.assign(this.manager.newRun(base), {
      backend: this, queued: [], toolIndex: new Map(), autoAllow: new Set(), compact: null, geminiService: null,
      activeTurn: null, pendingSteer: null, steerUnsupported: false,
    });
  }

  /** Sees a reply through to its end, however that comes. */
  follow(run, work) {
    work.catch((err) => {
      if (run.detached) return;
      if (err instanceof AcpError) run.msg.acpError = err.toJSON();
      if (err.kind === 'auth' || (!this.adapter && (err.kind === 'verification_required' || VERIFICATION_REQUIRED.test(err.message)))) {
        Promise.resolve(run.geminiService?.noteFailure(err)).catch(() => {});
      }
      if (!this.adapter && MODEL_NOT_FOUND.test(err.message) && run.attemptedModelId) run.geminiService?.noteModelNotFound(run.attemptedModelId);
      if (!run.finished) {
        const result = this.adapter && err.kind === 'auth' ? run.geminiService?.availability.message : err.message;
        run.translator.result = { subtype: 'error', is_error: true, result: result || err.message };
        this.manager.finish(run, 1);
      }
    }).finally(() => { if (!run.detached) run.client?.close(); });
  }

  connect(run, opts) {
    const m = this.manager;
    // On another computer: its `agy`, started through the run host there (remote-runtimes.js).
    const cfg = run.remote ? { ...m.cfg, geminiBin: 'agy', geminiPrefixArgs: [], geminiSpawn: run.remote.spawn, geminiExplain: run.remote.explain } : m.cfg;
    const client = new AcpClient(cfg, {
      adapter: this.adapter, remoteSpawn: run.remote?.spawn, diagnostics: acpDiagnosticsFor(m.cfg),
      cwd: run.cwd, runId: run.id, ...opts,
      start: (this.adapter && cfg.acpSpawn) || (!run.remote && m.localHost && ((bin, args, o) => m.localHost.spawn(bin, args, { ...o, id: run.id, autoAck: false }))),
      onBytes: followOutput(m, run),
      onUpdate: (u) => this.update(run, u),
      onRequest: (method, params, id) => this.requestPermission(run, method, params, id),
    });
    run.client = client;
    run.child = client.child;
    m.watchLink(run);
    client.child.on('close', (code) => {
      if (run.finished) return;
      run.stderr = client.child.transportFailure || '';
      m.finish(run, code || 1);
    });
    return client;
  }

  async execute(run, content, opts) {
    const m = this.manager;
    const currentUser = run.conv.messages.find((x) => x.id === run.msg.parentId);
    const geminiDir = opts.geminiDir || m.cfg.geminiDir;
    if (opts.compact) return this.executeCompact(run, currentUser, geminiDir, opts);

    // A remote run's MCP servers are reached through its tunnel, whose address its host tells.
    const servers = run.remote ? () => throughTunnel(opts.mcpServers, run.child) : opts.mcpServers || [];
    const client = this.connect(run, { geminiDir, servers, bypass: opts.permissionMode === 'bypassPermissions' });
    const plan = geminiSessionPlan(run.conv, currentUser?.parentId, run.cwd, run.remote ? null : opts.account || null, run.remote?.host || null, this.key);
    const guide = m.handoff(this.adapter ? 'manual' : opts.permissionMode || 'manual', run.cwd, opts.project, this.key, run.remote);
    const session = await client.open({
      resumeSessionId: plan.mode === 'resume' ? plan.sessionId : null,
      systemAppend: guide,
    });
    if (run.stopRequested || run.terminated) return m.finish(run, 0);

    run.sessionId = session.sessionId;
    run.msg.geminiSessionId = session.sessionId;
    run.msg.geminiPersistent = true;
    run.msg.cwd = run.cwd;
    if (client.resumeFallback) {
      run.msg.resumeFallback = true;
      run.translator.pushPart({ type: 'notice', text: 'CLI 无法恢复原会话，已新建会话并接续可见历史。' });
    }
    run.conv.tips = { ...(run.conv.tips || {}), [`${this.key}:${session.sessionId}`]: run.msg.id };

    if (this.adapter) {
      run.images = client.info?.agentCapabilities?.promptCapabilities?.image === true;
      if (!run.images && content.some((c) => c.type === 'image')) throw new Error('当前 CLI 未声明支持图片，请改用文本');
      run.translator.noteModel(await selectAcpModel(client, session, opts.model));
    } else if (opts.model) await this.selectModel(run, session, opts);
    if (opts.serviceTier) {
      const tierSpec = discoverAcpServiceTiers(session);
      const tier = tierSpec.configId && resolveServiceTier({ serviceTiers: tierSpec.serviceTiers }, opts.serviceTier);
      if (tier) await client.request('session/set_config_option', { sessionId: run.sessionId, configId: tierSpec.configId, value: tier.id });
    }
    const mode = !this.adapter && resolveGeminiMode(session, opts.permissionMode);
    if (mode) await client.request('session/set_mode', { sessionId: run.sessionId, modeId: mode });

    const lead = (client.systemAppended || client.resumed) ? '' : `${guide}\n\n`;
    const carried = client.resumed ? null : await carryOver(run.conv, currentUser?.parentId, {
      uploads: this.adapter && !run.images ? null : m.uploads, header: `${lead}以下是当前分支的可见历史（跨服务切换时作为上下文）：`,
      to: { provider: this.key, account: opts.account || null, machine: run.remote?.host }, toName: this.name,
    });
    if (carried?.part) run.translator.pushPart(carried.part);
    const first = carried ? [...acpContent(carried.blocks), ...content]
      : lead ? [{ type: 'text', text: `${lead}当前消息：` }, ...content] : content;
    return this.begin(run, first);
  }

  /** /compact: the history is summarised in a session of its own; the next message starts from that. */
  async executeCompact(run, currentUser, geminiDir, opts) {
    const history = historyText(run.conv, currentUser?.parentId);
    if (!history.trim()) throw new Error('这个对话还没有可压缩的上下文');
    const prevGc = extractGeminiContext(pathTo(run.conv, currentUser?.parentId).filter((m) => m.role === 'assistant').at(-1)?.geminiContext);
    run.compact = { summary: '', index: null, preTokens: prevGc?.totalTokens ?? null, maxTokens: prevGc?.maxTokens ?? null };
    const client = this.connect(run, { geminiDir });
    run.compact.index = run.translator.pushPart({ type: 'compact', state: 'running', trigger: 'manual', preTokens: run.compact.preTokens, postTokens: null });
    const session = await client.open();
    if (run.stopRequested || run.terminated) return this.manager.finish(run, 0);
    run.sessionId = session.sessionId;
    if ((session.modes?.availableModes || []).some((x) => x.id === 'plan')) {
      await client.request('session/set_mode', { sessionId: session.sessionId, modeId: 'plan' }).catch(() => {});
    }
    if (opts.model) await this.selectModel(run, session, opts);
    return this.begin(run, [{ type: 'text', text: `${history}\n\n${compactPrompt(this.manager.replyLanguage())}` }]);
  }

  async selectModel(run, session, opts) {
    const { catalog } = this.manager;
    const catKey = run.remote ? `gemini@${run.remote.host}` : opts.account ? `gemini:${opts.account}` : 'gemini';
    const resolved = resolveGeminiSelection(
      catalog?.modelsFor(catKey),
      session.models?.availableModels,
      opts.model,
      opts.effort,
      { defaultEffort: this.manager.cliSettings?.agyDefaultEffort?.() || null },
    );
    run.attemptedModelId = resolved.modelId;
    await run.client.request('session/set_model', { sessionId: session.sessionId, modelId: resolved.modelId });
    run.translator.noteModel(resolved.model);
  }

  /** Whether this ACP session can accept a concurrent `session/prompt` mid-turn steer right now. */
  canLiveSteer(run) {
    if (run.finished || run.stopRequested || run.terminated || run.steering || run.compact || run.steerUnsupported) return false;
    if (!run.sessionId || !run.client || run.approvals.size > 0) return false;
    if (run.client.activePrompts.length !== 1) return false;
    const caps = run.client.info?.agentCapabilities?.promptCapabilities;
    if (this.adapter) return caps?.steer === true;
    if (run.geminiService?.flavor === 'gemini-cli') return false;
    if (caps?.steer === true) return true;
    const ver = run.client.info?.agentInfo?.version || run.geminiService?.version;
    return semverGte(ver, '1.5.30');
  }

  promoteFollowup(run, entry) {
    if (!entry) return;
    const list = run.msg.queued || [];
    if (!list.some((x) => x.id === entry.id)) return;
    run.msg.queued = list.filter((x) => x.id !== entry.id);
    run.translator.pushPart({ type: 'followup', ...entry });
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
  }

  steerAcp(run, entry, prompt) {
    const prevTurn = run.activeTurn;
    entry.injected = true;
    entry.stdinWritten = true;
    if (!(run.msg.queued || []).some((x) => x.id === entry.id)) {
      run.msg.queued = [...(run.msg.queued || []), entry];
    }
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
    const next = run.client.steerPrompt(run.sessionId, prompt);
    const turn = { id: next.id, promise: next.promise, entry };
    run.pendingSteer = { id: next.id, entry, prompt };
    run.activeTurn = turn;
    // If the CLI rejects concurrent prompts while the original turn is still live, fall back cleanly to queueing.
    next.promise.catch((err) => {
      if (run.finished || run.detached || run.stopRequested || run.terminated) return;
      const protocolRefusal = err?.kind === 'invalid' || err?.kind === 'unsupported' || err?.code === -32601 || err?.code === -32600;
      if (protocolRefusal && prevTurn && run.client?.activePrompts.includes(prevTurn.id)) {
        run.steerUnsupported = true;
        if (run.activeTurn === turn) run.activeTurn = prevTurn;
        if (run.pendingSteer?.id === turn.id) run.pendingSteer = null;
        delete entry.injected;
        delete entry.stdinWritten;
        if (!run.queued.some((x) => x.entry.id === entry.id)) run.queued.unshift({ entry, prompt });
        this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
      }
    });
  }

  flushNextSteer(run) {
    if (!run.queued.length || !this.canLiveSteer(run)) return false;
    const { entry, prompt } = run.queued.shift();
    this.steerAcp(run, entry, prompt);
    return true;
  }

  /** The first turn is on its way: from here on the reply outlives a restart of this server. */
  begin(run, prompt) {
    const turn = run.client.promptWithId(run.sessionId, prompt);
    run.activeTurn = { id: turn.id, promise: turn.promise, entry: null };
    startCheckpoint(this.manager, run);
    return this.turns(run);
  }

  /** From a turn under way to the end of the reply. */
  async turns(run) {
    const m = this.manager;
    const { client } = run;
    for (;;) {
      const cur = run.activeTurn;
      if (!cur) break;
      if (run.queued.length && this.canLiveSteer(run)) this.flushNextSteer(run);
      const result = await cur.promise;
      if (run.detached) return undefined;
      // Superseded by a concurrent steer prompt (`agy >= 1.5.30` ends p1 immediately and continues under p2).
      if (run.activeTurn && run.activeTurn !== cur) {
        if (!run.compact && result?.usage) this.recordPromptUsage(run, result);
        if (run.activeTurn.entry) this.promoteFollowup(run, run.activeTurn.entry);
        continue;
      }
      if (run.pendingSteer?.id === cur.id) {
        this.promoteFollowup(run, run.pendingSteer.entry);
        run.pendingSteer = null;
      }
      // A restart that comes right here sees this result again; it must not count twice.
      if (!run.compact && !client.promptEnd?.counted) {
        if (client.promptEnd) client.promptEnd.counted = true;
        this.recordPromptUsage(run, result);
      }
      await this.checkResult(run, result, run.compact?.summary);
      if (run.detached) return undefined;
      if (run.compact || !run.queued.length || run.stopRequested || run.terminated || run.steering) break;
      const { entry, prompt } = run.queued.shift();
      this.promoteFollowup(run, entry);
      const next = client.promptWithId(run.sessionId, prompt);
      run.activeTurn = { id: next.id, promise: next.promise, entry: null };
    }
    if (run.compact) {
      const summary = run.compact.summary.trim() || '（上下文已压缩）';
      const postTokens = Math.max(100, Math.round(summary.length / 2.2));
      Object.assign(run.msg.parts[run.compact.index], {
        state: 'done', summary, preTokens: run.compact.preTokens ?? null, postTokens,
      });
      run.translator.updatePart(run.compact.index);
      run.msg.geminiPersistent = false;
      const maxTokens = run.compact.maxTokens || 1048576;
      run.msg.geminiContext = { totalTokens: postTokens, maxTokens, compacted: true };
      run.emitMeter ||= createMeterEmitter((ev) => m.emit(run, ev));
      run.emitMeter(buildContextMeter({
        state: 'compacted', provider: 'gemini', model: run.msg.modelUsed || run.msg.requested?.model || null,
        usedTokens: postTokens, maxTokens, canCompact: true, live: false, precision: 'estimate',
      }), true);
    }
    run.translator.result = { subtype: 'success', is_error: false };
    return m.finish(run, 0);
  }

  /* ---------- through a restart of this server (run-recovery.js) ---------- */

  snapshot(run) {
    return {
      client: run.client.state(), sessionId: run.sessionId, images: run.images, queued: run.queued, toolIndex: [...run.toolIndex], autoAllow: [...run.autoAllow],
      compact: run.compact, attemptedModelId: run.attemptedModelId,
      pendingSteer: run.pendingSteer ? { id: run.pendingSteer.id, entry: run.pendingSteer.entry, prompt: run.pendingSteer.prompt } : null,
      steerUnsupported: Boolean(run.steerUnsupported),
      approvals: [...run.approvals].map(([id, { index, options, autoKey, requestId, paths }]) => ({ id, index, options, autoKey, requestId, paths })),
    };
  }

  rejoin(run, state, child, { service = null } = {}) {
    Object.assign(run, {
      sessionId: state.sessionId, queued: state.queued, toolIndex: new Map(state.toolIndex), autoAllow: new Set(state.autoAllow),
      compact: state.compact, attemptedModelId: state.attemptedModelId, geminiService: service,
      pendingSteer: state.pendingSteer || null, steerUnsupported: Boolean(state.steerUnsupported),
    });
    const client = this.connect(run, { child });
    client.sessionId = run.sessionId;
    run.images = state.images;
    for (const { id, ...a } of state.approvals) this.hold(run, id, a, (result) => this.giveHeld(run, a.requestId, run.held.after(a.requestId, a.paths || [], result)));
    const turn = client.rejoinWithId(state.client);
    run.activeTurn = { id: turn.id, promise: turn.promise, entry: run.pendingSteer?.id === turn.id ? run.pendingSteer.entry : null };
    this.follow(run, this.turns(run));
  }

  /* ---------- what the CLI says ---------- */

  recordPromptUsage(run, result) {
    const u = result?.usage;
    if (!u || typeof u !== 'object') return;
    const prev = run.msg.usage || { costUsd: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    run.msg.usage = {
      costUsd: null,
      inputTokens: prev.inputTokens + (Number(u.inputTokens ?? u.input_tokens) || 0),
      outputTokens: prev.outputTokens + (Number(u.outputTokens ?? u.output_tokens) || 0),
      cacheReadTokens: prev.cacheReadTokens + (Number(u.cachedReadTokens ?? u.cache_read_tokens) || 0),
      cacheWriteTokens: prev.cacheWriteTokens + (Number(u.cachedWriteTokens ?? u.cache_write_tokens) || 0),
    };
  }

  async checkResult(run, result, extraText = '') {
    const text = `${run.msg.parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')}\n${extraText}`;
    // Antigravity reports a blocked account as message text, but the model can also just talk about
    // verification (e.g. a site's captcha). Only the fixed no-tool probe can tell the two apart.
    if (!this.adapter && VERIFICATION_REQUIRED.test(text) && await this.accountIs('verification_required', run)) throw new Error(VERIFICATION_ERROR);
    // So is a sign-in that is over.
    const signedOut = !this.adapter && signedOutNotice(text);
    if (signedOut && !run.stopRequested && await this.accountIs('authentication_required', run)) throw new Error(`登录已失效，需要重新登录：${signedOut}`);
    // A turn cut off by a limit also ends as if done. Its usage tells that from an answer about limits.
    const limit = !this.adapter && limitNotice(text);
    if (limit && !run.stopRequested && await this.atLimit(run)) throw new Error(limit);
    if (result?.stopReason !== 'end_turn' && !run.stopRequested) throw new Error(`${this.name} 本轮未完成，请检查连接或模型限制`);
  }

  async accountIs(state, run) {
    const svc = run.geminiService;
    return svc ? (await svc.check({ force: true, probe: true })).state === state : true;
  }

  async atLimit(run) {
    const usage = await this.manager.readPlan?.(run);
    return usedUp(usage, run.msg.modelUsed || run.msg.requested?.model).length > 0;
  }

  update(run, u) {
    if (run.finished) return;
    if (u.sessionUpdate === 'available_commands_update' && Array.isArray(u.availableCommands)) {
      run.geminiService?.noteCommands?.(u.availableCommands);
      return;
    }
    const text = u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' ? u.content.text : '';
    if (run.compact) {
      if (u.sessionUpdate === 'usage_update' && Number.isFinite(u.size) && u.size > 0) {
        if (run.compact.preTokens === null && Number.isFinite(u.used) && u.used > 0) run.compact.preTokens = Math.round(u.used);
        run.compact.maxTokens ||= Math.round(u.size);
      }
      run.compact.summary += text;
      return;
    }
    if (!this.adapter && u.sessionUpdate === 'usage_update' && Number.isFinite(u.size) && u.size > 0) {
      const totalTokens = Math.round(Number(u.used) || 0);
      const maxTokens = Math.round(Number(u.size));
      run.msg.geminiContext = { totalTokens, maxTokens };
      run.emitMeter ||= createMeterEmitter((ev) => this.manager.emit(run, ev));
      run.emitMeter(buildContextMeter({
        state: 'ready', provider: 'gemini', model: run.msg.modelUsed || run.msg.requested?.model || null,
        usedTokens: totalTokens, maxTokens, canCompact: false, live: true, precision: 'stream',
      }));
    }
    if (text) run.translator.appendText(text);
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.updateTool(run, u);
  }

  updateTool(run, u) {
    const norm = normalizeAcpTool(u);
    let index = run.toolIndex.get(u.toolCallId);
    if (index === undefined) {
      index = run.translator.pushPart({
        type: 'tool', id: u.toolCallId, name: norm.name, summary: norm.summary,
        ...(norm.detail ? { detail: norm.detail } : {}), state: 'running', at: new Date().toISOString(),
      });
      run.toolIndex.set(u.toolCallId, index);
    }
    const part = run.msg.parts[index];
    if (norm.name && (part.name === 'Tool' || norm.name.startsWith('mcp__') || ['Bash', 'Read', 'Edit', 'Grep', 'WebFetch'].includes(norm.name))) {
      part.name = norm.name;
    }
    if (norm.summary) part.summary = norm.summary;
    if (norm.detail && !part.detail) part.detail = norm.detail;
    noteAcpTool(this.manager.turnFiles, run, u, part.name);
    const nextState = u.status === 'completed' ? 'done' : u.status === 'failed' ? 'error' : 'running';
    if (part.state === 'running' || nextState !== 'running') part.state = nextState;
    if (u.content) {
      const out = acpToolOutput(u.content);
      if (out) part.output = out;
    }
    run.translator.updatePart(index);
  }

  /* ---------- the owner's answers ---------- */

  requestPermission(run, method, params, requestId) {
    if (method !== 'session/request_permission' || run.compact || run.stopRequested || run.terminated) return { outcome: { outcome: 'cancelled' } };
    const options = params.options || [];
    const allowOpt = options.find((x) => x.kind === 'allow_once');
    const call = params.toolCall || {};
    const norm = normalizeAcpTool(call);
    const autoKey = norm.name || call.kind || call.title || 'tool';
    const safeTask = (this.adapter ? isRunReport : isSafeTaskTool)(norm.name) && (!call.kind || call.kind === 'other')
      && !call.rawInput?.command && !call.rawInput?.CommandLine;
    const paths = filesOfCall(call, norm.name);
    if (allowOpt && (safeTask || run.autoAllow.has(autoKey))) {
      return run.held.after(requestId, paths, { outcome: { outcome: 'selected', optionId: allowOpt.optionId } });
    }
    return new Promise((resolve) => {
      const id = randomUUID();
      const index = run.translator.pushPart({
        type: 'approval', id, tool: norm.name, summary: norm.summary || call.title || '',
        detail: norm.detail || clipStr(safeAcpJson(call), 12000), state: 'pending', canAllowForRun: Boolean(allowOpt),
      });
      this.hold(run, id, { index, options, autoKey, requestId, paths }, (answer) => resolve(run.held.after(requestId, paths, answer)));
    });
  }

  /** An answer from before a restart. */
  giveHeld(run, requestId, answer) { Promise.resolve(answer).then((result) => run.client.answer(requestId, result)); }

  /** Waits for the owner's answer, for a limited time. */
  hold(run, id, approval, resolve) {
    const timer = setTimeout(() => this.resolveApproval(run, id, 'expired'), this.manager.cfg.approvalTimeoutMs);
    run.approvals.set(id, { ...approval, resolve, timer });
    this.manager.onApprovalChange?.(run, id, run.msg.parts[approval.index]);
  }

  resolveApproval(run, id, decision) {
    const a = run.approvals.get(id);
    if (!a) return false;
    run.approvals.delete(id); clearTimeout(a.timer);
    run.watchdog?.touch();
    if (decision === 'expired') {
      run.msg.parts[a.index].state = 'expired';
      run.translator.updatePart(a.index);
      a.resolve({ outcome: { outcome: 'cancelled' } });
      this.manager.onApprovalChange?.(run, id, run.msg.parts[a.index]);
      return true;
    }
    const allow = decision === 'allow' || decision === 'allow_run';
    if (decision === 'allow_run' && a.autoKey) run.autoAllow.add(a.autoKey);
    const option = a.options.find((x) => x.kind === (allow ? 'allow_once' : 'reject_once'));
    run.msg.parts[a.index].state = allow && option ? (decision === 'allow_run' ? 'allowed_run' : 'allowed') : 'denied';
    run.translator.updatePart(a.index);
    a.resolve({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
    this.manager.onApprovalChange?.(run, id, run.msg.parts[a.index]);
    if (!run.approvals.size && run.queued.length && this.canLiveSteer(run)) this.flushNextSteer(run);
    return true;
  }

  followup(run, entry, content) {
    if (run.finished || run.stopRequested || run.terminated || run.steering) return false;
    const prompt = acpContent(content);
    if (this.adapter && !run.images && prompt.some((c) => c.type === 'image')) return false;
    if (this.canLiveSteer(run)) {
      this.steerAcp(run, entry, prompt);
      return true;
    }
    run.queued.push({ entry, prompt });
    run.msg.queued = [...(run.msg.queued || []), entry];
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
    return true;
  }

  drainQueued(run) {
    run.steering = true;
    run.pendingSteer = null;
    const items = run.queued.splice(0).map((x) => x.entry);
    const rest = (run.msg.queued || []).filter((q) => !items.some((i) => i.id === q.id));
    const all = [...items, ...rest];
    run.msg.queued = [];
    this.manager.emit(run, { type: 'meta', queued: [] });
    return all;
  }

  withdrawQueued(run, id) {
    if (run.pendingSteer?.entry?.id === id) return false;
    const idx = run.queued.findIndex((x) => x.entry.id === id);
    if (idx >= 0) {
      const [{ entry }] = run.queued.splice(idx, 1);
      run.msg.queued = (run.msg.queued || []).filter((q) => q.id !== id);
      this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
      return entry;
    }
    const existing = (run.msg.queued || []).find((q) => q.id === id);
    if (!existing) return null;
    return false;
  }

  cancel(run) {
    run.terminated = true;
    if (run.sessionId) run.client?.notify('session/cancel', { sessionId: run.sessionId });
    run.client?.close();
    run.killTimers.push(setTimeout(() => killProcessTree(run.child, 'SIGKILL'), this.manager.cfg.stopGraceMs * 2));
  }
}
