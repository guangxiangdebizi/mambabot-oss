import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { SessionStore, checkHost, checkOrigin, ensureCredentials } from './auth.js';
import { ConversationStore, ID_RE } from './store.js';
import { RunManager } from './runner.js';
import { LocalRunHost } from './run-link.js';
import { leftoverOutcome, recoverRuns } from './run-recovery.js';
import { RunTools } from './run-tools.js';
import { LinkStats } from './link-stats.js';
import { createLineProbe } from './link-probe.js';
import { createLinkDoor } from './link-door.js';
import { LinkWatch } from './link-watch.js';
import { ModelCatalog } from './models.js';
import { geminiContext, geminiSessionPlan } from './gemini.js';
import { catalogKey, idOfRuntime } from './runtimes.js';
import { createRuntimeManager } from './runtime-manager.js';
import { WebhookAgents } from './webhook-agents.js';
import { AGENTS_PATH, createWebhookAgentRoutes } from './routes-webhook-agents.js';
import { CliUpdater, prepareClis } from './cli-updater.js';
import { UploadStore } from './uploads.js';
import { guardStateFiles, readJson, sweepTemp, writeJsonAtomic } from './fsutil.js';
import { BrowserManager } from './browser.js';
import { ContextProbe } from './context.js';
import { ContextLimits } from './context-limits.js';
import { MediaMcp } from './media.js';
import { fetchRunFile } from './remote-show-file.js';
import { TaskMcp, TaskScheduler } from './schedule.js';
import { ShareStore, TOKEN_RE } from './shares.js';
import { ProjectStore, projectRef } from './projects.js';
import { TeamStore } from './team-store.js';
import { TeamFiles } from './team-files.js';
import { TEAM_PATH, createTeamRoutes } from './routes-team.js';
import { createMountRoutes } from './routes-mounts.js';
import { createAdminRoutes } from './routes-admin.js';
import { createVisitRoutes } from './routes-visits.js';
import { TerminalManager } from './terminal.js';
import { HostFiles } from './hostfiles.js';
import { RemoteImages } from './remote.js';
import { MachineStore } from './machines.js';
import { createRemoteWork } from './remote-work.js';
import { Monitor } from './monitor.js';
import { SideQuestions } from './sidequestion.js';
import { AppEvents } from './events.js';
import { createUiAdapter } from './ui-config.js';
import { computeContextMeter } from './context-meter.js';
import { APP_VERSION, VersionService } from './version.js';
import { NotificationHub } from './notify.js';
import { dropStaleNotices, wireRunHooks, wireTaskNotices, noteBrowser } from './run-hooks.js';
import { conversationSummary } from './conversation-view.js';
import { COOKIE, HttpError, SECURITY_HEADERS, clientKey, createStaticHandlers, hostMemory, internalError, internalMcp, internalRpc, readBody, readCookie, sendJson, serverTimeZone, statusOf } from './http.js';
import { UI_API_PATH, createAccountRoutes } from './routes-account.js';
import { createGeminiAccountRoutes } from './routes-gemini-accounts.js';
import { createCodexAccountRoutes } from './routes-codex-accounts.js';
import { MissingTools } from './missing-tool.js';
import { ProjectBrowsers } from './project-browser.js';
import { createProjectBrowserRoutes } from './routes-project-browser.js';
import { createPanelRoutes } from './routes-panels.js';
import { CENTER_PATH, createCenterRoutes } from './routes-center.js';
import { MEMORY_API_PATH, MEMORY_EXTERNAL_PATH, createMemoryRoutes } from './routes-memory.js';
import { NOTIFY_PATH, createNotifyRoutes } from './routes-notify.js';
import { createFileOpsRoutes } from './routes-fileops.js';
import { createChatRoutes } from './routes-chat.js';
import { runAdvice } from './run-advice.js';
import { createChatExtraRoutes } from './routes-chat-extra.js';
import { PtySessionManager } from './pty-session.js';
import { PTY_PATH, createTerminalWsRoutes } from './routes-terminal-ws.js';
import { TAKEOVER_PATH, createTakeoverRoutes } from './routes-takeover.js';
import { createTakeover } from './takeover-wiring.js';
import { ProjectConfigStore } from './project-config.js';
import { CheckpointStore } from './checkpoints.js';
import { sharedWithMarks } from './cleaned-files.js';
import { TurnFiles } from './turn-files.js';
import { createGitRoutes } from './routes-git.js';
import { PolicyStore } from './policy.js';
import { AuditLog } from './audit.js';
import { SECURITY_PATH, createSecurityRoutes } from './routes-security.js';
import { LoginGuard } from './login-guard.js';
import { TwoFactor } from './two-factor.js';
import { createLoginRoutes } from './routes-login.js';
import { DeviceRegistry } from './devices.js';
import { ExtensionRegistry } from './extensions.js';
import { UsageLedger } from './usage-analytics.js';
import { UnifiedAnalyticsEngine } from './analytics-engine.js';
import { Failover } from './failover.js';
import { LimitRerun } from './limit-rerun.js';
import { QuotaWatch } from './quota-watch.js';
import { PlanUsage, usageServiceOf } from './plan-usage.js';
import { TaskPool } from './task-pool.js';
import { runtimeOfReply } from './handoff.js';
import { createClaudeLogins } from './claude-logins.js';
import { CLAUDE_LOGIN_PATH, createClaudeLoginRoutes } from './routes-claude-login.js';
import { ECOSYSTEM_PATH, createEcosystemRoutes } from './routes-ecosystem.js';
import { SNIPPETS_PATH, createSnippetRoutes } from './routes-snippets.js';
import { HANDOFF_DOC_PATH, createHandoffDocRoutes } from './routes-handoff.js';
import { CLI_PATH, createCliRoutes } from './routes-cli.js';
import { TRANSLATE_PATH, createTranslateRoutes } from './routes-translate.js';
import { VOICE_PATH, createVoiceRoutes } from './routes-voice.js';
import { Hearing } from './hearing.js';
import { Translator } from './translate.js';
import { ChatTitles } from './chat-titles.js';
import { sendFile, typeOf } from './preview.js';
import { QuietWatch } from './quiet-watch.js';
import { savingNotice, stampedLog, watchDisk, watchHealth } from './service-health.js';
import { LEFT_OUT, Snapshots } from './snapshots.js';
import { STORAGE_PATH, createStorageRoutes } from './routes-storage.js';
import { UploadCleanup } from './upload-cleanup.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const SLOW_READ_MS = 1000;
const REMOTE_IMAGE_MODES = ['auto', 'click'];
// Preferences that open pages show and that can change without them: every page hears of these.
const SHOWN_PREFS = ['replyLanguage', 'autoTitle', 'voice'];

