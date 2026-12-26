import { PERMISSION_MODES } from './runner.js';
import { catalogKey, idOfRuntime, isAgent, runtimeId, setAlias } from './runtimes.js';
import { TOOL_NAME } from './remote-runtimes.js';
import { acpAdapter } from './acp-adapters.js';
import { acpDiagnosticsFor } from './acp-diagnostics.js';
import { PRESET_META } from './ui-config.js';
import { HttpError, readBody, sendJson } from './http.js';
import { resolveServiceTier } from './vendor-caps.js';
import { translatePrefs } from './translate.js';
import { titlePrefs } from './chat-titles.js';
import { voicePrefs } from './hearing.js';
import { isReplyLanguage } from './reply-language.js';

export const UI_API_PATH = /^\/api\/(ui-config|capabilities|events|behavior|version|clis|failover|chat-titles)(\/|$)/;

export function createAccountRoutes({
  cfg, log, catalog, configured, gemini, geminiBrand = 'Antigravity',
  geminiService = () => gemini, visibleGeminiAccounts = () => [], activeGeminiAccount = () => null, geminiAccountById = () => null,
  codex, codexService = () => codex, visibleCodexAccounts = () => [], activeCodexAccount = () => null, codexAccountById = () => null,
  remoteSvcs, planUsage, signInOf, ui, events, versionService = null, notifications = null, cliVersions = () => [], clis = null, failover = null, titles = null, buildId = null,
  getPrefs, setPrefs, shownPrefs, prefsView, provider, providerService, providerName,
  resolveRuntime, defaultRuntime, runtimeList, featuresOf,
  refreshClaudeAccountsLazy, visibleClaudeAccounts, activeAccount, accountById,
  accountService, accountServices, claudeAccountLabel, maxRunsCap, remoteImageModes,
}) {
  async function updatePrefs(req, res) {
    const body = await readBody(req);
    const prefs = getPrefs(); // after the body: another change may have been saved while it came in
    const next = { ...prefs };
    if (body.runtimeAlias !== undefined) {
      const { runtime, alias } = body.runtimeAlias || {};
      if (!resolveRuntime(runtime)) throw new HttpError(400, '没有这个 AI 服务或账号');
      try { next.runtimeAliases = setAlias(prefs.runtimeAliases, String(runtime), alias); } catch (err) { throw new HttpError(400, err.message); }
    }
    if (body.provider !== undefined && !(typeof body.runtime === 'string' && body.runtime)) next.remoteRuntime = null;
    if (typeof body.runtime === 'string' && body.runtime) {
      const rt = resolveRuntime(body.runtime);
      if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
      if (isAgent(rt)) throw new HttpError(400, '外部智能体不能设为新对话的默认服务');
      if (rt.machine) {
        const key = catalogKey(rt);
        if (body.model !== undefined || body.serviceTier !== undefined) {
          const prev = prefs.providerModels?.[key] || {};
          const rawModel = body.model !== undefined ? String(body.model || '') : (prev.model || catalog.modelsFor(key)[0]?.value || 'default');
          const rawEffort = body.effort !== undefined ? (body.effort ? String(body.effort) : null) : (prev.effort || null);
          const rawTier = body.serviceTier !== undefined ? (body.serviceTier ? String(body.serviceTier) : null) : null;
          let m;
          try { m = catalog.validate(rawModel, rawEffort, key, rawTier); } catch (err) { throw new HttpError(400, err.message); }
          const serviceTier = body.serviceTier !== undefined
            ? (rawTier ? resolveServiceTier(m, rawTier)?.id || null : null)
            : (prev.serviceTier ? resolveServiceTier(m, prev.serviceTier)?.id || null : null);
          next.providerModels = { ...(prefs.providerModels || {}), [key]: { model: m.value, effort: rawEffort || m.inferredEffort || null, ...(serviceTier ? { serviceTier } : {}) } };
          delete body.model;
          delete body.serviceTier;
        }
        if (prefs.remoteRuntime !== key) log.info(`新对话默认改为在「${remoteSvcs.nameOf(rt.machine)}」上运行 ${TOOL_NAME[rt.provider]}`);
        next.remoteRuntime = key;
      } else {
        next.remoteRuntime = null;
        body.provider = rt.provider;
        if (rt.provider === 'claude' && rt.account) body.claudeAccount = rt.account;
        if (rt.provider === 'gemini') body.geminiAccount = rt.account ?? '';
        if (rt.provider === 'codex') body.codexAccount = rt.account ?? '';
      }
    }
    if (body.geminiAccount !== undefined) {
      const target = geminiAccountById(body.geminiAccount);
      if (!target) throw new HttpError(400, '没有这个 Google 账号');
      if ((next.geminiAccount ?? null) !== target.id) log.info(`新对话默认 Google 账号改为「${target.name}」`);
      next.geminiAccount = target.id;
    }
    if (body.codexAccount !== undefined) {
      const target = codexAccountById(body.codexAccount);
      if (!target) throw new HttpError(400, '没有这个 Codex 空间或账号');
      const label = codexService(target.id)?.workspaceName || target.name;
      if ((next.codexAccount ?? null) !== target.id) log.info(`新对话默认 Codex 空间改为「${label}」`);
      next.codexAccount = target.id;
    }
    if (body.provider !== undefined && body.provider !== provider()) {
      if (!configured.includes(body.provider)) throw new HttpError(400, '没有配置这个 AI 服务');
      const targetKey = body.provider === 'gemini' && next.geminiAccount ? `gemini:${next.geminiAccount}`
        : body.provider === 'codex' && next.codexAccount ? `codex:${next.codexAccount}` : body.provider;
      const targetService = providerService(targetKey);
      if (targetService) {
        const state = targetService.availability.state === 'ready' ? targetService.availability : await targetService.check();
        if (state.state !== 'ready') throw new HttpError(409, state.message);
        if (!targetService.models.length) await targetService.refresh();
      }
      const old = provider();
      next.providerModels = { ...(prefs.providerModels || {}), [old]: { model: prefs.model, effort: prefs.effort, ...(prefs.serviceTier ? { serviceTier: prefs.serviceTier } : {}) } };
      next.provider = body.provider;
      const saved = next.providerModels[body.provider];
      const choice = saved?.model ? catalog.find(saved.model, targetKey) : null;
      next.model = choice?.value || targetService?.defaultModel || 'default';
      const activeInfo = choice || catalog.find(next.model, targetKey);
      const savedEff = saved?.effort || choice?.inferredEffort || null;
      next.effort = choice?.efforts.includes(savedEff) ? savedEff : (activeInfo?.defaultEffort || targetService?.defaultEffort || null);
      const restoredTier = saved?.serviceTier && choice ? resolveServiceTier(choice, saved.serviceTier)?.id || null : (choice?.defaultServiceTier || null);
      if (restoredTier) next.serviceTier = restoredTier; else delete next.serviceTier;
    }
    if (body.model !== undefined || body.serviceTier !== undefined) {
      const effProv = next.provider || 'claude';
      const catKey = effProv === 'gemini' && next.geminiAccount ? `gemini:${next.geminiAccount}`
        : effProv === 'codex' && next.codexAccount ? `codex:${next.codexAccount}` : effProv;
      const rawModel = body.model !== undefined ? String(body.model || '') : String(next.model || 'default');
      const rawEffort = body.effort !== undefined ? (body.effort ? String(body.effort) : null) : (body.model !== undefined ? null : (next.effort || null));
      const rawTier = body.serviceTier !== undefined ? (body.serviceTier ? String(body.serviceTier) : null) : null;
      let m;
      try { m = catalog.validate(rawModel, rawEffort, catKey, rawTier); } catch (err) { throw new HttpError(400, err.message); }
      next.model = m.value;
      next.effort = rawEffort || m.inferredEffort || null;
      const resolvedTier = body.serviceTier !== undefined
        ? (rawTier ? resolveServiceTier(m, rawTier)?.id || null : null)
        : (next.serviceTier ? resolveServiceTier(m, next.serviceTier)?.id || null : null);
      if (resolvedTier) next.serviceTier = resolvedTier; else delete next.serviceTier;
    }
    if (body.maxRuns !== undefined) {
      const n = Number(body.maxRuns);
      if (!Number.isSafeInteger(n) || n < 1 || typeof body.maxRuns === 'boolean') throw new HttpError(400, '并发数需要是正整数');
      if (maxRunsCap && n > maxRunsCap) throw new HttpError(400, `服务器限制为 ${maxRunsCap} 个回复`);
      next.maxRuns = n;
      log.info(`并发上限改为 ${n}`);
    }
    if (body.permissionMode !== undefined) {
      if (!PERMISSION_MODES.includes(body.permissionMode)) throw new HttpError(400, '不支持的权限模式');
      next.permissionMode = body.permissionMode;
      log.info(`权限模式改为 ${next.permissionMode}`);
    }
    if (body.remoteImages !== undefined) {
      if (!remoteImageModes.includes(body.remoteImages)) throw new HttpError(400, '不支持的外链图片设置');
      next.remoteImages = body.remoteImages;
    }
    if (body.translate !== undefined) {
      try { next.translate = translatePrefs(body.translate, prefs.translate, { resolveRuntime, catalog }); } catch (err) { throw new HttpError(400, err.message); }
    }
    if (body.autoTitle !== undefined) {
      try { next.autoTitle = titlePrefs(body.autoTitle, prefs.autoTitle, { resolveRuntime, catalog }); } catch (err) { throw new HttpError(400, err.message); }
    }
    if (body.voice !== undefined) {
      try { next.voice = voicePrefs(body.voice, prefs.voice, { resolveRuntime, catalog }); } catch (err) { throw new HttpError(400, err.message); }
    }
    if (body.replyLanguage !== undefined) {
      if (!isReplyLanguage(body.replyLanguage)) throw new HttpError(400, '不支持这个回复语言');
      next.replyLanguage = body.replyLanguage;
    }
    if (body.claudeAccount !== undefined) {
      const target = accountById(body.claudeAccount);
      if (!target) throw new HttpError(400, '没有这个 Claude 账号');
      if (next.claudeAccount !== target.id) log.info(`新对话默认 Claude 账号改为「${target.name}」`);
      next.claudeAccount = target.id;
    }
    if (next.provider !== prefs.provider) log.info(`新对话默认 AI 服务改为 ${providerName(next.provider || 'claude')}`);
    await setPrefs(next);
    return sendJson(res, 200, { prefs: prefsView() });
  }

  async function uiApi(req, res, path, method) {
    if (path === '/api/capabilities' && method === 'GET') return sendJson(res, 200, ui.capabilities());
    // 额度用完时自动换用 (failover.js), edited in Settings › AI 服务.
    if (path === '/api/failover' && failover) {
      if (method === 'GET') return sendJson(res, 200, { failover: failover.settings() });
      if (method === 'PUT') {
        const body = await readBody(req);
        try { return sendJson(res, 200, { failover: await failover.update(body) }); } catch (err) { throw err.status ? new HttpError(err.status, err.message) : err; }
      }
    }
    // AI 自动生成会话标题 (chat-titles.js): what its settings page shows beside prefs.autoTitle.
    if (path === '/api/chat-titles' && method === 'GET' && titles) return sendJson(res, 200, titles.view(runtimeList()));
    if (path === '/api/events' && method === 'GET') {
      const init = {
        ui: { uiConfig: ui.get(), ...ui.meta(), lifecycle: ui.lifecycle(), init: true, mutation: null },
        behavior: { insights: ui.behavior.insights() },
        prefs: { prefs: shownPrefs() },
        usage: { glances: planUsage.glances() },
      };
      if (versionService) init.version = { version: versionService.summary() };
      if (notifications) init.notify = { unread: notifications.unreadCount() };
      if (buildId) init.build = { id: await buildId() };
      events.subscribe(res, init);
      return undefined;
    }
    if (path === '/api/ui-config') {
      if (method === 'GET') return sendJson(res, 200, { uiConfig: ui.get(), ...ui.meta(), lifecycle: ui.lifecycle(), presets: Object.values(PRESET_META) });
      if (method === 'PUT') {
        const body = await readBody(req);
        const { _clientMutationId: clientMutationId = null, _reason: reason = '', _expectedRev: expectedRev, ...patch } = body && typeof body === 'object' ? body : {};
        return sendJson(res, 200, { uiConfig: await ui.update(patch, { actor: 'owner', reason, expectedRev, clientMutationId }), ...ui.meta(), lifecycle: ui.lifecycle() });
      }
    }
    if (path === '/api/ui-config/layout' && method === 'POST') {
      const body = await readBody(req);
      const { clientMutationId = null, ...params } = body && typeof body === 'object' ? body : {};
      const out = await ui.editLayout(params, { actor: 'owner', clientMutationId });
      return sendJson(res, 200, { ...out, lifecycle: ui.lifecycle() });
    }
    if (path === '/api/ui-config/undo' && method === 'POST') {
      const body = await readBody(req);
      const { clientMutationId = null, ...params } = body && typeof body === 'object' ? body : {};
      const out = await ui.undo(params, { actor: 'owner', clientMutationId });
      return sendJson(res, 200, { ...out, lifecycle: ui.lifecycle() });
    }
    if (path === '/api/ui-config/history' && method === 'GET') {
      return sendJson(res, 200, { ...ui.meta(), history: ui.history(30) });
    }
    if (path === '/api/ui-config/reset' && method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const { clientMutationId = null, ...params } = body && typeof body === 'object' ? body : {};
      const resReset = await ui.reset(params, { actor: 'owner', clientMutationId });
      const uiConfig = resReset?.uiConfig || resReset;
      return sendJson(res, 200, { uiConfig, ...ui.meta(), lifecycle: ui.lifecycle() });
    }
    if (path === '/api/ui-config/guidance/reset' && method === 'POST') {
      return sendJson(res, 200, { uiConfig: await ui.resetGuidance(), ...ui.meta(), lifecycle: ui.lifecycle() });
    }
    if (path === '/api/version/changelog' && method === 'GET' && versionService) {
      const entries = await versionService.readChangelog();
      return sendJson(res, 200, { version: versionService.summary(), entries, clis: clis ? clis.summary() : cliVersions() });
    }
    // AI CLIs kept current (cli-updater.js): their versions, and a check started by the owner.
    if (path === '/api/clis' && method === 'GET' && clis) return sendJson(res, 200, clis.view());
    if (path === '/api/clis/check' && method === 'POST' && clis) {
      clis.checkAll({ manual: true }).catch((err) => log.warn('CLI 更新检查失败', err.message));
      return sendJson(res, 202, clis.view());
    }
    if (path === '/api/version/check' && method === 'POST' && versionService) {
      const v = await versionService.check({ force: true });
      return sendJson(res, 200, { version: v });
    }
    if (path === '/api/version/ack' && method === 'POST' && versionService) {
      const body = await readBody(req);
      try {
        const v = await versionService.ack({
          ...(body.seenVersion !== undefined ? { seenVersion: body.seenVersion } : {}),
          ...(body.dismissVersion !== undefined ? { dismissVersion: body.dismissVersion } : {}),
        });
        return sendJson(res, 200, { version: v });
      } catch (err) {
        throw new HttpError(err.status || 400, err.message);
      }
    }
    if (path === '/api/behavior/events' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, { accepted: await ui.behavior.ingest(body.events || []), lifecycle: ui.lifecycle() });
    }
    if (path === '/api/behavior/insights' && method === 'GET') return sendJson(res, 200, ui.behavior.insights());
    if (path === '/api/behavior/ack' && method === 'POST') {
      await ui.behavior.acknowledge(await readBody(req));
      return sendJson(res, 200, ui.behavior.insights());
    }
    if (path === '/api/behavior' && method === 'DELETE') {
      await ui.behavior.clear();
      return sendJson(res, 200, ui.behavior.insights());
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  function providersApi(res) {
    refreshClaudeAccountsLazy();
    const def = defaultRuntime();
    const remote = def.machine ? idOfRuntime(def) : null;
    const local = (id) => !remote && provider() === id;
    const claudeLabel = claudeAccountLabel(null);
    const aggAvailability = (list, fallback) => {
      if (list.length <= 1) return fallback;
      const unavailable = list.filter((a) => !['ready', 'unknown'].includes(a.state)).length;
      const unknown = list.filter((a) => a.state === 'unknown').length;
      const summary = [unavailable && `${unavailable} 个账号不可用`, unknown && `${unknown} 个未检查`].filter(Boolean).join('，');
      return {
        state: unavailable ? (unavailable === list.length ? 'error' : 'partial') : (unknown ? 'unknown' : 'ready'),
        message: summary || `${list.length} 个账号均已通过检查`,
      };
    };
    const google = activeGeminiAccount();
    const gemSvc = geminiService(google?.id ?? null);
    const checks = cfg.geminiBin ? visibleGeminiAccounts().map((a) => geminiService(a.id).availability) : [];
    const availability = aggAvailability(checks, gemSvc.availability);
    const activeCodex = activeCodexAccount();
    const codexSvc = codexService(activeCodex?.id ?? null);
    const codexChecks = cfg.codexBin ? visibleCodexAccounts().map((a) => codexService(a.id).availability) : [];
    const codexAvailability = aggAvailability(codexChecks, codexSvc.availability);
    return sendJson(res, 200, {
      active: remote || provider(),
      providers: [
        { id: 'claude', name: 'Claude', email: claudeLabel, active: local('claude'), cli: clis?.forProvider('claude') || null },
        ...(cfg.geminiBin ? [{
          id: 'gemini', name: `${geminiBrand} · Google AI`, email: [gemSvc.email, gemSvc.plan].filter(Boolean).join(' · '),
          active: local('gemini'), availability, account: google?.id ?? '', multi: checks.length > 1, cli: clis?.forProvider('gemini') || null,
          webUrl: `https://gemini.google.com/app${gemSvc.email ? `?authuser=${encodeURIComponent(gemSvc.email)}` : ''}`, webLabel: '打开 Gemini 网页',
        }] : []),
        ...(cfg.codexBin ? [{
          id: 'codex', name: 'Codex · ' + (cfg.codexProvider || 'ChatGPT'),
          email: [codexSvc.workspaceName, codexSvc.email, codexSvc.plan].filter(Boolean).join(' · '),
          active: local('codex'), availability: codexAvailability, account: activeCodex?.id ?? '', multi: codexChecks.length > 1,
          ...(!cfg.codexProvider && { webUrl: 'https://chatgpt.com/', webLabel: '打开 ChatGPT' }),
          cli: clis?.forProvider('codex') || null,
        }] : []),
        ...configured.filter(acpAdapter).map((id) => ({
          id, name: providerName(id), active: local(id), availability: providerService(id).availability,
          email: 'ACP · 使用服务器上的官方 CLI', webUrl: acpAdapter(id).docs, webLabel: '官方文档',
        })),
        ...runtimeList().filter((r) => r.machine).map((r) => ({
          id: r.id, name: r.name, email: r.detail, active: r.id === remote, machine: r.machine,
          remote: { available: r.available, message: r.message }, cli: clis?.forProvider(r.id) || null,
        })),
      ],
    });
  }

  async function checkProvider(req, res, id) {
    const body = await readBody(req);
    const force = Boolean(body?.force);
    if (id === 'gemini') {
      if (!cfg.geminiBin) throw new HttpError(400, '尚未配置 Gemini');
      const target = body?.account === undefined ? activeGeminiAccount()
        : typeof body.account === 'string' && geminiAccountById(body.account);
      if (!target) throw new HttpError(400, '无效的 Google AI 账号');
      return sendJson(res, 200, { account: target.id ?? '', availability: await geminiService(target.id).check({ force }) });
    }
    if (acpAdapter(id) && configured.includes(id)) {
      return sendJson(res, 200, { availability: await providerService(id).check() });
    }
    if (id !== 'codex') throw new HttpError(404, '没有配置这个 AI 服务');
    if (!cfg.codexBin) throw new HttpError(400, '尚未配置 Codex');
    const target = body?.account === undefined ? activeCodexAccount()
      : typeof body.account === 'string' && codexAccountById(body.account);
    if (!target) throw new HttpError(400, '无效的 Codex 空间或账号');
    return sendJson(res, 200, { account: target.id ?? '', availability: await codexService(target.id).check({ force }) });
  }

  async function acpDiagnostics(req, res) {
    const slot = acpDiagnosticsFor(cfg);
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (body?.action === 'start') slot.start();
      else if (body?.action === 'cancel') slot.cancel();
      else throw new HttpError(400, '请选择开始诊断或取消');
    }
    return sendJson(res, 200, slot.view());
  }

  function claudeAccountsApi(res) {
    refreshClaudeAccountsLazy();
    const active = activeAccount();
    return sendJson(res, 200, {
      accounts: visibleClaudeAccounts().map((a) => ({
        id: a.id, name: getPrefs().runtimeAliases?.[runtimeId('claude', a.id)] || a.name, active: a === active, sharedHistory: a.sharedHistory,
        email: accountServices.get(a.id)?.data?.account?.email || null,
        plan: accountServices.get(a.id)?.data?.account?.plan || null,
      })),
    });
  }

  /**
   * Who is signed in and how much of the plan is used. What is known is shown at once; `usage.reading`
   * says that newer numbers are being read, and `wait=1` answers when they are there.
   */
  async function accountApi(res, url) {
    const requested = url.searchParams.get('runtime');
    const rt = requested ? resolveRuntime(requested) : defaultRuntime();
    if (requested && !rt) throw new HttpError(400, '没有这个 AI 服务或账号');
    const manual = url.searchParams.get('refresh') === '1';
    const id = idOfRuntime(rt);
    const where = {
      provider: rt.provider, runtime: id,
      ...(rt.machine ? { machine: rt.machine, machineName: remoteSvcs.nameOf(rt.machine) } : {}),
      ...(!rt.machine && ['claude', 'codex', 'gemini'].includes(rt.provider) ? { [`${rt.provider}Account`]: rt.account } : {}),
    };
    if (isAgent(rt)) return sendJson(res, 200, { account: null, version: null, usage: null, fetchedAt: null, ...where });
    try {
      const svc = rt.machine ? remoteSvcs.service(catalogKey(rt)) : rt.provider === 'claude' ? accountService(rt.account) : providerService(catalogKey(rt));
      if (!svc) throw new Error('这台电脑没有接入');
      if (!svc.readUsage) return sendJson(res, 200, { ...(await svc.get({ force: manual })), ...where });
      const known = planUsage.view(id);
      const read = planUsage.read(id, { trigger: manual ? 'manual' : 'page', manual });
      // Who is signed in is answered from what is known too; a change from outside shows the next time.
      const who = svc.get({ force: manual }).catch((err) => { if (!known?.at && !svc.info()) throw err; return svc.info(); });
      who.catch(() => {});
      if (manual || !known?.at || url.searchParams.get('wait') === '1') await read;
      const { account = null, version = null } = (manual ? null : svc.info()) || await who || {};
      const usage = planUsage.view(id);
      const signIn = rt.provider === 'claude' ? await signInOf(id) : null;
      return sendJson(res, 200, { account, version, usage, fetchedAt: usage?.at ?? null, ...(signIn ? { signIn } : {}), ...where });
    } catch (err) {
      throw new HttpError(502, `读取账号信息失败：${err.message}`);
    }
  }

  /** The list of services was opened on some page: numbers that are too old are read, and reach every page as events. */
  function lookAtUsage(res) {
    planUsage.look();
    return sendJson(res, 202, { glances: planUsage.glances() });
  }

  async function resetCredit(req, res) {
    const body = await readBody(req);
    const rt = typeof body?.runtime === 'string' && resolveRuntime(body.runtime);
    if (body?.confirm !== true || rt?.provider !== 'codex' || idOfRuntime(rt) !== body.runtime
      || typeof body.email !== 'string' || !/^[a-f0-9]{64}$/.test(body.ref || '')) throw new HttpError(400, '请重新确认目标账号和重置卡');
    const svc = rt.machine ? remoteSvcs.service(catalogKey(rt)) : codexService(rt.account);
    if (!svc?.resetCredit) throw new HttpError(409, '该运行环境不支持重置卡');
    try {
      const outcome = await svc.resetCredit(body);
      planUsage.expire(body.runtime);
      return sendJson(res, 200, { outcome, runtime: body.runtime });
    } catch {
      throw new HttpError(502, '无法核对重置状态，请刷新该账号额度后再确认');
    }
  }

  async function commandsApi(res, url) {
    const requested = url.searchParams.get('runtime');
    const rt = (requested && resolveRuntime(requested)) || defaultRuntime();
    if (!featuresOf(rt).commands) return sendJson(res, 200, { commands: [] });
    if (rt.machine) {
      const key = catalogKey(rt);
      const svc = remoteSvcs.service(key);
      if (!svc) return sendJson(res, 200, { commands: [] });
      const list = typeof svc.commands === 'function' ? svc.commands() : (svc.account?.commands?.() || []);
      const fetched = Boolean(svc.fetchedAt || svc.account?.data);
      if (!fetched && !svc.refreshing && !svc.probing && !svc.account?.probing) remoteSvcs.refresh(key).catch(() => {});
      return sendJson(res, 200, { commands: list, loading: Boolean(!list.length && (!fetched || svc.refreshing || svc.probing || svc.account?.probing)) });
    }
    if (rt.provider === 'claude') {
      const account = accountService(rt.account);
      if (!account) return sendJson(res, 200, { commands: [] });
      if (!account.data) {
        try { await account.get(); } catch (err) { throw new HttpError(502, `读取指令列表失败：${err.message}`); }
      }
      return sendJson(res, 200, { commands: account.commands() });
    }
    const svc = providerService(catalogKey(rt));
    if (!svc) return sendJson(res, 200, { commands: [] });
    let list = typeof svc.commands === 'function' ? svc.commands() : [];
    if (!list.length && !svc.fetchedAt && typeof svc.refresh === 'function') {
      const pending = svc.probing || svc.checking || svc.refresh();
      await Promise.race([Promise.resolve(pending).catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      list = typeof svc.commands === 'function' ? svc.commands() : [];
    }
    return sendJson(res, 200, { commands: list, loading: Boolean(!list.length && (svc.probing || svc.checking)) });
  }

  return { updatePrefs, uiApi, providersApi, checkProvider, acpDiagnostics, claudeAccountsApi, accountApi, lookAtUsage, resetCredit, commandsApi };
}
