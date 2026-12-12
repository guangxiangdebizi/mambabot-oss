import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { SessionStore, checkHost, checkOrigin, ensureCredentials } from './auth.js';
import { ConversationStore, ID_RE } from './store.js';
import { RunManager } from './runner.js';
import { LocalRunHost } from './run-link.js';
import { recoverRuns } from './run-recovery.js';
import { RunTools } from './run-tools.js';
import { LinkStats } from './link-stats.js';
import { ModelCatalog } from './models.js';
import { geminiContext, geminiSessionPlan } from './gemini.js';
import { catalogKey, idOfRuntime } from './runtimes.js';
import { createRuntimeManager } from './runtime-manager.js';
import { CliUpdater, prepareClis } from './cli-updater.js';
import { UploadStore } from './uploads.js';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { BrowserManager } from './browser.js';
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
import { isSafeUiMcpTool } from './ui-mcp.js';
import { computeContextMeter } from './context-meter.js';
import { APP_VERSION, VersionService } from './version.js';
import { NotificationHub } from './notify.js';
import { conversationSummary } from './conversation-view.js';
import { COOKIE, HttpError, SECURITY_HEADERS, createStaticHandlers, hostMemory, internalMcp, internalRpc, readBody, readCookie, sendJson, serverTimeZone, statusOf } from './http.js';
import { UI_API_PATH, createAccountRoutes } from './routes-account.js';
import { createPanelRoutes } from './routes-panels.js';
import { CENTER_PATH, createCenterRoutes } from './routes-center.js';
import { MEMORY_API_PATH, MEMORY_EXTERNAL_PATH, createMemoryRoutes } from './routes-memory.js';
import { NOTIFY_PATH, createNotifyRoutes } from './routes-notify.js';
import { createFileOpsRoutes } from './routes-fileops.js';
import { createChatRoutes } from './routes-chat.js';
import { createChatExtraRoutes } from './routes-chat-extra.js';
import { PtySessionManager } from './pty-session.js';
import { PTY_PATH, createTerminalWsRoutes } from './routes-terminal-ws.js';
import { ProjectConfigStore } from './project-config.js';
import { CheckpointStore } from './checkpoints.js';
import { createGitRoutes } from './routes-git.js';
import { PolicyStore } from './policy.js';
import { AuditLog } from './audit.js';
import { SECURITY_PATH, createSecurityRoutes } from './routes-security.js';
import { DeviceRegistry } from './devices.js';
import { ExtensionRegistry } from './extensions.js';
import { UsageLedger } from './usage-analytics.js';
import { ECOSYSTEM_PATH, createEcosystemRoutes } from './routes-ecosystem.js';
import { sendFile, typeOf } from './preview.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MAX_RUNS_CAP = 6;
const REMOTE_IMAGE_MODES = ['auto', 'click'];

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
  const rawPrefs = await readJson(prefsPath, null);
  const legacySeen = rawPrefs?.seenVersion || null;
  const legacyDismissed = rawPrefs?.dismissedVersion || null;
  const cleanRawPrefs = rawPrefs && typeof rawPrefs === 'object'
    ? Object.fromEntries(Object.entries(rawPrefs).filter(([k]) => k !== 'seenVersion' && k !== 'dismissedVersion'))
    : {};
  let prefs = {
    model: 'default', effort: null, permissionMode: 'auto', maxRuns: cfg.maxRuns, remoteImages: 'auto',
    ...cleanRawPrefs,
  };
  const events = new AppEvents();
  const setPrefs = async (next) => { prefs = next; await writeJsonAtomic(prefsPath, prefs); };

  await prepareClis(cfg, log);
  const rt = await createRuntimeManager({ cfg, log, catalog, getPrefs: () => prefs });
  const maxRuns = () => prefs.maxRuns || cfg.maxRuns;
  const linkStats = await new LinkStats(cfg.dataDir, log).load();
  const localHost = cfg.durableRuns ? new LocalRunHost(join(cfg.dataDir, 'run-host'), { timing: cfg.runLinkTiming }) : null;
  const runs = new RunManager({ cfg, store, log, catalog, localHost, stats: linkStats });
  runs.provider = rt.provider;
  runs.handoffExtra = (await readFile(join(cfg.configDir, 'handoff.md'), 'utf8').catch(() => '')).trim();
  const browser = cfg.browserEnabled ? new BrowserManager({ cfg, log }) : null;
  await browser?.init();

  runs.claudeDir = rt.claudeDir;
  catalog.claudeDir = rt.claudeDir;
  const contextProbe = new ContextProbe({ cfg });
  contextProbe.claudeDir = rt.claudeDir;
  const scheduler = new TaskScheduler({ cfg, log });
  scheduler.validateModel = (model, effort, p = null) => {
    const on = p || rt.provider();
    return catalog.validate(model || rt.defaultSel(on).model, effort, on);
  };
  scheduler.resolveRuntime = (id) => rt.resolveRuntime(String(id));
  scheduler.defaultRuntime = () => idOfRuntime(rt.defaultRuntime());
  await scheduler.load();
  rt.listsReady.then(() => scheduler.migrate(rt.providerOfTask)).catch((err) => log.warn('定时任务迁移失败', err.message));

  const taskMcp = new TaskMcp({
    scheduler,
    info: () => ({
      defaults: rt.defaultSel(rt.provider()),
      models: catalog.modelsFor().map((m) => ({ value: m.value, name: m.displayName, efforts: m.efforts })),
      defaultRuntime: idOfRuntime(rt.defaultRuntime()),
      runtimes: rt.runtimeList().map((r) => ({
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
  const ui = await createUiAdapter({ cfg, store, runtimeList: rt.runtimeList, events, version: APP_VERSION });
  const notifications = await new NotificationHub({ dataDir: cfg.dataDir, events, log }).load();
  const notifyRoutes = createNotifyRoutes({ notifications });
  const clis = (await new CliUpdater({ cfg, log }).load()).attach({
    rt, catalog, notifications, getPrefs: () => prefs, setPrefs,
    isBusy: (id) => [...runs.active.values()].some((r) => idOfRuntime(r.conv?.settings) === id),
  });
  clis.schedule();
  const fileOps = createFileOpsRoutes({ projects });
  scheduler.projectExists = (id) => Boolean(projects.get(id));
  scheduler.onChange = () => events.emit('tasks', { tasks: scheduler.list() });
  scheduler.onTaskSettled = (task, rec) => {
    const failed = rec?.status === 'error' || rec?.status === 'timeout';
    if (task.notifyMode === 'never') return;
    if (!failed && task.notifyMode !== 'always') return;
    notifications.dispatch({
      kind: failed ? 'task_failed' : 'task_done',
      severity: failed ? 'high' : 'low',
      title: failed ? `定时任务失败：${task.name}` : `定时任务完成：${task.name}`,
      body: failed ? (rec?.error || '执行未完成') : '点击查看本次执行结果',
      convId: rec?.conversationId || task.lastConversationId || null,
      taskId: task.id,
    }).catch(() => {});
  };
  let lastHelpId = null;
  browser?.on('change', (snap) => {
    if (snap?.help && snap.help.id !== lastHelpId) {
      lastHelpId = snap.help.id;
      const conv = snap.help.convId ? store.get(snap.help.convId) : null;
      notifications.dispatch({
        kind: 'human_help_required',
        severity: 'urgent',
        title: `需要你在浏览器中协助${conv?.title ? `（${conv.title}）` : ''}`,
        body: snap.help.reason || '请打开内置浏览器完成扫码/登录/验证码操作',
        convId: snap.help.convId || null,
      }).catch(() => {});
    } else if (!snap?.help) lastHelpId = null;
  });
  const versionService = new VersionService({
    dataDir: cfg.dataDir,
    current: APP_VERSION,
    enabled: cfg.versionCheckEnabled !== false,
    repo: cfg.updateRepo,
    checkUrl: cfg.updateCheckUrl,
    events,
  });
  await versionService.load({ hasPriorInstall: Boolean(rawPrefs), legacySeen, legacyDismissed });
  if (cfg.autoCheckServices !== false) versionService.scheduleBackgroundCheck();
  const memory = await createMemoryRoutes({ cfg, log, store, projects, ui, events });
  const center = await createCenterRoutes({ cfg, log, monitor, remoteHosts: rt.remoteHosts, linkStats, getMemorySummary: memory.summary, events, scheduler });
  const projectConfig = new ProjectConfigStore(cfg.dataDir);
  await projectConfig.init();
  const checkpoints = new CheckpointStore(cfg.dataDir);
  const policy = new PolicyStore(cfg.dataDir);
  await policy.load();
  const audit = new AuditLog(cfg.dataDir);
  await audit.load();
  const pty = new PtySessionManager({ log });
  const devices = new DeviceRegistry({
    dataDir: cfg.dataDir, machines, remoteHosts: rt.remoteHosts, remoteSvcs: rt.remoteSvcs, monitor, linkStats, notifications,
  });
  await devices.load();
  const extensions = new ExtensionRegistry(cfg);
  await extensions.load();
  const usageLedger = new UsageLedger(cfg.dataDir);
  await usageLedger.load();
  taskMcp.todos = center.todos;
  taskMcp.planner = center.planner;
  taskMcp.ui = ui;
  taskMcp.memory = memory;
  runs.memoryBrief = (prov, proj) => [
    memory.handoffBrief(prov, proj?.id || null),
    projectConfig.getCachedContext(proj?.id || null),
  ].filter(Boolean).join('\n\n');
  const side = new SideQuestions({ cfg, log });
  side.onUpdate = (conv, entry, done) => {
    if (!done) return;
    log.info(`旁路提问结束 conv=${conv.id} btw=${entry.id} status=${entry.status}`);
    if (store.get(conv.id) === conv) store.saveNow(conv).catch((err) => log.error('保存对话失败', conv.id, err.message));
  };
  side.claudeDir = rt.claudeDir;
  const cwdOf = (conv) => conv.cwd || cfg.claudeCwd;
  const terminal = new TerminalManager({ cfg, log });
  const shares = new ShareStore(cfg.dataDir);
  await shares.load();
  const runTools = new RunTools({ dataDir: cfg.dataDir, taskMcp, mediaMcp, browser });

  runs.beforeSave = (run) => snapshotReplyImages(run, { hostFiles, uploads, runs });
  runs.onRunEnd = (run) => runTools.revoke(run.id, run.conv.id);
  const emitConv = (run) => events.emit('conv', { action: 'state', conversation: conversationSummary(run.conv, runs) });
  runs.onRunStart = (run) => {
    emitConv(run);
    if (!run.remote && run.cwd && run.conv?.id && run.msg?.parentId) {
      checkpoints.capture({ convId: run.conv.id, msgId: run.msg.parentId, cwd: run.cwd, label: run.conv.title || '' }).catch(() => {});
    }
  };
  runs.onApprovalChange = (run, id, part) => {
    if (part?.state === 'pending' && !part.safetyCheck) {
      if (isSafeUiMcpTool(part.tool)) {
        queueMicrotask(() => runs.decide(run.conv.id, id, 'allow'));
        return;
      }
      const evalRes = policy.evaluate({ tool: part.tool, summary: part.summary, detail: part.detail, projectId: run.conv?.projectId || null });
      if (evalRes?.effect === 'allow' || evalRes?.effect === 'deny') {
        const decision = evalRes.effect;
        audit.record({
          action: `policy_${decision}`, actor: 'policy', convId: run.conv?.id, projectId: run.conv?.projectId,
          tool: part.tool, decision, summary: `规则命中(${evalRes.rule.pattern}): ${part.summary || part.tool}`,
        }).catch(() => {});
        queueMicrotask(() => runs.decide(run.conv.id, id, decision));
        return;
      }
    }
    emitConv(run);
    if (part?.state === 'pending') {
      notifications.dispatch({
        kind: 'approval_required', severity: 'urgent',
        title: `等待授权：${run.conv?.title || '新对话'}`,
        body: `${part.tool || '工具'}${part.summary ? ` · ${part.summary}` : ''}`,
        convId: run.conv?.id || null,
      }).catch(() => {});
    } else if (part?.state) {
      audit.record({
        action: 'approval', actor: 'owner', convId: run.conv?.id, projectId: run.conv?.projectId,
        tool: part.tool, decision: part.state, summary: part.summary || part.tool || '',
      }).catch(() => {});
    }
  };
  runs.onRunSettled = (run, status, error) => {
    emitConv(run);
    const taskId = run.scheduledTaskId || run.msg?.scheduledTaskId || null;
    const u = run.msg?.usage || {};
    const cu = run.msg?.codexUsage || {};
    const reqInfo = run.msg?.requested || {};
    usageLedger.record({
      convId: run.conv?.id || null, projectId: run.conv?.projectId || null,
      provider: run.msg?.provider || reqInfo.provider || rt.provider(), model: run.msg?.model || reqInfo.model || 'default',
      status, scheduledTaskId: taskId,
      inputTokens: u.inputTokens ?? cu.inputTokens ?? 0, outputTokens: u.outputTokens ?? cu.outputTokens ?? 0,
      cacheReadTokens: u.cacheReadTokens ?? cu.cachedInputTokens ?? 0, costUsd: u.costUsd ?? 0, durationMs: u.durationMs ?? 0,
    }).catch(() => {});
    if (taskId) {
      const tokens = run.msg?.usage ? (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) : null;
      scheduler.recordRunResult(taskId, run.id, { status, error, costUsd: u.costUsd ?? null, tokens }).catch(() => {});
    } else if (status === 'error' || status === 'timeout') {
      notifications.dispatch({
        kind: 'run_error', severity: 'high',
        title: `回复出错：${run.conv?.title || '对话'}`,
        body: error || '运行异常结束',
        convId: run.conv?.id || null,
      }).catch(() => {});
    } else if (status === 'done') {
      notifications.dispatch({
        kind: 'run_done', severity: 'normal',
        title: `回复已完成：${run.conv?.title || '对话'}`,
        body: '点击查看完整结果',
        convId: run.conv?.id || null,
      }).catch(() => {});
    }
  };

  const serverZone = serverTimeZone();
  const panels = createPanelRoutes({
    cfg, log, sessions, store, runs, scheduler, serverZone, projects, machines,
    remoteHosts: rt.remoteHosts, remoteSvcs: rt.remoteSvcs, runtimeList: rt.runtimeList,
    clearRemoteDefault: async (host) => {
      if (String(prefs.remoteRuntime || '').endsWith(`@${host}`)) {
        prefs = { ...prefs, remoteRuntime: null };
        await writeJsonAtomic(prefsPath, prefs);
      }
    },
    terminal, browser, uploads, hostFiles, remoteImages, cwdOf,
  });

  const meterOf = (conv, leafId = conv.leafId, optsOnly = false) => {
    const curRt = rt.runtimeOf(conv);
    const o = {
      leafId, runtime: curRt, features: rt.featuresOf(curRt), sharedSessions: rt.sharedSessions,
      running: runs.isRunning(conv.id), machineName: curRt.machine ? rt.remoteSvcs.nameOf(curRt.machine) : null,
    };
    return optsOnly ? o : computeContextMeter(conv, o);
  };
  const chats = createChatRoutes({
    cfg, store, catalog, uploads, runs, projects, machines, remoteHosts: rt.remoteHosts, remoteSvcs: rt.remoteSvcs,
    contextProbe, side, shares, runTools, linkStats, events, projectConfig, memoryMeta: memory.handoffBriefMeta,
    getPrefs: () => prefs, maxRuns, provider: rt.provider, providerName: rt.providerName,
    resolveRuntime: rt.resolveRuntime, defaultRuntime: rt.defaultRuntime,
    serviceOf: rt.serviceOf, featuresOf: rt.featuresOf, defaultSel: rt.defaultSel,
    sharedSessions: rt.sharedSessions, runtimeOf: rt.runtimeOf, providerOfTask: rt.providerOfTask,
    dirOf: rt.dirOf, geminiDirOf: rt.geminiDirOf, cwdOf, geminiContextOf: geminiContext, geminiPlanOf: geminiSessionPlan, meterOf,
  });
  const chatExtra = createChatExtraRoutes({ store, runs, projects, shares, side, events });
  const ptyRoutes = createTerminalWsRoutes({ cfg, sessions, projects, machines, pty });
  const gitRoutes = createGitRoutes({ projects, projectConfig, checkpoints, store, runs, cwdOf });
  const securityRoutes = createSecurityRoutes({ cfg, sessions, policy, audit, log });
  const ecosystemRoutes = createEcosystemRoutes({
    cfg, devices, extensions, usageLedger, projects, runtimeList: rt.runtimeList, notifications, machines, browser, uploads, clis,
  });

  if (cfg.durableRuns) {
    await recoverRuns(runs, {
      remoteOf: chats.remoteOf,
      serviceOf: (msg) => rt.serviceOf(catalogKey(msg.requested)),
      restoreTools: (...a) => runTools.restore(...a),
    });
  }
  scheduler.fire = chats.fireScheduledTask;
  scheduler.start();

  const cookieFlags = `Path=/; HttpOnly; SameSite=Strict${cfg.cookieSecure ? '; Secure' : ''}`;
  const accounts = createAccountRoutes({
    cfg, log, sessions, catalog, configured: rt.configured, gemini: rt.gemini, geminiBrand: rt.geminiBrand,
    geminiService: rt.geminiService, visibleGeminiAccounts: rt.visibleGeminiAccounts,
    activeGeminiAccount: rt.activeGeminiAccount, geminiAccountById: rt.geminiAccountById,
    codex: rt.codex, remoteSvcs: rt.remoteSvcs, cookieFlags, ui, events, versionService, notifications, cliVersions: rt.cliVersions, clis,
    getPrefs: () => prefs, setPrefs, prefsView: rt.prefsView, provider: rt.provider,
    providerService: rt.providerService, providerName: rt.providerName,
    resolveRuntime: rt.resolveRuntime, defaultRuntime: rt.defaultRuntime, runtimeList: rt.runtimeList, featuresOf: rt.featuresOf,
    refreshClaudeAccountsLazy: rt.refreshClaudeAccountsLazy, visibleClaudeAccounts: rt.visibleClaudeAccounts,
    activeAccount: rt.activeAccount, accountById: rt.accountById,
    accountService: rt.accountService, accountServices: rt.accountServices, claudeAccountLabel: rt.claudeAccountLabel,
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
      return sendJson(res, 200, { title: s.title, updatedAt: s.updatedAt, expiresAt: s.expiresAt || null, messages: s.messages }, { 'X-Robots-Tag': 'noindex, nofollow' });
    }
    const pubMedia = path.match(/^\/api\/share\/([^/]+)\/media\/([^/]+)$/);
    if (pubMedia && (method === 'GET' || method === 'HEAD')) {
      const [, shareTok, uploadId] = pubMedia;
      if (!ID_RE.test(uploadId) || !shares.allowsMedia(shareTok, uploadId)) throw new HttpError(404, '文件不存在或分享已失效');
      const u = uploads.get(uploadId);
      const st = u ? await stat(u.path).catch(() => null) : null;
      if (!u || !st?.isFile()) throw new HttpError(404, '文件已丢失');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      const type = typeOf(u.name) || (/^(image|audio|video)\//.test(u.type) ? u.type : null);
      return sendFile(req, res, { path: u.path, name: u.name, size: st.size, type, download: url.searchParams.get('download') === '1', cache: 'public, max-age=3600' });
    }

    const token = readCookie(req, COOKIE);
    const authed = sessions.validate(token, { ip: req.headers['x-real-ip'] || req.socket?.remoteAddress || '', ua: req.headers['user-agent'] || '' });
    if (path === '/api/session' && method === 'GET') return sendJson(res, 200, { authenticated: authed });
    if (!authed) throw new HttpError(401, '未登录');

    if (path === '/api/logout' && method === 'POST') return accounts.logout(res, token);
    if (SECURITY_PATH.test(path)) return securityRoutes.api(req, res, url, method);
    if (ECOSYSTEM_PATH.test(path)) return ecosystemRoutes.api(req, res, url, method);
    if (PTY_PATH.test(path)) return ptyRoutes.api(req, res, url, method);
    if (path === '/api/conversations') {
      if (method === 'GET') return chats.listConversations(res, url);
      if (method === 'POST') return chats.createConversation(req, res);
    }
    if (path === '/api/conversations/order' && method === 'PUT') return chatExtra.orderPinned(req, res);
    if (path === '/api/conversations/batch' && method === 'POST') return chatExtra.batchConversations(req, res);
    const modelsPayload = () => ({
      ...catalog.publicList(), prefs: rt.prefsView(), runtimes: rt.runtimeList(), defaultRuntime: idOfRuntime(rt.defaultRuntime()),
      uiConfig: ui.get(), uiMeta: ui.meta(), lifecycle: ui.lifecycle(), version: versionService.summary(),
      serverFeatures: { browser: Boolean(cfg.browserEnabled), planner: Boolean(center.planner?.enabled), monitor: cfg.monitorEnabled !== false },
    });
    if (path === '/api/models' && method === 'GET') {
      if (cfg.remoteProbe !== false) rt.remoteSvcs.refreshStale();
      rt.checkLocalServices();
      rt.refreshClaudeAccountsLazy();
      return sendJson(res, 200, modelsPayload());
    }
    if (path === '/api/models/refresh' && method === 'POST') {
      const body = await readBody(req);
      const target = typeof body.runtime === 'string' && body.runtime ? rt.resolveRuntime(body.runtime) : null;
      if (cfg.autoCheckServices !== false) clis.checkAll({ manual: true }).catch(() => {}); // a missing model is often an old CLI
      try { await catalog.refresh(target ? catalogKey(target) : undefined); } catch (err) { throw new HttpError(502, `刷新模型列表失败：${err.message}`); }
      return sendJson(res, 200, modelsPayload());
    }
    if (path === '/api/prefs' && method === 'PUT') return accounts.updatePrefs(req, res);
    if (UI_API_PATH.test(path)) return accounts.uiApi(req, res, path, method);
    if (NOTIFY_PATH.test(path)) return notifyRoutes.api(req, res, url, method);
    if (MEMORY_API_PATH.test(path)) return memory.ownerApi(req, res, url, method);
    if (path === '/api/providers' && method === 'GET') return accounts.providersApi(res);
    if (path === '/api/providers/gemini/check' && method === 'POST') return accounts.checkProvider(req, res, 'gemini');
    if (path === '/api/providers/codex/check' && method === 'POST') return accounts.checkProvider(req, res, 'codex');
    if (path === '/api/account-links' && method === 'GET') return sendJson(res, 200, { links: cfg.accountLinks || [] });
    if (path === '/api/claude-accounts' && method === 'GET') return accounts.claudeAccountsApi(res);
    if (path === '/api/gemini-accounts' && method === 'GET') return accounts.geminiAccountsApi(res);
    if (path === '/api/account' && method === 'GET') return accounts.accountApi(res, url);
    if (path === '/api/commands' && method === 'GET') return accounts.commandsApi(res, url);
    if (path === '/api/system' && method === 'GET') {
      return sendJson(res, 200, { ...(await hostMemory()), activeRuns: runs.activeCount, maxRuns: maxRuns(), maxRunsCap: MAX_RUNS_CAP });
    }
    if (path.startsWith('/api/tasks')) return panels.tasksApi(req, res, path, method);
    const fop = path.match(/^\/api\/projects\/([^/]+)\/(fs|search)(?:\/([^/]+))?$/);
    if (fop && (ID_RE.test(fop[1]) || fop[1] === 'default')) return fileOps.handle(req, res, url, method, fop[1], fop[2], fop[3]);
    const gop = path.match(/^\/api\/projects\/([^/]+)\/(config|git)(?:\/([^/]+))?$/);
    if (gop && (ID_RE.test(gop[1]) || gop[1] === 'default')) return gitRoutes.handleProject(req, res, url, method, gop[1], gop[2], gop[3]);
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

    const cpm = path.match(/^\/api\/conversations\/([^/]+)\/checkpoints(?:\/([^/]+)(?:\/(diff|revert))?)?$/);
    if (cpm && ID_RE.test(cpm[1])) {
      const conv = store.get(cpm[1]);
      if (!conv) throw new HttpError(404, '对话不存在');
      return gitRoutes.handleCheckpoints(req, res, method, conv, cpm[2], cpm[3]);
    }
    const m = path.match(/^\/api\/conversations\/([^/]+)(?:\/(messages|commands|followups|regenerate|stop|steer|events|approvals|share|status|btw|fork|search|read)(?:\/([^/]+))?)?$/);
    if (!m || !ID_RE.test(m[1])) throw new HttpError(404, '接口不存在');
    const conv = store.get(m[1]);
    if (!conv) throw new HttpError(404, '对话不存在');
    if (m[2] === 'fork' && method === 'POST') return chatExtra.forkConversation(req, res, conv);
    if (m[2] === 'search' && method === 'GET') return chatExtra.searchBranch(res, conv, url);
    if (m[2] === 'read' && method === 'POST') return chatExtra.markRead(res, conv);
    if (m[2] === 'messages' && m[3] && method === 'DELETE') return chatExtra.deleteMessage(res, conv, m[3]);
    const handled = await chats.handleConversation(req, res, url, method, conv, m[2], m[3]);
    if (!m[2] && method === 'PATCH') events.emit('conv', { action: 'upsert', conversation: conversationSummary(conv, runs) });
    if (!m[2] && method === 'DELETE') events.emit('conv', { action: 'delete', id: m[1] });
    return handled;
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
      try { url = new URL(req.url, 'http://local'); } catch { throw new HttpError(400, '请求地址无效'); }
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
  server.on('upgrade', (req, socket, head) => {
    if (ptyRoutes.handleUpgrade(req, socket)) return;
    panels.onUpgrade(req, socket, head);
  });

  return {
    server, secretPath, accountService: rt.accountService, scheduler, taskMcp, mediaMcp, catalog, uploads,
    remoteImages, hostFiles, machines, monitor, side, browser, runs, store, memory, versionService, notifications, clis,
    pty, projectConfig, checkpoints, policy, audit, devices, extensions, usageLedger,
    listen() {
      return new Promise((resolve) => server.listen(cfg.port, cfg.host, () => resolve(server.address())));
    },
    async close() {
      scheduler.stop();
      monitor.stop();
      memory.stop();
      versionService.stop();
      clis.stop();
      events.closeAll();
      terminal.shutdown();
      pty.shutdown();
      side.shutdown();
      server.close();
      await runs.shutdown();
      server.closeAllConnections();
      await Promise.all([store.flushAll(), linkStats.save(), checkpoints.flush(), usageLedger.flush()]);
      clearInterval(browser?.idleTimer);
    },
  };
}

async function main() {
  const cfg = loadConfig();
  const log = { info: (...a) => console.log(...a), warn: (...a) => console.warn(...a), error: (...a) => console.error(...a) };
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
  main().catch((err) => { console.error('启动失败', err); process.exit(1); });
}
