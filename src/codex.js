import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { closeChildTree, eachLine, managedSpawnOptions, sanitizeChildEnv } from './proc.js';
import { APP_VERSION } from './version.js';
import { historyText } from './gemini-protocol.js';
import { followOutput, startCheckpoint } from './run-recovery.js';
import { pathTo } from './store.js';
import { buildContextMeter, createMeterEmitter, extractCodexLastTokens } from './context-meter.js';

const MAX_LINE = 16 * 1024 * 1024;
const TURN_START = new Set(['turn/start', 'thread/compact/start']);
const AUTH_ERROR = /not logged in|unauthorized|authentication|login.*required|token.*expired|401/i;
const clip = value => String(value ?? '').slice(0, 16000);
const safeJson = value => JSON.stringify(value, function (key, item) {
  if (/password|api.?key|access.?token|refresh.?token|authorization|secret/i.test(key)) return '[redacted]';
  if (this?.sensitive && ['value', 'text', 'fields'].includes(key)) return '[redacted]';
  return item;
}, 2);

function toml(value) {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)} = ${toml(v)}`).join(', ')} }`;
  return JSON.stringify(value);
}

export function codexProcessConfig(cfg, servers = [], permissionMode = 'manual') {
  const env = sanitizeChildEnv(process.env, { CODEX_HOME: cfg.codexHome, NO_COLOR: '1' });
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL']) delete env[key];
  const mcp = {};
  servers.forEach((server, index) => {
    const headers = {};
    for (const [i, header] of (server.headers || []).entries()) {
      const name = `AW_CODEX_MCP_${index}_${i}`;
      env[name] = header.value; headers[header.name] = name;
    }
    mcp[server.name] = { url: server.url, env_http_headers: headers, required: true,
      default_tools_approval_mode: permissionMode === 'bypassPermissions' ? 'auto' : permissionMode === 'auto' ? 'writes' : 'prompt' };
  });
  return { env, args: [...(cfg.codexPrefixArgs || []), '-c', 'cli_auth_credentials_store="file"',
    '-c', `mcp_servers=${toml(mcp)}`, '-c', 'mcp_optional_startup_grace_ms=0', 'app-server', '--stdio'] };
}

export function codexInput(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'image' && part.source?.type === 'base64') return { type: 'image', url: `data:${part.source.media_type};base64,${part.source.data}` };
    throw new Error('Codex 暂不支持这个附件格式，请改用文本或图片');
  });
}

export function codexModels(list) {
  return (list || []).filter(m => typeof m.model === 'string' && m.model).map(m => {
    const efforts = (m.supportedReasoningEfforts || []).filter(e => typeof e?.reasoningEffort === 'string');
    return {
      value: m.model, resolvedModel: m.model, displayName: m.displayName || m.model, description: m.description || '',
      efforts: efforts.map(e => e.reasoningEffort),
      // What the CLI says about each level and which one it uses by default: the picker shows these
      // as they are, so a level added in a newer Codex needs no change here.
      effortInfo: Object.fromEntries(efforts.filter(e => e.description).map(e => [e.reasoningEffort, String(e.description)])),
      ...(typeof m.defaultReasoningEffort === 'string' ? { defaultEffort: m.defaultReasoningEffort } : {}),
    };
  });
}

/**
 * `noSandbox`: Codex on one of the owner's Windows computers. Its sandbox needs a one-time setup
 * with an elevation prompt on that desktop, which an SSH session can never answer (the reply would
 * hang). So it runs unsandboxed there and every command that is not plainly read-only waits for
 * the owner's approval card instead, whatever the mode, except 完全放行.
 */
