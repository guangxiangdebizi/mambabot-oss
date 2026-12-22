// HTTP routes for per-project config (instructions/pinned files/defaults), Git operations,
// and Turn-level workspace checkpoints & 1-click revert.
import { GitError, gitCommit, gitDiff, gitDiscard, gitStage, gitStatus, gitUnstage } from './project-git.js';
import { HttpError, readBody, sendJson } from './http.js';

export function createGitRoutes({ projects, projectConfig, checkpoints, store, runs, cwdOf }) {
  async function handleProject(req, res, url, method, key, action, sub) {
    try {
      if (action === 'config') {
        if (key === 'default') throw new HttpError(400, '默认目录不支持项目专属配置');
        if (!projects.get(key)) throw new HttpError(404, '项目不存在');
        if (method === 'GET') return sendJson(res, 200, { config: await projectConfig.get(key) });
        if (method === 'PUT') {
          const patch = await readBody(req);
          const config = await projectConfig.update(key, patch).catch((err) => { throw err.status ? new HttpError(err.status, err.message) : err; });
          return sendJson(res, 200, { config });
        }
        throw new HttpError(405, '不支持的请求方法');
      }
      if (action === 'git') {
        const dir = projects.rootDir(key);
        if (sub === 'status' && method === 'GET') return sendJson(res, 200, await gitStatus(dir));
        if (sub === 'diff' && method === 'GET') {
          return sendJson(res, 200, await gitDiff(dir, {
            path: url.searchParams.get('path') || '',
            staged: url.searchParams.get('staged') === '1',
          }));
        }
        if (sub === 'stage' && method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 200, await gitStage(dir, body.all ? 'all' : body.paths));
        }
        if (sub === 'unstage' && method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 200, await gitUnstage(dir, body.all ? 'all' : body.paths));
        }
        if (sub === 'discard' && method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 200, await gitDiscard(dir, body.path));
        }
        if (sub === 'commit' && method === 'POST') {
          const body = await readBody(req);
          return sendJson(res, 200, await gitCommit(dir, body.message));
        }
        throw new HttpError(405, '不支持的请求方法');
      }
      throw new HttpError(404, '接口不存在');
    } catch (err) {
      if (err instanceof GitError) throw new HttpError(err.status, err.message);
      throw err;
    }
  }

  async function handleCheckpoints(req, res, method, conv, msgId, sub) {
    if (!msgId && method === 'GET') {
      return sendJson(res, 200, { checkpoints: await checkpoints.list(conv.id) });
    }
    if (!msgId && method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const id = String(body.msgId || conv.leafId || `manual-${Date.now()}`);
      const cp = await checkpoints.capture({ convId: conv.id, msgId: id, cwd: cwdOf(conv), label: body.label || '手动快照' });
      return sendJson(res, 201, { checkpoint: cp });
    }
    if (msgId && sub === 'diff' && method === 'GET') {
      try { return sendJson(res, 200, await checkpoints.diff(conv.id, msgId)); }
      catch (err) { throw new HttpError(err.status || 400, err.message); }
    }
    if (msgId && sub === 'revert' && method === 'POST') {
      if (runs.isRunning(conv.id)) throw new HttpError(409, '回复进行中，请先停止再回滚文件快照');
      try { return sendJson(res, 200, await checkpoints.revert(conv.id, msgId)); }
      catch (err) { throw new HttpError(err.status || 400, err.message); }
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  return { handleProject, handleCheckpoints };
}