export async function createApp(cfg = loadConfig(), log = console) {
  const maxRunsCap = cfg.maxRunsCap ?? null;
  for (const n of [cfg.maxRuns, maxRunsCap ?? 1]) {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('AW_MAX_RUNS 和 AW_MAX_RUNS_CAP 必须是正整数');
  }
  const damaged = guardStateFiles(cfg.dataDir, `${cfg.dataDir}-snapshots`);
  await sweepTemp(cfg.dataDir);
  const secretPath = await ensureCredentials(cfg.configDir, log);
  const sessions = new SessionStore(join(cfg.dataDir, 'sessions.json'), cfg.sessionTtlMs, cfg.sessionIdleMs);
  await sessions.load();
  const store = new ConversationStore(join(cfg.dataDir, 'conversations'), { cacheBytes: cfg.conversationCacheBytes, log });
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
  if (!Number.isSafeInteger(prefs.maxRuns) || prefs.maxRuns < 1) prefs.maxRuns = cfg.maxRuns;
  if (maxRunsCap) prefs.maxRuns = Math.min(maxRunsCap, prefs.maxRuns);
  const events = new AppEvents();
  const shownPrefs = () => Object.fromEntries(SHOWN_PREFS.map((k) => [k, prefs[k]]));
  let onLanguage = () => {};
  const setPrefs = async (next) => {
    const [before, language] = [JSON.stringify(shownPrefs()), prefs.replyLanguage];
    prefs = next;
    await writeJsonAtomic(prefsPath, prefs);
    if (JSON.stringify(shownPrefs()) !== before) events.emit('prefs', { prefs: shownPrefs() });
    if (prefs.replyLanguage !== language) onLanguage();
    if (prefs.maxRuns > runs.activeCount) runs.onCapacity?.();
  };

  await prepareClis(cfg, log);
  const agents = await new WebhookAgents(cfg.configDir, { log }).load();
  const rt = await createRuntimeManager({ cfg, log, catalog, getPrefs: () => prefs, agents });
  const maxRuns = () => prefs.maxRuns || cfg.maxRuns;
  const linkStats = await new LinkStats(cfg.dataDir, log).load();
  const localHost = cfg.durableRuns ? new LocalRunHost(join(cfg.dataDir, 'run-host'), { timing: cfg.runLinkTiming }) : null;
  const runs = new RunManager({ cfg, store, log, catalog, localHost, stats: linkStats, uploads });
  runs.provider = rt.provider;
  const agentCall = { maxBytes: cfg.agentAnswerBytes, transport: cfg.agentTransport };
  Object.assign(runs.webhook, { agents, call: agentCall });
  runs.handoffExtra = (await readFile(join(cfg.configDir, 'handoff.md'), 'utf8').catch(() => '')).trim();
  const browser = cfg.browserEnabled ? new BrowserManager({ cfg, log }) : null;
  await browser?.init();
  runs.browserHelp = () => browser?.helpWay();

  runs.claudeDir = rt.claudeDir;
  catalog.claudeDir = rt.claudeDir;
  const contextProbe = new ContextProbe({ cfg });
  contextProbe.claudeDir = rt.claudeDir;
  const limits = new ContextLimits({ cfg, probe: contextProbe, dirOf: rt.dirOf, codexHomeOf: rt.codexHomeOf });
  const projects = new ProjectStore(cfg);
  await projects.load();
  const scheduler = new TaskScheduler({ cfg, log });
  scheduler.projectExists = (id) => Boolean(projects.get(id));
  scheduler.validateModel = (model, effort, p = null) => {
    const on = p || rt.provider();
    return catalog.validate(model || rt.defaultSel(on).model, effort, on);
  };
  scheduler.resolveRuntime = (id) => rt.resolveRuntime(String(id));
  scheduler.serviceOf = rt.serviceOf;
  scheduler.hasModels = (key) => catalog.modelsFor(key).length > 0;
  scheduler.defaultRuntime = () => idOfRuntime(rt.defaultRuntime());
  runs.taskName = (id) => scheduler.get(id)?.name;
  await scheduler.load();
  rt.listsReady.then(() => scheduler.migrate(rt.providerOfTask)).catch((err) => log.warn('定时任务迁移失败', err.message));

  const taskMcp = new TaskMcp({
    scheduler,
    info: (runId) => ({
      timezone: serverTimeZone(),
      currentProjectId: [...runs.active.values()].find((r) => r.id === runId)?.conv?.projectId || null,
      projects: projects.list().map(projectRef),
      defaults: rt.defaultSel(rt.provider()),
      models: catalog.modelsFor().map((m) => ({ value: m.value, name: m.displayName, efforts: m.efforts })),
      defaultRuntime: idOfRuntime(rt.defaultRuntime()),
      runtimes: rt.runtimeList().map((r) => (r.agent ? {
        runtime: r.id, name: r.name, available: r.available,
        note: '其他平台上的智能体：只收到任务的文字，用不了这里的文件、工具和记忆；没有模型可选；结果可能只在对方那边',
      } : {
        runtime: r.id, name: r.name, available: r.available, defaultModel: r.defaultModel.model,
        ...(r.poolEligible ? { poolEligible: true } : {}),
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
    conversationOf: (runId) => [...runs.active.values()].find((r) => r.id === runId)?.conv,
    fetchRemote: (runId, raw) => fetchRunFile(rt.remoteHosts, [...runs.active.values()].find((r) => r.id === runId)?.remote, raw),
  });
  const machines = new MachineStore(cfg, log);
  await machines.load();
  machines.extraRootsOf = (id) => projects.list().filter((p) => p.remote?.machineId === id).map((p) => p.remote.path);
  const monitor = new Monitor(cfg, log, {
    localRuns: () => [...runs.active.values()].filter((r) => r.child?.pid).map((r) => ({ pid: r.child.pid, title: r.conv?.title || '' })),
  });
  const ui = await createUiAdapter({ cfg, store, runtimeList: rt.runtimeList, events, version: APP_VERSION });
  const notifications = await new NotificationHub({ dataDir: cfg.dataDir, events, log }).load();
  const notifyRoutes = createNotifyRoutes({ notifications });
  const disk = watchDisk({ dir: cfg.dataDir, notifications, log });
  store.onSaving = savingNotice(notifications);
  const quiet = new QuietWatch({ runs, notifications, log }).start();
  const checkpoints = new CheckpointStore(cfg.dataDir, { keepEntries: cfg.checkpointEntries, onChange: (conversationId) => events.emit('checkpoints', { conversationId }) });
  const turnFiles = new TurnFiles({
    checkpoints, log, check: (file) => hostFiles.check(file), skip: [uploads.root, cfg.dataDir, cfg.configDir], conversation: (id) => store.peek(id),
  });
  const snapshots = new Snapshots({
    dataDir: cfg.dataDir, keepDays: cfg.snapshotDays, linked: { uploads: uploads.root }, notifications, log,
    chores: [['文件快照的清理', () => checkpoints.collect((id) => store.knows(id))]],
  }).start();
  const linkWatch = await new LinkWatch({
    dataDir: cfg.dataDir, configDir: cfg.configDir, hosts: rt.remoteHosts, notifications, log, timing: cfg.linkWatchTiming,
    probe: createLineProbe({ hosts: rt.remoteHosts }),
  }).load();
  rt.remoteHosts.patience = (host) => linkWatch.patience(host);
  if (cfg.autoCheckServices !== false) linkWatch.start();
  const clis = (await new CliUpdater({ cfg, log }).load()).attach({
    rt, catalog, notifications, getPrefs: () => prefs, setPrefs,
    isBusy: (id) => [...runs.active.values()].some((r) => idOfRuntime(r.conv?.settings) === id),
  });
  clis.schedule();
  const cliRoutes = await createCliRoutes({ cfg, log, rt, clis, catalog, runs, taskMcp, limits, events });
  const fileOps = createFileOpsRoutes({ projects, machines });
  // To every open page, and several times per run: only what the sidebar needs; the list asks for the rest.
  scheduler.onChange = () => events.emit('tasks', { tasks: scheduler.tasks.map(({ id, name }) => ({ id, name })) });
  wireTaskNotices({ scheduler, browser, store, notifications });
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
  const audit = new AuditLog(cfg.dataDir);
  await audit.load();
  const replyLanguage = () => prefs.replyLanguage;
  const memory = await createMemoryRoutes({ cfg, log, store, projects, ui, events, audit, language: replyLanguage });
  onLanguage = () => {
    log.info(`回复语言改为 ${prefs.replyLanguage}`);
    try { memory.hub.rewriteNativeIndex(); } catch (err) { log.warn('MEMORY.md 没有更新', err.message); }
  };
  runs.replyLanguage = replyLanguage;
  taskMcp.replyLanguage = { get: replyLanguage, set: (value) => setPrefs({ ...prefs, replyLanguage: value }) };
  const center = await createCenterRoutes({ cfg, log, monitor, remoteHosts: rt.remoteHosts, linkStats, linkWatch, getMemorySummary: memory.summary, events, scheduler });
  const projectConfig = new ProjectConfigStore(cfg.dataDir);
  await projectConfig.init();
  const policy = new PolicyStore(cfg.dataDir);
  await policy.load();
  const pty = new PtySessionManager({ log });
  const devices = new DeviceRegistry({
    dataDir: cfg.dataDir, machines, remoteHosts: rt.remoteHosts, remoteSvcs: rt.remoteSvcs, monitor, linkStats, notifications,
  });
  await devices.load();
  const extensions = new ExtensionRegistry(cfg);
  await extensions.load();
  runs.extensions = extensions;
  taskMcp.extensions = extensions;
  taskMcp.missing = new MissingTools({ registry: extensions, runtimeList: rt.runtimeList, projects, runs });
  const usageLedger = new UsageLedger(cfg.dataDir);
  await usageLedger.load();
  const analyticsEngine = new UnifiedAnalyticsEngine({ store, usageLedger, projects, behavior: ui.behavior });
  analyticsEngine.scheduleWarmup();
  taskMcp.todos = center.todos;
  taskMcp.planner = center.planner;
  taskMcp.ui = ui;
  taskMcp.memory = memory;
  const snippets = await createSnippetRoutes({ cfg });
  const handoffDocs = await createHandoffDocRoutes({ cfg, projects });
  taskMcp.snippets = snippets.store;
  const work = createRemoteWork({ projects, machines, hosts: rt.remoteHosts, store, uploads });
  taskMcp.projects = {
    work,
    projects, machines, store, runs, defaultDir: cfg.claudeCwd,
    currentProjectIdOf: (runId) => [...runs.active.values()].find((r) => r.id === runId)?.conv?.projectId || null,
    onChange: (action, project) => {
      log.info(`MCP ${action === 'create' ? '新建' : '更新'}项目 ${project.name} -> ${project.dir}`);
      events.emit('projects', { action, projectId: project.id });
    },
  };
  const team = await new TeamStore(cfg.dataDir, { onChange: (projectId) => {
    events.emit('projects', { action: 'team', projectId });
    teamRoutes.notify(projectId);
  } }).load();
  const teamFiles = await new TeamFiles({ projects, machines, hosts: rt.remoteHosts, dataDir: cfg.dataDir, pinnedOf: async (id) => (await projectConfig.get(id)).pinnedFiles }).init();
  taskMcp.team = { team, projects, currentProjectIdOf: taskMcp.projects.currentProjectIdOf };
  taskMcp.conversations = {
    cleaned: (id) => uploads.cleaned(id),
    get: store.get.bind(store),
    projectName: (id) => projects.get(id)?.name || null,
    serviceName: (conv) => {
      const at = rt.runtimeOf(conv);
      return rt.runtimeList().find((r) => r.id === idOfRuntime(at))?.name || rt.providerName(at.provider);
    },
    isRunning: (id) => runs.isRunning(id),
  };
  const teamRoutes = createTeamRoutes({ cfg, log, team, files: teamFiles, projects, audit, notifications, store, uploads });
  const mounts = await createMountRoutes({ cfg, events, audit });
  events.onConversation = teamRoutes.conversationChanged;
  taskMcp.team.mounts = taskMcp.projects.mounts = mounts;
  runs.systemKernel = (prov, proj) => memory.kernelPrompt(prov, proj?.id || null);
  runs.memoryBrief = (prov, proj) => [
    memory.handoffBrief(prov, proj?.id || null),
    projectConfig.getCachedContext(proj?.id || null),
    team.brief(proj?.id || null),
  ].filter(Boolean).join('\n\n');
  runs.liveRules = memory.liveRules;
  runs.liveRules.projectNews = (id, since) => team.news(id, since);
  const side = new SideQuestions({ cfg, log });
  side.onUpdate = (conv, entry, done) => {
    if (!done) return;
    log.info(`旁路提问结束 conv=${conv.id} btw=${entry.id} status=${entry.status}`);
    if (store.get(conv.id) === conv) store.saveNow(conv).catch((err) => log.error('保存对话失败', conv.id, err.message));
  };
  side.claudeDir = rt.claudeDir;
  side.systemKernel = (prov) => memory.kernelPrompt(prov, null);
  side.replyLanguage = replyLanguage;
  const cwdOf = (conv) => conv.cwd || cfg.claudeCwd;
  const terminal = new TerminalManager({ cfg, log });
  const shares = new ShareStore(cfg.dataDir);
  await shares.load();
  const uploadCleanup = new UploadCleanup({
    uploads, store, shares, runs, snapshots, log, onChange: (change) => events.emit('uploads', change),
    places: () => [
      { path: cfg.dataDir, leave: [...LEFT_OUT, 'uploads.json'] },
      ...(cfg.nativeMemoryDir ? [{ path: cfg.nativeMemoryDir }] : []),
      ...handoffDocs.store.localDirs(projects).map((path) => ({ path, only: '\\.md$' })),
    ],
  });
  const storageRoutes = createStorageRoutes({ cleanup: uploadCleanup });
  const projectBrowsers = new ProjectBrowsers({ cfg, log, remoteHosts: rt.remoteHosts, projectConfig, tellRun: (id, patch) => noteBrowser(runs, id, patch) });
  runs.onMcp = (run, servers) => projectBrowsers.fromCli(run, servers);
  const projectBrowserRoutes = createProjectBrowserRoutes({ browsers: projectBrowsers, projects });
  const runTools = new RunTools({ dataDir: cfg.dataDir, taskMcp, mediaMcp, browser, projectBrowsers });

  const failover = new Failover({ log, rt, catalog, runs, store, audit, notifications, scheduler, getPrefs: () => prefs, setPrefs });
  const quota = await new QuotaWatch({ dataDir: cfg.dataDir, notifications, log }).load();
  const planUsage = await new PlanUsage({
    dataDir: cfg.dataDir, everyMin: cfg.usageEveryMin, log, service: (id) => usageServiceOf(rt, id),
    runtimes: () => rt.runtimeList().map((r) => ({ id: r.id, name: r.short || r.name, available: r.available })),
    onReading: (reading) => quota.seen(reading), onChange: (glances) => events.emit('usage', { glances }),
  }).load();
  failover.pool = new TaskPool({ rt, scheduler, runs, store, planUsage });
  runs.onPlanUsage = (run, usage) => planUsage.note(runtimeOfReply(run.msg), usage);
  const usageNow = (id, trigger) => planUsage.read(id, { trigger, within: Math.min(10_000, cfg.limitLookAgainMs ?? 10_000) });
  runs.readPlan = (run) => usageNow(runtimeOfReply(run.msg), 'limit');
  wireRunHooks({
    runs, events, notifications, policy, audit, usageLedger, analyticsEngine, turnFiles, scheduler, runTools, hostFiles, uploads, provider: rt.provider, failover,
    // For the warnings: what a service did not say in the reply itself is asked for once the reply is over.
    onReplied: cfg.autoCheckServices === false ? null : (msg) => planUsage.read(runtimeOfReply(msg), { trigger: 'reply' }),
  });

  const claudeLogins = await createClaudeLogins({
    cfg, log, rt, notifications, tasksOn: (id) => scheduler.tasks.filter((t) => t.enabled && idOfRuntime(t) === id).length,
  });
  if (cfg.autoCheckServices !== false) claudeLogins.watch.start();
  const claudeLoginRoutes = createClaudeLoginRoutes(claudeLogins);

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
    terminal, browser, uploads, hostFiles, remoteImages, cwdOf, events, team, mounts,
  });

  const meterOf = (conv, leafId = conv.leafId, optsOnly = false) => {
    const curRt = rt.runtimeOf(conv);
    const o = {
      leafId, runtime: curRt, features: rt.featuresOf(curRt), sharedSessions: rt.sharedSessions,
      running: runs.isRunning(conv.id), machineName: curRt.machine ? rt.remoteSvcs.nameOf(curRt.machine) : null,
    };
    return optsOnly ? o : computeContextMeter(conv, o);
  };
  // The accounts one short call can be made on (one-shot.js): translating a message, naming a chat, listening.
  const callAccounts = {
    catalog, resolveRuntime: rt.resolveRuntime, serviceOf: rt.serviceOf,
    dirOf: rt.dirOf, geminiDirOf: rt.geminiDirOf, codexHomeOf: rt.codexHomeOf,
  };
  const titles = new ChatTitles({
    cfg, log, store, accounts: callAccounts, choice: () => prefs.autoTitle, ready: rt.listsReady,
    onTitled: (conv) => events.emit('conv', { action: 'upsert', conversation: conversationSummary(conv, runs) }),
  });
  const chats = createChatRoutes({
    switchingCli: (provider) => clis.recovering === provider,
    failover, titles,
    cfg, store, catalog, uploads, runs, projects, machines, remoteHosts: rt.remoteHosts, remoteSvcs: rt.remoteSvcs,
    contextProbe, limits, side, shares, runTools, linkStats, events, projectConfig, memoryMeta: memory.handoffBriefMeta,
    foldRuns: () => ui.get().sidebar.groupScheduled,
    getPrefs: () => prefs, maxRuns, maxRunsCap, provider: rt.provider, providerName: rt.providerName,
    resolveRuntime: rt.resolveRuntime, defaultRuntime: rt.defaultRuntime,
    serviceOf: rt.serviceOf, featuresOf: rt.featuresOf, defaultSel: rt.defaultSel,
    sharedSessions: rt.sharedSessions, runtimeOf: rt.runtimeOf, providerOfTask: rt.providerOfTask,
    dirOf: rt.dirOf, geminiDirOf: rt.geminiDirOf, codexHomeOf: rt.codexHomeOf, cwdOf, geminiContextOf: geminiContext, geminiPlanOf: geminiSessionPlan, meterOf,
    agentView: (id) => agents.view(id),
  });
  taskMcp.dispatch = chats.dispatch;
  const agentRoutes = createWebhookAgentRoutes({ agents, store, scheduler, events, log, call: agentCall });
  const translateRoutes = createTranslateRoutes({ translator: new Translator({ cfg, log }), accounts: callAccounts });
  const hearing = new Hearing({ cfg, log, uploads, accounts: callAccounts, runtimeList: rt.runtimeList, choice: () => prefs.voice });
  const voiceRoutes = createVoiceRoutes({ hearing });
  const chatExtra = createChatExtraRoutes({ store, runs, projects, shares, side, events, notifications });
  const ptyRoutes = createTerminalWsRoutes({ cfg, sessions, projects, machines, pty });
  const takeover = createTakeover({ cfg, log, remoteHosts: rt.remoteHosts, machines, notifications, runs });
  taskMcp.takeover = takeover;
  const takeoverRoutes = createTakeoverRoutes({ cfg, sessions, hub: takeover });
  const gitRoutes = createGitRoutes({ projects, projectConfig, checkpoints, turnFiles, runs, cwdOf });
  const cookieFlags = `Path=/; HttpOnly; SameSite=Strict${cfg.cookieSecure ? '; Secure' : ''}`;
  const guard = new LoginGuard({ maxInFlight: cfg.maxLoginInFlight });
  const twoFactor = await new TwoFactor(cfg.configDir).load();
  const signIn = createLoginRoutes({ cfg, log, sessions, guard, twoFactor, audit, notifications, cookieFlags });
  const admins = createAdminRoutes({ cfg, sessions, audit, notifications, cookieFlags, guard, twoFactor });
  const visits = createVisitRoutes({ cfg, store, audit });
  const securityRoutes = createSecurityRoutes({ cfg, sessions, policy, audit, log, guard, twoFactor, deviceCookie: signIn.deviceCookie });
  const ecosystemRoutes = createEcosystemRoutes({
    cfg, devices, extensions, usageLedger, analyticsEngine, projects, runtimeList: rt.runtimeList, notifications, machines, browser, uploads, clis,
  });

  scheduler.fire = failover.attach(chats, taskMcp);
  scheduler.reruns = new LimitRerun({
    scheduler, store, runs, chats, limitOver: rt.limitOver, lookAgainMs: cfg.limitLookAgainMs,
    readUsage: (id) => usageNow(id, 'rerun'),
  });
  if (cfg.durableRuns) {
    await recoverRuns(runs, {
      remoteOf: chats.remoteOf,
      serviceOf: (msg) => rt.serviceOf(catalogKey(msg.requested)),
      restoreTools: (...a) => runTools.restore(...a),
    });
  }
  turnFiles.recover().catch((err) => log.warn('上次没有记完的文件改动处理失败', err.message));
  const running = new Set([...runs.active.values()].map((r) => r.id));
  dropStaleNotices(notifications, running).catch((err) => log.warn('过期的提醒没有收回', err.message));
  // One that cannot be settled must not keep the service from starting.
  await scheduler.settleLeftovers((rec) => ([rec.runId, ...(rec.aliases || [])].some((id) => running.has(id)) ? null : leftoverOutcome(store.get(rec.conversationId), rec)))
    .catch((err) => log.error('任务记录收尾失败', err.message));
  scheduler.start();
  titles.resume();
  // By now every state file has been read.
  const health = watchHealth({ lastExit: cfg.lastExit, damaged, notifications, log });

  const geminiAccountRoutes = createGeminiAccountRoutes({ cfg, rt });
  const codexAccountRoutes = createCodexAccountRoutes({
    cfg, rt, runs, side,
    onRemove: async (id) => {
      const rtId = `codex:${id}`;
      const chain = Array.isArray(prefs.failover?.chain) ? prefs.failover.chain : null;
      const pruned = chain?.some((e) => e?.runtime === rtId);
      if (prefs.codexAccount === id || pruned) {
        await setPrefs({
          ...prefs,
          ...(prefs.codexAccount === id ? { codexAccount: null } : {}),
          ...(pruned ? { failover: { ...prefs.failover, chain: chain.filter((e) => e?.runtime !== rtId) } } : {}),
        });
      }
    },
  });
  const { serveStatic, serveNovnc, buildId } = createStaticHandlers(PUBLIC_DIR, (token) => sessions.validate(token));
  const accounts = createAccountRoutes({
    cfg, log, catalog, configured: rt.configured, gemini: rt.gemini, geminiBrand: rt.geminiBrand,
    geminiService: rt.geminiService, visibleGeminiAccounts: rt.visibleGeminiAccounts,
    activeGeminiAccount: rt.activeGeminiAccount, geminiAccountById: rt.geminiAccountById,
    codex: rt.codex, codexService: rt.codexService, visibleCodexAccounts: rt.visibleCodexAccounts,
    activeCodexAccount: rt.activeCodexAccount, codexAccountById: rt.codexAccountById,
    remoteSvcs: rt.remoteSvcs, planUsage, signInOf: claudeLogins.signInOf, ui, events, buildId, versionService, notifications, cliVersions: rt.cliVersions, clis, failover, titles,
    getPrefs: () => prefs, setPrefs, shownPrefs, prefsView: rt.prefsView, provider: rt.provider,
    providerService: rt.providerService, providerName: rt.providerName,
    resolveRuntime: rt.resolveRuntime, defaultRuntime: rt.defaultRuntime, runtimeList: rt.runtimeList, featuresOf: rt.featuresOf,
    refreshClaudeAccountsLazy: rt.refreshClaudeAccountsLazy, visibleClaudeAccounts: rt.visibleClaudeAccounts,
    activeAccount: rt.activeAccount, accountById: rt.accountById,
    accountService: rt.accountService, accountServices: rt.accountServices, claudeAccountLabel: rt.claudeAccountLabel,
    maxRunsCap, remoteImageModes: REMOTE_IMAGE_MODES,
  });

  async function api(req, res, url) {
    const { pathname: path } = url;
    const method = req.method;
    const hook = method === 'POST' && path.match(/^\/api\/task-hooks\/([a-f0-9-]{36})$/);
    if (hook) return panels.receiveTaskHook(req, res, hook[1]);
    if (MEMORY_EXTERNAL_PATH.test(path)) return memory.externalApi(req, res, url, method);
    if (TEAM_PATH.test(path)) return teamRoutes.memberApi(req, res, url);
    if (path.startsWith('/api/visit/')) return visits.guest(req, res, path);
    if (method !== 'GET' && method !== 'HEAD' && !checkOrigin(req.headers)) throw new HttpError(403, '请求来源无效');
    if (path === '/api/login' && method === 'POST') return signIn.login(req, res);
    if (path === '/api/attachment-pull' && method === 'GET') {
      const file = rt.remoteHosts.pull.claim(req.headers.authorization);
      if (!file || req.headers.range) throw new HttpError(404, '附件不可用');
      return sendFile(req, res, { path: file.path, name: file.name, size: file.size,
        type: 'application/octet-stream', download: true, cache: 'private, no-store' });
    }
    const pub = path.match(/^\/api\/share\/([^/]+)$/);
    if (pub && method === 'GET') {
      const s = shares.get(pub[1]);
      if (!s) throw new HttpError(404, '分享链接不存在或已失效');
      return sendJson(res, 200, { title: s.title, updatedAt: s.updatedAt, expiresAt: s.expiresAt || null, messages: sharedWithMarks(s.messages, (id) => uploads.cleaned(id)) }, { 'X-Robots-Tag': 'noindex, nofollow' });
    }
    const pubMedia = path.match(/^\/api\/share\/([^/]+)\/media\/([^/]+)$/);
    if (pubMedia && (method === 'GET' || method === 'HEAD')) {
      const [, shareTok, uploadId] = pubMedia;
      if (!ID_RE.test(uploadId) || !shares.allowsMedia(shareTok, uploadId)) throw new HttpError(404, '文件不存在或分享已失效');
      if (uploads.cleaned(uploadId)) throw new HttpError(410, '文件已清理');
      const u = uploads.get(uploadId);
      const st = u ? await stat(u.path).catch(() => null) : null;
      if (!u || !st?.isFile()) throw new HttpError(404, '文件已丢失');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      const type = typeOf(u.name) || (/^(image|audio|video)\//.test(u.type) ? u.type : null);
      return sendFile(req, res, { path: u.path, name: u.name, size: st.size, type, download: url.searchParams.get('download') === '1', cache: 'public, max-age=3600' });
    }

    const token = readCookie(req, COOKIE);
    const authed = sessions.validate(token, { ip: clientKey(req, cfg.trustProxy), ua: req.headers['user-agent'] || '' });
    if (path === '/api/session' && method === 'GET') return signIn.session(req, res, authed);
    if (method === 'POST' && (path === '/api/administrators/preview' || path === '/api/administrators/join')) {
      return admins.redeem(req, res, path.endsWith('/join'), authed);
    }
    if (!authed) throw new HttpError(401, '未登录');

    if (path === '/api/logout' && method === 'POST') return signIn.logout(res, token);
    sessions.hold(token, res, () => res.destroy());
    const delegated = sessions.adminOf(token);
    if (/^\/api\/visit-invitations(?:\/|$)/.test(path)) return visits.owner(req, res, path, delegated);
    if (delegated && (/^\/api\/(?:auth|administrators)(?:\/|$)/.test(path) && method !== 'GET')) {
      throw new HttpError(403, '只有所有者能修改登录设置或授予实例管理员');
    }
    if (/^\/api\/administrators(?:\/|$)/.test(path)) return admins.manage(req, res, path, delegated);
    if (/^\/api\/mounts(?:\/|$)/.test(path)) return mounts.api(req, res, url);
    if (SECURITY_PATH.test(path)) return securityRoutes.api(req, res, url, method);
    if (ECOSYSTEM_PATH.test(path)) return ecosystemRoutes.api(req, res, url, method);
    if (SNIPPETS_PATH.test(path)) return snippets.api(req, res, url, method);
    if (HANDOFF_DOC_PATH.test(path)) return handoffDocs.api(req, res, url, method);
    if (STORAGE_PATH.test(path)) return storageRoutes.api(req, res, url, method);
    if (CLI_PATH.test(path)) return cliRoutes.api(req, res, url, method);
    if (PTY_PATH.test(path)) return ptyRoutes.api(req, res, url, method);
    if (TAKEOVER_PATH.test(path)) return takeoverRoutes.api(req, res, url, method);
    if (path === '/api/conversations') {
      if (method === 'GET') return chats.listConversations(res, url);
      if (method === 'POST') return chats.createConversation(req, res);
    }
    if (path === '/api/conversations/sent' && method === 'GET') return chatExtra.whereSent(res, url.searchParams.get('clientId') || '');
    if (path === '/api/conversations/order' && method === 'PUT') return chatExtra.orderPinned(req, res);
    if (path === '/api/conversations/batch' && method === 'POST') return chatExtra.batchConversations(req, res);
    const modelsPayload = () => ({
      ...catalog.publicList(), prefs: rt.prefsView(), runtimes: rt.runtimeList(), defaultRuntime: idOfRuntime(rt.defaultRuntime()),
      uiConfig: ui.get(), uiMeta: ui.meta(), lifecycle: ui.lifecycle(), version: versionService.summary(),
      serverFeatures: { browser: Boolean(cfg.browserEnabled), planner: Boolean(center.planner?.enabled), monitor: cfg.monitorEnabled !== false, geminiLogin: rt.geminiLogin.supported(), codexLogin: rt.codexLogin.supported(), hearing: hearing.ready() },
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
    if (TRANSLATE_PATH.test(path)) return translateRoutes.api(req, res, path, method);
    if (VOICE_PATH.test(path)) return voiceRoutes.api(req, res, path, method);
    if (UI_API_PATH.test(path)) return accounts.uiApi(req, res, path, method);
    if (NOTIFY_PATH.test(path)) return notifyRoutes.api(req, res, url, method);
    if (MEMORY_API_PATH.test(path)) return memory.ownerApi(req, res, url, method);
    if (path === '/api/providers' && method === 'GET') return accounts.providersApi(res);
    if (path === '/api/acp/diagnostics' && ['GET', 'POST'].includes(method)) return accounts.acpDiagnostics(req, res);
    const checkService = /^\/api\/providers\/([a-z]+)\/check$/.exec(path);
    if (checkService && method === 'POST') return accounts.checkProvider(req, res, checkService[1]);
    if (path === '/api/account-links' && method === 'GET') return sendJson(res, 200, { links: cfg.accountLinks || [] });
    if (path === '/api/claude-accounts' && method === 'GET') return accounts.claudeAccountsApi(res);
    if (path.startsWith('/api/gemini-accounts') && await geminiAccountRoutes(req, res, path, method)) return;
    if (path.startsWith('/api/codex-accounts') && await codexAccountRoutes(req, res, path, method)) return;
    if (CLAUDE_LOGIN_PATH.test(path)) return claudeLoginRoutes.api(req, res, method);
    if (AGENTS_PATH.test(path)) return agentRoutes.api(req, res, path, method);
    if (path === '/api/account' && method === 'GET') return accounts.accountApi(res, url);
    if (path === '/api/account/look' && method === 'POST') return accounts.lookAtUsage(res);
    if (path === '/api/account/reset-credit' && method === 'POST') return accounts.resetCredit(req, res);
    if (path === '/api/commands' && method === 'GET') return accounts.commandsApi(res, url);
    if (path === '/api/system' && method === 'GET') {
      const host = await hostMemory();
      const activeRuns = runs.activeCount;
      return sendJson(res, 200, { ...host, ...runAdvice(host, activeRuns), activeRuns, maxRuns: maxRuns(), maxRunsCap });
    }
    if (path.startsWith('/api/tasks')) return panels.tasksApi(req, res, path, method, url.searchParams);
    const fop = path.match(/^\/api\/projects\/([^/]+)\/(fs|search)(?:\/([^/]+))?$/);
    if (fop && (ID_RE.test(fop[1]) || fop[1] === 'default')) return fileOps.handle(req, res, url, method, fop[1], fop[2], fop[3]);
    const workspace = path.match(/^\/api\/projects\/([^/]+)\/remote-work$/);
    if (workspace && method === 'POST' && ID_RE.test(workspace[1])) return sendJson(res, 200, await work.invoke(workspace[1], await readBody(req), true));
    const shared = path.match(/^\/api\/projects\/([^/]+)\/team(\/.*)?$/);
    if (shared && ID_RE.test(shared[1])) return teamRoutes.ownerApi(req, res, method, shared[1], shared[2] || '');
    const gop = path.match(/^\/api\/projects\/([^/]+)\/(config|git)(?:\/([^/]+))?$/);
    if (gop && (ID_RE.test(gop[1]) || gop[1] === 'default')) return gitRoutes.handleProject(req, res, url, method, gop[1], gop[2], gop[3]);
    if (await projectBrowserRoutes(req, res, url, method)) return;
    if (path === '/api/projects' || path.startsWith('/api/projects/')) return panels.projectsApi(req, res, url, method);
    const mfs = path.match(/^\/api\/machines\/([^/]+)\/fs(?:\/([^/]+))?$/);
    if (mfs && ID_RE.test(mfs[1])) return fileOps.machine(req, res, url, method, mfs[1], mfs[2]);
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
      return gitRoutes.handleCheckpoints(req, res, method, conv, cpm[2], cpm[3], url.searchParams.get('path'));
    }
    const m = path.match(/^\/api\/conversations\/([^/]+)(?:\/(messages|commands|followups|next-turns|regenerate|stop|steer|events|approvals|share|status|btw|fork|search|read)(?:\/([^/]+))?)?$/);
    if (!m || !ID_RE.test(m[1])) throw new HttpError(404, '接口不存在');
    const conv = store.get(m[1]);
    if (!conv) throw new HttpError(404, '对话不存在');
    if (m[2] === 'fork' && method === 'POST') return chatExtra.forkConversation(req, res, conv);
    if (m[2] === 'search' && method === 'GET') return chatExtra.searchBranch(res, conv, url);
    if (m[2] === 'read' && method === 'POST') return chatExtra.markRead(res, conv, await readBody(req));
    if (m[2] === 'messages' && m[3] && method === 'DELETE') return chatExtra.deleteMessage(res, conv, m[3]);
    const handled = await chats.handleConversation(req, res, url, method, conv, m[2], m[3]);
    if (!m[2] && method === 'PATCH') events.emit('conv', { action: 'upsert', conversation: conversationSummary(conv, runs) });
    if (!m[2] && method === 'DELETE') events.emit('conv', { action: 'delete', id: m[1] });
    return handled;
  }


  const server = http.createServer((req, res) => {
    const started = performance.now();
    if (req.method === 'GET' && /^\/api\/conversations\/[0-9a-f-]+(?:[/?]|$)/.test(req.url) && !req.url.includes('/events')) {
      res.once('finish', () => {
        const ms = Math.round(performance.now() - started);
        if (ms < SLOW_READ_MS && res.statusCode < 500) return; // the usual case says nothing
        log.warn('打开对话慢或失败', JSON.stringify({ status: res.statusCode, ms, bytes: Number(res.getHeader('Content-Length')) || null }));
      });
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
      if (url.pathname === '/internal/mcp/project-browser') return internalMcp(req, res, projectBrowsers, log);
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
      if (url.pathname === '/workspace') {
        // The mount sheet frames only this instance's bundled member UI, never remote HTML.
        res.setHeader('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        return serveStatic(req, res, '/team.html');
      }
      if (url.pathname === '/team' || url.pathname === '/visit') {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        return serveStatic(req, res, '/team.html');
      }
      return serveStatic(req, res, url.pathname);
    };
    handle().catch((err) => {
      const status = statusOf(err);
      if (status === 500) log.error('请求处理失败', req.method, url?.pathname, err);
      if (res.headersSent) return res.end();
      return sendJson(res, status, { error: status === 500 ? internalError(err) : err.message, ...(err.extra || {}) });
    });
  });
  server.requestTimeout = 60000;
  rt.remoteHosts.tunnelPort = () => server.address()?.port || cfg.port; // where remote runs' tunnels lead
  const linkDoor = createLinkDoor({ configDir: cfg.configDir, port: cfg.sshPort, log });
  server.on('upgrade', (req, socket, head) => {
    if (linkDoor.handleUpgrade(req, socket, head) || ptyRoutes.handleUpgrade(req, socket) || takeoverRoutes.handleUpgrade(req, socket)) return;
    panels.onUpgrade(req, socket, head);
  });

  return {
    server, secretPath, accountService: rt.accountService, scheduler, taskMcp, mediaMcp, catalog, uploads,
    remoteImages, hostFiles, machines, monitor, linkWatch, side, browser, runs, store, memory, versionService, notifications, clis,
    pty, projectConfig, checkpoints, turnFiles, snapshots, uploadCleanup, policy, audit, devices, extensions, usageLedger, analyticsEngine, failover, quota, planUsage, claudeLogins,
    listen() {
      return new Promise((resolve) => server.listen(cfg.port, cfg.host, () => {
        runs.onCapacity = chats.queue.wake;
        chats.queue.wake();
        resolve(server.address());
      }));
    },
    async close() {
      work.close();
      scheduler.stop();
      await chats.queue.close();
      monitor.stop();
      memory.stop();
      versionService.stop();
      clis.stop();
      claudeLogins.watch.stop();
      analyticsEngine.stop();
      health.stop();
      disk.stop();
      quiet.stop();
      snapshots.stop();
      events.closeAll();
      teamRoutes.close();
      teamFiles.close();
      visits.close();
      terminal.shutdown();
      pty.shutdown();
      takeover.close();
      projectBrowsers.close();
      side.shutdown();
      titles.stop();
      hearing.stop();
      agentRoutes.stop();
      server.close();
      await Promise.all([rt.geminiLogin.stop(), rt.codexLogin.stop(), claudeLogins.login.stop()]);
      await runs.shutdown();
      await turnFiles.flush();
      server.closeAllConnections();
      await Promise.all([store.flushAll(), linkStats.save(), linkWatch.close(), checkpoints.flush(), usageLedger.flush(), planUsage.close()]);
      browser?.close();
    },
  };
}

async function main() {
  const cfg = loadConfig();
  const log = stampedLog();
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
