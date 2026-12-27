// Text-only visits never confer membership of a project. Keep references to existing
// messages, not a second copy of the owner's history or public share URLs.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { redactSecrets } from './memory-distill.js';
import { ID_RE, migrate, pathTo } from './store.js';
import { ownParts } from './translate-meta.js';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const secret = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(s);
const codeFor = (entry) => createHmac('sha256', entry.seed).update('visit:' + entry.id).digest('base64url');
const live = (entry, now) => !entry.revokedAt && !entry.endedAt && entry.expiresAt > now;
const available = (entry, now) => live(entry, now) && Boolean(entry.seed) && !entry.session;
const visible = (entry) => ({
  id: entry.id, name: entry.name, count: entry.count, createdAt: entry.createdAt,
  expiresAt: entry.expiresAt, joinedAt: entry.joinedAt, endedAt: entry.endedAt, revokedAt: entry.revokedAt,
});

// Do not turn ordinary messages into a credential handoff or an active web document.
export function visitText(input) {
  return redactSecrets(String(input || '').replace(/<mambabot-rules>[\s\S]*?(?:<\/mambabot-rules>|$)/gi, ''))
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi, '[已隐藏]')
    .replace(/(?:https?:\/\/[^\s/]+)?\/(?:team#|s\/|api\/share\/|api\/task-hooks\/)[^\s]+/gi, '[邀请或分享链接已隐藏]')
    .replace(/\bMB1\.[\w-]+\.(?:admin\.|visit\.)?[\w-]+/g, '[邀请码已隐藏]')
    .replace(/^(?:.*(?:口令|密钥|验证码|密码|私钥|授权码|登录码|邀请码|密码为|authorization|set-cookie|cookie|password|passwd|secret|token|api[_ -]?key|bearer)\s*(?:[:：=]|为|是|\s)\s*.+)$/gim, '[敏感行已隐藏]')
    .replace(/\b[A-Za-z0-9_+\/-]{32,}={0,2}/g, '[长标识已隐藏]')
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]+/gi, '$1[参数已隐藏]')
    .trim();
}

function projection(m) {
  const out = [];
  let parts = [];
  const flush = () => {
    const text = visitText(parts.join('\n\n'));
    if (text) out.push({ role: m.role, text });
    parts = [];
  };
  for (const p of ownParts(m)) {
    if (p.type === 'text' && typeof p.text === 'string') parts.push(p.text);
    if (p.type === 'followup' && !p.undelivered) {
      flush();
      const text = visitText(p.text);
      if (text) out.push({ role: 'user', text });
    }
  }
  flush();
  return out;
}

function capture(conv) {
  const items = [];
  for (const m of pathTo(conv, conv.leafId)) {
    if (!['user', 'assistant'].includes(m.role) || ['running', 'stopping', 'queued'].includes(m.status)) continue;
    const messages = projection(m);
    if (messages.length) items.push({ id: m.id, digest: hash(JSON.stringify(messages)) });
  }
  return { id: conv.id, title: visitText(conv.title) || '未命名对话', updatedAt: conv.updatedAt, items };
}

function detail(conv, source) {
  if (!conv || conv.id !== source.id) return null;
  const byId = new Map(conv.messages.map((m) => [m.id, m]));
  const messages = [];
  for (const item of source.items) {
    const m = byId.get(item.id);
    if (!m) continue;
    const parts = projection(m);
    if (hash(JSON.stringify(parts)) === item.digest) messages.push(...parts);
  }
  return { title: source.title, messages };
}

export class VisitStore {
  constructor(cfg, { now = Date.now } = {}) {
    this.dir = join(cfg.configDir, 'conversation-visits');
    this.conversations = join(cfg.dataDir, 'conversations');
    this.now = now;
    this.pending = Promise.resolve();
    this.manifests = new Map();
  }

