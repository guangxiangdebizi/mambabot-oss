// HTTP routes for per-project config (instructions/pinned files/defaults), Git operations,
// and Turn-level workspace checkpoints & 1-click revert.
import { GitError, gitCommit, gitDiff, gitDiscard, gitStage, gitStatus, gitUnstage } from './project-git.js';
import { HttpError, readBody, sendJson } from './http.js';

export function createGitRoutes({ projects, projectConfig, checkpoints, turnFiles, runs, cwdOf }) {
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

  async function handleCheckpoints(req, res, method, conv, msgId, sub, path = null) {
    const wrap = async (fn) => {
      try { return sendJson(res, 200, await fn()); }
      catch (err) { throw new HttpError(err.status || 400, err.message); }
    };
    await turnFiles.settled(conv.id); // what the reply that just ended changed is still being written down
    if (!msgId && method === 'GET') {
      return sendJson(res, 200, {
        checkpoints: await checkpoints.overview(conv.id), keep: checkpoints.keepEntries,
        elsewhere: conv.messages.some((m) => m.role === 'assistant' && m.machine), // on another computer: nothing is kept of those
      });
    }
    if (!msgId && method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      // An id of its own: under that of a reply it would take the place of what the reply changed.
      const cp = await checkpoints.capture({ convId: conv.id, msgId: `manual-${Date.now().toString(36)}`, cwd: cwdOf(conv), label: body.label || '手动快照' })
        .catch((err) => { throw new HttpError(500, `没有拍成快照：${err.message}`); });
      if (!cp) throw new HttpError(409, '这个对话的文件夹不在了，没有拍成快照');
      return sendJson(res, 201, { checkpoint: cp });
    }
    if (msgId && !sub && method === 'GET') return wrap(async () => ({ checkpoint: await checkpoints.detail(conv.id, msgId) }));
    if (msgId && sub === 'diff' && method === 'GET') return wrap(() => checkpoints.diff(conv.id, msgId, path));
    if (msgId && sub === 'revert' && method === 'POST') {
      if (runs.isRunning(conv.id)) throw new HttpError(409, '回复进行中，请先停止再撤销');
      return wrap(() => checkpoints.revert(conv.id, msgId));
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  return { handleProject, handleCheckpoints };
}
