import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { closeChildTree, killProcessTree, managedSpawnOptions } from './proc.js';
import { StreamTranslator } from './stream.js';
import {
  acpContent, acpToolOutput, buildGeminiEnv, clipStr, detectGeminiFlavor, ensureShadowHome,
  geminiContext, geminiModels, geminiSessionPlan, historyText, isGeminiModel, normalizeAcpTool,
  normalizeGeminiUsage, resolveGeminiMode, resolveGeminiSelection, safeAcpJson,
  splitGeminiModelId, usesGeminiEnvAuth,
} from './gemini-protocol.js';

export {
  acpContent, acpToolOutput, buildGeminiEnv, detectGeminiFlavor, geminiContext, geminiModels,
  geminiSessionPlan, historyText, normalizeAcpTool, normalizeGeminiUsage, resolveGeminiMode,
  resolveGeminiSelection, splitGeminiModelId, usesGeminiEnvAuth,
};

const VERIFICATION_REQUIRED = /VALIDATION_REQUIRED|Verification Required|Verify your account|真人验证|设备验证/i;
const MODEL_NOT_FOUND = /\b404\b|model.*not found|unsupported model|unknown model/i;
const VERIFICATION_ERROR = 'Google 账号验证未放行（VALIDATION_REQUIRED）';
const VERIFICATION_STATUS = `${VERIFICATION_ERROR}，当前无法调用。网页登录或扫码成功不代表服务资格校验通过，请勿反复扫码。Gemini 网页可单独使用。`;
const INITIAL_BLOCKED_VARIANTS = ['claude-opus-5-5-low'];
const BLOCKED_TTL_MS = 24 * 60 * 60 * 1000;
const USAGE_FRESH_MS = 60 * 1000;
const USAGE_FORCE_MIN_MS = 10 * 1000;
const USAGE_TIMEOUT_MS = 15 * 1000;

export class AcpClient {
  constructor(cfg, { cwd = cfg.claudeCwd, geminiDir = cfg.geminiDir, servers = [], bypass = false, onUpdate = () => {}, onRequest = null } = {}) {
    this.pending = new Map();
    this.serial = 0;
    this.stderr = '';
    this.onUpdate = onUpdate;
    this.onRequest = onRequest;
    const dir = geminiDir || cfg.geminiDir;
    const flavor = detectGeminiFlavor(cfg);
    const gcliHome = flavor === 'gemini-cli' && dir ? join(resolve(dir), '.gcli-home') : '';
    const env = buildGeminiEnv(cfg, gcliHome ? { HOME: gcliHome, USERPROFILE: gcliHome, GEMINI_CLI_HOME: resolve(dir) } : {});
    const args = flavor === 'gemini-cli'
      ? [...(cfg.geminiPrefixArgs || []), ...(cfg.geminiAcpArgs || ['--experimental-acp']), ...(bypass ? ['--yolo'] : [])]
      : [...(cfg.geminiPrefixArgs || []), 'acp', '--gemini-dir', dir, '--disable-telemetry', '--process-per-session', ...(bypass ? ['--dangerously-skip-permissions'] : [])];
    this.child = spawn(cfg.geminiBin, args, managedSpawnOptions({ cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }));
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (s) => { this.stderr = (this.stderr + s).slice(-4000); });
    this.child.on('error', (err) => this.fail(err));
    this.child.on('close', () => {
      this.exited = true;
      this.fail(new Error('Antigravity CLI 连接已关闭'));
    });
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (s) => {
      buffer += s;
      if (buffer.length > 16 * 1024 * 1024) { this.fail(new Error('Antigravity 协议消息过大')); this.close(); return; }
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
          if (m.error) p.reject(new Error(m.error.message || 'Antigravity ACP 请求失败'));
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
    return new Promise((resolveReq, reject) => {
      const id = ++this.serial;
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id); reject(new Error(`Antigravity ${method} 超时`));
      }, timeout) : null;
      this.pending.set(id, { resolve: resolveReq, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) { this.write({ jsonrpc: '2.0', method, params }); }
  fail(err) {
    this.failure ||= err;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    closeChildTree(this.child, { graceMs: 2500 });
  }

  async open({ resumeSessionId = null, forkSessionId = null, systemAppend = '' } = {}) {
    this.info = await this.request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'mambabot', version: '0.9.0' },
    });
    const caps = this.info?.agentCapabilities || {};
    const canAppend = Boolean(caps._meta?.antigravity?.systemPrompt?.append);
    const canResume = Boolean(caps.sessionCapabilities?.resume || caps.loadSession);
    const canFork = Boolean(caps.sessionCapabilities?.fork);
    const base = {
      cwd: this.cwd, mcpServers: this.servers,
      ...(canAppend && systemAppend ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } } : {}),
    };
    this.systemAppended = Boolean(canAppend && systemAppend);
    this.resumed = false;
    this.forked = false;
    if (resumeSessionId && canResume) {
      try {
        this.session = await this.request('session/resume', { ...base, sessionId: resumeSessionId });
        this.resumed = true;
        return this.session;
      } catch (err) {
        if (this.exited || this.failure) throw err;
        this.resumeFallback = true;
      }
    }
    if (forkSessionId && canFork) {
      try {
        this.session = await this.request('session/fork', { ...base, sessionId: forkSessionId });
        this.forked = true;
        return this.session;
      } catch (err) {
        if (this.exited || this.failure) throw err;
      }
    }
    this.session = await this.request('session/new', base);
    return this.session;
  }
}

