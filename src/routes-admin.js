// Instance administrators are deliberately a different invitation from a project membership.
// Redemption creates a fresh, named login on this instance only; no owner credential is shared.
import { randomUUID } from 'node:crypto';
import { readAuthRecord, verifyPassword } from './auth.js';
import { COOKIE, HttpError, clientKey, readBody, readCookie, sendJson } from './http.js';
import { tooMany } from './routes-login.js';
import { accessDeadline, SECRET_RE } from './team-store.js';

export function createAdminRoutes({ cfg, sessions, audit, notifications, cookieFlags, guard, twoFactor }) {
  const note = (req, action, summary) => audit.record({ action, summary, ip: clientKey(req, cfg.trustProxy) });

  async function manage(req, res, path, delegated) {
    if (delegated) throw new HttpError(403, '只有所有者能管理实例管理员');
    const answer = (extra = {}) => sendJson(res, 200, { admins: sessions.admins(), needCode: twoFactor.enabled, ...extra });
    if (path === '/api/administrators') {
      if (req.method === 'GET') return answer();
      if (req.method === 'POST') {
        const body = await readBody(req, 4096);
        const name = typeof body.name === 'string' && body.name.trim().replace(/\s+/g, ' ');
        if (!name || name.length > 40 || body.confirm !== 'instance-admin') throw new HttpError(400, '请填写称呼并确认授权范围');
        try { accessDeadline(body.accessUntil, Date.now()); } catch (err) { throw new HttpError(400, err.message); }
        if (!body.accessUntil || body.accessUntil > Date.now() + cfg.sessionTtlMs) throw new HttpError(400, '请设置不超过登录有效期的截止时间');
        const token = readCookie(req, COOKIE);
        const gate = guard.attempt({ known: `session:${sessions.idOf(token)}` });
        if (!gate.allowed) return tooMany(res, gate);
        let ok = false;
        try {
          ok = await verifyPassword(body.password, await readAuthRecord(cfg.configDir)) &&
            (!twoFactor.enabled || Boolean(await twoFactor.verify(body.code || '')));
        } finally { gate.done(ok); }
        if (!ok || !sessions.validate(token)) throw new HttpError(403, '所有者身份验证失败，请核对登录密钥和验证码');
        const link = await sessions.inviteAdmin({ id: randomUUID(), name, accessUntil: body.accessUntil });
        await note(req, 'admin_invited', `为 ${name} 生成实例管理员邀请`);
        return answer({ link: 'admin.' + link });
      }
    }
    const del = /^\/api\/administrators\/([a-f0-9-]{36})$/.exec(path);
    if (del && req.method === 'DELETE') {
      const grant = sessions.admins().find((x) => x.id === del[1]);
      if (!grant) throw new HttpError(404, '授权已结束');
      await sessions.revokeAdmin(grant.id);
      await note(req, 'admin_revoked', `撤销 ${grant.name} 的实例管理员权限`);
      return answer();
    }
    throw new HttpError(404, '操作不存在');
  }

  async function redeem(req, res, join, signedIn) {
    const { link } = await readBody(req, 4096);
    if (signedIn && join) throw new HttpError(409, '本浏览器已经登录，请在单独的浏览器窗口使用管理员邀请');
    const admin = typeof link === 'string' && SECRET_RE.test(link) && sessions.pendingAdmin(link, join);
    if (!admin) throw new HttpError(410, '管理员邀请已失效，请联系所有者');
    if (!join) return sendJson(res, 200, { name: admin.name, accessUntil: admin.accessUntil });
    const token = await sessions.create({ admin, ip: clientKey(req, cfg.trustProxy), ua: req.headers['user-agent'] });
    await note(req, 'admin_joined', `${admin.name} 以实例管理员身份登录`);
    notifications.dispatch({ kind: 'security', severity: 'high', title: '实例管理员登录', body: admin.name }).catch(() => {});
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=${token}; Max-Age=${Math.floor(cfg.sessionTtlMs / 1000)}; ${cookieFlags}` });
  }
  return { manage, redeem };
}
