// What a turn under way does to files, so that it can be undone afterwards (checkpoints.js).
//
// A copy shows how the turn found a file only if nothing had changed the file by then, and the file
// itself tells: every write, rename and chmod sets its change time (ctime), and nothing can set it
// back. So a copy counts as the file's state at the start when its ctime, looked at after copying,
// lies before the turn.
//
// A copy is made as soon as a tool names a path, once per file and turn:
// - Claude Code asks before it changes a file and waits for the answer (claude-files.js): `before`.
// - Codex and ACP agents only tell, often when the change is made already (codex-files.js,
//   acp-files.js): `named` tries at once, and where it came too late `rebuilt` works the earlier
//   content out from the change the tool reports.
// What commands change has a copy only if a tool named the file before. The rest is found by its
// date when the turn is over (changed-files.js) and listed as what cannot be undone.
//
// Until the reply ends all of it lies in `checkpoints/open/<reply>`, so it outlives a restart.
import { constants } from 'node:fs';
import { copyFile, lstat, readFile, readdir, realpath, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { changedFiles } from './changed-files.js';
import { SKIP_DIRS } from './checkpoints.js';
import { PERMISSIONS, missingFolders, sameState, stateOf } from './file-restore.js';
import { diskReserve, ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { secretParts, within } from './hostfiles.js';
import { isGitRepo } from './project-git.js';

// A tool waits this long for a copy at most, and so does the end of the turn: a network drive that
// stopped answering, or a file of many gigabytes where the disk cannot share space, holds up nobody.
const WAIT_MS = 30 * 1000;
// What is being copied when the server ends may finish, if it does so at once. The rest is copied by
// the next server: the tool that waits for it goes on waiting (held-answers.js).
const LAST_MS = 1000;
// Where the disk cannot share space between copies, a file that is only named (to be read, maybe)
// is not worth a large copy on suspicion. An edit asks again.
const ON_SUSPICION = 20 * 1024 * 1024;
// Contents worked out from a tool's report are texts a person or an AI edits.
const MAX_TEXT = 64 * 1024 * 1024;
// What tools say comes here through two processes. So a file read right after the report of one change
// may hold the next one as well, whose notice is still on its way; after this long it would be here.
const NOTICE_MS = 200;
// The date of a file can be ahead of the time a program takes for now: by less than a millisecond on
// Linux, by up to one step of the system clock (15.6 ms) on Windows.
const CLOCK_MS = 20;

const usable = (e) => Boolean(e.copy || e.absent);
const untouched = (st, turn) => st.ctimeMs < turn.startedAt;
const alike = (a, b) => a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
const delay = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** Resolves when `job` is done, or after `ms`. */
async function atMost(job, ms) {
  let timer;
  await Promise.race([job, new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}
const gone = (err) => { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err; };

/** A path with its links followed, as far as it exists. */
async function realName(path) {
  const real = await realpath(path).catch(gone);
  if (real) return real;
  const up = dirname(path);
  return up === path ? path : join(await realName(up), basename(path));
}

export class TurnFiles {
  /**
   * @param checkpoints  CheckpointStore: where the outcome goes
   * @param check  (real path) → rejects for one outside the turn's folder that holds credentials (HostFiles.check)
   * @param skip  folders of this app's own inside the owner's, left out of the walk: it writes there
   *   itself, and the links the daily snapshot makes give every upload a new change time
   * @param conversation  (id) → the conversation, or null when it is gone
   */
  constructor({ checkpoints, check = async () => {}, skip = [], conversation = async () => null, log = console, waitMs = WAIT_MS }) {
    Object.assign(this, { checkpoints, check, skip, conversation, log, waitMs });
    this.root = join(checkpoints.root, 'open');
    this.turns = new Map(); // reply id -> turn under way
    this.past = []; // turns that ended while another one that is still going ran
    this.ending = new Map(); // reply id -> { convId, done }
    this.closing = new AbortController();
  }

  /* ---------- a turn under way ---------- */

  /** A reply starts, or goes on after a restart of the server. Nothing waits for this. */
  begin(run, label = '') {
    if (run.remote || !run.cwd || !run.conv?.id || !run.msg?.id || this.turns.has(run.msg.id)) return;
    const turn = {
      id: run.msg.id, convId: run.conv.id, cwd: run.cwd, label, startedAt: Date.parse(run.msg.createdAt) || Date.now(),
      dir: join(this.root, run.msg.id), entries: new Map(), copies: 0, ran: false, commands: 0, git: false, root: run.cwd,
    };
    this.turns.set(turn.id, turn);
    turn.ready = this.#open(turn, Boolean(run.resumed)).catch((err) => { this.log.warn('文件快照没有开始', turn.id, err.message); });
  }

  async #open(turn, resumed) {
    turn.root = await realpath(turn.cwd);
    turn.git = await isGitRepo(turn.cwd);
    if (!turn.git) {
      if (resumed) this.#restore(turn, await readJson(join(turn.dir, 'turn.json'), null));
    } else if (!resumed) { // by now the folder is no longer how the turn found it: what was taken then counts
      this.checkpoints.capture({ convId: turn.convId, msgId: turn.id, cwd: turn.cwd, label: turn.label })
        .catch((err) => { if (!this.closing.signal.aborted) this.log.warn('Git 快照没有做成', turn.id, err.message); });
    }
  }

  #restore(turn, saved) {
    if (!saved) return;
    turn.ran ||= saved.ran;
    turn.copies = Math.max(turn.copies, saved.copies);
    for (const e of saved.entries) if (!turn.entries.has(e.name)) turn.entries.set(e.name, { ...e, busy: null });
  }

  async #save(turn) {
    await ensurePrivateDir(turn.dir);
    const { convId, cwd, label, startedAt, ran, copies } = turn;
    const entries = [...turn.entries.values()].filter((e) => e.real).map(({ busy, ...e }) => e);
    await writeJsonAtomic(join(turn.dir, 'turn.json'), { convId, cwd, label, startedAt, ran, copies, entries });
  }

  /** Something runs that may change files without saying which. */
  ran(run) {
    const turn = this.turns.get(run.msg?.id);
    if (!turn) return;
    turn.commands += 1;
    if (turn.ran) return;
    turn.ran = true;
    turn.ready.then(() => (turn.git ? null : this.#save(turn))).catch(() => {});
  }

  /**
   * What is known of a file, by the name a tool gave it. `job(entry, edits)` is done after what is
   * under way for it, unless there is a copy by then; `edits`: how many changes are known of now.
   */
  #entry(turn, path, { cwd, edit }, job) {
    const name = isAbsolute(path) ? resolve(path) : resolve(cwd || turn.cwd, path);
    let e = turn.entries.get(name);
    if (!e) { e = { name, edits: 0, busy: null }; turn.entries.set(name, e); }
    if (edit) e.edits += 1;
    const { edits } = e;
    const busy = Promise.resolve(e.busy).then(async () => {
      await turn.ready;
      if (turn.git || usable(e)) return;
      try { await job(e, edits); } catch (err) { e.why = ['EACCES', 'EPERM'].includes(err.code) ? 'unreadable' : 'failed'; }
      if (e.real) await this.#save(turn).catch((err) => this.log.warn('文件快照没有记下', turn.id, err.message));
    }).then(() => { if (e.busy === busy) e.busy = null; });
    e.busy = busy;
    return e;
  }

  /** A tool names a file and does not wait: to read it, to change it (`edit`), or in a command, maybe to take it away (`taken`). */
  named(run, path, { cwd = null, edit = false, taken = false } = {}) {
    const turn = this.turns.get(run.msg?.id);
    if (!turn || !path) return;
    const entry = this.#entry(turn, path, { cwd, edit }, (e) => (e.why ? null : this.#take(turn, e, { waited: false })));
    if (taken) entry.taken = true;
  }

  /** A tool is about to change a file and waits. Resolves once it may go on, whatever happened here. */
  async before(run, path, { cwd = null } = {}) {
    const turn = this.turns.get(run.msg?.id);
    if (!turn || !path) return;
    const { busy } = this.#entry(turn, path, { cwd, edit: true }, (e) => (e.why === 'secret' ? null : this.#take(turn, e, { waited: true })));
    await atMost(busy, this.waitMs);
  }

  /**
   * A tool has changed a file and reports how. `earlier(text, isNew)` works out what it was before,
   * from what it is now (null: nothing there): a string, null (it did not exist), or undefined when
   * the report does not fit. Texts are Latin-1 (one character per byte), so nothing is lost whatever
   * the encoding. `isNew`: the file was made during this turn, undefined where the disk does not say.
   * `whole(text)`: whether the report has the whole file, not just the passages that changed.
   * `at`: when the change was made, at the latest. `source`: where the file is now, if it was moved.
   */
  rebuilt(run, path, earlier, { cwd = null, whole = () => false, at = Date.now(), source = null } = {}) {
    const turn = this.turns.get(run.msg?.id);
    if (!turn || !path) return;
    const alone = !turn.ran; // as of now, not of when the file gets read
    const { commands } = turn;
    this.#entry(turn, path, { cwd, edit: true }, async (e, edits) => {
      if (e.reported || e.why === 'unreadable') return;
      e.reported = true; // the first change decides: before a second one the file was no longer as found
      e.real ||= await realName(e.name);
      if (await this.#secret(turn, e.real)) { e.why = 'secret'; return; }
      const file = source ? await realName(resolve(turn.cwd, source)) : e.real;
      const st = await lstat(file).catch(gone);
      const text = st?.isFile() && st.size <= MAX_TEXT ? await readFile(file, 'latin1') : null;
      const steady = !st || (st.ctimeMs < at + CLOCK_MS && alike(st, await lstat(file)));
      const isNew = st?.birthtimeMs ? !untouched({ ctimeMs: st.birthtimeMs }, turn) : undefined;
      let was = steady && (text !== null || !st) ? earlier(text, isNew) : undefined;
      if (was !== undefined && !whole(text)) {
        await delay(NOTICE_MS);
        if (turn.commands !== commands || e.edits !== edits) was = undefined;
      }
      if (was === undefined) { e.why = 'late'; return; }
      delete e.why;
      if (was === null) e.absent = true;
      else {
        const copy = this.#newCopy(turn);
        await ensurePrivateDir(turn.dir);
        await writeFile(join(turn.dir, copy), was, { encoding: 'latin1', mode: 0o600 });
        Object.assign(e, { copy, mode: st ? st.mode & PERMISSIONS : null });
      }
      // Commands that ran before may have changed it first: then this is its state before the edit only.
      if (!alone && was !== null) e.base = 'edit';
    });
  }

  #newCopy(turn) { turn.copies += 1; return String(turn.copies); }

  /** Credentials are never copied, wherever they lie. */
  async #secret(turn, file) {
    const inside = within(file, turn.root);
    return secretParts((inside ? relative(turn.root, file) : file).split(sep).filter(Boolean))
      || (!inside && this.check(file).then(() => false, () => true));
  }

  /** Copies the file as it is, or notes that there is none yet. */
  async #take(turn, e, { waited }) {
    for (let tries = 0; tries < 3; tries += 1) { // more than once only when something else writes to it right now
      e.real = await realName(e.name);
      delete e.why;
      if (await this.#secret(turn, e.real)) { e.why = 'secret'; return; }
      const st = await lstat(e.real).catch(gone);
      if (!st) {
        e.dirs = await missingFolders(e.real);
        // Not there now. A tool that does not wait may have taken it away already.
        if (!waited && !(await this.#neverThere(e.real, turn))) { e.why = 'late'; e.unseen = true; return; }
        e.absent = true;
        if (e.unseen) e.base = 'edit'; // before this edit, that is; a command may have deleted it earlier
        return;
      }
      if (!st.isFile()) return;
      const start = untouched(st, turn);
      // Changed already, and by this very tool as far as anyone knows.
      if (!start && !waited) { e.why = 'late'; return; }
      const copy = this.#newCopy(turn);
      await ensurePrivateDir(turn.dir);
      e.why = await this.#copy(e.real, join(turn.dir, copy), st.size, waited).catch((err) => { if (err.code !== 'ENOENT') throw err; return null; });
      if (e.why) return;
      const now = await lstat(e.real).catch(gone);
      if (now && alike(st, now)) { Object.assign(e, { copy, mode: st.mode & PERMISSIONS, ...(start ? {} : { base: 'edit' }) }); return; }
      await unlink(join(turn.dir, copy)).catch(() => {});
      if (!waited) { e.why = 'late'; return; }
    }
    e.why = 'busy';
  }

  /** Whether a path that leads nowhere did so when the turn began: nothing came or went in its folder since. */
  async #neverThere(path, turn) {
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      const st = await lstat(dir).catch(gone);
      if (st || dir === dirname(dir)) return Boolean(st && untouched(st, turn));
    }
  }

  /** null, or a word for why there is no copy. */
  async #copy(from, to, size, waited) {
    try { await copyFile(from, to, constants.COPYFILE_FICLONE_FORCE); return null; } catch (err) {
      if (['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) throw err;
    }
    if (!waited && size > ON_SUSPICION) return 'large';
    const disk = await statfs(this.checkpoints.root);
    if (disk.bavail * disk.bsize - size < diskReserve(disk)) return 'space';
    await copyFile(from, to);
    return null;
  }

  /* ---------- the end of a turn ---------- */

  /** The reply is over. Works out what it changed, without anybody waiting for it. */
  end(run) {
    const turn = this.turns.get(run.msg?.id);
    if (!turn) return Promise.resolve();
    this.turns.delete(turn.id);
    return this.#ending(turn, Date.parse(run.msg.finishedAt) || Date.now());
  }

  #ending(turn, until, extra = {}) {
    const done = this.#finish(turn, until, extra)
      .catch((err) => { this.log.warn('这一轮改了哪些文件没有记下', turn.id, err.message); })
      .finally(() => { this.ending.delete(turn.id); });
    this.ending.set(turn.id, { convId: turn.convId, done });
    return done;
  }

  /** Resolves once the ended turns of a conversation are written down. */
  async settled(convId) {
    await Promise.all([...this.ending.values()].filter((x) => x.convId === convId).map((x) => x.done));
  }

  async #finish(turn, until, extra) {
    await atMost(Promise.all([turn.ready, ...[...turn.entries.values()].map((e) => e.busy)]), this.waitMs);
    const mine = [...turn.entries.values()].filter((e) => e.edits && e.real).map((e) => e.real);
    const others = [...[...this.turns.values()].filter((t) => t.startedAt <= until), ...this.past.filter((t) => t.until >= turn.startedAt)];
    this.past.push({ root: turn.root, ran: turn.ran, until, mine });
    this.past = this.past.filter((t) => [...this.turns.values()].some((x) => x.startedAt <= t.until));
    if (!turn.git && (turn.ran || turn.entries.size)) await this.#record(turn, until, others, extra);
    if (!this.closing.signal.aborted) await rm(turn.dir, { recursive: true, force: true });
  }

  async #record(turn, until, others, extra) {
    const shown = (path) => (within(path, turn.root) ? relative(turn.root, path) : path).replace(/\\/g, '/');
    const changed = []; // [path, entry, state now]
    const missed = [];
    const touched = [];
    const seen = new Set();
    // One file may have been named in two ways: the name with a copy speaks for it.
    for (const e of [...turn.entries.values()].sort((a, b) => usable(b) - usable(a))) {
      if (e.busy) { if (e.edits) missed.push({ path: shown(e.real || e.name), why: 'failed' }); continue; } // no answer from the drive
      if (!e.real || seen.has(e.real)) continue;
      const st = await lstat(e.real).catch(() => null);
      if (usable(e)) {
        seen.add(e.real);
        if (st ? !untouched(st, turn) && !(e.absent && st.isDirectory()) : !e.absent) changed.push([shown(e.real), e, await stateOf(e.real).catch(() => null)]);
      } else if (e.edits) {
        seen.add(e.real);
        if (!st || !untouched(st, turn)) missed.push({ path: shown(e.real), why: e.why || 'late' });
      } else if (turn.ran && !st) {
        // Nobody saw this one while it was there. Its name after an `rm` and a folder that has changed are what speaks for it.
        if (!e.unseen || (e.taken && !e.dirs)) touched.push({ path: shown(e.real), gone: true, ...(e.unseen ? { unsure: true } : {}) });
      }
      else if (turn.ran && !st.isDirectory() && !untouched(st, turn) && !within(e.real, turn.root)) touched.push({ path: shown(e.real) });
    }
    let unfinished = false;
    if (turn.ran) {
      const skip = await Promise.all(this.skip.map((dir) => realName(dir).catch(() => dir)));
      const found = await changedFiles({
        dir: turn.root, since: turn.startedAt, until, known: [...seen], skip, skipNames: [...SKIP_DIRS],
      }, { signal: this.closing.signal });
      if (this.closing.signal.aborted) return; // the next start does all of this again
      unfinished = !found;
      // What another turn did at the same time is that turn's.
      const theirs = new Set(others.flatMap((t) => t.mine || [...t.entries.values()].filter((e) => e.edits && e.real).map((e) => e.real)));
      const inner = others.map((t) => t.root).filter((r) => r !== turn.root && within(r, turn.root));
      for (const f of found || []) {
        if (!theirs.has(f.path) && !inner.some((r) => within(f.path, r))) touched.push({ ...f, path: shown(f.path) });
      }
    }
    await this.checkpoints.exclusive(async () => {
      const files = {};
      for (const [path, e, now] of changed) {
        const before = e.absent ? null : { ...(await this.checkpoints.blobs.add(join(turn.dir, e.copy), { own: true })), mode: e.mode };
        const after = now?.hash ? now : null;
        if (sameState(before, after)) continue;
        files[path] = { before, after, ...(e.base ? { base: e.base } : {}), ...(e.absent && e.dirs ? { dirs: e.dirs } : {}) };
      }
      if (!Object.keys(files).length && !missed.length && !touched.length && !unfinished) return;
      await this.checkpoints.append(turn.convId, {
        msgId: turn.id, convId: turn.convId, cwd: turn.cwd, kind: 'turn', label: turn.label,
        createdAt: new Date(turn.startedAt).toISOString(), finishedAt: new Date(until).toISOString(), files, ...extra,
        ...(missed.length ? { missed } : {}),
        ...(touched.length || unfinished ? { touched: {
          count: touched.reduce((n, f) => n + (f.count || 1), 0), list: (await this.checkpoints.blobs.put(Buffer.from(JSON.stringify(touched)))).hash,
          // Another chat ran commands in the same folder meanwhile: nobody can tell whose changes these are.
          ...(others.some((t) => t.ran && within(turn.root, t.root)) ? { shared: true } : {}), ...(unfinished ? { unfinished: true } : {}),
        } } : {}),
      });
    });
  }

  /* ---------- through a restart ---------- */

  /** Finishes what replies left open that ended while the server was away. */
  async recover() {
    for (const id of await readdir(this.root).catch(() => [])) {
      if (this.turns.has(id) || this.ending.has(id)) continue; // its reply goes on
      const dir = join(this.root, id);
      const saved = await readJson(join(dir, 'turn.json'), null).catch(() => null);
      const conv = saved && await this.conversation(saved.convId).catch(() => null);
      if (!conv) { await rm(dir, { recursive: true, force: true }); continue; }
      const until = Date.parse(conv.messages.find((m) => m.id === id)?.finishedAt);
      const turn = { ...saved, id, dir, entries: new Map(), root: await realpath(saved.cwd).catch(() => saved.cwd), git: false, ready: Promise.resolve() };
      this.#restore(turn, saved);
      // Nobody noted when it ended: what changed until now is counted in, and said so.
      await this.#ending(turn, until || Date.now(), until ? {} : { late: true });
    }
  }

  /** Before the server ends: what is being worked out is left for the next start. */
  async flush() {
    this.closing.abort();
    const copying = [...this.turns.values()].flatMap((t) => [...t.entries.values()].map((e) => e.busy));
    await atMost(Promise.all([...[...this.ending.values()].map((x) => x.done), ...copying]), LAST_MS);
  }
}
