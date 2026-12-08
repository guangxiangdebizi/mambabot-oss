import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { StreamTranslator } from './stream.js';
import { pathTo } from './store.js';

const VERIFICATION_REQUIRED = /VALIDATION_REQUIRED|Verification Required|Verify your account|真人验证|设备验证/i;
const VERIFICATION_ERROR = 'Google 账号验证未放行（VALIDATION_REQUIRED）';
const VERIFICATION_STATUS = `${VERIFICATION_ERROR}，当前无法调用。网页登录或扫码成功不代表服务资格校验通过，请勿反复扫码。Gemini 网页可单独使用。`;

// OAuth stays in Google's CLI; this adapter uses its ACP stdio protocol.
export class AcpClient {
  constructor(cfg, { cwd = cfg.claudeCwd, servers = [], bypass = false, onUpdate = () => {}, onRequest = null } = {}) {
    this.pending = new Map();
    this.serial = 0;
    this.stderr = '';
    this.onUpdate = onUpdate;
    this.onRequest = onRequest;
    const env = { ...process.env, NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1' };
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA']) delete env[key];
    const args = [...(cfg.geminiPrefixArgs || []), 'acp', '--gemini-dir', cfg.geminiDir, '--disable-telemetry', '--process-per-session'];
    if (bypass) args.push('--dangerously-skip-permissions');
    this.child = spawn(cfg.geminiBin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (s) => { this.stderr = (this.stderr + s).slice(-4000); });
    this.child.on('error', (err) => this.fail(err));
    this.child.on('close', () => this.fail(new Error('Gemini CLI 连接已关闭')));
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (s) => {
      buffer += s;
      if (buffer.length > 16 * 1024 * 1024) { this.fail(new Error('Gemini 协议消息过大')); this.close(); return; }
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.method) {
          if (m.id !== undefined) {
            Promise.resolve(this.onRequest?.(m.method, m.params)).then(
              (result) => this.write({ jsonrpc: '2.0', id: m.id, result: result ?? { outcome: { outcome: 'cancelled' } } }),
              () => this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Unsupported client request' } }),
            );
          } else if (m.method === 'session/update') this.onUpdate(m.params?.update || {});
        } else {
          const p = this.pending.get(m.id);
          if (!p) continue;
          this.pending.delete(m.id); clearTimeout(p.timer);
          if (m.error) p.reject(new Error(m.error.message || 'Gemini ACP 请求失败'));
          else p.resolve(m.result);
        }
      }
    });
    this.cwd = cwd;
    this.servers = servers;
  }

  write(m) { if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(m)}\n`); }
  request(method, params, timeout = 60000) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id); reject(new Error(`Gemini ${method} 超时`));
      }, timeout) : null;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) { this.write({ jsonrpc: '2.0', method, params }); }
  fail(err) {
    this.failure ||= err;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }
  close() { this.child.stdin.end(); this.child.kill('SIGTERM'); }
  async open() {
    this.info = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'mambabot', version: '0.6.0' } });
    this.session = await this.request('session/new', { cwd: this.cwd, mcpServers: this.servers });
    return this.session;
  }
}

const isGemini = (id) => id.startsWith('gemini-');
// Antigravity serves several vendors' models under one Google AI plan (AI Ultra adds Claude and GPT),
// so every model the account offers is listed, Gemini first so the default stays on Google's own models.
const VENDORS = [[/^claude-/, 'Anthropic'], [/^(gpt-|o\d)/, 'OpenAI']];
export function geminiModels(session) {
  const list = (session.models?.availableModels || []).filter((m) => m.modelId).map((m) => {
    const vendor = VENDORS.find(([re]) => re.test(m.modelId))?.[1];
    return { value: m.modelId, resolvedModel: m.modelId, displayName: m.name || m.modelId,
      description: vendor ? `${vendor} · 经 Antigravity（Google AI 套餐额度）` : 'Google AI · Antigravity CLI', efforts: [] };
  });
  return [...list.filter((m) => isGemini(m.value)), ...list.filter((m) => !isGemini(m.value))];
}

export function historyText(conv, parentId) {
  return pathTo(conv, parentId).map((m) => {
    const text = (m.parts || []).filter((p) => p.type === 'text' || p.type === 'followup').map((p) => p.text || '').join('\n');
    const files = (m.attachments || []).map((f) => f.name).join(', ');
    return `${m.role}: ${text}${files ? `\n附件：${files}` : ''}`;
  }).join('\n\n');
}

export function acpContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map((p) => {
    if (p.type === 'text') return { type: 'text', text: p.text };
    if (p.type === 'image' && p.source?.type === 'base64') return { type: 'image', data: p.source.data, mimeType: p.source.media_type };
    throw new Error('Gemini 暂不支持这个附件格式，请改用文本或图片');
  });
}

export class GeminiService {
  constructor(cfg) {
    this.cfg = cfg;
    this.models = [];
    this.statePath = join(cfg.configDir, 'gemini-state.json');
    this.availability = { state: 'unknown', message: '尚未检查服务器连接', checkedAt: null };
    this.detectedEmail = '';
    this.tier = '';
  }
  // The CLI's own login is the source of truth; the env labels are only a fallback.
  get email() { return this.detectedEmail || this.cfg.geminiEmail || ''; }
  get plan() { return this.tier || this.cfg.geminiPlan || ''; }
  async readAccount() {
    if (!this.cfg.geminiDir) return;
    const saved = await readJson(join(this.cfg.geminiDir, 'antigravity-cli', 'antigravity-oauth-token'), null).catch(() => null);
    const email = saved?.id_token_email;
    this.detectedEmail = typeof email === 'string' && email.includes('@') ? email : '';
  }
  noteSession(session) {
    const tier = session?._meta?.antigravity?.tier?.name;
    if (typeof tier === 'string' && tier) this.tier = tier;
  }
  async load() {
    await this.readAccount();
    const saved = await readJson(this.statePath, null);
    if (saved && ['ready', 'verification_required', 'error'].includes(saved.state)) {
      if (saved.state === 'verification_required') this.availability = { ...saved, message: VERIFICATION_STATUS };
      else this.availability = saved.state === 'ready' && Date.now() - Date.parse(saved.checkedAt || '') > 300000
        ? { ...this.availability, checkedAt: saved.checkedAt } : saved;
    }
  }
  async setAvailability(state, message) {
    this.availability = { state, message, checkedAt: new Date().toISOString() };
    await writeJsonAtomic(this.statePath, this.availability);
    return this.availability;
  }
  noteFailure(err) {
    return VERIFICATION_REQUIRED.test(err.message)
      ? this.setAvailability('verification_required', VERIFICATION_STATUS)
      : this.setAvailability('error', 'Gemini 服务器连接未通过检查');
  }
  check() {
    if (this.checking) return this.checking;
    if (Date.now() - Date.parse(this.availability.checkedAt || '') < 60000) return Promise.resolve(this.availability);
    this.checking = (async () => {
      let text = '';
      const client = new AcpClient(this.cfg, { onUpdate: (u) => {
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text;
      } });
      try {
        await client.open();
        this.noteSession(client.session);
        await this.readAccount();
        // The connection check spends a Gemini call, never the plan's Claude/GPT allowance.
        const models = geminiModels(client.session).filter((m) => isGemini(m.value));
        const model = models.find((m) => m.value === client.session.models?.currentModelId) || models[0];
        if (!model) throw new Error('Google 没有返回 Gemini 模型');
        await client.request('session/set_model', { sessionId: client.session.sessionId, modelId: model.value });
        const result = await client.request('session/prompt', { sessionId: client.session.sessionId,
          prompt: [{ type: 'text', text: 'Reply with exactly MAMBABOT_READY. Do not use tools.' }] }, 60000);
        if (VERIFICATION_REQUIRED.test(text)) throw new Error(VERIFICATION_ERROR);
        if (result.stopReason !== 'end_turn' || text.trim() !== 'MAMBABOT_READY') throw new Error('Gemini 未返回连接检查结果');
        return await this.setAvailability('ready', '服务器连接检查通过');
      } catch (err) { return await this.noteFailure(err); }
      finally { client.close(); }
    })().finally(() => { this.checking = null; });
    return this.checking;
  }
  refresh() {
    if (this.probing) return this.probing;
    this.probing = (async () => {
      const client = new AcpClient(this.cfg);
      try {
        const session = await client.open();
        this.noteSession(session);
        await this.readAccount();
        const models = geminiModels(session);
        if (!models.length) throw new Error('Google 没有返回可用的 Gemini 模型');
        this.models = models;
        this.defaultModel = models.find((m) => m.value === session.models.currentModelId && isGemini(m.value))?.value || models[0].value;
        this.version = client.info.agentInfo?.version;
        this.fetchedAt = new Date().toISOString();
      } finally { client.close(); }
    })().finally(() => { this.probing = null; });
    return this.probing;
  }
  async get({ force = false } = {}) {
    if (force || !this.fetchedAt) await this.refresh();
    return { account: { email: this.email || null, plan: this.plan || null, provider: 'Google · Antigravity' },
      version: `Antigravity CLI ${this.version || ''}`, usage: { available: false, limits: [] }, fetchedAt: this.fetchedAt };
  }
}

export class GeminiRunner {
  constructor(manager) { this.manager = manager; }
  start(conv, message, content, opts = {}) {
    const m = this.manager;
    if (m.shuttingDown) throw new Error('服务正在重启');
    const prompt = acpContent(content);
    const run = { id: opts.runId || randomUUID(), conv, msg: message, cwd: opts.cwd || m.cfg.claudeCwd,
      seq: 0, events: [], listeners: new Set(), approvals: new Map(), killTimers: [], stderr: '',
      stopRequested: false, finished: false, backend: this, queued: [], toolIndex: new Map() };
    message.provider = 'gemini';
    run.translator = new StreamTranslator(message, (ev) => m.emit(run, ev));
    m.active.set(conv.id, run); m.recent.delete(conv.id);
    this.execute(run, prompt, opts).catch((err) => {
      if (VERIFICATION_REQUIRED.test(err.message)) m.catalog?.gemini?.noteFailure(err).catch(() => {});
      if (!run.finished) {
        run.translator.result = { subtype: 'error', is_error: true, result: err.message };
        m.finish(run, 1);
      }
    }).finally(() => run.client?.close());
    return run;
  }
  async execute(run, content, opts) {
    const m = this.manager;
    const client = new AcpClient(m.cfg, {
      cwd: run.cwd, servers: opts.mcpServers || [], bypass: opts.permissionMode === 'bypassPermissions',
      onUpdate: (u) => this.update(run, u), onRequest: (method, p) => this.requestPermission(run, method, p),
    });
    run.client = client; run.child = client.child;
    client.child.on('close', () => { if (!run.finished) { run.stderr = client.stderr; m.finish(run, 1); } });
    const session = await client.open();
    if (run.stopRequested || run.terminated) return m.finish(run, 0);
    run.sessionId = session.sessionId;
    run.msg.geminiSessionId = session.sessionId;
    const model = opts.model;
    if (model) {
      if (!(session.models?.availableModels || []).some((x) => x.modelId === model)) throw new Error('当前 Google 账号不支持所选模型');
      await client.request('session/set_model', { sessionId: run.sessionId, modelId: model });
      run.translator.noteModel(model);
    }
    const mode = { manual: 'default', acceptEdits: 'accept-edits', auto: 'auto' }[opts.permissionMode];
    if (mode) await client.request('session/set_mode', { sessionId: run.sessionId, modeId: mode });
    const currentUser = run.conv.messages.find((x) => x.id === run.msg.parentId);
    const history = historyText(run.conv, currentUser?.parentId);
    if (history.length > 2 * 1024 * 1024) throw new Error('当前分支历史过长，请新建 Gemini 对话');
    const guide = m.handoff(opts.permissionMode || 'manual', run.cwd, opts.project, 'gemini');
    const first = [{ type: 'text', text: `${guide}\n\n以下是当前分支的可见历史（跨服务切换时作为上下文）：\n${history}\n\n当前消息：` }, ...content];
    let result = await client.request('session/prompt', { sessionId: run.sessionId, prompt: first }, 0);
    this.checkResult(run, result);
    while (run.queued.length && !run.stopRequested && !run.terminated) {
      const { entry, prompt } = run.queued.shift();
      run.msg.queued = (run.msg.queued || []).filter((x) => x.id !== entry.id);
      run.translator.pushPart({ type: 'followup', ...entry });
      m.emit(run, { type: 'meta', queued: run.msg.queued });
      result = await client.request('session/prompt', { sessionId: run.sessionId, prompt }, 0);
      this.checkResult(run, result);
    }
    run.translator.result = { subtype: 'success', is_error: false };
    m.finish(run, 0);
  }
  checkResult(run, result) {
    const text = run.msg.parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    if (VERIFICATION_REQUIRED.test(text)) throw new Error(VERIFICATION_ERROR);
    if (result.stopReason !== 'end_turn' && !run.stopRequested) throw new Error(`Gemini 本轮未完成：${result.stopReason}`);
  }
  update(run, u) {
    if (run.finished) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') run.translator.appendText(u.content.text);
    if (u.sessionUpdate === 'usage_update') run.msg.geminiContext = { totalTokens: u.used, maxTokens: u.size };
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      let index = run.toolIndex.get(u.toolCallId);
      if (index === undefined) {
        index = run.translator.pushPart({ type: 'tool', id: u.toolCallId, name: u.title || u.kind || 'Gemini tool', summary: u.title || '', state: 'running' });
        run.toolIndex.set(u.toolCallId, index);
      }
      const part = run.msg.parts[index];
      if (u.title) part.summary = u.title;
      part.state = u.status === 'completed' ? 'done' : u.status === 'failed' ? 'error' : 'running';
      if (u.content) part.output = JSON.stringify(u.content).slice(0, 16000);
      run.translator.updatePart(index);
    }
  }
  requestPermission(run, method, params) {
    if (method !== 'session/request_permission' || run.stopRequested || run.terminated) return { outcome: { outcome: 'cancelled' } };
    return new Promise((resolve) => {
      const id = randomUUID();
      const call = params.toolCall || {};
      const index = run.translator.pushPart({ type: 'approval', id, tool: call.title || call.kind || 'Gemini tool', summary: call.title || '',
        detail: JSON.stringify(call, null, 2).slice(0, 12000), state: 'pending', canAllowForRun: false });
      const timer = setTimeout(() => this.resolveApproval(run, id, 'expired'), this.manager.cfg.approvalTimeoutMs);
      run.approvals.set(id, { index, resolve, timer, options: params.options || [] });
    });
  }
  resolveApproval(run, id, decision) {
    const a = run.approvals.get(id);
    if (!a) return false;
    run.approvals.delete(id); clearTimeout(a.timer);
    const allow = decision === 'allow' || decision === 'allow_run';
    const option = a.options.find((x) => x.kind === (allow ? 'allow_once' : 'reject_once'));
    run.msg.parts[a.index].state = allow && option ? 'allowed' : 'denied';
    run.translator.updatePart(a.index);
    a.resolve({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
    return true;
  }
  followup(run, entry, content) {
    if (run.finished || run.stopRequested || run.terminated) return false;
    run.queued.push({ entry, prompt: acpContent(content) });
    run.msg.queued = [...(run.msg.queued || []), entry];
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
    return true;
  }
  cancel(run) {
    run.terminated = true;
    if (run.sessionId) run.client?.notify('session/cancel', { sessionId: run.sessionId });
    run.client?.close();
    run.killTimers.push(setTimeout(() => run.child?.kill('SIGKILL'), this.manager.cfg.stopGraceMs * 2));
  }
}
