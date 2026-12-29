import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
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
const UPLOAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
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
    await this.#takeAway([...this.items.values()].filter((u) => u.leaving));
    // A clean-up or its undoing was cut short: where the file is there whole, it was not cleaned.
    let back = 0;
    for (const u of this.items.values()) {
      if (!u.cleaned) continue;
      if ((await stat(u.path).catch(() => null))?.size !== u.size) { await this.#deleteFile(u); continue; }
      delete u.cleaned;
      back += 1;
    }
    if (back) await this.persist();
  }

  persist() {
    return writeJsonAtomic(this.index, [...this.items.values()]);
  }

  get(id) {
    const u = this.items.get(id);
    return u && !u.leaving && !u.cleaned ? u : null;
  }

  // A repeat is a fresh use for cleanup, even when it needs no new file. Keep the
  // original creation date for provenance and change the stamp even within one tick.
  async reuse(item) {
    if (this.get(item.id) !== item) return false;
    const last = Date.parse(item.lastShownAt || item.createdAt) || 0;
    item.lastShownAt = new Date(Math.max(Date.now(), last + 1)).toISOString();
    await this.persist();
    return this.get(item.id) === item;
  }

  /** What is still known of an upload whose file was cleaned away: `cleaned` is when. Else null. */
  cleaned(id) {
    const u = this.items.get(id);
    return u?.cleaned ? u : null;
  }

  /** The uploads whose files are there, and the entries of those that were cleaned away. */
  list() { return [...this.items.keys()].map((id) => this.get(id)).filter(Boolean); }
  listCleaned() { return [...this.items.values()].filter((u) => u.cleaned); }

  /** Files that have a folder here but no entry: an upload the server ended in the middle of. */
  async strays() {
    const found = [];
    for (const id of await readdir(this.root).catch(() => [])) {
      if (!UPLOAD_ID.test(id) || this.items.has(id)) continue;
      const [name] = await readdir(join(this.root, id)).catch(() => []);
      const path = name && join(this.root, id, name);
      const st = path && await stat(path).catch(() => null);
      if (st?.isFile()) found.push({ id, name, type: EXT_TYPES[extname(name).toLowerCase()] || 'application/octet-stream', size: st.size, path, createdAt: st.mtime.toISOString() });
    }
    return found;
  }

  /** Gives strays an entry, so that they can be cleaned and taken back like the rest. */
  adopt(strays) { for (const s of strays) if (!this.items.has(s.id)) this.items.set(s.id, s); }

  /* ---------- taking files away ----------
   * The index always says it first, and `load` sorts out what a crash left half done. So there is
   * never an entry that promises a file which is gone, nor a file left behind that no entry names. */

  /** Deletes one finished upload, its file and its entry. Resolves to the bytes it took, 0 when it is not there. */
  async remove(id) {
    const u = this.get(id);
    if (!u) return 0;
    u.leaving = true;
    await this.persist();
    await this.#takeAway([u]);
    return u.size;
  }

  /**
   * Takes the files of these uploads away and keeps their entries, marked, for the messages that show
   * them (cleaned-files.js) and for `restore`. `origins`: id → where a file came from, for entries that
   * do not say. Resolves to { files, bytes, failed }: how much went, and how many files would not go.
   */
  async clean(ids, { at = new Date().toISOString(), origins = new Map() } = {}) {
    const going = ids.map((id) => this.get(id)).filter(Boolean);
    if (!going.length) return { files: 0, bytes: 0, failed: 0 };
    for (const u of going) Object.assign(u, { cleaned: at }, u.from || !origins.get(u.id) ? {} : { from: origins.get(u.id) });
    try { await this.persist(); } catch (err) {
      for (const u of going) delete u.cleaned; // nothing has happened yet
      throw err;
    }
    let failed = 0;
    for (const u of going) await this.#deleteFile(u).catch(() => { failed += 1; }); // one that stays is found by the next start
    return { files: going.length, bytes: going.reduce((n, u) => n + u.size, 0), failed };
  }

  /** Puts cleaned files back. `copyOf(u)`: path of a copy, or null. Resolves to { files, bytes, missing }. */
  async restore(ids, copyOf) {
    const back = [];
    try {
      for (const u of ids.map((id) => this.cleaned(id)).filter(Boolean)) {
        const copy = await copyOf(u);
        if (!copy) continue;
        await mkdir(dirname(u.path), { recursive: true, mode: 0o700 });
        // A crash during the copy must not leave a partially written file at its final path.
        const tmp = join(dirname(u.path), `.restore-${randomUUID()}.tmp`);
        try {
          await copyFile(copy, tmp, constants.COPYFILE_FICLONE);
          if ((await stat(tmp)).size !== u.size) throw Object.assign(new Error('附件副本大小不符，恢复已中止'), { status: 409 });
          await rename(tmp, u.path);
          back.push(u);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => {});
          throw err;
        }
      }
    } catch (err) { // the disk is full, say: all or nothing
      for (const u of back) await this.#deleteFile(u).catch(() => {});
      throw err;
    }
    for (const u of back) delete u.cleaned;
    if (back.length) await this.persist();
    return { files: back.length, bytes: back.reduce((n, u) => n + u.size, 0), missing: ids.length - back.length };
  }

  /** Drops the entries of cleaned files, once nothing shows them and nothing can bring them back. */
  async forget(ids) {
    const gone = ids.filter((id) => this.cleaned(id) && this.items.delete(id));
    if (gone.length) await this.persist();
  }

  /** Every upload has a folder named by its id. Of a file that lies elsewhere only itself goes. */
  #deleteFile(u) {
    const folder = dirname(u.path);
    return rm(basename(folder) === u.id ? folder : u.path, { recursive: true, force: true });
  }

  async #takeAway(items) {
    if (!items.length) return;
    for (const u of items) {
      await this.#deleteFile(u);
      this.items.delete(u.id);
    }
    await this.persist();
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

  /**
   * Copies a file from this host into the store (for files Claude shows the owner). `from`: where it
   * really came from, { path, machine? }: all that is left to go by once the copy has been cleaned away.
   */
  async importFile(src, { from = { path: src }, staged = false } = {}) {
    const id = randomUUID();
    const dir = join(this.root, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = safeName(basename(src));
    const file = join(dir, name);
    try {
      // Only a completed, private SFTP download is ours to move. A local source
      // must remain independent of the saved copy even after an in-place edit.
      const moved = staged && await rename(src, file).then(() => true, () => false);
      if (!moved) await copyFile(src, file, constants.COPYFILE_FICLONE);
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    const { size } = await stat(file);
    return this.add({
      id, name, type: EXT_TYPES[extname(name).toLowerCase()] || typeOf(name) || 'application/octet-stream',
      size, path: file, source: 'claude', from,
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
