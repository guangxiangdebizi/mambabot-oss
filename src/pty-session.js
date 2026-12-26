// Real interactive PTY session manager (zero external npm dependencies):
// - Local Linux hosts: spawns a tiny stdlib Python3 PTY bridge (pty.openpty + fcntl TIOCSWINSZ)
//   so `export`, virtualenvs, full-screen tools, colors, and live resize work genuinely.
// - Remote projects / SSH hosts: opens `ssh -tt <host>` inside a local PTY bridge (so resize
//   propagates over SSH SIGWINCH cleanly and remote projects land directly on the remote host!).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { closeChildTree, sanitizeChildEnv, yieldMemory } from './proc.js';

const MAX_SESSIONS = 12;
const MAX_SCROLLBACK = 128 * 1024;
const IDLE_TTL_MS = 60 * 60 * 1000; // 1 hour after last subscriber disconnects
const RESIZE_PREFIX = '\x1b]9999;resize;';

// Zero-dependency Python3 PTY bridge: reads stdin -> PTY master; detects inline OSC resize control
// frames (`\x1b]9999;resize;<cols>;<rows>\x07`) to call TIOCSWINSZ live without extra FDs.
const PY_PTY_BRIDGE = `
import os, pty, select, signal, struct, sys, termios, fcntl, subprocess

cols = int(os.environ.get('MB_PTY_COLS', '100'))
rows = int(os.environ.get('MB_PTY_ROWS', '28'))
argv = sys.argv[1:] or [os.environ.get('SHELL', '/bin/bash'), '-i']

master, slave = pty.openpty()
def set_size(c, r):
    try:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', max(4, min(200, r)), max(20, min(400, c)), 0, 0))
    except Exception:
        pass
set_size(cols, rows)

def preexec():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, preexec_fn=preexec, close_fds=True)
os.close(slave)

buf = b''
PREFIX = b'\\x1b]9999;resize;'
try:
    while True:
        rlist = [master, 0]
        try:
            r, _, _ = select.select(rlist, [], [], 0.25)
        except InterruptedError:
            continue
        if master in r:
            try:
                data = os.read(master, 8192)
            except OSError:
                break
            if not data:
                break
            os.write(1, data)
        if 0 in r:
            chunk = os.read(0, 4096)
            if not chunk:
                break
            buf += chunk
            while True:
                idx = buf.find(PREFIX)
                if idx < 0:
                    if buf:
                        os.write(master, buf)
                        buf = b''
                    break
                if idx > 0:
                    os.write(master, buf[:idx])
                    buf = buf[idx:]
                bell = buf.find(b'\\x07', len(PREFIX))
                if bell < 0:
                    if len(buf) > 64:
                        os.write(master, buf)
                        buf = b''
                    break
                body = buf[len(PREFIX):bell].decode('ascii', 'ignore')
                buf = buf[bell + 1:]
                parts = body.split(';')
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    set_size(int(parts[0]), int(parts[1]))
                    try:
                        os.killpg(os.getpgid(proc.pid), signal.SIGWINCH)
                    except Exception:
                        pass
        if proc.poll() is not None:
            while True:
                try:
                    rr, _, _ = select.select([master], [], [], 0.05)
                    if not rr:
                        break
                    tail = os.read(master, 8192)
                    if not tail:
                        break
                    os.write(1, tail)
                except OSError:
                    break
            break
finally:
    try:
        os.close(master)
    except OSError:
        pass
    if proc.poll() is None:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except Exception:
            pass
sys.exit(proc.wait() if proc.poll() is not None else 0)
`;

