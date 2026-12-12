import { randomUUID } from 'node:crypto';
import { AcpClient } from './acp-client.js';
import { buildContextMeter, createMeterEmitter, extractGeminiContext } from './context-meter.js';
import { pathTo } from './store.js';
import {
  VERIFICATION_ERROR, VERIFICATION_REQUIRED, acpContent, acpToolOutput, clipStr, geminiSessionPlan,
  historyText, normalizeAcpTool, resolveGeminiMode, resolveGeminiSelection, safeAcpJson,
} from './gemini-protocol.js';
import { killProcessTree } from './proc.js';
import { throughTunnel } from './run-link.js';
import { followOutput, startCheckpoint } from './run-recovery.js';
import { carryOver } from './handoff.js';

const MODEL_NOT_FOUND = /\b404\b|model.*not found|unsupported model|unknown model/i;
const COMPACT_PROMPT = '请将以上对话历史整理为一份精炼、信息无损的中文上下文交接摘要（保留目标、已确定结论、关键文件与代码改动、待办事项，禁止调用任何工具），供后续对话直接续接。';

/** Replies by Antigravity (or the Gemini CLI); part of RunManager. */
export class GeminiRunner {
  constructor(manager) { this.manager = manager; this.name = 'Antigravity'; this.key = 'gemini'; }

  start(conv, message, content, opts = {}) {
    const m = this.manager;
    if (m.shuttingDown) throw new Error('服务正在重启');
    const prompt = acpContent(content);
    const remote = opts.remote || null;
    message.provider = 'gemini';
    if (opts.account && !remote) message.account = opts.account;
    if (remote) message.machine = remote.host;
    const run = this.newRun({ id: opts.runId || randomUUID(), conv, msg: message, cwd: remote ? remote.cwd : opts.cwd || m.cfg.claudeCwd, remote });
    run.geminiService = (remote ? remote.service : opts.geminiService) || m.catalog?.gemini || null;
    this.follow(run, this.execute(run, prompt, opts));
    return run;
  }

  newRun(base) {
    return Object.assign(this.manager.newRun(base), {
      backend: this, queued: [], toolIndex: new Map(), autoAllow: new Set(), compact: null, geminiService: null,
    });
  }

  /** Sees a reply through to its end, however that comes. */
  follow(run, work) {
    work.catch((err) => {
      if (run.detached) return;
      if (VERIFICATION_REQUIRED.test(err.message)) run.geminiService?.noteFailure(err).catch(() => {});
      if (MODEL_NOT_FOUND.test(err.message) && run.attemptedModelId) run.geminiService?.noteModelNotFound(run.attemptedModelId);
      if (!run.finished) {
        run.translator.result = { subtype: 'error', is_error: true, result: err.message };
        this.manager.finish(run, 1);
      }
    }).finally(() => { if (!run.detached) run.client?.close(); });
  }

