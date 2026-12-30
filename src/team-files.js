// The files of a shared project as its members may use them. On top of the project's own guard
// (nothing outside its folder, no secrets: projects.js, file-ops.js) members never see hidden
// files or another project's folder inside this one, and never change what steers the owner's AI:
// CLAUDE.md and its kin, the files those import, what its hooks run, and the project's pinned files
// (steering.js); nor can they build a git repository, whose config runs programs. Whatever a member
// replaces or deletes is kept in the project's trash.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, open, readFile, readdir, realpath, rename, rm, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { LocalBackend, TRASH_DIR, makeDir, moveItem, saveText, trashItem } from './file-ops.js';
import { findProjectFiles } from './file-search.js';
import { within } from './hostfiles.js';
import { fileRevision, kindOf } from './preview.js';
import { FileError } from './projects.js';
import { GIT_HEAD, STEERING, insideGitStore, pathKey, steeringOf } from './steering.js';
import { RemoteTeamFiles } from './team-remote.js';

export const CHUNK = 120 * 1024; // under the 128 KB a proxy commonly lets through
export const MAX_FILE = 300 * 1024 * 1024;
const KEEP_FREE = 3 * 1024 * 1024 * 1024;
const IDLE_MS = 60 * 60 * 1000;
const MAX_OPEN = 4;
const READ_TEXT = 60 * 1024;
const MAX_TRASH = 2 * 1024 * 1024 * 1024;
const MAX_WAITING = 8;
const STEERING_MS = 5000;
const OFFICE = new Set(['docx', 'sheet', 'slides']);
// Windows drops a dot or space at the end of a name and reads ':' as part of another file.
const ODD_NAME = /[. ]$|[:\u0000-\u001f]/;

const partsOf = (rel) => String(rel || '').replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
const hidden = (parts) => parts.some((p) => p.startsWith('.'));

export class TeamFiles {
  constructor({ projects, machines, hosts, dataDir, pinnedOf = async () => [], now = Date.now }) {
    Object.assign(this, { projects, pinnedOf, now, dir: join(dataDir, 'team-uploads') });
    this.uploads = new Map();
    this.known = new Map(); // project -> its steering files, for showing the locks
    this.last = Promise.resolve();
    this.previews = { last: Promise.resolve(), waiting: 0 };
    this.remote = new RemoteTeamFiles({ projects, machines, hosts, pinnedOf, dir: this.dir });
  }

  close() { this.remote.close(); }

  /** A project on one of the owner's computers: the same methods answer from there (team-remote.js). */
  isRemote(key) { return Boolean(this.projects.get(key)?.remote); }

  /** Changes happen one after the other, so what one checked still holds when it writes. */
  alone(fn) {
    const mine = this.last.then(fn);
    this.last = mine.catch(() => {});
    return mine;
  }

  /** Unfinished uploads do not outlive the process that was receiving them. */
  async init() {
    await rm(this.dir, { recursive: true, force: true });
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    return this;
  }

  /** What members may know of in this project: a test for real paths. */
  async fence(key) {
    const root = await realpath(this.projects.rootDir(key));
    const others = []; // folders of other projects inside this one
    for (const p of this.projects.list()) {
      if (p.id === key) continue;
      const dir = await realpath(p.dir).catch(() => null);
      if (dir && dir !== root && within(dir, root)) others.push(dir);
    }
    const reachable = (p) => within(p, root) && !hidden(partsOf(relative(root, p))) && !others.some((d) => within(p, d));
    return { root, isOpen: reachable };
  }

  /** Refuses the rest as if it did not exist. */
  async visible(key, rel, real, fence = null) {
    const f = fence || await this.fence(key);
    if (hidden(partsOf(rel)) || !f.isOpen(real)) throw new FileError(404, '文件不存在');
    return f;
  }

  async at(key, path, fence = null) {
    const found = await this.projects.locate(key, `./${partsOf(path).join('/')}`);
    return { ...found, ...(await this.visible(key, path, found.real, fence)) };
  }

  /** The files that steer the owner's AI. `fresh` for a decision; a few seconds old will do for a view. */
  async steering(key, { fresh = false } = {}) {
    const hit = this.known.get(key);
    if (!fresh && hit && this.now() - hit.at < STEERING_MS) return hit.value;
    const value = await steeringOf(this.projects.rootDir(key), { pinned: await this.pinnedOf(key) });
    this.known.set(key, { at: this.now(), value });
    return value;
  }

  locked(rel, steering) {
    return STEERING.test(partsOf(rel).at(-1) || '') || steering.files.has(pathKey(rel));
  }

