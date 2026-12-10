import { readFile } from 'node:fs/promises';

// Daily tasks (每日任务, 用户中心): the owner's day plan comes from a separate planner service, the
// same one their phone app uses: a small HTTP API with a bearer token that serves one plan per date
// (`GET /v1/day/<date>`: blocks with times, each with tasks) and records check-ins
// (`POST /v1/checkin`) and notes on a task (`POST /v1/comment`). MambaBot stores nothing itself, so
// the page, the phone and the planner's own supervisor always see the same day.
// Off unless AW_PLANNER_URL is set; the token is read from AW_PLANNER_TOKEN_FILE.

export const PLAN_STATUSES = ['todo', 'started', 'partial', 'done', 'skipped'];
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TASK_ID_RE = /^[\w.:-]{1,64}$/;

export class PlannerError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const pad = (n) => String(n).padStart(2, '0');

/** YYYY-MM-DD of a moment in this server's local time zone (TZ, Asia/Shanghai on the live host). */
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The server's clock, which the day plan follows: the page marks the block under way (正在进行)
 * from this, not from the browser's own time zone (a phone abroad, a laptop set to UTC).
 * `offsetMin` is the server's UTC offset now; `epochMs` lets the page correct its own clock.
 */
export function serverClock(d = new Date()) {
  let tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* no Intl */ }
  return {
    date: localDate(d), time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    offsetMin: -d.getTimezoneOffset(), tz, epochMs: d.getTime(),
  };
}

/** Tasks of a day plan, and how many are done (partial and skipped count as handled, not done). */
export function dayProgress(day) {
  let total = 0;
  let done = 0;
  for (const b of day?.blocks || []) {
    for (const t of b.tasks || []) {
      total += 1;
      if (t.status === 'done') done += 1;
    }
  }
  return { total, done };
}

export class PlannerClient {
  constructor({ url = '', tokenFile = '', timeoutMs = 8000 } = {}) {
    this.base = String(url || '').replace(/\/+$/, '');
    this.tokenFile = tokenFile;
    this.timeoutMs = timeoutMs;
    this.token = null;
  }

  get enabled() {
    return Boolean(this.base);
  }

  async readToken(force = false) {
    if (this.token !== null && !force) return this.token;
    if (!this.tokenFile) return (this.token = '');
    try {
      this.token = (await readFile(this.tokenFile, 'utf8')).trim();
    } catch (err) {
      throw new PlannerError(503, `读不到每日任务服务的令牌：${err.code || err.message}`);
    }
    return this.token;
  }

  async request(method, path, body, retried = false) {
    if (!this.enabled) throw new PlannerError(404, '没有配置每日任务服务（AW_PLANNER_URL）');
    const token = await this.readToken();
    let res;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new PlannerError(502, `连不上每日任务服务：${err.name === 'TimeoutError' ? '超时' : err.cause?.code || err.message}`);
    }
    // The token may have been rotated since it was read: read it again once.
    if (res.status === 401 && !retried && this.tokenFile) {
      await this.readToken(true);
      return this.request(method, path, body, true);
    }
    if (res.status === 404 && method === 'GET') return null;
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw new PlannerError(res.status === 400 ? 400 : 502, `每日任务服务返回 ${res.status}${data?.error ? `：${data.error}` : ''}`);
    return data;
  }

  /** The plan of one date with its check-ins merged in, or null when there is none. */
  day(date) {
    if (!DATE_RE.test(String(date))) throw new PlannerError(400, '日期格式应为 YYYY-MM-DD');
    return this.request('GET', `/v1/day/${date}`);
  }

  checkin({ date, taskId, status, note } = {}) {
    if (!DATE_RE.test(String(date))) throw new PlannerError(400, '日期格式应为 YYYY-MM-DD');
    if (!TASK_ID_RE.test(String(taskId || ''))) throw new PlannerError(400, '任务 id 无效');
    if (!PLAN_STATUSES.includes(status)) throw new PlannerError(400, '状态无效');
    const body = { date, taskId, status };
    if (typeof note === 'string' && note.trim()) body.note = note.trim().slice(0, 500);
    return this.request('POST', '/v1/checkin', body);
  }

  comment({ date, taskId, text } = {}) {
    if (!DATE_RE.test(String(date))) throw new PlannerError(400, '日期格式应为 YYYY-MM-DD');
    if (!TASK_ID_RE.test(String(taskId || ''))) throw new PlannerError(400, '任务 id 无效');
    const t = typeof text === 'string' ? text.trim() : '';
    if (!t) throw new PlannerError(400, '留言不能为空');
    if (t.length > 2000) throw new PlannerError(400, '留言最多 2000 个字');
    return this.request('POST', '/v1/comment', { date, taskId, text: t });
  }
}
