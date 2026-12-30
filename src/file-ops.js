// Safe writable file operations (online edit, mkdir, move/rename, soft-delete trash, and direct
// folder upload) over a FileBackend: a project's folder on this server (LocalBackend below) or a
// writable folder on one of the owner's computers (SftpBackend in remote-files.js). Shared here:
// content checks, the optimistic date + size lock (409), atomic writes, the trash. A backend keeps
// every path inside its root and refuses secret files and symlink escapes. Zero HTTP imports.
//
// A FileBackend has `root` (set once a path is resolved) and:
//   resolve(raw, { mustExist }) -> { target, rel }   stat(target) -> { file, dir, size, mtimeMs, perm } | null
//   read(target, st) -> buffer   mkdirp(dir)   rename(from, to) (to does not exist)
//   writeAtomic(target, buffer, { like }): `like` is the stat of the file it replaces, whose permissions stay
//   parent(p)   join(...p)   base(p)   inside(p, root)
import { fileRevision } from './preview.js';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HIDDEN_DIRS, SECRET_FILE, secretParts, within } from './hostfiles.js';
import { FileError } from './projects.js';
import { TextFormatError, applyEdit, encodeText } from './text-format.js';

export const MAX_EDIT_BYTES = 2 * 1024 * 1024; // 2 MB inline text edit ceiling
const MAX_DIRECT_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB direct folder upload
export const TRASH_DIR = '.mambabot-trash';

/** A project's folder on this server. */
export class LocalBackend {
  constructor(projects, key) {
    this.projects = projects;
    this.key = key;
    this.root = null;
  }

  /** Resolves a target path that may not exist yet, verifying parent exists inside root & non-secret. */
  async resolve(rawPath, { mustExist = false } = {}) {
    const { projects, key } = this;
    const root = await realpath(projects.rootDir(key)).catch(() => { throw new FileError(404, '项目目录不存在'); });
    this.root = root;
    const cleaned = String(rawPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned || cleaned === '.' || cleaned === '..') throw new FileError(400, '路径不能为空');
    if (cleaned.includes('\0') || isAbsolute(cleaned)) throw new FileError(400, '路径格式不合法');
    const joined = resolve(root, cleaned);
    if (!within(joined, root) || joined === root) throw new FileError(403, '只能操作项目目录内的文件');

    const parts = this.openParts(joined);
    const guarded = await projects.guardedReal();
    if (guarded.some((g) => within(joined, g))) throw new FileError(403, '不能修改系统敏感目录');

    // Verify the deepest existing ancestor does not symlink outside root.
    let probe = dirname(joined);
    while (probe !== root && probe.length >= root.length) {
      try {
        const rp = await realpath(probe);
        if (!within(rp, root)) throw new FileError(403, '目标路径通过符号链接越界');
        break;
      } catch (err) {
        if (err instanceof FileError) throw err;
        const up = dirname(probe);
        if (up === probe) break;
        probe = up;
      }
    }
    if (mustExist) {
      const real = await realpath(joined).catch(() => { throw new FileError(404, '文件或目录不存在'); });
      if (!within(real, root)) throw new FileError(403, '不能操作项目目录外的文件');
    }
    return { target: joined, rel: parts.join('/') };
  }

  /** The steps from the root to `path`, none of them hidden or a credential file. */
  openParts(path) {
    const parts = relative(this.root, path).split(sep).filter(Boolean);
    if (!parts.length || parts.some((p) => p === '.' || p === '..')) throw new FileError(400, '路径不合法');
    if (parts.some((p) => p === TRASH_DIR || HIDDEN_DIRS.has(p)) || secretParts(parts) || SECRET_FILE.test(parts[parts.length - 1])) {
      throw new FileError(403, '不能修改隐藏目录或敏感凭据文件');
    }
    return parts;
  }

