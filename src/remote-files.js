import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile, rename, rm, stat, utimes } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { TRASH_DIR } from './file-ops.js';
import { lanes } from './lanes.js';
import { kindOf, typeOf } from './preview.js';
import {
  MachineError, displayPath, fold, hasHiddenSegment, hiddenName, isHiddenDir, isWindowsPath, joinRemote, remoteWithin,
} from './remote-paths.js';
import { BLOCK, FX, OPEN, Pace, SftpError, SftpSession, readStream } from './sftp-client.js';

// Files on the owner's computers read and written through one SFTP session per request (see
// sftp-client.js), over the machine's shared SSH connection:
// - small files are cached by size and date, except media the browser can play by range;
// - downloads, and files above the cache limit, stream from the machine straight into the
//   response, paced by the line and by the browser, paused while a chat connects (lanes.js);
// - a machine the owner marked 「允许写入」 can be edited through SftpBackend, the remote twin of
//   file-ops.js's LocalBackend.
// Every path is canonicalised on the remote side (realpath) and must stay inside the folder the
// panel shows; symbolic links are never followed or written, credential files never touched.

const playable = (name) => ['video', 'audio'].includes(kindOf(name));
const INIT_TIMEOUT_MS = 20 * 1000;
const REAL_ROOT_TTL_MS = 10 * 60 * 1000;

/**
 * Names Windows would read as another file: an alternate data stream (`.env::$DATA`), trailing
 * dots or spaces (`.env.`), an 8.3 short name (`ENV~1`). Refused before anything is asked.
 */
function oddName(seg, windows) {
  return seg.includes(':') || /[. ]$/.test(seg) || (windows && /~\d/.test(seg));
}

/** True when the relative parts name a credential file or pass through a hidden folder. */
function secret(parts, windows) {
  return parts.some((p) => isHiddenDir(p) || oddName(p, windows)) || hiddenName(parts[parts.length - 1], 'file');
}

/**
 * Windows' sftp-server resolves neither symbolic links nor junctions in realpath, and its lstat
 * shows a junction as a plain folder. So on Windows every existing step from `from` along `rel`
 * is asked with readlink, all at once: a plain file or folder answers FAILURE, a missing one
 * NO_SUCH_FILE; anything else (a link target, or another error, as a junction gives) is refused.
 */
async function noLinks(sess, from, rel) {
  const segs = String(rel).split('/').filter(Boolean);
  const res = await Promise.all(segs.map((_, i) => sess.readlink(joinRemote(from, segs.slice(0, i + 1).join('/'))).then(() => true, (err) => {
    if (err.exit) throw err;
    return err.code !== FX.FAILURE && err.code !== FX.NO_SUCH_FILE;
  })));
  if (res.includes(true)) throw new MachineError(403, '路径经过符号链接或目录联接（junction），不能在网页上访问');
}

export class RemoteFiles {
  /** `store`: the MachineStore; `offline(res)`: whether a failed run means the machine is unreachable. */
  constructor(store, offline) {
    this.store = store;
    this.offline = offline;
    this.paces = new Map();
    // Files written from here, and when: a rewrite in the same second at the same size would
    // otherwise find the old copy in the cache (remote dates have whole seconds).
    this.written = new Map();
  }

