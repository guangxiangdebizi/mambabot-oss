// File snapshots of a conversation and the way back:
// - `git`: in a Git repository every turn starts with the working tree in an isolated ref
//   (`refs/mambabot/turn-<id>`, through a temporary GIT_INDEX_FILE), which leaves the owner's index,
//   HEAD and history alone.
// - `turn`: elsewhere, what the turn's tools changed, with each file as it was before
//   (turn-files.js), and which files its commands changed without a copy.
// - `undo`: how files were right before something here put them back, so that it can be taken back.
// - `fs`: a snapshot made by hand of the first 300 small files of a folder; until 0.43 every turn
//   outside Git started with one.
// Contents are kept once, by hash (blob-store.js); `collect` clears out what nothing refers to.
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { BlobStore } from './blob-store.js';
import { missingFolders, putBack, restoreProblem, sameState, stateOf } from './file-restore.js';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { HIDDEN_DIRS, SECRET_FILE } from './hostfiles.js';
import { sanitizeChildEnv } from './proc.js';
import { GIT_SAFE, isGitRepo } from './project-git.js';
import { textDiff } from './text-diff.js';

const execFileAsync = promisify(execFile);
// Entries kept per chat (AW_CHECKPOINTS). Undoing is for recent work, and every entry keeps its files
// as they once were: a chat of hundreds of turns would keep hundreds of versions of the same file.
export const KEEP_ENTRIES = 30;
// What a snapshot made by hand may hold. It copies before anybody knows what will change, so it stays small.
const MAX_SNAPSHOT_FILES = 300;
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DIFF = 120000;
/** Left out when a folder is walked: version control, credentials, and what tools make by themselves. */
export const SKIP_DIRS = new Set([...HIDDEN_DIRS, 'node_modules', '.mambabot-trash', 'dist', 'build', '.next', '__pycache__']);

const notFound = () => Object.assign(new Error('找不到该轮次的文件快照'), { status: 404 });
const folderGone = () => Object.assign(new Error('这个文件夹已经不在了'), { status: 409 });
const tracked = (cp) => cp.kind === 'turn' || cp.kind === 'undo';

/** What happened to a file between two states of it. */
const changeOf = ({ before, after }) => (!before ? 'created' : !after ? 'deleted' : before.hash === after.hash ? 'mode' : 'changed');

/** The line in which git says what went wrong; warnings may stand before it. */
const reasonIn = (text) => { const lines = text.trim().split('\n'); return lines.find((l) => /^(error|fatal):/.test(l)) || lines[0]; };

async function git(cwd, args, extraEnv = {}) {
  // Snapshots are taken behind the owner's back, so they do not set off the project's hooks.
  const res = await execFileAsync('git', [...GIT_SAFE, '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    env: sanitizeChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...extraEnv }),
  }).catch((err) => { throw new Error(err.killed ? 'git 太久没有回应' : reasonIn(String(err.stderr || err.message))); });
  return res.stdout.trim();
}

export class CheckpointStore {
  /** @param onChange  (convId) → its list of entries is another one now */
  constructor(dataDir, { keepEntries = KEEP_ENTRIES, onChange = () => {} } = {}) {
    this.keepEntries = keepEntries;
    this.onChange = onChange;
    this.root = join(dataDir, 'checkpoints');
    this.blobsDir = join(this.root, 'blobs');
    this.blobs = new BlobStore(this.blobsDir);
    this.inFlight = new Set();
    this.closed = false;
    this.last = Promise.resolve();
  }

  async flush() {
    this.closed = true;
    await Promise.allSettled([...this.inFlight]);
    await this.last;
  }

  async init() {
    await ensurePrivateDir(this.root);
    await ensurePrivateDir(this.blobsDir);
  }

  /**
   * One at a time: whatever adds contents and then the entry that refers to them, and `collect`,
   * which would otherwise take a content away between the two.
   */
  exclusive(fn) {
    const mine = this.last.then(fn);
    this.last = mine.catch(() => {});
    return mine;
  }

  indexPath(convId) {
    return join(this.root, `${convId}.json`);
  }

  async list(convId) {
    const data = await readJson(this.indexPath(convId), { items: [] });
    // A full one from before `partial` was recorded left files out too, as far as anyone knows.
    return (Array.isArray(data?.items) ? data.items : []).map((x) => (x.kind === 'fs' && x.fileCount >= MAX_SNAPSHOT_FILES ? { ...x, partial: true } : x));
  }

