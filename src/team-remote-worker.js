// The files of a shared project that lies on one of the owner's computers: this runs there. It is
// sent over by team-remote.js, together with steering.js, as the text of one module, so it uses
// Node's own modules and nothing else. It can do what is listed in `actions` and only inside the
// project's folder; there is no shell and no way to name another program.
//
// Every path is walked from the project's real folder down, step by step: no hidden names, no
// credential files, no name Windows reads as another one, no symbolic link or junction, no file with
// a second name (a hard link may be the very file that was refused elsewhere), no folder of another
// project. What is not allowed does not exist, except where the answer has to say why.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { GIT_HEAD, STEERING, insideGitStore, pathKey, steeringOf } from './steering.js';

const TRASH = '.mambabot-trash';
const MAX_ENTRIES = 1000;
const MAX_FOUND = 100;
const MAX_SEEN = 60000;
const FIND_MS = 12000;
const MAX_TRASH = 2 * 1024 ** 3;
// Read by Windows as a device, whatever folder and ending they are given.
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;

const stop = (status, reason) => { throw Object.assign(new Error(reason || String(status)), { status, reason }); };
const same = (a, b) => path.relative(a, b) === '';
const under = (p, dir) => {
  const rel = path.relative(dir, p);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
};
const digest = (data) => crypto.createHash('sha256').update(data).digest('hex');
/** `d:\X` and `D:\x\` name the same folder. */
const canonical = (dir) => fs.realpath(dir).catch(() => path.resolve(dir));

/**
 * One request: { action, path, to, query, root, others, rules: { dirs, files, skip }, pinned,
 * writable, max, known, revision, mtimeMs, replace, size }. `permit()` is awaited right before
 * anything is changed; it gives what to write and throws when the member may no longer do it.
 */