  connect(run, opts) {
    const m = this.manager;
    // On another computer: its `agy`, started through the run host there (remote-runtimes.js).
    const cfg = run.remote ? { ...m.cfg, geminiBin: 'agy', geminiPrefixArgs: [], geminiSpawn: run.remote.spawn, geminiExplain: run.remote.explain } : m.cfg;
    const client = new AcpClient(cfg, {
      cwd: run.cwd, runId: run.id, ...opts,
      start: !run.remote && m.localHost && ((bin, args, o) => m.localHost.spawn(bin, args, { ...o, id: run.id, autoAck: false })),
      onBytes: followOutput(m, run),
      onUpdate: (u) => this.update(run, u),
      onRequest: (method, params, id) => this.requestPermission(run, method, params, id),
    });
    run.client = client;
    run.child = client.child;
    m.watchLink(run);
    client.child.on('close', (code) => { if (!run.finished) { run.stderr = client.stderr; m.finish(run, code || 1); } });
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
    const plan = geminiSessionPlan(run.conv, currentUser?.parentId, run.cwd, run.remote ? null : opts.account || null, run.remote?.host || null);
    const guide = m.handoff(opts.permissionMode || 'manual', run.cwd, opts.project, 'gemini', run.remote);
    const session = await client.open({
      resumeSessionId: plan.mode === 'resume' ? plan.sessionId : null,
      systemAppend: guide,
    });
    if (run.stopRequested || run.terminated) return m.finish(run, 0);

    run.sessionId = session.sessionId;
    run.msg.geminiSessionId = session.sessionId;
    run.msg.geminiPersistent = true;
    run.msg.cwd = run.cwd;
    if (client.resumeFallback) run.msg.resumeFallback = true;
    run.conv.tips = { ...(run.conv.tips || {}), [`gemini:${session.sessionId}`]: run.msg.id };

    if (opts.model) await this.selectModel(run, session, opts);
    const mode = resolveGeminiMode(session, opts.permissionMode);
    if (mode) await client.request('session/set_mode', { sessionId: run.sessionId, modeId: mode });

    const lead = client.systemAppended ? '' : `${guide}\n\n`;
    const carried = client.resumed ? null : await carryOver(run.conv, currentUser?.parentId, {
      uploads: m.uploads, header: `${lead}以下是当前分支的可见历史（跨服务切换时作为上下文）：`,
      to: { provider: 'gemini', account: opts.account || null }, toName: this.name,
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
    return this.begin(run, [{ type: 'text', text: `${history}\n\n${COMPACT_PROMPT}` }]);
  }

  async selectModel(run, session, opts) {
    const { catalog } = this.manager;
    const catKey = run.remote ? `gemini@${run.remote.host}` : opts.account ? `gemini:${opts.account}` : 'gemini';
    const resolved = resolveGeminiSelection(catalog?.modelsFor(catKey), session.models?.availableModels, opts.model, opts.effort);
    run.attemptedModelId = resolved.modelId;
    await run.client.request('session/set_model', { sessionId: session.sessionId, modelId: resolved.modelId });
    run.translator.noteModel(resolved.model);
  }

  /** The first turn is on its way: from here on the reply outlives a restart of this server. */
  begin(run, prompt) {
    const turn = run.client.prompt(run.sessionId, prompt);
    startCheckpoint(this.manager, run);
    return this.turns(run, turn);
  }

  /** From a turn under way to the end of the reply. */
  async turns(run, turn) {
    const m = this.manager;
    const { client } = run;
    for (;;) {
      const result = await turn;
      if (run.detached) return undefined;
      // A restart that comes right here sees this result again; it must not count twice.
      if (!run.compact && !client.promptEnd.counted) {
        client.promptEnd.counted = true;
        this.recordPromptUsage(run, result);
      }
      await this.checkResult(run, result, run.compact?.summary);
      if (run.detached) return undefined;
      if (run.compact || !run.queued.length || run.stopRequested || run.terminated || run.steering) break;
      const { entry, prompt } = run.queued.shift();
      run.msg.queued = (run.msg.queued || []).filter((x) => x.id !== entry.id);
      run.translator.pushPart({ type: 'followup', ...entry });
      m.emit(run, { type: 'meta', queued: run.msg.queued });
      turn = client.prompt(run.sessionId, prompt);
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
      client: run.client.state(), sessionId: run.sessionId, queued: run.queued, toolIndex: [...run.toolIndex], autoAllow: [...run.autoAllow],
      compact: run.compact, attemptedModelId: run.attemptedModelId,
      approvals: [...run.approvals].map(([id, { index, options, autoKey, requestId }]) => ({ id, index, options, autoKey, requestId })),
    };
  }

  rejoin(run, state, child, { service = null } = {}) {
    Object.assign(run, {
      sessionId: state.sessionId, queued: state.queued, toolIndex: new Map(state.toolIndex), autoAllow: new Set(state.autoAllow),
      compact: state.compact, attemptedModelId: state.attemptedModelId, geminiService: service,
    });
    const client = this.connect(run, { child });
    for (const { id, ...a } of state.approvals) this.hold(run, id, a, (result) => client.answer(a.requestId, result));
    this.follow(run, this.turns(run, client.rejoin(state.client)));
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
    if (VERIFICATION_REQUIRED.test(text) && await this.accountBlocked(run)) throw new Error(VERIFICATION_ERROR);
    if (result.stopReason !== 'end_turn' && !run.stopRequested) throw new Error(`Antigravity 本轮未完成：${result.stopReason}`);
  }

  async accountBlocked(run) {
    const svc = run.geminiService;
    return svc ? (await svc.check({ force: true, probe: true })).state === 'verification_required' : true;
  }

  update(run, u) {
    if (run.finished) return;
    const text = u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' ? u.content.text : '';
    if (run.compact) {
      if (u.sessionUpdate === 'usage_update' && Number.isFinite(u.size) && u.size > 0) {
        if (run.compact.preTokens === null && Number.isFinite(u.used) && u.used > 0) run.compact.preTokens = Math.round(u.used);
        run.compact.maxTokens ||= Math.round(u.size);
      }
      run.compact.summary += text;
      return;
    }
    if (u.sessionUpdate === 'usage_update' && Number.isFinite(u.size) && u.size > 0) {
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
    if (allowOpt && run.autoAllow.has(autoKey)) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    }
    return new Promise((resolve) => {
      const id = randomUUID();
      const index = run.translator.pushPart({
        type: 'approval', id, tool: norm.name, summary: norm.summary || call.title || '',
        detail: norm.detail || clipStr(safeAcpJson(call), 12000), state: 'pending', canAllowForRun: Boolean(allowOpt),
      });
      this.hold(run, id, { index, options, autoKey, requestId }, resolve);
    });
  }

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
    return true;
  }

  followup(run, entry, content) {
    if (run.finished || run.stopRequested || run.terminated || run.steering) return false;
    run.queued.push({ entry, prompt: acpContent(content) });
    run.msg.queued = [...(run.msg.queued || []), entry];
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
    return true;
  }

  drainQueued(run) {
    run.steering = true;
    const items = run.queued.splice(0).map((x) => x.entry);
    const rest = (run.msg.queued || []).filter((q) => !items.some((i) => i.id === q.id));
    const all = [...items, ...rest];
    run.msg.queued = [];
    this.manager.emit(run, { type: 'meta', queued: [] });
    return all;
  }

  withdrawQueued(run, id) {
    const idx = run.queued.findIndex((x) => x.entry.id === id);
    if (idx < 0) return null;
    const [{ entry }] = run.queued.splice(idx, 1);
    run.msg.queued = (run.msg.queued || []).filter((q) => q.id !== id);
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
    return entry;
  }

  cancel(run) {
    run.terminated = true;
    if (run.sessionId) run.client?.notify('session/cancel', { sessionId: run.sessionId });
    run.client?.close();
    run.killTimers.push(setTimeout(() => killProcessTree(run.child, 'SIGKILL'), this.manager.cfg.stopGraceMs * 2));
  }
}
