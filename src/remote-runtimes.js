import { sshFailure, connectionMessage, operationError, connectionStage, launcherError } from './ssh-diagnostics.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { copyTimeout, lanes } from './lanes.js';
import { managedSpawnOptions, reapTree } from './proc.js';
import { AttachmentPull } from './attachment-pull.js';
import { readSshHosts } from './ssh-config.js';
import { AccountService } from './account.js';
import { isClaudeAuthenticated } from './claude-accounts.js';
import { CodexService } from './codex.js';
import { GeminiService } from './gemini.js';
import { normalizeModels } from './models.js';
import { launcherCommand, launcherInput } from './remote-launcher.js';
import { DurableChild, HOST_VERSION, HostConnection } from './run-link.js';
import { REMOTE_BIN } from './runtimes.js';
import { acpAdapter } from './acp-adapters.js';
import { AcpService } from './acp-service.js';
import {
  ACCOUNT_FAILURE, CLI_NAME, REMOTE_FEATURES, REMOTE_TOOLS, TOOL_NAME, explainRemote, shortVersion,
} from './remote-meta.js';

export { ACCOUNT_FAILURE, REMOTE_FEATURES, REMOTE_TOOLS, TOOL_NAME, explainRemote, shortVersion };

// Remote runtimes (跨电脑运行): a reply can run on one of the owner's own computers instead of
// this server, so the Claude Code / Codex / Antigravity logged in THERE does the work (its plan limits, its
// files, its tools). The page still talks to this server; this server reaches the computer with
// an SSH alias that already exists in ~/.ssh/config and relays the CLI's JSON stream both ways.
//
// Nothing is installed on the computer: every connection brings the launcher with it
// (remote-launcher.js). A reply's CLI belongs to a run host over there (run-host.cjs), so it
// keeps working when the connection drops and is picked up again from the exact byte; account
// and model checks are short-lived and end with their connection. Arguments never pass through
// the remote shell (Windows PowerShell 5.1 mangles quotes), so a long system prompt is safe.
//
// Which computers take part is the owner's choice (设备监控 → 接入 AI); which CLIs each offers is
// found out by a probe (launcher `probe` mode): the CLIs on PATH (or npm's shims) and versions.
// Services are named as here (`claude`, `codex`, `gemini`); the command there is REMOTE_BIN's.

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROBE_TIMEOUT_MS = 60 * 1000;
const UPDATE_TIMEOUT_MS = 11 * 60 * 1000;
const STATUS_TTL_MS = 10 * 60 * 1000;
const OFFLINE_TTL_MS = 2 * 60 * 1000;
const MAX_HOSTS = 20;
const FAILURE_HOLD_MS = 5 * 60 * 1000;

