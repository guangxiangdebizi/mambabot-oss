// HTTP routes for Auth Sovereignty (password change, multi-device sessions),
// Declarative Permission Policy, Security Audit Log, and Portable Data Backup.
import { changePassword, readAuthRecord, verifyPassword } from './auth.js';
import { streamBackupArchive } from './backup.js';
import { tooMany } from './routes-login.js';
import { COOKIE, HttpError, clientKey, readBody, readCookie, sendJson } from './http.js';

export const SECURITY_PATH = /^\/api\/(auth|security)(\/|$)/;

export function createSecurityRoutes({ cfg, sessions, policy, audit, log, guard, twoFactor, deviceCookie }) {
  const account = (token) => ({ sessions: sessions.list(token), twoFactor: twoFactor.status(), weakKey: sessions.weakKey() });

  async function passwordChanged(res, body, token, ip) {
    await sessions.keyChanged();
    const revokedOthers = body.revokeOthers !== false ? await sessions.revokeOthers(token) : 0;
    await audit.record({ action: 'password_changed', summary: `修改登录密钥（并注销其他 ${revokedOthers} 个设备会话）`, ip });
    log.info(`登录密钥已修改，注销其他会话 ${revokedOthers} 个`);
    return sendJson(res, 200, { ok: true, revokedOthers }, { 'Set-Cookie': deviceCookie(await readAuthRecord(cfg.configDir)) });
  }

  async function api(req, res, url, method) {
    const path = url.pathname;
    const token = readCookie(req, COOKIE);
    const ip = clientKey(req, cfg.trustProxy);

    // A signed-in browser someone else got hold of must not become a place to guess the key:
    // what asks for it again shares one budget per session. Runs `work` only within that budget.
    const withKey = async (work) => {
      const gate = guard.attempt({ known: `session:${sessions.idOf(token)}` });
      if (!gate.allowed) return tooMany(res, gate);
      let right = null;
      try {
        const out = await work();
        right = true;
        return out;
      } catch (err) {
        if (err.wrongKey) right = false;
        throw err instanceof HttpError || !err.status ? err : new HttpError(err.status, err.message);
      } finally {
        gate.done(right);
      }
    };
    const checkKey = async (body) => {
      if (await verifyPassword(String(body.currentPassword || ''), await readAuthRecord(cfg.configDir))) return;
      throw Object.assign(new HttpError(403, '登录密钥不正确'), { wrongKey: true });
    };

    if (path === '/api/auth/2fa/begin' && method === 'POST') {
      const body = await readBody(req);
      return withKey(async () => {
        await checkKey(body);
        if (twoFactor.enabled) throw new HttpError(409, '两步验证已经开启');
        return sendJson(res, 200, twoFactor.begin(String(req.headers.host || '').split(':')[0]));
      });
    }

    if (path === '/api/auth/2fa/enable' && method === 'POST') {
      const recoveryCodes = await twoFactor.enable((await readBody(req)).code);
      if (recoveryCodes === null) throw new HttpError(409, '这次设置已过期，请重新开始');
      if (!recoveryCodes) throw new HttpError(400, '验证码不正确，检查手机时间是否准确');
      const revoked = await sessions.revokeOthers(token);
      await audit.record({ action: '2fa_enabled', summary: `开启两步验证（并注销其他 ${revoked} 个会话）`, ip });
      return sendJson(res, 200, { recoveryCodes, revoked, ...account(token) });
    }

    if (path === '/api/auth/2fa/disable' && method === 'POST') {
      const body = await readBody(req);
      return withKey(async () => {
        await checkKey(body);
        await twoFactor.disable();
        await audit.record({ action: '2fa_disabled', summary: '关闭两步验证', ip });
        return sendJson(res, 200, account(token));
      });
    }

    if (path === '/api/auth/password' && method === 'POST') {
      const body = await readBody(req);
      return withKey(async () => {
        await changePassword(cfg.configDir, String(body.currentPassword || ''), String(body.newPassword || ''));
        return passwordChanged(res, body, token, ip);
      });
    }

    if (path === '/api/auth/sessions' && method === 'GET') {
      return sendJson(res, 200, account(token));
    }

    if (path === '/api/auth/sessions/revoke-others' && method === 'POST') {
      const count = await sessions.revokeOthers(token);
      await audit.record({ action: 'sessions_revoked', summary: `注销除当前设备外的 ${count} 个会话`, ip });
      return sendJson(res, 200, { ok: true, revoked: count, ...account(token) });
    }

    const sm = path.match(/^\/api\/auth\/sessions\/([a-f0-9]{12})$/);
    if (sm && method === 'DELETE') {
      const ok = await sessions.revokeById(sm[1]);
      if (!ok) throw new HttpError(404, '会话不存在或已过期');
      await audit.record({ action: 'session_revoked', summary: `远程注销设备会话 ${sm[1]}`, ip });
      return sendJson(res, 200, { ok: true, ...account(token) });
    }

    if (path === '/api/security/policy') {
      if (method === 'GET') return sendJson(res, 200, { rules: policy.list() });
      if (method === 'PUT') {
        const body = await readBody(req);
        try {
          const rules = await policy.replace(body.rules || []);
          await audit.record({ action: 'policy_updated', summary: `更新工具权限规则（共 ${rules.length} 条）`, ip });
          return sendJson(res, 200, { rules });
        } catch (err) {
          throw new HttpError(err.status || 400, err.message);
        }
      }
    }

    if (path === '/api/security/audit' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit')) || 100;
      return sendJson(res, 200, { items: audit.list(limit) });
    }

    if (path === '/api/security/backup' && method === 'GET') {
      await audit.record({ action: 'backup_exported', summary: '导出 MambaBot 全量数据备份包 (.tar.gz)', ip });
      await streamBackupArchive(cfg.dataDir, res);
      return undefined;
    }

    throw new HttpError(405, '不支持的请求方法');
  }

  return { api };
}
