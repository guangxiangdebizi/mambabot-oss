import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import {
  LoginLimiter, SessionStore, checkHost, checkOrigin, ensureCredentials, readAuthRecord, verifyPassword,
} from './auth.js';
import { ConversationStore, ID_RE, pathTo, resumePlan } from './store.js';
import { conversationWindow, messageView, sendConversationJson } from './conversation-view.js';
import { PERMISSION_MODES, RunManager } from './runner.js';
import { ModelCatalog } from './models.js';
import { GeminiService, geminiContext, geminiSessionPlan, historyText } from './gemini.js';
import { CodexService, codexContext, codexThreadPlan } from './codex.js';
import { PROVIDERS, parseRuntime, runtimeId } from './runtimes.js';
import { MAX_ATTACHMENTS, MAX_UPLOAD, UploadStore } from './uploads.js';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { BrowserManager, RfbFilter } from './browser.js';
import { acceptUpgrade, bridge, rejectUpgrade } from './ws.js';
import { AccountService } from './account.js';
import { sharesProjects } from './claude-accounts.js';
import { ContextProbe, sessionCost } from './context.js';
import { MEDIA_SERVER, MediaMcp } from './media.js';
import { TASK_SERVER, TaskMcp, TaskScheduler, describeCron, nextRun, parseCron } from './schedule.js';
import { ShareStore, TOKEN_RE } from './shares.js';
import { DEFAULT_ROOT, FileError, ProjectStore } from './projects.js';
import { TerminalManager } from './terminal.js';
import { FileAccessError, HostFiles } from './hostfiles.js';
import { IMAGE_TYPES, PreviewError, buildPreview, previewPart, sendFile, typeOf } from './preview.js';
import { RemoteError, RemoteImages } from './remote.js';
import { MachineError, MachineStore, displayPath } from './machines.js';
import { SideQuestions, progressText } from './sidequestion.js';
import { imageRefs } from '../public/markdown.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const COOKIE = 'aw_session';
const MAX_BODY = 64 * 1024;
const MAX_RUNS_CAP = 6;

