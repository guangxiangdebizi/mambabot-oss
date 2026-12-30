import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { HIDDEN_DIRS, SECRET_FILE, hostDeniedDirs, secretParts, within } from './hostfiles.js';
import { resolveUserPath } from './path-resolve.js';
import { buildPreview, previewPart, typeOf } from './preview.js';

// A project is a directory on the server. Chats created in it run Claude with that directory
// as the working directory, so they share its files, its CLAUDE.md and the CLI's per-directory
// memory. Each chat records the directory it was created with (conv.cwd): Claude sessions are
// stored per working directory, so a chat must keep it for life to stay resumable.

export const DEFAULT_ROOT = 'default';
const MAX_ENTRIES = 1000;

export class FileError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Display name as typed; the default directory name keeps it readable but filesystem-safe. */
export function projectName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 60) throw new FileError(400, '项目名称需要 1–60 个字');
  return name;
}

/** What lists of projects to choose from need: the archived ones are marked. */
export const projectRef = ({ id, name, archived }) => ({ id, name, ...(archived ? { archived: true } : {}) });

function dirSlug(name) {
  const slug = name.replace(/[/\\:*?"<>|\0]/g, '-').replace(/^\.+/, '').trim();
  return slug || 'project';
}

export class ProjectStore {
  constructor(cfg) {
    this.cfg = cfg;
    this.file = join(cfg.dataDir, 'projects.json');
    this.items = [];
    this.queue = Promise.resolve();
    this.guardedSig = null;
    this.guardedCache = null;
  }

  /** Serializes mutating operations so parallel MCP/HTTP creates never race on slugs or disk writes. */
  serialize(fn) {
    const run = this.queue.catch(() => {}).then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async load() {
    const data = await readJson(this.file, {});
    this.items = Array.isArray(data.projects) ? data.projects.filter((p) => p && p.id && p.dir) : [];
    // Files written before projects could be reordered: start from the creation order.
    if (!data.ordered) this.items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  save() {
    return writeJsonAtomic(this.file, { ordered: true, projects: this.items });
  }

  /** The owner's order (drag to sort in the sidebar), pinned projects first. */
  list() {
    return [...this.items.filter((p) => p.pinned), ...this.items.filter((p) => !p.pinned)];
  }

  get(id) {
    return this.items.find((p) => p.id === id) || null;
  }

  /**
   * `dir` empty: a new folder `<claudeCwd>/projects/<name>`; otherwise an existing directory.
   * A remote project (`remote`: { machineId, path } on one of the owner's computers, checked by
   * the caller) still gets a new folder here: Claude runs in it, with the project's CLAUDE.md
   * and memory, and works on the remote files over SSH.
   */
  async create({ name: rawName, dir: rawDir, remote = null, pinned = false }) {
    return this.serialize(async () => {
      const name = projectName(rawName);
      let dir;
      if (rawDir && String(rawDir).trim() && !remote) {
        const given = String(rawDir).trim().replace(/^~(?=$|\/)/, homedir());
        if (!isAbsolute(given)) throw new FileError(400, '已有目录需要填写绝对路径');
        try {
          dir = await realpath(given);
        } catch {
          throw new FileError(400, `目录不存在：${given}`);
        }
        if (!(await stat(dir)).isDirectory()) throw new FileError(400, '这个路径不是目录');
      } else {
        const base = join(this.cfg.claudeCwd, 'projects');
        dir = join(base, dirSlug(name));
        for (let n = 2; this.items.some((p) => p.dir === dir); n += 1) dir = join(base, `${dirSlug(name)}-${n}`);
        await mkdir(dir, { recursive: true });
        dir = await realpath(dir);
      }
      await this.checkRoot(dir);
      if (this.items.some((p) => p.dir === dir)) throw new FileError(409, '已经有项目使用这个目录');
      const project = {
        id: randomUUID(), name, dir, createdAt: new Date().toISOString(),
        ...(remote ? { remote } : {}),
        ...(pinned ? { pinned: true } : {}),
      };
      this.items.push(project);
      await this.save();
      return project;
    });
  }

  async guardedReal() {
    const dirs = hostDeniedDirs(this.cfg);
    const sig = dirs.join('\0');
    if (sig !== this.guardedSig || !this.guardedCache) {
      this.guardedSig = sig;
      const resolved = await Promise.all(dirs.map(async (g) => {
        const r = await realpath(g).catch(() => resolve(g));
        return r === resolve(g) ? [r] : [r, resolve(g)];
      }));
      this.guardedCache = [...new Set(resolved.flat())];
    }
    return this.guardedCache;
  }

  async checkRoot(dir) {
    if (secretParts(dir.split(sep).filter(Boolean))) {
      throw new FileError(400, '这个目录包含登录凭据或隐藏敏感数据，不能作为项目目录');
    }
    if ((await this.guardedReal()).some((g) => within(g, dir) || within(dir, g))) {
      throw new FileError(400, '这个目录包含登录凭据或服务数据，不能作为项目目录');
    }
  }

  /**
   * Name, pinned and/or archived state; fields left out stay as they are. Archiving only takes the
   * project out of the sidebar: its directory, chats, tasks and pinned state stay for its return.
   */
  async update(id, { name, pinned, archived } = {}) {
    return this.serialize(async () => {
      const project = this.get(id);
      if (!project) throw new FileError(404, '项目不存在');
      if (name !== undefined) project.name = projectName(name);
      if (pinned !== undefined) {
        if (pinned) project.pinned = true; else delete project.pinned;
      }
      if (archived !== undefined) {
        if (archived) project.archived = true; else delete project.archived;
      }
      await this.save();
      return project;
    });
  }

  /**
   * New sidebar order: `ids` lists projects in the order wanted; any it leaves out keep their
   * place after them. Pinned projects still come first in `list()`.
   */
  async reorder(ids) {
    return this.serialize(async () => {
      if (!Array.isArray(ids)) throw new FileError(400, '缺少项目顺序');
      const rank = new Map(ids.map((id, i) => [String(id), i]));
      const pos = (p, i) => (rank.has(p.id) ? rank.get(p.id) : ids.length + i);
      this.items = this.items.map((p, i) => [p, pos(p, i)]).sort((a, b) => a[1] - b[1]).map(([p]) => p);
      await this.save();
    });
  }

  /** The directory itself stays on disk. */
  async remove(id) {
    return this.serialize(async () => {
      const before = this.items.length;
      this.items = this.items.filter((p) => p.id !== id);
      if (this.items.length === before) return false;
      await this.save();
      return true;
    });
  }

  /** Directory a file panel browses: a project's, or the default working directory. */
  rootDir(key) {
    if (key === DEFAULT_ROOT) return this.cfg.claudeCwd;
    const project = this.get(key);
    if (!project) throw new FileError(404, '项目不存在');
    return project.dir;
  }

  /**
   * Resolves `raw` (relative to the root, or absolute inside it, or ~/...) to a real path under
   * the root. Symlinks are followed and must stay inside; secret files and folders are refused.
   */
  async locate(key, raw = '') {
    const root = await realpath(this.rootDir(key)).catch(() => { throw new FileError(404, '项目目录不存在'); });
    const guarded = await this.guardedReal();
    const real = await resolveUserPath(raw, {
      base: root,
      root,
      allowEmpty: true,
      notFoundMessage: '文件不存在',
      onError: (status, message) => new FileError(status, message),
      checkReal: async (resolved) => {
        const rel = relative(root, resolved);
        const parts = rel ? rel.split(sep) : [];
        if (secretParts(parts)) throw new FileError(403, '这个文件可能含有凭据，不能在网页上查看');
        if (guarded.some((g) => within(resolved, g))) throw new FileError(403, '这个文件可能含有凭据，不能在网页上查看');
      },
    });
    const rel = relative(root, real);
    const parts = rel ? rel.split(sep) : [];
    return { root, real, rel: parts.join('/') };
  }

  async listDir(key, raw) {
    const { real, rel } = await this.locate(key, raw);
    if (!(await stat(real)).isDirectory()) throw new FileError(400, '这不是目录');
    const names = await readdir(real, { withFileTypes: true });
    const entries = [];
    for (const d of names) {
      if (d.isDirectory() ? HIDDEN_DIRS.has(d.name) : SECRET_FILE.test(d.name)) continue;
      let st;
      try { st = await stat(join(real, d.name)); } catch { continue; }
      if (st.isDirectory() && HIDDEN_DIRS.has(d.name)) continue;
      if (!st.isDirectory() && !st.isFile()) continue;
      entries.push({ name: d.name, type: st.isDirectory() ? 'dir' : 'file', size: st.isFile() ? st.size : null, mtime: st.mtime.toISOString() });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh-CN') : (a.type === 'dir' ? -1 : 1)));
    return { path: rel, entries: entries.slice(0, MAX_ENTRIES), truncated: entries.length > MAX_ENTRIES };
  }

  /** What the reader needs (see preview.js): text, tables, Office content, or just the kind. */
  async preview(key, raw, { sheet = 0, tail = false, editBytes, editing } = {}) {
    const { real, rel } = await this.locate(key, raw);
    return buildPreview(real, { display: rel, sheet, tail, editBytes, editing });
  }

  /** The file itself, for images, media, PDFs and downloads. */
  async raw(key, raw) {
    const { real } = await this.locate(key, raw);
    const st = await stat(real);
    if (!st.isFile()) throw new FileError(400, '这不是文件');
    return { path: real, name: basename(real), size: st.size, type: typeOf(real) };
  }

  /** One image embedded in an Office file. */
  async part(key, raw, entry) {
    const { real } = await this.locate(key, raw);
    return previewPart(real, entry);
  }
}
