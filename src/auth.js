import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 64 };

export const SECRET_FILE = 'initial-login-secret';
export const AUTH_FILE = 'auth.json';

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024,
  });
  return {
    algo: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    salt: salt.toString('base64'), hash: hash.toString('base64'),
    createdAt: new Date().toISOString(),
  };
}

export async function verifyPassword(password, record) {
  if (!record || record.algo !== 'scrypt' || typeof password !== 'string') return false;
  const expected = Buffer.from(record.hash, 'base64');
  const actual = await scryptAsync(password, Buffer.from(record.salt, 'base64'), expected.length, {
    N: record.N, r: record.r, p: record.p, maxmem: 64 * 1024 * 1024,
  });
  return timingSafeEqual(actual, expected);
}

/**
 * Creates the login secret on first start. The plaintext goes only into a mode-600 file
 * in the config dir; the server keeps just the scrypt hash. Returns the secret path.
 */
export async function ensureCredentials(configDir, log) {
  await ensurePrivateDir(configDir);
  const authPath = join(configDir, AUTH_FILE);
  const secretPath = join(configDir, SECRET_FILE);
  if (await readJson(authPath)) return secretPath;
  const secret = randomBytes(24).toString('base64url');
  await writeFile(secretPath, `${secret}\n`, { mode: 0o600 });
  await chmod(secretPath, 0o600);
  await writeJsonAtomic(authPath, await hashPassword(secret));
  log.info(`已生成初始登录密钥，保存在 ${secretPath}`);
  return secretPath;
}

export function readAuthRecord(configDir) {
  return readJson(join(configDir, AUTH_FILE));
}

const COMMON = /password|passw0rd|mambabot|qwerty|asdfgh|admin|iloveyou|welcome|letmein|0?123456\d*|abc123|111111|000000|888888|666666/gi;

/** Why a login key would fall to a guessing list, or null. The key alone opens the whole server. */
export function passwordWeakness(password) {
  const p = String(password || '');
  if (p.length < 12) return '至少 12 位';
  if (/^\d+$/.test(p)) return '不能全是数字';
  if (new Set(p).size < 6) return '重复的字符太多';
  if (p.replace(COMMON, '').length < 6) return '不能主要由常见密码组成';
  return null;
}

/** Verifies current secret, writes a new scrypt hash atomically, and removes plaintext initial-login-secret. */
export async function changePassword(configDir, currentPassword, newPassword) {
  const cur = String(currentPassword || '');
  const next = String(newPassword || '');
  const weak = next.length > 256 ? '最多 256 位' : passwordWeakness(next);
  if (weak) throw Object.assign(new Error(`新登录密钥${weak}`), { status: 400 });
  const record = await readAuthRecord(configDir);
  if (!(await verifyPassword(cur, record))) {
    throw Object.assign(new Error('当前登录密钥不正确'), { status: 403, wrongKey: true });
  }
  const authPath = join(configDir, AUTH_FILE);
  await writeJsonAtomic(authPath, await hashPassword(next));
  await rm(join(configDir, SECRET_FILE), { force: true }).catch(() => {});
  return true;
}

const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

/** Server-side sessions; only SHA-256 hashes of the cookie tokens are stored on disk. */
export class SessionStore {
  constructor(path, ttlMs, idleMs = ttlMs) {
    this.path = path;
    this.ttlMs = ttlMs;
    this.idleMs = idleMs;
    this.sessions = new Map();
    this.open = new Map(); // session hash -> closers of its live connections
  }

  /** Past its end, or unused for so long that it is more likely a forgotten browser than a used one. */
  expired(s, now) {
    if (s.invitation) return s.expiresAt <= now;
    return s.expiresAt <= now || (s.lastSeenAt || s.createdAt) + this.idleMs <= now;
  }

  async load() {
    const saved = await readJson(this.path, {});
    const now = Date.now();
    for (const [hash, s] of Object.entries(saved)) {
      if (!this.expired(s, now)) this.sessions.set(hash, s);
    }
  }

  /** Ties a live connection (event stream, terminal) to its session: signing out ends both. */
  hold(token, emitter, close) {
    const h = tokenHash(String(token || ''));
    if (!this.open.has(h)) this.open.set(h, new Set());
    const set = this.open.get(h);
    set.add(close);
    // A delegated terminal or event stream must not outlive the grant, even when idle.
    let alarm;
    const check = () => {
      const s = this.sessions.get(h);
      if (!s?.admin || !this.validate(token)) return;
      const end = Math.min(s.expiresAt, s.lastSeenAt + this.idleMs);
      alarm = setTimeout(check, Math.max(1, Math.min(2147483647, end - Date.now()))).unref();
    };
    if (this.sessions.get(h)?.admin) check();
    emitter.once('close', () => {
      clearTimeout(alarm);
      set.delete(close);
      if (!set.size && this.open.get(h) === set) this.open.delete(h);
    });
  }

  drop(h) {
    const had = this.sessions.delete(h);
    const closers = this.open.get(h);
    // The request that signs its own session out still gets its answer.
    if (closers) setTimeout(() => { for (const close of [...closers]) close(); }, 300).unref();
    return had;
  }

