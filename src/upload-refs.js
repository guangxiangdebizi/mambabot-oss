// Which uploads the texts kept here still mention. An upload's id is a UUID, so finding it anywhere in
// a text settles that the text is about it, whatever that text is and whatever it looks like. There
// may be hundreds of megabytes to go through, so it runs off the main thread.
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { nativeMentions } from './upload-refs-native.js';

const LENGTH = 36;
const DASHES = new Set([8, 13, 18, 23]);
// What a byte can be in an id: 1 a digit or a–f, 2 a dash, 0 nothing.
const KIND = new Uint8Array(256);
for (const c of '0123456789abcdef') KIND[c.charCodeAt(0)] = 1;
KIND['-'.charCodeAt(0)] = 2;
const BLOCK = 4 * 1024 * 1024; // read at once, so that memory does not grow with the largest file

/** Adds the ids of `wanted` that occur in the first `size` bytes to `found`. */
export function idsIn(bytes, size, wanted, found) {
  // A byte that cannot be in an id rules out every place that would cover it, so most of a text is skipped.
  for (let end = LENGTH - 1; end < size;) {
    let k = LENGTH - 1;
    while (k >= 0 && KIND[bytes[end - LENGTH + 1 + k]] === (DASHES.has(k) ? 2 : 1)) k -= 1;
    if (k < 0) {
      const id = bytes.toString('latin1', end - LENGTH + 1, end + 1);
      if (wanted.has(id)) found.add(id);
      end += 1; // the end of one can be the start of another
    } else end += KIND[bytes[end - LENGTH + 1 + k]] ? 1 : k + 1;
  }
}

function idsOfFile(path, wanted, buffer) {
  const found = new Set();
  const fd = openSync(path, 'r');
  try {
    let kept = 0; // an id may lie across two blocks
    for (;;) {
      const got = readSync(fd, buffer, kept, buffer.length - kept, null);
      if (!got) break;
      const size = kept + got;
      idsIn(buffer, size, wanted, found);
      kept = Math.min(LENGTH - 1, size);
      buffer.copyWithin(0, size - kept, size);
    }
  } finally { closeSync(fd); }
  return [...found];
}

/**
 * Every file under `path`, or the file itself. `leave`: names passed over, together with what a write of
 * such a file has beside it (`name.….tmp`); `only`: what the names of files must match, folders are not entered.
 */
function* filesUnder({ path, leave = [], only = null }, top = true) {
  let entries;
  try {
    if (top && statSync(path).isFile()) { yield path; return; }
    entries = readdirSync(path, { withFileTypes: true });
  } catch { return; }
  for (const e of entries) {
    if (top && leave.some((name) => e.name === name || e.name.startsWith(`${name}.`))) continue;
    const full = join(path, e.name);
    if (e.isDirectory()) { if (!only) yield* filesUnder({ path: full }, false); }
    else if (e.isFile() && (!only || new RegExp(only, 'i').test(e.name))) yield full;
  }
}

/**
 * @param places  [{ path, leave?, only? }]: files and folders to look through
 * @param ids  the uploads to look for
 * @returns [[file, ids in it]], and in `unread` what could not be looked at
 */
export function mentionsIn({ places, ids }) {
  const wanted = new Set(ids);
  const buffer = Buffer.allocUnsafe(BLOCK);
  const files = [];
  const unread = [];
  for (const place of places) {
    for (const path of filesUnder(place)) {
      try {
        const found = idsOfFile(path, wanted, buffer);
        if (found.length) files.push([path, found]);
      } catch (err) { if (err.code !== 'ENOENT') unread.push(path); }
    }
  }
  return { files, unread };
}

/* ---------- where a shown file came from ---------- */

const PATHS = /"(?:path|Path|file_path)"\s*:\s*("(?:[^"\\]|\\.)*")/g;
const nameOf = (path) => path.split(/[\\/]/).pop();

/** The path a reply's tool call gave for the file it showed as `name`, the call nearest to it. */
function shownFrom(parts, at, name) {
  for (const p of [...parts.slice(0, at).reverse(), ...parts.slice(at + 1)]) {
    if (p.type !== 'tool' || !p.detail) continue;
    for (const [, text] of String(p.detail).matchAll(PATHS)) {
      let path;
      try { path = JSON.parse(text); } catch { continue; }
      if (nameOf(path) === name) return path;
    }
  }
  return null;
}

/**
 * Entries from before the index noted it (`from` in uploads.js): the messages that show a file say
 * where it lay. `files`: [[conversation file, ids]]. Returns [[id, { path, machine? }]].
 */
export function originsIn(files) {
  const origins = new Map();
  for (const [file, ids] of files) {
    let conv;
    try { conv = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    const wanted = new Set(ids);
    for (const m of conv.messages || []) {
      const note = (id, path) => {
        if (!path || !wanted.has(id) || origins.has(id)) return;
        const here = m.machine || isAbsolute(path) || !conv.cwd ? path : resolve(conv.cwd, path);
        origins.set(id, { path: here, ...(m.machine ? { machine: m.machine } : {}) });
      };
      // The key of a copied picture is what the reply wrote for it.
      for (const [ref, a] of Object.entries(m.media || {})) note(a?.id, ref.replace(/^file:\/\//, ''));
      (m.parts || []).forEach((p, i) => { if (p.type === 'file' && wanted.has(p.attachment?.id)) note(p.attachment.id, shownFrom(m.parts, i, p.attachment.name)); });
    }
  }
  return [...origins];
}

/* ---------- on a thread of its own ---------- */

const JOBS = { mentionsIn, originsIn };
if (!isMainThread && workerData?.uploadRefs) parentPort.postMessage(JOBS[workerData.uploadRefs.job](workerData.uploadRefs.what));

function onThread(job, what) {
  return new Promise((done, failed) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { uploadRefs: { job, what } }, execArgv: [] });
    worker.once('message', done);
    worker.once('error', failed);
    worker.once('exit', () => failed(new Error(`${basename(import.meta.url)} 意外中断`))); // after a message it no longer counts
  });
}

export const findMentions = async (what) => (await nativeMentions(what)) ?? onThread('mentionsIn', what);
export const findOrigins = (files) => (files.length ? onThread('originsIn', files) : Promise.resolve([]));