const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class PtyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class PtySessionManager extends EventEmitter {
  constructor({ log = console, spawnImpl = spawn, pythonBin = 'python3' } = {}) {
    super();
    this.log = log;
    this.spawnImpl = spawnImpl;
    this.pythonBin = pythonBin;
    this.sessions = new Map();
    this.gcTimer = setInterval(() => this.gc(), 60 * 1000).unref();
  }

  list(rootKey = null) {
    const out = [];
    for (const s of this.sessions.values()) {
      if (rootKey && s.rootKey !== rootKey) continue;
      out.push(this.summary(s));
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  summary(s) {
    return {
      id: s.id,
      rootKey: s.rootKey,
      label: s.label,
      cwd: s.cwd,
      remoteHost: s.remoteHost || null,
      remoteDir: s.remoteDir || null,
      cols: s.cols,
      rows: s.rows,
      alive: s.alive,
      exitCode: s.exitCode,
      createdAt: s.createdAt,
      clients: s.clients.size,
    };
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  async create({ rootKey = 'default', cwd, remoteHost = null, remoteDir = null, label = '', cols = 100, rows = 28 } = {}) {
    const aliveCount = [...this.sessions.values()].filter((s) => s.alive).length;
    if (aliveCount >= MAX_SESSIONS) throw new PtyError(429, `交互终端数量已达上限（${MAX_SESSIONS} 个），请先关闭不用的标签页`);

    const safeCols = Math.max(20, Math.min(400, Number(cols) || 100));
    const safeRows = Math.max(4, Math.min(200, Number(rows) || 28));
    let targetCwd = cwd || process.cwd();
    if (!remoteHost) {
      const ok = await stat(targetCwd).then((st) => st.isDirectory(), () => false);
      if (!ok) throw new PtyError(400, `目录不存在：${targetCwd}`);
    }

    let argv;
    if (remoteHost) {
      const host = String(remoteHost).trim();
      if (!SSH_HOST_RE.test(host)) throw new PtyError(400, '远程主机名格式无效');
      const baseArgs = ['ssh', '-tt', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', host];
      if (remoteDir && !/[\r\n\0]/.test(remoteDir)) {
        // Safely attempt cd if POSIX path; Windows hosts ignore & stay at home shell.
        const isPosix = remoteDir.startsWith('/');
        if (isPosix) {
          const escaped = remoteDir.replace(/'/g, "'\\''");
          baseArgs.push(`cd '${escaped}' 2>/dev/null; exec \${SHELL:-/bin/bash} -l`);
        }
      }
      argv = baseArgs;
    } else {
      argv = [process.env.SHELL || '/bin/bash', '-i'];
    }

    const id = randomUUID();
    const env = sanitizeChildEnv(process.env, {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      MB_PTY_COLS: String(safeCols),
      MB_PTY_ROWS: String(safeRows),
    });

    const child = yieldMemory(this.spawnImpl(this.pythonBin, ['-u', '-c', PY_PTY_BRIDGE, ...argv], {
      cwd: remoteHost ? undefined : targetCwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    }));

    const session = {
      id,
      rootKey,
      label: String(label || (remoteHost ? `SSH: ${remoteHost}` : `终端 ${this.list(rootKey).length + 1}`)).slice(0, 48),
      cwd: targetCwd,
      remoteHost: remoteHost || null,
      remoteDir: remoteDir || null,
      cols: safeCols,
      rows: safeRows,
      child,
      alive: true,
      exitCode: null,
      createdAt: new Date().toISOString(),
      lastActivity: Date.now(),
      scrollback: '',
      clients: new Set(),
    };

    const pushOut = (chunk) => {
      const text = chunk.toString('utf8');
      session.lastActivity = Date.now();
      session.scrollback += text;
      if (session.scrollback.length > MAX_SCROLLBACK) session.scrollback = session.scrollback.slice(-MAX_SCROLLBACK);
      for (const fn of session.clients) {
        try { fn({ type: 'out', data: text }); } catch { /* ignore */ }
      }
    };

    child.stdout.on('data', pushOut);
    child.stderr.on('data', pushOut);
    child.stdin.on('error', () => {});
    child.on('error', (err) => {
      pushOut(Buffer.from(`\r\n[PTY 启动失败: ${err.message}]\r\n`));
      session.alive = false;
      session.exitCode = -1;
      for (const fn of session.clients) fn({ type: 'exit', code: -1 });
    });
    child.on('close', (code) => {
      session.alive = false;
      session.exitCode = code ?? 0;
      for (const fn of session.clients) {
        try { fn({ type: 'exit', code: session.exitCode }); } catch { /* ignore */ }
      }
    });

    this.sessions.set(id, session);
    return this.summary(session);
  }

  write(id, data) {
    const s = this.sessions.get(id);
    if (!s || !s.alive || !s.child?.stdin?.writable) return false;
    s.lastActivity = Date.now();
    s.child.stdin.write(data);
    return true;
  }

  resize(id, cols, rows) {
    const s = this.sessions.get(id);
    if (!s || !s.alive || !s.child?.stdin?.writable) return false;
    s.cols = Math.max(20, Math.min(400, Number(cols) || s.cols));
    s.rows = Math.max(4, Math.min(200, Number(rows) || s.rows));
    s.child.stdin.write(`${RESIZE_PREFIX}${s.cols};${s.rows}\x07`);
    return true;
  }

  attach(id, listener) {
    const s = this.sessions.get(id);
    if (!s) return null;
    s.lastActivity = Date.now();
    s.clients.add(listener);
    if (s.scrollback) listener({ type: 'out', data: s.scrollback });
    if (!s.alive) listener({ type: 'exit', code: s.exitCode ?? 0 });
    return () => {
      s.clients.delete(listener);
      s.lastActivity = Date.now();
    };
  }

  close(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    if (s.alive && s.child) closeChildTree(s.child);
    s.alive = false;
    this.sessions.delete(id);
    return true;
  }

  gc() {
    const now = Date.now();
    for (const [id, s] of this.sessions) {
      if (s.clients.size === 0 && (!s.alive || now - s.lastActivity > IDLE_TTL_MS)) {
        this.close(id);
      }
    }
  }

  shutdown() {
    clearInterval(this.gcTimer);
    for (const id of [...this.sessions.keys()]) this.close(id);
  }
}