export class GeminiService {
  constructor(cfg, { dir = cfg.geminiDir, accountId = null } = {}) {
    this.cfg = cfg;
    this.dir = dir;
    this.accountId = accountId;
    this.flavor = detectGeminiFlavor(cfg);
    this.models = [];
    this.defaultEffort = null;
    const suffix = accountId ? `-${createHash('sha1').update(String(accountId)).digest('hex').slice(0, 10)}` : '';
    this.statePath = join(cfg.configDir, `gemini-state${suffix}.json`);
    this.availability = { state: 'unknown', message: '尚未检查服务器连接', checkedAt: null };
    this.authState = 'unknown';
    this.detectedEmail = '';
    this.tier = '';
    this.blocked = new Map(INITIAL_BLOCKED_VARIANTS.map((id) => [id, { at: Date.now() }]));
    this.usageData = { available: false, limits: [], extraUsage: { enabled: false, utilization: null }, resets: null };
    this.usageAt = 0;
    this.usageProbing = null;
  }

  get email() { return this.detectedEmail || (!this.accountId ? this.cfg.geminiEmail : '') || ''; }
  get plan() { return this.tier || (!this.accountId ? this.cfg.geminiPlan : '') || ''; }

  blockedSet() {
    const now = Date.now();
    const out = new Set();
    for (const [id, rec] of this.blocked) {
      if (now - rec.at > BLOCKED_TTL_MS) this.blocked.delete(id);
      else out.add(id);
    }
    return out;
  }

  noteModelNotFound(modelId) {
    if (modelId) this.blocked.set(modelId, { at: Date.now() });
  }

  async readAccount() {
    const envAuth = usesGeminiEnvAuth(this.cfg, this.flavor);
    if (!this.dir) {
      this.authState = envAuth ? 'ready' : 'logged_out';
      return;
    }
    const agyTok = await readJson(join(this.dir, 'antigravity-cli', 'antigravity-oauth-token'), null).catch(() => null);
    const gcliAccts = !agyTok ? await readJson(join(this.dir, 'google_accounts.json'), null).catch(() => null) : null;
    const gcliCreds = !agyTok && !gcliAccts ? await readJson(join(this.dir, 'oauth_creds.json'), null).catch(() => null) : null;
    const email = agyTok?.id_token_email || gcliAccts?.active || '';
    this.detectedEmail = typeof email === 'string' && email.includes('@') ? email : '';
    const hasOauth = Boolean(agyTok?.access_token || agyTok?.refresh_token || this.detectedEmail || gcliCreds?.refresh_token || gcliCreds?.access_token);
    this.authState = hasOauth || envAuth ? 'ready' : 'logged_out';
    if (envAuth && !this.tier) {
      const vertex = /^(1|true)$/i.test(String(process.env.GOOGLE_GENAI_USE_VERTEXAI || '')) || this.cfg.geminiAuth === 'vertex';
      this.tier = vertex ? 'Vertex AI' : 'Gemini API Key';
    }
  }

  noteSession(session) {
    const tier = session?._meta?.antigravity?.tier?.name;
    if (typeof tier === 'string' && tier) this.tier = tier;
  }

