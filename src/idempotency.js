// One send, however often it is asked for. The page gives every message an id of its own; when
// the answer is lost on the way and the page asks again, it gets the first answer instead of a
// second message. The id is also saved with the message, so this holds across a restart.

const KEY_RE = /^[A-Za-z0-9-]{8,64}$/;
const KEEP_MS = 10 * 60 * 1000;

export const clientIdOf = (body) => (typeof body?.clientId === 'string' && KEY_RE.test(body.clientId) ? body.clientId : null);

export class Idempotency {
  constructor({ keepMs = KEEP_MS, onRepeat = () => {} } = {}) {
    this.keepMs = keepMs;
    this.onRepeat = onRepeat;
    this.results = new Map(); // key → promise of the first call's result
  }

  /**
   * Runs `work` unless this key already ran (or is running), or `find` knows its saved outcome.
   * A failed call is forgotten: asking again is a real second try.
   */
  once(key, find, work) {
    if (!key) return work();
    const known = this.results.get(key) || find?.();
    if (known) {
      this.onRepeat(key);
      return Promise.resolve(known);
    }
    const p = Promise.resolve().then(work);
    this.results.set(key, p);
    p.then(() => setTimeout(() => this.results.delete(key), this.keepMs).unref?.(), () => this.results.delete(key));
    return p;
  }
}
