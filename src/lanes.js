// An owner's computer is usually reached through one tunnel, so a file copy and a chat share it.
// Left alone, a copy fills every buffer on the way, and on a slow line a chat then waits behind it
// for minutes. So copies (by sftp) give way: they never have more under way than the line carries
// in about a second, and they pause while a connection for a chat is being made.

const BLOCK = 16 * 1024; // one sftp request
const FIRST = 4; // requests under way at a time, until the line's speed is known
const MOST = 64;
const TELLING = 64 * 1024; // a smaller copy says little about the speed
const PAUSE_MS = 30 * 1000; // at most
const SLOWEST = 8 * 1024; // bytes a second; a copy slower than this has failed

/** How long a copy of `bytes` may take. */
export const copyTimeout = (bytes) => Math.max(60 * 1000, Math.ceil(bytes / SLOWEST) * 1000);

export class Lanes {
  constructor() {
    this.hosts = new Map();
  }

  of(host) {
    if (!this.hosts.has(host)) this.hosts.set(host, { speed: 0, copies: new Set(), chats: 0 });
    return this.hosts.get(host);
  }

  /** sftp options for a copy to or from `host`. */
  options(host) {
    const { speed } = this.of(host);
    const n = speed ? Math.min(MOST, Math.max(1, Math.round(speed / BLOCK))) : FIRST;
    return ['-R', String(n), '-B', String(BLOCK)];
  }

  /** `child` is copying `bytes` to or from `host`. */
  copy(host, child, bytes) {
    const lane = this.of(host);
    const copy = { child, paused: false };
    const started = Date.now();
    lane.copies.add(copy);
    if (lane.chats) this.pause(copy);
    child.once('close', (code) => {
      lane.copies.delete(copy);
      const ms = Date.now() - started;
      // Held to what was under way per round trip, the speed found grows copy by copy to the real one.
      if (code === 0 && bytes >= TELLING && !copy.paused && ms > 0) lane.speed = (bytes * 1000) / ms;
    });
  }

  pause(copy) {
    copy.paused = true;
    copy.child.kill('SIGSTOP');
  }

  /** A connection for a chat with `host` is being made; call the result once it is there (or failed). */
  chat(host) {
    const lane = this.of(host);
    lane.chats += 1;
    for (const copy of lane.copies) this.pause(copy);
    let open = true;
    const done = () => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      lane.chats -= 1;
      if (!lane.chats) for (const copy of lane.copies) copy.child.kill('SIGCONT');
    };
    const timer = setTimeout(done, PAUSE_MS);
    timer.unref?.();
    return done;
  }
}

/** Shared by everything that connects to the owner's computers. */
export const lanes = new Lanes();
