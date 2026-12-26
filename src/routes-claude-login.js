// HTTP surface for signing in again to a Claude account, here or on another computer (claude-login.js):
//   GET  /api/claude-login   { login }
//   POST /api/claude-login   { action: 'start', runtime } | { action: 'code', code } | { action: 'cancel' }
import { HttpError, readBody, sendJson } from './http.js';

export const CLAUDE_LOGIN_PATH = /^\/api\/claude-login$/;

/** @param accountOf  async (runtime id) => { email } of a Claude account that can be signed in from here, or null */
export function createClaudeLoginRoutes({ login, accountOf }) {
  return {
    async api(req, res, method) {
      if (method === 'GET') return sendJson(res, 200, { login: login.view() });
      if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
      const { action, runtime, code } = await readBody(req) || {};
      try {
        if (action === 'code') return sendJson(res, 200, { login: login.submitCode(code) });
        if (action === 'cancel') return sendJson(res, 200, { login: await login.cancel() });
        const account = action === 'start' && await accountOf(String(runtime || ''));
        if (!account) throw new Error('请选择要重新登录的 Claude 账号');
        return sendJson(res, 200, { login: login.start(runtime, account.email) });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
    },
  };
}