  /** A new SFTP session on the machine, over its shared connection when there is one. */
  async session(m) {
    const s = this.store;
    const publish = s.observe(m);
    const master = await s.master(m);
    if (master && master.code !== 0 && this.offline(master)) {
      publish(master);
      throw s.fail(m, master);
    }
    const child = spawn(s.sshBin, [...s.sshPrefixArgs, ...s.sshOptions(), '-s', '--', m.host, 'sftp'], {
      env: { ...process.env, LC_ALL: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const sess = new SftpSession(child);
    try {
      await sess.init(INIT_TIMEOUT_MS);
    } catch (err) {
      sess.destroy();
      const res = err.exit || { timedOut: true, stderr: '' };
      publish(res);
      throw s.fail(m, res);
    }
    publish({ code: 0 });
    sess.publish = publish;
    return sess;
  }

  /** An SFTP failure as the owner reads it. */
  error(m, err, sess) {
    if (!(err instanceof SftpError)) return err;
    if (err.exit) {
      sess.publish(err.exit);
      return this.store.fail(m, err.exit);
    }
    if (err.code === FX.NO_SUCH_FILE) return new MachineError(404, '文件或目录不存在');
    if (err.code === FX.PERMISSION_DENIED) return new MachineError(403, '远程机器上没有权限访问这个位置');
    return new MachineError(502, `远程机器上的操作失败${err.message ? `：${String(err.message).slice(0, 160)}` : ''}`);
  }

  /** Runs `fn(sess)` on a fresh session, ending it afterwards; failures become MachineErrors. */
  async with(m, fn) {
    const sess = await this.session(m);
    try {
      return await fn(sess);
    } catch (err) {
      throw this.error(m, err, sess);
    } finally {
      sess.end();
    }
  }

  /** Real paths of the allowed root and the browsed folder (cached a while). */
  async roots(sess, m, { allowed, base }) {
    const key = `files|${m.id}|${allowed}|${base}`;
    const known = this.store.realRoots.get(key);
    if (known && Date.now() - known.at < REAL_ROOT_TTL_MS) return known;
    const [allowedReal, rootReal] = await Promise.all([sess.realpath(allowed), sess.realpath(base)]);
    if (!remoteWithin(rootReal, allowedReal) || hasHiddenSegment(rootReal.slice(allowedReal.length))) {
      throw new MachineError(403, '只能查看允许的目录里的文件');
    }
    if (isWindowsPath(allowedReal)) await noLinks(sess, allowedReal, rootReal.slice(allowedReal.length));
    const roots = { allowedReal, rootReal, at: Date.now() };
    this.store.realRoots.set(key, roots);
    if (this.store.realRoots.size > 200) this.store.realRoots.delete(this.store.realRoots.keys().next().value);
    return roots;
  }

  /** The regular file at `parts` inside the browsed folder: { path, name, attrs } (or a folder). */
  async locate(sess, m, scope, parts) {
    const windows = isWindowsPath(scope.base);
    if (secret(parts, windows)) throw new MachineError(403, '这个文件可能含有凭据，不能在网页上查看');
    const name = parts[parts.length - 1];
    const [{ rootReal }, sub] = await Promise.all([
      this.roots(sess, m, scope), parts.length > 1 ? sess.realpath(joinRemote(scope.base, parts.slice(0, -1).join('/'))) : null,
    ]);
    const dir = sub || rootReal;
    if (!remoteWithin(dir, rootReal) || hasHiddenSegment(dir.slice(rootReal.length))) throw new MachineError(403, '只能查看允许的目录里的文件');
    const path = joinRemote(dir, name);
    // The name the machine itself gives the file must be the one asked for (no aliases).
    const [attrs, real] = await Promise.all([
      sess.probe(path), sess.realpath(path).catch(() => null), windows ? noLinks(sess, rootReal, parts.join('/')) : null,
    ]);
    if (!attrs) throw new MachineError(404, '文件不存在');
    if (attrs.type === 'dir') return { dir: true, display: displayPath(path), path: parts.join('/') };
    if (attrs.type !== 'file') throw new MachineError(403, '只能查看普通文件（不跟随符号链接）');
    if (!real || fold(real) !== fold(path)) throw new MachineError(403, '只能查看允许的目录里的文件');
    return {
      path, name, size: attrs.size, mtimeMs: attrs.mtimeMs, display: displayPath(path),
      mtime: attrs.mtimeMs === null ? null : new Date(attrs.mtimeMs).toISOString(),
    };
  }

  /** Reads under way for a new transfer: as many as the last one ended with (its quickest round trip is learned anew). */
  pace(host) {
    const speed = lanes.of(host).rates.get;
    const last = this.paces.get(host);
    const pace = new Pace(last ? last.n : (speed ? Math.max(1, Math.round(speed / BLOCK / 4)) : 4));
    this.paces.set(host, pace);
    return pace;
  }

  /**
   * A file for the reader. With `big`, return metadata for large files and playable
   * media. A caller requiring a local copy still gets a path or a size error.
   */
  fetch(m, scope, parts, { big = false } = {}) {
    return this.with(m, async (sess) => {
      const f = await this.locate(sess, m, scope, parts);
      if (f.dir) return f;
      if (f.size > this.store.maxFile) {
        if (big) return { ...f, big: true };
        throw new MachineError(413, `文件有 ${(f.size / 1048576).toFixed(1)} MB，超过远程预览上限 ${Math.round(this.store.maxFile / 1048576)} MB，可以下载查看。`);
      }
      // The player only needs metadata before it asks /raw for the bytes to play.
      if (big && playable(f.name)) return { ...f, stream: true };
      return { ...f, path: await this.cached(sess, m, f) };
    });
  }

  cachePath(m, f) {
    const at = this.written.get(`${m.host}\0${fold(f.path)}`) || 0;
    const key = createHash('sha256').update(`${m.host}\0${fold(f.path)}\0${f.size}\0${f.mtimeMs}\0${at}`).digest('hex').slice(0, 40);
    return join(this.store.cacheDir, `${key}${extname(f.name).toLowerCase().replace(/[^.\w]/g, '')}`);
  }

  /** Local copy of a located file; one copy at a time per version of a file. */
  async cached(sess, m, f, { local = this.cachePath(m, f), existingOnly = false } = {}) {
    const s = this.store;
    const have = await stat(local).catch(() => null);
    if (have && have.size === f.size) {
      const now = new Date();
      await utimes(local, now, now).catch(() => {});
      return local;
    }
    if (!s.copies.has(local)) {
      if (existingOnly) return null;
      s.copies.set(local, (async () => {
        const tmp = `${local}.part`;
        const handle = await sess.open(f.path, OPEN.READ);
        lanes.copy(m.host, sess.child, f.size, 'get');
        try {
          await pipeline(readStream(sess, handle, 0, f.size - 1, { pace: this.pace(m.host), own: false }), createWriteStream(tmp, { mode: 0o600 }));
          await rename(tmp, local);
        } catch (err) {
          await rm(tmp, { force: true });
          throw err;
        }
        s.prune().catch(() => {});
      })().finally(() => s.copies.delete(local)));
    }
    await s.copies.get(local);
    return local;
  }

  /**
   * The bytes of a file for /raw. Small files other than uncached media use the cache.
   * Downloads and files above the cache limit always stream: { name, size, type, etag, open(start, end), release() }.
   * `open` hands the session to the stream; `release` ends it when nothing was sent (HEAD, 304).
   */
  async raw(m, scope, parts, { download = false } = {}) {
    const sess = await this.session(m);
    let kept = false;
    try {
      const f = await this.locate(sess, m, scope, parts);
      if (f.dir) throw new MachineError(400, '这不是文件');
      const type = typeOf(f.name);
      let etag = `"r-${f.size.toString(36)}-${Math.round((f.mtimeMs || 0) / 1000).toString(36)}"`;
      if (!download && f.size <= this.store.maxFile) {
        const local = this.cachePath(m, f);
        // A range on a cold video must not wait for the whole file. Keep the same
        // version tag if a different reader later fills the cache.
        etag = `"${posix.basename(local)}"`;
        const path = await this.cached(sess, m, f, { local, existingOnly: playable(f.name) });
        if (path) return { path, name: f.name, size: f.size, type, etag };
      }
      const handle = await sess.open(f.path, OPEN.READ);
      kept = true;
      let opened = false;
      return {
        name: f.name, size: f.size, type, etag,
        open: (start, end) => {
          opened = true;
          lanes.copy(m.host, sess.child, 0, 'get');
          return readStream(sess, handle, start, end, { pace: this.pace(m.host) });
        },
        release: () => { if (!opened) sess.end(); },
      };
    } catch (err) {
      throw this.error(m, err, sess);
    } finally {
      if (!kept) sess.end();
    }
  }

  invalidate(m, path) {
    this.written.set(`${m.host}\0${fold(path)}`, randomBytes(12).toString('hex'));
    if (this.written.size > 500) this.written.delete(this.written.keys().next().value);
    this.store.lists.clear();
  }

  /** Runs a file operation (file-ops.js) on a writable folder of the machine. */
  async write(m, scope, fn) {
    if (!m.writable) throw new MachineError(403, `「${m.name}」是只读的。在「设置 › 远程机器」里打开「允许写入」后才能在网页上修改。`);
    try {
      return await this.with(m, async (sess) => {
        const { rootReal } = await this.roots(sess, m, scope);
        const b = new SftpBackend(sess, m, rootReal, isWindowsPath(scope.base));
        b.copy = (f) => { this.invalidate(m, f.path); return this.cached(sess, m, f); };
        b.onWrite = (path) => this.invalidate(m, path);
        return fn(b);
      });
    } finally {
      this.store.lists.clear();
    }
  }
}

/** file-ops.js's FileBackend on a folder of a remote machine, through one SFTP session. */
export class SftpBackend {
  constructor(sess, m, root, windows) {
    this.sess = sess;
    this.m = m;
    this.root = root;
    this.windows = windows;
  }

  parent(p) { return posix.dirname(p); }

  join(...p) { return posix.join(...p); }

  base(p) { return posix.basename(p); }

  inside(p, root) { return remoteWithin(p, root); }

  /**
   * `raw` inside the folder: no `..`, no credential names, every existing folder on the way a
   * real folder inside the root (symlinks resolved and checked), the leaf no symlink.
   */
  async resolve(raw, { mustExist = false } = {}) {
    const text = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!text || /[\0-\x1f"]/.test(text)) throw new MachineError(400, '路径不能为空或含有特殊字符');
    const parts = text.split('/').filter((p) => p && p !== '.');
    if (!parts.length) throw new MachineError(400, '路径不能为空');
    if (parts.includes('..')) throw new MachineError(403, '只能操作这个目录里的文件');
    if (secret(parts, this.windows) || parts.includes(TRASH_DIR)) throw new MachineError(403, '不能修改隐藏目录或敏感凭据文件');
    if (this.windows) await noLinks(this.sess, this.root, parts.join('/'));
    let i = parts.length - 1;
    let base = null;
    for (; i >= 0; i -= 1) {
      const real = await this.sess.realpath(joinRemote(this.root, parts.slice(0, i).join('/'))).catch((err) => {
        if (err.code === FX.NO_SUCH_FILE) return null;
        throw err;
      });
      const a = real && await this.sess.probe(real);
      if (!a) continue;
      if (a.type !== 'dir') throw new MachineError(400, `${parts.slice(0, i).join('/')} 不是目录`);
      if (!remoteWithin(real, this.root) || hasHiddenSegment(real.slice(this.root.length))) throw new MachineError(403, '目标路径通过符号链接越界');
      base = real;
      break;
    }
    if (!base) throw new MachineError(404, '目录不存在');
    const target = joinRemote(base, parts.slice(i).join('/'));
    const leaf = i === parts.length - 1 ? await this.sess.probe(target) : null;
    if (leaf?.type === 'link') throw new MachineError(403, '不能修改符号链接');
    if (leaf && fold(await this.sess.realpath(target)) !== fold(target)) throw new MachineError(403, '只能操作这个目录里的文件');
    if (!leaf && mustExist) throw new MachineError(404, '文件或目录不存在');
    return { target, rel: parts.join('/') };
  }

  async stat(target) {
    const a = await this.sess.probe(target);
    if (!a) return null;
    if (a.type === 'link') throw new MachineError(403, '不能修改符号链接');
    return { file: a.type === 'file', dir: a.type === 'dir', size: a.size, mtimeMs: a.mtimeMs, perm: a.perm };
  }

  /** The version `st` describes: most often still in the cache, from when it was opened. */
  async read(target, st, fresh = false) {
    if (!fresh) return readFile(await this.copy({ path: target, name: posix.basename(target), size: st.size, mtimeMs: st.mtimeMs }));
    // SFTP file dates are coarse. A cached preview cannot verify the current bytes.
    const handle = await this.sess.open(target, OPEN.READ);
    const chunks = [];
    for await (const chunk of readStream(this.sess, handle, 0, st.size - 1, { own: false })) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  /** Creates the missing folders of `dir` (inside the root) one by one. */
  async mkdirp(dir) {
    if (!remoteWithin(dir, this.root)) throw new MachineError(403, '只能操作这个目录里的文件');
    let cur = this.root;
    for (const seg of dir.slice(this.root.length).split('/').filter(Boolean)) {
      cur = posix.join(cur, seg);
      const a = await this.sess.probe(cur);
      if (a?.type === 'dir') continue;
      if (a) throw new MachineError(409, `${seg} 已存在且不是目录`);
      await this.sess.mkdir(cur);
    }
  }

  /** Temporary file next to the target, then a rename over it. `like`: the file it replaces. */
  async writeAtomic(target, data, { like = null } = {}) {
    const { sess } = this;
    const tmp = posix.join(posix.dirname(target), `.${posix.basename(target)}.mambabot-${randomBytes(4).toString('hex')}.tmp`);
    const perm = like?.perm ? like.perm & 0o777 : null;
    if (data.length > 256 * 1024) lanes.copy(this.m.host, sess.child, data.length, 'put');
    const handle = await sess.open(tmp, OPEN.WRITE | OPEN.CREAT | OPEN.EXCL | OPEN.TRUNC, { perm });
    try {
      try {
        await sess.writeAll(handle, data);
      } finally {
        await sess.close(handle);
      }
      await this.replace(tmp, target);
      this.onWrite?.(target);
    } catch (err) {
      await sess.remove(tmp).catch(() => {});
      throw err;
    }
  }

  /** Moves `tmp` over `target`: in one step where the server can, else old aside, new in, old away. */
  async replace(tmp, target) {
    const { sess } = this;
    if (sess.canReplace) {
      try {
        await sess.replace(tmp, target);
        return;
      } catch (err) {
        if (err.exit || !(await sess.probe(target))) throw err;
      }
    }
    if (!(await sess.probe(target))) {
      await sess.rename(tmp, target);
      return;
    }
    const old = `${tmp}.old`;
    await sess.rename(target, old);
    try {
      await sess.rename(tmp, target);
    } catch (err) {
      await sess.rename(old, target).catch(() => {});
      throw err;
    }
    await sess.remove(old).catch(() => {});
  }

  rename(from, to) { return this.sess.rename(from, to); }
}
