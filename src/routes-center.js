import { TodoError, TodoStore } from './todos.js';
import { PlannerClient, PlannerError, dayProgress, localDate, serverClock } from './planner.js';
import { HttpError, readBody, sendJson } from './http.js';

// User center (用户中心) routes: the todo list, the daily tasks of the owner's planner and the
// device monitor. Everything the sidebar's single 用户中心 entry opens that has a server side.

const asHttp = (err) => {
  if (err instanceof TodoError || err instanceof PlannerError) return new HttpError(err.status, err.message);
  return err;
};

export async function createCenterRoutes({ cfg, log, monitor, remoteHosts, linkStats, getMemorySummary = null }) {
  const todos = new TodoStore(cfg.dataDir);
  await todos.load();
  const planner = new PlannerClient({ url: cfg.plannerUrl, tokenFile: cfg.plannerTokenFile });
  if (planner.enabled) log.info(`每日任务：${planner.base}`);

  const todosPayload = () => ({ todos: todos.list(), counts: todos.summary() });

  /**
   * Devices online, for the 设备监控 entry's status dot. Only the last scan's picture: reading it
   * does not start a scan (that is GET /api/monitor, which marks the panel as open).
   */
  async function monitorSummary() {
    if (!monitor?.snapshot) return null;
    try {
      const snap = await monitor.snapshot();
      if (!snap?.enabled) return { enabled: false };
      const list = Array.isArray(snap.machines) ? snap.machines : [];
      const known = list.filter((m) => m.online === true || m.online === false);
      return { enabled: true, total: list.length, scanned: known.length, online: known.filter((m) => m.online).length };
    } catch {
      return null;
    }
  }

  /** The sidebar entry's one-line summary; the day plan is best effort. */
  async function summary(res) {
    const out = { todos: todos.summary(), daily: null, now: serverClock(), monitor: await monitorSummary(), memory: getMemorySummary?.() || null };
    if (planner.enabled) {
      const date = localDate();
      try {
        const day = await planner.day(date);
        out.daily = { date, planned: Boolean(day), ...dayProgress(day) };
      } catch (err) {
        out.daily = { date, error: err.message };
      }
    }
    return sendJson(res, 200, out);
  }

  async function todosApi(req, res, path, method) {
    if (path === '/api/todos') {
      if (method === 'GET') return sendJson(res, 200, todosPayload());
      if (method === 'POST') {
        const todo = await todos.add(await readBody(req), 'owner');
        return sendJson(res, 201, { todo, ...todosPayload() });
      }
    }
    if (path === '/api/todos/order' && method === 'PUT') {
      await todos.reorder((await readBody(req)).ids);
      return sendJson(res, 200, todosPayload());
    }
    if (path === '/api/todos/clear-done' && method === 'POST') {
      const removed = await todos.clearDone();
      return sendJson(res, 200, { removed, ...todosPayload() });
    }
    const m = path.match(/^\/api\/todos\/([0-9a-f-]{36})$/);
    if (!m) throw new HttpError(404, '接口不存在');
    if (method === 'PATCH') {
      const todo = await todos.update(m[1], await readBody(req));
      return sendJson(res, 200, { todo, ...todosPayload() });
    }
    if (method === 'DELETE') {
      await todos.remove(m[1]);
      return sendJson(res, 200, todosPayload());
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  async function dailyApi(req, res, url, method) {
    const path = url.pathname;
    const today = localDate();
    if (path === '/api/daily' && method === 'GET') {
      if (!planner.enabled) return sendJson(res, 200, { enabled: false, today, now: serverClock() });
      const date = url.searchParams.get('date') || today;
      const day = await planner.day(date);
      return sendJson(res, 200, { enabled: true, today, date, day, now: serverClock() });
    }
    if ((path === '/api/daily/checkin' || path === '/api/daily/comment') && method === 'POST') {
      const body = await readBody(req);
      const day = path.endsWith('checkin') ? await planner.checkin(body) : await planner.comment(body);
      return sendJson(res, 200, { enabled: true, today, date: body.date, day, now: serverClock() });
    }
    throw new HttpError(404, '接口不存在');
  }

  async function monitorApi(req, res, path, method) {
    const snapshot = async () => ({ ...(await monitor.snapshot()), remoteHosts: remoteHosts.list(), link: linkStats.view() });
    if (path === '/api/monitor' && method === 'GET') {
      monitor.touch();
      return sendJson(res, 200, await snapshot());
    }
    if (path === '/api/monitor/hidden' && method === 'POST') {
      const body = await readBody(req);
      if (typeof body.id !== 'string' || typeof body.hidden !== 'boolean') throw new HttpError(400, '参数错误');
      try { await monitor.setHidden(body.id, body.hidden); } catch (err) { throw new HttpError(err.status || 400, err.message); }
      return sendJson(res, 200, await snapshot());
    }
    if (path === '/api/monitor/refresh' && method === 'POST') {
      const started = await monitor.refresh();
      return sendJson(res, 200, { started, ...(await snapshot()) });
    }
    throw new HttpError(404, '接口不存在');
  }

  /** Routes under /api/center, /api/todos, /api/daily and /api/monitor. */
  async function api(req, res, url, method) {
    const path = url.pathname;
    try {
      if (path === '/api/center' && method === 'GET') return await summary(res);
      if (path.startsWith('/api/todos')) return await todosApi(req, res, path, method);
      if (path.startsWith('/api/daily')) return await dailyApi(req, res, url, method);
      if (path.startsWith('/api/monitor')) return await monitorApi(req, res, path, method);
    } catch (err) {
      throw asHttp(err);
    }
    throw new HttpError(404, '接口不存在');
  }

  return { api, todos, planner };
}

export const CENTER_PATH = /^\/api\/(center|todos|daily|monitor)(\/|$)/;
