import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { buildGeminiEnv, detectGeminiFlavor } from './gemini-protocol.js';
import { closeChildTree, eachLine, managedSpawnOptions } from './proc.js';
import { APP_VERSION } from './version.js';

const MAX_LINE = 16 * 1024 * 1024;

/** One Antigravity (or Gemini) CLI process, spoken to in ACP (JSON-RPC, one message a line). */
export class AcpClient {
  /**
   * @param start  (bin, args, { cwd, env }) → child, to run the CLI some other way than as a
   *   child of this process; `child` is one that already runs (a reply found after a restart)
   * @param onBytes  (n) → called before each line, with its length; false leaves the line alone
   */
  /**
   * `cfg.geminiSpawn` set: `agy` on one of the owner's other computers (remote-runtimes.js), with
   * that computer's own login; `cwd` is a path there. `servers` may be a function, read when the
   * session opens (a remote run's MCP address is known once its process is there).
   */
  constructor(cfg, {
    cwd = cfg.remoteCwd ? cfg.remoteCwd() : cfg.claudeCwd, geminiDir = cfg.geminiDir, servers = [], bypass = false,
    onUpdate = () => {}, onRequest = null, start = null, child = null, onBytes = () => true, runId = undefined,
  } = {}) {
    this.pending = new Map();
    this.serial = 0;
    this.stderr = '';
    this.onUpdate = onUpdate;
    this.onRequest = onRequest;
    // The running turn: the id of its request and, once it has ended, what was answered.
    this.promptId = null;
    this.promptEnd = null;
    this.child = child || this.launch(cfg, { cwd, dir: geminiDir || cfg.geminiDir, bypass, start, runId });
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (s) => { this.stderr = (this.stderr + s).slice(-4000); });
    this.child.on('error', (err) => this.fail(err));
    this.child.on('close', (code) => {
      this.exited = true;
      this.fail(new Error(cfg.geminiExplain?.(this.stderr, code) || 'Antigravity CLI 连接已关闭'));
    });
    eachLine(this.child.stdout, (line, bytes) => { if (onBytes(bytes)) this.onLine(line); }, {
      max: MAX_LINE,
      onTooLong: () => { this.fail(new Error('Antigravity 协议消息过大')); this.close(); },
    });
    this.cwd = cwd;
    this.servers = servers;
  }

  launch(cfg, { cwd, dir, bypass, start, runId }) {
    if (cfg.geminiSpawn) {
      const args = ['acp', '--disable-telemetry', '--process-per-session', ...(bypass ? ['--dangerously-skip-permissions'] : [])];
      return cfg.geminiSpawn(cfg.geminiBin, args, { remoteCwd: cwd, stdio: ['pipe', 'pipe', 'pipe'], runId, autoAck: false });
    }
    const flavor = detectGeminiFlavor(cfg);
    const gcliHome = flavor === 'gemini-cli' && dir ? join(resolve(dir), '.gcli-home') : '';
    const env = buildGeminiEnv(cfg, gcliHome ? { HOME: gcliHome, USERPROFILE: gcliHome, GEMINI_CLI_HOME: resolve(dir) } : {});
    const args = flavor === 'gemini-cli'
      ? [...(cfg.geminiPrefixArgs || []), ...(cfg.geminiAcpArgs || ['--experimental-acp']), ...(bypass ? ['--yolo'] : [])]
      : [...(cfg.geminiPrefixArgs || []), 'acp', '--gemini-dir', dir, '--disable-telemetry', '--process-per-session', ...(bypass ? ['--dangerously-skip-permissions'] : [])];
    return start ? start(cfg.geminiBin, args, { cwd, env }) : spawn(cfg.geminiBin, args, managedSpawnOptions({ cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }));
  }

  onLine(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method) {
      if (m.id !== undefined) {
        Promise.resolve(this.onRequest?.(m.method, m.params, m.id)).then(
          (result) => this.answer(m.id, result),
          () => this.write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Unsupported client request' } }),
        );
      } else if (m.method === 'session/update') this.onUpdate(m.params?.update || {});
      return;
    }
    const error = m.error && (m.error.message || 'Antigravity ACP 请求失败');
    if (m.id === this.promptId) {
      this.promptId = null;
      this.promptEnd = error ? { error } : { result: m.result };
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (error) p.reject(new Error(error));
    else p.resolve(m.result);
  }

  write(m) { if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(m)}\n`); }
  answer(id, result) { this.write({ jsonrpc: '2.0', id, result: result ?? { outcome: { outcome: 'cancelled' } } }); }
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

  /** One turn; resolves with its result. */
  prompt(sessionId, prompt) {
    const turn = this.request('session/prompt', { sessionId, prompt }, 0);
    this.promptId = this.serial;
    this.promptEnd = null;
    return turn;
  }

  /** What a later server process needs to go on with the running turn, and how it does. */
  state() { return { serial: this.serial, promptId: this.promptId, promptEnd: this.promptEnd }; }
  rejoin({ serial, promptId, promptEnd }) {
    Object.assign(this, { serial, promptId, promptEnd });
    if (promptEnd) return promptEnd.error ? Promise.reject(new Error(promptEnd.error)) : Promise.resolve(promptEnd.result);
    return new Promise((resolveReq, reject) => this.pending.set(promptId, { resolve: resolveReq, reject, timer: null }));
  }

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
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'mambabot', version: APP_VERSION },
    });
    const caps = this.info?.agentCapabilities || {};
    const canAppend = Boolean(caps._meta?.antigravity?.systemPrompt?.append);
    const canResume = Boolean(caps.sessionCapabilities?.resume || caps.loadSession);
    const canFork = Boolean(caps.sessionCapabilities?.fork);
    const base = {
      cwd: this.cwd, mcpServers: typeof this.servers === 'function' ? this.servers() : this.servers,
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
