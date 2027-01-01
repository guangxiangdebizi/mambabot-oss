import { appendToolText } from './retained-text.js';
import { connectedTimeout } from './connected-timeout.js';
import { spawn } from 'node:child_process';
import { isSafeTaskTool } from './task-tool-policy.js';
import { missingTool } from './extension-catalog.js';
import { codexUsage, consumeCodexReset } from './codex-resets.js';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { readCodexAuthMeta } from './codex-accounts.js';
import { poolIdentity } from './task-pool-config.js';
import { closeChildTree, eachLine, managedSpawnOptions } from './proc.js';
import { APP_VERSION } from './version.js';
import { carryOver } from './handoff.js';
import { runtimeId } from './runtimes.js';
import { LIMIT_REACHED } from './remote-meta.js';
import { appendMain, noteSubAgents, ofSubAgent, updateSubAgent } from './codex-agents.js';
import { pathTo } from './store.js';
import { followOutput, startCheckpoint } from './run-recovery.js';
import { buildContextMeter, createMeterEmitter, extractCodexLastTokens } from './context-meter.js';
import { codexInput, codexMcpConfig, codexProcessConfig } from './codex-config.js';
import { filesOfItem, noteCodexItem } from './codex-files.js';
import {
  approvalOf, clip, codexCommands, codexContext, codexModels, codexPermissions,
  codexThreadPlan, safeJson, sumUsage,
} from './codex-protocol.js';
import {
  canLiveSteer, dispatchSteer, drainCodexQueued, flushQueuedSteers, handleUserMessageEcho,
  rejoinSteered, settleSteeredAfterTurn, snapshotSteered, withdrawCodexQueued,
} from './codex-steer.js';

export {
  codexCommands, codexContext, codexInput, codexMcpConfig, codexModels,
  codexPermissions, codexProcessConfig, codexThreadPlan,
};

const MAX_LINE = 16 * 1024 * 1024;
const TURN_START = new Set(['turn/start', 'thread/compact/start']);
const READ_ONLY_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction', 'webSearch']);
export const AUTH_ERROR = /not logged in|unauthorized|authentication|login.*required|token.*expired|401/i;

// How long Codex may take to answer. Starting it on a laptop that is busy or slow took more than
// half a minute at times, and long threads take a while to load; a process that dies says so at once.
const ANSWER_MS = 120 * 1000;
const OUTPUT_EVERY_MS = 250;
/** Who is signed in and which models there are is asked again after this. */
const FRESH_MS = 10 * 60 * 1000;