const PLATFORM_OS = { win32: 'windows', linux: 'linux', darwin: 'macos', freebsd: 'linux' };
/** Added to a remote `agy`'s environment: no update of itself while it serves a reply. */
const AGY_ENV = { NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1' };

export class RemoteHosts {
  constructor(cfg, log = console, { spawnImpl = spawn } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.spawnImpl = spawnImpl;
    this.file = join(cfg.dataDir, 'remote-runtimes.json');
    this.sshBin = cfg.remoteSshBin || cfg.monitorSshBin || 'ssh';
    this.sshPrefixArgs = cfg.remoteSshPrefixArgs || cfg.monitorSshPrefixArgs || [];
    this.sshConfigPath = cfg.sshConfigPath || join(homedir(), '.ssh', 'config');
    this.items = [];
    this.pull = new AttachmentPull(cfg.attachmentOrigin, this);
    this.enabled = REMOTE_TOOLS.filter((id) => !acpAdapter(id) || cfg.remoteAcpProviders?.includes(id));
    this.patience = () => 0; // (host) → ms a new reply may wait for it to come back (link-watch.js)
    this.status = new Map(); // host → { at, online, error, os, home, hostname, tools, probing }
    this.onChange = null;
    // This server's port, which a remote run's tunnel leads to (server.js knows the one in use).
    this.tunnelPort = () => cfg.port;
  }

  async load() {
    const data = await readJson(this.file, {});
    this.items = (Array.isArray(data.hosts) ? data.hosts : [])
      .filter((h) => h && ALIAS_RE.test(h.host))
      .map((h) => ({
        host: h.host, name: String(h.name || h.host).slice(0, 40), addedAt: h.addedAt || null,
        // The CLIs the last successful probe found, so the picker keeps them while it is offline.
        tools: (Array.isArray(h.tools) ? h.tools : []).filter((t) => this.enabled.includes(t)),
      }));
  }

  save() {
    return writeJsonAtomic(this.file, { hosts: this.items });
  }

  get(host) {
    return this.items.find((h) => h.host === host) || null;
  }

  list() {
    return this.items.map((h) => this.view(h));
  }

  view(h) {
    const s = this.status.get(h.host) || {};
    return {
      host: h.host, name: h.name, online: s.online ?? null, stage: s.stage || null, error: s.error || '', os: s.os || null,
      sftpRates: { ...lanes.of(h.host).rates },
      hostname: s.hostname || null, probing: Boolean(s.probing), checkedAt: s.at ? new Date(s.at).toISOString() : null,
      tools: Object.fromEntries(this.enabled.map((t) => [t, s.tools?.[t] ? { name: CLI_NAME[t], version: shortVersion(s.tools[t].version), ok: s.tools[t].ok } : null])),
    };
  }

  async sshAliases() {
    return readSshHosts(this.sshConfigPath);
  }

  async add(host, name = '') {
    if (!ALIAS_RE.test(host)) throw Object.assign(new Error('请选择 ~/.ssh/config 里的 Host 别名'), { status: 400 });
    if (!(await this.sshAliases()).includes(host)) throw Object.assign(new Error(`~/.ssh/config 里没有 Host ${host}`), { status: 400 });
    if (this.get(host)) return this.get(host);
    if (this.items.length >= MAX_HOSTS) throw Object.assign(new Error(`最多接入 ${MAX_HOSTS} 台电脑`), { status: 400 });
    const h = { host, name: String(name || host).replace(/\s+/g, ' ').trim().slice(0, 40) || host, addedAt: new Date().toISOString(), tools: [] };
    this.items.push(h);
    await this.save();
    return h;
  }

  async rename(host, name) {
    const h = this.get(host);
    if (!h) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    const n = String(name || '').replace(/\s+/g, ' ').trim();
    if (!n || n.length > 40) throw Object.assign(new Error('名称需要 1–40 个字'), { status: 400 });
    h.name = n;
    await this.save();
    this.onChange?.();
    return h;
  }

  async remove(host) {
    const before = this.items.length;
    this.items = this.items.filter((h) => h.host !== host);
    this.status.delete(host);
    if (this.items.length === before) return false;
    await this.save();
    this.onChange?.();
    return true;
  }

  sshArgs(host, command) {
    return [
      ...this.sshPrefixArgs, '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '--', host, command,
    ];
  }

  /**
   * Starts `tool` on `host` and returns the local `ssh` child, which carries the CLI's stdin and
   * stdout. `cwd` is a path on that computer (its home when empty); `env` is added to the remote
   * user's own environment (this server's is never sent), `unset` removed from it.
   */
  spawn(host, tool, args, { cwd = '', env = {}, unset = [], stdio = ['pipe', 'pipe', 'pipe'], os = null } = {}) {
    const st = this.status.get(host);
    const child = this.spawnImpl(this.sshBin, this.sshArgs(host, launcherCommand(os || st?.os || 'windows')), {
      stdio: ['pipe', stdio[1] ?? 'pipe', stdio[2] ?? 'pipe'],
      env: { ...process.env, LC_ALL: 'C.UTF-8' },
    });
    this.giveWay(host, child);
    child.stdin.on('error', () => {});
    child.stdin.write(launcherInput({ mode: 'run', bin: REMOTE_BIN[tool] || tool, args, cwd: cwd || '', setEnv: env, unset }));
    return child;
  }

  /** File copies wait until this connection to `host` is there. */
  giveWay(host, child) {
    const done = lanes.chat(host);
    child.stdout?.once('data', done);
    child.once('close', done);
    child.once('error', done);
  }

  /** How a reply reaches the run host on `host`: one SSH connection at a time, as often as needed. */
  link(host, version = HOST_VERSION) {
    return {
      version,
      patience: () => this.patience(host),
      connect: ({ start }) => {
        const conn = new HostConnection();
        let child;
        try {
          child = this.spawnImpl(this.sshBin, this.sshArgs(host, launcherCommand(this.status.get(host)?.os || 'windows')), {
            stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C.UTF-8' },
          });
        } catch (err) {
          conn.destroy = () => {};
          queueMicrotask(() => conn.ended({ stderr: err.message, code: -1 }));
          return conn;
        }
        this.giveWay(host, child);
        let stderr = '';
        conn.destroy = () => { child.kill('SIGKILL'); conn.ended({ stderr }); };
        child.stdout.on('data', (chunk) => conn.emit('data', chunk));
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-4000); });
        child.stdin.on('error', () => {});
        child.on('error', (err) => conn.ended({ stderr: err.message, code: -1 }));
        child.on('close', (code) => conn.ended({ stderr, code }));
        child.stdin.write(launcherInput({ mode: 'relay', version, start: start && version === HOST_VERSION }));
        conn.ready(child.stdin);
        return conn;
      },
    };
  }

  /** Attaches to a reply already running on `host` (after this server restarted). */
  attach(host, { id, version, from, ...rest }) {
    return new DurableChild({ id, link: this.link(host, version), from, timing: this.cfg.runLinkTiming, tunnel: () => this.tunnelPort(), ...rest });
  }

  /**
   * A spawn function with the `(bin, args, opts)` shape the CLI wrappers use, bound to one tool.
   * `dropPrefix`: this server's own command prefix (claudePrefixArgs), removed when present.
   * `durable`: the process survives a lost connection (see link) and has a tunnel back to this
   * server (run-host.cjs), which its MCP servers go through. `opts.setEnv` adds to `env`.
   */
  spawner(host, tool, { dropPrefix = [], durable = false, ...extra } = {}) {
    return (_bin, args, opts = {}) => {
      const own = dropPrefix.length && dropPrefix.every((x, i) => args[i] === x) ? args.slice(dropPrefix.length) : args;
      const cwd = opts.remoteCwd ?? extra.cwd ?? '';
      const env = { ...(tool === 'gemini' ? AGY_ENV : {}), ...(extra.env || {}), ...(opts.setEnv || {}) };
      if (!durable) return this.spawn(host, tool, own, { ...extra, env, cwd, stdio: opts.stdio });
      return new DurableChild({
        id: opts.runId || randomUUID(), link: this.link(host), autoAck: opts.autoAck, timing: this.cfg.runLinkTiming,
        tunnel: () => this.tunnelPort(),
        spec: { bin: REMOTE_BIN[tool] || tool, args: own, cwd, setEnv: env, unset: extra.unset || [], tunnel: true },
      });
    };
  }

  /**
   * Copies uploaded files to `~/.mambabot/uploads` on the computer (SFTP), so a remote reply can
   * read them. Returns Map(upload id → path on that computer).
   */
  async upload(host, files) {
    const home = this.homeOf(host);
    if (!home) throw new Error('还没有连上这台电脑，无法传送附件');
    const sep = this.osOf(host) === 'windows' ? '\\' : '/';
    const nameOf = (u) => `${String(u.id).slice(0, 8)}-${String(u.name).replace(/[\0-\x1f"\\/:*?<>|]/g, '_').slice(0, 120)}`;
    const bytes = files.reduce((n, u) => n + (u.size || 0), 0);
    const paths = new Map(files.map((u) => [u.id, [home, '.mambabot', 'uploads', nameOf(u)].join(sep)]));
    const device = this.get(host);
    if (await this.pull.transfer(host, files, nameOf, bytes)) return paths;
    if (this.get(host) !== device) throw new Error('设备接入已变更，请重试');
    const res = await this.sftp(host, [
      '-mkdir .mambabot', '-mkdir .mambabot/uploads',
      ...files.map((u) => `put "${String(u.path).replace(/"/g, '')}" ".mambabot/uploads/${nameOf(u)}"`),
    ], copyTimeout(bytes), bytes, 'put');
    if (res.code !== 0) {
      const name = this.get(host)?.name || host;
      const failure = sshFailure(res);
      throw new Error(failure ? connectionMessage(name, failure) : operationError(res) || `附件传到「${name}」失败`);
    }
    return paths;
  }

  sftp(host, commands, timeoutMs, bytes, direction = 'get') {
    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawnImpl(this.cfg.sftpBin || 'sftp', [
          ...(this.cfg.sftpPrefixArgs || []), ...lanes.options(host, direction), '-b', '-', '-o', 'LogLevel=ERROR', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12',
          '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '--', host,
        ], managedSpawnOptions({ stdio: ['pipe', 'pipe', 'pipe'] }));
      } catch (err) {
        resolve({ code: -1, stderr: err.message });
        return;
      }
      lanes.copy(host, child, bytes, direction);
      let stderr = '';
      let stdout = '';
      let done = false;
      let expired = false;
      const finish = (code, timedOut = false) => { if (!done && (timedOut || !expired)) { done = true; clearTimeout(timer); resolve({ code, stderr, stdout, timedOut }); } };
      const timer = setTimeout(() => { expired = true; reapTree(child).then(() => finish(-1, true)); }, timeoutMs);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { if (stdout.length < 4 * 1024 * 1024) stdout += c; });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { if (stderr.length < 16384) stderr += c; });
      child.on('error', (e) => { stderr += e.message; finish(-1); });
      child.on('close', (code) => finish(code));
      child.stdin.on('error', () => {});
      child.stdin.end(`${commands.join('\n')}\n`);
    });
  }

  /** Which CLIs the computer offers (and whether it answers at all). Cached; `force` re-probes. */
  async probe(host, { force = false } = {}) {
    const h = this.get(host);
    if (!h) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    const st = this.status.get(host) || {};
    this.status.set(host, st);
    const fresh = st.at && Date.now() - st.at < (st.online ? STATUS_TTL_MS : OFFLINE_TTL_MS);
    if (!force && fresh) return this.view(h);
    if (st.probing) return st.probing.then(() => this.view(h));
    st.probing = (async () => {
      // The OS decides how the launcher is started; Windows (PowerShell) is tried first, as both
      // the owner's computers are Windows, then a POSIX shell.
      let res = null;
      for (const os of st.os ? [st.os] : ['windows', 'linux']) {
        res = await this.exec(host, os, { mode: 'probe', tools: this.enabled.map((t) => REMOTE_BIN[t]) });
        if (res.info || res.failure || res.localError) break;
      }
      st.at = Date.now();
      st.stage = connectionStage(res);
      if (res.info) {
        st.online = true;
        st.error = '';
        st.os = PLATFORM_OS[res.info.platform] || 'linux';
        st.home = res.info.home;
        st.hostname = res.info.host;
        st.tools = Object.fromEntries(this.enabled.map((t) => [t, res.info.tools?.[REMOTE_BIN[t]] || null]));
        const tools = this.enabled.filter((t) => st.tools[t]);
        if (this.get(host) && tools.join() !== (this.get(host).tools || []).join()) {
          this.get(host).tools = tools;
          await this.save();
        }
      } else {
        st.online = st.stage ? false : null;
        st.error = res.error;
      }
    })().finally(() => { st.probing = null; this.onChange?.(); });
    await st.probing;
    return this.view(h);
  }

  /**
   * Updates `tool` (the command, e.g. `agy`) on `host` the way it was installed there
   * (run-host.cjs `update`): its own updater, npm or Homebrew; `busyOk`: its own updater may run
   * while the CLI does. Resolves to { ok, method, before, after, out } or { error }.
   */
  async updateTool(host, tool, { pkg = null, self = null, busyOk = false, version = null, registries = [] } = {}) {
    if (!this.get(host)) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    const os = this.osOf(host) || (await this.probe(host), this.osOf(host));
    if (!os) return { ok: false, error: '连不上这台电脑' };
    const res = await this.exec(host, os, { mode: 'update', tool, pkg, self, busyOk, version, registries }, UPDATE_TIMEOUT_MS);
    if (!res.info) return { ok: false, error: res.error || '更新没有返回结果' };
    return res.info;
  }

  /** Only a server-side registry entry can supply a vendor installer. */
  async installTool(host, tool, { pkg, registries = [], installer } = {}) {
    if (!this.get(host)) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    const os = this.osOf(host) || (await this.probe(host), this.osOf(host));
    if (!os) return { ok: false, error: '连不上这台电脑' };
    const res = await this.exec(host, os, { mode: 'install', tool, pkg, registries, installer }, UPDATE_TIMEOUT_MS);
    return res.info || { ok: false, error: res.error || '安装没有返回结果' };
  }

  /** One launcher call that prints a single JSON line (probe, update and install modes). */
  exec(host, os, spec, timeoutMs = PROBE_TIMEOUT_MS) {
    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawnImpl(this.sshBin, this.sshArgs(host, launcherCommand(os)), { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C.UTF-8' } });
      } catch (err) {
        resolve({ error: '无法启动 SSH 客户端', localError: true });
        return;
      }
      let out = '';
      let err = '';
      let done = false;
      const finish = (code, timedOut = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const line = out.split('\n').map((l) => l.trim()).find((l) => l.startsWith('{"mambabot"'));
        let info = null;
        try { info = line ? JSON.parse(line) : null; } catch { info = null; }
        const failure = info ? null : sshFailure({ stderr: err, code, timedOut });
        const localError = !info && operationError({ code, timedOut });
        resolve({
          info, failure, localError,
          error: info ? '' : failure?.detail || localError || launcherError(err) || '远程执行器未返回有效结果',
        });
      };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(-1, true); }, timeoutMs);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c) => { if (out.length < 65536) out += c; });
      child.stderr.on('data', (c) => { if (err.length < 16384) err += c; });
      child.on('error', (e) => { err += e.message; finish(-1); });
      child.on('close', (code) => finish(code));
      child.stdin.on('error', () => {});
      child.stdin.end(launcherInput(spec));
    });
  }

  /** Online with this CLI installed (as of the last probe). */
  has(host, tool) {
    const st = this.status.get(host);
    return Boolean(this.get(host) && st?.online && st.tools?.[tool]);
  }

  osOf(host) {
    return this.status.get(host)?.os || null;
  }

  homeOf(host) {
    return this.status.get(host)?.home || null;
  }
}

