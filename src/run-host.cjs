'use strict';
// Run host: keeps a reply's CLI alive independently of whoever is watching it.
//
// A CLI used to be a child of the web server (or of an SSH session), so a restart or a dropped
// connection killed the reply. Here one small daemon per computer owns the CLIs. The server
// attaches to a run over a local socket (through SSH for the owner's other computers) and can
// come back at any time: output is numbered by byte offset and kept until acknowledged, input
// is numbered too, so after a reconnect both sides continue exactly where they were.
//
// This file is self-contained CommonJS: run-link.js loads it here, and ships the same text to
// the other computers (Node is all they need). Wire format: a JSON header line, then `n` raw bytes.
//   client → host  hello{secret}  open{id,spec?,from}  in{at,n}  eof  ack{at}  kill{sig}  close  ping
//   host → client  open{pid,in}   out{at,n}  err{n}  in{at}  exit{code,signal}  fail{code,text}  pong

const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const WIN = process.platform === 'win32';
const TICK_MS = 5000;
const IDLE_EXIT_MS = Number(process.env.MAMBABOT_HOST_IDLE_MS) || 60 * 1000; // the daemon leaves when it has had nothing to do for this long
const ORPHAN_MS = Number(process.env.MAMBABOT_HOST_ORPHAN_MS) || 15 * 60 * 1000; // a run nobody has come back to is ended
const RESULT_KEEP_MS = 2 * ORPHAN_MS; // an ended run waits this long for its output to be read
const EXIT_DRAIN_MS = 2000; // output still held open by the CLI's own children after it exited
const KILL_GRACE_MS = 3000;
const BUFFER_MAX = 64 * 1024 * 1024;
const SEND_WINDOW = 1024 * 1024;
const HEADER_MAX = 32 * 1024 * 1024;

/* ---------- frames ---------- */

function frame(header, payload) {
  if (!payload) return Buffer.from(`${JSON.stringify(header)}\n`);
  return Buffer.concat([Buffer.from(`${JSON.stringify({ ...header, n: payload.length })}\n`), payload]);
}

class FrameReader {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buf = Buffer.alloc(0);
    this.header = null;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (!this.header) {
        const nl = this.buf.indexOf(10);
        if (nl < 0) {
          if (this.buf.length > HEADER_MAX) throw new Error('frame header too long');
          return;
        }
        this.header = JSON.parse(this.buf.subarray(0, nl).toString('utf8'));
        this.buf = this.buf.subarray(nl + 1);
      }
      const n = this.header.n || 0;
      if (this.buf.length < n) return;
      const { header } = this;
      const payload = n ? this.buf.subarray(0, n) : null;
      this.header = null;
      this.buf = this.buf.subarray(n);
      this.onFrame(header, payload);
    }
  }
}

/* ---------- finding and ending a CLI ---------- */

/**
 * <name>.exe on PATH (plus ~/.local/bin and %APPDATA%\npm), or an npm .cmd shim whose target (a
 * .js run with this node, or an .exe) is read from the shim; on Linux/macOS the name on PATH.
 */
