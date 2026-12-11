import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { SessionStore, checkHost, checkOrigin, ensureCredentials } from './auth.js';
import { ConversationStore, ID_RE, pathTo } from './store.js';
import { RunManager } from './runner.js';
import { LocalRunHost } from './run-link.js';
import { recoverRuns } from './run-recovery.js';
import { RunTools } from './run-tools.js';
import { LinkStats } from './link-stats.js';
import { ModelCatalog } from './models.js';
import { GeminiService, geminiContext, geminiSessionPlan } from './gemini.js';
import { CodexService } from './codex.js';
import { PROVIDERS, catalogKey, idOfRuntime, machineField, parseRuntime, runtimeId } from './runtimes.js';
import { REMOTE_FEATURES, RemoteHosts, RemoteServices, TOOL_NAME, shortVersion } from './remote-runtimes.js';
import { UploadStore } from './uploads.js';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { BrowserManager } from './browser.js';
import { AccountService } from './account.js';
import { sharesProjects } from './claude-accounts.js';
import { ContextProbe } from './context.js';
import { MediaMcp, snapshotReplyImages } from './media.js';
import { TaskMcp, TaskScheduler } from './schedule.js';
import { ShareStore, TOKEN_RE } from './shares.js';
import { ProjectStore } from './projects.js';
import { TerminalManager } from './terminal.js';
import { HostFiles } from './hostfiles.js';
import { RemoteImages } from './remote.js';
import { MachineStore } from './machines.js';
import { Monitor } from './monitor.js';
import { SideQuestions } from './sidequestion.js';
import { AppEvents } from './events.js';
import { createUiAdapter } from './ui-config.js';
import { COOKIE, HttpError, SECURITY_HEADERS, createStaticHandlers, hostMemory, internalMcp, internalRpc, readBody, readCookie, sendJson, serverTimeZone, statusOf } from './http.js';
import { UI_API_PATH, createAccountRoutes } from './routes-account.js';
import { createPanelRoutes } from './routes-panels.js';
import { CENTER_PATH, createCenterRoutes } from './routes-center.js';
import { MEMORY_API_PATH, MEMORY_EXTERNAL_PATH, createMemoryRoutes } from './routes-memory.js';
import { createChatRoutes } from './routes-chat.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MAX_RUNS_CAP = 6;
const REMOTE_IMAGE_MODES = ['auto', 'click'];
const RECHECK_FAILED_MS = 10 * 60 * 1000;
const RECHECK_ACCOUNT_MS = 30 * 1000;

const FEATURES = {
  claude: { compact: true, btw: true, context: true, commands: true },
  codex: { compact: true, btw: true, context: true, commands: false },
  gemini: { compact: true, btw: true, context: true, commands: false },
};

