// Configurable AI handoff document templates & workspace handoff file discovery (OSS #29).
// Keeps template/dir settings out of ui-config.json so long Markdown templates never bloat
// SSE UI sync payloads or the 30-step layout undo history.
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { secretParts, within } from './hostfiles.js';
import { DEFAULT_ROOT, FileError } from './projects.js';

export const DEFAULT_HANDOFF_DIR = 'docs/handoffs';
export const MAX_TEMPLATE_CHARS = 8000;
export const MAX_DIR_CHARS = 120;
const MAX_DOCS_LIST = 20;

export const DEFAULT_HANDOFF_TEMPLATE = [
  '# 交接文档：{{topic}}',
  '',
  '- 日期：{{date}}',
  '- 原对话：{{conversation}}',
  '',
  '## 1. 目标',
  '说明本次任务的核心目标、范围与验收标准。',
  '',
  '## 2. 已完成',
  '列出已经完成并核实的工作与产出（附关键结论或真实数据）。',
  '',
  '## 3. 当前状态',
  '说明当前代码分支、运行环境、服务状态与待续进度。',
  '',
  '## 4. 下一步',
  '按优先级列出接手后最先要做的具体动作。',
  '',
  '## 5. 踩过的坑与注意事项',
  '记录已排查的弯路、约束红线、不可破坏的边界。',
  '',
  '## 6. 关键文件与路径',
  '列出接手方需要优先查看的源码、配置、日志或产物路径。',
  '',
  '## 7. 还没定的问题',
  '列出尚未拍板或等待确认的分歧与待定事项。',
].join('\n');

export class HandoffDocError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function normalizeHandoffDir(raw, { strict = false } = {}) {
  const cleaned = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!cleaned) {
    if (strict) throw new HandoffDocError(400, '交接文档存放目录不能为空');
    return DEFAULT_HANDOFF_DIR;
  }
  if (cleaned.length > MAX_DIR_CHARS) {
    if (strict) throw new HandoffDocError(400, `存放目录长度不能超过 ${MAX_DIR_CHARS} 个字符`);
    return DEFAULT_HANDOFF_DIR;
  }
  if (cleaned.startsWith('/') || cleaned.startsWith('~') || /^[A-Za-z]:/.test(cleaned) || /[\0\r\n]/.test(cleaned)) {
    if (strict) throw new HandoffDocError(400, '存放目录必须是工作空间内的相对路径（如 docs/handoffs）');
    return DEFAULT_HANDOFF_DIR;
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..' || p.startsWith('.') || /[<>:"|?*]/.test(p))) {
    if (strict) throw new HandoffDocError(400, '存放目录不能包含 ..、隐藏目录（以 . 开头）或非法字符');
    return DEFAULT_HANDOFF_DIR;
  }
  if (secretParts(parts)) {
    if (strict) throw new HandoffDocError(400, '存放目录不能指向受保护的敏感目录');
    return DEFAULT_HANDOFF_DIR;
  }
  return parts.join('/');
}

export function normalizeHandoffConfig(raw, { strict = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const dir = src.dir !== undefined ? normalizeHandoffDir(src.dir, { strict }) : DEFAULT_HANDOFF_DIR;
  let template = DEFAULT_HANDOFF_TEMPLATE;
  if (src.template !== undefined) {
    if (typeof src.template !== 'string') {
      if (strict) throw new HandoffDocError(400, '模板内容必须是字符串');
    } else {
      const trimmed = src.template.trim();
      if (!trimmed) {
        if (strict) throw new HandoffDocError(400, '模板内容不能为空');
      } else if (trimmed.length > MAX_TEMPLATE_CHARS) {
        if (strict) throw new HandoffDocError(400, `模板长度不能超过 ${MAX_TEMPLATE_CHARS} 字`);
        template = trimmed.slice(0, MAX_TEMPLATE_CHARS);
      } else {
        template = trimmed;
      }
    }
  }
  let writeMemoryCard = false;
  if (src.writeMemoryCard !== undefined) {
    if (typeof src.writeMemoryCard === 'boolean') writeMemoryCard = src.writeMemoryCard;
    else if (strict) throw new HandoffDocError(400, 'writeMemoryCard 必须是布尔值');
  }
  return { dir, template, writeMemoryCard };
}

export function defaultHandoffConfig() {
  return { dir: DEFAULT_HANDOFF_DIR, template: DEFAULT_HANDOFF_TEMPLATE, writeMemoryCard: false };
}

export class HandoffDocStore {
  constructor(dataDir) {
    this.file = join(dataDir, 'handoff-doc.json');
    this.config = defaultHandoffConfig();
    this.queue = Promise.resolve();
  }

  async load() {
    const raw = await readJson(this.file, null);
    this.config = normalizeHandoffConfig(raw, { strict: false });
    return this.get();
  }

  get() {
    return { ...this.config };
  }

  serialize(fn) {
    const run = this.queue.catch(() => {}).then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  update(patch) {
    return this.serialize(async () => {
      const merged = normalizeHandoffConfig({ ...this.config, ...(patch || {}) }, { strict: true });
      this.config = merged;
      await writeJsonAtomic(this.file, merged);
      return this.get();
    });
  }

  reset() {
    return this.serialize(async () => {
      this.config = defaultHandoffConfig();
      await writeJsonAtomic(this.file, this.config);
      return this.get();
    });
  }

  /** Where handoff documents lie on this server, in every project and outside of them. */
  localDirs(projects) {
    return [DEFAULT_ROOT, ...projects.list().filter((p) => !p.remote).map((p) => p.id)].map((key) => join(projects.rootDir(key), this.config.dir));
  }

  /**
   * Safely lists recent Markdown handoff docs under the local workspace's configured directory.
   * Returns an empty list if the folder does not exist yet; never triggers remote SFTP traffic.
   */
  async listDocs({ projects, projectKey = DEFAULT_ROOT }) {
    const key = projectKey || DEFAULT_ROOT;
    const project = key === DEFAULT_ROOT ? null : projects.get(key);
    if (key !== DEFAULT_ROOT && !project) throw new HandoffDocError(404, '项目不存在');
    const dir = this.config.dir;
    const remote = Boolean(project?.remote);
    let located;
    try {
      located = await projects.locate(key, dir);
    } catch (err) {
      if (err instanceof FileError && err.status === 404) return { dir, docs: [], remote };
      throw err;
    }
    const dirStat = await stat(located.real).catch(() => null);
    if (!dirStat?.isDirectory()) return { dir, docs: [], remote };
    const entries = await readdir(located.real, { withFileTypes: true }).catch(() => []);
    const docs = [];
    for (const d of entries) {
      if (d.name.startsWith('.') || !/\.md$/i.test(d.name)) continue;
      if (secretParts([d.name])) continue;
      const abs = join(located.real, d.name);
      const real = await realpath(abs).catch(() => null);
      if (!real || !within(real, located.root)) continue;
      const st = await stat(real).catch(() => null);
      if (!st?.isFile()) continue;
      const rel = relative(located.root, real).split(sep).join('/');
      docs.push({ name: d.name, relPath: rel, size: st.size, mtime: st.mtime.toISOString() });
    }
    docs.sort((a, b) => b.mtime.localeCompare(a.mtime) || b.name.localeCompare(a.name));
    return { dir, docs: docs.slice(0, MAX_DOCS_LIST), remote };
  }
}
