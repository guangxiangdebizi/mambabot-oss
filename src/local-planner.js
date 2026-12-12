// Built-in local-first Daily Planner (<dataDir>/planner/YYYY-MM-DD.json) so out-of-the-box users
// without an external AW_PLANNER_URL get a complete, editable daily time-block planner + MCP tools.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { DATE_RE, PLAN_STATUSES, PlannerError } from './planner.js';

const HM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function emptyDay(date) {
  return { date, type: 'workday', headline: '', minimum: '', coach: '', blocks: [], updatedAt: new Date().toISOString() };
}

export class LocalPlanner {
  constructor(dataDir, { onChange = null } = {}) {
    this.dir = join(dataDir, 'planner');
    this.onChange = onChange;
    this.mode = 'local';
  }

  get enabled() { return true; }

  fileFor(date) {
    if (!DATE_RE.test(String(date || ''))) throw new PlannerError(400, '日期格式应为 YYYY-MM-DD');
    return join(this.dir, `${date}.json`);
  }

  async day(date) {
    const saved = await readJson(this.fileFor(date), null);
    return saved || null;
  }

  async saveDay(date, dayObj) {
    await ensurePrivateDir(this.dir);
    dayObj.updatedAt = new Date().toISOString();
    dayObj.blocks.sort((a, b) => String(a.start || '99:99').localeCompare(String(b.start || '99:99')));
    await writeJsonAtomic(this.fileFor(date), dayObj);
    this.onChange?.(date, dayObj);
    return dayObj;
  }

  async ensure(date) {
    return (await this.day(date)) || emptyDay(date);
  }

  async addBlock({ date, start = '09:00', end = '10:30', title = '', note = '', tasks = [] } = {}) {
    const d = await this.ensure(date);
    const cleanTitle = String(title || '').trim().slice(0, 100);
    if (!cleanTitle) throw new PlannerError(400, '时间块标题不能为空');
    const st = HM_RE.test(String(start)) ? String(start) : '09:00';
    const en = HM_RE.test(String(end)) ? String(end) : '';
    const block = {
      id: `blk-${randomUUID().slice(0, 8)}`,
      start: st,
      end: en,
      title: cleanTitle,
      note: String(note || '').trim().slice(0, 500),
      tasks: (Array.isArray(tasks) ? tasks : []).slice(0, 20).map((t) => ({
        id: `tsk-${randomUUID().slice(0, 8)}`,
        title: String(typeof t === 'string' ? t : t?.title || '').trim().slice(0, 200),
        status: 'todo',
        priority: t?.priority || '',
        estMin: Number(t?.estMin) || 0,
        comments: [],
      })).filter((t) => t.title),
    };
    d.blocks.push(block);
    return this.saveDay(date, d);
  }

  async deleteBlock({ date, blockId } = {}) {
    const d = await this.day(date);
    if (!d) throw new PlannerError(404, '该日期暂无安排');
    d.blocks = d.blocks.filter((b) => b.id !== blockId);
    return this.saveDay(date, d);
  }

  async addTask({ date, blockId = null, title = '', priority = '', estMin = 0, todoId = null } = {}) {
    const d = await this.ensure(date);
    const cleanTitle = String(title || '').trim().slice(0, 200);
    if (!cleanTitle) throw new PlannerError(400, '任务标题不能为空');
    let block = blockId ? d.blocks.find((b) => b.id === blockId) : d.blocks[0];
    if (!block) {
      block = { id: `blk-${randomUUID().slice(0, 8)}`, start: '09:00', end: '18:00', title: '今日安排', note: '', tasks: [] };
      d.blocks.push(block);
    }
    block.tasks ||= [];
    block.tasks.push({
      id: `tsk-${randomUUID().slice(0, 8)}`,
      title: cleanTitle,
      status: 'todo',
      priority: String(priority || '').slice(0, 8),
      estMin: Number(estMin) || 0,
      ...(todoId ? { todoId } : {}),
      comments: [],
    });
    return this.saveDay(date, d);
  }

  async checkin({ date, taskId, status, note } = {}) {
    if (!PLAN_STATUSES.includes(status)) throw new PlannerError(400, '状态无效');
    const d = await this.day(date);
    if (!d) throw new PlannerError(404, '该日期暂无安排');
    let hit = null;
    for (const b of d.blocks || []) {
      hit = (b.tasks || []).find((t) => t.id === taskId);
      if (hit) break;
    }
    if (!hit) throw new PlannerError(404, '任务不存在');
    hit.status = status;
    if (typeof note === 'string') hit.ownerNote = note.trim().slice(0, 500);
    return this.saveDay(date, d);
  }

  async comment({ date, taskId, text, from = 'owner' } = {}) {
    const t = String(text || '').trim().slice(0, 2000);
    if (!t) throw new PlannerError(400, '留言不能为空');
    const d = await this.day(date);
    if (!d) throw new PlannerError(404, '该日期暂无安排');
    let hit = null;
    for (const b of d.blocks || []) {
      hit = (b.tasks || []).find((x) => x.id === taskId);
      if (hit) break;
    }
    if (!hit) throw new PlannerError(404, '任务不存在');
    hit.comments ||= [];
    hit.comments.push({ from, at: new Date().toISOString(), text: t });
    return this.saveDay(date, d);
  }
}

/* ---------- MCP tools for Daily Planner (registered in assistant-tasks) ---------- */

export const PLANNER_TOOLS = [
  {
    name: 'get_daily_plan',
    description: '读取指定日期（默认今天 YYYY-MM-DD）的每日时间块计划与打卡状态。',
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD，默认今天' } }, additionalProperties: false },
  },
  {
    name: 'add_daily_block',
    description: '在内置本地每日计划中添加一个时间块（可选附带任务列表）。若连接的是外部只读规划服务则提示不支持。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string' }, start: { type: 'string', description: 'HH:MM' }, end: { type: 'string', description: 'HH:MM' },
        title: { type: 'string' }, note: { type: 'string' },
        tasks: { type: 'array', items: { type: 'string' } },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'checkin_daily_task',
    description: '更新某天某个每日任务的打卡状态（todo/started/partial/done/skipped）与备注。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string' }, taskId: { type: 'string' },
        status: { type: 'string', enum: PLAN_STATUSES }, note: { type: 'string' },
      },
      required: ['taskId', 'status'],
      additionalProperties: false,
    },
  },
];

export const PLANNER_TOOL_NAMES = new Set(PLANNER_TOOLS.map((t) => t.name));

export async function plannerToolCall(planner, localDateFn, name, args = {}) {
  const date = args.date || localDateFn();
  if (name === 'get_daily_plan') {
    const day = await planner.day(date);
    return { date, mode: planner.mode || 'remote', day };
  }
  if (name === 'add_daily_block') {
    if (typeof planner.addBlock !== 'function') throw new Error('当前使用外部每日计划服务，暂不支持直接新建时间块');
    const day = await planner.addBlock({ ...args, date });
    return { date, day };
  }
  if (name === 'checkin_daily_task') {
    const day = await planner.checkin({ ...args, date });
    return { date, day };
  }
  throw new Error(`未知计划工具：${name}`);
}
