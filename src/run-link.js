import { failureOf, sshFailure, operationError, launcherError } from './ssh-diagnostics.js';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import runHost from './run-host.cjs';

// The server's end of a run kept alive by a run host (run-host.cjs). `DurableChild` looks like
// the ChildProcess the CLI wrappers already drive (stdin, stdout, stderr, kill, 'close'), but a
// lost connection is not the end of it: it reconnects and continues from the exact byte, and a
// later server process can attach to the same run again.

const { FrameReader, ORPHAN_MS, connectHost, frame } = runHost;
/** In a remote run's args and env: the run's tunnel address there; FILE + text: a private file. */
export const { TUNNEL, FILE } = runHost;

export const HOST_CODE = readFileSync(fileURLToPath(new URL('./run-host.cjs', import.meta.url)), 'utf8');
export const HOST_VERSION = createHash('sha256').update(HOST_CODE).digest('hex').slice(0, 12);

const IN_CHUNK = 256 * 1024;
const ACK_EVERY = 256 * 1024;
const DEFAULTS = {
  // How long a lost connection may last before the reply is given up. Longer than the computer
  // keeps a run nobody has come back to (it may notice the loss a little later than we do): only
  // then has the work there ended, and another AI that takes over does not do it a second time.
  graceMs: ORPHAN_MS + 3 * 60 * 1000,
  openMs: 90 * 1000, // one connection attempt, from start to the host's answer
  firstTries: 2, // attempts before a run that never started counts as failed, unless the link asks for patience
  pingMs: 15 * 1000,
  silentMs: 75 * 1000, // a connection that has said nothing for this long is dead
  retryMs: 1000,
  retryMaxMs: 20 * 1000,
  // Ending what a given-up reply left running on a computer that is away.
  killRetryMs: 5 * 60 * 1000,
  killKeepMs: 24 * 60 * 60 * 1000,
};

// A retry cannot fix configuration. Nobody listening is as final for a computer that is off, but
// not for one that was there a moment ago: its tunnel is being built again (see `patience`).
const CONFIGURATION = new Set(['dns', 'auth', 'identity']);
const ABSENT = new Set(['refused', 'network']);

export class DurableChild extends EventEmitter {
  /**
   * @param link   { version, connect({ start }) → connection, patience?() } reaches the run host. A
   *   connection emits 'data' (Buffer) and 'close' ({ stderr, code }), and has write(buf) and
   *   destroy(). `patience`: ms a run that has not started may wait for the computer to come back.
   * @param spec   what to run; absent to attach to a run that is already there
   * @param from   output offset to continue at (bytes already handled by an earlier server)
   * @param input  what `unsent()` gave an earlier server: input that may not have arrived
   * @param autoAck  output counts as handled once delivered; otherwise the owner calls ack(),
   *   and unacknowledged output can be read again after a restart
   * @param tunnel  () → port on this computer that the run's tunnel leads to (run-host.cjs)
   */
  constructor({ id, link, spec = null, from = 0, input = null, autoAck = true, timing = {}, tunnel = null }) {
    super();
    this.id = id;
    this.link = link;
    this.spec = spec;
    this.tunnelTo = tunnel;
    this.tunnelPort = null; // the run's end of it, on the computer it runs on
    this.tsocks = new Map();
    this.autoAck = autoAck;
    this.t = { ...DEFAULTS, ...timing };
    this.pid = undefined;
    this.hostPid = null;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.state = 'connecting'; // connecting | up | down | closed
    this.opened = false; // the host has confirmed the run at least once
    this.outAt = from;
    this.acked = from;
    this.pending = input?.data ? [Buffer.from(input.data, 'base64')] : []; // input the host has not confirmed
    this.inStart = input?.at || 0; // offset of pending[0]
    this.inputKnown = Boolean(input);
    this.inputEnded = Boolean(input?.ended);
    this.tries = 0;
    this.downSince = 0;
    this.outcome = { kind: 'cli' };
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new Writable({
      highWaterMark: 16 * 1024 * 1024,
      write: (chunk, _enc, done) => { this.input(chunk); done(); },
      final: (done) => { this.inputEnded = true; if (this.state === 'up') this.send({ op: 'eof' }); done(); },
    });
    queueMicrotask(() => this.connect());
  }

