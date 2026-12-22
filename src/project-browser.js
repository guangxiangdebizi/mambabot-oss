// The browser a project's chats use, whichever AI service answers and wherever it runs: one MCP
// server (Waymark, BrowserOS…) on one computer, chosen in the project's settings. Every reply gets
// it under the same name. A reply on the browser's own computer talks to it directly (its pictures
// would otherwise cross the owner's slow line twice); any other goes through
// /internal/mcp/project-browser here and one SSH forward. When the browser cannot be reached the
// reply is told so and told not to use another one, whose sign-ins are different.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { RANGE, scan, scanOn } from './browser-scan.js';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { launcherError, sshFailure } from './ssh-diagnostics.js';
import { pathTo } from './store.js';

export const BROWSER_SERVER = 'project-browser';
const FORWARD_TIMEOUT_MS = 20 * 1000;
const IDLE_MS = 10 * 60 * 1000;
const CHECK_TTL_MS = 60 * 1000;
const CHECK_WAIT_MS = 8 * 1000; // a reply does not wait longer than this for the check
const START_WAIT_MS = 7 * 1000;
const STATUS_TOOL = {
  name: 'browser_status',
  description: '所有者为这个项目选的浏览器现在连不上。调用它重新连接，并取得原因。',
  inputSchema: { type: 'object', properties: {} },
};

const BRAND = [[/waymark/i, 'Waymark'], [/browseros/i, 'BrowserOS'], [/playwright/i, 'Playwright'], [/chrome/i, 'Chrome']];
export const brandOf = (name) => BRAND.find(([re]) => re.test(name))?.[1] || name;

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};
const append = (content, text) => (typeof content === 'string' ? `${content}\n\n${text}` : [...content, { type: 'text', text }]);
/**
 * One HTTP request to the browser at `base`, under the address it has on its own computer: a
 * loopback service refuses any other Host (DNS rebinding), and the forward's port is ours.
 */
const send = (base, port, { method, headers = {}, body = null, timeoutMs = 0 }) => new Promise((resolve, reject) => {
  const req = request(`${base}/mcp`, { method, agent: false, headers: { ...headers, Host: `127.0.0.1:${port}`, ...(body ? { 'content-length': body.length } : {}) } }, resolve);
  req.once('error', reject);
  if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('没有回应')));
  req.end(body);
});
const keyOf = (t) => `${t.host || ''}:${t.port}`;
const hashOf = (token) => createHash('sha256').update(token).digest('hex');

export class ProjectBrowsers {
  /** @param tellRun (runId, patch) => void: what is known about a reply's browser, kept in its message */
  constructor({ cfg, log, remoteHosts, projectConfig, tellRun = () => {}, spawnImpl = spawn, scanImpl = null }) {
    Object.assign(this, { cfg, log, remoteHosts, projectConfig, tellRun, spawnImpl });
    this.scan = scanImpl || ((host, options) => (host ? scanOn(remoteHosts, host, options) : scan(options)));
    this.dir = join(cfg.dataDir, 'run-mcp');
    this.tokens = new Map(); // hash → { runId, target }
    this.lines = new Map(); // host:port → { base, child, opening, usedAt }
    this.checks = new Map(); // host:port → { at, ok, reason, version }
    this.sweep = setInterval(() => this.closeIdle(), 60 * 1000);
    this.sweep.unref?.();
  }

  nameOf(host) { return host ? this.remoteHosts.get(host)?.name || host : '服务器'; }
  labelOf(t) { return `${brandOf(t.name)} · ${this.nameOf(t.host)}`; }

  async targetOf(projectId) {
    return projectId ? (await this.projectConfig.get(projectId)).browser || null : null;
  }

  devices() {
    return [{ host: null, name: '服务器' }, ...this.remoteHosts.list().map(({ host, name }) => ({ host, name }))];
  }

  known(host) {
    if (host && !this.remoteHosts.get(host)) throw Object.assign(new Error('这台电脑没有接入 MambaBot'), { status: 400 });
  }