export class CodexClient {
  constructor(cfg, { cwd = cfg.codexSpawn ? '' : cfg.claudeCwd, codexHome = cfg.codexHome, servers = [], permissionMode = 'manual', onNotification = () => {}, onRequest = null,
    runId, start = null, child = null, onBytes = () => true, extensionPlan = null } = {}) {
    this.child = child || this.launch(cfg, { cwd, codexHome, servers, permissionMode, runId, start, extensionPlan });
    this.onNotification = onNotification; this.onRequest = onRequest;
    this.pending = new Map(); this.serverRequests = new Set(); this.serial = 0; this.stderr = '';
    this.startId = null;
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (data) => { this.stderr = (this.stderr + data).slice(-4000); });
    this.child.on('error', (error) => this.fail(error));
    this.child.on('close', (code) => {
      this.exited = true;
      this.fail(new Error(cfg.codexExplain?.(this.stderr, code, this.child) || 'Codex CLI 连接已关闭'));
    });
    eachLine(this.child.stdout, (line, bytes) => { if (onBytes(bytes)) this.onLine(line); }, {
      max: MAX_LINE,
      onTooLong: () => { this.fail(new Error('Codex 协议消息过大')); this.close(); },
    });
  }
  launch(cfg, { cwd, codexHome, servers, permissionMode, runId, start, extensionPlan }) {
    const mcp = cfg.codexSpawn && codexMcpConfig(servers, permissionMode, { merge: true });
    if (mcp) return cfg.codexSpawn(cfg.codexBin, [...mcp.args, 'app-server', '--stdio'], { remoteCwd: cwd, stdio: ['pipe', 'pipe', 'pipe'], runId, autoAck: false, setEnv: mcp.env });
    const { env, args } = codexProcessConfig(cfg, servers, permissionMode, extensionPlan, { codexHome });
    return start ? start(cfg.codexBin, args, { cwd, env }) : spawn(cfg.codexBin, args, managedSpawnOptions({ cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }));
  }
  onLine(line) {
    let message; try { message = JSON.parse(line); } catch { return; }
    const { id, method, params } = message;
    if (!method) {
      if (id === this.startId) this.startId = null;
      const entry = this.pending.get(id); this.pending.delete(id);
      if (entry) { entry.timer?.clear(); message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result); }
    } else if (id !== undefined) {
      this.serverRequests.add(id);
      let result; try { result = this.onRequest?.(method, params, id); } catch (error) { result = Promise.reject(error); }
      Promise.resolve(result).then((value) => this.answer(id, value), () => this.answer(id, undefined, 'Client request declined'));
    } else {
      if (method === 'serverRequest/resolved') this.serverRequests.delete(params.requestId);
      if (method === 'turn/started' && !ofSubAgent(this, params)) this.turnId = params.turn.id;
      this.onNotification(method, params);
      if (method === 'turn/completed' && params.threadId === this.threadId) this.turnWait?.resolve(params.turn);
    }
  }
  answer(id, result, why = 'Unsupported client request') {
    if (this.serverRequests.delete(id)) this.send(result === undefined ? { id, error: { code: -32601, message: why } } : { id, result });
  }
  send(message) { if (!this.closed && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`); }
  request(method, params = {}, timeout = ANSWER_MS) {
    if (this.closed || this.failure) return Promise.reject(this.failure || new Error('Codex CLI 连接已关闭'));
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      const timer = connectedTimeout(this.child, timeout, () => { this.pending.delete(id); reject(new Error(`Codex 请求超时：${method}`)); });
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
    return this.awaitTurn(() => this.request('turn/start', { ...params, threadId: this.threadId, input }).then((r) => r.turn), timeout);
  }
  compact(timeout = 0) {
    return this.awaitTurn(() => this.request('thread/compact/start', { threadId: this.threadId }).then(() => null), timeout);
  }
  state() { return { threadId: this.threadId, turnId: this.turnId, serial: this.serial, startId: this.startId }; }
  rejoin({ startId, ...state }, ended) {
    Object.assign(this, state, { startId });
    const turn = this.awaitTurn(async () => (startId && !ended
      ? new Promise((resolve, reject) => this.pending.set(startId, { resolve, reject })).then((r) => r.turn) : null), 0);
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
    for (const entry of this.pending.values()) { entry.timer?.clear(); entry.reject(error); }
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

export class CodexService {
  constructor(cfg, { dir = cfg.codexHome, accountId = null } = {}) {
    this.cfg = cfg; this.dir = dir; this.accountId = accountId;
    this.models = []; this.commandsList = []; this.collaborationModes = [];
    this.remote = Boolean(cfg.codexSpawn);
    this.custom = !this.remote && cfg.codexProvider;
    const suffix = accountId ? `-${createHash('sha1').update(String(accountId)).digest('hex').slice(0, 10)}` : '';
    this.statePath = this.remote || this.custom ? null : join(cfg.configDir, `codex-state${suffix}.json`);
    this.availability = { state: 'unknown', message: '尚未检查 Codex 连接', checkedAt: null };
    this.authState = 'unknown';
    this.detectedEmail = ''; this.planType = ''; this.workspaceName = ''; this.chatgptAccountId = '';
  }
  get email() { return this.account?.email || this.detectedEmail || (!this.accountId ? this.cfg.codexEmail : '') || ''; }
  get plan() { return this.account?.plan || this.planType || ''; }
  commands() { return this.commandsList || []; }
  async readAccount() {
    if (this.remote || this.custom) { this.authState = 'ready'; return; }
    const meta = await readCodexAuthMeta(this.dir);
    if (meta.email) this.detectedEmail = meta.email;
    if (meta.plan) this.planType = meta.plan;
    if (meta.accountId) this.chatgptAccountId = meta.accountId;
    if (meta.workspaceName) this.workspaceName = meta.workspaceName;
    this.authState = meta.hasAuth ? 'ready' : 'logged_out';
  }
  async load() {
    await this.readAccount();
    if (!this.statePath) return;
    const saved = await readJson(this.statePath, null);
    if (saved?.meta?.accountId && this.chatgptAccountId && saved.meta.accountId !== this.chatgptAccountId) return;
    if (saved && ['ready', 'authentication_required', 'limit', 'error'].includes(saved.state)) {
      this.availability = { state: saved.state, message: saved.message, checkedAt: saved.checkedAt || null };
    }
    if (saved?.meta) {
      if (!this.workspaceName && saved.meta.workspaceName) this.workspaceName = saved.meta.workspaceName;
      if (!this.detectedEmail && saved.meta.email) this.detectedEmail = saved.meta.email;
      if (!this.planType && saved.meta.plan) this.planType = saved.meta.plan;
      if (!this.chatgptAccountId && saved.meta.accountId) this.chatgptAccountId = saved.meta.accountId;
    }
  }
  async saveState() {
    if (!this.statePath) return;
    const meta = (this.workspaceName || this.detectedEmail || this.chatgptAccountId)
      ? { workspaceName: this.workspaceName, email: this.detectedEmail, plan: this.planType, accountId: this.chatgptAccountId } : null;
    await writeJsonAtomic(this.statePath, meta ? { ...this.availability, meta } : this.availability);
  }
  async setAvailability(state, message) {
    this.availability = { state, message, checkedAt: new Date().toISOString() };
    await this.saveState();
    return this.availability;
  }
  noteFailure(error) {
    if (this.custom) return this.setAvailability('error', 'Codex 服务商检查失败，请核对配置、模型和 API Key');
    if (AUTH_ERROR.test(error.message)) return this.setAvailability('authentication_required', 'Codex 登录已失效，请通过官方 ChatGPT 登录重新授权');
    if (LIMIT_REACHED.test(error.message)) return this.setAvailability('limit', 'Codex 额度已用完');
    return this.setAvailability('error', this.remote ? `Codex 暂不可用：${error.message}` : 'Codex 连接未通过检查');
  }
  async read(client) {
    const [account, models, skills, collab] = await Promise.all([
      this.custom ? null : client.request('account/read'),
      this.custom ? { data: [{ model: this.cfg.codexProviderModel }] } : client.request('model/list', { includeHidden: false }),
      client.request('skills/list', {}).catch(() => null),
      client.request('collaborationMode/list', {}).catch(() => null),
    ]);
    if (!this.custom && account.account?.type !== 'chatgpt') throw new Error('Codex 需要登录指定的 ChatGPT 订阅账号');
    if (!this.remote && !this.accountId && this.cfg.codexEmail && account?.account?.email?.toLowerCase() !== this.cfg.codexEmail.toLowerCase()) throw new Error('Codex 登录账号与配置的 ChatGPT 账号不一致');
    this.models = codexModels(models.data);
    if (!this.models.length) throw new Error('Codex 没有返回可用模型');
    this.defaultModel = models.data.find((m) => m.isDefault)?.model || this.models[0].value;
    this.commandsList = codexCommands(skills);
    this.collaborationModes = Array.isArray(collab?.data) ? collab.data : [];
    const workspaceName = account?.account?.workspaceName || this.workspaceName || '';
    const chatgptAccountId = account?.workspaceRouting?.chatgptAccountId || this.chatgptAccountId || '';
    if (!this.custom) {
      const prevMeta = `${this.workspaceName}|${this.detectedEmail}|${this.planType}|${this.chatgptAccountId}`;
      this.detectedEmail = account.account.email || this.detectedEmail;
      this.planType = account.account.planType || this.planType;
      this.workspaceName = workspaceName;
      this.chatgptAccountId = chatgptAccountId;
      this.authState = 'ready';
      if (this.statePath && prevMeta !== `${this.workspaceName}|${this.detectedEmail}|${this.planType}|${this.chatgptAccountId}`) {
        this.saveState().catch(() => {});
      }
    }
    this.account = this.custom ? { email: '', plan: this.defaultModel, provider: this.custom }
      : { email: account.account.email, plan: account.account.planType, ...(workspaceName ? { workspaceName, organization: workspaceName } : {}), ...(chatgptAccountId ? { accountId: chatgptAccountId } : {}), provider: 'ChatGPT / Codex' };
    this.fetchedAt = new Date().toISOString();
    this.version = client.info?.userAgent?.match(/^[^/\s]+\/(\d+\.\d+\.\d+[^\s]*)/)?.[1] || null;
  }
  /** Who is signed in, for plan-usage.js: the same person in the same workspace has the same limits. */
  get who() { return !this.custom && this.email ? ['codex', this.email, this.chatgptAccountId].join('|') : null; }
  /** How much of the plan is used: the one request that asks OpenAI (plan-usage.js decides when). */
  async readUsage() {
    if (this.custom) return codexUsage(null);
    if (!this.account) await this.refresh(); // a reset card is tied to the e-mail it belongs to
    const client = new CodexClient(this.cfg, { codexHome: this.dir });
    try {
      await client.open();
      const raw = await client.request('account/rateLimits/read');
      if (raw?.accountId && !this.chatgptAccountId) { this.chatgptAccountId = raw.accountId; this.account.accountId = raw.accountId; }
      return codexUsage(raw, this.account.email);
    } catch (error) {
      throw /\b429\b|too many requests/i.test(error.message) ? Object.assign(error, { refused: true }) : error;
    } finally { await client.close(); }
  }
  async resetCredit(request) {
    if (this.custom) return 'nothingToReset';
    if (this.resetting) return 'busy';
    this.resetting = true;
    let client;
    try {
      client = new CodexClient(this.cfg, { codexHome: this.dir });
      await client.open();
      const outcome = await consumeCodexReset(client, request, this.remote || this.accountId ? '' : this.cfg.codexEmail);
      if (outcome === 'reset' || outcome === 'alreadyRedeemed') {
        this.heldUntil = 0;
        if (this.remote && this.availability.state === 'error') await this.setAvailability('unknown', '额度已重置，等待重新检查');
      }
      return outcome;
    } finally {
      this.resetting = false;
      await client?.close().catch(() => {});
    }
  }
  refresh() {
    if (this.probing) return this.probing;
    this.probing = (async () => { const client = new CodexClient(this.cfg, { codexHome: this.dir }); try { await client.open(); await this.read(client); } finally { await client.close(); } })().finally(() => { this.probing = null; });
    return this.probing;
  }
  info() { return this.account ? { account: this.account, version: this.version, fetchedAt: this.fetchedAt } : null; }
  async get({ force = false } = {}) { if (force || !this.account || Date.now() - Date.parse(this.fetchedAt) > FRESH_MS) await this.refresh(); return this.info(); }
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
      let client;
      try {
        client = new CodexClient(this.cfg, { codexHome: this.dir, onNotification: (method, params) => { if (method === 'item/agentMessage/delta') text += params.delta; } });
        await client.open(); await this.read(client);
        const checked = await client.startThread({ model: this.defaultModel, cwd: this.cfg.claudeCwd, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true });
        if (this.custom && (checked.modelProvider !== this.custom || checked.model !== this.defaultModel)) throw new Error('服务商或模型不匹配');
        await client.turn([{ type: 'text', text: 'Reply with exactly MAMBABOT_READY. Do not use tools.' }], {}, 60000);
        if (text.trim() !== 'MAMBABOT_READY') throw new Error('Codex 未返回连接检查结果');
        return await this.setAvailability('ready', this.custom ? `Codex · ${this.custom} / ${this.defaultModel} 连接检查通过` : 'Codex 服务器连接检查通过');
      } catch (error) { return await this.noteFailure(error); } finally { await client?.close(); }
    })().finally(() => { this.checking = null; });
    return this.checking;
  }
}

export class CodexRunner {
  constructor(manager) { this.manager = manager; this.name = 'Codex'; this.key = 'codex'; }
  start(conv, message, content, opts = {}) {
    const manager = this.manager;
    if (manager.shuttingDown) throw new Error('服务正在重启');
    const input = codexInput(content);
    const remote = opts.remote || null;
    message.provider = 'codex';
    if (opts.account && !remote) message.account = opts.account;
    if (remote) message.machine = remote.host;
    const run = this.newRun({ id: opts.runId || randomUUID(), conv, msg: message, cwd: remote ? remote.cwd : opts.cwd || manager.cfg.claudeCwd, remote });
    run.account = opts.account ?? null;
    run.codexHome = opts.codexHome || manager.cfg.codexHome;
    run.codexService = opts.codexService || null;
    run.effort = opts.effort || null;
    run.serviceTier = opts.serviceTier || null;
    this.follow(run, this.execute(run, input, opts));
    return run;
  }
  newRun(base) {
    return Object.assign(this.manager.newRun(base), {
      backend: this, queued: [], steered: new Map(), steerUnsupported: false,
      toolIndex: new Map(), items: new Map(), textByItem: new Map(), textPart: new Map(), agents: new Map(), compactIndex: new Map(),
      usage: null, inTurn: false, turnEnd: null, effort: null, serviceTier: null, compacting: false,
    });
  }
  follow(run, work) {
    const { manager } = this; const { remote } = run;
    work.catch((error) => {
      if (run.detached) return;
      if (!run.stopRequested && !run.terminated && AUTH_ERROR.test(error.message)) (remote ? remote.service : run.codexService || manager.catalog?.codex)?.noteFailure(error).catch(() => {});
      const why = remote && (remote.explain?.(run.client?.stderr || run.stderr, run.client?.child?.exitCode, run.child) || null);
      if (!run.finished) { run.translator.result = { subtype: 'error', is_error: true, result: why || error.message }; manager.finish(run, 1); }
    }).finally(() => { if (!run.detached) run.client?.close(); });
  }
  connect(run, opts) {
    const { manager } = this;
    const cfg = run.remote ? { ...manager.cfg, codexSpawn: run.remote.spawn, codexExplain: run.remote.explain } : manager.cfg;
    const client = new CodexClient(cfg, { cwd: run.cwd, codexHome: run.codexHome || cfg.codexHome, ...opts, runId: run.id, onBytes: followOutput(manager, run),
      start: manager.localHost && ((bin, args, o) => manager.localHost.spawn(bin, args, { ...o, id: run.id, autoAck: false })),
      onNotification: (method, params) => this.update(run, method, params), onRequest: (method, params, id) => this.permission(run, method, params, id) });
    run.client = client; run.child = client.child; manager.watchLink(run);
    client.child.on('close', (code) => { if (!run.finished) { run.stderr = client.stderr; manager.finish(run, code ?? 1); } });
    return client;
  }
  async execute(run, input, opts) {
    const manager = this.manager;
    const registry = !run.remote && manager.extensions;
    const targetProject = opts.project ? { ...opts.project, dir: run.cwd } : null;
    const extensionPlan = registry ? await registry.codexPlan(targetProject, run.id, run.account) : null;
    run.extensionProject = opts.project?.id || null;
    if (run.stopRequested || run.terminated) return manager.finish(run, 0);
    const client = this.connect(run, { servers: opts.mcpServers || [], permissionMode: opts.permissionMode, extensionPlan });
    await client.open();
    if (opts.poolIdentity) {
      // A profile can be signed into another workspace between selection and
      // launch. Verify the process that will receive the task, before threads.
      const { account, workspaceRouting } = await client.request('account/read');
      const workspace = workspaceRouting?.chatgptAccountId || (await readCodexAuthMeta(run.codexHome)).accountId;
      if (account?.type !== 'chatgpt' || !workspace || !account.email
        || poolIdentity(['codex', account.email, workspace].join('|')) !== opts.poolIdentity) {
        throw new Error('账号池登录身份已变更，未发送任务');
      }
      await run.recorded;
    }
    if (registry) await registry.verify(client, run.cwd, extensionPlan);
    if (run.stopRequested || run.terminated) return manager.finish(run, 0);
    const user = run.conv.messages.find((m) => m.id === run.msg.parentId);
    const plan = opts.thread || codexThreadPlan(run.conv, user?.parentId, run.remote?.host || null, run.account);
    const prior = pathTo(run.conv, user?.parentId).filter((m) => m.role === 'assistant').at(-1);
    const priorTier = prior?.requested?.serviceTier || null;
    const tierParam = run.serviceTier ? { serviceTier: run.serviceTier } : (priorTier ? { serviceTier: null } : {});
    const base = {
      model: opts.model, cwd: run.cwd, ...tierParam,
      ...(!run.remote && manager.cfg.codexProvider ? { modelProvider: manager.cfg.codexProvider, model: manager.cfg.codexProviderModel } : {}),
      ...codexPermissions(opts.permissionMode, { noSandbox: run.remote?.os === 'windows' }),
      developerInstructions: `${manager.handoff(opts.permissionMode || 'manual', run.cwd, opts.project, 'codex', run.remote)}\n你是 Codex。需要向所有者提问时，直接在回复里提出，不调用结构化 request_user_input。`,
    };
    const own = manager.cliSettings?.codexConfig();
    const config = opts.contextLimit ? { ...own, model_context_window: opts.contextLimit } : own;
    const call = (fn, p) => fn(config ? { ...p, config } : p).catch((error) => {
      if (!config || client.exited || !/configuration/i.test(error.message)) throw error;
      run.translator.pushPart({ type: 'notice', text: `这一版 Codex 不接受 CLI 设置${opts.contextLimit ? '或上下文额度' : ''}里的某一项，这条回复先不用：${error.message.split('\n')[0].slice(0, 200)}` });
      return fn(p);
    });
    let thread = null;
    try {
      if (plan.mode === 'resume') thread = await call((p) => client.resumeThread(p), { ...base, threadId: plan.threadId });
      else if (plan.mode === 'fork') thread = await call((p) => client.forkThread(p), { ...base, threadId: plan.threadId, lastTurnId: plan.lastTurnId, ephemeral: false });
    } catch (error) {
      manager.log.warn(`Codex 线程无法续接 thread=${plan.threadId}: ${error.message}`);
      if (client.exited || client.failure) throw error;
    }
    const continued = Boolean(thread);
    if (!thread) thread = await call((p) => client.startThread(p), { ...base, ephemeral: false });
    if (opts.poolIdentity && thread.model !== opts.model) throw new Error('账号池返回了不同的模型，未发送任务');
    if (base.modelProvider && (thread.modelProvider !== base.modelProvider || thread.model !== base.model)) throw new Error('Codex 服务商或模型不匹配，未发送消息');
    run.msg.codexThreadId = client.threadId; run.msg.codexPersistent = true;
    run.conv.tips = { ...(run.conv.tips || {}), [`codex:${client.threadId}`]: run.msg.id };
    run.translator.noteModel(thread.model || opts.model);
    let turn;
    if (opts.compact) {
      if (!continued) throw new Error('这个对话还没有可压缩的 Codex 上下文');
      run.compacting = true;
      turn = client.compact();
    } else {
      const carried = continued ? null : await carryOver(run.conv, user?.parentId, { uploads: manager.uploads, header: '以下是当前分支的可见文字历史：', to: { provider: 'codex', account: run.account ?? null, machine: run.remote?.host || null }, toName: this.name });
      if (carried?.part) run.translator.pushPart(carried.part);
      turn = this.turn(run, carried ? [...codexInput(carried.blocks), ...input] : input);
    }
    startCheckpoint(manager, run);
    return this.turns(run, turn);
  }
  turn(run, input) {
    const params = { ...(run.effort ? { effort: run.effort } : {}), ...(run.serviceTier ? { serviceTier: run.serviceTier } : {}) };
    return run.client.turn(input, params);
  }
  async turns(run, turn) {
    const { manager } = this;
    for (;;) {
      const completedTurn = await turn;
      if (run.detached) return;
      await settleSteeredAfterTurn(manager, run, completedTurn);
      if (run.detached) return;
      if (!run.queued.length || run.stopRequested || run.terminated || run.steering) break;
      const { entry, input } = run.queued.shift();
      run.msg.queued = (run.msg.queued || []).filter((x) => x.id !== entry.id);
      run.translator.pushPart({ type: 'followup', ...entry }); manager.emit(run, { type: 'meta', queued: run.msg.queued });
      run.turnEnd = null;
      turn = this.turn(run, input);
    }
    const total = run.usage;
    run.translator.handle({ type: 'result', subtype: 'success', is_error: false, ...(total ? { modelUsage: { [run.msg.modelUsed || run.msg.requested?.model]: {
      inputTokens: Math.max(0, total.inputTokens - (total.cachedInputTokens || 0)), cacheReadInputTokens: total.cachedInputTokens || 0,
      outputTokens: total.outputTokens, contextWindow: run.msg.codexUsage.modelContextWindow,
    } } } : {}) });
    manager.finish(run, 0);
  }
  snapshot(run) {
    const { effort, serviceTier, queued, steerUnsupported, usage, inTurn, turnEnd, compacting } = run;
    return {
      client: run.client.state(), effort, serviceTier, queued, steered: snapshotSteered(run), steerUnsupported,
      usage, inTurn, turnEnd, compacting, extensionProject: run.extensionProject,
      toolIndex: [...run.toolIndex], items: [...run.items], textByItem: [...run.textByItem], textPart: [...run.textPart], agents: [...run.agents], compactIndex: [...run.compactIndex],
      approvals: [...run.approvals].map(([id, { index, requestId, method, params }]) => ({ id, index, requestId, method, params })),
    };
  }
  rejoin(run, { client: was, approvals, toolIndex, items, textByItem, textPart = [], agents = [], compactIndex, steered = [], serviceTier = null, steerUnsupported = false, ...state }, child, { service = null } = {}) {
    Object.assign(run, state, {
      serviceTier, steerUnsupported, codexService: service, account: run.msg?.account ?? null,
      toolIndex: new Map(toolIndex), items: new Map(items), textByItem: new Map(textByItem), compactIndex: new Map(compactIndex),
      textPart: new Map(textPart), agents: new Map(agents),
    });
    const client = this.connect(run, { child });
    rejoinSteered(this.manager, run, client, steered);
    for (const { id, ...a } of approvals) {
      client.serverRequests.add(a.requestId);
      const paths = filesOfItem(run.items.get(a.params.itemId));
      this.hold(run, id, a, (result) => this.giveHeld(run, a.requestId, run.held.after(a.requestId, paths, result)));
    }
    this.follow(run, this.turns(run, client.rejoin(was, run.turnEnd)));
  }
  update(run, method, params) {
    if (run.finished) return;
    // Some CLI items have no rendered part. Unknown actions must not be replayed.
    if (run.msg.scheduledTaskId && (method === 'item/started' || method === 'item/completed')
      && !READ_ONLY_ITEMS.has(params.item?.type)) run.msg.poolUnsafe = true;
    if (method === 'thread/tokenUsage/updated' && run.inTurn && params.tokenUsage?.last) run.usage = sumUsage(run.usage, params.tokenUsage.last);
    run.textPart ||= new Map(); run.agents ||= new Map();
    noteSubAgents(run, method, params);
    if (ofSubAgent(run.client, params) && (method === 'thread/tokenUsage/updated' || updateSubAgent(run, method, params))) return;
    if (method === 'turn/started') {
      run.inTurn = true;
      flushQueuedSteers(this.manager, run);
    }
    if (method === 'mcpServer/startupStatus/updated') this.manager.onMcp?.(run, [params]);
    // The plan's own windows; other `limitId`s count single features.
    if (method === 'account/rateLimits/updated' && [undefined, null, 'codex'].includes(params.rateLimits?.limitId)) this.manager.onPlanUsage?.(run, codexUsage(params));
    if (method === 'turn/completed') {
      run.inTurn = false;
      if (params.threadId === run.client.threadId) {
        const { id, status, error } = params.turn;
        run.turnEnd = { id, status, error };
        run.msg.codexTurnId = id;
      }
    }
    if (method === 'item/agentMessage/delta') {
      run.textByItem.set(params.itemId, (run.textByItem.get(params.itemId) || '') + params.delta);
      appendMain(run, params.itemId, params.delta);
    }
    if (method === 'thread/tokenUsage/updated') {
      const prev = run.msg.codexUsage || {};
      const next = params.tokenUsage || {};
      run.msg.codexUsage = { ...prev, ...next, last: next.last || prev.last || null, modelContextWindow: next.modelContextWindow || prev.modelContextWindow || null };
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
      noteCodexItem(this.manager.turnFiles, run, item, { completed, at: params.completedAtMs || Date.now() });
      if (completed) run.items.delete(item.id); else run.items.set(item.id, item);
      if (item.type === 'userMessage') {
        handleUserMessageEcho(this.manager, run, item);
      } else if (item.type === 'contextCompaction') {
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
        if (item.text && item.text.startsWith(seen) && item.text.length > seen.length) { appendMain(run, item.id, item.text.slice(seen.length)); run.textByItem.set(item.id, item.text); }
        if (completed) { run.textByItem.delete(item.id); run.textPart.delete(item.id); }
      } else if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall'].includes(item.type)) {
        let index = run.toolIndex.get(item.id);
        if (index === undefined) {
          index = run.translator.pushPart({ type: 'tool', id: item.id, name: item.type, summary: clip(item.command || (item.server ? `${item.server} · ${item.tool}` : item.type), 180), state: 'running', at: new Date().toISOString() });
          run.toolIndex.set(item.id, index);
        }
        const part = run.msg.parts[index];
        part.state = completed ? (['failed', 'declined'].includes(item.status) ? 'error' : 'done') : 'running';
        if (item.type === 'mcpToolCall' && /^[\w.-]{1,100}$/.test(item.server)) {
          const result = !completed ? 'running' : item.status === 'declined' ? 'declined'
            : item.error || item.result?.isError || item.status === 'failed' ? 'error'
              : item.status === 'completed' ? 'done' : 'unknown';
          part.extension = { name: item.server, projectId: run.extensionProject || null, runtime: runtimeId('codex', run.account, run.remote?.host), result };
          if (completed && !run.remote && run.extensionProject && missingTool(item)) part.extension.missing = item.tool;
          if (completed) this.manager.extensions?.recordCall(part.extension);
        }
        part.detail = clip(safeJson(item.arguments || item.changes || item.action || {}));
        part.output = clip(item.aggregatedOutput || item.error?.message || (item.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
        if (Number.isInteger(item.exitCode)) part.exitCode = item.exitCode;
        run.translator.updatePart(index);
      }
    }
    if (method === 'item/commandExecution/outputDelta') {
      const index = run.toolIndex.get(params.itemId);
      if (index !== undefined) {
        const part = run.msg.parts[index];
        part.output = appendToolText(part.output || '', params.delta);
        this.showOutput(run, index);
      }
    }
    if (method === 'serverRequest/resolved') for (const [id, a] of run.approvals) if (a.requestId === params.requestId) this.resolveApproval(run, id, 'expired');
  }
  /** An update holds all output so far, so a chatty command is shown a few times a second at most. */
  showOutput(run, index) {
    run.outputDue ??= new Set();
    if (run.outputDue.has(index)) return;
    run.outputDue.add(index);
    setTimeout(() => {
      run.outputDue.delete(index);
      if (!run.finished && !run.detached) run.translator.updatePart(index);
    }, OUTPUT_EVERY_MS).unref();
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
    if (mcpApproval && params.serverName === 'assistant-tasks' && typeof params._meta.tool_name === 'string'
      && isSafeTaskTool(`mcp__assistant-tasks__${params._meta.tool_name}`)) return result(true);
    return new Promise((resolve) => {
      const id = randomUUID();
      const item = run.items.get(params.itemId);
      const index = run.translator.pushPart({ type: 'approval', id, tool: command ? 'Codex command' : file ? 'Codex file change' : mcpApproval ? `${params.serverName} · ${params._meta.tool_name}` : 'Codex permission',
        summary: clip(params.command || params.reason || params.message || questions.map((q) => q.question).join(' '), 240),
        detail: clip(safeJson({ ...params, ...(item ? { item } : {}) })), state: 'pending', canAllowForRun: false });
      this.hold(run, id, { index, requestId, method, params }, (answer) => resolve(run.held.after(requestId, filesOfItem(item), answer)));
    });
  }
  /** An answer from before a restart: the client was not asked for it, so it does not wait for it by itself. */
  giveHeld(run, requestId, answer) {
    run.client.serverRequests.add(requestId);
    Promise.resolve(answer).then((result) => run.client.answer(requestId, result));
  }
  hold(run, id, approval, resolve) {
    const timer = setTimeout(() => this.resolveApproval(run, id, 'expired'), this.manager.cfg.approvalTimeoutMs);
    run.approvals.set(id, { ...approval, resolve, result: approvalOf(approval.method, approval.params).result, timer });
    this.manager.onApprovalChange?.(run, id, run.msg.parts[approval.index]);
  }
  resolveApproval(run, id, decision) {
    const approval = run.approvals.get(id); if (!approval) return false;
    run.approvals.delete(id); clearTimeout(approval.timer);
    run.watchdog?.touch();
    const allow = decision === 'allow' || decision === 'allow_run';
    run.msg.parts[approval.index].state = decision === 'expired' ? 'expired' : allow ? 'allowed' : 'denied';
    run.translator.updatePart(approval.index); approval.resolve(approval.result(allow));
    this.manager.onApprovalChange?.(run, id, run.msg.parts[approval.index]);
    if (!run.approvals.size) flushQueuedSteers(this.manager, run);
    return true;
  }
  followup(run, entry, content) {
    if (run.finished || run.stopRequested || run.terminated || run.steering) return false;
    const input = codexInput(content);
    if (canLiveSteer(run)) return dispatchSteer(this.manager, run, entry, input);
    run.queued.push({ entry, input });
    run.msg.queued = [...(run.msg.queued || []), entry];
    this.manager.emit(run, { type: 'meta', queued: run.msg.queued });
    return true;
  }
  drainQueued(run) { return drainCodexQueued(this.manager, run); }
  withdrawQueued(run, id) { return withdrawCodexQueued(this.manager, run, id); }
  cancel(run) {
    run.terminated = true;
    if (run.client?.threadId && run.client.turnId) run.client.request('turn/interrupt', { threadId: run.client.threadId, turnId: run.client.turnId }).catch(() => {});
    run.killTimers.push(setTimeout(() => run.client?.close(), this.manager.cfg.stopGraceMs));
    run.killTimers.push(setTimeout(() => run.child?.kill('SIGKILL'), this.manager.cfg.stopGraceMs * 2));
  }
}