function resolveBin(name) {
  const home = os.homedir();
  const extra = WIN
    ? [path.join(home, '.local', 'bin'), path.join(process.env.APPDATA || home, 'npm')]
    : [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin'), '/usr/local/bin', '/opt/homebrew/bin'];
  const dirs = (process.env.PATH || '').split(path.delimiter).concat(extra).filter(Boolean);
  for (const d of dirs) {
    for (const ext of (WIN ? ['.exe', '.cmd'] : [''])) {
      const p = path.join(d, name + ext);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      if (ext !== '.cmd') return { cmd: p, pre: [] };
      let text = '';
      try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
      const m = /%~?dp0%?\\([^"%\r\n]+?\.(?:js|cjs|mjs|exe))"?\s+%\*/i.exec(text);
      const target = m && path.join(d, m[1]);
      if (!target || !fs.existsSync(target)) continue;
      return /\.exe$/i.test(target) ? { cmd: target, pre: [] } : { cmd: process.execPath, pre: [target] };
    }
  }
  return null;
}

function killTree(child, signal = 'SIGKILL') {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode) return;
  try {
    if (WIN) cp.spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/** Starts the CLI of a spec, or returns { fail: { code, text } } in the launcher's wording. */
function launch(spec, baseEnv, onSpawnError, stdio = 'pipe') {
  // `direct`: an exact command line (this server's own CLI); otherwise a tool name to look up.
  const r = spec.direct ? { cmd: spec.bin, pre: [] } : resolveBin(spec.bin);
  if (!r) return { fail: { code: 127, text: `MAMBABOT_NO_BIN ${spec.bin}\n` } };
  const env = { ...(spec.env || baseEnv), ...(spec.setEnv || {}) };
  for (const k of spec.unset || []) delete env[k];
  const cwd = spec.cwd || os.homedir();
  let ok = false;
  try { ok = fs.statSync(cwd).isDirectory(); } catch { /* reported below */ }
  if (!ok) return { fail: { code: 126, text: `MAMBABOT_NO_CWD ${cwd}\n` } };
  try {
    const child = cp.spawn(r.cmd, r.pre.concat(spec.args || []), { cwd, env, stdio: ['pipe', stdio, stdio], windowsHide: true, detached: !WIN });
    child.on('error', onSpawnError);
    child.stdin.on('error', () => {});
    return { child };
  } catch (err) {
    return { fail: { code: 125, text: `MAMBABOT_SPAWN ${err.message}\n` } };
  }
}

/* ---------- daemon ---------- */

class Run {
  constructor(host, id, spec, baseEnv) {
    this.host = host;
    this.id = id;
    this.conn = null;
    this.chunks = []; // unacknowledged output: { at, buf }
    this.outEnd = 0;
    this.sentAt = 0;
    this.inAt = 0;
    this.exit = null;
    this.awayMs = 0;
    const { child, fail } = launch(spec, baseEnv, (err) => {
      this.fail = { code: 125, text: `MAMBABOT_SPAWN ${err.message}\n` };
      this.ended(125, null);
    });
    if (fail) { this.fail = fail; return; }
    this.child = child;
    child.stdout.on('data', (buf) => this.output(buf));
    child.stderr.on('data', (buf) => { if (this.conn) this.conn.write(frame({ op: 'err' }, buf)); });
    child.on('exit', (code, signal) => {
      this.drain = setTimeout(() => this.ended(code, signal), EXIT_DRAIN_MS);
    });
    child.on('close', (code, signal) => this.ended(code, signal));
  }

  output(buf) {
    this.chunks.push({ at: this.outEnd, buf });
    this.outEnd += buf.length;
    if (this.outEnd - this.base() > BUFFER_MAX) this.child.stdout.pause();
    this.pump();
  }

  base() { return this.chunks.length ? this.chunks[0].at : this.outEnd; }

  ended(code, signal) {
    if (this.exit) return;
    clearTimeout(this.drain);
    this.exit = { code, signal };
    this.pump();
  }

  /** Sends what the client has not been sent yet, a window at a time. */
  pump() {
    const { conn } = this;
    if (!conn) return;
    for (const c of this.chunks) {
      const end = c.at + c.buf.length;
      if (end <= this.sentAt) continue;
      if (conn.writableLength > SEND_WINDOW) return; // continued on 'drain'
      const buf = c.buf.subarray(this.sentAt - c.at);
      conn.write(frame({ op: 'out', at: this.sentAt }, buf));
      this.sentAt = end;
    }
    if (this.exit && !this.exitSent) {
      this.exitSent = true;
      if (this.fail) conn.write(frame({ op: 'fail', ...this.fail }));
      else conn.write(frame({ op: 'exit', ...this.exit }));
    }
  }

  attach(conn, from) {
    if (from < this.base() || from > this.outEnd) return false;
    if (this.conn && this.conn !== conn) this.conn.destroy();
    this.conn = conn;
    this.awayMs = 0;
    this.sentAt = from;
    this.exitSent = false;
    conn.write(frame({ op: 'open', pid: this.child ? this.child.pid : null, in: this.inAt }));
    conn.on('drain', () => { if (this.conn === conn) this.pump(); });
    this.pump();
    return true;
  }

  ack(at) {
    while (this.chunks.length && this.chunks[0].at + this.chunks[0].buf.length <= at) this.chunks.shift();
    if (this.child && this.child.stdout.isPaused() && this.outEnd - this.base() < BUFFER_MAX / 2) this.child.stdout.resume();
  }

  /** Windows has no polite signal: the interrupt sent before this gets a moment to work. */
  kill(signal) {
    if (!WIN) killTree(this.child, signal);
    else this.killTimer ||= setTimeout(() => killTree(this.child), KILL_GRACE_MS);
  }

  input(at, buf) {
    if (at > this.inAt) throw new Error('input gap');
    const fresh = buf.subarray(Math.min(buf.length, this.inAt - at));
    if (fresh.length) {
      this.inAt += fresh.length;
      if (this.child.stdin.writable) this.child.stdin.write(fresh);
    }
    this.conn.write(frame({ op: 'in', at: this.inAt }));
  }
}

class Host {
  constructor({ secret, log }) {
    this.secret = secret;
    this.log = log;
    this.runs = new Map();
    this.conns = new Set();
    this.idleMs = 0;
  }

  listen(address, onError) {
    this.server = net.createServer((sock) => this.accept(sock));
    this.server.on('error', onError);
    this.server.listen(address);
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  accept(sock) {
    let hello = null;
    let run = null;
    this.conns.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => {
      this.conns.delete(sock);
      if (run && run.conn === sock) run.conn = null;
    });
    const reader = new FrameReader((f, payload) => {
      if (!hello) {
        if (f.op !== 'hello' || f.secret !== this.secret) { sock.destroy(); return; }
        hello = f;
        return;
      }
      if (f.op === 'ping') { sock.write(frame({ op: 'pong' })); return; }
      if (f.op === 'open') { run = this.open(sock, f, hello); return; }
      if (!run || run.conn !== sock) return;
      if (f.op === 'in') run.input(f.at, payload);
      else if (f.op === 'eof') run.child?.stdin.end();
      else if (f.op === 'ack') run.ack(f.at);
      else if (f.op === 'kill') run.kill(f.sig);
      else if (f.op === 'close') { this.runs.delete(run.id); sock.end(); }
    });
    sock.on('data', (chunk) => {
      try { reader.push(chunk); } catch (err) {
        this.log(`connection dropped: ${err.message}`);
        sock.destroy();
      }
    });
  }

  /** A known id is attached to; an unknown one is started when the client sent its spec. */
  open(sock, f, hello) {
    let run = this.runs.get(f.id);
    if (!run && f.spec) {
      run = new Run(this, f.id, f.spec, hello.env || process.env);
      if (!run.child) { sock.write(frame({ op: 'fail', ...run.fail })); return null; }
      this.runs.set(f.id, run);
    }
    if (run?.attach(sock, f.from || 0)) return run;
    sock.write(frame({ op: 'fail', code: 255, text: 'MAMBABOT_GONE\n' }));
    return null;
  }

  // Time away is counted in ticks, so a laptop that sleeps does not use it up.
  tick() {
    for (const run of this.runs.values()) {
      run.awayMs = run.conn ? 0 : run.awayMs + TICK_MS;
      if (!run.exit && run.awayMs > ORPHAN_MS) killTree(run.child);
      if (run.exit && run.awayMs > RESULT_KEEP_MS) this.runs.delete(run.id);
    }
    this.idleMs = this.runs.size || this.conns.size ? 0 : this.idleMs + TICK_MS;
    if (this.idleMs >= IDLE_EXIT_MS) {
      this.server.close();
      process.exit(0);
    }
  }
}

/* ---------- reaching the daemon ---------- */

function secretOf(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'secret');
  try { fs.writeFileSync(file, crypto.randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 }); } catch { /* exists */ }
  return fs.readFileSync(file, 'utf8').trim();
}

/** One address per code version: an older daemon keeps serving the runs it started. */
function addressOf(dir, version) {
  if (!WIN) return path.join(dir, `${version}.sock`);
  const name = crypto.createHash('sha256').update(`${dir}|${secretOf(dir)}|${version}`).digest('hex').slice(0, 24);
  return `\\\\.\\pipe\\mambabot-run-${name}`;
}

function daemonMain(dir, version) {
  const log = (text) => {
    try { fs.appendFileSync(path.join(dir, 'host.log'), `${new Date().toISOString()} ${version} ${text}\n`); } catch { /* best effort */ }
  };
  process.on('SIGHUP', () => {});
  process.on('uncaughtException', (err) => log(`uncaught ${err.stack}`));
  const address = addressOf(dir, version);
  const host = new Host({ secret: secretOf(dir), log });
  host.listen(address, (err) => {
    if (err.code !== 'EADDRINUSE') { log(err.message); process.exit(1); }
    // Another daemon of this version, or on POSIX the socket file of one that was killed.
    const probe = net.connect(address);
    probe.on('connect', () => process.exit(0));
    probe.on('error', () => {
      if (WIN) process.exit(1);
      try { fs.unlinkSync(address); } catch { /* raced */ }
      host.server.listen(address);
    });
  });
}

/**
 * Starts the daemon outside this process's own lifetime. On Windows everything an SSH session
 * starts ends with it, detached or not; a process created through WMI does not belong to it.
 */
function startDaemon({ dir, version, code, ssh }) {
  const file = path.join(dir, `${version}.cjs`);
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, code, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  if (WIN && ssh) {
    const line = [process.execPath, file].map((s) => `"${s}"`).concat('daemon', `"${dir}"`, version).join(' ');
    const script = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${line.replace(/'/g, "''")}' }; exit $r.ReturnValue`;
    const res = cp.spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true, timeout: 20000 });
    if (res.status === 0) return;
  }
  cp.spawn(process.execPath, [file, 'daemon', dir, version], { detached: true, stdio: 'ignore', windowsHide: true, cwd: dir }).unref();
}

function tryConnect(address) {
  return new Promise((resolve) => {
    const sock = net.connect(address);
    sock.once('connect', () => { sock.removeAllListeners('error'); resolve(sock); });
    sock.once('error', () => resolve(null));
  });
}

/** A socket to the daemon (started if needed and allowed), already authenticated; null without one. */
async function connectHost({ dir, version, code, start = true, ssh = false, env = null }) {
  const secret = secretOf(dir);
  const address = addressOf(dir, version);
  let sock = await tryConnect(address);
  if (!sock && start) {
    startDaemon({ dir, version, code, ssh });
    for (let i = 0; i < 100 && !sock; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      sock = await tryConnect(address);
    }
  }
  sock?.write(frame({ op: 'hello', secret, ...(env ? { env } : {}) }));
  return sock;
}

/* ---------- on another computer, at the end of an SSH connection ---------- */

function sayLine(o) { process.stdout.write(`${JSON.stringify(o)}\n`); }

/** Which CLIs are installed here. */
function probe(spec) {
  const tools = {};
  for (const name of spec.tools || []) {
    const r = resolveBin(name);
    if (!r) { tools[name] = null; continue; }
    const v = cp.spawnSync(r.cmd, r.pre.concat(['--version']), { encoding: 'utf8', timeout: 25000, windowsHide: true });
    tools[name] = { path: r.pre[0] || r.cmd, version: String(v.stdout || '').trim().split(/\r?\n/)[0].slice(0, 120), ok: v.status === 0 };
  }
  sayLine({ mambabot: 1, platform: process.platform, home: os.homedir(), host: os.hostname(), node: process.version, tools });
  process.exit(0);
}

/** npm's own entry next to this Node (its .cmd shim cannot be started without a shell). */
function npmCli() {
  const dir = path.dirname(process.execPath);
  return [path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    .find((p) => fs.existsSync(p)) || null;
}

/**
 * Updates one CLI here the way it was installed: its own updater (`spec.self`), npm for an npm
 * install of `spec.pkg`, Homebrew; prints one line with the versions before and after.
 */
function updateTool(spec) {
  const run = (cmd, args) => cp.spawnSync(cmd, args, { encoding: 'utf8', timeout: 10 * 60 * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const versionOf = (r) => {
    if (!r) return null;
    const v = run(r.cmd, r.pre.concat(['--version']));
    return v.status === 0 ? (String(v.stdout || '').match(/\d+\.\d+\.\d+[\w.-]*/) || [null])[0] : null;
  };
  const r = resolveBin(spec.tool);
  if (!r) { sayLine({ mambabot: 1, tool: spec.tool, ok: false, error: 'not_installed' }); process.exit(0); }
  let real = r.pre[0] || r.cmd;
  try { real = fs.realpathSync(real); } catch { /* as found */ }
  const norm = real.split(path.sep).join('/');
  // A running CLI holds its files (Windows cannot replace them), and may be the owner's own
  // session: only an updater made for that (Claude Code's own, outside npm) goes ahead.
  const busy = WIN ? String(run('tasklist', ['/FI', `IMAGENAME eq ${spec.tool}.exe`, '/NH']).stdout || '').toLowerCase().includes(`${spec.tool}.exe`)
    : run('pgrep', ['-x', spec.tool]).status === 0;
  if (busy && (!spec.self || (WIN && norm.includes('/node_modules/')))) {
    sayLine({ mambabot: 1, tool: spec.tool, ok: false, error: 'busy' });
    process.exit(0);
  }
  const before = versionOf(r);
  const want = `${spec.pkg}@${spec.version || 'latest'}`;
  let method = 'manual';
  let res = null;
  let out = '';
  const keep = (x) => { out = `${out}${x.stdout || ''}${x.stderr || ''}${x.error ? x.error.message : ''}`.slice(-2000); return x; };
  const viaNpm = Boolean(spec.pkg && norm.includes(`/node_modules/${spec.pkg}/`) && npmCli());
  if (spec.self) { method = 'self'; res = keep(run(r.cmd, r.pre.concat(spec.self))); }
  // npm, also when the CLI's own updater could not reach the registry: each registry in turn
  // (a computer in China reaches the official one only through a mirror).
  if (viaNpm && (!res || res.status !== 0) && !busy) {
    method = 'npm';
    for (const reg of spec.registries && spec.registries.length ? spec.registries : [null]) {
      res = keep(run(process.execPath, [npmCli(), 'install', '-g', want].concat(reg ? ['--registry', reg] : [])));
      if (res.status === 0) break;
    }
  } else if (!res && /\/(Cellar|homebrew)\//i.test(norm)) { method = 'brew'; res = keep(run('brew', ['upgrade', spec.tool])); }
  sayLine({ mambabot: 1, tool: spec.tool, method, path: real, before, after: res ? versionOf(resolveBin(spec.tool)) : before, ok: Boolean(res && res.status === 0), out });
  process.exit(0);
}

/** A short-lived CLI (account and model checks) that lives and dies with the connection. */
function runDirect(spec, rest) {
  const { child, fail } = launch(spec, process.env, (e) => { process.stderr.write(`MAMBABOT_SPAWN ${e.message}\n`); process.exit(125); });
  if (fail) { process.stderr.write(fail.text); process.exit(fail.code); }
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  child.on('exit', () => setTimeout(() => process.exit(child.exitCode ?? 1), 300).unref());
  child.on('close', (code) => process.exit(code ?? 1));
  if (rest.length) child.stdin.write(rest);
  process.stdin.on('data', (c) => child.stdin.write(c));
  process.stdin.on('end', () => { child.stdin.end(); setTimeout(() => killTree(child), 20000); });
}

/** Joins the SSH connection to this computer's daemon. */
async function relay(spec, rest, code) {
  const dir = path.join(os.homedir(), '.mambabot', 'run-host');
  const early = [rest];
  const hold = (c) => early.push(c);
  process.stdin.on('data', hold);
  const sock = await connectHost({ dir, version: spec.version, code, start: spec.start, ssh: true, env: process.env });
  process.stdin.removeListener('data', hold);
  if (!sock) {
    process.stdout.write(frame({ op: 'fail', code: 255, text: spec.start ? 'MAMBABOT_HOST\n' : 'MAMBABOT_GONE\n' }), () => process.exit(0));
    return;
  }
  for (const c of early) sock.write(c);
  process.stdin.pipe(sock);
  sock.pipe(process.stdout);
  sock.on('error', () => process.exit(0));
  sock.on('close', () => process.exit(0));
  process.stdout.on('error', () => process.exit(0));
}

/** Entry on another computer: `rest` is what followed the code on stdin, first a spec line. */
function remoteMain(code, rest) {
  let buf = rest;
  const onData = (c) => {
    buf = Buffer.concat([buf, c]);
    const i = buf.indexOf(10);
    if (i < 0) return;
    process.stdin.removeListener('data', onData);
    process.stdin.removeListener('end', onEnd);
    const tail = buf.subarray(i + 1);
    let spec;
    try { spec = JSON.parse(Buffer.from(buf.subarray(0, i).toString('latin1'), 'base64').toString('utf8')); } catch {
      process.stderr.write('MAMBABOT_BAD_SPEC\n');
      process.exit(2);
    }
    if (spec.mode === 'probe') probe(spec);
    else if (spec.mode === 'update') updateTool(spec);
    else if (spec.mode === 'relay') relay(spec, tail, code);
    else runDirect(spec, tail);
  };
  const onEnd = () => process.exit(2);
  process.stdin.on('data', onData);
  process.stdin.on('end', onEnd);
  if (buf.length) onData(Buffer.alloc(0));
}

module.exports = { FrameReader, connectHost, frame, remoteMain };

if (require.main === module && process.argv[2] === 'daemon') daemonMain(process.argv[3], process.argv[4]);