class RemoteClaude {
  constructor(owner, host) {
    this.owner = owner;
    this.host = host;
    this.provider = 'claude';
    this.models = [];
    this.fetchedAt = null;
    this.defaultModel = 'default';
    this.availability = { state: 'unknown', message: '正在检查…', checkedAt: null };
    // Account, plan usage and the model list from that computer's own CLI (no model call).
    this.account = new AccountService({
      remote: true, cfg: owner.cfg, log: owner.log, catalog: { update: (raw) => this.update(raw) },
      spawnImpl: owner.hosts.spawner(host, 'claude', { dropPrefix: owner.cfg.claudePrefixArgs || [], env: { NO_COLOR: '1' } }),
    });
  }

  update(raw) {
    const models = normalizeModels(raw);
    if (!models.length) return;
    this.models = models;
    this.fetchedAt = new Date().toISOString();
  }

  set(state, message) {
    this.availability = { state, message, checkedAt: new Date().toISOString() };
    return this.availability;
  }

  async check() {
    const name = this.owner.nameOf(this.host);
    try {
      const d = await this.account.get({ force: true });
      if (!this.models.length) return this.set('error', `「${name}」上的 Claude Code 没有返回模型列表`);
      const a = d.account || {};
      if (!isClaudeAuthenticated(a)) return this.set('authentication_required', `「${name}」上的 Claude Code 还没有登录`);
      return this.set('ready', `「${name}」上的 Claude Code 可用`);
    } catch (err) {
      return this.set('error', explainRemote(name, err.message) || `「${name}」上的 Claude Code 检查失败：${err.message}`);
    }
  }

