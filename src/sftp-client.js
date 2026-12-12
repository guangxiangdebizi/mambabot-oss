import { Readable } from 'node:stream';

// A small SFTP (version 3) client over the stdio of `ssh -s <host> sftp`. The `sftp` program is
// fine for listings and whole-file copies, but it cannot hand bytes to this process as they come
// or write a file in place: a download would have to land on this server's disk first, and an
// edit could not check the remote file's exact date. Speaking the protocol itself, MambaBot can
// stream a remote file into an HTTP response at the pace the browser reads it, read exact sizes
// and dates, and write a file atomically (temporary name, then rename). The same ssh options and
// shared connection as the rest of src/machines.js apply; no library, no key handling here.

const T = {
  INIT: 1, VERSION: 2, OPEN: 3, CLOSE: 4, READ: 5, WRITE: 6, LSTAT: 7, REMOVE: 13, MKDIR: 14,
  REALPATH: 16, STAT: 17, RENAME: 18, READLINK: 19, STATUS: 101, HANDLE: 102, DATA: 103, NAME: 104, ATTRS: 105, EXTENDED: 200,
};
export const FX = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4, OP_UNSUPPORTED: 8 };
export const OPEN = { READ: 1, WRITE: 2, CREAT: 8, TRUNC: 0x10, EXCL: 0x20 };
const A = { SIZE: 1, UIDGID: 2, PERM: 4, TIME: 8, EXT: 0x80000000 };
export const BLOCK = 32 * 1024; // every server reads and writes at least this much per request
const MAX_PACKET = 512 * 1024;

export class SftpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Attributes as this app uses them: type, size, mode bits, modification time (ms, whole seconds). */
function readAttrs(r) {
  const flags = r.u32();
  const a = { type: 'other', size: null, perm: null, mtimeMs: null };
  if (flags & A.SIZE) a.size = r.u64();
  if (flags & A.UIDGID) { r.u32(); r.u32(); }
  if (flags & A.PERM) {
    a.perm = r.u32();
    const fmt = a.perm & 0o170000;
    a.type = fmt === 0o100000 ? 'file' : fmt === 0o040000 ? 'dir' : fmt === 0o120000 ? 'link' : 'other';
  }
  if (flags & A.TIME) { r.u32(); a.mtimeMs = r.u32() * 1000; }
  if (flags & A.EXT) for (let n = r.u32(); n > 0; n -= 1) { r.str(); r.str(); }
  return a;
}

class Reader {
  constructor(buf) { this.buf = buf; this.o = 0; }
  u8() { return this.buf[this.o++]; }
  u32() { const v = this.buf.readUInt32BE(this.o); this.o += 4; return v; }
  u64() { const v = Number(this.buf.readBigUInt64BE(this.o)); this.o += 8; return v; }
  bytes() { const n = this.u32(); const v = this.buf.subarray(this.o, this.o + n); this.o += n; return v; }
  str() { return this.bytes().toString('utf8'); }
}

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
const str = (v) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8'); return Buffer.concat([u32(b.length), b]); };
const attrs = ({ perm = null } = {}) => (perm === null ? u32(0) : Buffer.concat([u32(A.PERM), u32(perm)]));

/**
 * One SFTP session on a spawned `ssh -s … sftp` child. Requests are pipelined: every call sends
 * at once and resolves with its own reply, so several reads can be under way at a time.
 */