  async find(host = null) {
    this.known(host);
    try {
      return (await this.scan(host, RANGE)).map((b) => ({ ...b, host, label: brandOf(b.title || b.name) }));
    } catch (err) {
      throw Object.assign(new Error(`没能在「${this.nameOf(host)}」上查找浏览器：${this.why(err)}`), { status: 502 });
    }
  }

  why(err) {
    return sshFailure({ stderr: err.stderr || '', code: err.code })?.detail || launcherError(err.stderr || '') || err.message;
  }

  /** Is the chosen browser there and answering, seen on its own computer? Kept for a minute. */
  async check(target, { force = false } = {}) {
    const key = keyOf(target);
    const last = this.checks.get(key);
    if (last?.pending) return last.pending;
    if (last && !force && Date.now() - last.at < CHECK_TTL_MS) return last;
    const pending = (async () => {
      let found = null;
      try {
        this.known(target.host);
        const [b] = await this.scan(target.host, { ...RANGE, only: target.port });
        found = !b ? { ok: false, reason: `「${this.nameOf(target.host)}」能连上，但 ${target.port} 端口上没有浏览器在运行` }
          : brandOf(b.name) !== brandOf(target.name) ? { ok: false, reason: `${target.port} 端口上现在是 ${brandOf(b.name)}，不是选定的 ${brandOf(target.name)}` }
            : { ok: true, reason: '', version: b.version };
      } catch (err) {
        found = { ok: false, reason: `连不上「${this.nameOf(target.host)}」：${this.why(err)}` };
      }
      const state = { ...found, at: Date.now() };
      this.checks.set(key, state);
      return state;
    })();
    this.checks.set(key, { ...last, pending });
    return pending;
  }

  /* ---------- replies ---------- */

  /**
   * The chosen browser for a reply about to start, or null: its MCP `server`, `info` for the
   * reply's message, and `content` with what the AI must know. `sel` is the service that answers;
   * `parentId` the branch it continues.
   */
  async forRun(runId, conv, parentId, sel, content) {
    const target = await this.targetOf(conv.projectId);
    if (!target) return null;
    const direct = Boolean(sel.machine) && sel.machine === target.host;
    // Nothing of ours is in between on the browser's own computer, so it is looked at first.
    const state = direct
      ? await Promise.race([this.check(target), new Promise((r) => { setTimeout(r, CHECK_WAIT_MS, {}).unref?.(); })])
      : {};
    let server;
    if (direct) server = { type: 'http', url: `http://127.0.0.1:${target.port}/mcp`, headers: {} };
    else {
      const token = randomBytes(32).toString('base64url');
      this.tokens.set(hashOf(token), { runId, target });
      await ensurePrivateDir(this.dir);
      await writeJsonAtomic(this.fileOf(runId), { hash: hashOf(token), target });
      this.open(target).catch(() => {}); // under way while the CLI starts
      server = { type: 'http', url: `http://127.0.0.1:${this.cfg.port}/internal/mcp/${BROWSER_SERVER}`, headers: { Authorization: `Bearer ${token}` } };
    }
    const label = this.labelOf(target);
    const told = [
      `所有者为这个项目选定的浏览器是「${label}」（端口 ${target.port}），由 MCP 服务 ${BROWSER_SERVER} 提供。需要浏览器时只用它。`,
      '其他浏览器登录的是不同账号：选定的用不了时，先告诉所有者原因并等答复，不要自行换。',
      state.ok === false ? `刚才检查时它不可用：${state.reason}。` : '',
    ].join('');
    return {
      server, direct, label,
      info: { label, host: target.host, port: target.port, direct, told, state: state.ok === false ? 'failed' : 'waiting', reason: state.reason || '' },
      content: this.knows(conv, parentId, sel, told) ? content : append(content, `<mambabot-browser>\n（MambaBot 自动附上，不是所有者打的字，不用复述。）\n${told}\n</mambabot-browser>`),
    };
  }

  /** Did the reply before, by the same AI in the same place, already get this very note? */
  knows(conv, parentId, sel, told) {
    const last = pathTo(conv, parentId).filter((m) => m.role === 'assistant').at(-1);
    return last?.browser?.told === told && last.status === 'done' && (last.provider || 'claude') === sel.provider
      && (last.machine || null) === (sel.machine || null) && (last.account || null) === (sel.account || null)
      && !(last.parts || []).some((p) => p.type === 'compact');
  }