  get who() { return this.account.who; }
  info() { return this.account.info(); }
  get(opts) { return this.account.get(opts); }
  probe() { return this.account.probe(); }
  readUsage() { return this.account.readUsage(); }
  signInEnds(opts) { return this.account.signInEnds(opts); }
  get takesLogin() { return this.account.takesLogin; }
  commands() { return this.account.commands(); }

  noteFailure() { return Promise.resolve(this.set('error', `「${this.owner.nameOf(this.host)}」上的 Claude Code 登录可能已失效`)); }
}

/**
 * The services on the owner's other computers: one per computer and CLI, keyed `claude@host` /
 * `codex@host` (the same text as the runtime id). Each knows its model list, its account and
 * whether it can take a reply now, and can read its plan's use (plan-usage.js decides when).
 */
export class RemoteServices {
  constructor({ cfg, log = console, hosts }) {
    this.cfg = cfg;
    this.log = log;
    this.hosts = hosts;
    this.services = new Map();
  }

  nameOf(host) { return this.hosts.get(host)?.name || host; }

  /** The runtimes on offer: every configured computer's CLIs as last seen. */
  entries() {
    return this.hosts.items.flatMap((h) => (h.tools || []).map((provider) => ({ key: `${provider}@${h.host}`, provider, host: h.host, name: h.name })));
  }

