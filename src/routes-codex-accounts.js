// HTTP surface for the Codex accounts / ChatGPT Team workspaces on this host (codex-accounts.js):
//   GET  /api/codex-accounts          accounts (re-scanned from disk) + sign-in state
//   POST /api/codex-accounts/login    { action: 'start' | 'renew' | 'callback' | 'cancel', url?, account? }
//   POST /api/codex-accounts/remove   { account }  (managed non-primary profiles only)
import { HttpError, readBody, sendJson } from './http.js';

export function createCodexAccountRoutes({ cfg, rt, runs = null, side = null, onRemove = null }) {
  async function list(res) {
    await rt.rescanCodexProfiles().catch(() => {});
    const active = rt.activeCodexAccount();
    return sendJson(res, 200, {
      accounts: rt.visibleCodexAccounts().map((a) => {
        const svc = rt.codexService(a.id);
        return {
          id: a.id ?? '',
          name: rt.codexLabel(a),
          primary: Boolean(a.primary),
          managed: Boolean(a.managed),
          active: a === active,
          email: svc?.email || null,
          plan: svc?.plan || null,
          workspaceName: svc?.workspaceName || null,
          accountId: svc?.chatgptAccountId || null,
          availability: svc?.availability,
          canRenew: Boolean(!cfg.codexProvider && (svc?.chatgptAccountId || svc?.email)),
        };
      }),
      login: rt.codexLogin.view(),
    });
  }

  async function login(req, res) {
    if (!cfg.codexBin) throw new HttpError(400, '尚未配置 Codex');
    const body = await readBody(req);
    const flow = rt.codexLogin;
    try {
      if (body?.action === 'start') return sendJson(res, 200, { login: await flow.start() });
      if (body?.action === 'renew') {
        const target = typeof body.account === 'string' && rt.codexAccountById(body.account);
        const service = target && rt.codexService(target.id);
        if (!service || (!service.chatgptAccountId && !service.email)) throw new Error('找不到原空间身份，无法重新授权');
        return sendJson(res, 200, {
          login: await flow.start({ service, dir: target.dir, accountId: service.chatgptAccountId, email: service.email }),
        });
      }
      if (body?.action === 'callback') {
        return sendJson(res, 200, { login: await flow.submitCallback(body.url) });
      }
      if (body?.action === 'cancel') return sendJson(res, 200, { login: await flow.cancel() });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    throw new HttpError(400, '请选择开始登录、提交回调网址或取消');
  }

  async function remove(req, res) {
    if (!cfg.codexBin) throw new HttpError(400, '尚未配置 Codex');
    const body = await readBody(req);
    const id = typeof body?.account === 'string' ? body.account : '';
    const target = id && rt.codexAccountById(id);
    if (!target || target.primary || !target.managed) throw new HttpError(400, '只能移除网页添加的 Codex 空间');
    const busy = runs && [...runs.active.values()].some((r) => !r.remote && r.msg?.provider === 'codex' && (r.msg?.account || null) === target.id);
    if (rt.codexLogin.target?.dir === target.dir) throw new HttpError(409, '请先完成或取消此空间的重新登录');
    if (busy || (side && [...side.active.values()].some((r) => r.codexHome === target.dir))) throw new HttpError(409, '这个 Codex 空间正在回复中，请等回复结束后再移除');
    if (!await rt.removeCodexProfile(target.id)) throw new HttpError(409, '空间正在使用中，请稍后再试');
    if (onRemove) await onRemove(target.id);
    return list(res);
  }

  /** True when the request was one of these routes. */
  return async function handle(req, res, path, method) {
    if (path === '/api/codex-accounts' && method === 'GET') { await list(res); return true; }
    if (path === '/api/codex-accounts/login' && method === 'POST') { await login(req, res); return true; }
    if (path === '/api/codex-accounts/remove' && method === 'POST') { await remove(req, res); return true; }
    return false;
  };
}