export class SftpSession {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.stderr = '';
    this.ext = {};
    this.closed = null;
    child.stdout.on('data', (d) => this.onData(d));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c) => { if (this.stderr.length < 16 * 1024) this.stderr += c; });
    child.stdin.on('error', () => {});
    child.on('error', (err) => { this.stderr += err.message; this.gone(-1); });
    child.on('close', (code) => this.gone(code));
  }

  /** The child exited: every request still waiting fails, with what ssh said. */
  gone(code) {
    if (this.closed) return;
    this.closed = { code: code ?? -1, stderr: this.stderr };
    const err = Object.assign(new SftpError(-1, this.stderr.trim().split('\n')[0] || '远程连接已断开'), { exit: this.closed });
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (len > MAX_PACKET) { this.destroy(); return; }
      if (this.buf.length < 4 + len) return;
      const packet = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      this.onPacket(new Reader(packet));
    }
  }

  onPacket(r) {
    const type = r.u8();
    if (type === T.VERSION) {
      r.u32();
      while (r.o < r.buf.length) this.ext[r.str()] = r.str();
      this.pending.get(0)?.resolve();
      this.pending.delete(0);
      return;
    }
    const id = r.u32();
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (type === T.STATUS) {
      const code = r.u32();
      if (code === FX.OK) p.resolve(null);
      else if (code === FX.EOF && p.eofOk) p.resolve(null);
      else p.reject(new SftpError(code, r.str() || `SFTP error ${code}`));
      return;
    }
    p.resolve({ type, r });
  }

  send(type, parts, extra = {}) {
    if (this.closed) return Promise.reject(Object.assign(new SftpError(-1, '远程连接已断开'), { exit: this.closed }));
    const id = this.nextId;
    this.nextId = (this.nextId % 0x7fffffff) + 1;
    const body = Buffer.concat([Buffer.from([type]), u32(id), ...parts]);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, ...extra });
      this.child.stdin.write(Buffer.concat([u32(body.length), body]));
    });
  }

  /** Version handshake; also learns the server's extensions (posix-rename@openssh.com). */
  init(timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new SftpError(-1, 'timeout')); this.destroy(); }, timeoutMs);
      this.pending.set(0, {
        resolve: () => { clearTimeout(timer); resolve(this); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.child.stdin.write(Buffer.concat([u32(5), Buffer.from([T.INIT]), u32(3)]));
    });
  }

  async expect(promise, type) {
    const res = await promise;
    if (!res || res.type !== type) throw new SftpError(FX.FAILURE, '远程机器的回应无法识别');
    return res.r;
  }

  async realpath(path) {
    const r = await this.expect(this.send(T.REALPATH, [str(path)]), T.NAME);
    if (r.u32() < 1) throw new SftpError(FX.FAILURE, '远程机器的回应无法识别');
    return r.str();
  }

  /** Where a symbolic link (on Windows also a junction) points; fails for anything else. */
  async readlink(path) {
    const r = await this.expect(this.send(T.READLINK, [str(path)]), T.NAME);
    return r.u32() < 1 ? '' : r.str();
  }

  stat(path) { return this.expect(this.send(T.STAT, [str(path)]), T.ATTRS).then(readAttrs); }

  lstat(path) { return this.expect(this.send(T.LSTAT, [str(path)]), T.ATTRS).then(readAttrs); }

  /** lstat, or null when nothing is there. */
  probe(path) {
    return this.lstat(path).catch((err) => { if (err.code === FX.NO_SUCH_FILE) return null; throw err; });
  }

  open(path, flags, a = {}) { return this.expect(this.send(T.OPEN, [str(path), u32(flags), attrs(a)]), T.HANDLE).then((r) => Buffer.from(r.bytes())); }

  close(handle) { return this.send(T.CLOSE, [str(handle)]); }

  /** Up to `len` bytes at `offset` (servers may send fewer); null at the end of the file. */
  async read(handle, offset, len) {
    const res = await this.send(T.READ, [str(handle), u64(offset), u32(len)], { eofOk: true });
    if (!res) return null;
    if (res.type !== T.DATA) throw new SftpError(FX.FAILURE, '远程机器的回应无法识别');
    return Buffer.from(res.r.bytes());
  }

  write(handle, offset, data) { return this.send(T.WRITE, [str(handle), u64(offset), str(data)]); }

  remove(path) { return this.send(T.REMOVE, [str(path)]); }

  mkdir(path) { return this.send(T.MKDIR, [str(path), attrs()]); }

  /** Plain SFTP rename: refuses to replace an existing target. */
  rename(from, to) { return this.send(T.RENAME, [str(from), str(to)]); }

  /** Rename that replaces the target in one step, where the server offers it. */
  get canReplace() { return 'posix-rename@openssh.com' in this.ext; }

  replace(from, to) { return this.send(T.EXTENDED, [str('posix-rename@openssh.com'), str(from), str(to)]); }

  /** Writes all of `data` from offset 0, several requests under way at a time. */
  async writeAll(handle, data, inflight = 8) {
    const parts = [];
    for (let o = 0; o < data.length; o += BLOCK) parts.push(o);
    let next = 0;
    const lane = async () => {
      while (next < parts.length) {
        const o = parts[next];
        next += 1;
        await this.write(handle, o, data.subarray(o, Math.min(data.length, o + BLOCK)));
      }
    };
    await Promise.all(Array.from({ length: Math.min(inflight, parts.length) }, lane));
  }

  /** Ends the session: closes stdin (the server then exits), and kills the child if it lingers. */
  end() {
    if (this.closed) return;
    this.child.stdin.end();
    const t = setTimeout(() => this.destroy(), 3000);
    t.unref?.();
  }

  destroy() {
    if (this.closed && this.child.exitCode !== null) return;
    try { this.child.kill('SIGKILL'); } catch { /* gone */ }
  }
}