  async load() {
    if (this.flavor === 'gemini-cli' && this.dir) await ensureShadowHome(this.dir, '.gcli-home').catch(() => {});
    await this.readAccount();
    const saved = await readJson(this.statePath, null);
    if (saved && ['ready', 'verification_required', 'error'].includes(saved.state)) {
      this.availability = saved.state === 'verification_required' ? { ...saved, message: VERIFICATION_STATUS } : saved;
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
      : this.setAvailability('error', 'Antigravity 服务器连接未通过检查');
  }

  check({ force = false } = {}) {
    if (this.checking) return this.checking;
    if (!force && Date.now() - Date.parse(this.availability.checkedAt || '') < 60000) return Promise.resolve(this.availability);
    this.checking = (async () => {
      let text = '';
      const client = new AcpClient(this.cfg, { geminiDir: this.dir, onUpdate: (u) => {
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text;
      } });
      try {
        await client.open();
        this.noteSession(client.session);
        await this.readAccount();
        const avail = (client.session.models?.availableModels || []).filter((m) => isGeminiModel(m.modelId));
        const current = avail.find((m) => m.modelId === client.session.models?.currentModelId) || avail[0];
        if (!current) throw new Error('Google 没有返回 Gemini 模型');
        await client.request('session/set_model', { sessionId: client.session.sessionId, modelId: current.modelId });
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
      const client = new AcpClient(this.cfg, { geminiDir: this.dir });
      try {
        const session = await client.open();
        this.noteSession(session);
        await this.readAccount();
        const nextVersion = client.info?.agentInfo?.version;
        if (nextVersion && this.version && nextVersion !== this.version) {
          this.blocked = new Map(INITIAL_BLOCKED_VARIANTS.map((id) => [id, { at: Date.now() }]));
        }
        this.version = nextVersion;
        const models = geminiModels(session, { blocked: this.blockedSet() });
        if (!models.length) throw new Error('Google 没有返回可用的 Gemini 模型');
        this.models = models;
        const curSp = splitGeminiModelId(session.models?.currentModelId || '');
        const def = models.find((m) => (m.value === session.models?.currentModelId || m.value === curSp.base) && isGeminiModel(m.value)) || models[0];
        this.defaultModel = def.value;
        this.defaultEffort = def.defaultEffort || null;
        this.fetchedAt = new Date().toISOString();
      } finally { client.close(); }
    })().finally(() => { this.probing = null; });
    return this.probing;
  }

  probeUsage({ force = false } = {}) {
    if (!this.cfg.geminiBin || !this.dir || this.flavor === 'gemini-cli' || usesGeminiEnvAuth(this.cfg, this.flavor)) {
      return Promise.resolve(this.usageData);
    }
    const age = this.usageAt ? Date.now() - this.usageAt : Infinity;
    if (age < (force ? USAGE_FORCE_MIN_MS : USAGE_FRESH_MS)) return Promise.resolve(this.usageData);
    if (this.usageProbing) return this.usageProbing;
    this.usageProbing = (async () => {
      const { home, xdgConfig, xdgCache } = await ensureShadowHome(this.dir);
      const env = buildGeminiEnv(this.cfg, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdgConfig, XDG_CACHE_HOME: xdgCache });
      const args = [...(this.cfg.geminiPrefixArgs || []), 'usage', '--json'];
      const stdout = await new Promise((resolveOut) => {
        let child;
        try {
          child = spawn(this.cfg.geminiBin, args, { cwd: this.cfg.claudeCwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
        } catch {
          resolveOut('');
          return;
        }
        let out = '';
        let done = false;
        const finish = () => { if (!done) { done = true; clearTimeout(timer); resolveOut(out); } };
        const timer = setTimeout(() => { child.kill('SIGKILL'); finish(); }, USAGE_TIMEOUT_MS);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c) => { if (out.length < 262144) out += c; });
        child.on('error', finish);
        child.on('close', finish);
      });
      const parsed = normalizeGeminiUsage(stdout, this.plan || null);
      if (parsed.available) {
        this.usageData = parsed;
        this.usageAt = Date.now();
      }
      return this.usageData;
    })().catch(() => this.usageData).finally(() => { this.usageProbing = null; });
    return this.usageProbing;
  }

  async get({ force = false } = {}) {
    const jobs = [this.probeUsage({ force })];
    if (force || !this.fetchedAt) jobs.unshift(this.refresh());
    else jobs.unshift(this.readAccount());
    await Promise.all(jobs);
    const cliLabel = this.flavor === 'gemini-cli' ? 'Gemini CLI' : 'Antigravity CLI';
    return {
      account: { email: this.email || null, plan: this.plan || null, provider: this.flavor === 'gemini-cli' ? 'Google · Gemini CLI' : 'Google · Antigravity' },
      version: `${cliLabel} ${this.version || ''}`.trim(),
      usage: { ...this.usageData, plan: this.plan || this.usageData.plan || null },
      fetchedAt: new Date().toISOString(),
    };
  }
}

const COMPACT_PROMPT = '请将以上对话历史整理为一份精炼、信息无损的中文上下文交接摘要（保留目标、已确定结论、关键文件与代码改动、待办事项，禁止调用任何工具），供后续对话直接续接。';

export class GeminiRunner {
  constructor(manager) { this.manager = manager; this.name = 'Antigravity'; }
  start(conv, message, content, opts = {}) {
    const m = this.manager;
    if (m.shuttingDown) throw new Error('服务正在重启');
    const prompt = acpContent(content);
    const run = {
      id: opts.runId || randomUUID(), conv, msg: message, cwd: opts.cwd || m.cfg.claudeCwd,
      seq: 0, events: [], listeners: new Set(), approvals: new Map(), killTimers: [], stderr: '',
      stopRequested: false, finished: false, steering: false, backend: this, queued: [],
      toolIndex: new Map(), autoAllow: new Set(),
      geminiDir: opts.geminiDir || m.cfg.geminiDir, geminiService: opts.geminiService || m.catalog?.gemini || null,
    };
    run.donePromise = new Promise((resolve) => { run._resolveDone = resolve; });
    message.provider = 'gemini';
    if (opts.account) message.account = opts.account;
    run.translator = new StreamTranslator(message, (ev) => m.emit(run, ev));
    m.active.set(conv.id, run); m.recent.delete(conv.id);
    this.execute(run, prompt, opts).catch((err) => {
      if (VERIFICATION_REQUIRED.test(err.message)) run.geminiService?.noteFailure(err).catch(() => {});
      if (MODEL_NOT_FOUND.test(err.message) && run.attemptedModelId) run.geminiService?.noteModelNotFound(run.attemptedModelId);
      if (!run.finished) {
        run.translator.result = { subtype: 'error', is_error: true, result: err.message };
        m.finish(run, 1);
      }
    }).finally(() => run.client?.close());
    return run;
  }

