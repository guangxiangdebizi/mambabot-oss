// HTTP routes for the owner's prompt templates (/api/snippets): list, add, change, delete.
import { SnippetError, SnippetStore } from './snippets.js';
import { HttpError, readBody, sendJson } from './http.js';

export const SNIPPETS_PATH = /^\/api\/snippets(\/|$)/;

export async function createSnippetRoutes({ cfg }) {
  const store = await new SnippetStore(cfg.dataDir).load();

  async function api(req, res, url, method) {
    const m = url.pathname.match(/^\/api\/snippets(?:\/([\w-]+))?$/);
    if (!m) throw new HttpError(404, '接口不存在');
    const id = m[1] || null;
    try {
      if (!id && method === 'GET') return sendJson(res, 200, { snippets: store.list() });
      if (!id && method === 'POST') {
        const body = await readBody(req);
        const snippet = await store.create({ name: body?.name, text: body?.text });
        return sendJson(res, 201, { snippet, snippets: store.list() });
      }
      if (id && method === 'PUT') {
        const body = await readBody(req);
        const snippet = await store.update(id, { name: body?.name, text: body?.text });
        return sendJson(res, 200, { snippet, snippets: store.list() });
      }
      if (id && method === 'DELETE') {
        await store.remove(id);
        return sendJson(res, 200, { snippets: store.list() });
      }
      throw new HttpError(405, '不支持的请求方法');
    } catch (err) {
      if (err instanceof SnippetError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }

  return { store, api };
}