  service(key) {
    const at = String(key || '').indexOf('@');
    if (at < 0) return null;
    const provider = key.slice(0, at);
    const host = key.slice(at + 1);
    if (!(this.hosts.enabled || REMOTE_TOOLS).includes(provider) || !this.hosts.get(host)) return null;
    let s = this.services.get(key);
    if (!s) {
      if (provider === 'claude') s = new RemoteClaude(this, host);
      else if (acpAdapter(provider)) s = new AcpService(this.cfg, provider, this.hosts, host);
      else if (provider === 'gemini') {
        // That computer's own `agy` and login (no --gemini-dir); checked without a model call.
        s = new GeminiService({
          ...this.cfg, geminiBin: 'agy', geminiPrefixArgs: [], geminiFlavor: 'agy', geminiAuth: 'oauth', geminiEmail: '', geminiPlan: '',
          geminiSpawn: this.hosts.spawner(host, 'gemini'), remoteCwd: () => this.hosts.homeOf(host) || '', remoteName: () => this.nameOf(host),
          geminiExplain: (stderr, code) => explainRemote(this.nameOf(host), stderr, code),
        }, { dir: '' });
      } else {
        s = new CodexService({
          ...this.cfg, codexEmail: '',
          codexSpawn: this.hosts.spawner(host, 'codex', { dropPrefix: this.cfg.codexPrefixArgs || [], env: { NO_COLOR: '1' } }),
          codexExplain: (stderr, code) => explainRemote(this.nameOf(host), stderr, code),
        });
        s.availability = { state: 'unknown', message: '正在检查…', checkedAt: null };
      }
      s.host = host;
      this.services.set(key, s);
    }
    return s;
  }

