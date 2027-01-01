import { pathTo, resumePlan } from './store.js';
import {
  buildConversationStatus, conversationSummary as summary, conversationWindow,
  filterConversations, makeTitle, messageView, sendConversationJson,
} from './conversation-view.js';
import { cleanedNote, withMarks } from './cleaned-files.js';
import { carryOver, runtimeOfReply } from './handoff.js';
import { linkNote } from './conversation-read.js';
import { searchConversations } from './conversation-search.js';
import { codexThreadPlan } from './codex.js';
import { catalogKey, idOfRuntime, isAgent, machineField } from './runtimes.js';
import { explainRemote } from './remote-runtimes.js';
import { MAX_ATTACHMENTS } from './uploads.js';
import { readJson } from './fsutil.js';
import { displayPath } from './machines.js';
import { HttpError, readBody, sendJson } from './http.js';
import { PING, STREAM_HEADERS } from './events.js';
import { checkReply, createSteerRoutes } from './routes-steer.js';
import { AGENT_GONE, createChatSelection } from './routes-chat-selection.js';
import { Idempotency, clientIdOf } from './idempotency.js';
import { readTranslation } from './translate-meta.js';
import { DEFAULT_STALL_TIMEOUT_SEC, DEFAULT_TASK_TIMEOUT_SEC } from './run-watchdog.js';
import { reportNote } from './scheduled-task-tools.js';
import { replyQueue } from './reply-queue.js';
import { createNextTurns } from './routes-next-turns.js';
import { projectDispatch } from './project-dispatch.js';
import { compactionHistory } from './compactions.js';

const MAX_MESSAGE = 20000;
const REPLAY_CHARS = 8192;
const COMPACT_RE = /^\/compact(?:\s|$)/;

