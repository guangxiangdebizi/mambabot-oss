// File contents kept under their SHA-256, each once. A blob is made beside its place and then named,
// so one that is there is whole, and nothing ever writes into it.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir } from './fsutil.js';

const HASH = /^[0-9a-f]{64}$/;
const BLOCK = 256 * 1024;

/** { hash, size } of a file, read piece by piece: it may be large. */
export async function hashFile(path, estimate) {
  const file = await open(path, 'r');
  try { return await digest(file, estimate); } finally { await file.close(); }
}

// update() consumes the bytes synchronously. Reuse one buffer even for multi-gigabyte files.
async function digest(file, estimate = BLOCK) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(BLOCK, Math.max(4096, estimate)));
  let size = 0;
  for (;;) {
    const { bytesRead } = await file.read(chunk);
    if (!bytesRead) break;
    hash.update(chunk.subarray(0, bytesRead));
    size += bytesRead;
  }
  return { hash: hash.digest('hex'), size };
}

export class BlobStore {
  constructor(dir) { this.dir = dir; }

  path(hash) {
    if (!HASH.test(hash)) throw new Error(`不是内容编号：${hash}`);
    return join(this.dir, hash);
  }

  // A blob can be missing or damaged. Its name and size alone are never proof of its content.
  async #verified(hash, sizeMatches) {
    if (!HASH.test(hash)) return false;
    const path = this.path(hash);
    const st = await lstat(path).catch(() => null);
    if (!st?.isFile() || !sizeMatches(st.size)) return false;
    const stored = await hashFile(path, st.size).catch(() => null);
    return stored?.hash === hash && sizeMatches(stored.size);
  }

  /** A small file captured by hand can grow arbitrarily large. A verified smaller original settles
   * the comparison without reading the larger file. Even an old snapshot with no blob still works. */
  async matches(path, hash) {
    const file = await open(path, 'r');
    try {
      const st = await file.stat();
      if (st.isFile() && st.size > BLOCK && await this.#verified(hash, (size) => size < st.size)) return false;
      return (await digest(file, st.size)).hash === hash;
    } finally { await file.close(); }
  }

  /**
   * Keeps the content of a file as it is now: { hash, size }. `own`: a private copy that nobody writes
   * to any more, which can lend its own space. A revert has just read the file to plan its undo:
   * use that hash as a hint only. Its contents may have changed again, or the old blob be damaged.
   */
  async add(file, { own = false, hint = null } = {}) {
    if (hint && await this.#verified(hint.hash, (size) => size === hint.size)) {
      const now = await hashFile(file, hint.size);
      if (now.hash === hint.hash) return now;
    }
    await ensurePrivateDir(this.dir);
    const tmp = join(this.dir, `.${randomBytes(6).toString('hex')}`);
    try {
      if (!own || !(await link(file, tmp).then(() => true, () => false))) await copyFile(file, tmp, constants.COPYFILE_FICLONE);
      const { hash, size } = await hashFile(tmp);
      await this.#place(tmp, hash, size, { replace: Boolean(hint) });
      return { hash, size };
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  async put(data) {
    const hash = createHash('sha256').update(data).digest('hex');
    if ((await stat(this.path(hash)).catch(() => null))?.size === data.length) return { hash, size: data.length };
    await ensurePrivateDir(this.dir);
    const tmp = join(this.dir, `.${randomBytes(6).toString('hex')}`);
    try {
      await writeFile(tmp, data);
      await this.#place(tmp, hash, data.length);
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return { hash, size: data.length };
  }

  async #place(tmp, hash, size, { replace = false } = {}) {
    // A missing or damaged undo candidate needs a fresh copy even if the size still matches.
    if (!replace && (await stat(this.path(hash)).catch(() => null))?.size === size) return;
    await chmod(tmp, 0o600);
    await rename(tmp, this.path(hash));
  }

  read(hash) { return readFile(this.path(hash)); }

  async has(hash) { return Boolean(await stat(this.path(hash)).catch(() => null)); }

  /** Removes everything `wanted` does not name. Nothing may be added meanwhile (CheckpointStore.exclusive). */
  async sweep(wanted) {
    const freed = { files: 0, bytes: 0 };
    for (const name of await readdir(this.dir).catch(() => [])) {
      if (wanted.has(name)) continue;
      const path = join(this.dir, name);
      const { size = 0 } = await stat(path).catch(() => ({}));
      await unlink(path).then(() => { freed.files += 1; freed.bytes += size; }, () => {});
    }
    return freed;
  }
}