/** Host memory from /proc/meminfo (MemAvailable counts reclaimable cache). */
async function memory() {
  try {
    const text = await readFile('/proc/meminfo', 'utf8');
    const kb = (k) => Number((text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [])[1] || 0);
    return { memTotalMb: Math.round(kb('MemTotal') / 1024), memAvailableMb: Math.round(kb('MemAvailable') / 1024) };
  } catch {
    return { memTotalMb: null, memAvailableMb: null };
  }
}
const MAX_MESSAGE = 20000;
// Sent to the CLI as-is: it runs its own /compact (optionally with summary instructions).
const COMPACT_RE = /^\/compact(?:\s|$)/;
const NOVNC_DIR = '/usr/share/novnc/';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  // pdf.js data files (public/vendor/pdfjs)
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.icc': 'application/vnd.iccprofile',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.webmanifest', '.pfb', '.ttf']);
// Reply images copied into the upload store when a reply ends (so they outlive the file).
const MAX_SNAPSHOTS = 30;
const REMOTE_IMAGE_MODES = ['auto', 'click'];
// What the page offers per service; everything else works the same on all of them.
const FEATURES = {
  claude: { compact: true, btw: true, context: true, commands: true },
  codex: { compact: true, btw: true, context: true, commands: false },
  gemini: { compact: false, btw: false, context: true, commands: false },
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/** Errors from the file, preview and remote modules carry their own HTTP status. */
const statusOf = (err) => (err instanceof HttpError || err instanceof FileError || err instanceof FileAccessError
  || err instanceof PreviewError || err instanceof RemoteError || err instanceof MachineError ? err.status : 500);

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function sendJson(res, status, body, headers = {}) {
  let data = JSON.stringify(body);
  // Full conversations run to ~1 MB; gzip cuts that to about a third over slow links.
  if (data.length > 8192 && /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '')) {
    data = gzipSync(data, { level: 6 });
    headers = { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' };
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

async function readBody(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, '请求格式必须是 JSON');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, '请求内容过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'JSON 格式错误');
  }
}

const summary = (conv, runs) => ({
  id: conv.id, title: conv.title, updatedAt: conv.updatedAt, running: runs.isRunning(conv.id),
  settings: conv.settings || { model: null, effort: null }, projectId: conv.projectId || null,
  pinned: Number.isFinite(conv.pin),
});

/** About 60 characters of message text around the first match of `q` (lowercase), or null. */
function messageExcerpt(conv, q) {
  for (const m of conv.messages) {
    for (const p of m.parts || []) {
      if ((p.type !== 'text' && p.type !== 'followup') || !p.text) continue;
      const text = p.text.replace(/\s+/g, ' ');
      const i = text.toLowerCase().indexOf(q);
      if (i < 0) continue;
      const start = Math.max(0, i - 20);
      return `${start ? '…' : ''}${text.slice(start, i + q.length + 40)}${i + q.length + 40 < text.length ? '…' : ''}`;
    }
  }
  return null;
}

function makeTitle(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}

export async function createApp(cfg = loadConfig(), log = console) {
  const secretPath = await ensureCredentials(cfg.configDir, log);
  const sessions = new SessionStore(join(cfg.dataDir, 'sessions.json'), cfg.sessionTtlMs);
  await sessions.load();
  const store = new ConversationStore(join(cfg.dataDir, 'conversations'));
  await store.load();
  const catalog = new ModelCatalog({ cfg, log });
  await catalog.load();
  const uploads = new UploadStore(cfg);
  await uploads.load();
  const prefsPath = join(cfg.dataDir, 'prefs.json');
  let prefs = { model: 'default', effort: null, permissionMode: 'auto', maxRuns: cfg.maxRuns, remoteImages: 'auto', ...(await readJson(prefsPath, {})) };
  const gemini = new GeminiService(cfg);
  const codex = new CodexService(cfg);
  if (cfg.geminiBin) await gemini.load();
  if (cfg.codexBin) await codex.load();
  const provider = () => cfg.codexBin && prefs.provider === 'codex' ? 'codex' : cfg.geminiBin && prefs.provider === 'gemini' ? 'gemini' : 'claude';
  const providerService = (id = provider()) => ({ gemini, codex })[id];
  const providerName = (id = provider()) => ({ claude: 'Claude', gemini: 'Gemini', codex: 'Codex' })[id];
  catalog.provider = provider;
  catalog.gemini = gemini;
  catalog.codex = codex;
  if (provider() !== 'claude') await providerService().refresh().catch((err) => log.warn(`${provider()} 初始化失败`, err.message));
  // Chats and tasks of every configured service can run whatever the default is, so every
  // service's model list is loaded, not only the default one's.
  const configured = PROVIDERS.filter((p) => p === 'claude' || (p === 'codex' && cfg.codexBin) || (p === 'gemini' && cfg.geminiBin));
  const listsReady = Promise.allSettled([
    ...(catalog.probing ? [catalog.probing] : []),
    ...configured.filter((p) => p !== 'claude' && p !== provider())
      .map((p) => providerService(p).refresh().catch((err) => log.warn(`${p} 模型列表读取失败`, err.message))),
  ]);
  const maxRuns = () => prefs.maxRuns || cfg.maxRuns;
  const runs = new RunManager({ cfg, store, log, catalog });
  runs.provider = provider;
  runs.handoffExtra = (await readFile(join(cfg.configDir, 'handoff.md'), 'utf8').catch(() => '')).trim();
  const browser = cfg.browserEnabled ? new BrowserManager({ cfg, log }) : null;
  await browser?.init();
  // The owner's Claude accounts (AW_CLAUDE_ACCOUNTS): every CLI child runs as the one picked in
  // Settings. Usage is per account, so each keeps its own cached probe.
  const claudeAccounts = cfg.claudeAccounts || [];
  for (const a of claudeAccounts) a.sharedHistory = await sharesProjects(a, homedir(), cfg.claudeProjectsDir);
  for (const a of claudeAccounts.filter((x) => !x.sharedHistory)) {
    log.warn(`Claude 账号「${a.name}」没有和默认账号共享 projects 目录，切换到它后旧对话无法续接`);
  }
  const accountById = (id) => claudeAccounts.find((a) => a.id === id) || null;
  // The account new chats start with; each chat and task keeps its own (runtimes.js).
  const activeAccount = () => accountById(prefs.claudeAccount) || claudeAccounts[0] || null;
  /** CLAUDE_CONFIG_DIR for one account id (null = the default account); undefined without accounts. */
  const dirOf = (accountId = null) => {
    if (!claudeAccounts.length) return undefined;
    return (accountById(accountId) || activeAccount()).dir;
  };
  const claudeDir = () => dirOf(null);
  const accountServices = new Map(claudeAccounts.map((a) => [a.id, new AccountService({ cfg, log, catalog, dir: a.dir })]));
  const fallbackAccount = new AccountService({ cfg, log, catalog });
  const accountService = (accountId = null) => accountServices.get((accountById(accountId) || activeAccount())?.id) || fallbackAccount;

  /** { provider, account } for a runtime id, or null when it is not configured here. */
  function resolveRuntime(id) {
    const rt = parseRuntime(id);
    if (!rt || !configured.includes(rt.provider)) return null;
    if (rt.provider !== 'claude') return { provider: rt.provider, account: null };
    if (!claudeAccounts.length) return { provider: 'claude', account: null };
    const a = rt.account ? accountById(rt.account) : activeAccount();
    return a ? { provider: 'claude', account: a.id } : null;
  }
  const defaultRuntime = () => ({ provider: provider(), account: provider() === 'claude' ? activeAccount()?.id ?? null : null });
  /** Model and effort a service starts with: the owner's last choice on it, else its own default. */
  const defaultSel = (p) => {
    const saved = p === provider() ? { model: prefs.model, effort: prefs.effort } : prefs.providerModels?.[p];
    const list = catalog.modelsFor(p);
    const m = saved?.model ? list.find((x) => x.value === saved.model) : null;
    if (m) return { model: m.value, effort: saved.effort && m.efforts.includes(saved.effort) ? saved.effort : null };
    return { model: providerService(p)?.defaultModel || (p === 'claude' ? 'default' : list[0]?.value) || 'default', effort: null };
  };
  /** Same Claude session store (projects directory): sessions resume across these accounts. */
  const sharedSessions = (a, b) => {
    if (!claudeAccounts.length) return true;
    const x = accountById(a) || claudeAccounts[0];
    const y = accountById(b) || claudeAccounts[0];
    return x === y || (x.sharedHistory && y.sharedHistory);
  };
  /**
   * The runtime a chat runs on. Chats from before runtimes existed get the service of their
   * newest reply (or of their model) and the first account, never the current default, so
   * switching the default later does not move them either.
   */
  function runtimeOf(conv) {
    const st = conv.settings || {};
    if (st.provider) {
      const rt = resolveRuntime(runtimeId(st.provider, st.account));
      if (rt) return rt;
    }
    const last = pathTo(conv, conv.leafId).filter((m) => m.role === 'assistant').at(-1);
    const p = last?.provider || catalog.providerOf(st.model) || (last ? 'claude' : null);
    const rt = p && resolveRuntime(runtimeId(p, p === 'claude' ? last?.account || claudeAccounts[0]?.id || null : null));
    if (rt && (last || st.model)) conv.settings = { ...st, provider: rt.provider, account: rt.account };
    return rt || defaultRuntime();
  }
  const providerOfTask = (t) => {
    if (t.provider) return { provider: t.provider, account: t.account ?? null };
    const p = catalog.providerOf(t.model) || (t.model ? null : provider());
    return p ? { provider: p, account: p === 'claude' ? claudeAccounts[0]?.id ?? null : null } : null;
  };
  function runtimeList() {
    const status = (p) => {
      const a = providerService(p)?.availability;
      return a ? { available: a.state === 'ready', message: a.message } : { available: true, message: '' };
    };
    const entry = (p, account, name, detail) => ({
      id: runtimeId(p, account), provider: p, account, name, detail, ...status(p), features: FEATURES[p],
      defaultModel: defaultSel(p), models: catalog.modelsFor(p),
    });
    const list = claudeAccounts.length
      ? claudeAccounts.map((a) => entry('claude', a.id, claudeAccounts.length > 1 ? `Claude · ${a.name}` : 'Claude', a.sharedHistory ? '' : '没有共享对话记录和记忆'))
      : [entry('claude', null, 'Claude', '')];
    if (configured.includes('codex')) list.push(entry('codex', null, 'Codex · ChatGPT', codex.account?.email || cfg.codexEmail || ''));
    if (configured.includes('gemini')) list.push(entry('gemini', null, 'Gemini · Google AI', cfg.geminiEmail || ''));
    return list;
  }
  runs.claudeDir = claudeDir;
  catalog.claudeDir = claudeDir;
  const contextProbe = new ContextProbe({ cfg });
  contextProbe.claudeDir = claudeDir;
  const scheduler = new TaskScheduler({ cfg, log });
  // A task without a model follows the owner's default, so effort is checked against that.
  scheduler.validateModel = (model, effort, p = null) => {
    const on = p || provider();
    return catalog.validate(model || defaultSel(on).model, effort, on);
  };
  scheduler.resolveRuntime = (id) => resolveRuntime(String(id));
  scheduler.defaultRuntime = () => runtimeId(defaultRuntime().provider, defaultRuntime().account);
  await scheduler.load();
  // Tasks from before runtimes are pinned once every model list is in (a Codex model is Codex).
  listsReady.then(() => scheduler.migrate(providerOfTask)).catch((err) => log.warn('定时任务迁移失败', err.message));
  const taskMcp = new TaskMcp({
    scheduler,
    info: () => ({
      defaults: defaultSel(provider()),
      models: catalog.modelsFor().map((m) => ({ value: m.value, name: m.displayName, efforts: m.efforts })),
      defaultRuntime: runtimeId(defaultRuntime().provider, defaultRuntime().account),
      runtimes: runtimeList().map((r) => ({
        runtime: r.id, name: r.name, available: r.available, defaultModel: r.defaultModel.model,
        models: r.models.map((m) => ({ value: m.value, name: m.displayName, efforts: m.efforts })),
      })),
    }),
    runtimeOf: (runId) => {
      const run = [...runs.active.values()].find((r) => r.id === runId);
      const req = run?.msg.requested;
      return req?.provider ? runtimeId(req.provider, req.account) : null;
    },
  });
  const hostFiles = new HostFiles(cfg);
  const remoteImages = new RemoteImages({ dataDir: cfg.dataDir, log, fakeIp: cfg.remoteFakeIp });
  const mediaMcp = new MediaMcp({
    cfg, uploads, hostFiles, show: async (runId, file) => runs.addFile(runId, file), cwdOf: (runId) => runs.cwdOf(runId),
  });
  const projects = new ProjectStore(cfg);
  await projects.load();
  // The owner's other computers (远程机器), browsed read-only over SFTP; see machines.js.
  const machines = new MachineStore(cfg, log);
  await machines.load();
  // Side questions (/btw) answered by a separate read-only process; see sidequestion.js.
  const side = new SideQuestions({ cfg, log });
  side.onUpdate = (conv, entry, done) => {
    if (!done) return;
    log.info(`旁路提问结束 conv=${conv.id} btw=${entry.id} status=${entry.status}`);
    if (store.get(conv.id) === conv) store.saveNow(conv).catch((err) => log.error('保存对话失败', conv.id, err.message));
  };
  side.claudeDir = claudeDir;
  // A chat keeps the directory it was created in (Claude sessions are stored per directory).
  const cwdOf = (conv) => conv.cwd || cfg.claudeCwd;
  const terminal = new TerminalManager({ cfg, log });
  const shares = new ShareStore(cfg.dataDir);
  await shares.load();
  const runMcpDir = join(cfg.dataDir, 'run-mcp');
  await mkdir(runMcpDir, { recursive: true, mode: 0o700 });
  /**
   * Images a reply shows with Markdown (`![](path)`) are copied into the upload store when it
   * ends, so the reply keeps showing them after the file moves or /tmp is cleaned. Web images
   * are not copied: they are fetched through the proxy only when the page shows them.
   */
  runs.beforeSave = async (run) => {
    const refs = new Set();
    for (const p of run.msg.parts) if (p.type === 'text' && p.text) for (const src of imageRefs(p.text)) refs.add(src);
    const media = { ...(run.msg.media || {}) };
    let added = 0;
    for (const ref of refs) {
      if (Object.keys(media).length >= MAX_SNAPSHOTS) break;
      if (media[ref] || /^(https?:|data:)/i.test(ref)) continue;
      try {
        const { real, size } = await hostFiles.file(ref, run.cwd);
        if (!IMAGE_TYPES[extname(real).toLowerCase()] || !size || size > MAX_UPLOAD) continue;
        media[ref] = uploads.publicView(await uploads.importFile(real));
        added += 1;
      } catch { /* missing or refused: the page shows why */ }
    }
    if (!added) return;
    run.msg.media = media;
    runs.emit(run, { type: 'meta', media });
  };
  runs.onRunEnd = async (run) => {
    taskMcp.runEnded(run.id);
    mediaMcp.runEnded(run.id);
    await rm(join(runMcpDir, `mcp-${run.id}.json`), { force: true });
    await browser?.runEnded(run.id, run.conv.id);
  };
  const app = {};
  const limiter = new LoginLimiter();

  const clientKey = (req) => {
    const remote = req.socket.remoteAddress || '';
    if (cfg.trustProxy && /^(127\.|::1$|::ffff:127\.)/.test(remote)) {
      const fwd = req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop();
      if (fwd && fwd.trim()) return fwd.trim();
    }
    return remote;
  };

  const cookieFlags = `Path=/; HttpOnly; SameSite=Strict${cfg.cookieSecure ? '; Secure' : ''}`;

  let loginsInFlight = 0;

  async function login(req, res) {
    const key = clientKey(req);
    const gate = limiter.check(key);
    if (!gate.allowed) {
      return sendJson(res, 429, { error: '尝试次数过多，请稍后再试', retryAfterSec: gate.retryAfterSec }, { 'Retry-After': String(gate.retryAfterSec) });
    }
    // The limiter only learns of a failure after scrypt finishes, so cap concurrent KDF work
    // (32 MB each) before any is started.
    if (loginsInFlight >= cfg.maxLoginInFlight) {
      return sendJson(res, 429, { error: '登录请求过于频繁，请稍后再试', retryAfterSec: 1 }, { 'Retry-After': '1' });
    }
    loginsInFlight += 1;
    let ok;
    try {
      const body = await readBody(req);
      ok = await verifyPassword(String(body.password || ''), await readAuthRecord(cfg.configDir));
      if (!ok) {
        limiter.fail(key);
        await new Promise((r) => setTimeout(r, 300));
      }
    } finally {
      loginsInFlight -= 1;
    }
    if (!ok) return sendJson(res, 401, { error: '登录密钥不正确' });
    limiter.succeed(key);
    const token = await sessions.create();
    const maxAge = Math.floor(cfg.sessionTtlMs / 1000);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${token}; Max-Age=${maxAge}; ${cookieFlags}` });
  }

  function streamEvents(req, res, conv, url) {
    const runId = url.searchParams.get('run') || '';
    let after = Number(url.searchParams.get('after') ?? 0);
    const lastId = Number(req.headers['last-event-id']);
    if (Number.isFinite(lastId) && lastId > after) after = lastId;
    if (!Number.isFinite(after)) after = 0;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let sawEnd = false;
    const write = (ev) => {
      if (res.writableEnded) return;
      res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
      if (ev.type === 'end') {
        sawEnd = true;
        res.end();
      }
    };
    const sub = runs.subscribe(conv.id, runId, after, write);
    if (!sub || (!sub.live && !sawEnd)) {
      if (!res.writableEnded) res.end('event: gone\ndata: {}\n\n');
      return;
    }
    if (res.writableEnded) return;
    res.write(': ok\n\n');
    const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
    res.on('close', () => {
      clearInterval(ping);
      sub.unsubscribe();
    });
  }

  /**
   * Runtime, model and effort for one reply: explicit request, else the chat's own, else the
   * service's default. Never the default service: a chat stays where it is until the owner
   * moves that chat.
   */
  function selection(body, conv) {
    const own = runtimeOf(conv);
    let rt = own;
    if (typeof body.runtime === 'string' && body.runtime) {
      rt = resolveRuntime(body.runtime);
      if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
    }
    const svc = providerService(rt.provider);
    if (svc && svc.availability.state !== 'ready') throw new HttpError(409, svc.availability.message);
    const same = rt.provider === own.provider;
    const fallback = defaultSel(rt.provider);
    const explicit = typeof body.model === 'string' && body.model;
    let model = explicit || (same && conv.settings?.model) || fallback.model;
    if (!explicit && !catalog.find(model, rt.provider)) model = fallback.model;
    let effort = typeof body.effort === 'string' && body.effort ? body.effort : ((same && conv.settings?.effort) || fallback.effort || '');
    let m;
    try {
      m = catalog.validate(model, null, rt.provider);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    if (effort && !m.efforts.includes(effort)) {
      if (typeof body.effort === 'string' && body.effort) throw new HttpError(400, `${m.displayName} 不支持这个推理强度`);
      effort = '';
    }
    return { model, effort, provider: rt.provider, account: rt.account };
  }

  const lastReply = (conv, parentId) => pathTo(conv, parentId).filter((x) => x.role === 'assistant').at(-1);

  /** How the reply continues: Claude resumes its session; `carry` sends the history as text. */
  function turnPlan(conv, parentId, sel) {
    if (sel.provider !== 'claude') return { ok: true, resume: null };
    const prior = lastReply(conv, parentId);
    if (prior && (prior.provider || 'claude') !== 'claude') return { ok: true, resume: null, carry: prior.provider };
    if (prior && !sharedSessions(prior.account, sel.account)) return { ok: true, resume: null, carry: 'claude' };
    return resumePlan(conv, parentId);
  }

  async function startTurn(conv, { parentId, userMessage, content, sel, resume, carry = null, compact = false, offline = false }) {
    const selectedProvider = sel.provider || provider();
    if (selectedProvider === 'claude' && carry) {
      const history = historyText(conv, parentId);
      if (history.length > 2 * 1024 * 1024) throw new HttpError(400, '当前分支历史过长，请新建对话');
      const from = carry === 'claude' ? '另一个 Claude 账号' : providerName(carry);
      content = [{ type: 'text', text: `从 ${from} 切换到 Claude，以下是当前分支的可见历史：\n${history}\n\n当前消息：` },
        ...(typeof content === 'string' ? [{ type: 'text', text: content }] : content)];
      resume = null;
    }
    const now = new Date().toISOString();
    const assistantMessage = {
      id: crypto.randomUUID(), role: 'assistant', parentId: userMessage.id, createdAt: now, status: 'running',
      requested: sel, parts: [],
    };
    conv.messages.push(assistantMessage);
    conv.leafId = assistantMessage.id;
    conv.settings = { provider: sel.provider, account: sel.account ?? null, model: sel.model, effort: sel.effort || null };
    store.touch(conv);
    const runId = crypto.randomUUID();
    const servers = { [TASK_SERVER]: taskMcp.serverFor(runId), [MEDIA_SERVER]: mediaMcp.serverFor(runId) };
    let mcpFile;
    if (browser) {
      mcpFile = await browser.mcpConfigFor(runId, conv.id, servers);
    } else {
      mcpFile = join(runMcpDir, `mcp-${runId}.json`);
      await writeFile(mcpFile, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    }
    // Listing tasks and showing the owner a file are read-only for the owner, so pre-approved.
    const extraArgs = ['--mcp-config', mcpFile, '--allowedTools', `mcp__${TASK_SERVER}__list_scheduled_tasks,mcp__${MEDIA_SERVER}__show_file`];
    const project = conv.projectId ? projects.get(conv.projectId) : null;
    const mcpServers = selectedProvider !== 'claude' ? Object.entries((await readJson(mcpFile, {})).mcpServers || {}).map(([name, s]) => ({
      name, type: s.type || 'http', url: s.url, headers: Object.entries(s.headers || {}).map(([name, value]) => ({ name, value })),
    })) : [];
    const run = runs.start(conv, assistantMessage, content, {
      model: sel.model, effort: sel.effort, resume, runId, extraArgs, permissionMode: prefs.permissionMode,
      cwd: cwdOf(conv), project: project && { name: project.name, remote: remoteInfo(project, offline) },
      mcpServers, provider: selectedProvider, account: sel.account ?? null, claudeDir: dirOf(sel.account ?? null), compact,
    });
    return { assistantMessage, run };
  }

  /** Where a remote project's files are, for Claude's system prompt (null for a local project). */
  function remoteInfo(project, offline = false) {
    if (!project?.remote) return null;
    const m = machines.get(project.remote.machineId);
    return {
      name: m?.name || '远程机器', host: m?.host || '', path: displayPath(project.remote.path),
      windows: /^\/[A-Za-z]:/.test(project.remote.path), offline, missing: !m,
    };
  }

  /**
   * A message in a remote project when its machine is offline: the owner is asked first
   * (409 remoteOffline) instead of letting Claude retry a dead connection; `ignoreOffline`
   * sends anyway and tells Claude the machine was unreachable.
   */
  async function remoteGate(project, body) {
    if (!project?.remote) return false;
    const m = machines.get(project.remote.machineId);
    if (!m) return false;
    let online = true;
    try { online = (await machines.check(m.id)).online !== false; } catch { online = false; }
    if (online) return false;
    if (body.ignoreOffline) return true;
    throw new HttpError(409, `${m.name} 当前离线，Claude 无法访问项目文件`, { remoteOffline: true, machine: m.name });
  }

  function preflight(conv) {
    if (runs.isRunning(conv.id)) throw new HttpError(409, '这个对话正在回复中');
    if (runs.activeCount >= maxRuns()) throw new HttpError(429, `同时进行的回复已达上限（${maxRuns()} 个，可在设置里调整），请稍后再试`);
  }

  function parentFor(conv, parentId) {
    if (parentId === null || parentId === undefined || parentId === '') return null;
    const p = conv.messages.find((m) => m.id === parentId);
    if (!p || p.role !== 'assistant') throw new HttpError(400, '无效的上级消息');
    if (p.status === 'running' || p.status === 'stopping') throw new HttpError(409, '上一条回复还没有结束');
    return p.id;
  }

  /** Text and uploaded files of a message the owner sends. */
  async function readInput(body) {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const ids = Array.isArray(body.attachments) ? body.attachments.filter((x) => typeof x === 'string') : [];
    if (!text && !ids.length) throw new HttpError(400, '消息不能为空');
    if (text.length > MAX_MESSAGE) throw new HttpError(400, `消息过长（最多 ${MAX_MESSAGE} 字）`);
    if (ids.length > MAX_ATTACHMENTS) throw new HttpError(400, `一次最多 ${MAX_ATTACHMENTS} 个附件`);
    const files = ids.map((id) => uploads.get(id));
    if (files.some((f) => !f)) throw new HttpError(400, '附件不存在，请重新上传');
    for (const f of files) if (!(await uploads.exists(f))) throw new HttpError(400, `附件 ${f.name} 已丢失，请重新上传`);
    return { text, files };
  }

  async function postMessage(req, res, conv) {
    const body = await readBody(req);
    const input = await readInput(body);
    preflight(conv);
    const offline = await remoteGate(conv.projectId ? projects.get(conv.projectId) : null, body);
    return sendJson(res, 201, await beginMessage(conv, body, input, offline));
  }

  /** Adds the owner's message under `body.parentId` and starts the reply. */
  async function beginMessage(conv, body, { text, files }, offline = false) {
    preflight(conv);
    const parentId = parentFor(conv, body.parentId);
    const sel = selection(body, conv);
    const plan = turnPlan(conv, parentId, sel);
    if (!plan.ok) throw new HttpError(409, plan.error);
    const compact = COMPACT_RE.test(text);
    if (compact) {
      if (!FEATURES[sel.provider].compact) throw new HttpError(400, `${providerName(sel.provider)} 暂不支持手动上下文压缩`);
      const has = sel.provider === 'codex' ? codexThreadPlan(conv, parentId).mode !== 'new' : Boolean(plan.resume);
      if (!has) throw new HttpError(400, '这个对话还没有可压缩的上下文');
      if (files.length) throw new HttpError(400, '压缩上下文时不能附带文件');
    }

    const userMessage = {
      id: crypto.randomUUID(), role: 'user', parentId, createdAt: new Date().toISOString(), status: 'done',
      parts: [{ type: 'text', text }], attachments: files.map((f) => uploads.publicView(f)),
    };
    conv.messages.push(userMessage);
    if (!conv.title) conv.title = makeTitle(text || files[0].name);
    const content = await uploads.buildContent(text, files);
    const { assistantMessage, run } = await startTurn(conv, {
      parentId, userMessage, content, sel, resume: plan.resume, carry: plan.carry, compact: compact && sel.provider === 'codex', offline,
    });
    await store.saveNow(conv);
    return { userMessage, assistantMessage, leafId: conv.leafId, run: { id: run.id, seq: run.seq, messageId: assistantMessage.id } };
  }

  /**
   * A new chat and its first message in one request (one round trip fewer from a phone far
   * from the server). Everything is checked before the chat exists, so a refused message
   * leaves no empty chat behind.
   */
  async function createConversation(req, res) {
    const body = await readBody(req);
    // A new chat is pinned to a runtime right away: the one asked for, else the default now.
    const rt = typeof body.runtime === 'string' && body.runtime ? resolveRuntime(body.runtime) : defaultRuntime();
    if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
    let settings = { provider: rt.provider, account: rt.account, ...defaultSel(rt.provider) };
    if (body.model) {
      try { catalog.validate(String(body.model), body.effort ? String(body.effort) : null, rt.provider); } catch (err) { throw new HttpError(400, err.message); }
      settings = { ...settings, model: String(body.model), effort: body.effort ? String(body.effort) : null };
    }
    let project = null;
    if (body.projectId) {
      project = projects.get(String(body.projectId));
      if (!project) throw new HttpError(400, '项目不存在');
    }
    let input = null;
    let offline = false;
    if (body.message !== undefined && body.message !== null) {
      if (typeof body.message !== 'object') throw new HttpError(400, '消息格式错误');
      input = await readInput(body.message);
      if (COMPACT_RE.test(input.text)) throw new HttpError(400, '新对话还没有可压缩的上下文');
      if (runs.activeCount >= maxRuns()) throw new HttpError(429, `同时进行的回复已达上限（${maxRuns()} 个，可在设置里调整），请稍后再试`);
      selection(body, { settings, messages: [], leafId: null });
      offline = await remoteGate(project, body);
    }
    const conv = await store.create(settings);
    if (project) Object.assign(conv, { projectId: project.id, cwd: project.dir });
    if (!input) {
      if (project) await store.saveNow(conv);
      return sendJson(res, 201, { conversation: summary(conv, runs) });
    }
    let started;
    try {
      started = await beginMessage(conv, { parentId: null, model: body.model, effort: body.effort }, input, offline);
    } catch (err) {
      await store.delete(conv.id).catch(() => {});
      throw err;
    }
    return sendJson(res, 201, { conversation: summary(conv, runs), ...started });
  }

  /**
   * /btw: a side question answered by a separate read-only process (sidequestion.js), with the
   * chat up to the last finished reply as context plus the running turn's progress as text.
   */
  async function postSideQuestion(req, res, conv) {
    const rt = runtimeOf(conv);
    if (!FEATURES[rt.provider].btw) throw new HttpError(400, `${providerName(rt.provider)} 暂不支持旁路提问，请发送普通消息`);
    const body = await readBody(req);
    const question = typeof body.text === 'string' ? body.text.trim() : '';
    if (!question) throw new HttpError(400, '问题不能为空');
    if (question.length > MAX_MESSAGE) throw new HttpError(400, `问题过长（最多 ${MAX_MESSAGE} 字）`);
    const live = runs.isRunning(conv.id);
    const byId = new Map(conv.messages.map((m) => [m.id, m]));
    let anchor;
    let plan;
    let progress = '';
    let finished = null;
    if (live) {
      anchor = byId.get(runs.publicState(conv.id).messageId);
      const userMessage = byId.get(anchor?.parentId);
      plan = resumePlan(conv, userMessage?.parentId ?? null);
      progress = progressText(userMessage, anchor);
      finished = byId.get(userMessage?.parentId) || null;
    } else {
      anchor = byId.get(conv.leafId);
      if (!anchor) throw new HttpError(400, '先发一条消息，再旁路提问');
      // The newest finished reply on this branch (a user message as leaf means its reply failed to start).
      let a = anchor;
      while (a && a.role !== 'assistant') a = byId.get(a.parentId);
      plan = resumePlan(conv, a ? a.id : null);
      finished = a || null;
    }
    if (!plan.ok) throw new HttpError(409, plan.error);
    let sel;
    try { sel = selection({}, conv); } catch { sel = { model: conv.settings?.model || prefs.model || 'default', effort: '' }; }
    // A quick answer: the lowest effort the model offers.
    const info = catalog.find(sel.model, rt.provider);
    const effort = info?.efforts?.includes('low') ? 'low' : '';
    // Codex forks the thread of the newest finished reply; without one it gets the history as text.
    const codexFrom = rt.provider === 'codex' && finished?.provider === 'codex' && finished.codexPersistent && finished.codexThreadId
      ? { threadId: finished.codexThreadId, lastTurnId: finished.codexTurnId || null } : null;
    let entry;
    try {
      entry = side.ask(conv, {
        question, anchorId: anchor.id, resume: plan.resume, cwd: cwdOf(conv), model: sel.model, effort, progress,
        provider: rt.provider, claudeDir: dirOf(rt.account), codex: codexFrom,
        history: rt.provider === 'codex' && !codexFrom ? historyText(conv, finished?.id ?? null) : '',
      });
    } catch (err) {
      throw new HttpError(err.status || 409, err.message);
    }
    await store.saveNow(conv);
    return sendJson(res, 202, { btw: entry });
  }

  async function sideQuestionApi(req, res, conv, id, method) {
    const entry = (conv.btw || []).find((b) => b.id === id);
    if (!entry) throw new HttpError(404, '旁路提问不存在');
    if (method === 'GET') return sendJson(res, 200, { btw: entry });
    if (method === 'DELETE') {
      side.cancel(id);
      conv.btw = conv.btw.filter((b) => b.id !== id);
      await store.saveNow(conv);
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  /** A message sent while a reply runs, added to that reply's turn as in the Claude Code terminal. */
  async function postFollowup(req, res, conv) {
    const NOT_RUNNING = '这条回复已经结束，请直接发送';
    if (!runs.isRunning(conv.id)) throw new HttpError(409, NOT_RUNNING);
    const { text, files } = await readInput(await readBody(req));
    if (COMPACT_RE.test(text)) throw new HttpError(400, '压缩上下文要等当前回复结束');
    const entry = {
      id: crypto.randomUUID(), text, attachments: files.map((f) => uploads.publicView(f)), createdAt: new Date().toISOString(),
    };
    const content = await uploads.buildContent(text, files);
    if (!runs.followup(conv.id, entry, content)) throw new HttpError(409, NOT_RUNNING);
    await store.saveNow(conv);
    return sendJson(res, 201, { followup: entry });
  }

  /** A new reply to an existing user message, as a sibling of the earlier replies. */
  async function regenerate(req, res, conv) {
    const body = await readBody(req);
    const userMessage = conv.messages.find((m) => m.id === body.userMessageId && m.role === 'user');
    if (!userMessage) throw new HttpError(400, '找不到要重新生成的消息');
    preflight(conv);
    const sel = selection(body, conv);
    const plan = turnPlan(conv, userMessage.parentId, sel);
    if (!plan.ok) throw new HttpError(409, plan.error);
    const files = (userMessage.attachments || []).map((a) => uploads.get(a.id)).filter(Boolean);
    for (const f of files) if (!(await uploads.exists(f))) throw new HttpError(400, `附件 ${f.name} 已丢失，无法重新生成`);
    const text = userMessage.parts.map((x) => x.text || '').join('');
    const content = await uploads.buildContent(text, files);
    const { assistantMessage, run } = await startTurn(conv, { parentId: userMessage.parentId, userMessage, content, sel, resume: plan.resume, carry: plan.carry });
    await store.saveNow(conv);
    return sendJson(res, 201, { assistantMessage, leafId: conv.leafId, run: { id: run.id, seq: run.seq, messageId: assistantMessage.id } });
  }

  /** /status: context window of the current branch (live from the CLI) and recorded spend. */
  async function conversationStatus(res, conv) {
    const path = pathTo(conv, conv.leafId);
    const total = (msgs) => {
      const t = { costUsd: 0, replies: 0, unrecorded: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      for (const m of msgs) {
        if (m.role !== 'assistant' || m.status === 'running' || m.status === 'stopping') continue;
        t.replies += 1;
        // Codex and Gemini replies record tokens but no price (they count against the subscription plan).
        if (!m.usage || (m.usage.costUsd === null && m.provider !== 'codex' && m.provider !== 'gemini')) { t.unrecorded += 1; continue; }
        t.costUsd += m.usage.costUsd || 0;
        for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) t[k] += m.usage[k] || 0;
      }
      t.costUsd = Math.round(t.costUsd * 1e6) / 1e6;
      return t;
    };
    const compacts = path.flatMap((m) => (m.role === 'assistant' ? m.parts.filter((p) => p.type === 'compact' && p.state === 'done').map((p) => ({ ...p, at: m.finishedAt })) : []));
    const leaf = path[path.length - 1];
    let sel;
    try {
      sel = selection({}, conv);
    } catch {
      sel = { model: conv.settings?.model || prefs.model || 'default', effort: '' };
    }
    const rt = runtimeOf(conv);
    const info = catalog.find(sel.model, rt.provider);
    let context = null;
    let contextError = null;
    let plan = resumePlan(conv, leaf?.id ?? null);
    if (rt.provider === 'codex') {
      // Codex reports the window with every reply: the newest one on this branch is current.
      const last = lastReply(conv, leaf?.id ?? null);
      context = last?.provider === 'codex' ? codexContext(last) : null;
      if (!context) contextError = '这个分支还没有 Codex 回复，发出一条消息后会显示';
      plan = { ok: true, resume: codexThreadPlan(conv, leaf?.id ?? null).mode !== 'new' ? {} : null };
    } else if (rt.provider === 'gemini') {
      const last = lastReply(conv, leaf?.id ?? null);
      context = last?.provider === 'gemini' ? geminiContext(last) : null;
      if (!context) contextError = '这个分支还没有 Gemini 回复，发出一条消息后会显示';
      plan = { ok: true, resume: geminiSessionPlan(conv, leaf?.id ?? null).mode !== 'new' ? {} : null };
    } else if (rt.provider !== 'claude') {
      contextError = `${providerName(rt.provider)} 上下文统计暂不支持实时探测`;
    } else if (!plan.ok) {
      contextError = plan.error;
    } else {
      try {
        context = await contextProbe.get({ resume: plan.resume, model: sel.model, cwd: cwdOf(conv), dir: dirOf(rt.account) });
      } catch (err) {
        contextError = err.message;
      }
    }
    // Each Claude session (forks start their own) keeps its own running total, so the chat's
    // total over all branches is the sum over its sessions, including replies made before the
    // web page recorded per-reply cost.
    const sessionIds = [...new Set(conv.messages.filter((m) => m.role === 'assistant' && m.sessionId).map((m) => m.sessionId))];
    const costs = await Promise.all(sessionIds.map((id) => sessionCost(cfg, id, cwdOf(conv))));
    const cli = sessionIds.length ? {
      costUsd: Math.round(costs.reduce((a, c) => a + (c?.costUsd || 0), 0) * 1e6) / 1e6,
      sessions: sessionIds.length, missing: costs.filter((c) => !c).length,
    } : null;
    return sendJson(res, 200, {
      runtime: runtimeId(rt.provider, rt.account), provider: rt.provider,
      model: { value: sel.model, effort: sel.effort || null, displayName: info?.displayName || sel.model, resolvedModel: info?.resolvedModel || null },
      running: runs.isRunning(conv.id),
      hasSession: Boolean(plan.ok && plan.resume),
      context, contextError,
      spend: { branch: total(path), all: total(conv.messages), cli },
      compactions: compacts.length,
      lastCompact: compacts.length ? compacts[compacts.length - 1] : null,
      fetchedAt: new Date().toISOString(),
    });
  }

  /** New order of the pinned chats (`ids`, top first); chats left out keep their place after them. */
  async function orderPinned(req, res) {
    const { ids } = await readBody(req);
    if (!Array.isArray(ids)) throw new HttpError(400, '缺少对话顺序');
    const rank = new Map(ids.map((id, i) => [String(id), i]));
    const pinned = store.list().filter((c) => Number.isFinite(c.pin)).sort((a, b) => a.pin - b.pin);
    const sorted = pinned.map((c, i) => [c, rank.has(c.id) ? rank.get(c.id) : ids.length + i]).sort((a, b) => a[1] - b[1]);
    for (const [i, [c]] of sorted.entries()) {
      if (c.pin !== i) { c.pin = i; await store.saveNow(c); }
    }
    return sendJson(res, 200, { conversations: sorted.map(([c]) => summary(c, runs)) });
  }

  async function patchConversation(req, res, conv) {
    const body = await readBody(req);
    if (typeof body.title === 'string') {
      const title = body.title.replace(/\s+/g, ' ').trim();
      if (!title || title.length > 80) throw new HttpError(400, '标题需要 1–80 个字');
      conv.title = title;
    }
    if (body.settings && typeof body.settings === 'object') {
      // Moves only this chat (from its next reply on); other chats and tasks keep their own.
      const rt = typeof body.settings.runtime === 'string' && body.settings.runtime ? resolveRuntime(body.settings.runtime) : runtimeOf(conv);
      if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
      const model = String(body.settings.model || '') || defaultSel(rt.provider).model;
      const effort = body.settings.effort ? String(body.settings.effort) : null;
      let m;
      try { m = catalog.validate(model, effort, rt.provider); } catch (err) { throw new HttpError(400, err.message); }
      conv.settings = { provider: rt.provider, account: rt.account, model: m.value, effort };
    }
    if (typeof body.leafId === 'string') {
      if (runs.isRunning(conv.id)) throw new HttpError(409, '回复进行中，暂时不能切换分支');
      if (!conv.messages.some((m) => m.id === body.leafId)) throw new HttpError(400, '分支不存在');
      conv.leafId = body.leafId;
    }
    // Pinning goes to the top of the pinned chats and does not count as activity.
    if (typeof body.pinned === 'boolean') {
      if (body.pinned) {
        const pins = store.list().map((c) => c.pin).filter(Number.isFinite);
        if (!Number.isFinite(conv.pin)) conv.pin = pins.length ? Math.min(...pins) - 1 : 0;
      } else delete conv.pin;
    }
    if (Object.keys(body).some((k) => k !== 'pinned')) store.touch(conv);
    await store.saveNow(conv);
    return sendJson(res, 200, { conversation: summary(conv, runs), leafId: conv.leafId });
  }

  async function browserApi(req, res, path, method) {
    if (!browser) throw new HttpError(404, '浏览器功能未启用');
    if (path === '/api/browser' && method === 'GET') return sendJson(res, 200, { browser: browser.snapshot() });
    if (path === '/api/browser/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const send = (snap) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(snap)}\n\n`); };
      send(browser.snapshot());
      browser.on('change', send);
      const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 20000);
      res.on('close', () => { clearInterval(ping); browser.off('change', send); });
      return undefined;
    }
    if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
    const body = await readBody(req);
    try {
      if (path === '/api/browser/start') await browser.start();
      else if (path === '/api/browser/stop') await browser.stop('所有者关闭');
      else if (path === '/api/browser/takeover') browser.takeover(ID_RE.test(String(body.convId || '')) ? body.convId : null);
      else if (path === '/api/browser/handback') {
        const r = await browser.handback();
        return sendJson(res, 200, { browser: browser.snapshot(), ...r });
      } else throw new HttpError(404, '接口不存在');
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(409, err.message);
    }
    return sendJson(res, 200, { browser: browser.snapshot() });
  }

  // Cron runs in this process's local time; report it as an IANA name the browser can use.
  const serverZone = (() => {
    for (const tz of [Intl.DateTimeFormat().resolvedOptions().timeZone, process.env.TZ]) {
      try { if (tz) { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } } catch { /* not IANA */ }
    }
    return null;
  })();
  /**
   * Sidebar history. With `limit`, one page newest-first plus a cursor (updatedAt|id) for the
   * next; `q` searches titles on the server so unloaded pages are searchable too.
   */
  function listConversations(res, url) {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    let list = store.list().slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    // `project=<id>` one project's chats, `project=none` the ungrouped ones; all when absent.
    const project = url.searchParams.get('project');
    if (project === 'none') list = list.filter((c) => !c.projectId);
    else if (project) list = list.filter((c) => c.projectId === project);
    // `pinned=1` the pinned chats in the owner's order (any project); `pinned=0` leaves them out
    // of a list (the sidebar shows them in their own section).
    const pinned = url.searchParams.get('pinned');
    if (pinned === '1') list = list.filter((c) => Number.isFinite(c.pin)).sort((a, b) => a.pin - b.pin);
    else if (pinned === '0') list = list.filter((c) => !Number.isFinite(c.pin));
    // Titles first; otherwise the text of any message (all branches), with a short excerpt.
    const snippets = new Map();
    if (q) {
      list = list.filter((c) => {
        if ((c.title || '新对话').toLowerCase().includes(q)) return true;
        const hit = messageExcerpt(c, q);
        if (hit) snippets.set(c.id, hit);
        return Boolean(hit);
      });
    }
    const view = (c) => (snippets.has(c.id) ? { ...summary(c, runs), snippet: snippets.get(c.id) } : summary(c, runs));
    if (!url.searchParams.has('limit')) return sendJson(res, 200, { conversations: list.map(view) });
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 40));
    const before = url.searchParams.get('before');
    if (before) {
      const [u, id] = before.split('|');
      list = list.filter((c) => c.updatedAt < u || (c.updatedAt === u && c.id < id));
    }
    const page = list.slice(0, limit);
    const last = page[page.length - 1];
    return sendJson(res, 200, {
      conversations: page.map(view),
      nextCursor: list.length > limit && last ? `${last.updatedAt}|${last.id}` : null,
    });
  }

  const tasksPayload = () => ({
    tasks: scheduler.list(), timezone: serverZone, utcOffsetMinutes: -new Date().getTimezoneOffset(), now: new Date().toISOString(),
  });

  async function tasksApi(req, res, path, method) {
    const wrap = async (fn) => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(err.retry ? 429 : 400, err.message);
      }
    };
    if (path === '/api/tasks') {
      if (method === 'GET') return sendJson(res, 200, tasksPayload());
      if (method === 'POST') {
        const body = await readBody(req);
        return wrap(async () => sendJson(res, 201, { task: await scheduler.create(body, 'owner'), ...tasksPayload() }));
      }
    }
    if (path === '/api/tasks/preview' && method === 'POST') {
      const cron = String((await readBody(req)).cron || '').trim();
      return wrap(async () => {
        parseCron(cron);
        const next = [];
        for (let t = new Date(), i = 0; i < 3; i += 1) {
          t = nextRun(cron, t);
          if (!t) break;
          next.push(t.toISOString());
        }
        return sendJson(res, 200, { text: describeCron(cron), next });
      });
    }
    const tm = path.match(/^\/api\/tasks\/([^/]+)(?:\/(run))?$/);
    if (!tm || !ID_RE.test(tm[1])) throw new HttpError(404, '接口不存在');
    if (!tm[2] && method === 'PATCH') {
      const body = await readBody(req);
      return wrap(async () => { await scheduler.update(tm[1], body, 'owner'); return sendJson(res, 200, tasksPayload()); });
    }
    if (!tm[2] && method === 'DELETE') return wrap(async () => { await scheduler.remove(tm[1]); return sendJson(res, 200, tasksPayload()); });
    if (tm[2] === 'run' && method === 'POST') {
      return wrap(async () => sendJson(res, 200, { task: await scheduler.runNow(tm[1]), ...tasksPayload() }));
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  /** Chat count and running state per project, in one pass over the chats. */
  const projectStats = () => {
    const stats = new Map();
    for (const c of store.list()) {
      if (!c.projectId) continue;
      const s = stats.get(c.projectId) || { conversations: 0, running: false };
      s.conversations += 1;
      s.running ||= runs.isRunning(c.id);
      stats.set(c.projectId, s);
    }
    return stats;
  };
  const projectView = (p, stats = projectStats()) => {
    const view = { ...p, conversations: 0, running: false, ...stats.get(p.id) };
    if (p.remote) {
      const m = machines.get(p.remote.machineId);
      const mv = m ? machines.view(m) : null;
      view.remote = {
        machineId: p.remote.machineId, path: p.remote.path, display: displayPath(p.remote.path),
        machine: m ? m.name : null, host: m ? m.host : null, online: mv ? mv.online : false,
      };
    }
    return view;
  };
  const projectsPayload = () => {
    const stats = projectStats();
    return { projects: projects.list().map((p) => projectView(p, stats)), defaultDir: cfg.claudeCwd };
  };

  /** Projects, and read-only browsing of a project's directory (or the default one). */
  async function projectsApi(req, res, url, method) {
    const wrap = async (fn) => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof FileError) throw new HttpError(err.status, err.message);
        throw err;
      }
    };
    const path = url.pathname;
    if (path === '/api/projects') {
      if (method === 'GET') return sendJson(res, 200, projectsPayload());
      if (method === 'POST') {
        const body = await readBody(req);
        return wrap(async () => {
          let remote = null;
          if (body.machineId) {
            // A project on one of the owner's computers: the folder must be inside an allowed
            // root and reachable now (listing it checks both, canonicalised on the remote side).
            const m = machines.get(String(body.machineId));
            if (!m) throw new HttpError(400, '远程机器不存在');
            const listed = await machines.listDir(m.id, String(body.remoteDir || ''), '');
            remote = { machineId: m.id, path: listed.root };
          }
          const project = await projects.create({ name: body.name, dir: remote ? '' : body.dir, remote });
          log.info(`新建项目 ${project.name} -> ${project.dir}${remote ? `（远程 ${remote.path}）` : ''}`);
          return sendJson(res, 201, { project: projectView(project), ...projectsPayload() });
        });
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/projects/order') {
      if (method !== 'PUT') throw new HttpError(405, '不支持的请求方法');
      const body = await readBody(req);
      return wrap(async () => { await projects.reorder(body.ids); return sendJson(res, 200, projectsPayload()); });
    }
    const pm = path.match(/^\/api\/projects\/([^/]+)(?:\/(tree|file|raw|part))?$/);
    if (!pm || !(ID_RE.test(pm[1]) || (pm[1] === DEFAULT_ROOT && pm[2]))) throw new HttpError(404, '接口不存在');
    const [, key, action] = pm;
    if (!action && method === 'PATCH') {
      const body = await readBody(req);
      const pinned = body.pinned === undefined ? undefined : Boolean(body.pinned);
      return wrap(async () => { await projects.update(key, { name: body.name, pinned }); return sendJson(res, 200, projectsPayload()); });
    }
    if (!action && method === 'DELETE') {
      if (!projects.get(key)) throw new HttpError(404, '项目不存在');
      // Its chats become ungrouped but keep running in the project's directory.
      for (const conv of store.list().filter((c) => c.projectId === key)) {
        delete conv.projectId;
        await store.saveNow(conv);
      }
      await projects.remove(key);
      return sendJson(res, 200, projectsPayload());
    }
    if (method !== 'GET' || !action) throw new HttpError(405, '不支持的请求方法');
    const rel = url.searchParams.get('path') || '';
    return wrap(async () => {
      if (action === 'tree') return sendJson(res, 200, { root: projects.rootDir(key), ...(await projects.listDir(key, rel)) });
      if (action === 'file') return sendJson(res, 200, { file: await projects.preview(key, rel, { sheet: Number(url.searchParams.get('sheet')) || 0 }) });
      if (action === 'part') return sendPart(res, await projects.part(key, rel, url.searchParams.get('entry') || ''));
      const file = await projects.raw(key, rel);
      return sendFile(req, res, { ...file, download: url.searchParams.get('download') === '1', html: url.searchParams.get('render') === 'html' });
    });
  }

  /**
   * Remote machines: configuration (owner only, behind the login like everything here) and
   * read-only browsing of their allowed folders over SFTP.
   */
  async function machinesApi(req, res, url, method) {
    const path = url.pathname;
    const payload = async () => ({ machines: machines.list(), sshHosts: await machines.hosts() });
    if (path === '/api/machines') {
      if (method === 'GET') return sendJson(res, 200, await payload());
      if (method === 'POST') {
        const m = await machines.create(await readBody(req));
        log.info(`添加远程机器 ${m.name} (${m.host})`);
        return sendJson(res, 201, { machine: machines.view(m), ...(await payload()) });
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    const mm = path.match(/^\/api\/machines\/([^/]+)(?:\/(status|tree|file|raw|part))?$/);
    if (!mm || !ID_RE.test(mm[1])) throw new HttpError(404, '接口不存在');
    const [, id, action] = mm;
    if (!action && method === 'PATCH') {
      await machines.update(id, await readBody(req));
      return sendJson(res, 200, await payload());
    }
    if (!action && method === 'DELETE') {
      const using = projects.list().filter((p) => p.remote?.machineId === id);
      if (using.length) throw new HttpError(409, `项目「${using.map((p) => p.name).join('、')}」在使用这台机器，请先删除这些项目`);
      if (!(await machines.remove(id))) throw new HttpError(404, '远程机器不存在');
      return sendJson(res, 200, await payload());
    }
    if ((method !== 'GET' && method !== 'HEAD') || !action) throw new HttpError(405, '不支持的请求方法');
    if (action === 'status') return sendJson(res, 200, { machine: await machines.check(id, { force: url.searchParams.get('force') === '1' }) });
    const root = url.searchParams.get('root') || '';
    const rel = url.searchParams.get('path') || '';
    if (action === 'tree') return sendJson(res, 200, await machines.listDir(id, root, rel));
    if (action === 'file') return sendJson(res, 200, { file: await machines.preview(id, root, rel, { sheet: Number(url.searchParams.get('sheet')) || 0 }) });
    if (action === 'part') return sendPart(res, await machines.part(id, root, rel, url.searchParams.get('entry') || ''));
    const file = await machines.raw(id, root, rel);
    return sendFile(req, res, { ...file, download: url.searchParams.get('download') === '1', html: url.searchParams.get('render') === 'html' });
  }

  /**
   * The owner's command line for a project (or the default directory): run one command at a
   * time, type into it, stop it; `events` streams a snapshot and then the live output.
   */
  async function terminalApi(req, res, path, method) {
    const tm = path.match(/^\/api\/terminal\/([^/]+)(?:\/(events|run|input|stop|clear))?$/);
    if (!tm || !(ID_RE.test(tm[1]) || tm[1] === DEFAULT_ROOT)) throw new HttpError(404, '接口不存在');
    const [, key, action] = tm;
    let dir;
    try { dir = projects.rootDir(key); } catch (err) { throw new HttpError(err.status || 404, err.message); }
    if (!action && method === 'GET') return sendJson(res, 200, terminal.snapshot(key, dir));
    if (action === 'events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const send = (ev) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`); };
      send({ type: 'snapshot', ...terminal.snapshot(key, dir) });
      const listener = (k, ev) => { if (k === key) send(ev); };
      terminal.on('event', listener);
      const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 20000);
      res.on('close', () => { clearInterval(ping); terminal.off('event', listener); });
      return undefined;
    }
    if (method !== 'POST' || !action || action === 'events') throw new HttpError(405, '不支持的请求方法');
    const body = await readBody(req);
    if (action === 'run') {
      const command = typeof body.command === 'string' ? body.command.trim() : '';
      if (!command) throw new HttpError(400, '命令不能为空');
      if (command.length > MAX_MESSAGE) throw new HttpError(400, '命令过长');
      try {
        const entry = await terminal.run(key, dir, command);
        log.info(`终端命令 root=${key}: ${command.split('\n')[0].slice(0, 200)}`);
        return sendJson(res, 201, { entry });
      } catch (err) {
        throw new HttpError(409, err.message);
      }
    }
    if (action === 'input') {
      if (!terminal.input(key, String(body.text ?? ''))) throw new HttpError(409, '没有正在运行的命令');
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'stop') {
      if (!terminal.stop(key)) throw new HttpError(409, '没有正在运行的命令');
      return sendJson(res, 200, { ok: true });
    }
    terminal.clear(key);
    return sendJson(res, 200, terminal.snapshot(key, dir));
  }

  /**
   * The app's own MCP servers for Claude runs (tasks, media): loopback only, per-run bearer
   * token, never through nginx.
   */
  async function internalRpc(req, res, mcp) {
    const remote = req.socket.remoteAddress || '';
    if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote) || req.headers['x-real-ip'] || req.headers['x-forwarded-for']) {
      throw new HttpError(404, '未找到');
    }
    if (!mcp.authorized(req)) throw new HttpError(401, 'unauthorized');
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST' });
      return res.end();
    }
    if (req.method === 'DELETE') {
      res.writeHead(200);
      return res.end();
    }
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 256 * 1024) throw new HttpError(413, 'too large');
      chunks.push(chunk);
    }
    let parsed;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid json'); }
    const runId = mcp.runFor?.(req) ?? null;
    const out = [];
    for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
      const [, body] = await mcp.handle(msg || {}, runId);
      if (body) out.push(body);
    }
    if (!out.length) {
      res.writeHead(202);
      return res.end();
    }
    return sendJson(res, 200, Array.isArray(parsed) ? out : out[0]);
  }

  /** Claude runs reach BrowserOS through here; only from this host, never through nginx. */
  async function internalMcp(req, res) {
    const remote = req.socket.remoteAddress || '';
    if (!browser || !/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote) || req.headers['x-real-ip'] || req.headers['x-forwarded-for']) {
      throw new HttpError(404, '未找到');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new HttpError(413, 'too large');
      chunks.push(chunk);
    }
    try {
      return await browser.handleMcp(req, res, Buffer.concat(chunks));
    } catch (err) {
      log.warn('浏览器 MCP 请求失败', err.message);
      if (res.headersSent) return res.end();
      return sendJson(res, 502, { error: err.message });
    }
  }

  async function upload(req, res) {
    let name = '';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { /* keep empty */ }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD) throw new HttpError(413, `文件超过 ${MAX_UPLOAD / 1024 / 1024} MB 上限`);
    const result = await uploads.save(req, { name, type: req.headers['content-type'] });
    if (result.error) throw new HttpError(400, result.error);
    return sendJson(res, 201, { attachment: uploads.publicView(result.item) });
  }

  /** An attachment (or a file Claude showed): the bytes, reader data, or an embedded image. */
  async function serveUpload(req, res, id, action, url) {
    const u = uploads.get(id);
    if (!u) throw new HttpError(404, '附件不存在');
    const st = await stat(u.path).catch(() => null);
    if (!st?.isFile()) throw new HttpError(404, '附件已丢失');
    if (action === 'preview') {
      const file = await buildPreview(u.path, { display: u.name, name: u.name, sheet: Number(url.searchParams.get('sheet')) || 0 });
      return sendJson(res, 200, { file });
    }
    if (action === 'part') return sendPart(res, await previewPart(u.path, url.searchParams.get('entry') || ''));
    // The stored type came from the uploading browser; inline only for types that cannot script.
    const type = typeOf(u.name) || (/^(image|audio|video)\//.test(u.type) ? u.type : null);
    return sendFile(req, res, {
      path: u.path, name: u.name, size: st.size, type, download: url.searchParams.get('download') === '1', cache: 'private, max-age=86400',
      html: url.searchParams.get('render') === 'html',
    });
  }

  function sendPart(res, { data, type }) {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'private, max-age=3600' });
    return res.end(data);
  }

  /**
   * Any file a reply names, outside a project too: `path` absolute, `~/…` or relative to the
   * chat's directory (`conv`). Credential locations are refused (hostfiles.js).
   */
  async function hostFilesApi(req, res, url, action) {
    const convId = url.searchParams.get('conv');
    const conv = convId && ID_RE.test(convId) ? store.get(convId) : null;
    const base = conv ? cwdOf(conv) : cfg.claudeCwd;
    const raw = url.searchParams.get('path') || '';
    if (action === 'file') {
      const real = await hostFiles.locate(raw, base);
      const file = await buildPreview(real, { display: real, sheet: Number(url.searchParams.get('sheet')) || 0 });
      return sendJson(res, 200, { file: { ...file, absolute: true } });
    }
    const { real, size } = await hostFiles.file(raw, base);
    if (action === 'part') return sendPart(res, await previewPart(real, url.searchParams.get('entry') || ''));
    const name = real.split('/').pop();
    return sendFile(req, res, {
      path: real, name, size, type: typeOf(name), download: url.searchParams.get('download') === '1', html: url.searchParams.get('render') === 'html',
    });
  }

  async function remoteImage(req, res, url) {
    const img = await remoteImages.get(url.searchParams.get('url'));
    return sendFile(req, res, { path: img.path, name: 'image', size: img.size, type: img.type, cache: 'private, max-age=86400' });
  }

  async function api(req, res, url) {
    const { pathname: path } = url;
    const method = req.method;
    if (method !== 'GET' && method !== 'HEAD' && !checkOrigin(req.headers)) throw new HttpError(403, '请求来源无效');
    if (path === '/api/login' && method === 'POST') return login(req, res);
    // Public, read-only snapshot behind an unguessable token.
    const pub = path.match(/^\/api\/share\/([^/]+)$/);
    if (pub && method === 'GET') {
      const s = shares.get(pub[1]);
      if (!s) throw new HttpError(404, '分享链接不存在或已失效');
      return sendJson(res, 200, { title: s.title, updatedAt: s.updatedAt, messages: s.messages }, { 'X-Robots-Tag': 'noindex, nofollow' });
    }

    const token = readCookie(req, COOKIE);
    const authed = sessions.validate(token);
    if (path === '/api/session' && method === 'GET') return sendJson(res, 200, { authenticated: authed });
    if (!authed) throw new HttpError(401, '未登录');

    if (path === '/api/logout' && method === 'POST') {
      await sessions.destroy(token);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Max-Age=0; ${cookieFlags}` });
    }
    if (path === '/api/conversations') {
      if (method === 'GET') return listConversations(res, url);
      if (method === 'POST') return createConversation(req, res);
    }
    if (path === '/api/conversations/order' && method === 'PUT') return orderPinned(req, res);
    const modelsPayload = () => ({
      ...catalog.publicList(), prefs, runtimes: runtimeList(), defaultRuntime: runtimeId(defaultRuntime().provider, defaultRuntime().account),
    });
    if (path === '/api/models' && method === 'GET') return sendJson(res, 200, modelsPayload());
    if (path === '/api/models/refresh' && method === 'POST') {
      const body = await readBody(req);
      const rt = typeof body.runtime === 'string' && body.runtime ? resolveRuntime(body.runtime) : null;
      try { await catalog.refresh(rt?.provider); } catch (err) { throw new HttpError(502, `刷新模型列表失败：${err.message}`); }
      return sendJson(res, 200, modelsPayload());
    }
    if (path === '/api/prefs' && method === 'PUT') {
      // Partial update: the model picker sends runtime/model/effort, settings sends the rest.
      // These are the defaults for new chats; existing chats and tasks keep their own.
      const body = await readBody(req);
      if (typeof body.runtime === 'string' && body.runtime) {
        const rt = resolveRuntime(body.runtime);
        if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
        body.provider = rt.provider;
        if (rt.account) body.claudeAccount = rt.account;
      }
      const next = { ...prefs };
      if (body.provider !== undefined && body.provider !== provider()) {
        if (!configured.includes(body.provider)) throw new HttpError(400, '没有配置这个 AI 服务');
        const targetService = providerService(body.provider);
        if (targetService) {
          // A service already checked is not checked again (that costs a model call).
          const state = targetService.availability.state === 'ready' ? targetService.availability : await targetService.check();
          if (state.state !== 'ready') throw new HttpError(409, state.message);
          if (!targetService.models.length) await targetService.refresh();
        }
        const old = provider();
        next.providerModels = { ...(prefs.providerModels || {}), [old]: { model: prefs.model, effort: prefs.effort } };
        next.provider = body.provider;
        const saved = next.providerModels[body.provider];
        const list = targetService ? targetService.models : catalog.models;
        const choice = saved && list.find((x) => x.value === saved.model);
        next.model = choice?.value || targetService?.defaultModel || 'default';
        next.effort = choice?.efforts.includes(saved.effort) ? saved.effort : null;
      }
      if (body.model !== undefined) {
        next.model = String(body.model || '');
        next.effort = body.effort ? String(body.effort) : null;
        try { catalog.validate(next.model, next.effort, next.provider || 'claude'); } catch (err) { throw new HttpError(400, err.message); }
      }
      if (body.maxRuns !== undefined) {
        const n = Number(body.maxRuns);
        if (!Number.isInteger(n) || n < 1 || n > MAX_RUNS_CAP) throw new HttpError(400, `并发数需要在 1–${MAX_RUNS_CAP} 之间`);
        next.maxRuns = n;
        log.info(`并发上限改为 ${n}`);
      }
      if (body.permissionMode !== undefined) {
        if (!PERMISSION_MODES.includes(body.permissionMode)) throw new HttpError(400, '不支持的权限模式');
        next.permissionMode = body.permissionMode;
        log.info(`权限模式改为 ${next.permissionMode}`);
      }
      if (body.remoteImages !== undefined) {
        if (!REMOTE_IMAGE_MODES.includes(body.remoteImages)) throw new HttpError(400, '不支持的外链图片设置');
        next.remoteImages = body.remoteImages;
      }
      if (body.claudeAccount !== undefined) {
        const target = claudeAccounts.find((a) => a.id === body.claudeAccount);
        if (!target) throw new HttpError(400, '没有这个 Claude 账号');
        if (next.claudeAccount !== target.id) log.info(`新对话默认 Claude 账号改为「${target.name}」`);
        next.claudeAccount = target.id;
      }
      if (next.provider !== prefs.provider) log.info(`新对话默认 AI 服务改为 ${providerName(next.provider || 'claude')}`);
      prefs = next;
      await writeJsonAtomic(prefsPath, prefs);
      return sendJson(res, 200, { prefs });
    }
    if (path === '/api/providers' && method === 'GET') return sendJson(res, 200, {
      active: provider(), providers: [{ id: 'claude', name: 'Claude', active: provider() === 'claude' },
        ...(cfg.geminiBin ? [{ id: 'gemini', name: 'Gemini · Google AI', email: cfg.geminiEmail, active: provider() === 'gemini',
          availability: gemini.availability, webUrl: `https://gemini.google.com/app?authuser=${encodeURIComponent(cfg.geminiEmail)}` }] : []),
        ...(cfg.codexBin ? [{ id: 'codex', name: 'Codex · ChatGPT', email: codex.account?.email || cfg.codexEmail, active: provider() === 'codex',
          availability: codex.availability, webUrl: 'https://chatgpt.com/', webLabel: '打开 ChatGPT' }] : [])],
    });
    if (path === '/api/providers/gemini/check' && method === 'POST') {
      if (!cfg.geminiBin) throw new HttpError(400, '尚未配置 Gemini');
      return sendJson(res, 200, { availability: await gemini.check() });
    }
    if (path === '/api/providers/codex/check' && method === 'POST') {
      if (!cfg.codexBin) throw new HttpError(400, '尚未配置 Codex');
      return sendJson(res, 200, { availability: await codex.check() });
    }
    if (path === '/api/account-links' && method === 'GET') return sendJson(res, 200, { links: cfg.accountLinks || [] });
    if (path === '/api/claude-accounts' && method === 'GET') {
      const active = activeAccount();
      return sendJson(res, 200, {
        accounts: claudeAccounts.map((a) => ({ id: a.id, name: a.name, active: a === active, sharedHistory: a.sharedHistory })),
      });
    }
    if (path === '/api/account' && method === 'GET') {
      // `runtime=` one service/account's usage; the default one's otherwise.
      const rt = (url.searchParams.get('runtime') && resolveRuntime(url.searchParams.get('runtime'))) || defaultRuntime();
      const force = url.searchParams.get('refresh') === '1';
      try {
        if (rt.provider === 'gemini') return sendJson(res, 200, { ...(await gemini.get({ force })), provider: 'gemini', runtime: 'gemini' });
        if (rt.provider === 'codex') return sendJson(res, 200, { ...(await codex.get({ force })), provider: 'codex', runtime: 'codex' });
        const { account: acct, version, usage, fetchedAt } = await accountService(rt.account).get({ force });
        return sendJson(res, 200, { account: acct, version, usage, fetchedAt, claudeAccount: rt.account, runtime: runtimeId('claude', rt.account) });
      } catch (err) {
        throw new HttpError(502, `读取账号信息失败：${err.message}`);
      }
    }
    if (path === '/api/commands' && method === 'GET') {
      const rt = (url.searchParams.get('runtime') && resolveRuntime(url.searchParams.get('runtime'))) || defaultRuntime();
      if (!FEATURES[rt.provider].commands) return sendJson(res, 200, { commands: [] });
      const account = accountService(rt.account);
      if (!account.data) {
        try { await account.get(); } catch (err) { throw new HttpError(502, `读取指令列表失败：${err.message}`); }
      }
      return sendJson(res, 200, { commands: account.commands() });
    }
    if (path === '/api/system' && method === 'GET') {
      return sendJson(res, 200, { ...(await memory()), activeRuns: runs.activeCount, maxRuns: maxRuns(), maxRunsCap: MAX_RUNS_CAP });
    }
    if (path.startsWith('/api/tasks')) return tasksApi(req, res, path, method);
    if (path === '/api/projects' || path.startsWith('/api/projects/')) return projectsApi(req, res, url, method);
    if (path === '/api/machines' || path.startsWith('/api/machines/')) return machinesApi(req, res, url, method);
    if (path.startsWith('/api/terminal/')) return terminalApi(req, res, path, method);
    if (path.startsWith('/api/browser')) return browserApi(req, res, path, method);
    if (path === '/api/uploads' && method === 'POST') return upload(req, res);
    const um = path.match(/^\/api\/uploads\/([^/]+)(?:\/(preview|part))?$/);
    if (um && (method === 'GET' || method === 'HEAD') && ID_RE.test(um[1])) return serveUpload(req, res, um[1], um[2], url);
    const fm = path.match(/^\/api\/files\/(file|raw|part)$/);
    if (fm && (method === 'GET' || method === 'HEAD')) return hostFilesApi(req, res, url, fm[1]);
    if (path === '/api/media/remote' && (method === 'GET' || method === 'HEAD')) return remoteImage(req, res, url);

    if (path === '/api/shares' && method === 'GET') return sendJson(res, 200, { shares: shares.list() });
    const sm = path.match(/^\/api\/shares\/([^/]+)$/);
    if (sm && method === 'DELETE') {
      if (!(await shares.remove(sm[1]))) throw new HttpError(404, '分享链接不存在');
      return sendJson(res, 200, { shares: shares.list() });
    }

    const m = path.match(/^\/api\/conversations\/([^/]+)(?:\/(messages|commands|followups|regenerate|stop|events|approvals|share|status|btw)(?:\/([^/]+))?)?$/);
    if (!m || !ID_RE.test(m[1])) throw new HttpError(404, '接口不存在');
    const conv = store.get(m[1]);
    if (!conv) throw new HttpError(404, '对话不存在');
    const [, , action, sub] = m;

    if (!action && method === 'GET') {
      let view = { messages: conv.messages, leafId: conv.leafId, tips: conv.tips || {} };
      if (url.searchParams.get('view') === 'window') {
        try { view = conversationWindow(conv, url.searchParams); }
        catch (err) { throw new HttpError(400, err.message); }
      }
      return sendConversationJson(req, res, {
        conversation: { ...summary(conv, runs), ...view, run: runs.publicState(conv.id), btw: conv.btw || [] },
      });
    }
    if (action === 'commands' && method === 'GET') {
      const commands = pathTo(conv, conv.leafId).flatMap((msg) => msg.parts
        .filter((p) => p.type === 'tool' && p.name === 'Bash')
        .map((p) => ({ id: p.id, messageId: msg.id, command: p.summary || '', desc: p.summary,
          state: p.state, at: p.at || msg.createdAt, deferredDetail: Boolean(p.detail || p.output) })));
      return sendConversationJson(req, res, { commands });
    }
    if (action === 'messages' && sub && method === 'GET') {
      const msg = conv.messages.find((item) => item.id === sub);
      if (!msg) throw new HttpError(404, '消息不存在');
      if (url.searchParams.has('tool')) {
        const part = msg.parts.find((p) => p.type === 'tool' && p.id === url.searchParams.get('tool'));
        if (!part) throw new HttpError(404, '操作记录不存在');
        return sendConversationJson(req, res, { part });
      }
      return sendConversationJson(req, res, { message: messageView(msg, { fullText: true }) });
    }
    if (!action && method === 'PATCH') return patchConversation(req, res, conv);
    if (action === 'regenerate' && method === 'POST') return regenerate(req, res, conv);
    if (action === 'status' && method === 'GET') return conversationStatus(res, conv);
    if (!action && method === 'DELETE') {
      if (runs.isRunning(conv.id)) throw new HttpError(409, '请先停止正在进行的回复');
      for (const b of conv.btw || []) side.cancel(b.id);
      await shares.removeForConv(conv.id);
      await store.delete(conv.id);
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'share') {
      const view = (s) => (s ? shares.summary(s) : null);
      if (method === 'GET') return sendJson(res, 200, { share: view(shares.forConv(conv.id)) });
      if (method === 'POST') {
        try {
          return sendJson(res, 200, { share: view(await shares.upsert(conv)) });
        } catch (err) {
          throw new HttpError(400, err.message);
        }
      }
      if (method === 'DELETE') {
        await shares.removeForConv(conv.id);
        return sendJson(res, 200, { share: null });
      }
    }
    if (action === 'messages' && method === 'POST') return postMessage(req, res, conv);
    if (action === 'followups' && method === 'POST') return postFollowup(req, res, conv);
    if (action === 'btw' && !sub && method === 'POST') return postSideQuestion(req, res, conv);
    if (action === 'btw' && sub) return sideQuestionApi(req, res, conv, sub, method);
    if (action === 'events' && method === 'GET') return streamEvents(req, res, conv, url);
    if (action === 'stop' && method === 'POST') {
      if (!runs.stop(conv.id)) throw new HttpError(409, '没有正在进行的回复');
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'approvals' && sub && method === 'POST') {
      const body = await readBody(req);
      if (!['allow', 'allow_run', 'deny'].includes(body.decision)) throw new HttpError(400, '无效的决定');
      if (!runs.decide(conv.id, sub, body.decision)) throw new HttpError(409, '这个授权请求已失效');
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  // Static files are revalidated (ETag) instead of re-sent, and text is gzipped once per version:
  // the page is used from phones far from the server.
  const gzipCache = new Map();
  const versionOf = (st) => `${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}`;

  /**
   * The page, with every top-level script and style addressed as `/<file>?v=<version>` (an import
   * map covers the modules' own imports). Those answers are cached for good, so opening the page
   * again costs one request for this file instead of one revalidation per module, each a round
   * trip across the Pacific for a phone in China. The import map is inline, so the CSP names its hash.
   */
  async function serveIndex(req, res) {
    const names = (await readdir(PUBLIC_DIR)).filter((n) => /^[\w.-]+\.(js|css)$/.test(n));
    const versions = new Map(await Promise.all(names.map(async (n) => [n, versionOf(await stat(join(PUBLIC_DIR, n)))])));
    const url = (n) => `/${n}?v=${versions.get(n)}`;
    const map = JSON.stringify({ imports: Object.fromEntries(names.filter((n) => n.endsWith('.js')).map((n) => [`/${n}`, url(n)])) });
    let html = await readFile(join(PUBLIC_DIR, 'index.html'), 'utf8');
    html = html.replace(/(href|src)="\/([\w.-]+\.(?:js|css))"/g, (m, attr, n) => (versions.has(n) ? `${attr}="${url(n)}"` : m));
    // Before the first module (preload) so that every module resolves through it.
    html = html.replace(/(\s*)(<link rel="modulepreload"|<script type="module")/, `$1<script type="importmap">${map}</script>$1$2`);
    const hash = createHash('sha256').update(map).digest('base64');
    const csp = String(res.getHeader('Content-Security-Policy') || SECURITY_HEADERS['Content-Security-Policy']);
    const etag = `"${createHash('sha1').update(html).digest('base64url').slice(0, 20)}"`;
    const headers = {
      'Content-Type': MIME['.html'], ETag: etag, Vary: 'Accept-Encoding', 'Cache-Control': 'no-cache',
      'Content-Security-Policy': csp.replace("script-src 'self'", `script-src 'self' 'sha256-${hash}'`),
    };
    const tags = String(req.headers['if-none-match'] || '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (tags.includes(etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    let data = Buffer.from(html);
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      data = gzipSync(data, { level: 6 });
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : data);
  }
  async function serveStatic(req, res, path) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: '不支持的请求方法' });
    let rel;
    try {
      rel = path === '/' ? 'index.html' : normalize(decodeURIComponent(path)).replace(/^[/\\]+/, '');
    } catch {
      return sendJson(res, 404, { error: '未找到' });
    }
    const file = join(PUBLIC_DIR, rel);
    const ext = extname(file);
    const type = MIME[ext];
    if (!file.startsWith(PUBLIC_DIR) || !type || rel.includes('..')) return sendJson(res, 404, { error: '未找到' });
    let st;
    try {
      st = await stat(file);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      return sendJson(res, 404, { error: '未找到' });
    }
    if (rel === 'index.html') return serveIndex(req, res);
    const etag = `"${versionOf(st)}"`;
    // Vendored libraries live under a versioned path and never change in place; the page asks
    // for its own scripts and styles as `?v=<version>` (serveIndex), which never change either.
    const versioned = new URL(req.url, 'http://local').searchParams.get('v') === versionOf(st);
    const headers = {
      'Content-Type': type, ETag: etag, Vary: 'Accept-Encoding',
      'Cache-Control': rel.startsWith('vendor/') || versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    // pdf.js decodes some image formats with WebAssembly inside its worker; the page itself keeps the strict CSP.
    if (rel.startsWith('vendor/pdfjs/') && (ext === '.mjs' || ext === '.js')) {
      headers['Content-Security-Policy'] = SECURITY_HEADERS['Content-Security-Policy'].replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'");
    }
    const tags = String(req.headers['if-none-match'] || '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (tags.includes(etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    let data;
    try { data = await readFile(file); } catch { return sendJson(res, 404, { error: '未找到' }); }
    if (COMPRESSIBLE.has(ext) && data.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      const key = `${file}|${etag}`;
      let gz = gzipCache.get(key);
      if (!gz) {
        gz = gzipSync(data, { level: 6 });
        gzipCache.set(key, gz);
        if (gzipCache.size > 200) gzipCache.delete(gzipCache.keys().next().value);
      }
      data = gz;
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : data);
  }

  /** noVNC's ES modules, read-only from the system package (core/ and vendor/ only). */
  async function serveNovnc(req, res, path) {
    const rel = normalize(decodeURIComponent(path.slice('/vendor/novnc/'.length))).replace(/^[/\\]+/, '');
    if (rel.includes('..') || !/^(core|vendor)\/[\w/.-]+\.js$/.test(rel)) return sendJson(res, 404, { error: '未找到' });
    try {
      const data = await readFile(join(NOVNC_DIR, rel));
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'public, max-age=86400', 'Content-Length': data.length });
      return res.end(data);
    } catch {
      return sendJson(res, 404, { error: '未找到' });
    }
  }

  // Live view: authenticated, same-origin WebSocket to the browser display.
  function onUpgrade(req, socket) {
    socket.on('error', () => {});
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return rejectUpgrade(socket, 400, 'Bad Request'); }
    if (url.pathname !== '/api/browser/vnc' || !browser) return rejectUpgrade(socket, 404, 'Not Found');
    if (!checkHost(req.headers.host, cfg.allowedHosts)) return rejectUpgrade(socket, 421, 'Misdirected Request');
    if (!checkOrigin(req.headers)) return rejectUpgrade(socket, 403, 'Forbidden');
    if (!sessions.validate(readCookie(req, COOKIE))) return rejectUpgrade(socket, 401, 'Unauthorized');
    browser.connectViewer().then((vnc) => {
      if (socket.destroyed) { vnc.destroy(); return; }
      if (!acceptUpgrade(req, socket, { protocols: ['binary'] })) { vnc.destroy(); return; }
      socket.setNoDelay(true);
      const filter = new RfbFilter(() => browser.canInput());
      bridge(socket, vnc, { filterIn: (chunk) => filter.push(chunk) });
    }).catch((err) => {
      log.warn('打开浏览器画面失败', err.message);
      rejectUpgrade(socket, 503, 'Service Unavailable');
    });
    return undefined;
  }

  const server = http.createServer((req, res) => {
    const started = performance.now();
    if (req.method === 'GET' && /^\/api\/conversations\/[0-9a-f-]+(?:[/?]|$)/.test(req.url) && !req.url.includes('/events')) {
      res.once('finish', () => log.info('conversation-read', JSON.stringify({
        status: res.statusCode, ms: Math.round(performance.now() - started),
        bytes: Number(res.getHeader('Content-Length')) || null,
      })));
    }
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let url = null;
    const handle = async () => {
      try {
        url = new URL(req.url, 'http://local');
      } catch {
        throw new HttpError(400, '请求地址无效');
      }
      if (!checkHost(req.headers.host, cfg.allowedHosts)) throw new HttpError(421, '不允许的主机名');
      // Explicit wss: source for the live view (older Safari does not match ws to 'self').
      const host = String(req.headers.host).toLowerCase();
      if (/^[a-z0-9.-]+(:\d{1,5})?$/.test(host)) res.setHeader('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'].replace("connect-src 'self'", `connect-src 'self' wss://${host} ws://${host}`));
      if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
      if (url.pathname === '/internal/mcp/browseros') return internalMcp(req, res);
      if (url.pathname === '/internal/mcp/tasks') return internalRpc(req, res, taskMcp);
      if (url.pathname === '/internal/mcp/media') return internalRpc(req, res, mediaMcp);
      if (url.pathname.startsWith('/api/')) return api(req, res, url);
      if (url.pathname.startsWith('/vendor/novnc/')) return serveNovnc(req, res, url.pathname);
      const share = url.pathname.match(/^\/s\/([^/]+)$/);
      if (share) {
        if (!TOKEN_RE.test(share[1])) throw new HttpError(404, '未找到');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        return serveStatic(req, res, '/share.html');
      }
      return serveStatic(req, res, url.pathname);
    };
    handle().catch((err) => {
      const status = statusOf(err);
      if (status === 500) log.error('请求处理失败', req.method, url?.pathname, err);
      if (res.headersSent) return res.end();
      return sendJson(res, status, { error: status === 500 ? '服务器内部错误' : err.message, ...(err.extra || {}) });
    });
  });
  server.requestTimeout = 60000;
  server.on('upgrade', onUpgrade);

  /** One scheduled run: a new chat each time, or the task's own chat when target is "same". */
  scheduler.fire = async (task) => {
    const busy = (message) => Object.assign(new Error(message), { retry: true });
    if (runs.activeCount >= maxRuns()) throw busy('同时进行的回复已达上限');
    let conv = task.target === 'same' && task.conversationId ? store.get(task.conversationId) : null;
    if (conv && runs.isRunning(conv.id)) throw busy('目标对话正在回复中');
    // The task's own runtime, whatever the default is now.
    const rt = providerOfTask(task);
    const runtime = rt && resolveRuntime(runtimeId(rt.provider, rt.account));
    if (!runtime) throw new Error(`任务所用的 AI 服务（${rt?.provider || task.model}）在这台服务器上不可用`);
    const body = { runtime: runtimeId(runtime.provider, runtime.account), model: task.model || '', effort: task.effort || '' };
    let plan = null;
    let sel = null;
    if (conv) {
      const leaf = conv.messages.find((m) => m.id === conv.leafId);
      sel = selection(body, conv);
      plan = leaf?.role === 'assistant' ? turnPlan(conv, leaf.id, sel) : null;
      if (!plan?.ok) { conv = null; plan = null; }
    }
    if (!conv) conv = await store.create({ provider: runtime.provider, account: runtime.account });
    const parentId = plan ? conv.leafId : null;
    if (!plan) sel = selection(body, conv);
    const userMessage = {
      id: crypto.randomUUID(), role: 'user', parentId, createdAt: new Date().toISOString(), status: 'done',
      parts: [{ type: 'text', text: task.prompt }], attachments: [], scheduledTask: { id: task.id, name: task.name },
    };
    conv.messages.push(userMessage);
    if (!conv.title) conv.title = makeTitle(`定时：${task.name}`);
    await startTurn(conv, { parentId, userMessage, content: task.prompt, sel, resume: plan ? plan.resume : null, carry: plan?.carry || null });
    await store.saveNow(conv);
    return { conversationId: conv.id };
  };
  scheduler.start();

  return Object.assign(app, {
    server,
    secretPath,
    accountService,
    scheduler,
    taskMcp,
    mediaMcp,
    catalog,
    uploads,
    remoteImages,
    hostFiles,
    machines,
    side,
    browser,
    runs,
    store,
    listen() {
      return new Promise((resolve) => server.listen(cfg.port, cfg.host, () => resolve(server.address())));
    },
    async close() {
      scheduler.stop();
      terminal.shutdown();
      side.shutdown();
      server.close();
      await runs.shutdown();
      server.closeAllConnections();
      await store.flushAll();
      clearInterval(browser?.idleTimer);
    },
  });
}

async function main() {
  const cfg = loadConfig();
  const log = {
    info: (...a) => console.log(...a),
    warn: (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
  };
  const app = await createApp(cfg, log);
  const addr = await app.listen();
  log.info(`assistant-web 已启动 http://${addr.address}:${addr.port}`);
  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    log.info(`收到 ${signal}，正在停止…`);
    setTimeout(() => { log.error('停止超时，强制退出'); process.exit(1); }, 10000).unref();
    await app.close().catch((err) => log.error('停止时出错', err));
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    console.error('启动失败', err);
    process.exit(1);
  });
}
