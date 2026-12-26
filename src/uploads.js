import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { typeOf } from './preview.js';

// Attachments are saved under Claude's working directory, so the Read tool can open them
// (text, code, PDF, images) without an extra approval. Images are also sent inline as image
// content blocks so the model sees them directly.

export const MAX_UPLOAD = 50 * 1024 * 1024;
export const MAX_INLINE_IMAGE = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;
const PARTIAL_KEEP_MS = 24 * 60 * 60 * 1000; // an upload nobody has come back to
const MAX_PARTIALS = 32;
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// Type of a file Claude shows from disk, by extension; unknown types download as binary.
const EXT_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.json': 'application/json', '.html': 'text/html', '.log': 'text/plain', '.zip': 'application/zip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.tsv': 'text/tab-separated-values', '.ipynb': 'application/x-ipynb+json',
};

export function safeName(name) {
  const base = String(name || '').split(/[/\\]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim();
  const cleaned = base.replace(/^\.+/, '').slice(-120);
  return cleaned || 'file';
}

const mimeOf = (type) => String(type || 'application/octet-stream').split(';')[0].trim().toLowerCase();

class LimitError extends Error {}

export class UploadStore {
  constructor({ dataDir, claudeCwd }) {
    this.index = join(dataDir, 'uploads.json');
    this.root = join(claudeCwd, 'uploads');
    this.items = new Map();
    this.partialDir = join(this.root, '.partial');
    this.partials = new Map();
  }

  async load() {
    for (const u of (await readJson(this.index, [])) || []) this.items.set(u.id, u);
    for (const name of await readdir(this.partialDir).catch(() => [])) {
      const st = await stat(join(this.partialDir, name)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > PARTIAL_KEEP_MS) await rm(join(this.partialDir, name), { force: true });
    }
  }

  persist() {
    return writeJsonAtomic(this.index, [...this.items.values()]);
  }

  get(id) {
    return this.items.get(id) || null;
  }

  /** Streams the request body to disk; rejects bodies over MAX_UPLOAD. */
  async save(req, { name, type }) {
    const id = randomUUID();
    const dir = join(this.root, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, safeName(name));
    let size = 0;
    try {
      await pipeline(req, async function* limit(source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > MAX_UPLOAD) throw new LimitError();
          yield chunk;
        }
      }, createWriteStream(file, { mode: 0o600 }));
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      if (err instanceof LimitError) return { error: `文件超过 ${MAX_UPLOAD / 1024 / 1024} MB 上限` };
      throw err;
    }
    if (!size) {
      await rm(dir, { recursive: true, force: true });
      return { error: '文件是空的' };
    }
    return { item: await this.add({ id, name: safeName(name), type: mimeOf(type), size, path: file }) };
  }

  async add(fields) {
    const item = { ...fields, createdAt: new Date().toISOString() };
    this.items.set(item.id, item);
    await this.persist();
    return item;
  }

  /* ---------- uploads in pieces: what has arrived is kept, and the rest can follow later ---------- */

  async partial(id) {
    if (this.partials.has(id)) return this.partials.get(id);
    const file = join(this.partialDir, id);
    const meta = await readJson(`${file}.json`, null);
    if (!meta) return null;
    const p = { ...meta, file, at: (await stat(file).catch(() => ({ size: 0 }))).size, turn: Promise.resolve(), req: null };
    this.partials.set(id, p);
    return p;
  }

  /** How far an upload has got: { at } bytes, or { item } once it is complete. */
  async progress(id) {
    const item = this.get(id);
    return item ? { item } : { at: (await this.partial(id))?.at ?? 0 };
  }

  /**
   * Adds the request's body at byte `at` of upload `id` (an id the page made up). Returns
   * { at } (how far it is now), { item } once complete, { at, gap: true } when the piece does
   * not join on, or { error }.
   */
  async append(id, req, { at, size, name, type }) {
    if (this.get(id)) return { item: this.get(id) };
    if (!Number.isInteger(size) || size < 0 || !Number.isInteger(at) || at < 0) return { error: '上传参数无效' };
    if (!size) return { error: '文件是空的' };
    if (size > MAX_UPLOAD) return { error: `文件超过 ${MAX_UPLOAD / 1024 / 1024} MB 上限` };
    let p = await this.partial(id);
    if (!p) {
      const idle = this.partials.size >= MAX_PARTIALS && [...this.partials].find(([, x]) => !x.req);
      if (idle) await this.discard(idle[0]);
      await mkdir(this.partialDir, { recursive: true, mode: 0o700 });
      const meta = { name: safeName(name), type: mimeOf(type), size };
      p = { ...meta, file: join(this.partialDir, id), at: 0, turn: Promise.resolve(), req: null };
      this.partials.set(id, p);
      await writeJsonAtomic(`${p.file}.json`, meta);
    }
    if (p.size !== size) return { error: '文件在上传过程中变了，请重新选择' };
    // The page asking again means its previous connection is dead, even if this end has not noticed.
    p.req?.destroy();
    let done;
    const before = p.turn;
    p.turn = new Promise((resolve) => { done = resolve; });
    await before;
    try {
      if (this.get(id)) return { item: this.get(id) };
      if (at !== p.at) return { at: p.at, gap: true };
      p.req = req;
      const over = await this.receive(p, req);
      p.req = null;
      if (over) { await this.discard(id); return { error: '文件在上传过程中变了，请重新选择' }; }
      return p.at === p.size ? { item: await this.complete(id, p) } : { at: p.at };
    } finally {
      p.req = null;
      done();
    }
  }

  /** Appends the body to the partial file; true when it is longer than the file was said to be. */
  async receive(p, req) {
    const fh = await open(p.file, 'a', 0o600);
    let failed = null;
    try {
      for await (const chunk of req) {
        if (p.at + chunk.length > p.size) return true;
        await fh.writeFile(chunk).catch((err) => { failed = err; });
        if (failed) break;
        p.at += chunk.length;
      }
    } catch { /* the connection broke: what arrived stays */ } finally {
      await fh.close();
    }
    if (failed) throw failed; // the disk is full, say
    return false;
  }

  async complete(id, p) {
    const dir = join(this.root, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, p.name);
    await rename(p.file, path);
    const item = await this.add({ id, name: p.name, type: p.type, size: p.size, path });
    this.partials.delete(id);
    await rm(`${p.file}.json`, { force: true });
    return item;
  }

  async discard(id) {
    const p = await this.partial(id);
    if (!p) return;
    this.partials.delete(id);
    p.req?.destroy();
    await rm(p.file, { force: true });
    await rm(`${p.file}.json`, { force: true });
  }

  /** Copies a file from this host into the store (for files Claude shows the owner). */
  async importFile(src) {
    const id = randomUUID();
    const dir = join(this.root, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = safeName(basename(src));
    const file = join(dir, name);
    try {
      await copyFile(src, file, constants.COPYFILE_FICLONE); // shares the space where the disk can
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    const { size } = await stat(file);
    return this.add({
      id, name, type: EXT_TYPES[extname(name).toLowerCase()] || typeOf(name) || 'application/octet-stream',
      size, path: file, source: 'claude',
    });
  }

  publicView(u) {
    return { id: u.id, name: u.name, type: u.type, size: u.size, image: INLINE_IMAGE_TYPES.has(u.type) };
  }

  async exists(u) {
    try { return (await stat(u.path)).isFile(); } catch { return false; }
  }

  /** Builds the user turn: text plus inline images, with saved paths named for Read. */
  /** `pathOf` gives where Claude finds a file (a copy on another computer for a remote run). */
  async buildContent(text, uploads, { pathOf = (u) => u.path } = {}) {
    if (!uploads.length) return text;
    const blocks = [];
    const notes = [];
    for (const u of uploads) {
      if (INLINE_IMAGE_TYPES.has(u.type) && u.size <= MAX_INLINE_IMAGE) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: u.type, data: (await readFile(u.path)).toString('base64') } });
        notes.push(`- 图片 ${u.name}（已随消息附上，原文件：${pathOf(u)}）`);
      } else {
        notes.push(`- ${u.name}（${u.type}，${u.size} 字节）：${pathOf(u)}`);
      }
    }
    const note = `\n\n[所有者上传了附件，可以用 Read 工具读取]\n${notes.join('\n')}`;
    blocks.push({ type: 'text', text: `${text || '（请查看附件）'}${note}` });
    return blocks;
  }
}