  /** `real`: the file a symbolic link leads to, which is the one to write. */
  async stat(target) {
    const st = await stat(target).catch(() => null);
    if (!st) return null;
    let real = target;
    if (st.isFile()) {
      real = await realpath(target);
      if (!within(real, this.root)) throw new FileError(403, '不能修改指向项目外部的符号链接');
      this.openParts(real);
    }
    return { file: st.isFile(), dir: st.isDirectory(), real, perm: st.mode & 0o777, size: st.size, mtimeMs: st.mtimeMs };
  }

  read(target) { return readFile(target); }

  mkdirp(dir) { return mkdir(dir, { recursive: true }); }

  async writeAtomic(target, data, { like = null } = {}) {
    const dest = like?.real || target;
    const tmp = join(dirname(dest), `.mambabot-tmp-${randomUUID()}`);
    try {
      // Nobody else can read it before it has the permissions of the file it replaces.
      const handle = await open(tmp, 'wx', like ? 0o600 : 0o666);
      try {
        await handle.writeFile(data);
        if (like) await handle.chmod(like.perm);
        await handle.datasync(); // or a power cut may leave the new name on an empty file
      } finally {
        await handle.close();
      }
      await rename(tmp, dest);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  rename(from, to) { return rename(from, to); }

  parent(p) { return dirname(p); }

  join(...p) { return join(...p); }

  base(p) { return basename(p); }

  inside(p, root) { return within(p, root); }
}

/** The file changed since the editor read it (date or size differs from what it was given). */
function changedSince(st, mtimeMs, size) {
  const exp = mtimeMs === null || mtimeMs === undefined ? NaN : Math.floor(Number(mtimeMs));
  if (Number.isFinite(exp) && Math.abs(Math.floor(st.mtimeMs) - exp) > 2) return true;
  const len = size === null || size === undefined || size === '' ? NaN : Number(size);
  return Number.isFinite(len) && st.size !== len;
}

async function describe(b, target, rel) {
  const st = await b.stat(target);
  return { path: rel, size: st.size, mtime: new Date(st.mtimeMs).toISOString(), mtimeMs: Math.floor(st.mtimeMs) };
}

const given = (v) => v !== null && v !== undefined && v !== '';

/**
 * Atomic text file save/create with an optimistic check of the date and size the editor read.
 * A file that exists keeps its encoding, line ends and permissions (text-format.js); `format` says
 * how to write a new one.
 */
export async function saveText(b, rawPath, content, { expectedRevision = null, expectedMtimeMs = null, expectedSize = null, createOnly = false, format = null } = {}) {
  if (typeof content !== 'string') throw new FileError(400, '文件内容必须是文本');
  if (content.includes('\0')) throw new FileError(400, '不支持编辑二进制内容');

  const { target, rel } = await b.resolve(rawPath);
  const existing = await b.stat(target);
  if (existing) {
    if (createOnly) throw new FileError(409, '文件已存在');
    if (!existing.file) throw new FileError(400, '目标不是普通文件');
    if (changedSince(existing, expectedMtimeMs, expectedSize)) {
      throw new FileError(409, '文件刚被 AI 或其他进程修改，请刷新后再保存以防覆盖');
    }
  } else if (!createOnly && (given(expectedMtimeMs) || given(expectedSize))) {
    // It was there when it was opened: writing it again would bring back a file somebody moved or deleted.
    throw Object.assign(new FileError(409, '文件已经不在原来的位置（被移动、改名或删除），没有保存'), { gone: true });
  }
  let data;
  try {
    // Nothing larger than this can have been opened in the editor: such a file is replaced, not edited.
    const current = existing && existing.size <= MAX_EDIT_BYTES ? await b.read(target, existing, Boolean(expectedRevision)) : null;
    if (expectedRevision && (!current || fileRevision(current) !== expectedRevision)) {
      throw new FileError(409, '文件内容已经变化，未覆盖');
    }
    data = current ? applyEdit(current, content) : encodeText(content, existing ? null : format);
  } catch (err) {
    if (err instanceof TextFormatError) throw new FileError(422, err.message);
    throw err;
  }
  if (data.length > MAX_EDIT_BYTES) throw new FileError(413, `在线编辑限制 ${MAX_EDIT_BYTES / 1048576} MB 以内`);
  if (!existing) await b.mkdirp(b.parent(target));
  await b.writeAtomic(target, data, { like: existing });
  return { ...await describe(b, target, rel), revision: fileRevision(data) };
}

export async function makeDir(b, rawPath) {
  const { target, rel } = await b.resolve(rawPath);
  if (await b.stat(target)) throw new FileError(409, '同名目录或文件已存在');
  await b.mkdirp(target);
  return { path: rel };
}

export async function moveItem(b, fromPath, toPath) {
  const src = await b.resolve(fromPath, { mustExist: true });
  const dst = await b.resolve(toPath);
  if (src.target === dst.target) return { from: src.rel, to: dst.rel };
  if (b.inside(dst.target, src.target)) throw new FileError(400, '不能将目录移动到自身内部');
  if (await b.stat(dst.target)) throw new FileError(409, '目标位置已有同名文件或目录');
  await b.mkdirp(b.parent(dst.target));
  await b.rename(src.target, dst.target);
  return { from: src.rel, to: dst.rel };
}

/** Moves a file or folder into `<root>/.mambabot-trash/`, under a name of its own; returns that name. */
export async function moveToTrash(b, target) {
  const trashRoot = b.join(b.root, TRASH_DIR);
  await b.mkdirp(trashRoot);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let name = `${stamp}-${b.base(target)}`;
  // Two files of one name can go in the same millisecond: the second must not replace the first.
  for (let n = 2; await b.stat(b.join(trashRoot, name)); n += 1) name = `${stamp}-${n}-${b.base(target)}`;
  await b.rename(target, b.join(trashRoot, name));
  return name;
}

/** Soft-deletes a file or folder into `<root>/.mambabot-trash/` so mistakes stay recoverable. */
export async function trashItem(b, rawPath) {
  const { target, rel } = await b.resolve(rawPath, { mustExist: true });
  return { path: rel, trashedTo: `${TRASH_DIR}/${await moveToTrash(b, target)}` };
}

/** Direct binary/file upload into a chosen folder inside the root. */
export async function uploadInto(b, dirPath, rawFilename, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_DIRECT_UPLOAD_BYTES) {
    throw new FileError(413, `单文件直传限制 ${MAX_DIRECT_UPLOAD_BYTES / 1048576} MB 以内`);
  }
  const cleanName = basename(String(rawFilename || '').replace(/\\/g, '/').trim()).replace(/[\0/\\]/g, '_');
  if (!cleanName || cleanName === '.' || cleanName === '..') throw new FileError(400, '文件名不合法');
  const dirRel = String(dirPath || '').trim().replace(/^\/+|\/+$/g, '');
  const { target, rel } = await b.resolve(dirRel ? `${dirRel}/${cleanName}` : cleanName);
  const existing = await b.stat(target);
  if (existing && !existing.file) throw new FileError(409, '同名目录已存在');
  await b.mkdirp(b.parent(target));
  await b.writeAtomic(target, buffer, { like: existing });
  const { size, mtime } = await describe(b, target, rel);
  return { path: rel, name: cleanName, size, mtime };
}

// A project's folder on this server.
const local = (projects, key) => new LocalBackend(projects, key);
export const writeFileSafe = (projects, key, rawPath, content, opts) => saveText(local(projects, key), rawPath, content, opts);
export const mkdirSafe = (projects, key, rawPath) => makeDir(local(projects, key), rawPath);
export const moveSafe = (projects, key, from, to) => moveItem(local(projects, key), from, to);
export const trashSafe = (projects, key, rawPath) => trashItem(local(projects, key), rawPath);
export const uploadToDirSafe = (projects, key, dir, name, buffer) => uploadInto(local(projects, key), dir, name, buffer);
