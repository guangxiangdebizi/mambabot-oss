// Stand-in for the remote end of `ssh -s <host> sftp`: an SFTP version 3 server on stdin/stdout
// over the local folder FAKE_SFTP_ROOT, as if it were the remote file system (the same mapping
// as fake-sftp.mjs). Behaves like OpenSSH's sftp-server where it matters: plain RENAME refuses an
// existing target, posix-rename@openssh.com replaces it, realpath allows a missing last part.
// FAKE_SFTP_NO_POSIX_RENAME hides the extension; FAKE_SFTP_MAX_READ caps each read (short reads);
// FAKE_SFTP_SERVED names a file that always holds how many bytes were read so far.
// FAKE_SFTP_WINDOWS acts like Windows' sftp-server, with every symlink as a junction: realpath
// does not resolve it, lstat shows the folder it points to, readlink fails with BAD_MESSAGE.
import {
  closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { posix, relative, sep } from 'node:path';

const OK = 0; const EOF = 1; const NO_FILE = 2; const DENIED = 3; const FAILURE = 4; const BAD = 5;

export function serve() {
  const ROOT = realpathSync(process.env.FAKE_SFTP_ROOT);
  const WIN = Boolean(process.env.FAKE_SFTP_WINDOWS);
  const maxRead = Number(process.env.FAKE_SFTP_MAX_READ) || 64 * 1024;
  const local = (remote) => ROOT + posix.resolve('/', remote);
  const remoteOf = (real) => {
    const rel = relative(ROOT, real).split(sep).join('/');
    return rel.startsWith('..') ? `/outside-root/${rel}` : `/${rel}`.replace(/\/$/, '') || '/';
  };
  const handles = new Map();
  let nextHandle = 1;
  let served = 0;

  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; };
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(v)); return b; };
  const str = (v) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v)); return Buffer.concat([u32(b.length), b]); };
  const attrs = (st) => Buffer.concat([u32(1 | 2 | 4 | 8), u64(st.size), u32(1000), u32(1000), u32(st.mode), u32(Math.floor(st.atimeMs / 1000)), u32(Math.floor(st.mtimeMs / 1000))]);
  const send = (type, id, ...parts) => {
    const body = Buffer.concat([Buffer.from([type]), ...(id === null ? [] : [u32(id)]), ...parts]);
    process.stdout.write(Buffer.concat([u32(body.length), body]));
  };
  const status = (id, code, msg = '') => send(101, id, u32(code), str(msg), str(''));
  const codeOf = (err) => (err.code === 'ENOENT' || err.code === 'ENOTDIR' ? NO_FILE : err.code === 'EACCES' || err.code === 'EPERM' ? DENIED : FAILURE);

  function realpath(p) {
    const abs = posix.resolve('/', p);
    if (WIN) {
      lstatSync(local(posix.dirname(abs)));
      return abs;
    }
    try {
      return remoteOf(realpathSync(local(abs)));
    } catch {
      const parent = realpathSync(local(posix.dirname(abs)));
      return posix.join(remoteOf(parent), posix.basename(abs));
    }
  }

  function handle(type, id, r) {
    const path = () => r.str();
    switch (type) {
      case 16: return send(104, id, u32(1), str(realpath(path())), str(''), u32(0));
      case 17: return send(105, id, attrs(statSync(local(path()))));
      case 7: { const p = local(path()); return send(105, id, attrs(WIN ? statSync(p) : lstatSync(p))); }
      case 19: {
        const p = local(path());
        if (!lstatSync(p).isSymbolicLink()) return status(id, WIN ? FAILURE : BAD, 'not a link');
        if (WIN) return status(id, BAD, 'Bad message');
        return send(104, id, u32(1), str(remoteOf(realpathSync(p))), str(''), u32(0));
      }
      case 3: {
        const p = local(path());
        const flags = r.u32();
        const write = flags & 2;
        const mode = flags & 0x20 ? 'wx' : flags & 0x10 ? 'w' : write ? (existsSync(p) ? 'r+' : 'w') : 'r';
        if (!write && lstatSync(p).isDirectory()) return status(id, FAILURE, 'is a directory');
        const h = String(nextHandle++);
        handles.set(h, openSync(p, mode, 0o644));
        return send(102, id, str(h));
      }
      case 4: { const h = r.str(); closeSync(handles.get(h)); handles.delete(h); return status(id, OK); }
      case 8: return send(105, id, attrs(fstatSync(handles.get(r.str()))));
      case 5: {
        const fd = handles.get(r.str());
        const offset = r.u64();
        const len = Math.min(r.u32(), maxRead);
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, offset);
        served += n;
        if (process.env.FAKE_SFTP_SERVED) writeFileSync(process.env.FAKE_SFTP_SERVED, String(served));
        return n ? send(103, id, str(buf.subarray(0, n))) : status(id, EOF, 'EOF');
      }
      case 6: {
        const fd = handles.get(r.str());
        const offset = r.u64();
        const data = r.bytes();
        writeSync(fd, data, 0, data.length, offset);
        return status(id, OK);
      }
      case 13: unlinkSync(local(path())); return status(id, OK);
      case 14: mkdirSync(local(path())); return status(id, OK);
      case 15: rmdirSync(local(path())); return status(id, OK);
      case 9: return status(id, OK);
      case 18: {
        const from = local(path());
        const to = local(path());
        if (existsSync(to)) return status(id, FAILURE, 'Failure');
        renameSync(from, to);
        return status(id, OK);
      }
      case 200: {
        const name = r.str();
        if (name !== 'posix-rename@openssh.com' || process.env.FAKE_SFTP_NO_POSIX_RENAME) return status(id, 8, 'unsupported');
        renameSync(local(path()), local(path()));
        return status(id, OK);
      }
      default: return status(id, 8, 'unsupported');
    }
  }

  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    process.stdin.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const len = buf.readUInt32BE(0);
        const p = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        const r = {
          o: 1,
          u32() { const v = p.readUInt32BE(this.o); this.o += 4; return v; },
          u64() { const v = Number(p.readBigUInt64BE(this.o)); this.o += 8; return v; },
          bytes() { const n = this.u32(); const v = p.subarray(this.o, this.o + n); this.o += n; return v; },
          str() { return this.bytes().toString('utf8'); },
        };
        const type = p[0];
        if (type === 1) {
          send(2, null, u32(3), ...(process.env.FAKE_SFTP_NO_POSIX_RENAME ? [] : [str('posix-rename@openssh.com'), str('1')]));
          continue;
        }
        const id = r.u32();
        try {
          handle(type, id, r);
        } catch (err) {
          status(id, codeOf(err), err.message);
        }
      }
    });
    process.stdin.on('end', resolve);
  });
}
