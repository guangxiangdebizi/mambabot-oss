// HTTP routes for writable project filesystem operations & project-scoped search.
import { mkdirSafe, moveSafe, trashSafe, uploadToDirSafe, writeFileSafe } from './file-ops.js';
import { findProjectFiles, grepProjectFiles } from './file-search.js';
import { FileError } from './projects.js';
import { HttpError, readBody, sendJson } from './http.js';

const MAX_UPLOAD_BODY = 52 * 1024 * 1024;

async function readRawBuffer(req, maxBytes = MAX_UPLOAD_BODY) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new HttpError(413, '上传文件过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createFileOpsRoutes({ projects }) {
  const wrap = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof FileError) throw new HttpError(err.status, err.message);
      throw err;
    }
  };

  async function handle(req, res, url, method, key, action, sub) {
    if (action === 'search' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const mode = url.searchParams.get('mode') === 'grep' ? 'grep' : 'files';
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 60));
      return wrap(async () => sendJson(res, 200, mode === 'grep'
        ? await grepProjectFiles(projects, key, q, { limit })
        : await findProjectFiles(projects, key, q, { limit })));
    }
    if (action !== 'fs') throw new HttpError(404, '接口不存在');

    if (sub === 'file' && method === 'PUT') {
      const body = await readBody(req);
      return wrap(async () => sendJson(res, 200, {
        file: await writeFileSafe(projects, key, body.path, body.content, {
          expectedMtimeMs: body.expectedMtimeMs ?? null,
          createOnly: Boolean(body.createOnly),
        }),
      }));
    }
    if (sub === 'mkdir' && method === 'POST') {
      const body = await readBody(req);
      return wrap(async () => sendJson(res, 201, await mkdirSafe(projects, key, body.path)));
    }
    if (sub === 'move' && method === 'PATCH') {
      const body = await readBody(req);
      return wrap(async () => sendJson(res, 200, await moveSafe(projects, key, body.from, body.to)));
    }
    if (!sub && method === 'DELETE') {
      const target = url.searchParams.get('path') || '';
      return wrap(async () => sendJson(res, 200, await trashSafe(projects, key, target)));
    }
    if (sub === 'upload' && method === 'POST') {
      const dir = url.searchParams.get('dir') || '';
      const name = url.searchParams.get('name') || '';
      const buf = await readRawBuffer(req);
      return wrap(async () => sendJson(res, 201, { file: await uploadToDirSafe(projects, key, dir, name, buf) }));
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  return { handle };
}