export function createChatRoutes({
  switchingCli = () => false,
  failover = null,
  cfg, store, catalog, uploads, runs, projects, machines, remoteHosts, remoteSvcs,
  contextProbe, limits = null, side, shares, runTools, linkStats, events, titles = null, projectConfig = null, memoryMeta = null, foldRuns = () => true,
  getPrefs, maxRuns, maxRunsCap, provider, providerName, resolveRuntime, defaultRuntime,
  serviceOf, featuresOf, defaultSel, sharedSessions, runtimeOf, providerOfTask,
  dirOf, geminiDirOf = () => cfg.geminiDir, codexHomeOf = () => cfg.codexHome, cwdOf, geminiContextOf = null, geminiPlanOf = null, meterOf = null,
  agentView = () => null,
}) {
  const sends = new Idempotency({ onRepeat: () => linkStats.note('repeat') });
  const reserved = new Set();
  const room = () => runs.activeCount + [...reserved].filter((id) => !runs.isRunning(id)).length < maxRuns();
  const notify = (conv) => events?.emit('conv', { action: 'upsert', conversation: summary(conv, runs) });
  const next = createNextTurns({ store, runs, reserved, projects, uploads, sends, readInput, runtimeOf, notify, wake: () => queue.wake() });
  const queue = replyQueue({ store, room, notify, next, start: (conv, job) => {
    const body = job.next ? { ...job.body, parentId: conv.nextTurns.leafId } : job.body;
    return sendMessage(conv, body, job.clientId, job.sourceId, job);
  } });
  const dispatch = projectDispatch({ store, runs, projects, projectConfig, runtimeOf, resolveRuntime, queue, create: startConversation, send: sendMessage });

  function capacity() {
    const advice = maxRunsCap && maxRuns() >= maxRunsCap ? '已到服务器上限，请等候空位' : '可在设置中调整或等候空位';
    return Object.assign(new HttpError(429, `同时进行的回复已达上限（${maxRuns()} 个），${advice}`, { capacity: true }), { capacity: true, retry: true });
  }

  function streamEvents(req, res, conv, url) {
    const runId = url.searchParams.get('run') || '';
    const gap = Number(url.searchParams.get('gap'));
    if (gap > 0 || req.headers['last-event-id']) linkStats.note('page', null, { gapSec: Math.min(gap || 0, 3600) });
    let after = Number(url.searchParams.get('after') ?? 0);
    const lastId = Number(req.headers['last-event-id']);
    if (Number.isFinite(lastId) && lastId > after) after = lastId;
    if (!Number.isFinite(after)) after = 0;

    res.writeHead(200, STREAM_HEADERS);
    // subscribe replays synchronously before registering the live listener. Keep the first
    // frame immediate and group only the rest of the backlog, without changing SSE ids.
    let replaying = true;
    let first = true;
    let batch = '';
    const flush = () => {
      if (batch) res.write(batch);
      batch = '';
    };
    let sawEnd = false;
    const write = (ev) => {
      if (res.writableEnded) return;
      const frame = `id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`;
      if (replaying && !first) {
        if (batch.length + frame.length > REPLAY_CHARS) flush();
        if (frame.length > REPLAY_CHARS) res.write(frame);
        else batch += frame;
      } else res.write(frame);
      first = false;
      if (ev.type === 'end') {
        flush();
        sawEnd = true;
        res.end();
      }
    };
    const sub = runs.subscribe(conv.id, runId, after, write);
    replaying = false;
    flush();
    if (!sub || (!sub.live && !sawEnd)) {
      if (!res.writableEnded) res.end('event: gone\ndata: {}\n\n');
      return;
    }
    if (res.writableEnded) return;
    res.write(': ok\n\n');
    const ping = setInterval(() => { if (!res.writableEnded) res.write(PING); }, 15000);
    res.on('close', () => {
      clearInterval(ping);
      sub.unsubscribe();
    });
  }

  const { selection, chatSelection, ensureRemote, validateSettingsPatch } = createChatSelection({
    runtimeOf, resolveRuntime, serviceOf, defaultSel, catalog, remoteSvcs, failover, limits,
  });

  function remoteRunFor(sel, conv, project) {
    const key = catalogKey(sel);
    const host = sel.machine;
    const name = remoteSvcs.nameOf(host);
    const m = project?.remote ? machines.get(project.remote.machineId) : null;
    const sameMachine = Boolean(m && m.host === host);
    return {
      host, name, os: remoteHosts.osOf(host), cwd: sameMachine ? displayPath(project.remote.path) : remoteHosts.homeOf(host) || '',
      sameMachine, mcp: Boolean(cfg.durableRuns), // MambaBot's MCP servers, through the run's tunnel (run-tools.js)
      spawn: remoteHosts.spawner(host, sel.provider, { env: { NO_COLOR: '1' }, durable: cfg.durableRuns }),
      attach: (opts) => remoteHosts.attach(host, opts),
      onModels: (raw) => remoteSvcs.service(key)?.update?.(raw),
      explain: (stderr, code, child) => explainRemote(name, stderr, code, child),
      fail: (reason) => remoteSvcs.noteFailure(key, reason),
      service: remoteSvcs.service(key),
    };
  }

  /** A reply on another computer gets this app's tools through the run's tunnel only (run-tools.js). */
  const noTools = (rt) => Boolean(rt?.machine && !cfg.durableRuns);

  /** For links to other chats, where the reply gets the tool that reads them. */
  const chatNote = (text, rt) => (COMPACT_RE.test(text) || noTools(rt) ? '' : linkNote(text, (id) => store.get(id)));

  /** For the run of a scheduled task, which can say how it ended. Not part of the message the owner sees. */
  const runNote = (text, rt) => (noTools(rt) ? '' : reportNote(text));

  async function contentFor(written, files, rt) {
    const text = written + chatNote(written, rt);
    // Upload all attachments (including images) when running on a remote machine so remote scripts
    // can read the file path and >5MB images that cannot be inlined are never lost.
    const needsCopy = Boolean(rt?.machine && files.length);
    if (!needsCopy) return uploads.buildContent(text, files);
    let paths;
    try {
      paths = await remoteHosts.upload(rt.machine, files);
    } catch (err) {
      throw new HttpError(502, err.message);
    }
    return uploads.buildContent(text, files, { pathOf: (u) => paths.get(u.id) || u.path });
  }

  const lastReply = (conv, parentId) => pathTo(conv, parentId).filter((x) => x.role === 'assistant').at(-1);

  function turnPlan(conv, parentId, sel) {
    if (sel.provider !== 'claude') return { ok: true, resume: null };
    const prior = lastReply(conv, parentId);
    if (prior && (prior.provider || 'claude') !== 'claude') return { ok: true, resume: null, carry: providerName(prior.provider) };
    if (prior && (prior.machine || null) !== (sel.machine || null)) {
      return { ok: true, resume: null, carry: prior.machine ? `「${remoteSvcs.nameOf(prior.machine)}」上的 Claude` : '服务器上的 Claude' };
    }
    if (prior && !sel.machine && !sharedSessions(prior.account, sel.account)) return { ok: true, resume: null, carry: '另一个 Claude 账号' };
    const plan = resumePlan(conv, parentId);
    if (plan.ok && !plan.resume && prior) return { ok: true, resume: null, carry: '上一轮已打断的回复' };
    return plan;
  }

  function remoteInfo(project, offline = false) {
    if (!project?.remote) return null;
    const m = machines.get(project.remote.machineId);
    return {
      name: m?.name || '远程机器', host: m?.host || '', path: displayPath(project.remote.path),
      windows: /^\/[A-Za-z]:/.test(project.remote.path), offline: Boolean(offline), connectionError: offline || null, missing: !m,
    };
  }

  /**
   * `rt`: what the reply runs on. When that is the project's computer, it waits for it there; an agent
   * on another platform has no use for it.
   */
  async function remoteGate(project, body, rt = null) {
    if (!project?.remote || isAgent(rt)) return false;
    const m = machines.get(project.remote.machineId);
    if (!m || (m.host === rt?.machine && remoteHosts.patience(m.host) > 0)) return false;
    let status;
    try { status = await machines.check(m.id); } catch { status = { online: null }; }
    if (status.online === true) return false;
    const reason = status.error || '远程连接检查未通过';
    if (body.ignoreOffline) return reason;
    const summary = status.online === false ? `暂时连不上「${m.name}」` : `未能确认「${m.name}」的连接状态`;
    throw new HttpError(409, `${summary}。${reason}。`, {
      remoteOffline: true, machine: m.name, stage: status.stage || 'unknown',
    });
  }

  /**
   * An agent on another platform gets the text of one message and nothing else, and in a chat the
   * owner sees where it goes first. `body.confirmed` names what they were shown: an agent whose address
   * changed meanwhile is asked about again, and so is a message that went to it before (`again`).
   */
  function agentGate(sel, conv, { text, files }, body, again = false) {
    if (!isAgent(sel)) return;
    if (files.length) throw new HttpError(400, '外部智能体只收文字，附件发不过去。去掉附件再发');
    const { id, rev, label, host } = agentView(sel.account);
    const shown = `${id}@${rev}`;
    if (body.confirmed !== shown && (again || conv.agentOk !== shown)) {
      throw new HttpError(409, `发给「${label}」之前要先确认`, { confirmSend: { shown, label, host, text, again } });
    }
    if (body.dontAskAgain === true) conv.agentOk = shown;
  }

  function preflight(conv, { bypassMaxRuns = false, job, continuing = false } = {}) {
    next.check(conv, job, continuing || (bypassMaxRuns && reserved.has(conv.id)));
    if (runs.isRunning(conv.id)) throw new HttpError(409, '这个对话正在回复中');
    if (!bypassMaxRuns && !room()) throw capacity();
  }

  function parentFor(conv, parentId) {
    if (parentId === null || parentId === undefined || parentId === '') return null;
    const p = conv.messages.find((m) => m.id === parentId);
    if (!p || p.role !== 'assistant') throw new HttpError(400, '无效的上级消息');
    if (p.status === 'running' || p.status === 'stopping') throw new HttpError(409, '上一条回复还没有结束');
    return p.id;
  }

  async function readInput(body) {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const ids = Array.isArray(body.attachments) ? body.attachments.filter((x) => typeof x === 'string') : [];
    if (!text && !ids.length) throw new HttpError(400, '消息不能为空');
    if (text.length > MAX_MESSAGE) throw new HttpError(400, `消息过长（最多 ${MAX_MESSAGE} 字）`);
    if (ids.length > MAX_ATTACHMENTS) throw new HttpError(400, `一次最多 ${MAX_ATTACHMENTS} 个附件`);
    const files = ids.map((id) => uploads.get(id));
    const cleaned = ids.map((id) => uploads.cleaned(id)).find(Boolean);
    if (cleaned) throw new HttpError(400, `附件 ${cleaned.name} 已经清理，请重新上传`);
    if (files.some((f) => !f)) throw new HttpError(400, '附件不存在，请重新上传');
    for (const f of files) if (!(await uploads.exists(f))) throw new HttpError(400, `附件 ${f.name} 已丢失，请重新上传`);
    return { text, files, translation: readTranslation(body, text, MAX_MESSAGE) };
  }

  /** The message for the AI, with what it cannot find any more (cleaned-files.js). A slash command stays as it is. */
  function withCleanedNote(content, conv, userMessage, sel) {
    if (/^\s*\//.test(userMessage.parts[0]?.text || '')) return content;
    const told = pathTo(conv, userMessage.parentId).filter((m) => runtimeOfReply(m.role === 'assistant' ? m : null) === idOfRuntime(sel)).at(-1);
    const note = cleanedNote(conv, userMessage, { cleaned: (id) => uploads.cleaned(id), told: told?.createdAt || null });
    if (!note) return content;
    return typeof content === 'string' ? `${content}\n\n${note}` : [...content, { type: 'text', text: note }];
  }

  async function startTurn(conv, {
    parentId, userMessage, content, sel, resume, carry = null, compact = false, offline = false,
    clientId = null, permissionModeOverride = null, timeoutSec = 0, stallTimeoutSec = 0, scheduledTaskId = null, lead = null,
    expectedLeaf = undefined, appendUser = false, expectedProjectId = undefined, firstTitle = '', record = null,
    job, sourceId, transfer = false, poolGuard = null, continuing = false,
  }) {
    const prefs = getPrefs();
    const projObj = conv.projectId ? projects.get(conv.projectId) : null;
    const projCfg = projObj && projectConfig ? await projectConfig.get(projObj.id) : null;
    if (projObj && projectConfig) await projectConfig.preloadContext(projObj, projects);
    const effPerm = (permissionModeOverride && permissionModeOverride !== 'inherit') ? permissionModeOverride
      : (projCfg?.defaultPermissionMode && projCfg.defaultPermissionMode !== 'inherit' ? projCfg.defaultPermissionMode : prefs.permissionMode);
    const selectedProvider = sel.provider || provider();
    const carried = selectedProvider === 'claude' && carry
      ? await carryOver(conv, parentId, { uploads, header: `从 ${carry} 切换到 Claude，以下是当前分支的可见历史：`, to: sel, toName: 'Claude' }) : null;
    if (carried) content = [...carried.blocks, ...(typeof content === 'string' ? [{ type: 'text', text: content }] : content)];
    if (carry && selectedProvider === 'claude') resume = null;
    content = withCleanedNote(content, conv, userMessage, sel);
    const now = new Date().toISOString();
    const assistantMessage = {
      ...(sourceId ? { delegatedBy: sourceId } : {}),
      id: crypto.randomUUID(), role: 'assistant', parentId: userMessage.id, createdAt: now, status: 'running',
      projectId: conv.projectId ?? null,
      requested: sel, parts: [lead, carried?.part].filter(Boolean), ...(clientId ? { clientId } : {}), ...(scheduledTaskId ? { scheduledTaskId } : {}),
    };
    const runId = crypto.randomUUID();
    const project = conv.projectId ? projects.get(conv.projectId) : null;
    const chosen = compact || !project || isAgent(sel) ? null : await runTools.projectBrowsers?.forRun(runId, conv, parentId, { ...sel, provider: selectedProvider }, content);
    if (chosen) { content = chosen.content; assistantMessage.browser = chosen.info; }
    let titled = false; // by this very turn: another tab may have sent the first message meanwhile
    // Async setup can outlive a branch change, a delete or a new reply from another device.
    const launch = (options) => {
      const before = { leafId: conv.leafId, settings: conv.settings, title: conv.title, nextTurns: conv.nextTurns };
      const count = conv.messages.length;
      const hadJob = job && conv.pendingSend === job;
      try {
        if (selectedProvider === 'codex' && sel.account && !resolveRuntime(idOfRuntime(sel))) throw new HttpError(409, '原 Codex 空间已不可用，请重新选择');
        if (isAgent(sel) && !resolveRuntime(idOfRuntime(sel))) throw new HttpError(409, AGENT_GONE);
        if (!sel.machine && switchingCli(selectedProvider)) throw new HttpError(409, '服务版本切换中，请稍后重试');
        if (runs.isRunning(conv.id) || store.get(conv.id) !== conv || (expectedLeaf !== undefined && expectedLeaf !== (conv.leafId ?? null))
          || (expectedProjectId !== undefined && (conv.projectId ?? null) !== expectedProjectId)
          || (project && projects.get(project.id) !== project)
          || project !== projObj || (conv.projectId || null) !== (project?.id || null)) {
          throw new HttpError(409, '对话或项目已变更，请刷新后重试');
        }
        if (sourceId && (isAgent(sel) || !dispatch.allowed(conv, sourceId, expectedProjectId))) throw new HttpError(409, '派活授权或项目已变更');
        if (queue.closed) throw new HttpError(409, '服务正在重启');
        next.check(conv, job, continuing || (transfer && reserved.has(conv.id)));
        if (conv.nextTurns && isAgent(sel)) throw new HttpError(409, '外部智能体需要逐条确认，不能排队发送');
        // No await between this check and runs.start: concurrent model/remote probes may finish together.
        if (!(transfer && reserved.has(conv.id)) && !room()) throw capacity();
        if (poolGuard) options.poolIdentity = poolGuard(sel);
        if (hadJob) delete conv.pendingSend;
        next.advance(conv, job, assistantMessage.id);
        if (firstTitle && !conv.title) { conv.title = firstTitle; titled = true; }
        if (appendUser) conv.messages.push(userMessage);
        conv.messages.push(assistantMessage);
        conv.leafId = assistantMessage.id;
        conv.settings = { provider: sel.provider, account: sel.account ?? null, ...machineField(sel), model: sel.model, effort: sel.effort || null, ...(sel.serviceTier ? { serviceTier: sel.serviceTier } : {}), ...(sel.contextLimit ? { contextLimit: sel.contextLimit } : {}) };
        store.touch(conv);
        return runs.start(conv, assistantMessage, content, options);
      } catch (err) {
        conv.messages.length = count;
        Object.assign(conv, before);
        if (hadJob) conv.pendingSend = job;
        runTools.revoke(runId, conv.id).catch(() => {});
        throw err;
      }
    };
    const begun = (run) => {
      if (scheduledTaskId) run.scheduledTaskId = scheduledTaskId;
      // Settles once a scheduled run is on disk; what cannot be taken back is sent after that (agent-runner.js).
      run.recorded = Promise.resolve(record?.({ conversationId: conv.id, runId }));
      run.recorded.catch(() => {});
      return { assistantMessage, run, titled };
    };
    if (isAgent(sel)) return begun(launch({ provider: sel.provider, account: sel.account, runId }));
    if (sel.machine) {
      const remote = remoteRunFor(sel, conv, project);
      return begun(launch({
        model: sel.model, effort: sel.effort, serviceTier: sel.serviceTier || null, resume, runId, permissionMode: effPerm, timeoutSec, stallTimeoutSec,
        cwd: cwdOf(conv), project: project && { id: project.id, name: project.name, remote: project.remote ? { sameMachine: remote.sameMachine, connectionError: offline || null } : null },
        provider: selectedProvider, compact, remote, ...(remote.mcp ? await runTools.forRemote(runId, selectedProvider, chosen) : {}),
      }));
    }
    const mcpFile = await runTools.issue(runId, conv.id, chosen);
    const extraArgs = ['--mcp-config', mcpFile, '--allowedTools', runTools.allowedToolsArg()];
    const mcpServers = selectedProvider !== 'claude' ? Object.entries((await readJson(mcpFile, {})).mcpServers || {}).map(([name, s]) => ({
      name, type: s.type || 'http', url: s.url, headers: Object.entries(s.headers || {}).map(([name, value]) => ({ name, value })),
    })) : [];
    return begun(launch({
      model: sel.model, effort: sel.effort, serviceTier: sel.serviceTier || null, contextLimit: sel.contextLimit || null, resume, runId, extraArgs, permissionMode: effPerm, timeoutSec, stallTimeoutSec,
      cwd: cwdOf(conv), project: project && { id: project.id, name: project.name, remote: remoteInfo(project, offline) },
      mcpServers, provider: selectedProvider, account: sel.account ?? null,
      claudeDir: selectedProvider === 'claude' ? dirOf(sel.account ?? null) : undefined,
      geminiDir: selectedProvider === 'gemini' ? geminiDirOf(sel.account ?? null) : undefined,
      geminiService: selectedProvider === 'gemini' ? serviceOf(catalogKey(sel)) : undefined,
      codexHome: selectedProvider === 'codex' ? codexHomeOf(sel.account ?? null) : undefined,
      codexService: selectedProvider === 'codex' ? serviceOf(catalogKey(sel)) : undefined,
      compact,
    }));
  }

  async function beginMessage(conv, body, { text, files, translation = null }, offline = false, { bypassMaxRuns = false, clientId = null, chosen, job, sourceId, expectedLeaf, expectedProjectId } = {}) {
    preflight(conv, { bypassMaxRuns, job });
    const parentId = parentFor(conv, body.parentId);
    const { sel, lead, cause } = chosen || await chatSelection(body, conv, !COMPACT_RE.test(text));
    const plan = turnPlan(conv, parentId, sel);
    if (!plan.ok) throw new HttpError(409, plan.error);
    agentGate(sel, conv, { text, files }, body);
    const compact = COMPACT_RE.test(text);
    if (compact) {
      if (!featuresOf(sel).compact) throw new HttpError(400, `${providerName(sel.provider)} 暂不支持手动上下文压缩`);
      const has = sel.provider === 'codex'
        ? codexThreadPlan(conv, parentId, sel.machine || null, sel.account || null).mode !== 'new'
        : sel.provider === 'gemini'
          ? Boolean(lastReply(conv, parentId))
          : Boolean(plan.resume);
      if (!has) throw new HttpError(400, '这个对话还没有可压缩的上下文');
      if (files.length) throw new HttpError(400, '压缩上下文时不能附带文件');
    }
    const content = await contentFor(text, files, sel);

    const userMessage = {
      id: crypto.randomUUID(), role: 'user', parentId, createdAt: new Date().toISOString(), status: 'done',
      parts: [{ type: 'text', text }], attachments: files.map((f) => uploads.publicView(f)), ...(clientId ? { clientId } : {}), ...(translation ? { translation } : {}),
    };
    if (sourceId && body.dispatchDigest) userMessage.dispatchDigest = body.dispatchDigest;
    const { assistantMessage, run, titled } = await startTurn(conv, {
      appendUser: true, firstTitle: makeTitle(translation?.original || text || files[0].name),
      job, sourceId, expectedLeaf, expectedProjectId, transfer: bypassMaxRuns,
      parentId, userMessage, content, sel, resume: plan.resume, carry: plan.carry,
      compact: compact && (sel.provider === 'codex' || sel.provider === 'gemini'), offline, lead,
    });
    if (titled) titles?.begin(conv);
    if (lead) failover.announce(conv, lead, cause);
    await store.saveNow(conv);
    return { userMessage, assistantMessage, leafId: conv.leafId, run: { id: run.id, seq: run.seq, messageId: assistantMessage.id } };
  }

  /** What sending a message returned, for one that was already sent (see idempotency.js). */
  function sentBefore(conv, clientId) {
    if (conv?.pendingSend?.clientId === clientId && clientId) return { waiting: true, conversation: summary(conv, runs) };
    const userMessage = conv?.messages.find((m) => m.role === 'user' && m.clientId === clientId);
    const assistantMessage = userMessage && conv.messages.find((m) => m.role === 'assistant' && m.parentId === userMessage.id);
    if (!assistantMessage) return null;
    const run = runs.publicState(conv.id);
    return {
      userMessage, assistantMessage, leafId: conv.leafId,
      run: run?.messageId === assistantMessage.id ? run : { id: 'ended', seq: 0, messageId: assistantMessage.id },
    };
  }

  async function postMessage(req, res, conv) {
    const body = await readBody(req);
    const clientId = clientIdOf(body);
    return sendJson(res, 201, await sends.once(clientId, () => sentBefore(conv, clientId), () => sendMessage(conv, body, clientId)));
  }

  async function sendMessage(conv, body, clientId, sourceId, job, ready) {
    const expectedLeaf = job?.next ? body.parentId : job ? job.leafId : conv.leafId ?? null;
    const expectedProjectId = job ? job.projectId : conv.projectId ?? null;
    const project = expectedProjectId ? projects.get(expectedProjectId) : null;
    const check = () => {
      if (store.get(conv.id) !== conv || (conv.leafId ?? null) !== expectedLeaf || (conv.projectId ?? null) !== expectedProjectId
        || (expectedProjectId && (!project || projects.get(expectedProjectId) !== project)) || (job && (conv.archived || project?.archived))) {
        throw new HttpError(409, '对话或项目已变更，请重新发送');
      }
      if (sourceId && !dispatch.allowed(conv, sourceId, expectedProjectId)) throw new HttpError(409, '项目派活授权已关闭或变更');
      preflight(conv, { bypassMaxRuns: true, job });
    };
    if (sourceId) await projectConfig.get(expectedProjectId);
    check();
    const input = ready?.input || await readInput(body);
    const rt = body.runtime ? resolveRuntime(body.runtime) : runtimeOf(conv);
    if (!ready) await ensureRemote(rt);
    const chosen = ready?.chosen || await chatSelection(body, conv, !COMPACT_RE.test(input.text));
    if (sourceId && isAgent(chosen.sel)) throw new HttpError(400, '派活不支持外部智能体');
    const offline = ready?.offline ?? await remoteGate(project, body, chosen.sel);
    check();
    try {
      return await beginMessage(conv, body, input, offline, { clientId, chosen, job, sourceId, expectedLeaf, expectedProjectId });
    } catch (err) {
      if (!err.capacity || job || body.enqueue !== true || isAgent(chosen.sel) || COMPACT_RE.test(input.text)) throw err;
      check();
      parentFor(conv, body.parentId);
      const { model, effort, serviceTier, contextLimit } = chosen.sel;
      const intent = { text: input.text, attachments: input.files.map((f) => f.id), translation: input.translation,
        ignoreOffline: body.ignoreOffline === true,
        parentId: body.parentId ?? null, runtime: idOfRuntime(chosen.sel), model, effort, serviceTier, contextLimit };
      if (sourceId && body.dispatchDigest) intent.dispatchDigest = body.dispatchDigest;
      if (!conv.title) conv.title = makeTitle(input.translation?.original || input.text || input.files[0].name);
      await queue.put(conv, { at: new Date().toISOString(), id: crypto.randomUUID(), clientId, sourceId,
        projectId: expectedProjectId, leafId: expectedLeaf, body: intent });
      return { waiting: true, conversation: summary(conv, runs) };
    }
  }

  async function createConversation(req, res) {
    const body = await readBody(req);
    const clientId = clientIdOf(body);
    const startedBefore = () => {
      const conv = store.get(store.list().find((c) => c.messages[0]?.clientId === clientId || c.pendingSend?.clientId === clientId)?.id);
      return conv && { conversation: summary(conv, runs), ...sentBefore(conv, clientId) };
    };
    return sendJson(res, 201, await sends.once(clientId, startedBefore, () => startConversation(body, clientId)));
  }

  async function startConversation(body, clientId, { title, sourceId, dispatchDigest } = {}) {
    const rt = typeof body.runtime === 'string' && body.runtime ? resolveRuntime(body.runtime) : defaultRuntime();
    if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
    let settings = { provider: rt.provider, account: rt.account, ...machineField(rt), ...defaultSel(catalogKey(rt)) };
    if ((body.model || body.serviceTier) && body.message == null) settings = await validateSettingsPatch(body, rt);
    let project = null;
    if (body.projectId) {
      project = projects.get(String(body.projectId));
      if (!project) throw new HttpError(400, '项目不存在');
      // Its page may not know yet that it was archived elsewhere: the chat would be listed nowhere.
      if (project.archived) throw new HttpError(409, '项目已归档，请先恢复项目');
    }
    let input = null;
    let chosen;
    let offline = false;
    if (body.message !== undefined && body.message !== null) {
      if (typeof body.message !== 'object') throw new HttpError(400, '消息格式错误');
      input = await readInput(body.message);
      if (COMPACT_RE.test(input.text)) throw new HttpError(400, '新对话还没有可压缩的上下文');
      if (body.enqueue !== true && !room()) throw capacity();
      await ensureRemote(rt);
      chosen = await chatSelection(body, { settings, messages: [], leafId: null }, true);
      agentGate(chosen.sel, {}, input, body); // before there is a chat, which would be left empty
      offline = await remoteGate(project, body, chosen.sel);
    }
    const conv = await store.create(settings);
    if (project) Object.assign(conv, { projectId: project.id, cwd: project.dir });
    if (sourceId) Object.assign(conv, { title, dispatchedBy: sourceId, dispatchKey: clientId, dispatchDigest });
    let started;
    try {
      if (!input) {
        if (sourceId && !dispatch.allowed(conv, sourceId, project.id)) throw new HttpError(409, '项目或派活授权已变更');
        if (project) await store.saveNow(conv);
        if (sourceId) notify(conv);
        return { conversation: summary(conv, runs) };
      }
      started = await sendMessage(conv, { ...body, parentId: null }, clientId, sourceId, undefined, { chosen, input, offline });
    } catch (err) {
      if (!conv.messages.length && !conv.pendingSend) await store.delete(conv.id).catch(() => {});
      throw err;
    }
    return { conversation: summary(conv, runs), ...started };
  }

  const steer = createSteerRoutes({
    reserved,
    store, catalog, uploads, runs, projects, side, sends,
    getPrefs, providerName, resolveRuntime, featuresOf, runtimeOf,
    dirOf, geminiDirOf, codexHomeOf, cwdOf, selection, readInput, contentFor, beginMessage, ensureRemote, remoteGate,
  });

  function regeneratedBefore(conv, clientId) {
    const assistantMessage = conv?.messages.find((m) => m.role === 'assistant' && m.clientId === clientId);
    if (!assistantMessage) return null;
    const run = runs.publicState(conv.id);
    return {
      assistantMessage, leafId: conv.leafId,
      run: run?.messageId === assistantMessage.id ? run : { id: 'ended', seq: 0, messageId: assistantMessage.id },
    };
  }

  async function regenerate(req, res, conv) {
    const body = await readBody(req);
    const clientId = clientIdOf(body);
    return sendJson(res, 201, await sends.once(clientId, () => regeneratedBefore(conv, clientId), () => answerAgain(conv, body, clientId)));
  }

  /** `extra`: more for startTurn, e.g. the card of a reply moving to another runtime (failover.js). */
  async function answerAgain(conv, body, clientId = null, extra = {}) {
    const userMessage = conv.messages.find((m) => m.id === body.userMessageId && m.role === 'user');
    if (!userMessage) throw new HttpError(400, '找不到要重新生成的消息');
    const continuing = Boolean(extra.expectedLeaf && extra.expectedLeaf === conv.leafId);
    preflight(conv, { continuing });
    await ensureRemote(typeof body.runtime === 'string' && body.runtime ? resolveRuntime(body.runtime) : runtimeOf(conv));
    const text = userMessage.parts.map((x) => x.text || '').join('');
    const { sel, lead, cause } = await chatSelection(body, conv, !extra.lead && !COMPACT_RE.test(text));
    const plan = turnPlan(conv, userMessage.parentId, sel);
    if (!plan.ok) throw new HttpError(409, plan.error);
    const files = (userMessage.attachments || []).map((a) => uploads.get(a.id)).filter(Boolean);
    for (const f of files) if (!(await uploads.exists(f))) throw new HttpError(400, `附件 ${f.name} 已丢失，无法重新生成`);
    const again = conv.messages.some((m) => m.parentId === userMessage.id && m.delivery?.sentAt && m.account === sel.account);
    if (!extra.lead) agentGate(sel, conv, { text, files }, body, again);
    const content = await contentFor(text + (extra.continuation || '') + (extra.scheduledTaskId ? runNote(text, sel) : ''), files, sel);
    const { assistantMessage, run } = await startTurn(conv, { parentId: userMessage.parentId, userMessage, content, sel, resume: plan.resume, carry: plan.carry, clientId, lead, continuing, ...extra });
    extra.onStarted?.(run.id);
    if (lead) failover.announce(conv, lead, cause);
    await store.saveNow(conv);
    return { assistantMessage, leafId: conv.leafId, run: { id: run.id, seq: run.seq, messageId: assistantMessage.id } };
  }

  async function conversationStatus(res, conv) {
    const prefs = getPrefs();
    let sel;
    try {
      sel = selection({}, conv);
    } catch {
      sel = { model: conv.settings?.model || prefs.model || 'default', effort: '' };
    }
    const rt = runtimeOf(conv);
    return sendJson(res, 200, await buildConversationStatus(conv, {
      cfg, catalog, runs, remoteSvcs, contextProbe, rt, sel, providerName,
      cwd: cwdOf(conv), dir: dirOf(rt.account), geminiContextOf, geminiPlanOf,
      features: featuresOf(rt), sharedSessions, injectedMemory: memoryMeta?.(conv.projectId || null) || null,
    }));
  }

  async function patchConversation(req, res, conv) {
    const body = await readBody(req);
    if ((conv.pendingSend || conv.nextTurns) && ['settings', 'leafId', 'projectId', 'archived'].some((k) => k in body)) throw new HttpError(409, '请先撤回排队消息');
    if (body.compactHintClosed === true) conv.compactHintClosed = true;
    if (typeof body.title === 'string') {
      const title = body.title.replace(/\s+/g, ' ').trim();
      if (!title || title.length > 80) throw new HttpError(400, '标题需要 1–80 个字');
      conv.title = title;
      titles?.named(conv);
    }
    if (body.settings && typeof body.settings === 'object') {
      const rt = typeof body.settings.runtime === 'string' && body.settings.runtime ? resolveRuntime(body.settings.runtime) : runtimeOf(conv);
      if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
      const settings = await validateSettingsPatch(body.settings, rt, conv);
      if (conv.pendingSend || conv.nextTurns) throw new HttpError(409, '请先撤回排队消息');
      conv.settings = settings;
    }
    if (typeof body.leafId === 'string') {
      if (runs.isRunning(conv.id)) throw new HttpError(409, '回复进行中，暂时不能切换分支');
      if (!conv.messages.some((m) => m.id === body.leafId)) throw new HttpError(400, '分支不存在');
      conv.leafId = body.leafId;
    }
    if (typeof body.pinned === 'boolean') {
      if (body.pinned) {
        const pins = store.list().map((c) => c.pin).filter(Number.isFinite);
        if (!Number.isFinite(conv.pin)) conv.pin = pins.length ? Math.min(...pins) - 1 : 0;
        delete conv.archived;
      } else delete conv.pin;
    }
    if (typeof body.archived === 'boolean') {
      if (body.archived) { conv.archived = true; delete conv.pin; }
      else delete conv.archived;
    }
    if (body.projectId !== undefined) {
      if (body.projectId === null || body.projectId === '') delete conv.projectId;
      else {
        const p = projects.get(String(body.projectId));
        if (!p) throw new HttpError(400, '项目不存在');
        conv.projectId = p.id;
      }
      conv.taken = true; // the owner chose where it goes, so a scheduled run is listed there
    }
    if (Object.keys(body).some((k) => !['pinned', 'archived', 'projectId', 'compactHintClosed'].includes(k))) store.touch(conv);
    await store.saveNow(conv);
    events?.emit('conv', { action: 'upsert', conversation: summary(conv, runs) });
    return sendJson(res, 200, { conversation: summary(conv, runs), leafId: conv.leafId, ...(meterOf ? { contextMeter: meterOf(conv, conv.leafId) } : {}) });
  }

  async function listConversations(res, url) {
    return sendJson(res, 200, await filterConversations(store.list(), url.searchParams, runs, {
      search: (convs, q, want) => searchConversations(store, convs, q, { want, cancelled: () => res.destroyed }),
      foldRuns: foldRuns(), archivedProjects: new Set(projects.list().filter((p) => p.archived).map((p) => p.id)),
    }));
  }

  /** A message as the page gets it: files that were cleaned away say so. */
  const shown = (msg) => withMarks(msg, (id) => uploads.cleaned(id));

  async function handleConversation(req, res, url, method, conv, action, sub) {
    if (!action && method === 'GET') {
      let view;
      if (url.searchParams.get('view') === 'window') {
        // The window computes its own meter for the requested leaf. Its placeholders
        // only carry tree metadata, never files that need a cleanup mark.
        const opts = meterOf ? meterOf(conv, null, true) : null;
        try { view = conversationWindow(conv, url.searchParams, opts); }
        catch (err) { throw new HttpError(400, err.message); }
        view.messages = view.messages.map((m) => m.deferred ? m : shown(m));
      } else {
        view = { messages: conv.messages.map(shown), leafId: conv.leafId, tips: conv.tips || {},
          ...(meterOf ? { contextMeter: meterOf(conv, conv.leafId) } : {}) };
      }
      view.waitingSend = null;
      view.nextTurns = next.view(conv);
      view.autoCompactions = compactionHistory(conv);
      if (conv.pendingSend) {
        const { id, body, error } = conv.pendingSend;
        view.waitingSend = { id, text: body.translation?.original || body.text, attachments: body.attachments.map((key) => uploads.get(key)).filter(Boolean).map((f) => uploads.publicView(f)), error };
      }
      return sendConversationJson(req, res, {
        conversation: { ...summary(conv, runs), ...view, run: runs.publicState(conv.id), btw: conv.btw || [] },
      });
    }
    if (action === 'commands' && method === 'GET') {
      const commands = pathTo(conv, conv.leafId).flatMap((msg) => msg.parts
        .filter((p) => p.type === 'tool' && (p.name === 'Bash' || p.name === 'commandExecution'))
        .map((p) => ({ id: p.id, messageId: msg.id, command: p.summary || '', desc: p.summary,
          state: p.state, at: p.at || msg.createdAt, provider: msg.provider || conv.settings?.provider || 'claude',
          deferredDetail: Boolean(p.detail || p.output) })));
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
      return sendConversationJson(req, res, { message: shown(messageView(msg, { fullText: true })) });
    }
    if (!action && method === 'PATCH') return patchConversation(req, res, conv);
    if (action === 'regenerate' && method === 'POST') return regenerate(req, res, conv);
    if (action === 'status' && method === 'GET') return conversationStatus(res, conv);
    if (!action && method === 'DELETE') {
      if (conv.nextTurns) throw new HttpError(409, '请先撤回排队的问题');
      if (runs.isRunning(conv.id)) throw new HttpError(409, '请先停止正在进行的回复');
      for (const b of conv.btw || []) side.cancel(b.id);
      await shares.removeForConv(conv.id);
      if (conv.nextTurns || runs.isRunning(conv.id)) throw new HttpError(409, '对话正在回复或排队中');
      await store.delete(conv.id);
      events?.emit('conv', { action: 'delete', id: conv.id });
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'share') {
      const view = (s) => (s ? shares.summary(s) : null);
      if (method === 'GET') return sendJson(res, 200, { share: view(shares.forConv(conv.id)) });
      if (method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        try {
          return sendJson(res, 200, { share: view(await shares.upsert(conv, { expiresInHours: body?.expiresInHours })) });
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
    if (action === 'next-turns') return next.handle(req, res, conv, method, sub);
    if (action === 'followups' && !sub && method === 'POST') return steer.postFollowup(req, res, conv);
    if (action === 'followups' && sub && method === 'DELETE') return steer.deleteFollowup(res, conv, sub);
    if (action === 'steer' && method === 'POST') return steer.steerConversation(req, res, conv);
    if (action === 'btw' && !sub && method === 'POST') return steer.postSideQuestion(req, res, conv);
    if (action === 'btw' && (sub || method === 'DELETE')) return steer.sideQuestionApi(req, res, conv, sub, method);
    if (action === 'events' && method === 'GET') return streamEvents(req, res, conv, url);
    if (action === 'stop' && method === 'POST') {
      const body = await readBody(req);
      if (body.pendingId) {
        if (conv.pendingSend?.id !== body.pendingId) throw new HttpError(409, '消息已不在队列中');
        await queue.cancel(conv);
        return sendJson(res, 200, { ok: true });
      }
      if (body.steer) return steer.steerConversation(req, res, conv, body);
      checkReply(body.replyId, runs.active.get(conv.id)?.msg.id);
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

  async function fireScheduledTask(task) {
    const busy = (message) => Object.assign(new Error(message), { retry: true });
    const proj = task.projectId ? projects.get(task.projectId) : null;
    if (task.projectId && !proj) throw new Error('原工作空间已不存在，请重新选择');
    if (!room()) throw busy('同时进行的回复已达上限');
    const rt = providerOfTask(task);
    if (proj?.remote && !isAgent(rt) && !machines.get(proj.remote.machineId)) throw new Error('工作空间的远程电脑已移除');
    await remoteGate(proj, {}, isAgent(rt) ? rt : null);
    let runtime = rt && resolveRuntime(idOfRuntime(rt));
    // Secondary Claude account currently logged out: fall back to the active primary Claude account.
    if (!runtime && rt?.provider === 'claude' && !rt.machine && rt.account) {
      runtime = resolveRuntime('claude');
    }
    if (!runtime && isAgent(rt)) throw new Error('任务所用的外部智能体已移除，请在任务里重新选择');
    if (!runtime) throw new Error(rt?.machine ? `任务所用的电脑「${rt.machine}」已经不再接入 MambaBot` : `任务所用的 AI 服务（${rt?.provider || task.model}）在这台服务器上不可用`);
    await ensureRemote(runtime);
    // Read the binding after remote checks. Sidebar moves never migrate the CLI session directory.
    let conv = task.target === 'same' && task.conversationId ? store.get(task.conversationId) : null;
    if (conv && ((conv.projectId ?? null) !== (task.projectId ?? null) || cwdOf(conv) !== (proj?.dir || cfg.claudeCwd))) conv = null;
    if (conv && (runs.isRunning(conv.id) || conv.pendingSend || conv.nextTurns)) throw busy('目标对话正在回复或排队中');
    const body = { runtime: idOfRuntime(runtime), model: task.model || '', effort: task.effort || '' };
    let plan = null;
    let sel = null;
    if (conv) {
      const leaf = conv.messages.find((m) => m.id === conv.leafId);
      sel = selection(body, conv);
      plan = leaf?.role === 'assistant' ? turnPlan(conv, leaf.id, sel) : null;
      if (!plan?.ok) { conv = null; plan = null; }
    }
    const created = !conv;
    if (created) {
      const settings = { provider: runtime.provider, account: runtime.account, ...machineField(runtime) };
      sel = selection(body, { settings, messages: [], leafId: null }); // a service that cannot take replies leaves no empty chat
      conv = await store.create(settings);
      if (proj) Object.assign(conv, { projectId: proj.id, cwd: proj.dir });
    }
    const parentId = plan ? conv.leafId : null;
    const userMessage = {
      id: crypto.randomUUID(), role: 'user', parentId, createdAt: new Date().toISOString(), status: 'done',
      parts: [{ type: 'text', text: task.prompt }], attachments: [], scheduledTask: { id: task.id, name: task.name },
    };
    if (!conv.title) conv.title = makeTitle(`定时：${task.name}`);
    const { run } = await startTurn(conv, {
      appendUser: true, expectedLeaf: parentId, expectedProjectId: task.projectId ?? null,
      poolGuard: task.poolGuard,
      parentId, userMessage, content: task.prompt + chatNote(task.prompt, sel) + runNote(task.prompt, sel), sel, resume: plan ? plan.resume : null, carry: plan?.carry || null,
      permissionModeOverride: task.permissionMode || 'inherit', timeoutSec: task.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC, stallTimeoutSec: task.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC, scheduledTaskId: task.id, lead: task.failoverLead || null, record: task.onStarted,
    }).catch(async (err) => {
      if (created && !conv.messages.length && !conv.pendingSend) await store.delete(conv.id).catch(() => {});
      throw err;
    });
    await store.saveNow(conv);
    return { conversationId: conv.id, runId: run.id };
  }

  /** For a reply that outlived a restart: the computer it runs on. */
  const remoteOf = (conv, msg) => remoteRunFor(msg.requested, conv, conv.projectId ? projects.get(conv.projectId) : null);

  return { listConversations, createConversation, handleConversation, fireScheduledTask, remoteOf, answerAgain, queue, dispatch };
}
