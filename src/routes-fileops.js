// HTTP routes for writable project filesystem operations & project-scoped search, and the same
// operations on a writable folder of a remote machine (/api/machines/:id/fs…, `root` names it).
import {
  MAX_EDIT_BYTES, makeDir, mkdirSafe, moveItem, moveSafe, saveText, trashItem, trashSafe, uploadInto, uploadToDirSafe, writeFileSafe,
} from './file-ops.js';
import { findProjectFiles, grepProjectFiles } from './file-search.js';
import { FileError } from './projects.js';
import { HttpError, readBody, sendJson } from './http.js';

const MAX_UPLOAD_BODY = 52 * 1024 * 1024;
// A saved file travels as JSON text, escaped: room for the largest file the editor takes.
const MAX_SAVE_BODY = MAX_EDIT_BYTES * 3 + 64 * 1024;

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

export function createFileOpsRoutes({ projects, machines }) {
  const wrap = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof FileError) throw new HttpError(err.status, err.message, err.gone ? { gone: true } : undefined);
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
      const body = await readBody(req, MAX_SAVE_BODY);
      return wrap(async () => sendJson(res, 200, {
        file: await writeFileSafe(projects, key, body.path, body.content, {
          expectedRevision: body.expectedRevision, expectedMtimeMs: body.expectedMtimeMs ?? null,
          expectedSize: body.expectedSize ?? null,
          createOnly: Boolean(body.createOnly),
          format: body.format,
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

  /** /api/machines/:id/fs[/sub]: the same operations on a folder of a writable remote machine. */
  async function machine(req, res, url, method, id, sub) {
    const on = (root, fn) => wrap(() => machines.write(id, root || '', fn));
    if (sub === 'file' && method === 'PUT') {
      const body = await readBody(req, MAX_SAVE_BODY);
      return sendJson(res, 200, {
        file: await on(body.root, (b) => saveText(b, body.path, body.content, {
          expectedRevision: body.expectedRevision, expectedMtimeMs: body.expectedMtimeMs ?? null, expectedSize: body.expectedSize ?? null, createOnly: Boolean(body.createOnly), format: body.format,
        })),
      });
    }
    if (sub === 'mkdir' && method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 201, await on(body.root, (b) => makeDir(b, body.path)));
    }
    if (sub === 'move' && method === 'PATCH') {
      const body = await readBody(req);
      return sendJson(res, 200, await on(body.root, (b) => moveItem(b, body.from, body.to)));
    }
    const root = url.searchParams.get('root') || '';
    if (!sub && method === 'DELETE') return sendJson(res, 200, await on(root, (b) => trashItem(b, url.searchParams.get('path') || '')));
    if (sub === 'upload' && method === 'POST') {
      const buf = await readRawBuffer(req);
      const file = await on(root, (b) => uploadInto(b, url.searchParams.get('dir') || '', url.searchParams.get('name') || '', buf));
      return sendJson(res, 201, { file });
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  return { handle, machine };
}
