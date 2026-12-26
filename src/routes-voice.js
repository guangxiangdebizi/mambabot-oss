// POST /api/voice { upload }: what was said in a recording the page has uploaded (hearing.js).
// DELETE /api/voice/:upload drops one; POST and DELETE /api/voice/ready say that somebody has begun to
// speak, or has thought better of it; GET /api/voice is for the settings page.
import { HttpError, readBody, sendJson } from './http.js';
import { ID_RE } from './store.js';

export const VOICE_PATH = /^\/api\/voice(?:\/([\w-]+))?$/;

export function createVoiceRoutes({ hearing }) {
  return {
    async api(req, res, path, method) {
      const id = VOICE_PATH.exec(path)[1];
      if (!id && method === 'GET') return sendJson(res, 200, hearing.view());
      const ready = id === 'ready';
      if (method !== (id ? 'DELETE' : 'POST') && !(ready && method === 'POST')) throw new HttpError(405, '不支持的请求方法');
      const upload = id || (await readBody(req)).upload;
      if (!ready && !ID_RE.test(upload)) throw new HttpError(400, '缺少录音');
      try {
        if (ready) { await (method === 'POST' ? hearing.prepare() : hearing.release()); return sendJson(res, 200, {}); }
        if (!id) return sendJson(res, 200, { text: await hearing.write(upload) });
        await hearing.drop(id);
        return sendJson(res, 200, {});
      } catch (err) {
        throw err.status ? new HttpError(err.status, err.message) : err;
      }
    },
  };
}
