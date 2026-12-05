import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { StreamTranslator } from './stream.js';
import { pathTo } from './store.js';

const VERIFICATION_REQUIRED = /VALIDATION_REQUIRED|Verification Required|Verify your account|真人验证|设备验证/i;
const VERIFICATION_ERROR = 'Google 账号验证未放行（VALIDATION_REQUIRED）';
const VERIFICATION_STATUS = `${VERIFICATION_ERROR}，当前无法调用。网页登录或扫码成功不代表服务资格校验通过，请勿反复扫码。Gemini 网页可单独使用。`;

const USAGE_FRESH_MS = 60 * 1000;
const MIN_FORCE_GAP_MS = 10 * 1000;
const USAGE_TIMEOUT_MS = 15 * 1000;
// Antigravity returns 1970-01-01T00:00:00Z when a quota bucket is at 100% remaining.
const EPOCH_MIN_MS = 946684800000;
const OUTPUT_LIMIT = 16000;
const DETAIL_LIMIT = 1500;
const MODE_MAP = { manual: 'default', acceptEdits: 'accept-edits', auto: 'auto' };
const USAGE_GROUP_LABEL = {
  'gemini models': 'Gemini',
  'claude and gpt models': '第三方模型（Claude/GPT）',
};
const WINDOW_LABEL = { '5h': '5 小时额度', weekly: '每周额度' };
const WINDOW_ORDER = { '5h': 0, weekly: 1 };

export function geminiEnv(cfg, homeOverride = null) {
  const env = { ...process.env, NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1' };
  for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA']) delete env[key];
  if (homeOverride) {
    env.HOME = homeOverride;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
  }
  return env;
}

async function withGeminiHome(cfg, fn) {
  if (!cfg.geminiDir || resolve(cfg.geminiDir) === resolve(join(homedir(), '.gemini'))) return fn(null);
  const home = await mkdtemp(join(tmpdir(), 'mambabot-agy-'));
  try {
    await symlink(resolve(cfg.geminiDir), join(home, '.gemini'));
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

async function runGeminiJson(cfg, args, timeout = USAGE_TIMEOUT_MS) {
  return withGeminiHome(cfg, (home) => new Promise((resolvePromise, reject) => {
    const child = spawn(cfg.geminiBin, [...(cfg.geminiPrefixArgs || []), ...args], {
      cwd: cfg.claudeCwd || undefined, env: geminiEnv(cfg, home), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error); else resolvePromise(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      finish(new Error('读取 Gemini 用量超时'));
    }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s) => { if (out.length < 1024 * 1024) out += s; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s) => { err = (err + s).slice(-2000); });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code !== 0) return finish(new Error((err || out).trim() || `Gemini CLI 退出代码 ${code}`));
      try { return finish(null, JSON.parse(out)); } catch { return finish(new Error('Gemini 用量输出格式无效')); }
    });
  }));
}

/** Normalizes `agy usage --json` quota buckets to the shape shown in Settings. */
export function normalizeGeminiUsage(raw) {
  const groups = raw?.command?.data?.groups;
  if (!Array.isArray(groups)) return { available: false, limits: [] };
  const limits = [];
  for (const g of groups) {
    const groupName = USAGE_GROUP_LABEL[String(g?.name || '').toLowerCase()] || String(g?.name || '');
    const buckets = [...(Array.isArray(g?.buckets) ? g.buckets : [])]
      .sort((a, b) => (WINDOW_ORDER[a?.window] ?? 9) - (WINDOW_ORDER[b?.window] ?? 9));
    for (const b of buckets) {
      const rem = Number(b?.remaining_fraction);
      if (!Number.isFinite(rem)) continue;
      const percent = Math.max(0, Math.min(100, 100 - Math.round(rem * 100)));
      const ms = typeof b?.reset_time === 'string' ? Date.parse(b.reset_time) : NaN;
      const resetsAt = Number.isFinite(ms) && ms > EPOCH_MIN_MS ? new Date(ms).toISOString() : null;
      const winLabel = WINDOW_LABEL[b?.window] || String(b?.name || b?.window || '');
      limits.push({
        kind: String(b?.id || `${groupName}:${b?.window || ''}`),
        group: b?.window === 'weekly' ? 'weekly' : 'session',
        name: [groupName, winLabel].filter(Boolean).join(' '),
        percent,
        severity: percent >= 90 ? 'critical' : percent >= 75 ? 'warning' : 'normal',
        resetsAt,
      });
    }
  }
  return { available: limits.length > 0, limits };
}

