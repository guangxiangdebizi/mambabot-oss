// What members have open in a shared project right now: event streams, and files on their way.
// Rights are checked when something is opened; here they are checked again whenever they may have
// changed, so that whoever lost them is cut off at once and not at the next request. An event says
// only that there is something new to ask for, never what: asking goes through every check again.
import { AppEvents } from './events.js';

const SYNC = 'event: sync\ndata: {}\n\n';
const TOGETHER_MS = 400; // several chats changing at once make one look

export class OpenViews {
  /**
   * `allowed(c)`: whether the one who opened `c` may still be in its project.
   * `chatsOf(c)`: what that member may read of the project's chats (TeamChats.scope).
   */
  constructor({ allowed, chatsOf, versionOf }) {
    Object.assign(this, { allowed, chatsOf, versionOf });
    this.open = new Map(); // project -> entries
    this.channels = new Map(); // project -> AppEvents
  }

  /**
   * Remembers `c.res` until it closes. `still()`: for a transfer that hangs on more than the
   * membership; false, a promise of false or an error ends it.
   */
  track(c, { stream = false, still = null } = {}) {
    if (!this.open.has(c.id)) this.open.set(c.id, new Set());
    const active = this.open.get(c.id);
    const entry = { c, stream, still, shown: null, timer: null };
    active.add(entry);
    c.res.once('close', () => {
      clearTimeout(entry.timer);
      active.delete(entry);
      if (!active.size && this.open.get(c.id) === active) this.open.delete(c.id);
    });
    return entry;
  }

  /** The event stream of one page. */
  watch(c) {
    this.look(this.track(c, { stream: true }));
    if (!this.channels.has(c.id)) this.channels.set(c.id, new AppEvents());
    const channel = this.channels.get(c.id);
    channel.subscribe(c.res, { sync: {} });
    c.res.once('close', () => {
      if (!channel.clients.size && this.channels.get(c.id) === channel) this.channels.delete(c.id);
    });
  }

  /** The chats a page knows of, by their version: what is not among them must not be hinted at. */
  look(entry) {
    try { entry.shown = new Map(this.chatsOf(entry.c).index().live.map((x) => [x.convId, this.versionOf(x)])); } catch { entry.shown = new Map(); }
  }

  end({ c, stream }) {
    // One last invalidation prompts the page to clear its view. No project data on this stream.
    if (stream) c.res.end(SYNC);
    else c.res.destroy();
  }

  /** Ends everything of a project that its reader may no longer have. */
  check(id) {
    for (const entry of this.open.get(id) || []) {
      if (!this.allowed(entry.c)) { this.end(entry); continue; }
      if (!entry.still) continue;
      Promise.resolve().then(entry.still).then((ok) => { if (!ok) this.end(entry); }, () => this.end(entry));
    }
  }

  checkAll() { for (const id of [...this.open.keys()]) this.check(id); }

  /** Something in the project changed: its tasks, members or settings. */
  notify(id) {
    this.check(id);
    for (const entry of this.open.get(id) || []) if (entry.stream) this.look(entry);
    this.channels.get(id)?.emit('sync', {});
  }

  /** A chat changed, went away or moved: told only to those who may see it, or could until now. */
  conversationChanged(convId) {
    for (const [id, entries] of this.open) {
      let transfers = false;
      for (const entry of entries) {
        if (!entry.stream) { transfers ||= Boolean(entry.still); continue; }
        let version;
        try { version = this.versionOf(this.chatsOf(entry.c).glimpse(convId)); } catch { version = undefined; }
        const before = entry.shown.get(convId);
        if (version === before) continue;
        if (version === undefined) entry.shown.delete(convId); else entry.shown.set(convId, version);
        this.tell(entry, version === undefined ? 0 : TOGETHER_MS);
      }
      if (transfers) this.check(id);
    }
  }

  tell(entry, ms) {
    if (entry.timer && ms) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (!entry.c.res.writableEnded && !entry.c.res.destroyed) entry.c.res.write(SYNC);
    }, ms);
    entry.timer.unref?.();
  }

  close() {
    for (const entries of this.open.values()) for (const { timer } of entries) clearTimeout(timer);
    for (const channel of this.channels.values()) channel.closeAll();
  }
}

/** What a page shows of a chat before opening it; undefined for one it does not get to see. */
export const chatVersion = (row) => (row ? `${row.at}|${row.running ? 1 : 0}|${row.title}` : undefined);
