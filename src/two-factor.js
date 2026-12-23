// Optional second step at login: TOTP codes (RFC 6238, what every authenticator app speaks) and
// one-time recovery codes. State lives in <configDir>/second-factor.json (mode 600), next to the
// login key's hash and, like it, outside the data backup.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

export const SECOND_FACTOR_FILE = 'second-factor.json';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30 * 1000;
const PENDING_MS = 10 * 60 * 1000;
const RECOVERY_CODES = 8;

export function base32(buf) {
  let bits = '';
  for (const byte of buf) bits += byte.toString(2).padStart(8, '0');
  return bits.match(/.{1,5}/g).map((b) => B32[parseInt(b.padEnd(5, '0'), 2)]).join('');
}

function unbase32(text) {
  const bits = [...text].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)));
}

export function totpAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', unbase32(secret)).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

/** The time step a code belongs to: now or one step either side, never `after` or earlier (no replays). */
function stepOf(secret, code, now, after = 0) {
  const cur = Math.floor(now / STEP_MS);
  for (const step of [cur, cur - 1, cur + 1]) {
    if (step > after && timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(code))) return step;
  }
  return null;
}

const clean = (code) => String(code || '').replace(/[\s-]/g, '').toUpperCase();
const sha = (text) => createHash('sha256').update(text).digest('hex');

export class TwoFactor {
  constructor(configDir, { now = Date.now } = {}) {
    this.path = join(configDir, SECOND_FACTOR_FILE);
    this.now = now;
    this.state = null; // { secret, enabledAt, lastStep, recovery: [sha256] }
    this.pending = null; // { secret, expiresAt }
  }

  async load() {
    this.state = await readJson(this.path, null);
    return this;
  }

  get enabled() { return Boolean(this.state); }

  status() {
    return { enabled: this.enabled, enabledAt: this.state?.enabledAt || null, recoveryLeft: this.state?.recovery.length || 0 };
  }

  /** A new secret to scan; nothing changes until `enable` sees a code made from it. */
  begin(host = '') {
    const secret = base32(randomBytes(20));
    this.pending = { secret, expiresAt: this.now() + PENDING_MS };
    const label = encodeURIComponent(String(host).replace(/[^\w.-]/g, '').slice(0, 40) || 'web');
    return { secret, uri: `otpauth://totp/MambaBot:${label}?secret=${secret}&issuer=MambaBot` };
  }

  /** Returns the recovery codes in clear, once; false for a wrong code, null when setup expired. */
  async enable(code) {
    if (!this.pending || this.pending.expiresAt < this.now()) return null;
    const c = clean(code);
    const step = /^\d{6}$/.test(c) ? stepOf(this.pending.secret, c, this.now()) : null;
    if (step === null) return false;
    const codes = Array.from({ length: RECOVERY_CODES }, () => base32(randomBytes(10)));
    this.state = { secret: this.pending.secret, enabledAt: new Date(this.now()).toISOString(), lastStep: step, recovery: codes.map(sha) };
    this.pending = null;
    await writeJsonAtomic(this.path, this.state);
    return codes.map((x) => x.match(/.{4}/g).join('-'));
  }

  /** 'totp' | 'recovery' | null. A code is spent before anything is awaited, so it works once. */
  async verify(code) {
    if (!this.state) return null;
    const c = clean(code);
    let how = null;
    if (/^\d{6}$/.test(c)) {
      const step = stepOf(this.state.secret, c, this.now(), this.state.lastStep);
      if (step !== null) { this.state.lastStep = step; how = 'totp'; }
    } else if (this.state.recovery.includes(sha(c))) {
      this.state.recovery = this.state.recovery.filter((h) => h !== sha(c));
      how = 'recovery';
    }
    if (how) await writeJsonAtomic(this.path, this.state);
    return how;
  }

  async disable() {
    this.state = null;
    this.pending = null;
    await rm(this.path, { force: true });
  }
}