  async saveList(convId, items) {
    await ensurePrivateDir(this.root);
    await writeJsonAtomic(this.indexPath(convId), { items: items.slice(-this.keepEntries) });
  }

  /** Adds an entry, in place of one of the same id. Inside `exclusive`, with the contents it refers to. */
  async append(convId, entry, { previous, notify = true } = {}) {
    const items = previous ?? await this.list(convId);
    await this.saveList(convId, [...items.filter((x) => x.msgId !== entry.msgId), entry]);
    if (notify) this.onChange(convId);
  }

  async find(convId, msgId) {
    const cp = (await this.list(convId)).find((x) => x.msgId === msgId);
    if (!cp) throw notFound();
    return cp;
  }

  /** The entries for the page: what each is and which files it is about, without their contents. */
  async overview(convId) {
    return (await this.list(convId)).map((cp) => {
      if (!tracked(cp)) return { ...cp, files: undefined };
      const { touched, ...rest } = cp;
      return {
        ...rest, files: Object.entries(cp.files).map(([path, f]) => ({ path, change: changeOf(f), ...(f.base ? { base: f.base } : {}) })),
        ...(touched ? { touched: { count: touched.count, shared: Boolean(touched.shared), unfinished: Boolean(touched.unfinished) } } : {}),
      };
    });
  }

  /**
   * Creates a non-polluting workspace snapshot tied to a conversation turn (`msgId`). Null when the
   * folder is not there; rejects with the reason when Git cannot take one.
   */
  async capture({ convId, msgId, cwd, label = '' }) {
    if (this.closed || !convId || !msgId || !cwd) return null;
    const p = this._capture({ convId, msgId, cwd, label });
    this.inFlight.add(p);
    try { return await p; } finally { this.inFlight.delete(p); }
  }

  async _capture({ convId, msgId, cwd, label = '' }) {
    if (this.closed) return null;
    await this.init();
    const okDir = await stat(cwd).then((s) => s.isDirectory(), () => false);
    if (!okDir || this.closed) return null;

    const gitMode = await isGitRepo(cwd);
    if (this.closed) return null;
    let rec;
    if (gitMode) {
      rec = await this.captureGit({ convId, msgId, cwd, label });
    } else {
      rec = await this.exclusive(async () => {
        const made = await this.captureFs({ convId, msgId, cwd, label });
        if (!this.closed) await this.append(convId, made);
        return made;
      });
    }
    if (!rec || this.closed) return null;
    if (gitMode) await this.exclusive(() => this.append(convId, rec));
    return rec;
  }

  async captureGit({ convId, msgId, cwd, label }) {
    const tmp = await mkdtemp(join(tmpdir(), 'mb-idx-'));
    const idxFile = join(tmp, 'index');
    try {
      const env = {
        GIT_INDEX_FILE: idxFile,
        GIT_AUTHOR_NAME: 'MambaBot Checkpoint',
        GIT_AUTHOR_EMAIL: 'checkpoint@mambabot.local',
        GIT_COMMITTER_NAME: 'MambaBot Checkpoint',
        GIT_COMMITTER_EMAIL: 'checkpoint@mambabot.local',
      };
      await git(cwd, ['add', '-A'], env);
      const tree = await git(cwd, ['write-tree'], env);
      const commit = await git(cwd, ['commit-tree', tree, '-m', `MambaBot turn ${msgId}: ${label.slice(0, 60)}`], env);
      const refName = `refs/mambabot/turn-${msgId.replace(/[^A-Za-z0-9._-]/g, '')}`;
      await git(cwd, ['update-ref', refName, commit], env);
      return {
        msgId, convId, cwd, kind: 'git', ref: refName, commit, tree,
        label: String(label || '').slice(0, 80), createdAt: new Date().toISOString(),
      };
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  async captureFs({ convId, msgId, cwd, label }) {
    const files = {};
    let count = 0;
    let partial = false; // there was more than a snapshot holds
    const walk = async (dir) => {
      if (count >= MAX_SNAPSHOT_FILES) partial = true;
      if (this.closed || partial) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (count >= MAX_SNAPSHOT_FILES) partial = true;
        if (this.closed || partial) break;
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue;
          await walk(join(dir, e.name));
        } else if (e.isFile()) {
          if (SECRET_FILE.test(e.name)) continue;
          const full = join(dir, e.name);
          const st = await stat(full).catch(() => null);
          if (!st || st.size > MAX_SNAPSHOT_FILE_BYTES) continue;
          const buf = await readFile(full).catch(() => null);
          if (!buf) continue;
          files[relative(cwd, full).replace(/\\/g, '/')] = (await this.blobs.put(buf)).hash;
          count += 1;
        }
      }
    };
    await walk(cwd);
    return {
      msgId, convId, cwd, kind: 'fs', fileCount: count, ...(partial ? { partial } : {}), files,
      label: String(label || '').slice(0, 80), createdAt: new Date().toISOString(),
    };
  }