  forget(host) {
    for (const key of [...this.services.keys()]) if (key.endsWith(`@${host}`)) this.services.delete(key);
  }

  modelsFor(key) { return this.services.get(key)?.models || []; }

  fetchedAt(key) { return this.services.get(key)?.fetchedAt || null; }

  /**
   * Re-probes the computer (`force`) and checks the service: account and models. A failure
   * noted from a reply holds for a few minutes unless the owner asks for the check (`manual`).
   */
  refresh(key, { force = false, manual = false } = {}) {
    const s = this.service(key);
    if (!s) return Promise.reject(new Error('这台电脑没有接入 MambaBot'));
    if (s.refreshing) return s.refreshing;
    if (manual) s.heldUntil = 0;
    const provider = key.slice(0, key.indexOf('@'));
    const name = this.nameOf(s.host);
    s.refreshing = (async () => {
      const st = await this.hosts.probe(s.host, { force });
      if (!st.online) {
        const state = st.stage ? 'offline' : 'error';
        // Gone just now and known from before: a reply may start and wait for it (run-link.js).
        const waitable = state === 'offline' && Boolean(this.hosts.osOf(s.host) && s.models?.length && this.hosts.patience(s.host) > 0);
        s.availability = { state, ...(waitable ? { waitable } : {}), message: `「${name}」${st.error || '远程检查未通过'}`, checkedAt: new Date().toISOString() };
      } else if (!st.tools?.[provider]) {
        s.availability = { state: 'error', message: `「${name}」上没有安装 ${TOOL_NAME[provider]}`, checkedAt: new Date().toISOString() };
      } else if (!(s.heldUntil > Date.now())) {
        await s.check();
      }
      return s.availability;
    })().catch((err) => {
      s.availability = { state: 'error', message: err.message, checkedAt: new Date().toISOString() };
      return s.availability;
    }).finally(() => { s.refreshing = null; });
    return s.refreshing;
  }