  async execute(run, content, opts) {
    const m = this.manager;
    const currentUser = run.conv.messages.find((x) => x.id === run.msg.parentId);
    if (opts.compact) {
      const history = historyText(run.conv, currentUser?.parentId);
      if (!history.trim()) throw new Error('这个对话还没有可压缩的上下文');
      let summary = '';
      const client = new AcpClient(m.cfg, {
        cwd: run.cwd, geminiDir: run.geminiDir, servers: [], bypass: false,
        onUpdate: (u) => {
          if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') summary += u.content.text;
          if (u.sessionUpdate === 'usage_update' && Number.isFinite(u.size) && u.size > 0) {
            run.msg.geminiContext = { totalTokens: Number(u.used) || 0, maxTokens: Number(u.size) };
          }
        },
        onRequest: () => ({ outcome: { outcome: 'cancelled' } }),
      });
      run.client = client; run.child = client.child;
      client.child.on('close', () => { if (!run.finished) { run.stderr = client.stderr; m.finish(run, 1); } });
      const idx = run.translator.pushPart({ type: 'compact', state: 'running', trigger: 'manual', preTokens: null, postTokens: null });
      const session = await client.open();
      if (run.stopRequested || run.terminated) return m.finish(run, 0);
      if ((session.modes?.availableModes || []).some((x) => x.id === 'plan')) {
        await client.request('session/set_mode', { sessionId: session.sessionId, modeId: 'plan' }).catch(() => {});
      }
      if (opts.model) {
        const catKey = opts.account ? `gemini:${opts.account}` : 'gemini';
        const resolved = resolveGeminiSelection(m.catalog?.modelsFor(catKey), session.models?.availableModels, opts.model, opts.effort);
        await client.request('session/set_model', { sessionId: session.sessionId, modelId: resolved.modelId });
        run.translator.noteModel(resolved.model);
      }
      const result = await client.request('session/prompt', {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: `${history}\n\n${COMPACT_PROMPT}` }],
      }, 0);
      await this.checkResult(run, result, summary);
      const cleanSummary = summary.trim() || '（上下文已压缩）';
      Object.assign(run.msg.parts[idx], { state: 'done', summary: cleanSummary });
      run.translator.updatePart(idx);
      run.msg.geminiPersistent = false;
      run.translator.result = { subtype: 'success', is_error: false };
      return m.finish(run, 0);
    }

    const client = new AcpClient(m.cfg, {
      cwd: run.cwd, geminiDir: run.geminiDir, servers: opts.mcpServers || [], bypass: opts.permissionMode === 'bypassPermissions',
      onUpdate: (u) => this.update(run, u), onRequest: (method, p) => this.requestPermission(run, method, p),
    });
    run.client = client; run.child = client.child;
    client.child.on('close', () => { if (!run.finished) { run.stderr = client.stderr; m.finish(run, 1); } });