  /** A backend for writing `path`, checked where the path really leads. */
  async writable(key, path, { folder = false } = {}) {
    const b = new LocalBackend(this.projects, key);
    const rel = partsOf(path).join('/');
    const { target } = await b.resolve(rel);
    let probe = target;
    let real = null;
    while (!(real = await realpath(probe).catch(() => null))) probe = dirname(probe);
    const whole = join(real, relative(probe, target));
    await this.visible(key, rel, whole);
    const parts = partsOf(relative(b.root, whole));
    if (parts.some((p) => ODD_NAME.test(p))) throw new FileError(400, '名字里不能有冒号，也不能以点或空格结尾');
    if ((!folder && GIT_HEAD.test(parts.at(-1))) || await insideGitStore(b.root, whole)) throw new FileError(403, '这里是 Git 仓库的内部文件，只有主人能改');
    const steering = await this.steering(key, { fresh: true });
    if (!steering.complete) throw new FileError(403, '这个项目的文件夹太多，暂时只有主人能改文件');
    if (this.locked(rel, steering) || this.locked(parts.join('/'), steering)) throw new FileError(403, '这个文件会指挥项目主人的 AI，只有主人能改');
    return { b, target, rel };
  }

  /** What members replace and delete is kept, up to a limit. Past it they are stopped: emptying it is the owner's call. */
  async trashRoom(b, target) {
    const dir = join(b.root, TRASH_DIR);
    let sum = (await stat(target)).size;
    for (const name of await readdir(dir).catch(() => [])) sum += (await stat(join(dir, name)).catch(() => null))?.size || 0;
    if (sum > MAX_TRASH) throw new FileError(507, '项目回收站满了，请项目主人清理后再替换或删除文件');
  }

  async keepOld(b, target) {
    await this.trashRoom(b, target);
    await this.room((await stat(target)).size);
    const trash = join(b.root, TRASH_DIR);
    await mkdir(trash, { recursive: true });
    await copyFile(target, join(trash, `${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${basename(target)}`), constants.COPYFILE_FICLONE);
  }

  /* ---------- reading ---------- */

