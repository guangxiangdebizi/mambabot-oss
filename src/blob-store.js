// File contents kept under their SHA-256, each once. A blob is made beside its place and then named,
// so one that is there is whole, and nothing ever writes into it.
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, link, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir } from './fsutil.js';

const HASH = /^[0-9a-f]{64}$/;

/** { hash, size } of a file, read piece by piece: it may be large. */
export async function hashFile(path) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { hash: hash.digest('hex'), size };
}

export class BlobStore {
  constructor(dir) { this.dir = dir; }

  path(hash) {
    if (!HASH.test(hash)) throw new Error(`不是内容编号：${hash}`);
    return join(this.dir, hash);
  }

  /**
   * Keeps the content of a file as it is now: { hash, size }. `own`: a private copy that nobody writes
   * to any more, which can lend its own space; of any other file a copy is made.
   */
  async add(file, { own = false } = {}) {
    await ensurePrivateDir(this.dir);
    const tmp = join(this.dir, `.${randomBytes(6).toString('hex')}`);
    try {
      if (!own || !(await link(file, tmp).then(() => true, () => false))) await copyFile(file, tmp, constants.COPYFILE_FICLONE);
      const { hash, size } = await hashFile(tmp);
      await this.#place(tmp, hash, size);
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

  async #place(tmp, hash, size) {
    // One of another size was cut short when the disk was full: replaced.
    if ((await stat(this.path(hash)).catch(() => null))?.size === size) return;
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