// OAuth stays in Google's CLI; this adapter uses its ACP stdio protocol.
export class AcpClient {
  constructor(cfg, { cwd = cfg.claudeCwd, servers = [], bypass = false, onUpdate = () => {}, onRequest = null } = {}) {
    this.pending = new Map();
    this.serial = 0;
    this.stderr = '';
    this.closed = false;
    this.exited = false;
    this.onUpdate = onUpdate;
    this.onRequest = onRequest;
    const args = [...(cfg.geminiPrefixArgs || []), 'acp', '--gemini-dir', cfg.geminiDir, '--disable-telemetry', '--process-per-session'];
    if (bypass) args.push('--dangerously-skip-permissions');
    this.child = spawn(cfg.geminiBin, args, { cwd, env: geminiEnv(cfg), stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (s) => { this.stderr = (this.stderr + s).slice(-4000); });
    this.child.on('error', (err) => this.fail(err));
    this.child.on('close', () => { this.exited = true; this.fail(new Error('Gemini CLI 连接已关闭')); });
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

  write(m) { if (!this.closed && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(m)}\n`); }
  request(method, params, timeout = 60000) {
    if (this.closed || this.failure) return Promise.reject(this.failure || new Error('Gemini CLI 连接已关闭'));
    return new Promise((resolvePromise, reject) => {
      const id = ++this.serial;
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id); reject(new Error(`Gemini ${method} 超时`));
      }, timeout) : null;
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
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
    this.fail(new Error('Gemini CLI 连接已关闭'));
    if (this.exited) return;
    this.child.stdin.end();
    this.child.kill('SIGTERM');
    setTimeout(() => { if (!this.exited) this.child.kill('SIGKILL'); }, 3000).unref();
  }
  async initialize() {
    this.info = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'mambabot', version: '0.7.0' } });
    return this.info;
  }
  async openSession({ sessionId = null, meta = null } = {}) {
    if (!this.info) await this.initialize();
    const params = { cwd: this.cwd, mcpServers: this.servers, ...(meta ? { _meta: meta } : {}) };
    this.session = await this.request(sessionId ? 'session/resume' : 'session/new', sessionId ? { ...params, sessionId } : params);
    return this.session;
  }
  async open(opts) { return this.openSession(opts); }
  closeSession(sessionId = this.session?.sessionId) {
    if (!sessionId || this.closed || this.exited) return Promise.resolve();
    return this.request('session/close', { sessionId }, 2000).catch(() => {});
  }
}

export function geminiModels(session) {
  return (session.models?.availableModels || []).filter((m) => m.modelId.startsWith('gemini-')).map((m) => ({
    value: m.modelId, resolvedModel: m.modelId, displayName: m.name || m.modelId, description: 'Google AI · Antigravity CLI', efforts: [],
  }));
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

/** Resumes the active Gemini session when continuing from its tip; starts fresh on branches. */
export function geminiSessionPlan(conv, parentId) {
  const prior = pathTo(conv, parentId).filter((m) => m.role === 'assistant').at(-1);
  if (prior?.provider !== 'gemini' || !prior.geminiSessionId) return { mode: 'new' };
  if (conv.tips?.[`gemini:${prior.geminiSessionId}`] === prior.id) return { mode: 'resume', sessionId: prior.geminiSessionId };
  return { mode: 'new' };
}

/** Context window of a branch from its newest Gemini reply. */
export function geminiContext(msg) {
  const c = msg?.geminiContext;
  if (!c || !c.maxTokens) return null;
  const totalTokens = c.totalTokens || 0;
  return {
    totalTokens, maxTokens: c.maxTokens, percentage: Math.round((totalTokens / c.maxTokens) * 100),
    model: msg.modelUsed || null, categories: [],
  };
}

export class GeminiService {
  constructor(cfg) {
    this.cfg = cfg;
    this.models = [];
    this.plan = cfg.geminiPlan || null;
    this.usage = null;
    this.usageFetchedAt = null;
    this.usageProbing = null;
    this.lastForced = 0;
    this.statePath = join(cfg.configDir, 'gemini-state.json');
    this.availability = { state: 'unknown', message: '尚未检查服务器连接', checkedAt: null };
  }
  async load() {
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
      : this.setAvailability('error', 'Gemini 服务器连接未通过检查');
  }
  applySession(client, session) {
    const models = geminiModels(session);
    if (!models.length) throw new Error('Google 没有返回可用的 Gemini 模型');
    this.models = models;
    this.defaultModel = models.find((m) => m.value === session.models?.currentModelId)?.value || models[0].value;
    this.version = client.info?.agentInfo?.version || this.version;
    this.plan = session._meta?.antigravity?.tier?.name || this.plan || this.cfg.geminiPlan || null;
    this.fetchedAt = new Date().toISOString();
    return models;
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
        const models = this.applySession(client, client.session);
        const model = models.find((m) => m.value === client.session.models?.currentModelId) || models[0];
        if (model.value !== client.session.models?.currentModelId) {
          await client.request('session/set_model', { sessionId: client.session.sessionId, modelId: model.value });
        }
        const result = await client.request('session/prompt', { sessionId: client.session.sessionId,
          prompt: [{ type: 'text', text: 'Reply with exactly MAMBABOT_READY. Do not use tools.' }] }, 60000);
        if (VERIFICATION_REQUIRED.test(text)) throw new Error(VERIFICATION_ERROR);
        if (result.stopReason !== 'end_turn' || text.trim() !== 'MAMBABOT_READY') throw new Error('Gemini 未返回连接检查结果');
        return await this.setAvailability('ready', '服务器连接检查通过');
      } catch (err) { return await this.noteFailure(err); }
      finally { await client.closeSession(); client.close(); }
    })().finally(() => { this.checking = null; });
    return this.checking;
  }
  refresh() {
    if (this.probing) return this.probing;
    this.probing = (async () => {
      const client = new AcpClient(this.cfg);
      try {
        const session = await client.open();
        this.applySession(client, session);
      } finally { await client.closeSession(); client.close(); }
    })().finally(() => { this.probing = null; });
    return this.probing;
  }
  fetchUsage() {
    if (this.usageProbing) return this.usageProbing;
    this.usageProbing = (async () => {
      try {
        const raw = await runGeminiJson(this.cfg, ['usage', '--json']);
        this.usage = normalizeGeminiUsage(raw);
      } catch {
        this.usage = { available: false, limits: [] };
      }
      this.usageFetchedAt = new Date().toISOString();
      return this.usage;
    })().finally(() => { this.usageProbing = null; });
    return this.usageProbing;
  }
  async get({ force = false } = {}) {
    const needMeta = !this.models.length || !this.fetchedAt;
    const age = this.usageFetchedAt ? Date.now() - Date.parse(this.usageFetchedAt) : Infinity;
    const canForce = Date.now() - this.lastForced > MIN_FORCE_GAP_MS;
    const needUsage = !this.usage || age >= USAGE_FRESH_MS || (force && canForce);
    if (force && needUsage) this.lastForced = Date.now();
    await Promise.all([needMeta ? this.refresh() : null, needUsage ? this.fetchUsage() : null]);
    return {
      account: {
        email: this.cfg.geminiEmail || null,
        plan: this.plan || this.cfg.geminiPlan || null,
        provider: 'Google · Antigravity',
      },
      version: `Antigravity CLI ${this.version || ''}`.trim(),
      usage: this.usage || { available: false, limits: [] },
      fetchedAt: this.usageFetchedAt || this.fetchedAt,
    };
  }
}

async function applyPermissionMode(client, session, permissionMode) {
  const wanted = MODE_MAP[permissionMode];
  if (!wanted) return;
  const available = session.modes?.availableModes;
  if (Array.isArray(available) && available.length) {
    const ids = new Set(available.map((x) => x.id));
    const resolved = ids.has(wanted) ? wanted
      : (permissionMode === 'auto' && ids.has('accept-edits')) ? 'accept-edits'
      : ids.has('default') ? 'default' : null;
    if (resolved && resolved !== session.modes?.currentModeId) {
      await client.request('session/set_mode', { sessionId: session.sessionId, modeId: resolved });
    }
    return;
  }
  try {
    await client.request('session/set_mode', { sessionId: session.sessionId, modeId: wanted });
  } catch (err) {
    if (permissionMode === 'auto' && /not available|invalid params/i.test(err.message)) {
      await client.request('session/set_mode', { sessionId: session.sessionId, modeId: 'accept-edits' }).catch(() => {});
    } else {
      throw err;
    }
  }
}

function clipText(text, max) {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n…（中间省略 ${text.length - max} 个字符）…\n${text.slice(-half)}`;
}

function formatToolDetail(u) {
  if (u.rawInput && (typeof u.rawInput === 'string' || Object.keys(u.rawInput).length)) {
    const raw = typeof u.rawInput === 'string' ? u.rawInput : JSON.stringify(u.rawInput, null, 2);
    return raw.length > DETAIL_LIMIT ? `${raw.slice(0, DETAIL_LIMIT)}\n…（已截断）` : raw;
  }
  if (Array.isArray(u.locations) && u.locations.length) {
    return u.locations.map((l) => (l.line ? `${l.path}:${l.line}` : l.path)).filter(Boolean).join('\n').slice(0, DETAIL_LIMIT);
  }
  return '';
}

function formatToolOutput(u) {
  const parts = [];
  if (Array.isArray(u.content)) {
    for (const block of u.content) {
      if (block?.type === 'content' && block.content?.type === 'text' && block.content.text) parts.push(block.content.text);
      else if (block?.type === 'diff') parts.push([block.path, block.newText].filter(Boolean).join('\n'));
      else if (block?.text) parts.push(block.text);
    }
  }
  if (!parts.length && u.rawOutput !== undefined) {
    parts.push(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput, null, 2));
  }
  if (!parts.length && u.content) {
    parts.push(typeof u.content === 'string' ? u.content : JSON.stringify(u.content, null, 2));
  }
  const text = parts.join('\n').trim();
  return text ? clipText(text, OUTPUT_LIMIT) : '';
}

function addReplyUsage(run, usage) {
  if (!usage || typeof usage !== 'object') return;
  const prev = run.replyUsage || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  run.replyUsage = {
    inputTokens: prev.inputTokens + (Number(usage.inputTokens) || 0),
    outputTokens: prev.outputTokens + (Number(usage.outputTokens) || 0) + (Number(usage.thoughtTokens) || 0),
    cacheReadTokens: prev.cacheReadTokens + (Number(usage.cachedReadTokens) || 0),
    cacheWriteTokens: prev.cacheWriteTokens + (Number(usage.cachedWriteTokens) || 0),
  };
}

export class GeminiRunner {
  constructor(manager) { this.manager = manager; }
  start(conv, message, content, opts = {}) {
    const m = this.manager;
    if (m.shuttingDown) throw new Error('服务正在重启');
    const prompt = acpContent(content);
    const run = { id: opts.runId || randomUUID(), conv, msg: message, cwd: opts.cwd || m.cfg.claudeCwd,
      seq: 0, events: [], listeners: new Set(), approvals: new Map(), killTimers: [], stderr: '',
      stopRequested: false, finished: false, backend: this, queued: [], toolIndex: new Map(), replyUsage: null };
    message.provider = 'gemini';
    run.translator = new StreamTranslator(message, (ev) => m.emit(run, ev));
    m.active.set(conv.id, run); m.recent.delete(conv.id);
    this.execute(run, prompt, opts).catch((err) => {
      if (!run.stopRequested && !run.terminated && VERIFICATION_REQUIRED.test(err.message)) {
        m.catalog?.gemini?.noteFailure(err).catch(() => {});
      }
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
    await client.initialize();
    if (run.stopRequested || run.terminated) return m.finish(run, 0);
    const guide = m.handoff(opts.permissionMode || 'manual', run.cwd, opts.project, 'gemini');
    const useMetaPrompt = Boolean(client.info?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append);
    const meta = useMetaPrompt ? { antigravity: { systemPrompt: { append: guide } } } : null;
    const currentUser = run.conv.messages.find((x) => x.id === run.msg.parentId);
    const plan = geminiSessionPlan(run.conv, currentUser?.parentId);
    let session = null;
    if (plan.mode === 'resume') {
      try {
        session = await client.openSession({ sessionId: plan.sessionId, meta });
      } catch (err) {
        m.log.warn(`Gemini 会话无法续接 session=${plan.sessionId}: ${err.message}`);
        if (client.exited || client.failure) throw err;
      }
    }
    const continued = Boolean(session);
    if (!session) session = await client.openSession({ meta });
    if (run.stopRequested || run.terminated) return m.finish(run, 0);
    run.sessionId = session.sessionId;
    run.msg.geminiSessionId = session.sessionId;
    run.conv.tips = { ...(run.conv.tips || {}), [`gemini:${session.sessionId}`]: run.msg.id };
    const model = opts.model;
    if (model) {
      if (!(session.models?.availableModels || []).some((x) => x.modelId === model)) throw new Error('当前 Google 账号不支持所选 Gemini 模型');
      if (model !== session.models?.currentModelId) {
        await client.request('session/set_model', { sessionId: run.sessionId, modelId: model });
      }
      run.translator.noteModel(model);
    } else if (session.models?.currentModelId) {
      run.translator.noteModel(session.models.currentModelId);
    }
    await applyPermissionMode(client, session, opts.permissionMode);
    let first = content;
    if (!continued) {
      const history = historyText(run.conv, currentUser?.parentId);
      if (history.length > 2 * 1024 * 1024) throw new Error('当前分支历史过长，请新建 Gemini 对话');
      const prefix = [
        !useMetaPrompt ? guide : '',
        history ? `以下是当前分支的可见历史（跨服务切换时作为上下文）：\n${history}\n\n当前消息：` : '',
      ].filter(Boolean).join('\n\n');
      if (prefix) first = [{ type: 'text', text: prefix }, ...content];
    }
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
    if (run.replyUsage) {
      run.msg.usage = { costUsd: null, ...run.replyUsage, contextWindow: run.msg.geminiContext?.maxTokens || null };
      m.emit(run, { type: 'meta', usage: run.msg.usage });
    }
    run.translator.result = { subtype: 'success', is_error: false };
    m.finish(run, 0);
  }
  checkResult(run, result) {
    addReplyUsage(run, result?.usage);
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
        index = run.translator.pushPart({
          type: 'tool', id: u.toolCallId, name: u.title || u.kind || 'Gemini tool',
          summary: u.title || '', state: 'running', at: new Date().toISOString(),
        });
        run.toolIndex.set(u.toolCallId, index);
      }
      const part = run.msg.parts[index];
      if (u.title) part.summary = u.title;
      if (!part.detail) {
        const detail = formatToolDetail(u);
        if (detail) part.detail = detail;
      }
      part.state = u.status === 'completed' ? 'done' : u.status === 'failed' ? 'error' : 'running';
      const output = formatToolOutput(u);
      if (output) part.output = output;
      run.translator.updatePart(index);
    }
  }
  requestPermission(run, method, params) {
    if (method !== 'session/request_permission' || run.stopRequested || run.terminated) return { outcome: { outcome: 'cancelled' } };
    return new Promise((resolvePromise) => {
      const id = randomUUID();
      const call = params.toolCall || {};
      const index = run.translator.pushPart({ type: 'approval', id, tool: call.title || call.kind || 'Gemini tool', summary: call.title || '',
        detail: JSON.stringify(call, null, 2).slice(0, 12000), state: 'pending', canAllowForRun: false });
      const timer = setTimeout(() => this.resolveApproval(run, id, 'expired'), this.manager.cfg.approvalTimeoutMs);
      run.approvals.set(id, { index, resolve: resolvePromise, timer, options: params.options || [] });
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
    const kinds = allow ? (decision === 'allow_run' ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always']) : ['reject_once', 'reject_always'];
    const option = kinds.map((k) => a.options.find((x) => x.kind === k)).find(Boolean);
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
    run.killTimers.push(setTimeout(() => run.client?.close(), this.manager.cfg.stopGraceMs));
    run.killTimers.push(setTimeout(() => run.child?.kill('SIGKILL'), this.manager.cfg.stopGraceMs * 2));
  }
}