    const plan = geminiSessionPlan(run.conv, currentUser?.parentId, run.cwd, opts.account || null);
    const guide = m.handoff(opts.permissionMode || 'manual', run.cwd, opts.project, 'gemini');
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

    if (opts.model) {
      const catKey = opts.account ? `gemini:${opts.account}` : 'gemini';
      const resolved = resolveGeminiSelection(
        m.catalog?.modelsFor(catKey), session.models?.availableModels, opts.model, opts.effort,
      );
      run.attemptedModelId = resolved.modelId;
      await client.request('session/set_model', { sessionId: run.sessionId, modelId: resolved.modelId });
      run.translator.noteModel(resolved.model);
    }
    const mode = resolveGeminiMode(session, opts.permissionMode);
    if (mode) await client.request('session/set_mode', { sessionId: run.sessionId, modeId: mode });

    const history = client.resumed ? '' : historyText(run.conv, currentUser?.parentId);
    if (history.length > 2 * 1024 * 1024) throw new Error('当前分支历史过长，请新建对话');
    const prefixParts = [];
    if (!client.systemAppended) prefixParts.push(guide);
    if (history) prefixParts.push(`以下是当前分支的可见历史（跨服务切换时作为上下文）：\n${history}`);
    const first = prefixParts.length
      ? [{ type: 'text', text: `${prefixParts.join('\n\n')}\n\n当前消息：` }, ...content]
      : content;

    let result = await client.request('session/prompt', { sessionId: run.sessionId, prompt: first }, 0);
    this.recordPromptUsage(run, result);
    await this.checkResult(run, result);
    while (run.queued.length && !run.stopRequested && !run.terminated && !run.steering) {
      const { entry, prompt } = run.queued.shift();
      run.msg.queued = (run.msg.queued || []).filter((x) => x.id !== entry.id);
      run.translator.pushPart({ type: 'followup', ...entry });
      m.emit(run, { type: 'meta', queued: run.msg.queued });
      result = await client.request('session/prompt', { sessionId: run.sessionId, prompt }, 0);
      this.recordPromptUsage(run, result);
      await this.checkResult(run, result);
    }
    run.translator.result = { subtype: 'success', is_error: false };
    return m.finish(run, 0);
  }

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
    return svc ? (await svc.check({ force: true })).state === 'verification_required' : true;
  }

  update(run, u) {
    if (run.finished) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') run.translator.appendText(u.content.text);
    if (u.sessionUpdate === 'usage_update' && Number.isFinite(u.size) && u.size > 0) {
      run.msg.geminiContext = { totalTokens: Number(u.used) || 0, maxTokens: Number(u.size) };
    }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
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
  }

  requestPermission(run, method, params) {
    if (method !== 'session/request_permission' || run.stopRequested || run.terminated) return { outcome: { outcome: 'cancelled' } };
    const options = params.options || [];
    const allowOpt = options.find((x) => x.kind === 'allow_once');
    const call = params.toolCall || {};
    const norm = normalizeAcpTool(call);
    const autoKey = norm.name || call.kind || call.title || 'tool';
    if (allowOpt && run.autoAllow.has(autoKey)) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    }
    return new Promise((resolvePerm) => {
      const id = randomUUID();
      const index = run.translator.pushPart({
        type: 'approval', id, tool: norm.name, summary: norm.summary || call.title || '',
        detail: norm.detail || clipStr(safeAcpJson(call), 12000), state: 'pending', canAllowForRun: Boolean(allowOpt),
      });
      const timer = setTimeout(() => this.resolveApproval(run, id, 'expired'), this.manager.cfg.approvalTimeoutMs);
      run.approvals.set(id, { index, resolve: resolvePerm, timer, options, autoKey });
    });
  }

  resolveApproval(run, id, decision) {
    const a = run.approvals.get(id);
    if (!a) return false;
    run.approvals.delete(id); clearTimeout(a.timer);
    if (decision === 'expired') {
      run.msg.parts[a.index].state = 'expired';
      run.translator.updatePart(a.index);
      a.resolve({ outcome: { outcome: 'cancelled' } });
      return true;
    }
    const allow = decision === 'allow' || decision === 'allow_run';
    if (decision === 'allow_run' && a.autoKey) run.autoAllow.add(a.autoKey);
    const option = a.options.find((x) => x.kind === (allow ? 'allow_once' : 'reject_once'));
    run.msg.parts[a.index].state = allow && option ? (decision === 'allow_run' ? 'allowed_run' : 'allowed') : 'denied';
    run.translator.updatePart(a.index);
    a.resolve({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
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