  /** What the AI's own CLI says about its MCP servers: all there is when it talks to the browser directly. */
  fromCli(run, servers) {
    const row = run.msg.browser?.direct && Array.isArray(servers) && servers.find((s) => s.name === BROWSER_SERVER);
    if (!row) return;
    if (/^(connected|ready)$/.test(row.status)) this.tellRun(run.id, { state: 'attached', reason: '' });
    else if (row.status === 'failed') this.tellRun(run.id, { state: 'failed', reason: row.error || '这台电脑上的 AI 没能连上它' });
  }

  fileOf(runId) { return join(this.dir, `browser-${runId}.json`); }

  /** A reply found again after a restart keeps the browser it started with. */
  async restore(runId) {
    const saved = await readJson(this.fileOf(runId), null).catch(() => null);
    if (saved?.hash && saved.target) this.tokens.set(saved.hash, { runId, target: saved.target });
  }

  async revoke(runId) {
    for (const [hash, t] of this.tokens) if (t.runId === runId) this.tokens.delete(hash);
    await rm(this.fileOf(runId), { force: true });
  }

  /* ---------- the way there ---------- */

  async open(target) {
    if (!target.host) return `http://127.0.0.1:${target.port}`;
    const key = keyOf(target);
    let line = this.lines.get(key);
    if (!line) {
      line = { usedAt: Date.now() };
      line.opening = this.forward(target, line).catch((err) => { this.lines.delete(key); throw err; });
      this.lines.set(key, line);
    }
    line.usedAt = Date.now();
    return line.opening;
  }

