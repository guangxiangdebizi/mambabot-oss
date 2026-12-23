// Online-guessing protection for the login key, after OWASP's "device cookies":
// - a browser that signed in before carries a signed cookie and has a budget of its own, so
//   strangers hammering the login page can never lock the owner out of it;
// - strangers are counted per network (IPv4 address, IPv6 /64) with locks that double, and all
//   together under a ceiling, which is what bounds a guess spread over many addresses.
// An attempt is counted before the key is checked, so parallel requests get no extra guesses.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
export const DEVICE_COOKIE = 'aw_device';
export const DEVICE_COOKIE_MAX_AGE = 400 * 24 * 3600; // the longest browsers keep a cookie

const deviceMac = (nonce, record) => createHmac('sha256', Buffer.from(record.hash, 'base64')).update(`mambabot-device:${nonce}`).digest('base64url');

/** Signed with the stored key hash: changing the login key makes every browser a stranger again. */
export function issueDevice(record) {
  const nonce = randomBytes(16).toString('base64url');
  return `${nonce}.${deviceMac(nonce, record)}`;
}

/** The device id of a genuine cookie, otherwise null. */
export function readDevice(cookie, record) {
  const [nonce, mac, extra] = String(cookie || '').split('.');
  if (!nonce || !mac || extra !== undefined || !record?.hash) return null;
  const want = Buffer.from(deviceMac(nonce, record));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got) ? nonce : null;
}

/** One subscriber = one key: IPv6 customers own at least a /64, so the lower half is dropped. */
export function networkOf(ip) {
  const addr = String(ip || '').trim().toLowerCase().split('%')[0];
  const v4 = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) return v4[1];
  if (!isIPv6(addr)) return addr || 'unknown';
  const [head, tail] = addr.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

export class LoginGuard {
  constructor({
    burst = 5, windowMs = 15 * MIN, lockMs = 15 * MIN, maxLockMs = DAY, knownMaxLockMs = 60 * MIN,
    ceilings = [[20, 15 * MIN], [200, DAY]], maxInFlight = 2, now = Date.now,
  } = {}) {
    Object.assign(this, { burst, windowMs, lockMs, maxLockMs, knownMaxLockMs, ceilings, maxInFlight, now });
    this.buckets = new Map(); // key -> { times, pending, strikes, lockedUntil, lastFail }
    this.strangers = []; // times of strangers' failures, up to a day back
    this.strangersPending = 0;
    this.inFlight = { known: 0, stranger: 0 };
  }

  /**
   * Asks to check one key. `known` names a budget of its own (a device or a signed-in session);
   * without it the attempt is a stranger's from `ip`. Call `done(true | false | null)` once with
   * right / wrong / neither; it reports the lock this failure caused (`lockedMs`) and whether it
   * was the one that closed the door to all strangers for now (`flooded`).
   */
  attempt({ ip = '', known = null }) {
    const t = this.now();
    const kind = known ? 'known' : 'stranger';
    const key = known ? `known:${known}` : `net:${networkOf(ip)}`;
    const refuse = (ms, busy = false) => ({ allowed: false, busy, retryAfterSec: Math.max(1, Math.ceil(ms / 1000)) });
    const saved = this.buckets.get(key);
    if (saved?.lockedUntil > t) return refuse(saved.lockedUntil - t);
    if (!known) {
      this.strangers = this.strangers.filter((x) => x > t - DAY);
      for (const [limit, span] of this.ceilings) {
        const inSpan = this.strangers.filter((x) => x > t - span);
        if (inSpan.length >= limit) return refuse(inSpan[inSpan.length - limit] + span - t);
        if (inSpan.length + this.strangersPending >= limit) return refuse(1000, true);
      }
    }
    if (this.inFlight[kind] >= this.maxInFlight) return refuse(1000, true);
    const b = saved || { times: [], pending: 0, strikes: 0, lockedUntil: 0, lastFail: 0 };
    b.times = b.times.filter((x) => x > t - this.windowMs);
    if (b.times.length + b.pending >= this.burst) return refuse(1000, true);
    this.buckets.set(key, b);
    b.pending += 1;
    this.inFlight[kind] += 1;
    if (!known) this.strangersPending += 1;
    let open = true;
    return {
      allowed: true,
      done: (right) => {
        if (!open) return { lockedMs: 0 };
        open = false;
        b.pending -= 1;
        this.inFlight[kind] -= 1;
        if (!known) this.strangersPending -= 1;
        if (right === false) return this.#fail(b, known);
        if (right) Object.assign(b, { times: [], strikes: 0, lockedUntil: 0 });
        if (!b.pending && !b.times.length && !b.strikes) this.buckets.delete(key);
        return { lockedMs: 0 };
      },
    };
  }

  #fail(b, known) {
    const t = this.now();
    if (t - b.lastFail > 2 * DAY) b.strikes = 0;
    b.lastFail = t;
    b.times.push(t);
    if (!known) this.strangers.push(t);
    const flooded = !known && this.ceilings.some(([limit, span]) => this.strangers.filter((x) => x > t - span).length === limit);
    this.#sweep(t);
    if (b.times.length < this.burst) return { lockedMs: 0, flooded };
    const ms = Math.min(this.lockMs * 2 ** b.strikes, known ? this.knownMaxLockMs : this.maxLockMs);
    Object.assign(b, { times: [], strikes: b.strikes + 1, lockedUntil: t + ms });
    return { lockedMs: ms, flooded };
  }

  #sweep(t) {
    if (this.buckets.size < 1000) return;
    for (const [k, b] of this.buckets) if (!b.pending && b.lockedUntil <= t && t - b.lastFail > 2 * DAY) this.buckets.delete(k);
  }
}