export async function projectIO(input, permit) {
  const { rules, writable, max, pinned = [] } = input;
  const root = await fs.realpath(input.root).catch(() => stop(404, 'root'));
  // The folder the owner chose, not one it was swapped for; never a whole disk or a home folder.
  if (!same(root, input.root) || same(root, path.parse(root).root) || same(root, os.homedir())) stop(403, 'root');
  const others = [];
  for (const dir of input.others || []) {
    const real = await canonical(dir);
    if (!same(real, root) && under(real, root)) others.push(real);
  }
  const denied = rules.files.map((source) => new RegExp(source, 'i'));
  const shown = (name) => Boolean(name) && !name.startsWith('.') && !/[. ]$|[\\/:"\0-\x1f]|~\d/.test(name) && !DEVICE.test(name)
    && !rules.dirs.includes(name.toLowerCase()) && !denied.some((re) => re.test(name));

  const split = (rel) => {
    const parts = String(rel || '').replaceAll('\\', '/').split('/').filter((p) => p && p !== '.');
    if (!parts.every(shown)) stop(404);
    return parts;
  };
  /** One step down from a folder that has been checked: what is there, or null. */
  const step = async (dir, name) => {
    const at = path.join(dir, name);
    if (!shown(name) || others.some((o) => under(at, o))) return null;
    const st = await fs.lstat(at).catch((err) => { if (['ENOENT', 'ENOTDIR'].includes(err.code)) return null; throw err; });
    if (!st || (!st.isFile() && !st.isDirectory()) || (st.isFile() && st.nlink > 1)) return null;
    return same(await fs.realpath(at), at) ? { at, st } : null; // a link, or another spelling of the name
  };
  /** What `rel` names, all the way down. */
  const find = async (rel) => {
    let at = { at: root, st: await fs.lstat(root) };
    for (const name of split(rel)) at = (at.st.isDirectory() && await step(at.at, name)) || stop(404);
    return { ...at, rel: split(rel).join('/') };
  };
  /** Where something new may go: the deepest folder that is there, and the names still missing. */
  const place = async (rel) => {
    const parts = split(rel);
    if (!parts.length) stop(400);
    let dir = root;
    for (let i = 0; i < parts.length; i += 1) {
      const next = await step(dir, parts[i]);
      if (!next) {
        // Something is there that may not be seen: say no, but not what.
        if (await fs.lstat(path.join(dir, parts[i])).catch(() => null)) stop(403);
        return { target: path.join(dir, ...parts.slice(i)), dir, rel: parts.join('/'), old: null };
      }
      if (i === parts.length - 1) return { target: next.at, dir, rel: parts.join('/'), old: next };
      if (!next.st.isDirectory()) stop(400);
      dir = next.at;
    }
    return stop(400);
  };

  /* ---------- what only the owner may change ---------- */

  let policy = input.known || null;
  const steering = async (fresh) => {
    if (!policy || (fresh && policy === input.known)) {
      const { files, complete } = await steeringOf(root, { pinned });
      policy = { files: [...files], complete };
    }
    return policy;
  };
  const steers = (rel, { files }) => STEERING.test(rel.split('/').at(-1)) || files.includes(pathKey(rel));
  const mayChange = async (at, rel, { folder = false } = {}) => {
    if (!writable) stop(403, 'readonly');
    if ((!folder && GIT_HEAD.test(path.basename(at))) || await insideGitStore(root, at)) stop(403, 'git');
    const now = await steering(true);
    if (!now.complete) stop(403, 'huge');
    if (steers(rel, now)) stop(403, 'steering');
  };

  /* ---------- the trash: what members replace or delete is kept, up to a limit ---------- */

  const trash = path.join(root, TRASH);
  const trashRoom = async (size) => {
    let sum = size;
    for (const name of await fs.readdir(trash).catch(() => [])) sum += (await fs.lstat(path.join(trash, name)).catch(() => null))?.size || 0;
    if (sum > MAX_TRASH) stop(507, 'trash');
  };
  const trashName = async (at) => {
    await fs.mkdir(trash, { recursive: true });
    if ((await fs.lstat(trash)).isSymbolicLink() || !same(await fs.realpath(trash), trash)) stop(403);
    return path.join(trash, `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID().slice(0, 4)}-${path.basename(at)}`);
  };

  const describe = async (at, rel, data = null) => {
    const st = await fs.stat(at);
    return { name: path.basename(at), path: rel, size: st.size, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs, ...(data ? { revision: digest(data) } : {}) };
  };

  const actions = {
    async list() {
      const { at, rel, st } = await find(input.path);
      if (!st.isDirectory()) stop(400);
      const entries = [];
      for (const name of await fs.readdir(at)) {
        if (entries.length > MAX_ENTRIES) break;
        const e = await step(at, name).catch(() => null);
        if (!e) continue;
        const own = rel ? `${rel}/${name}` : name;
        const file = e.st.isFile();
        const locked = file && (!writable || steers(own, policy || { files: pinned.map(pathKey) }));
        entries.push({ name, path: own, type: file ? 'file' : 'dir', size: file ? e.st.size : null, mtime: e.st.mtime.toISOString(), ...(locked ? { locked } : {}) });
      }
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh-CN') : a.type === 'dir' ? -1 : 1));
      return { path: rel, entries: entries.slice(0, MAX_ENTRIES), truncated: entries.length > MAX_ENTRIES };
    },

    /** By name, nearest first; folders full of other people's code are left out. */
    async find() {
      const terms = String(input.query || '').toLowerCase().split(/\s+/).filter(Boolean);
      const until = Date.now() + FIND_MS;
      const queue = [{ at: root, rel: '' }];
      const found = [];
      let seen = 0;
      let truncated = false;
      for (let i = 0; terms.length && i < queue.length && !truncated; i += 1) {
        const { at, rel } = queue[i];
        for (const e of await fs.readdir(at, { withFileTypes: true }).catch(() => [])) {
          seen += 1;
          if (found.length >= MAX_FOUND || seen > MAX_SEEN || Date.now() > until) { truncated = true; break; }
          if (!shown(e.name) || (!e.isDirectory() && !e.isFile())) continue;
          const own = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (rules.skip.includes(e.name.toLowerCase())) continue;
            const next = await step(at, e.name).catch(() => null);
            if (next?.st.isDirectory()) queue.push({ at: next.at, rel: own });
          } else if (terms.every((t) => own.toLowerCase().includes(t)) && await step(at, e.name).catch(() => null)) found.push(own);
        }
      }
      return { files: found, truncated };
    },

    async stat() {
      const { at, rel, st } = await find(input.path);
      return { ...await describe(at, rel), type: st.isDirectory() ? 'dir' : 'file' };
    },

    /** The whole file, or what is known of one that is larger than `max`. */
    async read() {
      const { at, rel, st } = await find(input.path);
      if (!st.isFile()) stop(400);
      const locked = !writable || STEERING.test(path.basename(at)) || GIT_HEAD.test(path.basename(at))
        || await insideGitStore(root, at) || await steering(false).then((now) => !now.complete || steers(rel, now));
      if (st.size > max) return { ...await describe(at, rel), locked, big: true, policy };
      const data = await fs.readFile(at);
      return { ...await describe(at, rel, data), size: data.length, locked, policy, data: data.toString('base64') };
    },

    /**
     * A file as a whole, new or in place of the one that was read: `revision` or `mtimeMs` says
     * which that was, `replace` that any will do.
     */
    async save() {
      const spot = await place(input.path);
      if (spot.old && !spot.old.st.isFile()) stop(409, 'folder');
      await mayChange(spot.target, spot.rel);
      const known = input.revision || Number.isFinite(input.mtimeMs);
      if (!spot.old && known) stop(409, 'gone');
      if (spot.old && !known && !input.replace) stop(409, 'exists');
      const read = async () => {
        const now = await step(path.dirname(spot.target), path.basename(spot.target)) || stop(409, 'gone');
        if (input.revision ? digest(await fs.readFile(now.at)) !== input.revision
          : known && Math.abs(Math.floor(now.st.mtimeMs) - Math.floor(input.mtimeMs)) > 2) stop(409, 'changed');
        return now;
      };
      let before = null;
      if (spot.old) {
        await trashRoom(spot.old.st.size);
        await read();
        if (!input.replace) {
          if (spot.old.st.size > max) stop(413);
          before = await fs.readFile(spot.target);
        }
      }
      const data = await permit(before ? { data: before.toString('base64') } : {});
      const dir = path.dirname(spot.target);
      await fs.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, `.mambabot-${crypto.randomUUID()}.tmp`);
      try {
        await fs.writeFile(tmp, data, { flag: 'wx' });
        if (spot.old) {
          await fs.chmod(tmp, spot.old.st.mode & 0o777);
          await fs.copyFile(spot.target, await trashName(spot.target), fs.constants.COPYFILE_FICLONE);
          await read(); // nobody else wrote it since
        } else if (await fs.lstat(spot.target).catch(() => null)) stop(409, 'exists');
        await fs.rename(tmp, spot.target);
      } finally {
        await fs.unlink(tmp).catch(() => {});
      }
      return { ...await describe(spot.target, spot.rel, data), replaced: Boolean(spot.old) };
    },

    async mkdir() {
      const spot = await place(input.path);
      if (spot.old) stop(409, 'exists');
      await mayChange(spot.target, spot.rel, { folder: true });
      await permit();
      await fs.mkdir(spot.target, { recursive: true });
      return { path: spot.rel };
    },

    async rename() {
      const from = await place(input.path);
      const to = await place(input.to);
      if (!from.old) stop(404);
      if (to.old) stop(409, 'exists');
      if (under(to.target, from.target)) stop(400);
      await mayChange(from.target, from.rel);
      await mayChange(to.target, to.rel);
      await empty(from.old);
      await permit();
      await fs.mkdir(path.dirname(to.target), { recursive: true });
      await fs.rename(from.target, to.target);
      return { from: from.rel, to: to.rel };
    },

    async remove() {
      const spot = await place(input.path);
      if (!spot.old) stop(404);
      await mayChange(spot.target, spot.rel);
      await empty(spot.old);
      await trashRoom(spot.old.st.size);
      await permit();
      await fs.rename(spot.target, await trashName(spot.target));
      return { path: spot.rel };
    },
  };
  /** Files, and folders with nothing in them: a folder can hold things its members do not see. */
  const empty = async ({ at, st }) => { if (st.isDirectory() && (await fs.readdir(at)).length) stop(409, 'full'); };

  if (!Object.hasOwn(actions, input.action)) stop(404);
  return actions[input.action]();
}

const WHY = { ENOENT: 404, ENOTDIR: 404, ENAMETOOLONG: 400, EINVAL: 400, EACCES: 423, EPERM: 423, EBUSY: 423, ENOSPC: 507, EROFS: 403 };

/**
 * Requests on stdin, one after the other, each with one answer on stdout; in between, for a change,
 * `ready` and its permit. Ends with stdin, wherever it is by then.
 */
export async function serve(stdin = process.stdin, stdout = process.stdout) {
  const lines = readline.createInterface({ input: stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const next = async () => { const { value, done } = await lines.next(); return done ? null : JSON.parse(value); };
  const send = (x) => new Promise((done) => { stdout.write(`${JSON.stringify(x)}\n`, done); });
  for (let input = await next(); input; input = await next()) {
    try {
      const result = await projectIO(input, async (facts = {}) => {
        await send({ ready: true, ...facts });
        const answer = await next();
        if (answer?.commit !== true) stop(499); // the connection is gone, or the member's right is
        return Buffer.from(answer.data || '', 'base64');
      });
      await send({ result });
    } catch (err) {
      await send({ status: err.status || WHY[err.code] || 500, reason: err.reason });
    }
  }
}