  /** A CLI starting up gives its servers a few seconds, less than an unreachable computer takes to fail. */
  reach(target, starting) {
    const base = this.open(target);
    if (!starting) return base;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('连接还没有建立，正在后台继续')), START_WAIT_MS); });
    return Promise.race([base, late]).finally(() => clearTimeout(timer));
  }

  async forward(target, line) {
    this.known(target.host);
    const port = await freePort();
    const child = this.spawnImpl(this.remoteHosts.sshBin, [
      ...this.remoteHosts.sshPrefixArgs, '-N', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-L', `127.0.0.1:${port}:127.0.0.1:${target.port}`, '--', target.host,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    line.child = child;
    let stderr = '';
    let ended = null;
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-4000); });
    const over = (code) => { ended = { code }; if (this.lines.get(keyOf(target)) === line) this.lines.delete(keyOf(target)); };
    child.once('error', () => over(-1));
    child.once('close', over);
    const base = `http://127.0.0.1:${port}`;
    for (const until = Date.now() + FORWARD_TIMEOUT_MS; !ended && Date.now() < until;) {
      // Once ssh listens, any HTTP answer proves the browser's end; a cut connection means nothing is there.
      const state = await send(base, target.port, { method: 'DELETE', timeoutMs: 8000 })
        .then((r) => { r.destroy(); return 'up'; }, (err) => (err.code === 'ECONNREFUSED' ? 'wait' : 'empty'));
      if (state === 'up') return base;
      if (state === 'empty') { child.kill(); throw new Error(`${target.port} 端口上没有浏览器在运行`); }
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill();
    throw Object.assign(new Error('连接没有建立起来'), { stderr, code: ended?.code });
  }

  closeIdle() {
    for (const [key, line] of this.lines) {
      if (Date.now() - line.usedAt < IDLE_MS) continue;
      this.lines.delete(key);
      line.child?.kill();
    }
  }

  close() {
    clearInterval(this.sweep);
    for (const line of this.lines.values()) line.child?.kill();
    this.lines.clear();
  }

  /* ---------- MCP ---------- */

  failed(who, err) {
    const reason = `连不上「${this.labelOf(who.target)}」：${this.why(err)}`.replace(/：连不上「[^」]*」：/, '：');
    this.checks.set(keyOf(who.target), { ok: false, reason, at: Date.now() });
    this.tellRun(who.runId, { state: 'failed', reason });
    return `${reason}。不要改用其他浏览器（登录的账号不同），先告诉所有者。`;
  }

  /** The browser is there again (or for the first time) in this reply. */
  attached(who) {
    this.checks.set(keyOf(who.target), { ...this.checks.get(keyOf(who.target)), ok: true, reason: '', at: Date.now(), pending: undefined });
    this.tellRun(who.runId, { state: 'attached', reason: '' });
  }

  async handleMcp(req, res, body) {
    const who = this.tokens.get(hashOf(/^Bearer\s+(\S+)$/.exec(req.headers.authorization || '')?.[1] || ''));
    if (!who) return json(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET') return json(res, 405, { error: 'no server stream' });
    let msg = null;
    if (req.method === 'POST') {
      try { msg = JSON.parse(body.toString('utf8')); } catch { return json(res, 400, { error: 'bad json' }); }
      if (Array.isArray(msg)) return json(res, 400, { error: 'batch not supported' });
    } else if (req.method !== 'DELETE') return json(res, 405, { error: 'method not allowed' });
    const session = req.headers['mcp-session-id'];
    if (session?.startsWith('offline-')) return this.offline(res, who, msg);

    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    for (const name of ['mcp-session-id', 'mcp-protocol-version']) if (req.headers[name]) headers[name] = req.headers[name];
    let up;
    try {
      const base = await this.reach(who.target, msg?.method === 'initialize');
      up = await send(base, who.target.port, { method: req.method, headers, body: msg ? body : null });
      if (msg?.method === 'initialize' && up.statusCode !== 200) {
        up.resume();
        throw new Error(`浏览器拒绝了连接（${up.statusCode}）`);
      }
    } catch (err) {
      const why = this.failed(who, err.syscall || err.code?.startsWith?.('ECONN') ? new Error('连接中断，或浏览器已经关闭') : err);
      if (!msg || msg.id === undefined) { res.writeHead(202); return res.end(); }
      if (msg.method === 'initialize') return this.offline(res, who, msg);
      if (msg.method === 'tools/call') return json(res, 200, { jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: `这一步没有确认完成。${why}` }] } });
      return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: why } });
    }
    if (msg?.method === 'initialize') this.attached(who);
    const out = { 'content-type': up.headers['content-type'] || 'application/json', 'cache-control': 'no-store' };
    if (up.headers['mcp-session-id']) out['mcp-session-id'] = up.headers['mcp-session-id'];
    res.writeHead(up.statusCode, out);
    try { for await (const chunk of up) res.write(chunk); } catch (err) { this.failed(who, new Error('连接中断')); this.log.warn('项目浏览器连接中断', err.message); }
    return res.end();
  }

  /** Stands in for a browser that is not there, so the reply still starts and learns why. */
  async offline(res, who, msg) {
    if (!msg || msg.id === undefined) { res.writeHead(202); return res.end(); }
    const reply = (result, headers) => json(res, 200, { jsonrpc: '2.0', id: msg.id, result }, headers);
    if (msg.method === 'initialize') {
      return reply({ protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: who.target.name, version: '0' } }, { 'mcp-session-id': `offline-${randomUUID()}` });
    }
    if (msg.method === 'tools/list') return reply({ tools: [STATUS_TOOL] });
    if (msg.method === 'tools/call') {
      const { ok, reason } = await this.check(who.target, { force: true });
      const text = ok ? `「${this.labelOf(who.target)}」已经恢复。这条回复开始时它不在，请告诉所有者再发一条消息，就能用了。` : this.failed(who, new Error(reason));
      return reply({ content: [{ type: 'text', text }], isError: !ok });
    }
    if (msg.method === 'ping') return reply({});
    return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
  }

  /** For the page: the choice, and whether the browser is running on its computer. */
  async view(projectId, { check = false } = {}) {
    const target = await this.targetOf(projectId);
    if (!target) return { browser: null, devices: this.devices() };
    const state = check ? await this.check(target, { force: true }) : this.checks.get(keyOf(target));
    const known = state && state.ok !== undefined ? { ok: state.ok, reason: state.reason, version: state.version || null, checkedAt: new Date(state.at).toISOString() } : null;
    return { browser: { ...target, label: this.labelOf(target), device: known }, devices: this.devices() };
  }
}