  persist() {
    this.saving = (this.saving || Promise.resolve()).catch(() => {}).then(() => writeJsonAtomic(this.path, Object.fromEntries(this.sessions)));
    return this.saving;
  }

  // Pending grants share the session journal but are never valid cookie hashes.
  async inviteAdmin(admin) {
    const link = randomBytes(32).toString('base64url');
    const now = Date.now();
    const hash = 'invite:' + tokenHash(link);
    this.sessions.set(hash, { invitation: true, admin, createdAt: now, expiresAt: Math.min(now + 7 * 86400000, admin.accessUntil ?? Infinity) });
    try { await this.persist(); } catch (err) { this.sessions.delete(hash); throw err; }
    return link;
  }

  adminOf(token) { return this.sessions.get(tokenHash(String(token || '')))?.admin || null; }

  pendingAdmin(link, consume = false) {
    const hash = 'invite:' + tokenHash(String(link));
    const s = this.sessions.get(hash);
    if (!s?.invitation || this.expired(s, Date.now())) return null;
    if (consume) this.sessions.delete(hash);
    return s.admin;
  }

  admins() {
    const grants = [];
    for (const [h, s] of this.sessions) {
      if (!s.admin) continue;
      if (this.expired(s, Date.now())) { this.drop(h); continue; }
      grants.push({ ...s.admin, pending: Boolean(s.invitation), expiresAt: s.expiresAt });
    }
    return grants;
  }

  async revokeAdmin(id) {
    for (const [h, s] of this.sessions) if (s.admin?.id === id) this.drop(h);
    await this.persist();
  }

  async create(meta = {}) {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const h = tokenHash(token);
    this.sessions.set(h, {
      createdAt: now,
      expiresAt: Math.min(now + this.ttlMs, meta.admin?.accessUntil ?? Infinity),
      ...(meta.admin ? { admin: meta.admin } : {}),
      lastSeenAt: now,
      ip: String(meta.ip || '').slice(0, 64),
      ua: String(meta.ua || '').slice(0, 200),
      ...(meta.weak ? { weak: true } : {}),
    });
    try { await this.persist(); } catch (err) { this.sessions.delete(h); throw err; }
    return token;
  }

  validate(token, meta = null) {
    if (!token) return false;
    const h = tokenHash(token);
    const s = this.sessions.get(h);
    if (!s) return false;
    const now = Date.now();
    if (this.expired(s, now)) {
      this.drop(h);
      return false;
    }
    if (meta && now - (s.lastSeenAt || 0) > 60000) {
      s.lastSeenAt = now;
      if (meta.ip) s.ip = String(meta.ip).slice(0, 64);
      if (meta.ua) s.ua = String(meta.ua).slice(0, 200);
      this.persist().catch(() => {});
    }
    return true;
  }

  /** Names a session in the login guard without keeping its token there. */
  idOf(token) {
    return tokenHash(String(token || '')).slice(0, 12);
  }

  list(currentToken = null) {
    const now = Date.now();
    const curHash = currentToken ? tokenHash(currentToken) : null;
    const out = [];
    for (const [h, s] of this.sessions.entries()) {
      if (this.expired(s, now)) { this.drop(h); continue; }
      if (s.invitation) continue;
      out.push({
        ...(s.admin ? { admin: s.admin.name } : {}),
        id: h.slice(0, 12),
        current: h === curHash,
        createdAt: new Date(s.createdAt).toISOString(),
        lastSeenAt: new Date(s.lastSeenAt || s.createdAt).toISOString(),
        expiresAt: new Date(s.expiresAt).toISOString(),
        ip: s.ip || '',
        ua: s.ua || '',
      });
    }
    return out.sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  /** Whether the key last typed here was a weak one (only seen at login; the store keeps no key). */
  weakKey() {
    return [...this.sessions.values()].some((s) => s.weak);
  }

  async keyChanged() {
    for (const s of this.sessions.values()) delete s.weak;
    await this.persist();
  }

  async revokeById(id) {
    const prefix = String(id || '');
    for (const h of this.sessions.keys()) {
      if (h.startsWith(prefix)) {
        this.drop(h);
        await this.persist();
        return true;
      }
    }
    return false;
  }

  async revokeOthers(currentToken) {
    const curHash = currentToken ? tokenHash(currentToken) : null;
    let removed = 0;
    for (const h of [...this.sessions.keys()]) {
      if (h !== curHash) { this.drop(h); removed += 1; }
    }
    if (removed) await this.persist();
    return removed;
  }

  async destroy(token) {
    if (token && this.drop(tokenHash(token))) await this.persist();
  }
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

/** Host allowlist; blocks DNS-rebinding pages that point a foreign name at 127.0.0.1. */
export function checkHost(hostHeader, allowedHosts) {
  return allowedHosts.includes(hostnameOf(hostHeader));
}

/** Mutations must come from a page served by this same host. */
export function checkOrigin(headers) {
  const site = headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  if (!headers.origin || !headers.host) return false;
  try {
    return new URL(headers.origin).host.toLowerCase() === headers.host.toLowerCase();
  } catch {
    return false;
  }
}
