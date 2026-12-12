// The owner's prompt templates, kept in <dataDir>/snippets.json: a short name and a text that may
// hold {{selection}}, {{clipboard}} and {{date}} (filled in by the page when one is inserted, see
// public/snippet-fill.js). Inserted from the "/" menu (/p) and Cmd+K; edited in Settings; saved by
// the AI through the assistant-tasks MCP tools below.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

export const SNIPPET_NAME_MAX = 40;
export const SNIPPET_TEXT_MAX = 8000;
export const SNIPPETS_MAX = 200;

export class SnippetError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const key = (name) => String(name || '').trim().toLowerCase();

function cleanName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new SnippetError(400, '模板需要一个名字');
  if (name.length > SNIPPET_NAME_MAX) throw new SnippetError(400, `模板名字最多 ${SNIPPET_NAME_MAX} 个字`);
  return name;
}

function cleanText(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  if (!text.trim()) throw new SnippetError(400, '模板内容不能为空');
  if (text.length > SNIPPET_TEXT_MAX) throw new SnippetError(400, `模板内容最多 ${SNIPPET_TEXT_MAX} 个字`);
  return text;
}

const view = (s) => ({ id: s.id, name: s.name, text: s.text, createdAt: s.createdAt, updatedAt: s.updatedAt });

export class SnippetStore {
  constructor(dataDir) {
    this.file = join(dataDir, 'snippets.json');
    this.items = [];
    this.writing = Promise.resolve();
  }

  async load() {
    const raw = await readJson(this.file, null);
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.snippets) ? raw.snippets : [];
    this.items = [];
    for (const s of list) {
      try {
        if (typeof s?.id !== 'string' || this.byName(s.name)) continue;
        this.items.push({ id: s.id, name: cleanName(s.name), text: cleanText(s.text), createdAt: s.createdAt || null, updatedAt: s.updatedAt || s.createdAt || null });
      } catch { /* a damaged entry is dropped */ }
    }
    return this;
  }

  /** Newest first. */
  list() {
    return [...this.items].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).map(view);
  }

  get(id) {
    const s = this.items.find((x) => x.id === id);
    return s ? view(s) : null;
  }

  byName(name) {
    const k = key(name);
    return this.items.find((x) => key(x.name) === k) || null;
  }

  persist() {
    const snapshot = { version: 1, snippets: this.items.map(view) };
    this.writing = this.writing.then(() => writeJsonAtomic(this.file, snapshot));
    return this.writing;
  }

  async create({ name, text } = {}) {
    const n = cleanName(name);
    const t = cleanText(text);
    if (this.byName(n)) throw new SnippetError(409, `已经有叫「${n}」的模板了`);
    if (this.items.length >= SNIPPETS_MAX) throw new SnippetError(400, `模板最多 ${SNIPPETS_MAX} 个`);
    const now = new Date().toISOString();
    const s = { id: randomUUID(), name: n, text: t, createdAt: now, updatedAt: now };
    this.items.push(s);
    await this.persist();
    return view(s);
  }

  async update(id, patch = {}) {
    const s = this.items.find((x) => x.id === id);
    if (!s) throw new SnippetError(404, '模板不存在');
    const n = patch.name === undefined ? s.name : cleanName(patch.name);
    const t = patch.text === undefined ? s.text : cleanText(patch.text);
    const other = this.byName(n);
    if (other && other.id !== id) throw new SnippetError(409, `已经有叫「${n}」的模板了`);
    Object.assign(s, { name: n, text: t, updatedAt: new Date().toISOString() });
    await this.persist();
    return view(s);
  }

  async remove(id) {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) throw new SnippetError(404, '模板不存在');
    const [gone] = this.items.splice(i, 1);
    await this.persist();
    return view(gone);
  }

  /** Saves under `name`: a new template, or new text for the one of that name. */
  async save({ name, text } = {}) {
    const same = this.byName(cleanName(name));
    if (same) return { snippet: await this.update(same.id, { name, text }), created: false };
    return { snippet: await this.create({ name, text }), created: true };
  }
}

/* ---------------- assistant-tasks MCP tools ---------------- */

const PLACEHOLDER_DOC = '内容里可用 {{selection}}（插入时页面上选中的文字，没有选中则为输入框里已有的文字）、{{clipboard}}（剪贴板文字）、{{date}}（当天日期），插入时由网页替换。';

export const SNIPPET_TOOLS = [
  {
    name: 'list_prompt_templates',
    description: '列出所有者保存的常用 Prompt 模板（名字与内容）。所有者在输入框输入 /p 或按 Cmd/Ctrl+K 可以插入这些模板。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'save_prompt_template',
    description: `把一段文字存成所有者的常用 Prompt 模板（所有者说「把这段存成模板」时使用）。同名模板会被新内容替换。${PLACEHOLDER_DOC}`,
    inputSchema: {
      type: 'object',
      required: ['name', 'text'],
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: `简短的中文名字（最多 ${SNIPPET_NAME_MAX} 字），所有者输入 /p 加名字来查找` },
        text: { type: 'string', description: `模板原文（最多 ${SNIPPET_TEXT_MAX} 字）` },
      },
    },
  },
  {
    name: 'delete_prompt_template',
    description: '删除所有者的一个常用 Prompt 模板（按 id 或名字）。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: { type: 'string' }, name: { type: 'string' } },
    },
  },
];

export const SNIPPET_TOOL_NAMES = new Set(SNIPPET_TOOLS.map((t) => t.name));

/** Reading and saving a template run without an approval card; deleting one asks. */
export const SAFE_SNIPPET_TOOLS = ['list_prompt_templates', 'save_prompt_template'];

export function isSafeSnippetTool(toolName) {
  const s = String(toolName || '').trim();
  const m = s.match(/^mcp__assistant-tasks__([\w-]+)$/);
  return SAFE_SNIPPET_TOOLS.includes(m ? m[1] : s);
}

export async function snippetToolCall(store, name, args = {}) {
  switch (name) {
    case 'list_prompt_templates':
      return { templates: store.list().map(({ id, name: n, text }) => ({ id, name: n, text })), placeholders: PLACEHOLDER_DOC };
    case 'save_prompt_template': {
      const { snippet, created } = await store.save({ name: args.name, text: args.text });
      return { saved: { id: snippet.id, name: snippet.name }, created, howToUse: `在输入框输入 /p ${snippet.name} 或按 Cmd/Ctrl+K 搜索「${snippet.name}」即可插入` };
    }
    case 'delete_prompt_template': {
      const target = (args.id && store.get(String(args.id))) || (args.name && store.byName(String(args.name)));
      if (!target) throw new Error('没有这个模板');
      const gone = await store.remove(target.id);
      return { deleted: { id: gone.id, name: gone.name } };
    }
    default:
      throw new Error(`未知工具 ${name}`);
  }
}