  async batches() {
    const names = await readdir(this.dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
    return names.filter((s) => ID_RE.test(s));
  }

  file(batch) { return join(this.dir, batch, 'readers.json'); }
  readers(batch) { return readJson(this.file(batch), []); }

  // Called by the site operator. No ConversationStore.load(): loading a second live store
  // would perform recovery on in-flight replies. A batch id makes a retry idempotent.
  async issue(batch, names, lifetime) {
    if (!ID_RE.test(batch) || !Number.isSafeInteger(lifetime) || lifetime <= 0 || !Number.isSafeInteger(this.now() + lifetime)
        || !names.length || names.some((s) => !s.trim()) || new Set(names).size !== names.length) throw new Error('Invalid visit batch');
    const existing = await this.readers(batch);
    if (existing.length) return existing.map(visible);
    const sourceFiles = (await readdir(this.conversations)).filter((n) => n.endsWith('.json') && ID_RE.test(n.slice(0, -5)));
    const index = [];
    for (const file of sourceFiles) {
      const raw = await readFile(join(this.conversations, file), 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
      if (!raw) continue;
      let conv;
      try { conv = JSON.parse(raw); } catch { throw new Error('Failed to parse a conversation; no invitations issued'); }
      if (conv.id + '.json' !== file) throw new Error('Conversation ID mismatch');
      migrate(conv);
      index.push(capture(conv));
    }
    if (!index.length) throw new Error('No conversations to share');
    index.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await mkdir(join(this.dir, batch), { mode: 0o700 });
    await writeJsonAtomic(join(this.dir, batch, 'index.json'), index);
    const createdAt = this.now();
    const records = names.map((name) => ({
      id: randomUUID(), seed: random(), name, createdAt, expiresAt: createdAt + lifetime, count: index.length,
    }));
    await writeJsonAtomic(this.file(batch), records);
    return records.map(visible);
  }

  async all() {
    const result = [];
    for (const batch of await this.batches()) {
      const rows = await this.readers(batch);
      for (const entry of rows) result.push({ batch, rows, entry });
    }
    return result;
  }

  async owner() {
    const now = this.now();
    return (await this.all()).filter(({ entry }) => live(entry, now)).map(({ entry }) => ({
      ...visible(entry), ...(available(entry, now) ? { link: 'visit.' + codeFor(entry) } : {}),
    })).sort((a, b) => b.createdAt - a.createdAt);
  }

  async match(code) {
    if (!secret(code)) return null;
    const now = this.now();
    return (await this.all()).find(({ entry }) => available(entry, now) &&
      timingSafeEqual(Buffer.from(codeFor(entry)), Buffer.from(code)));
  }

  async session(cookie) {
    if (!secret(cookie)) return null;
    const digest = hash(cookie);
    return (await this.all()).find(({ entry }) => live(entry, this.now()) && entry.session === digest);
  }

  async canReopen(cookie, code) {
    if (!secret(cookie) || !secret(code)) return false;
    const access = await this.session(cookie);
    return access?.entry.redeemed === hash(code);
  }

  serialize(fn) {
    const run = this.pending.then(fn);
    this.pending = run.catch(() => {});
    return run;
  }

  redeem(code) {
    return this.serialize(async () => {
      const match = await this.match(code);
      if (!match || !available(match.entry, this.now())) return null;
      const { batch, entry, rows } = match;
      const cookie = random();
      entry.redeemed = hash(code);
      entry.session = hash(cookie);
      entry.joinedAt = this.now();
      delete entry.seed;
      await writeJsonAtomic(this.file(batch), rows);
      return { cookie, ...visible(entry) };
    });
  }

  end(id, logout = false) {
    return this.serialize(async () => {
      const found = (await this.all()).find(({ entry }) => entry.id === id);
      if (!found) return false;
      const { batch, entry, rows } = found;
      if (logout) entry.endedAt = this.now(); else entry.revokedAt = this.now();
      delete entry.seed;
      delete entry.session;
      delete entry.redeemed;
      await writeJsonAtomic(this.file(batch), rows);
      this.manifests.delete(batch);
      return true;
    });
  }

  async manifest(batch) {
    if (!this.manifests.has(batch)) this.manifests.set(batch, await readJson(join(this.dir, batch, 'index.json')));
    return this.manifests.get(batch);
  }

  async list({ batch }, store) {
    const index = await this.manifest(batch);
    return index.flatMap(({ id, title, updatedAt }, i) => store.knows(id) ? [{ id: i, title, updatedAt }] : []);
  }

  async read({ batch }, i, store) {
    const item = (await this.manifest(batch))[i];
    if (!item) return null;
    return detail(await store.peek(item.id), item);
  }
}
