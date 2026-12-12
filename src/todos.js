import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

// Todo list (待办清单, 用户中心). An item has no date, deadline or reminder: it stays until it is
// done, and done is the only state it can change to (and back). Open items keep the owner's order
// (new ones go on top, dragging reorders them); done items are listed newest-done first.
// Stored in <data>/todos.json. Claude reaches the same list through the assistant-tasks MCP tools
// below, so "帮我记个待办" in any chat lands here, and the daily planner can read what is open.

export const MAX_TODOS = 1000;
const MAX_TEXT = 500;
const MAX_NOTE = 4000;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class TodoError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function text(value, max, label, required) {
  if (value === undefined || value === null) {
    if (required) throw new TodoError(400, `${label}不能为空`);
    return '';
  }
  if (typeof value !== 'string') throw new TodoError(400, `${label}必须是文字`);
  const s = value.replace(/\r\n?/g, '\n').trim();
  if (required && !s) throw new TodoError(400, `${label}不能为空`);
  if (s.length > max) throw new TodoError(400, `${label}最多 ${max} 个字`);
  return s;
}

const valid = (t) => t && ID_RE.test(t.id) && typeof t.text === 'string' && t.text;
const PRIORITIES = new Set(['low', 'normal', 'high']);
function cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map((x) => String(x || '').trim().slice(0, 24)).filter(Boolean))].slice(0, 8);
}

export class TodoStore {
  constructor(dataDir, { onChange = null } = {}) {
    this.path = join(dataDir, 'todos.json');
    this.onChange = onChange;
    this.items = [];
    this.saving = Promise.resolve();
  }

  async load() {
    const saved = await readJson(this.path, { items: [] });
    this.items = (Array.isArray(saved?.items) ? saved.items : []).filter(valid).map((t) => ({
      id: t.id, text: t.text, note: t.note || '', done: Boolean(t.done), by: t.by === 'claude' ? 'claude' : 'owner',
      createdAt: t.createdAt || new Date().toISOString(), doneAt: t.done ? t.doneAt || null : null,
      ...(PRIORITIES.has(t.priority) && t.priority !== 'normal' ? { priority: t.priority } : {}),
      ...(t.projectId ? { projectId: String(t.projectId) } : {}),
      ...(Array.isArray(t.tags) && t.tags.length ? { tags: cleanTags(t.tags) } : {}),
      ...(t.sourceConvId ? { sourceConvId: String(t.sourceConvId) } : {}),
      ...(Array.isArray(t.linkedConvIds) && t.linkedConvIds.length ? { linkedConvIds: [...new Set(t.linkedConvIds.map(String))].slice(0, 12) } : {}),
    }));
  }

  /** Saves are chained so two quick changes never write out of order. */
  save() {
    const items = this.items.map((t) => ({ ...t }));
    this.saving = this.saving.catch(() => {}).then(() => writeJsonAtomic(this.path, { items }));
    this.onChange?.(this.summary());
    return this.saving;
  }

  /** Open items in the owner's order, then done items, most recently done first. */
  list() {
    const open = this.items.filter((t) => !t.done);
    const done = this.items.filter((t) => t.done).sort((a, b) => String(b.doneAt || '').localeCompare(String(a.doneAt || '')));
    return [...open, ...done].map((t) => ({ ...t }));
  }

  summary() {
    const done = this.items.filter((t) => t.done).length;
    return { open: this.items.length - done, done };
  }

  find(id) {
    const t = this.items.find((x) => x.id === id);
    if (!t) throw new TodoError(404, '待办不存在');
    return t;
  }

  async add({ text: t, note, priority, projectId, tags, sourceConvId } = {}, by = 'owner') {
    if (this.items.length >= MAX_TODOS) throw new TodoError(400, `待办最多 ${MAX_TODOS} 条，先清掉一些已完成的`);
    const p = PRIORITIES.has(priority) && priority !== 'normal' ? priority : null;
    const cleanT = cleanTags(tags);
    const item = {
      id: randomUUID(), text: text(t, MAX_TEXT, '待办内容', true), note: text(note, MAX_NOTE, '备注', false),
      done: false, by: by === 'claude' ? 'claude' : 'owner', createdAt: new Date().toISOString(), doneAt: null,
      ...(p ? { priority: p } : {}),
      ...(projectId ? { projectId: String(projectId).slice(0, 64) } : {}),
      ...(cleanT.length ? { tags: cleanT } : {}),
      ...(sourceConvId ? { sourceConvId: String(sourceConvId).slice(0, 64) } : {}),
    };
    this.items.unshift(item);
    await this.save();
    return { ...item };
  }

