// HTTP routes for the unified Notification & Push Hub (/api/notifications*).
import { NotifyError } from './notify.js';
import { HttpError, readBody, sendJson } from './http.js';

export function createNotifyRoutes({ notifications }) {
  async function api(req, res, url, method) {
    const path = url.pathname;
    try {
      if (path === '/api/notifications' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 50;
        return sendJson(res, 200, notifications.list(limit));
      }
      if (path === '/api/notifications' && method === 'DELETE') {
        return sendJson(res, 200, await notifications.clear());
      }
      if (path === '/api/notifications/read' && method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        return sendJson(res, 200, await notifications.markRead(body?.id || 'all'));
      }
      if (path === '/api/notifications/config') {
        if (method === 'GET') return sendJson(res, 200, { config: notifications.publicConfig() });
        if (method === 'PUT') return sendJson(res, 200, { config: await notifications.updateConfig(await readBody(req)) });
      }
      if (path === '/api/notifications/test' && method === 'POST') {
        const body = await readBody(req);
        const result = await notifications.testChannel(String(body?.channelId || ''));
        return sendJson(res, 200, { result });
      }
      throw new HttpError(405, '不支持的请求方法');
    } catch (err) {
      if (err instanceof NotifyError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }
  return { api };
}

export const NOTIFY_PATH = /^\/api\/notifications(\/|$)/;
