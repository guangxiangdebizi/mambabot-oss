// HTTP routes for the unified Notification & Push Hub (/api/notifications*).
import { NotifyError } from './notify.js';
import { PushError } from './webpush.js';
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
      // This browser's Web Push subscription (「这台设备接收系统通知」).
      if (path === '/api/notifications/vapid-key' && method === 'GET') {
        return sendJson(res, 200, { publicKey: notifications.webPush.publicKey });
      }
      if (path === '/api/notifications/push-sub' && (method === 'POST' || method === 'DELETE')) {
        const body = await readBody(req);
        if (method === 'DELETE') return sendJson(res, 200, await notifications.webPush.unsubscribe(String(body?.endpoint || '')));
        return sendJson(res, 200, await notifications.webPush.subscribe(body?.subscription, { label: body?.label, replaces: body?.replaces }));
      }
      if (path === '/api/notifications/push-test' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, { result: await notifications.testDevice(String(body?.endpoint || '')) });
      }
      throw new HttpError(405, '不支持的请求方法');
    } catch (err) {
      if (err instanceof NotifyError || err instanceof PushError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }
  return { api };
}

export const NOTIFY_PATH = /^\/api\/notifications(\/|$)/;