  /* ---------- connection ---------- */

  connect() {
    if (this.state === 'closed') return;
    clearTimeout(this.retryTimer);
    // Stopped before it is known to have started: only looked for from now on, to end it there.
    const start = !this.opened && Boolean(this.spec) && !this.wantKill;
    const conn = this.link.connect({ start });
    this.conn = conn;
    this.rx = Date.now();
    const reader = new FrameReader((f, payload) => { if (this.conn === conn) this.onFrame(f, payload); });
    conn.on('data', (chunk) => {
      this.rx = Date.now();
      try { reader.push(chunk); } catch { conn.destroy(); }
    });
    conn.on('close', (info = {}) => this.lost(conn, info));
    conn.write(frame({ op: 'open', id: this.id, from: this.outAt, ...(start ? { spec: this.spec } : {}) }));
    this.openTimer = setTimeout(() => { conn.late = true; conn.destroy(); }, this.t.openMs);
  }

  send(header, payload) {
    if (this.state === 'up') this.conn.write(frame(header, payload));
  }

  onFrame(f, payload) {
    switch (f.op) {
      case 'open': this.onOpen(f); break;
      case 'out': {
        const fresh = payload.subarray(Math.max(0, this.outAt - f.at));
        this.outAt = Math.max(this.outAt, f.at + payload.length);
        if (fresh.length && !this.reported) this.stdout.write(fresh);
        if (this.autoAck && this.outAt - this.acked >= ACK_EVERY) this.ack(this.outAt);
        break;
      }
      case 'err': if (!this.reported) this.stderr.write(payload); break;
      case 'in': this.confirmInput(f.at); break;
      case 'exit': this.finish(f.code, f.signal); break;
      case 'fail': this.finish(f.code ?? 1, null, f.text, { kind: 'host' }); break;
      case 'topen': this.tunnelOpen(f.c); break;
      case 'tdata': this.tsocks.get(f.c)?.write(payload); break;
      case 'tclose': { const sock = this.tsocks.get(f.c); this.tsocks.delete(f.c); sock?.end(); break; }
      default: break;
    }
  }

  /** The CLI opened a connection through its tunnel: it is joined to the port here. */
  tunnelOpen(c) {
    const port = this.tunnelTo?.();
    if (!port) { this.send({ op: 'tclose', c }); return; }
    const sock = netConnect(port, '127.0.0.1');
    this.tsocks.set(c, sock);
    sock.on('data', (buf) => this.send({ op: 'tdata', c }, buf));
    sock.on('close', () => { if (this.tsocks.get(c) === sock) { this.tsocks.delete(c); this.send({ op: 'tclose', c }); } });
    sock.on('error', () => {});
  }

  dropTunnel() {
    const socks = [...this.tsocks.values()];
    this.tsocks.clear();
    for (const sock of socks) sock.destroy();
  }

