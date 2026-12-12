// Safe writable project filesystem operations (online edit, mkdir, move/rename, soft-delete trash,
// and direct folder upload). Enforces ProjectStore root boundaries, optimistic mtime concurrency
// locking, atomic writes, and HostFiles secret-file/symlink guards. Zero HTTP imports.
import { mkdir, rename, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HIDDEN_DIRS, SECRET_FILE, secretParts, within } from './hostfiles.js';
import { FileError } from './projects.js';

const MAX_EDIT_BYTES = 2 * 1024 * 1024; // 2 MB inline text edit ceiling
const MAX_DIRECT_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB direct folder upload
const TRASH_DIR = '.mambabot-trash';

/** Resolves a target path that may not exist yet, verifying parent exists inside root & non-secret. */
async function resolveWriteTarget(projects, key, rawPath, { allowMissingLeaf = true } = {}) {
  const root = await realpath(projects.rootDir(key)).catch(() => { throw new FileError(404, '项目目录不存在'); });
  const cleaned = String(rawPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') throw new FileError(400, '路径不能为空');
  if (cleaned.includes('\0') || isAbsolute(cleaned)) throw new FileError(400, '路径格式不合法');
  const joined = resolve(root, cleaned);
  if (!within(joined, root) || joined === root) throw new FileError(403, '只能操作项目目录内的文件');

  const rel = relative(root, joined);
  const parts = rel.split(sep).filter(Boolean);
  if (!parts.length || parts.some((p) => p === '.' || p === '..')) throw new FileError(400, '路径不合法');
  if (parts.some((p) => p === TRASH_DIR || HIDDEN_DIRS.has(p)) || secretParts(parts) || SECRET_FILE.test(parts[parts.length - 1])) {
    throw new FileError(403, '不能修改隐藏目录或敏感凭据文件');
  }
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
  if (!allowMissingLeaf) {
    const real = await realpath(joined).catch(() => { throw new FileError(404, '文件或目录不存在'); });
    if (!within(real, root)) throw new FileError(403, '不能操作项目目录外的文件');
  }
  return { root, target: joined, rel: parts.join('/') };
}

/** Atomic text file save/create with optional optimistic concurrency check (`expectedMtimeMs`). */
export async function writeFileSafe(projects, key, rawPath, content, { expectedMtimeMs = null, createOnly = false } = {}) {
  if (typeof content !== 'string') throw new FileError(400, '文件内容必须是文本');
  if (content.includes('\0')) throw new FileError(400, '不支持编辑二进制内容');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_EDIT_BYTES) throw new FileError(413, `在线编辑限制 ${MAX_EDIT_BYTES / 1048576} MB 以内`);

  const { target, rel } = await resolveWriteTarget(projects, key, rawPath);
  const existing = await stat(target).catch(() => null);
  if (existing) {
    if (createOnly) throw new FileError(409, '文件已存在');
    if (!existing.isFile()) throw new FileError(400, '目标不是普通文件');
    const real = await realpath(target);
    const root = await realpath(projects.rootDir(key));
    if (!within(real, root)) throw new FileError(403, '不能修改指向项目外部的符号链接');
    if (expectedMtimeMs !== null && expectedMtimeMs !== undefined) {
      const curMs = Math.floor(existing.mtimeMs);
      const expMs = Math.floor(Number(expectedMtimeMs));
      if (Number.isFinite(expMs) && Math.abs(curMs - expMs) > 2) {
        throw new FileError(409, '文件刚被 AI 或其他进程修改，请刷新后再保存以防覆盖');
      }
    }
  } else {
    await mkdir(dirname(target), { recursive: true });
  }

  const tmp = `${target}.mambabot-tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  const st = await stat(target);
  return { path: rel, size: st.size, mtime: st.mtime.toISOString(), mtimeMs: Math.floor(st.mtimeMs) };
}

export async function mkdirSafe(projects, key, rawPath) {
  const { target, rel } = await resolveWriteTarget(projects, key, rawPath);
  const existing = await stat(target).catch(() => null);
  if (existing) throw new FileError(409, '同名目录或文件已存在');
  await mkdir(target, { recursive: true });
  return { path: rel };
}

export async function moveSafe(projects, key, fromPath, toPath) {
  const src = await resolveWriteTarget(projects, key, fromPath, { allowMissingLeaf: false });
  const dst = await resolveWriteTarget(projects, key, toPath, { allowMissingLeaf: true });
  if (src.target === dst.target) return { from: src.rel, to: dst.rel };
  if (within(dst.target, src.target)) throw new FileError(400, '不能将目录移动到自身内部');
  if (await stat(dst.target).catch(() => null)) throw new FileError(409, '目标位置已有同名文件或目录');
  await mkdir(dirname(dst.target), { recursive: true });
  await rename(src.target, dst.target);
  return { from: src.rel, to: dst.rel };
}

/** Soft-deletes a file or folder into `<projectRoot>/.mambabot-trash/` so mistakes stay recoverable. */
export async function trashSafe(projects, key, rawPath) {
  const { root, target, rel } = await resolveWriteTarget(projects, key, rawPath, { allowMissingLeaf: false });
  const trashRoot = join(root, TRASH_DIR);
  await mkdir(trashRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = join(trashRoot, `${stamp}-${basename(target)}`);
  await rename(target, dest);
  return { path: rel, trashedTo: `${TRASH_DIR}/${basename(dest)}` };
}

/** Direct binary/file upload into a chosen folder inside the project. */
export async function uploadToDirSafe(projects, key, dirPath, rawFilename, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_DIRECT_UPLOAD_BYTES) {
    throw new FileError(413, `单文件直传限制 ${MAX_DIRECT_UPLOAD_BYTES / 1048576} MB 以内`);
  }
  const cleanName = basename(String(rawFilename || '').replace(/\\/g, '/').trim()).replace(/[\0/\\]/g, '_');
  if (!cleanName || cleanName === '.' || cleanName === '..') throw new FileError(400, '文件名不合法');
  const dirRel = String(dirPath || '').trim().replace(/^\/+|\/+$/g, '');
  const relPath = dirRel ? `${dirRel}/${cleanName}` : cleanName;
  const { target, rel } = await resolveWriteTarget(projects, key, relPath);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.mambabot-up-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, buffer);
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  const st = await stat(target);
  return { path: rel, name: cleanName, size: st.size, mtime: st.mtime.toISOString() };
}
