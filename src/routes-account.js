import { LoginLimiter, readAuthRecord, verifyPassword } from './auth.js';
import { PERMISSION_MODES } from './runner.js';
import { catalogKey, idOfRuntime, runtimeId } from './runtimes.js';
import { TOOL_NAME } from './remote-runtimes.js';
import { PRESET_META } from './ui-config.js';
import { COOKIE, HttpError, clientKey, readBody, sendJson } from './http.js';

export const UI_API_PATH = /^\/api\/(ui-config|capabilities|events|behavior|version|clis|failover)(\/|$)/;

export function createAccountRoutes({
  cfg, log, sessions, catalog, configured, gemini, geminiBrand = 'Antigravity',
  geminiService = () => gemini, visibleGeminiAccounts = () => [], activeGeminiAccount = () => null, geminiAccountById = () => null,
  codex, remoteSvcs, cookieFlags, ui, events, versionService = null, notifications = null, cliVersions = () => [], clis = null, failover = null,
  getPrefs, setPrefs, prefsView, provider, providerService, providerName,
  resolveRuntime, defaultRuntime, runtimeList, featuresOf,
  refreshClaudeAccountsLazy, visibleClaudeAccounts, activeAccount, accountById,
  accountService, accountServices, claudeAccountLabel, maxRunsCap, remoteImageModes,
}) {
  const limiter = new LoginLimiter();
  let loginsInFlight = 0;

  async function login(req, res) {
    const key = clientKey(req, cfg.trustProxy);
    const gate = limiter.check(key);
    if (!gate.allowed) {
      return sendJson(res, 429, { error: '尝试次数过多，请稍后再试', retryAfterSec: gate.retryAfterSec }, { 'Retry-After': String(gate.retryAfterSec) });
    }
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
    const token = await sessions.create({ ip: key, ua: req.headers['user-agent'] || '' });
    const maxAge = Math.floor(cfg.sessionTtlMs / 1000);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${token}; Max-Age=${maxAge}; ${cookieFlags}` });
  }

  async function logout(res, token) {
    await sessions.destroy(token);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Max-Age=0; ${cookieFlags}` });
  }

  async function updatePrefs(req, res) {
    const prefs = getPrefs();
    const body = await readBody(req);
    const next = { ...prefs };
    if (body.provider !== undefined && !(typeof body.runtime === 'string' && body.runtime)) next.remoteRuntime = null;
    if (typeof body.runtime === 'string' && body.runtime) {
      const rt = resolveRuntime(body.runtime);
      if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
      if (rt.machine) {
        const key = catalogKey(rt);
        if (body.model !== undefined) {
          const rawModel = String(body.model || '');
          const rawEffort = body.effort ? String(body.effort) : null;
          let m;
          try { m = catalog.validate(rawModel, rawEffort, key); } catch (err) { throw new HttpError(400, err.message); }
          next.providerModels = { ...(prefs.providerModels || {}), [key]: { model: m.value, effort: rawEffort || m.inferredEffort || null } };
          delete body.model;
        }
        if (prefs.remoteRuntime !== key) log.info(`新对话默认改为在「${remoteSvcs.nameOf(rt.machine)}」上运行 ${TOOL_NAME[rt.provider]}`);
        next.remoteRuntime = key;
      } else {
        next.remoteRuntime = null;
        body.provider = rt.provider;
        if (rt.provider === 'claude' && rt.account) body.claudeAccount = rt.account;
        if (rt.provider === 'gemini' && rt.account) body.geminiAccount = rt.account;
      }
    }
    if (body.geminiAccount !== undefined) {
      const target = geminiAccountById(body.geminiAccount);
      if (!target) throw new HttpError(400, '没有这个 Google 账号');
      if (next.geminiAccount !== target.id) log.info(`新对话默认 Google 账号改为「${target.name}」`);
      next.geminiAccount = target.id;
    }
    if (body.provider !== undefined && body.provider !== provider()) {
      if (!configured.includes(body.provider)) throw new HttpError(400, '没有配置这个 AI 服务');
      const targetService = providerService(body.provider);
      if (targetService) {
        const state = targetService.availability.state === 'ready' ? targetService.availability : await targetService.check();
        if (state.state !== 'ready') throw new HttpError(409, state.message);
        if (!targetService.models.length) await targetService.refresh();
      }
      const old = provider();
      next.providerModels = { ...(prefs.providerModels || {}), [old]: { model: prefs.model, effort: prefs.effort } };
      next.provider = body.provider;
      const saved = next.providerModels[body.provider];
      const choice = saved?.model ? catalog.find(saved.model, body.provider) : null;
      next.model = choice?.value || targetService?.defaultModel || 'default';
      const savedEff = saved?.effort || choice?.inferredEffort || null;
      next.effort = choice?.efforts.includes(savedEff) ? savedEff : (targetService?.defaultEffort || null);
    }
    if (body.model !== undefined) {
      const rawModel = String(body.model || '');
      const rawEffort = body.effort ? String(body.effort) : null;
      const effProv = next.provider || 'claude';
      const catKey = effProv === 'gemini' && next.geminiAccount ? `gemini:${next.geminiAccount}` : effProv;
      let m;
      try { m = catalog.validate(rawModel, rawEffort, catKey); } catch (err) { throw new HttpError(400, err.message); }
      next.model = m.value;
      next.effort = rawEffort || m.inferredEffort || null;
    }
    if (body.maxRuns !== undefined) {
      const n = Number(body.maxRuns);
      if (!Number.isInteger(n) || n < 1 || n > maxRunsCap) throw new HttpError(400, `并发数需要在 1–${maxRunsCap} 之间`);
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
    if (path === '/api/events' && method === 'GET') {
      const init = { ui: { uiConfig: ui.get(), ...ui.meta(), lifecycle: ui.lifecycle(), init: true, mutation: null } };
      if (versionService) init.version = { version: versionService.summary() };
      if (notifications) init.notify = { unread: notifications.unreadCount() };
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
    const gemSvc = geminiService(null);
    return sendJson(res, 200, {
      active: remote || provider(),
      providers: [
        { id: 'claude', name: 'Claude', email: claudeLabel, active: local('claude'), cli: clis?.forProvider('claude') || null },
        ...(cfg.geminiBin ? [{
          id: 'gemini', name: `${geminiBrand} · Google AI`, email: [gemSvc.email, gemSvc.plan].filter(Boolean).join(' · '),
          active: local('gemini'), availability: gemSvc.availability, cli: clis?.forProvider('gemini') || null,
          webUrl: `https://gemini.google.com/app${gemSvc.email ? `?authuser=${encodeURIComponent(gemSvc.email)}` : ''}`, webLabel: '打开 Gemini 网页',
        }] : []),
        ...(cfg.codexBin ? [{
          id: 'codex', name: 'Codex · ChatGPT', email: [codex.account?.email || cfg.codexEmail, codex.account?.plan].filter(Boolean).join(' · '),
          active: local('codex'), availability: codex.availability, webUrl: 'https://chatgpt.com/', webLabel: '打开 ChatGPT',
          cli: clis?.forProvider('codex') || null,
        }] : []),
        ...runtimeList().filter((r) => r.machine).map((r) => ({
          id: r.id, name: r.name, email: r.detail, active: r.id === remote, machine: r.machine,
          remote: { available: r.available, message: r.message }, cli: clis?.forProvider(r.id) || null,
        })),
      ],
    });
  }

  async function checkProvider(req, res, id) {
    const body = await readBody(req).catch(() => ({}));
    const force = Boolean(body?.force);
    if (id === 'gemini') {
      if (!cfg.geminiBin) throw new HttpError(400, '尚未配置 Gemini');
      return sendJson(res, 200, { availability: await geminiService(null).check({ force }) });
    }
    if (!cfg.codexBin) throw new HttpError(400, '尚未配置 Codex');
    return sendJson(res, 200, { availability: await codex.check({ force }) });
  }

  function geminiAccountsApi(res) {
    const active = activeGeminiAccount();
    return sendJson(res, 200, {
      accounts: visibleGeminiAccounts().map((a) => {
        const svc = geminiService(a.id);
        return { id: a.id, name: a.name, active: a === active, email: svc?.email || null, plan: svc?.plan || null };
      }),
    });
  }

  function claudeAccountsApi(res) {
    refreshClaudeAccountsLazy();
    const active = activeAccount();
    return sendJson(res, 200, {
      accounts: visibleClaudeAccounts().map((a) => ({
        id: a.id, name: a.name, active: a === active, sharedHistory: a.sharedHistory,
        email: accountServices.get(a.id)?.data?.account?.email || null,
        plan: accountServices.get(a.id)?.data?.account?.plan || null,
      })),
    });
  }

  async function accountApi(res, url) {
    const requested = url.searchParams.get('runtime');
    const rt = requested ? resolveRuntime(requested) : defaultRuntime();
    if (requested && !rt) throw new HttpError(400, '没有这个 AI 服务或账号');
    const force = url.searchParams.get('refresh') === '1';
    try {
      if (rt.machine) {
        const svc = remoteSvcs.service(catalogKey(rt));
        if (!svc) throw new Error('这台电脑没有接入');
        const { account: acct, version, usage, fetchedAt } = await svc.get({ force });
        return sendJson(res, 200, {
          account: acct, version, usage, fetchedAt, provider: rt.provider, runtime: idOfRuntime(rt),
          machine: rt.machine, machineName: remoteSvcs.nameOf(rt.machine),
        });
      }
      if (rt.provider === 'gemini') {
        const svc = geminiService(rt.account);
        return sendJson(res, 200, { ...(await svc.get({ force })), provider: 'gemini', geminiAccount: rt.account, runtime: runtimeId('gemini', rt.account) });
      }
      if (rt.provider === 'codex') return sendJson(res, 200, { ...(await codex.get({ force })), provider: 'codex', runtime: 'codex' });
      const { account: acct, version, usage, fetchedAt } = await accountService(rt.account).get({ force });
      return sendJson(res, 200, { account: acct, version, usage, fetchedAt, provider: 'claude', claudeAccount: rt.account, runtime: runtimeId('claude', rt.account) });
    } catch (err) {
      throw new HttpError(502, `读取账号信息失败：${err.message}`);
    }
  }

  async function commandsApi(res, url) {
    const rt = (url.searchParams.get('runtime') && resolveRuntime(url.searchParams.get('runtime'))) || defaultRuntime();
    if (!featuresOf(rt).commands) return sendJson(res, 200, { commands: [] });
    const account = rt.machine ? remoteSvcs.service(catalogKey(rt))?.account : accountService(rt.account);
    if (!account) return sendJson(res, 200, { commands: [] });
    if (!account.data) {
      try { await account.get(); } catch (err) { throw new HttpError(502, `读取指令列表失败：${err.message}`); }
    }
    return sendJson(res, 200, { commands: account.commands() });
  }

  return { login, logout, updatePrefs, uiApi, providersApi, checkProvider, claudeAccountsApi, geminiAccountsApi, accountApi, commandsApi };
}