export async function createApp(cfg = loadConfig(), log = console) {
  const secretPath = await ensureCredentials(cfg.configDir, log);
  const sessions = new SessionStore(join(cfg.dataDir, 'sessions.json'), cfg.sessionTtlMs);
  await sessions.load();
  const store = new ConversationStore(join(cfg.dataDir, 'conversations'));
  await store.load({ keepLive: cfg.durableRuns });
  const catalog = new ModelCatalog({ cfg, log });
  await catalog.load();
  const uploads = new UploadStore(cfg);
  await uploads.load();
  const prefsPath = join(cfg.dataDir, 'prefs.json');
  let prefs = { model: 'default', effort: null, permissionMode: 'auto', maxRuns: cfg.maxRuns, remoteImages: 'auto', ...(await readJson(prefsPath, {})) };
  const events = new AppEvents();
  const setPrefs = async (next) => { prefs = next; await writeJsonAtomic(prefsPath, prefs); };
  const geminiAccounts = cfg.geminiAccounts || [];
  const geminiServices = new Map(geminiAccounts.map((a) => [a.id, new GeminiService(cfg, { dir: a.dir, accountId: a.id })]));
  const gemini = geminiAccounts.length ? geminiServices.get(geminiAccounts[0].id) : new GeminiService(cfg);
  const codex = new CodexService(cfg);
  if (cfg.geminiBin) {
    if (geminiAccounts.length) await Promise.all(geminiAccounts.map((a) => geminiServices.get(a.id).load()));
    else await gemini.load();
  }
  if (cfg.codexBin) await codex.load();
  const visibleGeminiAccounts = () => geminiAccounts.filter((a, i) => i === 0 || geminiServices.get(a.id)?.authState !== 'logged_out');
  const geminiAccountById = (id) => visibleGeminiAccounts().find((a) => a.id === id) || null;
  const activeGeminiAccount = () => geminiAccountById(prefs.geminiAccount) || visibleGeminiAccounts()[0] || null;
  const geminiService = (accountId = null) => (geminiAccounts.length
    ? (geminiServices.get((geminiAccountById(accountId) || activeGeminiAccount())?.id) || gemini)
    : gemini);
  const geminiDirOf = (accountId = null) => geminiService(accountId).dir;
  const geminiBrand = gemini.flavor === 'gemini-cli' ? 'Gemini CLI' : 'Antigravity';
  const provider = () => cfg.codexBin && prefs.provider === 'codex' ? 'codex' : cfg.geminiBin && prefs.provider === 'gemini' ? 'gemini' : 'claude';
  const providerService = (id = provider()) => {
    const s = String(id || '');
    if (s === 'gemini' || s.startsWith('gemini:')) return geminiService(s.startsWith('gemini:') ? s.slice(7) : null);
    if (s === 'codex') return codex;
    return undefined;
  };
  const providerName = (id = provider()) => ({ claude: 'Claude', gemini: geminiBrand, codex: 'Codex' })[id];
  catalog.provider = provider;
  catalog.gemini = gemini;
  catalog.geminiOf = (accountId) => geminiService(accountId);
  catalog.codex = codex;

  const remoteHosts = new RemoteHosts(cfg, log);
  await remoteHosts.load();
  const remoteSvcs = new RemoteServices({ cfg, log, hosts: remoteHosts });
  catalog.remote = remoteSvcs;
  if (cfg.remoteProbe !== false) remoteSvcs.refreshStale();
  if (provider() !== 'claude') await providerService().refresh().catch((err) => log.warn(`${provider()} 初始化失败`, err.message));

  const configured = PROVIDERS.filter((p) => p === 'claude' || (p === 'codex' && cfg.codexBin) || (p === 'gemini' && cfg.geminiBin));
  const listsReady = Promise.allSettled([
    ...(catalog.probing ? [catalog.probing] : []),
    ...configured.filter((p) => p !== 'claude' && p !== provider())
      .map((p) => providerService(p).refresh().catch((err) => log.warn(`${p} 模型列表读取失败`, err.message))),
    ...(cfg.geminiBin ? visibleGeminiAccounts().slice(1).map((a) => geminiServices.get(a.id).refresh().catch(() => {})) : []),
  ]);

  function checkLocalServices() {
    if (cfg.autoCheckServices === false) return;
    const svcs = [];
    for (const p of configured) {
      if (p === 'gemini' && geminiAccounts.length) {
        for (const a of visibleGeminiAccounts()) svcs.push(['gemini', geminiServices.get(a.id)]);
      } else if (p !== 'claude') svcs.push([p, providerService(p)]);
    }
    for (const [p, svc] of svcs) {
      if (!svc || svc.checking || svc.availability.state === 'ready') continue;
      const age = Date.now() - Date.parse(svc.availability.checkedAt || 0);
      if (svc.availability.state === 'unknown' || !(age < RECHECK_FAILED_MS)) {
        svc.check().catch((err) => log.warn(`${p} 连接检查失败`, err.message));
      }
    }
  }
  checkLocalServices();

  const maxRuns = () => prefs.maxRuns || cfg.maxRuns;
  const linkStats = await new LinkStats(cfg.dataDir, log).load();
  const localHost = cfg.durableRuns ? new LocalRunHost(join(cfg.dataDir, 'run-host'), { timing: cfg.runLinkTiming }) : null;
  const runs = new RunManager({ cfg, store, log, catalog, localHost, stats: linkStats });
  runs.provider = provider;
  runs.handoffExtra = (await readFile(join(cfg.configDir, 'handoff.md'), 'utf8').catch(() => '')).trim();
  const browser = cfg.browserEnabled ? new BrowserManager({ cfg, log }) : null;
  await browser?.init();

  // Claude accounts on this host: secondary slots that are logged out (no credentials / email)
  // stay hidden from active menus until logged in, avoiding empty zombie entries.
  const claudeAccounts = cfg.claudeAccounts || [];
  for (const a of claudeAccounts) a.sharedHistory = await sharesProjects(a, homedir(), cfg.claudeProjectsDir);
  const accountServices = new Map(claudeAccounts.map((a) => [a.id, new AccountService({ cfg, log, catalog, dir: a.dir })]));
  const fallbackAccount = new AccountService({ cfg, log, catalog });
  if (claudeAccounts.length) {
    await Promise.race([
      Promise.allSettled(claudeAccounts.map((a) => accountServices.get(a.id).get())),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  }
  let lastAccountCheck = Date.now();
  function refreshClaudeAccountsLazy() {
    if (!claudeAccounts.length || Date.now() - lastAccountCheck < RECHECK_ACCOUNT_MS) return;
    lastAccountCheck = Date.now();
    for (const [i, a] of claudeAccounts.entries()) {
      const svc = accountServices.get(a.id);
      if (i > 0 && svc && svc.authState !== 'ready' && !svc.probing) svc.get({ force: true }).catch(() => {});
      else if (i === 0 && svc && !svc.data && !svc.probing) svc.get().catch(() => {});
    }
  }
  // Primary account is always kept; secondary accounts appear unless confirmed logged out.
  const visibleClaudeAccounts = () => claudeAccounts.filter((a, i) => i === 0 || accountServices.get(a.id)?.authState !== 'logged_out');
  for (const a of visibleClaudeAccounts().filter((x) => !x.sharedHistory)) {
    log.warn(`Claude 账号「${a.name}」没有和默认账号共享 projects 目录，切换到它后旧对话无法续接`);
  }
  const accountById = (id) => visibleClaudeAccounts().find((a) => a.id === id) || null;
  const activeAccount = () => accountById(prefs.claudeAccount) || visibleClaudeAccounts()[0] || null;
  const dirOf = (accountId = null) => {
    if (!claudeAccounts.length) return undefined;
    return (accountById(accountId) || activeAccount()).dir;
  };
  const claudeDir = () => dirOf(null);
  const accountService = (accountId = null) => accountServices.get((accountById(accountId) || activeAccount())?.id) || fallbackAccount;
  const claudeAccountLabel = (accountId = null) => {
    const d = accountService(accountId).data?.account;
    if (!d) return '';
    return [d.email, d.plan].filter(Boolean).join(' · ');
  };

  function resolveRuntime(id) {
    const rt = parseRuntime(id);
    if (!rt) return null;
    if (rt.machine) return remoteHosts.get(rt.machine)?.tools?.includes(rt.provider) ? rt : null;
    if (!configured.includes(rt.provider)) return null;
    if (rt.provider === 'gemini') {
      if (!geminiAccounts.length) return rt.account ? null : { provider: 'gemini', account: null };
      const a = rt.account ? geminiAccountById(rt.account) : activeGeminiAccount();
      return a ? { provider: 'gemini', account: a.id } : null;
    }
    if (rt.provider !== 'claude') return { provider: rt.provider, account: null };
    if (!claudeAccounts.length) return { provider: 'claude', account: null };
    const a = rt.account ? accountById(rt.account) : activeAccount();
    return a ? { provider: 'claude', account: a.id } : null;
  }

  const defaultRuntime = () => {
    const remote = prefs.remoteRuntime && resolveRuntime(prefs.remoteRuntime);
    if (remote) return remote;
    const p = provider();
    const account = p === 'claude' ? activeAccount()?.id ?? null : (p === 'gemini' ? activeGeminiAccount()?.id ?? null : null);
    return { provider: p, account };
  };
  const serviceOf = (key) => (String(key).includes('@') ? remoteSvcs.service(key) : providerService(key));
  const featuresOf = (rt) => (rt?.machine ? REMOTE_FEATURES[rt.provider] : FEATURES[rt?.provider]) || FEATURES.claude;
  const defaultSel = (p) => {
    const saved = p === provider() ? { model: prefs.model, effort: prefs.effort } : prefs.providerModels?.[p];
    const list = catalog.modelsFor(p);
    const m = saved?.model ? catalog.find(saved.model, p) : null;
    if (m) {
      const eff = saved.effort || m.inferredEffort || null;
      return { model: m.value, effort: eff && m.efforts.includes(eff) ? eff : null };
    }
    const defModel = serviceOf(p)?.defaultModel || (String(p).startsWith('claude') ? 'default' : list[0]?.value) || 'default';
    const defInfo = catalog.find(defModel, p);
    return { model: defInfo?.value || defModel, effort: defInfo?.inferredEffort || serviceOf(p)?.defaultEffort || null };
  };
  const prefsView = () => {
    const rt = defaultRuntime();
    if (rt.machine) return { ...prefs, ...defaultSel(catalogKey(rt)) };
    const m = catalog.find(prefs.model, rt.provider);
    if (m && m.value !== prefs.model) {
      const eff = prefs.effort || m.inferredEffort || null;
      return { ...prefs, model: m.value, effort: eff && m.efforts.includes(eff) ? eff : null };
    }
    return prefs;
  };
  const sharedSessions = (a, b) => {
    if (!claudeAccounts.length) return true;
    const x = accountById(a) || visibleClaudeAccounts()[0];
    const y = accountById(b) || visibleClaudeAccounts()[0];
    return x === y || Boolean(x?.sharedHistory && y?.sharedHistory);
  };

  function runtimeOf(conv) {
    const st = conv.settings || {};
    if (st.provider) {
      const rt = resolveRuntime(runtimeId(st.provider, st.account, st.machine));
      if (rt) return rt;
      // Fallback if a conversation was pinned to a secondary account that is now logged out.
      if ((st.provider === 'claude' || st.provider === 'gemini') && !st.machine) {
        const fb = resolveRuntime(st.provider);
        if (fb) return fb;
      }
    }
    const last = pathTo(conv, conv.leafId).filter((m) => m.role === 'assistant').at(-1);
    const p = last?.provider || catalog.providerOf(st.model) || (last ? 'claude' : null);
    const rt = p && resolveRuntime(runtimeId(p, p === 'claude' ? last?.account || visibleClaudeAccounts()[0]?.id || null : null));
    if (rt && (last || st.model)) {
      const { machine, ...rest } = st;
      conv.settings = { ...rest, provider: rt.provider, account: rt.account };
    }
    return rt || defaultRuntime();
  }

  const providerOfTask = (t) => {
    if (t.provider) return { provider: t.provider, account: t.account ?? null, ...machineField(t) };
    const p = catalog.providerOf(t.model) || (t.model ? null : provider());
    return p ? { provider: p, account: p === 'claude' ? visibleClaudeAccounts()[0]?.id ?? null : null } : null;
  };

  function runtimeList() {
    const status = (key) => {
      const a = providerService(key)?.availability;
      return a ? { available: a.state === 'ready' || a.state === 'unknown', message: a.message } : { available: true, message: '' };
    };
    const entry = (p, account, name, detail, short = '') => {
      const key = p === 'gemini' && account ? `gemini:${account}` : p;
      return {
        id: runtimeId(p, account), provider: p, account, name, ...(short ? { short } : {}), detail, ...status(key), features: FEATURES[p],
        defaultModel: defaultSel(key), models: catalog.modelsFor(key),
      };
    };
    const visible = visibleClaudeAccounts();
    const list = visible.length
      ? visible.map((a) => entry(
        'claude', a.id, visible.length > 1 ? `Claude · ${a.name}` : 'Claude',
        [claudeAccountLabel(a.id), a.sharedHistory ? '' : '没有共享对话记录和记忆'].filter(Boolean).join(' · '),
      ))
      : [entry('claude', null, 'Claude', claudeAccountLabel(null))];
    if (configured.includes('codex')) {
      list.push(entry('codex', null, 'Codex · ChatGPT', [codex.account?.email || cfg.codexEmail, codex.account?.plan].filter(Boolean).join(' · ')));
    }
    if (configured.includes('gemini')) {
      const visGem = visibleGeminiAccounts();
      if (visGem.length) {
        for (const a of visGem) {
          const svc = geminiServices.get(a.id) || gemini;
          list.push(entry(
            'gemini', a.id, visGem.length > 1 ? `${geminiBrand} · ${a.name}` : `${geminiBrand} · Google AI`,
            [svc.email, svc.plan].filter(Boolean).join(' · '),
            visGem.length > 1 ? `${geminiBrand} ${a.name}` : geminiBrand,
          ));
        }
      } else {
        list.push(entry('gemini', null, `${geminiBrand} · Google AI`, [gemini.email, gemini.plan].filter(Boolean).join(' · '), geminiBrand));
      }
    }
    for (const e of remoteSvcs.entries()) {
      const svc = remoteSvcs.service(e.key);
      const a = svc?.availability || {};
      const who = e.provider === 'codex' ? svc?.account?.email : svc?.account?.data?.account?.email;
      const version = remoteHosts.view(remoteHosts.get(e.host)).tools[e.provider]?.version;
      list.push({
        id: e.key, provider: e.provider, account: null, machine: e.host, machineName: e.name,
        name: `${TOOL_NAME[e.provider]} · ${e.name}`, short: `${e.name} ${TOOL_NAME[e.provider]}`,
        detail: ['在这台电脑上运行', who, version ? `v${shortVersion(version)}` : ''].filter(Boolean).join(' · '),
        available: a.state === 'ready', message: a.state === 'unknown' || !a.state ? '正在连接这台电脑…' : a.message,
        features: REMOTE_FEATURES[e.provider], defaultModel: defaultSel(e.key), models: catalog.modelsFor(e.key),
      });
    }
    return list;
  }

  runs.claudeDir = claudeDir;
  catalog.claudeDir = claudeDir;
  const contextProbe = new ContextProbe({ cfg });
  contextProbe.claudeDir = claudeDir;
  const scheduler = new TaskScheduler({ cfg, log });
  scheduler.validateModel = (model, effort, p = null) => {
    const on = p || provider();
    return catalog.validate(model || defaultSel(on).model, effort, on);
  };
  scheduler.resolveRuntime = (id) => resolveRuntime(String(id));
  scheduler.defaultRuntime = () => idOfRuntime(defaultRuntime());
  await scheduler.load();
  listsReady.then(() => scheduler.migrate(providerOfTask)).catch((err) => log.warn('定时任务迁移失败', err.message));

  const taskMcp = new TaskMcp({
    scheduler,
    info: () => ({
      defaults: defaultSel(provider()),
      models: catalog.modelsFor().map((m) => ({ value: m.value, name: m.displayName, efforts: m.efforts })),
      defaultRuntime: idOfRuntime(defaultRuntime()),
      runtimes: runtimeList().map((r) => ({
        runtime: r.id, name: r.name, available: r.available, defaultModel: r.defaultModel.model,
        models: r.models.map((m) => ({ value: m.value, name: m.displayName, efforts: m.efforts })),
      })),
    }),
    runtimeOf: (runId) => {
      const run = [...runs.active.values()].find((r) => r.id === runId);
      const req = run?.msg.requested;
      return req?.provider ? idOfRuntime(req) : null;
    },
  });

  const hostFiles = new HostFiles(cfg);
  const remoteImages = new RemoteImages({ dataDir: cfg.dataDir, log, fakeIp: cfg.remoteFakeIp });
  const mediaMcp = new MediaMcp({
    cfg, uploads, hostFiles, show: async (runId, file) => runs.addFile(runId, file), cwdOf: (runId) => runs.cwdOf(runId),
  });
  const projects = new ProjectStore(cfg);
  await projects.load();
  const machines = new MachineStore(cfg, log);
  await machines.load();
  machines.extraRootsOf = (id) => projects.list().filter((p) => p.remote?.machineId === id).map((p) => p.remote.path);
  const monitor = new Monitor(cfg, log, {
    localRuns: () => [...runs.active.values()].filter((r) => r.child?.pid).map((r) => ({ pid: r.child.pid, title: r.conv?.title || '' })),
  });
  const ui = await createUiAdapter({ cfg, runtimeList, events, version: '0.16.0' });
  const memory = await createMemoryRoutes({ cfg, log, store, projects, ui, events });
  const center = await createCenterRoutes({ cfg, log, monitor, remoteHosts, linkStats, getMemorySummary: memory.summary });
  taskMcp.todos = center.todos;
  taskMcp.ui = ui;
  taskMcp.memory = memory;
  runs.memoryBrief = memory.handoffBrief;
  const side = new SideQuestions({ cfg, log });
  side.onUpdate = (conv, entry, done) => {
    if (!done) return;
    log.info(`旁路提问结束 conv=${conv.id} btw=${entry.id} status=${entry.status}`);
    if (store.get(conv.id) === conv) store.saveNow(conv).catch((err) => log.error('保存对话失败', conv.id, err.message));
  };
  side.claudeDir = claudeDir;
  const cwdOf = (conv) => conv.cwd || cfg.claudeCwd;
  const terminal = new TerminalManager({ cfg, log });
  const shares = new ShareStore(cfg.dataDir);
  await shares.load();
  const runTools = new RunTools({ dataDir: cfg.dataDir, taskMcp, mediaMcp, browser });

  runs.beforeSave = (run) => snapshotReplyImages(run, { hostFiles, uploads, runs });

  runs.onRunEnd = (run) => runTools.revoke(run.id, run.conv.id);

  const serverZone = serverTimeZone();
  const panels = createPanelRoutes({
    cfg, log, sessions, store, runs, scheduler, serverZone, projects, machines,
    remoteHosts, remoteSvcs, runtimeList,
    clearRemoteDefault: async (host) => {
      if (String(prefs.remoteRuntime || '').endsWith(`@${host}`)) {
        prefs = { ...prefs, remoteRuntime: null };
        await writeJsonAtomic(prefsPath, prefs);
      }
    },
    terminal, browser, uploads, hostFiles, remoteImages, cwdOf,
  });

  const chats = createChatRoutes({
    cfg, store, catalog, uploads, runs, projects, machines, remoteHosts, remoteSvcs,
    contextProbe, side, shares, runTools, linkStats,
    getPrefs: () => prefs, maxRuns, provider, providerName, resolveRuntime, defaultRuntime,
    serviceOf, featuresOf, defaultSel, sharedSessions, runtimeOf, providerOfTask,
    dirOf, geminiDirOf, cwdOf, geminiContextOf: geminiContext, geminiPlanOf: geminiSessionPlan,
  });

  if (cfg.durableRuns) await recoverRuns(runs, { remoteOf: chats.remoteOf, serviceOf: (msg) => serviceOf(catalogKey(msg.requested)), restoreTools: (...a) => runTools.restore(...a) });
  scheduler.fire = chats.fireScheduledTask;
  scheduler.start();

  const cookieFlags = `Path=/; HttpOnly; SameSite=Strict${cfg.cookieSecure ? '; Secure' : ''}`;
  const accounts = createAccountRoutes({
    cfg, log, sessions, catalog, configured, gemini, geminiBrand, geminiService, visibleGeminiAccounts, activeGeminiAccount, geminiAccountById,
    codex, remoteSvcs, cookieFlags, ui, events,
    getPrefs: () => prefs, setPrefs, prefsView, provider, providerService, providerName,
    resolveRuntime, defaultRuntime, runtimeList, featuresOf,
    refreshClaudeAccountsLazy, visibleClaudeAccounts, activeAccount, accountById,
    accountService, accountServices, claudeAccountLabel,
    maxRunsCap: MAX_RUNS_CAP, remoteImageModes: REMOTE_IMAGE_MODES,
  });

  async function api(req, res, url) {
    const { pathname: path } = url;
    const method = req.method;
    if (MEMORY_EXTERNAL_PATH.test(path)) return memory.externalApi(req, res, url, method);
    if (method !== 'GET' && method !== 'HEAD' && !checkOrigin(req.headers)) throw new HttpError(403, '请求来源无效');
    if (path === '/api/login' && method === 'POST') return accounts.login(req, res);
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

    if (path === '/api/logout' && method === 'POST') return accounts.logout(res, token);
    if (path === '/api/conversations') {
      if (method === 'GET') return chats.listConversations(res, url);
      if (method === 'POST') return chats.createConversation(req, res);
    }
    if (path === '/api/conversations/order' && method === 'PUT') return chats.orderPinned(req, res);
    const modelsPayload = () => ({
      ...catalog.publicList(), prefs: prefsView(), runtimes: runtimeList(), defaultRuntime: idOfRuntime(defaultRuntime()),
      uiConfig: ui.get(), serverFeatures: { browser: Boolean(cfg.browserEnabled), planner: Boolean(cfg.plannerUrl), monitor: cfg.monitorEnabled !== false },
    });
    if (path === '/api/models' && method === 'GET') {
      if (cfg.remoteProbe !== false) remoteSvcs.refreshStale();
      checkLocalServices();
      refreshClaudeAccountsLazy();
      return sendJson(res, 200, modelsPayload());
    }
    if (path === '/api/models/refresh' && method === 'POST') {
      const body = await readBody(req);
      const rt = typeof body.runtime === 'string' && body.runtime ? resolveRuntime(body.runtime) : null;
      try { await catalog.refresh(rt ? catalogKey(rt) : undefined); } catch (err) { throw new HttpError(502, `刷新模型列表失败：${err.message}`); }
      return sendJson(res, 200, modelsPayload());
    }
    if (path === '/api/prefs' && method === 'PUT') return accounts.updatePrefs(req, res);
    if (UI_API_PATH.test(path)) return accounts.uiApi(req, res, path, method);
    if (MEMORY_API_PATH.test(path)) return memory.ownerApi(req, res, url, method);
    if (path === '/api/providers' && method === 'GET') return accounts.providersApi(res);
    if (path === '/api/providers/gemini/check' && method === 'POST') return accounts.checkProvider(res, 'gemini');
    if (path === '/api/providers/codex/check' && method === 'POST') return accounts.checkProvider(res, 'codex');
    if (path === '/api/account-links' && method === 'GET') return sendJson(res, 200, { links: cfg.accountLinks || [] });
    if (path === '/api/claude-accounts' && method === 'GET') return accounts.claudeAccountsApi(res);
    if (path === '/api/gemini-accounts' && method === 'GET') return accounts.geminiAccountsApi(res);
    if (path === '/api/account' && method === 'GET') return accounts.accountApi(res, url);
    if (path === '/api/commands' && method === 'GET') return accounts.commandsApi(res, url);
    if (path === '/api/system' && method === 'GET') {
      return sendJson(res, 200, { ...(await hostMemory()), activeRuns: runs.activeCount, maxRuns: maxRuns(), maxRunsCap: MAX_RUNS_CAP });
    }
    if (path.startsWith('/api/tasks')) return panels.tasksApi(req, res, path, method);
    if (path === '/api/projects' || path.startsWith('/api/projects/')) return panels.projectsApi(req, res, url, method);
    if (path === '/api/machines' || path.startsWith('/api/machines/')) return panels.machinesApi(req, res, url, method);
    if (CENTER_PATH.test(path)) return center.api(req, res, url, method);
    if (path === '/api/remote-hosts' || path.startsWith('/api/remote-hosts/')) return panels.remoteHostsApi(req, res, path, method);
    if (path.startsWith('/api/terminal/')) return panels.terminalApi(req, res, path, method);
    if (path.startsWith('/api/browser')) return panels.browserApi(req, res, path, method);
    if (path === '/api/uploads') return panels.upload(req, res, url);
    const um = path.match(/^\/api\/uploads\/([^/]+)(?:\/(preview|part))?$/);
    if (um && (method === 'GET' || method === 'HEAD') && ID_RE.test(um[1])) return panels.serveUpload(req, res, um[1], um[2], url);
    const fm = path.match(/^\/api\/files\/(file|raw|part)$/);
    if (fm && (method === 'GET' || method === 'HEAD')) return panels.hostFilesApi(req, res, url, fm[1]);
    if (path === '/api/media/remote' && (method === 'GET' || method === 'HEAD')) return panels.remoteImage(req, res, url);

    if (path === '/api/shares' && method === 'GET') return sendJson(res, 200, { shares: shares.list() });
    const sm = path.match(/^\/api\/shares\/([^/]+)$/);
    if (sm && method === 'DELETE') {
      if (!(await shares.remove(sm[1]))) throw new HttpError(404, '分享链接不存在');
      return sendJson(res, 200, { shares: shares.list() });
    }

    const m = path.match(/^\/api\/conversations\/([^/]+)(?:\/(messages|commands|followups|regenerate|stop|steer|events|approvals|share|status|btw)(?:\/([^/]+))?)?$/);
    if (!m || !ID_RE.test(m[1])) throw new HttpError(404, '接口不存在');
    const conv = store.get(m[1]);
    if (!conv) throw new HttpError(404, '对话不存在');
    return chats.handleConversation(req, res, url, method, conv, m[2], m[3]);
  }

  const { serveStatic, serveNovnc } = createStaticHandlers(PUBLIC_DIR);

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
      const host = String(req.headers.host).toLowerCase();
      if (/^[a-z0-9.-]+(:\d{1,5})?$/.test(host)) res.setHeader('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'].replace("connect-src 'self'", `connect-src 'self' wss://${host} ws://${host}`));
      if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
      if (url.pathname === '/internal/mcp/browseros') return internalMcp(req, res, browser, log);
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
  server.on('upgrade', panels.onUpgrade);

  return {
    server, secretPath, accountService, scheduler, taskMcp, mediaMcp, catalog, uploads,
    remoteImages, hostFiles, machines, monitor, side, browser, runs, store, memory,
    listen() {
      return new Promise((resolve) => server.listen(cfg.port, cfg.host, () => resolve(server.address())));
    },
    async close() {
      scheduler.stop();
      monitor.stop();
      memory.stop();
      events.closeAll();
      terminal.shutdown();
      side.shutdown();
      server.close();
      await runs.shutdown();
      server.closeAllConnections();
      await Promise.all([store.flushAll(), linkStats.save()]);
      clearInterval(browser?.idleTimer);
    },
  };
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