/**
 * How many reads to keep under way, learned from how long each takes to come back: enough to keep
 * the line busy (its quickest round trip), plus at most `queueMs` waiting in the tunnel, so a
 * chat's packets sharing that tunnel never queue long behind a download. Between 1 and `most`.
 */
export class Pace {
  constructor(n = 4, most = 64, queueMs = 200) {
    this.f = n;
    this.most = most;
    this.queueMs = queueMs;
    this.min = Infinity;
  }

  get n() { return Math.max(1, Math.min(this.most, Math.round(this.f))); }

  /** A read sent with about `n` under way came back after `ms`. */
  ack(ms) {
    const t = Math.max(1, ms);
    this.min = Math.min(this.min, t);
    const want = Math.min(this.f * 2, (this.n * (this.min + this.queueMs)) / t);
    this.f = Math.max(1, Math.min(this.most, this.f + (want - this.f) / 4));
  }
}

/**
 * Bytes `start`..`end` (inclusive) of an open remote file as a Readable that asks the server for
 * more only while the reader keeps up: at most `pace.n` reads are under way, consumed in order.
 * Destroying it (the browser went away) kills the session at once; `own`: end it when done.
 */
export function readStream(sess, handle, start, end, { pace = new Pace(), own = true, stallMs = 60 * 1000 } = {}) {
  async function* chunks() {
    const queue = [];
    let next = start;
    const ask = (offset, len) => {
      const item = { offset, len, sent: Date.now() };
      item.p = sess.read(handle, offset, len).then((d) => { pace.ack(Date.now() - item.sent); return d; });
      item.p.catch(() => {});
      return item;
    };
    try {
      while (next <= end || queue.length) {
        while (queue.length < pace.n && next <= end) {
          const len = Math.min(BLOCK, end - next + 1);
          queue.push(ask(next, len));
          next += len;
        }
        const head = queue.shift();
        let timer;
        const stalled = new Promise((_, reject) => { timer = setTimeout(() => reject(new SftpError(-1, '远程机器长时间没有回应')), stallMs); });
        const data = await Promise.race([head.p, stalled]).finally(() => clearTimeout(timer));
        if (!data || !data.length) throw new SftpError(FX.EOF, '文件在读取时变短了');
        if (data.length < head.len) queue.unshift(ask(head.offset + data.length, head.len - data.length));
        yield data;
      }
      await sess.close(handle).catch(() => {});
    } finally {
      if (own) sess.end();
    }
  }
  const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: 256 * 1024 });
  stream.once('close', () => { if (!stream.readableEnded) sess.destroy(); });
  return stream;
}
