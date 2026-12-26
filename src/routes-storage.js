// HTTP routes for the uploads page in the settings (/api/storage/uploads…, see upload-cleanup.js).
import { HttpError, readBody, sendJson } from './http.js';

export const STORAGE_PATH = /^\/api\/storage\/uploads(?:\/(chats|preview|clean|restore))?$/;

export function createStorageRoutes({ cleanup }) {
  const answers = {
    'GET ': (_body, url) => (url.searchParams.has('brief') ? cleanup.brief() : cleanup.overview({ look: !url.searchParams.has('known') })),
    'GET chats': async (_body, url) => ({ chats: await cleanup.chatsWith(Math.max(0, Number(url.searchParams.get('days')) || 0)) }),
    'POST preview': (body) => cleanup.preview(body),
    'POST clean': (body) => cleanup.clean(String(body.token || '')),
    'POST restore': (body) => cleanup.restore(String(body.at || '')),
  };
  async function api(req, res, url, method) {
    const answer = answers[`${method} ${STORAGE_PATH.exec(url.pathname)[1] || ''}`];
    if (!answer) throw new HttpError(405, '不支持的请求方法');
    try {
      return sendJson(res, 200, await answer(method === 'POST' ? await readBody(req) : null, url));
    } catch (err) {
      if (err.status) throw new HttpError(err.status, err.message);
      if (err.code === 'ENOSPC') throw new HttpError(507, '服务器磁盘已经写满，清理记录都存不下。请先腾出一点空间再试');
      throw err;
    }
  }
  return { api };
}