  /** Before a reply: a service that is not ready and was last checked a while ago is checked again. */
  async ensure(key, maxAgeMs = 5 * 1000) {
    const s = this.service(key);
    if (!s) return null;
    const age = Date.now() - Date.parse(s.availability?.checkedAt || 0);
    if (s.refreshing) await s.refreshing;
    else if (s.availability?.state !== 'ready' && !(age < maxAgeMs)) await this.refresh(key, { force: true });
    return s.availability;
  }

  /**
   * Background re-checks of everything older than `maxAgeMs` (all of it at start-up); one that
   * could not take replies sooner, as a computer that was off may be back.
   */
  refreshStale(maxAgeMs = 10 * 60 * 1000, downAgeMs = 2 * 60 * 1000) {
    for (const e of this.entries()) {
      const s = this.service(e.key);
      if (!s || s.refreshing) continue;
      const age = Date.now() - Date.parse(s.availability?.checkedAt || 0);
      if (!(age < (s.availability?.state === 'ready' ? maxAgeMs : downAgeMs))) this.refresh(e.key).catch(() => {});
    }
  }

  /** A newly added (or re-probed) computer: its CLIs become runtimes, each checked once. */
  async refreshHost(host) {
    await this.hosts.probe(host, { force: true });
    await Promise.all(this.entries().filter((e) => e.host === host).map((e) => this.refresh(e.key, { manual: true })));
  }

  /** A reply on `key` failed: an account reason (see ACCOUNT_FAILURE) makes it unavailable for now. */
  noteFailure(key, reason) {
    const s = this.services.get(key);
    if (!s || !ACCOUNT_FAILURE.test(String(reason || ''))) return false;
    const provider = key.slice(0, key.indexOf('@'));
    const text = String(reason).replace(/\s+/g, ' ').trim().slice(0, 200);
    s.availability = { state: 'error', message: `「${this.nameOf(s.host)}」上的 ${TOOL_NAME[provider]} 暂不可用：${text}`, checkedAt: new Date().toISOString() };
    s.heldUntil = Date.now() + FAILURE_HOLD_MS;
    this.log.warn?.(`${key} 暂不可用：${text}`);
    return true;
  }
}