  /**
   * One entry with how its files are now: `now` is 'same' (as the turn left them), 'before' (as they
   * were before it: nothing to put back), 'since' (changed again) or 'other' (no file any more).
   */
  async detail(convId, msgId) {
    const cp = await this.find(convId, msgId);
    if (!tracked(cp)) return { ...cp, files: undefined };
    const root = await realpath(cp.cwd).catch(() => cp.cwd);
    const files = [];
    for (const [path, f] of Object.entries(cp.files)) {
      const now = await stateOf(resolve(root, path), f.after).catch(() => ({ other: true }));
      files.push({
        path, change: changeOf(f), ...(f.base ? { base: f.base } : {}), size: (f.after || f.before).size,
        now: now?.other ? 'other' : sameState(now, f.before) ? 'before' : sameState(now, f.after) ? 'same' : 'since',
      });
    }
    const list = cp.touched?.list && await this.blobs.read(cp.touched.list).then((data) => JSON.parse(data), () => []);
    return { ...cp, files, ...(cp.touched ? { touched: { ...cp.touched, list } } : {}) };
  }

  /** What changed since checkpoint `msgId`; for a tracked turn what it did to the file `path`. */
  async diff(convId, msgId, path = null) {
    const cp = await this.find(convId, msgId);
    if (cp.kind === 'git') {
      const tmp = await mkdtemp(join(tmpdir(), 'mb-diff-'));
      try {
        const env = { GIT_INDEX_FILE: join(tmp, 'index') };
        await git(cp.cwd, ['add', '-A'], env);
        const curTree = await git(cp.cwd, ['write-tree'], env);
        const diffText = await git(cp.cwd, ['diff', '--no-color', cp.tree, curTree], env);
        return { checkpoint: cp, diff: diffText.slice(0, MAX_DIFF), truncated: diffText.length > MAX_DIFF };
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (tracked(cp)) return this.fileDiff(cp, path);
    const changed = [];
    for (const [rel, hash] of Object.entries(cp.files || {})) {
      const same = await this.blobs.matches(join(cp.cwd, rel), hash).catch(() => null);
      if (same === null) changed.push(`D ${rel}`);
      else if (!same) changed.push(`M ${rel}`);
    }
    return { checkpoint: cp, diff: changed.join('\n') || '（工作区文件与该快照一致）', truncated: false };
  }

  async fileDiff(cp, path) {
    const f = path && Object.hasOwn(cp.files, path) ? cp.files[path] : null;
    if (!f) throw Object.assign(new Error('这一轮没有改过这个文件'), { status: 404 });
    const file = resolve(await realpath(cp.cwd).catch(() => cp.cwd), path);
    let after = null;
    let since = false;
    if (f.after) {
      // How the turn left it is the file itself, or what a later turn found there; else what it is by now.
      const now = await stateOf(file, f.after).catch(() => null);
      after = file;
      if (now?.hash !== f.after.hash) {
        if (await this.blobs.has(f.after.hash)) after = this.blobs.path(f.after.hash);
        else { since = true; if (!now?.hash) after = null; }
      }
    }
    const { text = '', truncated = false, binary = false } = await textDiff(f.before && this.blobs.path(f.before.hash), after);
    return {
      path, change: changeOf(f), diff: text, truncated, binary, since,
      sizes: [f.before?.size ?? null, f.after?.size ?? null], modes: [f.before?.mode ?? null, f.after?.mode ?? null],
    };
  }

  /**
   * Puts the files back as they were at checkpoint `msgId`. How they are now is kept first, as an
   * entry of its own, so that this can be taken back as well.
   */
  async revert(convId, msgId) {
    const cp = await this.find(convId, msgId);
    if (cp.kind === 'git') {
      const kept = await this.capture({ convId, msgId: `pre-revert-${Date.now()}`, cwd: cp.cwd, label: `回滚前自动备份 (${cp.msgId.slice(0, 8)})` })
        .catch((err) => { throw new Error(`现在的样子没能先留一份，所以没有回滚：${err.message}`); });
      if (!kept) throw folderGone();
      await git(cp.cwd, ['read-tree', '--reset', '-u', cp.tree]);
      return { ok: true, restored: cp.msgId, kind: 'git' };
    }
    const wanted = Object.entries(cp.files || {})
      .map(([path, f]) => (tracked(cp) ? { path, want: f.before, dirs: f.dirs } : { path, want: { hash: f } }));
    return this.exclusive(() => this.restore(cp, wanted));
  }

  async restore(cp, wanted) {
    const root = await realpath(cp.cwd).catch(() => { throw folderGone(); });
    const failed = [];
    const plan = [];
    for (const { path, want, dirs } of wanted) {
      const file = resolve(root, path);
      try {
        const now = await stateOf(file);
        if (now?.other) throw Object.assign(new Error('not a file'), { code: 'OTHER' });
        if (sameState(now, want)) continue;
        if (want && !(await this.blobs.has(want.hash))) throw Object.assign(new Error('no copy'), { code: 'ENOENT' });
        plan.push({ path, file, now, want, dirs, makes: now ? 0 : await missingFolders(file) });
      } catch (err) { failed.push({ path, why: restoreProblem(err) }); }
    }
    let undo = null;
    let previous;
    if (plan.length) {
      undo = {
        msgId: `undo-${Date.now().toString(36)}-${cp.msgId.slice(0, 8)}`, convId: cp.convId, cwd: cp.cwd, kind: 'undo',
        of: { msgId: cp.msgId, kind: cp.kind, label: cp.label, createdAt: cp.createdAt }, label: cp.label, createdAt: new Date().toISOString(), files: {},
        ...(cp.kind === 'undo' && !cp.redo ? { redo: true } : {}), // taking back an undo does the changes again
      };
      for (const { path, file, now, want, makes } of plan) {
        if (now) Object.assign(now, await this.blobs.add(file, { hint: now }));
        undo.files[path] = { before: now, after: want, ...(makes ? { dirs: makes } : {}) };
      }
      // Persist the recovery copy before changing anything. Only announce what was applied.
      previous = await this.list(cp.convId);
      await this.append(cp.convId, undo, { previous, notify: false });
    }
    const done = { restoredFiles: 0, trashed: 0 };
    for (const { path, file, now, want, dirs } of plan) {
      try {
        await putBack({ path: file, expected: now, want, dirs }, { root, blobs: this.blobs });
        done[want ? 'restoredFiles' : 'trashed'] += 1;
      } catch (err) {
        failed.push({ path, why: restoreProblem(err) });
        if (!err.keepUndo) delete undo.files[path];
      }
    }
    const kept = undo ? Object.keys(undo.files).length : 0;
    if (kept < plan.length) {
      if (!kept) undo = null;
      await this.saveList(cp.convId, undo ? [...previous, undo] : previous);
    }
    if (undo) this.onChange(cp.convId); // now the files are as the entry says
    return { ok: true, restored: cp.msgId, kind: cp.kind, ...done, failed, undoId: undo?.msgId || null, partial: Boolean(cp.partial) };
  }

  /**
   * Once a day: drops the entries of chats that are gone (`exists(convId)` tells) and every content
   * whose hash is in no index. It goes by the text of the files, so one of an older format, or a
   * damaged one that was set aside, still protects what it names. One that cannot be read stops it.
   */
  collect(exists) {
    return this.exclusive(async () => {
      const wanted = new Set();
      for (const e of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
        const at = e.isFile() ? e.name.indexOf('.json') : -1;
        if (at < 0) continue;
        const path = join(this.root, e.name);
        if (!exists(e.name.slice(0, at))) await unlink(path);
        else for (const hash of (await readFile(path, 'latin1')).match(/[0-9a-f]{64}/g) || []) wanted.add(hash);
      }
      return this.blobs.sweep(wanted);
    });
  }
}