  onOpen(f) {
    clearTimeout(this.openTimer);
    const back = this.opened;
    if (!back && !this.inputKnown) this.inStart = f.in;
    this.opened = true;
    this.state = 'up';
    this.tries = 0;
    this.downSince = 0;
    this.hostPid = f.pid;
    this.tunnelPort = f.tunnel || null;
    if (this.link.local) this.pid = f.pid; // only a pid of this computer may be signalled directly
    this.confirmInput(f.in);
    let at = this.inStart;
    for (const buf of this.pending) {
      this.send({ op: 'in', at }, buf);
      at += buf.length;
    }
    if (this.inputEnded) this.send({ op: 'eof' });
    if (this.wantKill) this.send({ op: 'kill', sig: this.wantKill });
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.rx > this.t.silentMs) this.conn.destroy();
      else this.send({ op: 'ping' });
    }, this.t.pingMs);
    this.emit('link', { state: 'up', again: back });
  }

  lost(conn, { stderr = '', code = null } = {}) {
    if (this.conn !== conn || this.state === 'closed') return;
    clearTimeout(this.openTimer);
    clearInterval(this.pingTimer);
    this.dropTunnel();
    this.conn = null;
    this.tries += 1;
    if (!this.opened && this.spec) {
      const failure = !this.link.local && (conn?.late ? failureOf('handshakeTimeout') : sshFailure({ code, stderr }));
      const error = !this.link.local && !conn?.late && (operationError({ code }) || (!failure && launcherError(stderr)));
      this.startBy ??= Date.now() + (this.link.patience?.() || 0);
      const waiting = Date.now() < this.startBy;
      // Never started (as far as we know). Asking again with the same id cannot start it twice.
      if (error || CONFIGURATION.has(failure?.stage) || (!waiting && (this.tries >= this.t.firstTries || ABSENT.has(failure?.stage)))) {
        this.finish(code ?? 255, null, stderr, { kind: 'relay', failure, error });
        return;
      }
      if (waiting) this.emit('link', { state: 'down', starting: true });
    } else {
      if (!this.downSince) {
        this.downSince = Date.now();
        this.state = 'down';
        this.emit('link', { state: 'down' });
      }
      const away = Date.now() - this.downSince;
      if (away > this.t.graceMs && !this.reported) this.giveUp();
      if (away > this.t.killKeepMs) { this.close(); return; }
    }
    const wait = this.reported ? Math.min(this.t.killRetryMs, this.t.retryMs * 2 ** Math.min(this.tries - 1, 12))
      : Math.min(this.t.retryMaxMs, this.t.retryMs * 2 ** Math.min(this.tries - 1, 6));
    this.retryTimer = setTimeout(() => this.connect(), wait * (0.75 + Math.random() / 2));
    if (this.reported) this.retryTimer.unref?.(); // only delivering a kill: nobody waits for it
  }

  /**
   * The line has been down for too long: the reply ends here. The CLI over there may go on (a
   * laptop asleep does not count the time), next to whatever is started in its place, so it is
   * ended as soon as the computer can be reached.
   */
  giveUp() {
    this.outcome = { kind: 'lost', stderr: 'MAMBABOT_LOST\n' };
    this.transportFailure = 'MAMBABOT_LOST';
    this.wantKill = 'SIGKILL';
    this.pending = [];
    this.inputEnded = false;
    this.stderr.write('MAMBABOT_LOST\n');
    this.report(255, null);
  }

  /* ---------- input and output ---------- */

  /** Input the host has not confirmed, for a later server process; null when there is none. */
  unsent() {
    const data = Buffer.concat(this.pending);
    return data.length || this.inputEnded ? { at: this.inStart, data: data.toString('base64'), ...(this.inputEnded ? { ended: true } : {}) } : null;
  }

  input(chunk) {
    for (let i = 0; i < chunk.length; i += IN_CHUNK) {
      const buf = Buffer.from(chunk.subarray(i, i + IN_CHUNK));
      const at = this.inStart + this.pending.reduce((n, b) => n + b.length, 0);
      this.pending.push(buf);
      this.send({ op: 'in', at }, buf);
    }
  }

  confirmInput(at) {
    while (this.pending.length && at > this.inStart) {
      const take = Math.min(this.pending[0].length, at - this.inStart);
      this.inStart += take;
      if (take === this.pending[0].length) this.pending.shift();
      else this.pending[0] = this.pending[0].subarray(take);
    }
    // More arrived than the checkpoint this began with knew of: what is typed next goes after it.
    if (!this.pending.length && at > this.inStart) this.inStart = at;
  }

  /** Output up to this offset is safely handled; the host may drop it. */
  ack(at) {
    if (at <= this.acked) return;
    this.acked = at;
    this.send({ op: 'ack', at });
  }

  /* ---------- endings ---------- */

  kill(signal = 'SIGTERM') {
    if (this.state === 'closed') return false;
    this.killed = true;
    this.wantKill = signal;
    this.send({ op: 'kill', sig: signal });
    // A stop must not wait for a slow or lost connection: it takes effect here now, and over
    // there when this arrives (or, if nobody returns, by itself).
    if (signal === 'SIGKILL' && !(this.link.local && this.state === 'up')) this.report(null, signal);
    return true;
  }

  /** Resolves once the host has everything sent so far (at most `ms` later). */
  async settled(ms) {
    const until = Date.now() + ms;
    while ((this.state === 'connecting' || (this.state === 'up' && this.pending.length)) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  }

  /** Lets go of the run without ending it, for a later server process to attach to. */
  detach() {
    const { conn } = this;
    this.close();
    conn?.destroy();
  }

  close() {
    this.state = 'closed';
    this.conn = null;
    this.dropTunnel();
    clearTimeout(this.openTimer);
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
  }

  finish(code, signal, stderr = '', outcome = { kind: 'cli' }) {
    if (!this.reported) this.outcome = outcome;
    const { conn } = this;
    if (conn && this.opened) conn.write(frame({ op: 'close' }));
    this.close();
    // The host closes first once it has let the run go; do not wait for it for long.
    if (conn) setTimeout(() => conn.destroy(), 1000).unref?.();
    if (stderr && !this.reported) {
      // A host failure is a control frame, not CLI stderr. ACP consumers
      // only need the fixed status marker, never the raw error or path.
      this.transportFailure = /^MAMBABOT_(?:GONE|LOST|SPAWN|NO_BIN|NO_CWD|HOST)\b/.exec(stderr)?.[0] || '';
      if (outcome.kind === 'host' || outcome.kind === 'lost') outcome.stderr = stderr;
      this.stderr.write(stderr);
    }
    this.report(code, signal);
  }

  /** 'exit' and 'close' as a ChildProcess emits them: after the output has been read. */
  report(code, signal) {
    if (this.reported) return;
    this.reported = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.once('end', () => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
    this.stderr.end();
    this.stdout.end();
  }
}

/**
 * MCP servers (ACP form: url, headers as a list) as a remote run reaches them: through its
 * tunnel; none when it has no tunnel.
 */
export function throughTunnel(servers, child) {
  const port = child?.tunnelPort;
  if (!port) return (servers || []).filter((s) => !String(s.url).includes(TUNNEL));
  return (servers || []).map((s) => ({ ...s, url: String(s.url).split(TUNNEL).join(`127.0.0.1:${port}`) }));
}

/** What every way of reaching a run host shares: buffered writes until it is there, one 'close'. */
export class HostConnection extends EventEmitter {
  constructor() {
    super();
    this.sink = null;
    this.early = [];
    this.gone = false;
  }

  ready(sink) {
    if (this.gone) return;
    this.sink = sink;
    for (const buf of this.early.splice(0)) sink.write(buf);
  }

  write(buf) {
    if (this.gone) return;
    if (this.sink) this.sink.write(buf);
    else this.early.push(buf);
  }

  ended(info) {
    if (this.gone) return;
    this.gone = true;
    this.emit('close', info);
  }
}

/** The run host on this server: keeps replies running while MambaBot itself restarts. */
export class LocalRunHost {
  constructor(dir, { timing = {} } = {}) {
    this.dir = dir;
    this.timing = timing;
  }

  link(version = HOST_VERSION) {
    return {
      version,
      local: true,
      connect: ({ start }) => {
        const conn = new HostConnection();
        let sock = null;
        conn.destroy = () => { sock?.destroy(); conn.ended({}); };
        connectHost({ dir: this.dir, version, code: HOST_CODE, start: start && version === HOST_VERSION }).then((s) => {
          sock = s;
          if (!s) {
            // Not starting one means attaching: no host, no run.
            if (!start) conn.emit('data', frame({ op: 'fail', code: 255, text: 'MAMBABOT_GONE\n' }));
            conn.ended({ stderr: 'MAMBABOT_HOST\n' });
            return;
          }
          if (conn.gone) { s.destroy(); return; }
          s.on('data', (chunk) => conn.emit('data', chunk));
          s.on('error', () => {});
          s.on('close', () => conn.ended({}));
          conn.ready(s);
        }, (err) => conn.ended({ stderr: `MAMBABOT_HOST ${err.message}\n` }));
        return conn;
      },
    };
  }

  spawn(bin, args, { cwd, env, id, ...rest }) {
    return new DurableChild({
      id, link: this.link(), spec: { bin, args, cwd, env, direct: true }, timing: this.timing, ...rest,
    });
  }

  attach({ id, version, from, ...rest }) {
    return new DurableChild({ id, link: this.link(version), from, timing: this.timing, ...rest });
  }
}