export function codexPermissions(mode = 'manual', { noSandbox = false } = {}) {
  if (mode === 'bypassPermissions') return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
  if (noSandbox) return { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' };
  return { approvalPolicy: mode === 'auto' ? 'on-request' : 'untrusted', sandbox: mode === 'manual' ? 'read-only' : 'workspace-write' };
}

/**
 * How a Codex reply continues its branch. Codex threads are persisted in CODEX_HOME like Claude
 * sessions: the reply right after the thread's newest one resumes it, a reply to an older one
 * forks it after that reply's last turn, and anything else (first reply, or the branch so far
 * came from another service) starts a new thread that gets the visible history as text.
 */
export function codexThreadPlan(conv, parentId, machine = null) {
  const prior = pathTo(conv, parentId).filter(m => m.role === 'assistant').at(-1);
  if (prior?.provider !== 'codex' || !prior.codexPersistent || !prior.codexThreadId) return { mode: 'new' };
  if (prior.status && prior.status !== 'done') return { mode: 'new' };
  // Threads live in the CODEX_HOME of the computer that ran them (remote-runtimes.js).
  if ((prior.machine || null) !== (machine || null)) return { mode: 'new' };
  if (conv.tips?.[`codex:${prior.codexThreadId}`] === prior.id) return { mode: 'resume', threadId: prior.codexThreadId };
  if (prior.codexTurnId) return { mode: 'fork', threadId: prior.codexThreadId, lastTurnId: prior.codexTurnId };
  return { mode: 'new' };
}

/** Context window of a branch from its newest Codex reply (what the next request will carry). */
export function codexContext(msg) {
  const u = msg?.codexUsage;
  const totalTokens = extractCodexLastTokens(u);
  if (totalTokens === null || !u?.modelContextWindow) return null;
  return {
    totalTokens, maxTokens: u.modelContextWindow, percentage: Math.round((totalTokens / u.modelContextWindow) * 100),
    model: msg.modelUsed || null, categories: [],
  };
}

const sumUsage = (a, b) => Object.fromEntries(['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens']
  .map(k => [k, (a?.[k] || 0) + (b?.[k] || 0)]));

export class CodexClient {
  /**
   * @param start  (bin, args, { cwd, env }) → child, to run the CLI some other way than as a
   *   child of this process; `child` is one that already runs (a reply found after a restart)
   * @param onBytes  (n) → called before each line, with its length; false leaves the line alone
   */
  constructor(cfg, { cwd = cfg.codexSpawn ? '' : cfg.claudeCwd, servers = [], permissionMode = 'manual', onNotification = () => {}, onRequest = null,
    runId, start = null, child = null, onBytes = () => true } = {}) {
    this.child = child || this.launch(cfg, { cwd, servers, permissionMode, runId, start });
    this.onNotification = onNotification; this.onRequest = onRequest;
    this.pending = new Map(); this.serverRequests = new Set(); this.serial = 0; this.stderr = '';
    this.startId = null; // the request that started the running turn, until it is answered
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', data => { this.stderr = (this.stderr + data).slice(-4000); });
    this.child.on('error', error => this.fail(error));
    this.child.on('close', (code) => {
      this.exited = true;
      this.fail(new Error(cfg.codexExplain?.(this.stderr, code) || 'Codex CLI 连接已关闭'));
    });
    eachLine(this.child.stdout, (line, bytes) => { if (onBytes(bytes)) this.onLine(line); }, {
      max: MAX_LINE,
      onTooLong: () => { this.fail(new Error('Codex 协议消息过大')); this.close(); },
    });
  }
  launch(cfg, { cwd, servers, permissionMode, runId, start }) {
    // Codex on another computer (remote-runtimes.js): its own config, login and MCP servers;
    // `cwd` is a path there (empty: that computer's home), never one of this server's.
    if (cfg.codexSpawn) return cfg.codexSpawn(cfg.codexBin, ['app-server', '--stdio'], { remoteCwd: cwd, stdio: ['pipe', 'pipe', 'pipe'], runId, autoAck: false });
    const { env, args } = codexProcessConfig(cfg, servers, permissionMode);
    return start ? start(cfg.codexBin, args, { cwd, env }) : spawn(cfg.codexBin, args, managedSpawnOptions({ cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }));
  }
  onLine(line) {
    let message; try { message = JSON.parse(line); } catch { return; }
    const { id, method, params } = message;
    if (!method) {
      if (id === this.startId) this.startId = null;
      const entry = this.pending.get(id); this.pending.delete(id);
      if (entry) { clearTimeout(entry.timer); message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result); }
    } else if (id !== undefined) {
      this.serverRequests.add(id);
      let result; try { result = this.onRequest?.(method, params, id); } catch (error) { result = Promise.reject(error); }
      Promise.resolve(result).then(value => this.answer(id, value), () => this.answer(id, undefined, 'Client request declined'));
    } else {
      if (method === 'serverRequest/resolved') this.serverRequests.delete(params.requestId);
      if (method === 'turn/started') this.turnId = params.turn.id;
      this.onNotification(method, params);
      if (method === 'turn/completed' && params.threadId === this.threadId) this.turnWait?.resolve(params.turn);
    }
  }
  answer(id, result, why = 'Unsupported client request') {
    if (this.serverRequests.delete(id)) this.send(result === undefined ? { id, error: { code: -32601, message: why } } : { id, result });
  }
  send(message) { if (!this.closed && this.child.stdin.writable) this.child.stdin.write(JSON.stringify(message) + '\n'); }
  request(method, params = {}, timeout = 30000) {
    if (this.closed || this.failure) return Promise.reject(this.failure || new Error('Codex CLI 连接已关闭'));
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex 请求超时：${method}`)); }, timeout);
      if (TURN_START.has(method)) this.startId = id;
      this.pending.set(id, { resolve, reject, timer }); this.send({ id, method, params });
    });
  }
  async open() {
    this.info = await this.request('initialize', { clientInfo: { name: 'mambabot', title: 'MambaBot', version: APP_VERSION }, capabilities: { experimentalApi: true } });
    this.send({ method: 'initialized', params: {} });
    return this.info;
  }
  async startThread(params) {
    const response = await this.request('thread/start', params);
    this.threadId = response.thread.id;
    return response;
  }
  async resumeThread(params) {
    const response = await this.request('thread/resume', { excludeTurns: true, ...params });
    this.threadId = response.thread.id;
    return response;
  }
  async forkThread(params) {
    const response = await this.request('thread/fork', { excludeTurns: true, ...params });
    this.threadId = response.thread.id;
    return response;
  }
  turn(input, params = {}, timeout = 0) {
    return this.awaitTurn(() => this.request('turn/start', { ...params, threadId: this.threadId, input }).then(r => r.turn), timeout);
  }
  /** Codex's own /compact: a turn of its own that replaces the thread's history with a summary. */
  compact(timeout = 0) {
    return this.awaitTurn(() => this.request('thread/compact/start', { threadId: this.threadId }).then(() => null), timeout);
  }
  /** What a later server process needs to go on with the running turn, and how it does. */
  state() { return { threadId: this.threadId, turnId: this.turnId, serial: this.serial, startId: this.startId }; }
  rejoin({ startId, ...state }, ended) {
    Object.assign(this, state, { startId });
    const turn = this.awaitTurn(async () => (startId && !ended
      ? new Promise((resolve, reject) => this.pending.set(startId, { resolve, reject })).then(r => r.turn) : null), 0);
    if (ended) this.turnWait.resolve(ended);
    return turn;
  }
  async awaitTurn(start, timeout) {
    if (this.turnWait) throw new Error('Codex 已有正在进行的回复');
    let timer;
    const completed = new Promise((resolve, reject) => {
      this.turnWait = { resolve, reject };
      if (timeout) timer = setTimeout(() => reject(new Error('Codex 回复超时')), timeout);
    });
    completed.catch(() => {});
    try {
      const turn = await start();
      if (turn?.id) this.turnId = turn.id;
      const result = await completed;
      if (result.status !== 'completed') throw new Error(result.error?.message || `Codex 本轮未完成：${result.status}`);
      return result;
    } finally { clearTimeout(timer); this.turnWait = null; }
  }
  fail(error) {
    this.failure = error;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear(); this.turnWait?.reject(error);
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; this.fail(new Error('Codex CLI 连接已关闭'));
    if (this.exited) return Promise.resolve();
    this.closing = closeChildTree(this.child, { graceMs: 3000 });
    return this.closing;
  }
}

function rateUsage(response) {
  const rate = response.rateLimits || Object.values(response.rateLimitsByLimitId || {})[0];
  const limits = ['primary', 'secondary'].filter(k => rate?.[k]).map(k => ({
    name: k === 'primary' ? 'Codex 主额度' : 'Codex 长周期额度', percent: rate[k].usedPercent,
    resetsAt: rate[k].resetsAt ? new Date(rate[k].resetsAt * 1000).toISOString() : null,
  }));
  return { available: limits.length > 0, limits, extraUsage: { enabled: Boolean(rate?.credits?.hasCredits || rate?.credits?.unlimited), utilization: null } };
}

export class CodexService {
  /**
   * `cfg.codexSpawn` set: Codex on one of the owner's other computers (remote-runtimes.js). Its
   * state is kept in memory only, its login is whatever that computer has, and the check only
   * reads the account and models (no model call).
   */
  constructor(cfg) {
    this.cfg = cfg; this.models = []; this.remote = Boolean(cfg.codexSpawn);
    this.statePath = this.remote ? null : join(cfg.configDir, 'codex-state.json');
    this.availability = { state: 'unknown', message: '尚未检查 Codex 连接', checkedAt: null };
  }
  async load() {
    if (!this.statePath) return;
    const saved = await readJson(this.statePath, null);
    if (saved && ['ready', 'authentication_required', 'error'].includes(saved.state)) this.availability = saved;
  }
  async setAvailability(state, message) {
    this.availability = { state, message, checkedAt: new Date().toISOString() };
    if (this.statePath) await writeJsonAtomic(this.statePath, this.availability);
    return this.availability;
  }
  noteFailure(error) {
    if (AUTH_ERROR.test(error.message)) return this.setAvailability('authentication_required', 'Codex 登录已失效，请通过官方 ChatGPT 登录重新授权');
    // Another computer's Codex: say why (offline, not installed there...), the owner can act on it.
    return this.setAvailability('error', this.remote ? `Codex 暂不可用：${error.message}` : 'Codex 连接未通过检查');
  }
  async read(client) {
    const [account, models, usage] = await Promise.all([client.request('account/read'), client.request('model/list', { includeHidden: false }), client.request('account/rateLimits/read').catch(() => ({}))]);
    if (account.account?.type !== 'chatgpt') throw new Error('Codex 需要登录指定的 ChatGPT 订阅账号');
    if (!this.remote && this.cfg.codexEmail && account.account.email.toLowerCase() !== this.cfg.codexEmail.toLowerCase()) throw new Error('Codex 登录账号与配置的 ChatGPT 账号不一致');
    this.models = codexModels(models.data);
    if (!this.models.length) throw new Error('Codex 没有返回可用模型');
    this.defaultModel = models.data.find(m => m.isDefault)?.model || this.models[0].value;
    this.account = { email: account.account.email, plan: account.account.planType, provider: 'ChatGPT / Codex' };
    this.usage = rateUsage(usage); this.fetchedAt = new Date().toISOString();
    // `<originator>/<codex version> (os…)`: the originator is our clientInfo name, not "codex".
    this.version = client.info?.userAgent?.match(/^[^/\s]+\/(\d+\.\d+\.\d+[^\s]*)/)?.[1] || null;
  }
  refresh() {
    if (this.probing) return this.probing;
    this.probing = (async () => { const client = new CodexClient(this.cfg); try { await client.open(); await this.read(client); } finally { await client.close(); } })().finally(() => { this.probing = null; });
    return this.probing;
  }
  async get({ force = false } = {}) { if (force || !this.account || Date.now() - Date.parse(this.fetchedAt) > 60000) await this.refresh(); return { account: this.account, usage: this.usage, version: this.version, fetchedAt: this.fetchedAt }; }
  check({ force = false } = {}) {
    if (this.checking) return this.checking;
    if (this.remote) {
      this.checking = this.refresh().then(() => this.setAvailability('ready', 'Codex 连接正常'), (error) => this.noteFailure(error))
        .finally(() => { this.checking = null; });
      return this.checking;
    }
    if (!force && Date.now() - Date.parse(this.availability.checkedAt || '') < 60000) return Promise.resolve(this.availability);
    this.checking = (async () => {
      let text = '';
      const client = new CodexClient(this.cfg, { onNotification: (method, params) => { if (method === 'item/agentMessage/delta') text += params.delta; } });
      try {
        await client.open(); await this.read(client);
        await client.startThread({ model: this.defaultModel, cwd: this.cfg.claudeCwd, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true });
        await client.turn([{ type: 'text', text: 'Reply with exactly MAMBABOT_READY. Do not use tools.' }], {}, 60000);
        if (text.trim() !== 'MAMBABOT_READY') throw new Error('Codex 未返回连接检查结果');
        return await this.setAvailability('ready', 'Codex 服务器连接检查通过');
      } catch (error) { return await this.noteFailure(error); } finally { await client.close(); }
    })().finally(() => { this.checking = null; });
    return this.checking;
  }
}

/** What one of Codex's requests asks the owner, and the answer Codex expects for yes and no. */
function approvalOf(method, params) {
  const command = method === 'item/commandExecution/requestApproval';
  const file = method === 'item/fileChange/requestApproval';
  const permissions = method === 'item/permissions/requestApproval';
  const mcpApproval = method === 'mcpServer/elicitation/request' && params.mode === 'form'
    && params._meta?.codex_approval_kind === 'mcp_tool_call'
    && params.requestedSchema?.type === 'object'
    && Object.keys(params.requestedSchema.properties || {}).length === 0
    && !(params.requestedSchema.required || []).length;
  const questions = method === 'item/tool/requestUserInput' ? params.questions || [] : [];
  const pairs = questions.map(q => ({ id: q.id, accept: q.options?.find(o => /^(Accept|Allow(?: once)?|Yes)(?:\s*\(.*\))?$/i.test(o.label))?.label,
    decline: q.options?.find(o => /^(Decline|Deny|No|Cancel)(?:\s*\(.*\))?$/i.test(o.label))?.label }));
  const binary = questions.length > 0 && pairs.every(p => p.accept && p.decline);
  const result = allow => command || file ? { decision: allow ? 'accept' : 'decline' }
    : permissions ? { permissions: allow ? params.permissions : {}, scope: 'turn' }
      : mcpApproval ? { action: allow ? 'accept' : 'decline', content: allow ? {} : null }
        : { answers: Object.fromEntries(pairs.map(p => [p.id, { answers: [allow ? p.accept : p.decline] }])) };
  return { command, file, mcpApproval, questions, supported: command || file || permissions || binary || mcpApproval, result };
}

export class CodexRunner {
  constructor(manager) { this.manager = manager; this.name = 'Codex'; this.key = 'codex'; }
  start(conv, message, content, opts = {}) {
    const manager = this.manager;
    if (manager.shuttingDown) throw new Error('服务正在重启');
    const input = codexInput(content);
    const remote = opts.remote || null;
    message.provider = 'codex';
    if (remote) message.machine = remote.host;
    const run = this.newRun({ id: opts.runId || randomUUID(), conv, msg: message, cwd: remote ? remote.cwd : opts.cwd || manager.cfg.claudeCwd, remote });
    run.effort = opts.effort || null;
    this.follow(run, this.execute(run, input, opts));
    return run;
  }
  newRun(base) {
    return Object.assign(this.manager.newRun(base), { backend: this, queued: [], toolIndex: new Map(), items: new Map(), textByItem: new Map(),
      compactIndex: new Map(), usage: null, inTurn: false, turnEnd: null, effort: null, compacting: false });
  }
  /** Sees a reply through to its end, however that comes. */
  follow(run, work) {
    const { manager } = this; const { remote } = run;
    work.catch(error => {
      if (run.detached) return;
      if (!run.stopRequested && !run.terminated && AUTH_ERROR.test(error.message)) (remote ? remote.service : manager.catalog?.codex)?.noteFailure(error).catch(() => {});
      const why = remote && (remote.explain?.(run.client?.stderr || run.stderr, run.client?.child?.exitCode) || null);
      if (!run.finished) { run.translator.result = { subtype: 'error', is_error: true, result: why || error.message }; manager.finish(run, 1); }
    }).finally(() => { if (!run.detached) run.client?.close(); });
  }
  connect(run, opts) {
    const { manager } = this;
    const cfg = run.remote ? { ...manager.cfg, codexSpawn: run.remote.spawn, codexExplain: run.remote.explain } : manager.cfg;
    const client = new CodexClient(cfg, { cwd: run.cwd, ...opts, runId: run.id, onBytes: followOutput(manager, run),
      start: manager.localHost && ((bin, args, o) => manager.localHost.spawn(bin, args, { ...o, id: run.id, autoAck: false })),
      onNotification: (method, params) => this.update(run, method, params), onRequest: (method, params, id) => this.permission(run, method, params, id) });
    run.client = client; run.child = client.child; manager.watchLink(run);
    client.child.on('close', (code) => { if (!run.finished) { run.stderr = client.stderr; manager.finish(run, code ?? 1); } });
    return client;
  }
  async execute(run, input, opts) {
    const manager = this.manager;
    const client = this.connect(run, { servers: run.remote ? [] : opts.mcpServers || [], permissionMode: opts.permissionMode });
    await client.open();
    if (run.stopRequested || run.terminated) return manager.finish(run, 0);
    const user = run.conv.messages.find(m => m.id === run.msg.parentId);
    const plan = opts.thread || codexThreadPlan(run.conv, user?.parentId, run.remote?.host || null);
    const base = { model: opts.model, cwd: run.cwd, ...codexPermissions(opts.permissionMode, { noSandbox: run.remote?.os === 'windows' }),
      developerInstructions: manager.handoff(opts.permissionMode || 'manual', run.cwd, opts.project, 'codex', run.remote) + '\n你是 Codex。需要向所有者提问时，直接在回复里提出，不调用结构化 request_user_input。' };
    let thread = null;
    try {
      if (plan.mode === 'resume') thread = await client.resumeThread({ ...base, threadId: plan.threadId });
      else if (plan.mode === 'fork') thread = await client.forkThread({ ...base, threadId: plan.threadId, lastTurnId: plan.lastTurnId, ephemeral: false });
    } catch (error) {
      // The thread's file is gone (CODEX_HOME reset or another login): carry the history over instead.
      manager.log.warn(`Codex 线程无法续接 thread=${plan.threadId}: ${error.message}`);
      if (client.exited || client.failure) throw error;
    }
    const continued = Boolean(thread);
    if (!thread) thread = await client.startThread({ ...base, ephemeral: false });
    run.msg.codexThreadId = client.threadId; run.msg.codexPersistent = true;
    // This reply is now the newest in the thread: the next one on this branch resumes it.
    run.conv.tips = { ...(run.conv.tips || {}), [`codex:${client.threadId}`]: run.msg.id };
    run.translator.noteModel(thread.model || opts.model);
    let turn;
    if (opts.compact) {
      if (!continued) throw new Error('这个对话还没有可压缩的 Codex 上下文');
      run.compacting = true;
      turn = client.compact();
    } else {
      const history = continued ? '' : historyText(run.conv, user?.parentId);
      if (history.length > 2 * 1024 * 1024) throw new Error('当前分支历史过长，请新建 Codex 对话');
      turn = this.turn(run, history ? [{ type: 'text', text: `以下是当前分支的可见文字历史：\n${history}\n\n当前消息：` }, ...input] : input);
    }
    // The first turn is on its way: from here on the reply outlives a restart of this server.
    startCheckpoint(manager, run);
    return this.turns(run, turn);
  }
  turn(run, input) { return run.client.turn(input, run.effort ? { effort: run.effort } : {}); }
  /** From a turn under way to the end of the reply. */
  async turns(run, turn) {
    const { manager } = this;
    for (;;) {
      await turn;
      if (run.detached) return;
      if (!run.queued.length || run.stopRequested || run.terminated || run.steering) break;
      const { entry, input } = run.queued.shift();
      run.msg.queued = (run.msg.queued || []).filter(x => x.id !== entry.id);
      run.translator.pushPart({ type: 'followup', ...entry }); manager.emit(run, { type: 'meta', queued: run.msg.queued });
      run.turnEnd = null;
      turn = this.turn(run, input);
    }
    // Thread totals include earlier replies (and, after a fork, the parent's): this reply's
    // usage is the sum of its own model requests.
    const total = run.usage;
    run.translator.handle({ type: 'result', subtype: 'success', is_error: false, ...(total ? { modelUsage: { [run.msg.modelUsed || run.msg.requested?.model]: {
      inputTokens: Math.max(0, total.inputTokens - (total.cachedInputTokens || 0)), cacheReadInputTokens: total.cachedInputTokens || 0,
      outputTokens: total.outputTokens, contextWindow: run.msg.codexUsage.modelContextWindow,
    } } } : {}) });
    manager.finish(run, 0);
  }
  /* Through a restart of this server (run-recovery.js). */
  snapshot(run) {
    const { effort, queued, usage, inTurn, turnEnd, compacting } = run;
    return { client: run.client.state(), effort, queued, usage, inTurn, turnEnd, compacting,
      toolIndex: [...run.toolIndex], items: [...run.items], textByItem: [...run.textByItem], compactIndex: [...run.compactIndex],
      approvals: [...run.approvals].map(([id, { index, requestId, method, params }]) => ({ id, index, requestId, method, params })) };
  }
  rejoin(run, { client: was, approvals, toolIndex, items, textByItem, compactIndex, ...state }, child) {
    Object.assign(run, state, { toolIndex: new Map(toolIndex), items: new Map(items), textByItem: new Map(textByItem), compactIndex: new Map(compactIndex) });
    const client = this.connect(run, { child });
    for (const { id, ...a } of approvals) {
      client.serverRequests.add(a.requestId);
      this.hold(run, id, a, result => client.answer(a.requestId, result));
    }
    this.follow(run, this.turns(run, client.rejoin(was, run.turnEnd)));
  }
  update(run, method, params) {
    if (run.finished) return;
    if (method === 'turn/started') run.inTurn = true;
    if (method === 'turn/completed') {
      run.inTurn = false;
      if (params.threadId === run.client.threadId) {
        const { id, status, error } = params.turn;
        run.turnEnd = { id, status, error };
        run.msg.codexTurnId = id; // a later branch can fork the thread right after it
      }
    }
    // Resuming replays the thread's usage before the turn starts; only this reply's requests count.
    if (method === 'thread/tokenUsage/updated' && run.inTurn && params.tokenUsage?.last) run.usage = sumUsage(run.usage, params.tokenUsage.last);
    if (method === 'item/agentMessage/delta') {
      run.textByItem.set(params.itemId, (run.textByItem.get(params.itemId) || '') + params.delta);
      run.translator.appendText(params.delta, params.itemId);
    }
    if (method === 'thread/tokenUsage/updated') {
      const prev = run.msg.codexUsage || {};
      const next = params.tokenUsage || {};
      run.msg.codexUsage = {
        ...prev, ...next,
        last: next.last || prev.last || null,
        modelContextWindow: next.modelContextWindow || prev.modelContextWindow || null,
      };
      if (run.inTurn && next.last && run.msg.codexUsage.modelContextWindow) {
        const used = extractCodexLastTokens(run.msg.codexUsage);
        if (used !== null) {
          run.emitMeter ||= createMeterEmitter((ev) => this.manager.emit(run, ev));
          run.emitMeter(buildContextMeter({
            state: 'ready', provider: 'codex', machine: run.remote?.host || null,
            model: run.msg.modelUsed || run.msg.requested?.model || null,
            usedTokens: used, maxTokens: run.msg.codexUsage.modelContextWindow,
            canCompact: false, live: true, precision: 'stream',
          }));
          const lastComp = [...run.compactIndex.values()].at(-1);
          if (lastComp !== undefined && run.msg.parts[lastComp]?.state === 'done' && run.msg.parts[lastComp].postTokens === null) {
            run.msg.parts[lastComp].postTokens = used;
            run.translator.updatePart(lastComp);
          }
        }
      }
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item; const completed = method === 'item/completed';
      if (completed) run.items.delete(item.id); else run.items.set(item.id, item);
      if (item.type === 'contextCompaction') {
        let index = run.compactIndex.get(item.id);
        if (index === undefined) {
          const last = run.msg.codexUsage?.last;
          index = run.translator.pushPart({ type: 'compact', state: 'running', trigger: run.compacting ? 'manual' : 'auto',
            preTokens: last ? (last.inputTokens || 0) + (last.outputTokens || 0) : null, postTokens: null });
          run.compactIndex.set(item.id, index);
        }
        if (completed) { run.msg.parts[index].state = 'done'; run.translator.updatePart(index); }
      } else if (item.type === 'agentMessage') {
        const seen = run.textByItem.get(item.id) || '';
        if (item.text && item.text.startsWith(seen) && item.text.length > seen.length) { run.translator.appendText(item.text.slice(seen.length), item.id); run.textByItem.set(item.id, item.text); }
        if (completed) run.textByItem.delete(item.id);
      } else if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall'].includes(item.type)) {
        let index = run.toolIndex.get(item.id);
        if (index === undefined) {
          index = run.translator.pushPart({ type: 'tool', id: item.id, name: item.type, summary: clip(item.command || (item.server ? `${item.server} · ${item.tool}` : item.type)).slice(0, 180), state: 'running' });
          run.toolIndex.set(item.id, index);
        }
        const part = run.msg.parts[index];
        part.state = completed ? (['failed', 'declined'].includes(item.status) ? 'error' : 'done') : 'running';
        part.detail = clip(safeJson(item.arguments || item.changes || item.action || {}));
        part.output = clip(item.aggregatedOutput || item.error?.message || (item.result?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n'));
        run.translator.updatePart(index);
      }
    }
    if (method === 'item/commandExecution/outputDelta') {
      const index = run.toolIndex.get(params.itemId);
      if (index !== undefined) { const part = run.msg.parts[index]; part.output = clip((part.output || '') + params.delta); run.translator.updatePart(index); }
    }
    if (method === 'serverRequest/resolved') for (const [id, a] of run.approvals) if (a.requestId === params.requestId) this.resolveApproval(run, id, 'expired');
  }
  permission(run, method, params, requestId) {
    const { command, file, mcpApproval, questions, supported, result } = approvalOf(method, params);
    if (!supported) {
      run.translator.pushPart({ type: 'notice', text: 'Codex 请求了当前界面尚不支持的交互确认，已取消该请求；请在普通消息中继续。' });
      if (method === 'item/tool/requestUserInput') return { answers: {} };
      if (method === 'mcpServer/elicitation/request') return { action: 'cancel', content: null };
      return undefined;
    }
    if (run.stopRequested || run.terminated) return result(false);
    return new Promise(resolve => {
      const id = randomUUID();
      const item = run.items.get(params.itemId);
      const index = run.translator.pushPart({ type: 'approval', id, tool: command ? 'Codex command' : file ? 'Codex file change' : mcpApproval ? `${params.serverName} · ${params._meta.tool_name}` : 'Codex permission',
        summary: clip(params.command || params.reason || params.message || questions.map(q => q.question).join(' ')).slice(0, 240),
        detail: clip(safeJson({ ...params, ...(item ? { item } : {}) })), state: 'pending', canAllowForRun: false });
      this.hold(run, id, { index, requestId, method, params }, resolve);
    });
  }
  /** Waits for the owner's answer, for a limited time. */
  hold(run, id, approval, resolve) {
    const timer = setTimeout(() => this.resolveApproval(run, id, 'expired'), this.manager.cfg.approvalTimeoutMs);
    run.approvals.set(id, { ...approval, resolve, result: approvalOf(approval.method, approval.params).result, timer });
    this.manager.onApprovalChange?.(run, id, run.msg.parts[approval.index]);
  }
  resolveApproval(run, id, decision) {
    const approval = run.approvals.get(id); if (!approval) return false;
    run.approvals.delete(id); clearTimeout(approval.timer);
    const allow = decision === 'allow' || decision === 'allow_run';
    run.msg.parts[approval.index].state = decision === 'expired' ? 'expired' : allow ? 'allowed' : 'denied';
    run.translator.updatePart(approval.index); approval.resolve(approval.result(allow));
    this.manager.onApprovalChange?.(run, id, run.msg.parts[approval.index]);
    return true;
  }
  followup(run, entry, content) {
    if (run.finished || run.stopRequested || run.terminated || run.steering) return false;
    run.queued.push({ entry, input: codexInput(content) }); run.msg.queued = [...(run.msg.queued || []), entry];
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued }); return true;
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
    if (run.client?.threadId && run.client.turnId) run.client.request('turn/interrupt', { threadId: run.client.threadId, turnId: run.client.turnId }).catch(() => {});
    run.killTimers.push(setTimeout(() => run.client?.close(), this.manager.cfg.stopGraceMs));
    run.killTimers.push(setTimeout(() => run.child?.kill('SIGKILL'), this.manager.cfg.stopGraceMs * 2));
  }
}