  async update(id, patch = {}) {
    const t = this.find(String(id || ''));
    const next = { ...t };
    if (patch.text !== undefined) next.text = text(patch.text, MAX_TEXT, '待办内容', true);
    if (patch.note !== undefined) next.note = text(patch.note, MAX_NOTE, '备注', false);
    if (patch.priority !== undefined) {
      if (patch.priority === 'normal' || !patch.priority) delete next.priority;
      else if (PRIORITIES.has(patch.priority)) next.priority = patch.priority;
    }
    if (patch.projectId !== undefined) {
      if (patch.projectId) next.projectId = String(patch.projectId).slice(0, 64);
      else delete next.projectId;
    }
    if (patch.tags !== undefined) {
      const ct = cleanTags(patch.tags);
      if (ct.length) next.tags = ct; else delete next.tags;
    }
    if (patch.linkConvId) {
      const cid = String(patch.linkConvId).slice(0, 64);
      next.linkedConvIds = [...new Set([...(next.linkedConvIds || []), cid])].slice(-12);
    }
    if (patch.done !== undefined) {
      if (typeof patch.done !== 'boolean') throw new TodoError(400, 'done 必须是 true 或 false');
      if (patch.done !== t.done) {
        next.done = patch.done;
        next.doneAt = patch.done ? new Date().toISOString() : null;
      }
    }
    // A reopened item goes back on top of the open list, where the owner will see it.
    const i = this.items.indexOf(t);
    if (t.done && !next.done) {
      this.items.splice(i, 1);
      this.items.unshift(next);
    } else {
      this.items[i] = next;
    }
    await this.save();
    return { ...next };
  }

  async remove(id) {
    const t = this.find(String(id || ''));
    this.items = this.items.filter((x) => x !== t);
    await this.save();
    return { ...t };
  }

  /** New order of the open items (every open id exactly once); done items keep theirs. */
  async reorder(ids) {
    const open = this.items.filter((t) => !t.done);
    if (!Array.isArray(ids) || ids.length !== open.length || new Set(ids).size !== ids.length
      || !ids.every((id) => open.some((t) => t.id === id))) {
      throw new TodoError(409, '待办列表已变化，请刷新后再拖动');
    }
    const byId = new Map(open.map((t) => [t.id, t]));
    this.items = [...ids.map((id) => byId.get(id)), ...this.items.filter((t) => t.done)];
    await this.save();
  }

  async clearDone() {
    const before = this.items.length;
    this.items = this.items.filter((t) => !t.done);
    if (this.items.length !== before) await this.save();
    return before - this.items.length;
  }
}

/* ---------- MCP tools (served by the assistant-tasks server, see schedule.js) ---------- */

export const TODO_TOOLS = [
  {
    name: 'list_todos',
    description: '列出所有者的待办清单（工作台 › 待办）。待办没有日期和截止时间，只有“未完成/已完成”两种状态。返回未完成的（按所有者排的顺序）和最近完成的。',
    inputSchema: {
      type: 'object',
      properties: { includeDone: { type: 'boolean', description: '是否带上已完成的（默认只带最近 20 条）' } },
      additionalProperties: false,
    },
  },
  {
    name: 'add_todo',
    description: '往所有者的待办清单加一条（放在最上面）。只在所有者要求记待办、或明确同意时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '待办内容，一句话，最多 500 字' },
        note: { type: 'string', description: '可选：补充说明' },
        priority: { type: 'string', enum: ['low', 'normal', 'high'], description: '可选：优先级' },
        projectId: { type: 'string', description: '可选：关联项目 id' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选：标签' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_todo',
    description: '修改一条待办：标记完成/未完成（done），或改内容、备注（只传要改的字段）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' }, done: { type: 'boolean' }, text: { type: 'string' }, note: { type: 'string' },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] }, projectId: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_todo',
    description: '删除一条待办（不可恢复；完成了的请用 update_todo 标记完成，不要删）。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
];

export const TODO_TOOL_NAMES = new Set(TODO_TOOLS.map((t) => t.name));

const toolView = (t) => ({ id: t.id, text: t.text, note: t.note || undefined, done: t.done, doneAt: t.doneAt || undefined, by: t.by });

export async function todoToolCall(store, name, args = {}) {
  switch (name) {
    case 'list_todos': {
      const all = store.list();
      const open = all.filter((t) => !t.done).map(toolView);
      const done = all.filter((t) => t.done).slice(0, args.includeDone ? 200 : 20).map(toolView);
      return { open, recentlyDone: done, counts: store.summary() };
    }
    case 'add_todo': return { added: toolView(await store.add(args, 'claude')) };
    case 'update_todo': {
      const { id, ...rest } = args;
      return { updated: toolView(await store.update(id, rest)) };
    }
    case 'delete_todo': return { deleted: toolView(await store.remove(String(args.id || ''))) };
    default: throw new Error(`未知工具 ${name}`);
  }
}
