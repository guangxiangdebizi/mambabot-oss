// HTTP routes for Auth Sovereignty (password change, multi-device sessions),
// Declarative Permission Policy, Security Audit Log, and Portable Data Backup.
import { changePassword } from './auth.js';
import { streamBackupArchive } from './backup.js';
import { COOKIE, HttpError, clientKey, readBody, readCookie, sendJson } from './http.js';

export const SECURITY_PATH = /^\/api\/(auth|security)(\/|$)/;

export function createSecurityRoutes({ cfg, sessions, policy, audit, log }) {
  async function api(req, res, url, method) {
    const path = url.pathname;
    const token = readCookie(req, COOKIE);
    const ip = clientKey(req, cfg.trustProxy);

    if (path === '/api/auth/password' && method === 'POST') {
      const body = await readBody(req);
      try {
        await changePassword(cfg.configDir, String(body.currentPassword || ''), String(body.newPassword || ''));
      } catch (err) {
        throw new HttpError(err.status || 400, err.message);
      }
      let revokedOthers = 0;
      if (body.revokeOthers !== false) revokedOthers = await sessions.revokeOthers(token);
      await audit.record({ action: 'password_changed', summary: `修改登录密钥（并注销其他 ${revokedOthers} 个设备会话）`, ip });
      log.info(`登录密钥已修改，注销其他会话 ${revokedOthers} 个`);
      return sendJson(res, 200, { ok: true, revokedOthers });
    }

    if (path === '/api/auth/sessions' && method === 'GET') {
      return sendJson(res, 200, { sessions: sessions.list(token) });
    }

    if (path === '/api/auth/sessions/revoke-others' && method === 'POST') {
      const count = await sessions.revokeOthers(token);
      await audit.record({ action: 'sessions_revoked', summary: `注销除当前设备外的 ${count} 个会话`, ip });
      return sendJson(res, 200, { ok: true, revoked: count, sessions: sessions.list(token) });
    }

    const sm = path.match(/^\/api\/auth\/sessions\/([a-f0-9]{12})$/);
    if (sm && method === 'DELETE') {
      const ok = await sessions.revokeById(sm[1]);
      if (!ok) throw new HttpError(404, '会话不存在或已过期');
      await audit.record({ action: 'session_revoked', summary: `远程注销设备会话 ${sm[1]}`, ip });
      return sendJson(res, 200, { ok: true, sessions: sessions.list(token) });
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
