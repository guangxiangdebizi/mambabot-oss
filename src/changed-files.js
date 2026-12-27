// Which files in a folder changed since a point in time: how a turn's commands show what they did,
// as nobody says it for them. Looking at every file of a large folder takes a while, so it is done on
// a thread of its own and the server goes on answering.
//
// It goes by the change time (ctime), which every write, rename and chmod sets and nobody can set
// back: an unpacked archive keeps the old modification times of its files. What a command deleted
// leaves nothing to look at.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

// Longer than any local folder takes. A network drive that stopped answering ends here.
const LIMIT_MS = 2 * 60 * 1000;

/**
 * Walks `dir` without following links or leaving its file system. Returns `[{ path, count?, moved? }]`:
 * a folder made in that time is one entry with the number of files in it, a folder that only got
 * another name or place is one marked `moved`. Left out: `known` files (accounted for already),
 * `skip` folders (absolute) and every folder called one of `skipNames`.
 */
export function walkChanged({ dir, since, until = Infinity, known = [], skip = [], skipNames = [] }) {
  const accounted = new Set(known);
  const closed = new Set(skip);
  const names = new Set(skipNames);
  // ISO turn boundaries are inclusive whole milliseconds; stat can report a
  // fraction of the last one. Preserve an explicitly higher-precision bound.
  const during = Number.isInteger(until)
    ? (ms) => ms >= since && ms < until + 1
    : (ms) => ms >= since && ms <= until;
  const found = [];
  const look = (path) => { try { return lstatSync(path); } catch { return null; } };
  const root = look(dir);
  // [folder, the entry of the new folder it lies in]
  const open = root?.isDirectory() ? [[dir, null]] : [];
  while (open.length) {
    const [folder, made] = open.pop();
    let entries = [];
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { /* not ours to read, or gone */ }
    for (const e of entries) {
      const path = join(folder, e.name);
      if (e.isDirectory()) {
        if (names.has(e.name) || closed.has(path)) continue;
        const st = look(path);
        if (!st || st.dev !== root.dev) continue;
        let inside = made;
        if (!inside && during(st.birthtimeMs)) {
          inside = { path, count: 0 };
          found.push(inside);
        } else if (!inside && during(st.ctimeMs) && !during(st.mtimeMs)) {
          found.push({ path, moved: true }); // what comes and goes in a folder sets both
        }
        open.push([path, inside]);
      } else if (e.isFile() && !accounted.has(path)) {
        if (made) made.count += 1;
        else if (during(look(path)?.ctimeMs ?? -1)) found.push({ path });
      }
    }
  }
  return found.filter((f) => f.count !== 0).sort((a, b) => (a.path < b.path ? -1 : 1));
}

if (!isMainThread && workerData?.changedFiles) parentPort.postMessage(walkChanged(workerData.changedFiles));

let last = Promise.resolve();

/** walkChanged on a thread, one at a time; null when it could not be finished. `signal` gives it up. */
export function changedFiles(what, { signal = null, limitMs = LIMIT_MS } = {}) {
  const mine = last.then(() => new Promise((resolve) => {
    if (signal?.aborted) { resolve(null); return; }
    const worker = new Worker(new URL(import.meta.url), { workerData: { changedFiles: what }, execArgv: [] });
    let over = false; // it exits after its answer: the first word counts
    const end = (value) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
      worker.terminate().catch(() => {}).then(() => resolve(value));
    };
    const giveUp = () => end(null);
    const timer = setTimeout(giveUp, limitMs);
    signal?.addEventListener('abort', giveUp);
    worker.once('message', end);
    worker.once('error', giveUp);
    worker.once('exit', giveUp);
  }));
  last = mine.catch(() => {});
  return mine;
}