  async list(key, path) {
    if (this.isRemote(key)) return this.remote.list(key, path);
    const { real, isOpen } = await this.at(key, path);
    const { entries, truncated, path: rel } = await this.projects.listDir(key, `./${partsOf(path).join('/')}`);
    const steering = await this.steering(key);
    const out = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const to = await realpath(join(real, e.name)).catch(() => null);
      if (!to || !isOpen(to)) continue; // also a link that leads to something members do not see
      const own = rel ? `${rel}/${e.name}` : e.name;
      out.push({ ...e, path: own, ...(e.type === 'file' && this.locked(own, steering) ? { locked: true } : {}) });
    }
    return { path: rel, entries: out, truncated };
  }

  async find(key, query) {
    if (this.isRemote(key)) return this.remote.find(key, query);
    const { items } = await findProjectFiles(this.projects, key, String(query || '').slice(0, 200), { limit: 400 });
    const fence = await this.fence(key);
    const out = [];
    for (const f of items) {
      if (out.length >= 100) break;
      if (await this.at(key, f.path, fence).then(() => true, () => false)) out.push(f.path);
    }
    return out;
  }

  /** The path of a file members may see, as they write it; refuses anything else as if it were not there. */
  async exists(key, path) {
    if (typeof path !== 'string' || !path) throw new FileError(400, '缺少文件路径');
    if (this.isRemote(key)) return this.remote.exists(key, path);
    const { real, rel } = await this.at(key, path);
    if (!(await stat(real)).isFile()) throw new FileError(404, '文件不存在');
    return rel;
  }

  async preview(key, path, opts) {
    if (this.isRemote(key)) return this.oneAtATime(() => this.remote.preview(key, path, opts));
    const { rel } = await this.at(key, path);
    const st = await stat(join(this.projects.rootDir(key), rel));
    const read = () => this.projects.preview(key, `./${rel}`, opts);
    const file = await (OFFICE.has(kindOf(rel)) ? this.oneAtATime(read) : read());
    return { ...file, locked: this.locked(rel, await this.steering(key)), mtimeMs: Math.floor(st.mtimeMs) };
  }

  /** Members' documents are converted one by one: there is always room for the owner's. */
  async oneAtATime(fn) {
    const p = this.previews;
    if (p.waiting >= MAX_WAITING) throw new FileError(429, '正在转换的文档太多，请稍后再试');
    p.waiting += 1;
    const mine = p.last.then(fn);
    p.last = mine.catch(() => {});
    try { return await mine; } finally { p.waiting -= 1; }
  }

  async raw(key, path, options) {
    if (this.isRemote(key)) return this.remote.raw(key, path, options);
    return this.projects.raw(key, `./${(await this.at(key, path)).rel}`);
  }

  async part(key, path, entry) {
    if (this.isRemote(key)) return this.oneAtATime(() => this.remote.part(key, path, entry));
    return this.projects.part(key, `./${(await this.at(key, path)).rel}`, entry);
  }

  /** Plain text for a member's AI, a piece at a time. */
  async text(key, path, offset = 0) {
    if (this.isRemote(key)) {
      const { info, bytes } = await this.remote.read(key, path);
      if (!bytes) throw new FileError(413, '文件太大，不能当文本读');
      const start = Math.min(bytes.length, Math.max(0, Math.floor(Number(offset)) || 0));
      let end = Math.min(start + READ_TEXT, bytes.length);
      while (end < bytes.length && end > start && (bytes[end] & 0xc0) === 0x80) end -= 1;
      if (bytes.subarray(start, end).includes(0)) throw new FileError(415, '这不是文本文件，请用下载命令取回');
      const { size, mtimeMs, revision, locked } = info;
      return { path: info.path, size, mtimeMs, revision, ...(locked ? { locked } : {}), text: bytes.toString('utf8', start, end), ...(end < bytes.length ? { nextOffset: end } : {}) };
    }
    const { real, rel } = await this.at(key, path);
    const st = await stat(real);
    if (!st.isFile()) throw new FileError(400, '这不是文件');
    const from = Math.max(0, Math.floor(Number(offset)) || 0);
    const fh = await open(real, 'r');
    try {
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(READ_TEXT), 0, READ_TEXT, from);
      let data = buffer.subarray(0, bytesRead);
      if (data.includes(0)) throw new FileError(415, '这不是文本文件，请用下载命令取回');
      const more = from + bytesRead < st.size;
      const revision = !from && !more ? { revision: fileRevision(data) } : {}; // all of it was read
      // Stop before a character the next piece would have to finish.
      if (more) { let n = data.length; while (n > 0 && (data[n - 1] & 0xc0) === 0x80) n -= 1; if (n > 0 && data[n - 1] >= 0xc0) n -= 1; if (n > 0) data = data.subarray(0, n); }
      return { path: rel, size: st.size, mtimeMs: Math.floor(st.mtimeMs), ...revision, text: data.toString('utf8'), ...(more ? { nextOffset: from + data.length } : {}) };
    } finally {
      await fh.close();
    }
  }

  /* ---------- changing ---------- */

  async write(key, path, content, opts) {
    if (this.isRemote(key)) return this.remote.write(key, path, content, opts); // has a queue per computer
    return this.alone(() => this.writeNow(key, path, content, opts));
  }

  async writeNow(key, path, content, { expectedMtimeMs = null, revision = null, authorize } = {}) {
    const { b, target } = await this.writable(key, path);
    const old = await b.stat(target);
    if (old?.file && !Number.isFinite(expectedMtimeMs)) throw new FileError(409, '同名文件已存在，先打开它再改');
    await this.room(Buffer.byteLength(String(content ?? '')));
    if (old?.file && Math.abs(Math.floor(old.mtimeMs) - Math.floor(expectedMtimeMs)) <= 2) await this.keepOld(b, target);
    authorize?.();
    return saveText(b, partsOf(path).join('/'), content, { expectedMtimeMs, expectedRevision: revision });
  }

  async mkdir(key, path, authorize) {
    if (this.isRemote(key)) return this.remote.mkdir(key, path, authorize);
    return this.alone(async () => {
      const { b, rel } = await this.writable(key, path, { folder: true });
      authorize?.();
      return makeDir(b, rel);
    });
  }

  /** Files, and folders with nothing in them: a folder can hold things its members do not see. */
  async single(b, target) {
    const st = await b.stat(target);
    if (!st) throw new FileError(404, '文件不存在');
    if (st.dir && (await readdir(target)).length) throw new FileError(409, '文件夹里还有内容，先处理里面的文件');
  }

  async rename(key, from, to, authorize) {
    if (this.isRemote(key)) return this.remote.rename(key, from, to, authorize);
    return this.alone(async () => {
      const src = await this.writable(key, from);
      const dst = await this.writable(key, to);
      await this.single(src.b, src.target);
      authorize?.();
      return moveItem(src.b, src.rel, dst.rel);
    });
  }

  async remove(key, path, authorize) {
    if (this.isRemote(key)) return this.remote.remove(key, path, authorize);
    return this.alone(async () => {
      const { b, target, rel } = await this.writable(key, path);
      await this.single(b, target);
      await this.trashRoom(b, target);
      authorize?.();
      await trashItem(b, rel);
      return { path: rel };
    });
  }

  /* ---------- uploads, in pieces ---------- */

  async room(bytes) {
    const fsys = await statfs(this.dir).catch(() => null);
    const pending = [...this.uploads.values()].reduce((n, u) => n + u.size - u.got.size * CHUNK, 0);
    if (fsys && fsys.bavail * fsys.bsize - Math.max(0, pending) - bytes < KEEP_FREE) throw new FileError(507, '服务器空间不够了，请联系项目主人');
  }

  async sweep() {
    for (const [id, u] of this.uploads) if (this.now() - u.at > IDLE_MS) await this.drop(id);
  }

  async drop(id) {
    const u = this.uploads.get(id);
    this.uploads.delete(id);
    await u?.fh.close().catch(() => {});
    await rm(join(this.dir, id), { force: true });
  }

  async begin(key, personId, what) {
    if (this.isRemote(key)) await this.remote.mayPut(key, what.path, what);
    return this.alone(() => this.beginNow(key, personId, what));
  }

  async beginNow(key, personId, { path, size, replace = false }) {
    await this.sweep();
    if (!Number.isInteger(size) || size < 0) throw new FileError(400, '文件大小不正确');
    if (size > MAX_FILE) throw new FileError(413, `单个文件最多 ${MAX_FILE / 1048576} MB`);
    if ([...this.uploads.values()].filter((u) => u.personId === personId).length >= MAX_OPEN) throw new FileError(429, `同时最多传 ${MAX_OPEN} 个文件`);
    const rel = this.isRemote(key) ? partsOf(path).join('/') : await this.freeFor(key, path, replace);
    await this.room(size);
    const id = randomUUID();
    this.uploads.set(id, { key, personId, path: rel, size, replace: Boolean(replace), got: new Set(), at: this.now(), fh: await open(join(this.dir, id), 'wx', 0o600) });
    return { id, chunk: CHUNK, chunks: Math.ceil(size / CHUNK) };
  }

  async freeFor(key, path, replace) {
    const { b, target, rel } = await this.writable(key, path);
    const old = await b.stat(target);
    if (old?.dir) throw new FileError(409, '已有同名文件夹');
    if (old && !replace) throw new FileError(409, '已有同名文件');
    if (old) await this.trashRoom(b, target);
    return rel;
  }

  mine(key, personId, id) {
    const u = this.uploads.get(id);
    if (!u || u.key !== key || u.personId !== personId) throw new FileError(404, '上传已经中断，请重新上传');
    u.at = this.now();
    return u;
  }

  async piece(key, personId, id, index, data) {
    const u = this.mine(key, personId, id);
    const at = index * CHUNK;
    if (!Number.isInteger(index) || index < 0 || at >= u.size || data.length !== Math.min(CHUNK, u.size - at)) throw new FileError(400, '分块不正确');
    await u.fh.write(data, 0, data.length, at);
    u.got.add(index);
    return { got: u.got.size };
  }

  async finish(key, personId, id, authorize) {
    if (this.isRemote(key)) return this.finishRemote(key, personId, id, authorize);
    return this.alone(() => this.finishNow(key, personId, id, authorize));
  }

  async finishRemote(key, personId, id, authorize) {
    const u = this.whole(key, personId, id);
    this.uploads.delete(id); // once only; the file on the way out is this call's
    try {
      await u.fh.close();
      const { path, size, replaced } = await this.remote.put(key, u.path, await readFile(join(this.dir, id)), { replace: u.replace, authorize });
      return { path, size, replaced };
    } finally {
      await rm(join(this.dir, id), { force: true });
    }
  }

  /** An upload of which every piece is here. */
  whole(key, personId, id) {
    const u = this.mine(key, personId, id);
    if (u.got.size !== Math.ceil(u.size / CHUNK)) throw new FileError(409, '还有分块没传完');
    return u;
  }

  async finishNow(key, personId, id, authorize) {
    const u = this.whole(key, personId, id);
    const part = join(this.dir, id);
    try {
      await u.fh.close();
      const { b, target } = await this.writable(key, u.path);
      const old = await b.stat(target);
      if (old && (!old.file || !u.replace)) throw new FileError(409, '已有同名文件');
      if (old) await this.keepOld(b, target);
      await b.mkdirp(dirname(target));
      authorize?.();
      await rename(part, target).catch(async (err) => {
        if (err.code !== 'EXDEV') throw err;
        const tmp = `${target}.mambabot-tmp-${id}`;
        await copyFile(part, tmp);
        authorize?.();
        await rename(tmp, target);
      });
      return { path: u.path, size: u.size, replaced: Boolean(old) };
    } finally {
      await this.drop(id);
    }
  }
}
