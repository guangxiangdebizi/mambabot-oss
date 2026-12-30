import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

export async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/**
 * What nothing here fills up of its own accord, in bytes, for a disk as `statfs` describes it: with
 * less than that free the owner is told (service-health.js). A tenth of a small disk.
 */
export const diskReserve = (s) => Math.min(3 * 1024 ** 3, s.blocks * s.bsize * 0.1);

/* ---------- damaged state files ---------- */

// Data directories whose files may be taken back from a snapshot: dir -> { snapshots, damaged }.
const guarded = new Map();

/**
 * From now on a state file under `dir` that cannot be read (a power cut, a full disk, a slip of
 * the hand) no longer keeps the service from starting: the file is set aside as `<name>.damaged-<time>`
 * and its latest copy under `snapshots` (snapshots.js) takes its place, or the defaults do.
 * Returns the list such files are noted in, for the owner to be told. Never for credentials: a
 * second factor that cannot be read must not turn into none.
 */
export function guardStateFiles(dir, snapshots) {
  const damaged = [];
  guarded.set(resolve(dir), { snapshots, damaged });
  return damaged;
}

async function takeBack(path, err) {
  const full = resolve(path);
  const [dir, guard] = [...guarded].find(([d]) => full.startsWith(d + sep)) || [];
  if (!guard) throw err;
  const name = relative(dir, full);
  await rename(full, `${full}.damaged-${new Date().toISOString().replace(/[:.]/g, '')}`).catch(() => {});
  const days = (await readdir(guard.snapshots).catch(() => [])).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort().reverse();
  for (const day of days) {
    try {
      const data = await readFile(join(guard.snapshots, day, name));
      const value = JSON.parse(data.toString('utf8'));
      await writeAtomic(full, data); // in its place again: read later, and at the next start
      guard.damaged.push({ name, from: day });
      return { value, bytes: data.length };
    } catch { /* not in that one, or damaged there too */ }
  }
  guard.damaged.push({ name, from: null });
  return null;
}

/** A state file's value with its size on disk; null when there is none. */
export async function readState(path) {
  let data;
  try { data = await readFile(path); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try { return { value: JSON.parse(data.toString('utf8')), bytes: data.length }; } catch (err) { return takeBack(path, err); }
}

export async function readJson(path, fallback = null) {
  const found = await readState(path);
  return found ? found.value : fallback;
}

/* ---------- writing ---------- */

const writing = new Map(); // path -> { data, promise } of the write that waits for the one under way, or null

/**
 * Writes to a temp file in the same directory, then renames it, so a crash never leaves half a
 * file. The data is on the disk before the name is: otherwise a power cut could leave the new
 * name on an empty file. Writes to one path happen one after another, with the value of the moment
 * they were asked for: the last one is what stays, and those it overtook before they began are
 * done with it. Resolves to the size written.
 */
export async function writeJsonAtomic(path, value) {
  return writeAtomic(path, JSON.stringify(value));
}

/** The same for a file that is text. */
export async function writeAtomic(path, text) {
  const data = Buffer.from(text);
  const waiting = writing.get(path);
  if (waiting) { waiting.data = data; return waiting.promise; } // not begun: the newer value goes instead
  if (waiting === undefined) return begin(path, data);
  const next = { data, promise: null };
  next.promise = under.get(path).catch(() => {}).then(() => begin(path, next.data));
  writing.set(path, next);
  return next.promise;
}

const under = new Map(); // path -> the write under way

function begin(path, data) {
  const write = replaceFile(path, data);
  writing.set(path, null);
  under.set(path, write);
  const done = () => { if (under.get(path) === write && !writing.get(path)) { under.delete(path); writing.delete(path); } };
  write.then(done, done);
  return write;
}

async function replaceFile(path, data) {
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const file = await open(tmp, 'w', 0o600);
    try {
      await file.writeFile(data);
      await file.datasync();
    } finally { await file.close(); }
    await replace(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {}); // a full disk is not helped by what did not fit
    throw err;
  }
  return data.length;
}

/** Windows refuses to replace a file that somebody reads at this moment: asked again for half a second. */
async function replace(from, to) {
  for (let pause = 8; ; pause *= 2) {
    try { return await rename(from, to); } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || pause > 256) throw err;
      await new Promise((ok) => { setTimeout(ok, pause); });
    }
  }
}

/** Removes what a write left behind when the process was ended in the middle of it. */
export async function sweepTemp(dir) {
  const names = await readdir(dir).catch(() => []);
  await Promise.all(names.filter((n) => /\.[0-9a-f]{8}\.tmp$/.test(n)).map((n) => unlink(join(dir, n)).catch(() => {})));
}
