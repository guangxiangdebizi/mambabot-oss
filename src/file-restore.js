// Putting files back as they were: contents, ordinary permission bits, and what a turn made goes to
// the trash. Used by checkpoints.js, which knows how the files were and keeps how they are now first.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hashFile } from './blob-store.js';
import { LocalBackend, moveToTrash } from './file-ops.js';
import { within } from './hostfiles.js';

export const PERMISSIONS = 0o777; // the ordinary bits; what else a mode holds is not ours to set

const missing = (err) => { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err; };

/**
 * How a path is now: { hash, size, mode, mtimeMs } for a file, null when nothing is there, { other }
 * for a folder, a link or a device. `like`: how it was left, which saves reading it when its size and
 * date are still those.
 */
export async function stateOf(path, like = null) {
  const st = await lstat(path).catch(missing);
  if (!st) return null;
  if (!st.isFile()) return { other: true };
  const mode = st.mode & PERMISSIONS;
  if (like?.hash && like.size === st.size && like.mtimeMs === st.mtimeMs) return { hash: like.hash, size: st.size, mode, mtimeMs: st.mtimeMs };
  return { ...(await hashFile(path)), mode, mtimeMs: st.mtimeMs };
}

/** Whether two states are the same to whoever uses the file. A mode nobody recorded matches any. */
export const sameState = (a, b) => (!a || !b ? a === b
  : !a.other && !b.other && a.hash === b.hash && (a.mode === b.mode || a.mode == null || b.mode == null));

/** How many folders on the way to `path` do not exist. */
export async function missingFolders(path) {
  let n = 0;
  for (let dir = dirname(path); dir !== dirname(dir) && !(await lstat(dir).catch(missing)); dir = dirname(dir)) n += 1;
  return n;
}

/** Writes a kept content to `path` whole or not at all, and only if it still is what was kept. */
async function writeBack(path, want, blobs) {
  const mode = want.mode ?? 0o644;
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.mambabot-${randomBytes(6).toString('hex')}`);
  const source = blobs.path(want.hash);
  try {
    await copyFile(source, tmp, constants.COPYFILE_FICLONE);
    if ((await hashFile(tmp)).hash !== want.hash) throw Object.assign(new Error('damaged copy'), { code: 'DAMAGED' });
    await chmod(tmp, mode);
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    // The file may be written but nothing may be made beside it: then into the file itself.
    if (!['EACCES', 'EPERM', 'EROFS'].includes(err.code) || !(await lstat(path).catch(() => null))?.isFile()) throw err;
    if ((await hashFile(source)).hash !== want.hash) throw Object.assign(new Error('damaged copy'), { code: 'DAMAGED' });
    await copyFile(source, path);
    await chmod(path, mode);
  }
}

/** Moves a file to the trash of its folder (`root` when it lies in there) and takes away what folders were made for it. */
async function discard(path, root, dirs) {
  const b = new LocalBackend(null, null);
  b.root = within(path, root) ? root : dirname(path);
  await moveToTrash(b, path);
  let dir = dirname(path);
  for (let n = dirs || 0; n > 0; n -= 1, dir = dirname(dir)) {
    if (!(await rmdir(dir).then(() => true, () => false))) break; // something else is in it: it stays
  }
}

/** Puts one file into the state `want` (null: away). `dirs`: folders the turn made to hold it. */
export async function putBack({ path, want, dirs = 0 }, { root, blobs }) {
  // A folder on the way that has become a link since would lead somewhere else.
  const parent = await realpath(dirname(path)).catch(missing);
  if (parent && resolve(parent) !== resolve(dirname(path))) throw Object.assign(new Error('path leads elsewhere'), { code: 'ELSEWHERE' });
  if (want) await writeBack(path, want, blobs);
  else await discard(path, root, dirs);
}

/** Why a file could not be put back, for the owner. */
export function restoreProblem(err) {
  return {
    EACCES: '没有权限写这个位置', EPERM: '没有权限写这个位置', EROFS: '这个位置是只读的', ENOSPC: '磁盘空间不够',
    DAMAGED: '留下的副本已损坏', ENOENT: '留下的副本不见了', ELSEWHERE: '路径现在指向别的位置', OTHER: '现在是文件夹或链接，不是普通文件',
  }[err.code] || '写入失败';
}
