// Text-only visits never confer membership of a project. Keep references to existing
// messages, not a second copy of the owner's history or public share URLs.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { examine } from './secret-batch.js';
import { ID_RE, migrate } from './store.js';
import { legacyVisitText } from './visit-legacy.js';
import { authored, finishedOf, readable, spokenIn, visitMessages, visitText } from './visit-text.js';

export { visitMessages, visitText };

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

const plain = ({ role, text }) => ({ role, text });
const digestOf = (messages) => hash(JSON.stringify(messages.map(plain)));

/** One conversation as it is now: its title and the finished messages of the branch on show. */
function capture(conv) {
  const items = finishedOf(conv).map((m) => ({ id: m.id, messages: spokenIn(m) })).filter((item) => item.messages.length);
  return { id: conv.id, projectId: conv.projectId || null, title: authored(conv.title), updatedAt: conv.updatedAt, items };
}

/** What is kept of it: no text except the title, but where a value recognised elsewhere is quoted. */
function entryOf(conv, { cuts, secrets }) {
  const [title, ...rest] = cuts;
  let n = 0;
  return {
    id: conv.id, title: readable(conv.title, title, secrets[0]) || '未命名对话', updatedAt: conv.updatedAt,
    items: conv.items.map(({ id, messages }) => {
      const places = messages.map(() => rest[n++]);
      return { id, source: digestOf(messages), ...(places.some((p) => p.length) ? { cuts: places } : {}) };
    }),
  };
}

function detail(conv, source) {
  if (!conv || conv.id !== source.id) return null;
  const byId = new Map(conv.messages.map((m) => [m.id, m]));
  const messages = [];
  for (const item of source.items) {
    const m = byId.get(item.id);
    if (!m) continue;
    const spoken = spokenIn(m);
    const same = item.source ? digestOf(spoken) === item.source : digestOf(spokenIn(m, { textOf: legacyVisitText })) === item.digest;
    if (same) messages.push(...spoken.map(({ role, text }, i) => ({ role, text: readable(text, item.cuts?.[i]) })).filter((x) => x.text));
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

  // No ConversationStore.load(): loading a second live store would perform recovery on in-flight replies.
  async #conversationsNow() {
    const names = (await readdir(this.conversations)).filter((n) => n.endsWith('.json') && ID_RE.test(n.slice(0, -5)));
    const found = [];
    for (const file of names) {
      const raw = await readFile(join(this.conversations, file), 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
      if (!raw) continue;
      let conv;
      try { conv = JSON.parse(raw); } catch { throw new Error('Failed to parse a conversation; no invitations issued'); }
      if (conv.id + '.json' !== file) throw new Error('Conversation ID mismatch');
      migrate(conv);
      found.push(capture(conv));
    }
    return found;
  }

  /**
   * What a batch would open, without opening it. `projects`: only these, else everything. `exclude`:
   * conversations to leave out. One with credentials or identity numbers in it, or quoting one of
   * another conversation, is left out as well, unless `withFindings`: then they are only masked.
   * Values are collected from everything on the server, not just from what is shared.
   */
  async survey({ projects = [], exclude = [], withFindings = false } = {}) {
    const everything = await this.#conversationsNow();
    const unknown = [...exclude.filter((id) => !everything.some((c) => c.id === id)),
      ...projects.filter((id) => !everything.some((c) => c.projectId === id))];
    if (unknown.length) throw new Error('No such conversation or project: ' + unknown.join(', '));
    const { documents, common } = examine(everything.map((c) => [c.title, ...c.items.flatMap((i) => i.messages.map((m) => m.text))]));
    const index = [];
    const findings = [];
    let inScope = 0;
    everything.forEach((conv, i) => {
      if (projects.length && !projects.includes(conv.projectId)) return;
      inScope += 1;
      const { found, quotes } = documents[i];
      const entry = entryOf(conv, documents[i]);
      const sensitive = quotes > 0 || Object.keys(found).length > 0;
      const excluded = exclude.includes(conv.id);
      if (sensitive) findings.push({ id: conv.id, title: entry.title, found, quotes, shared: withFindings && !excluded });
      if (!excluded && (withFindings || !sensitive)) index.push(entry);
    });
    index.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { index, findings, leftOut: inScope - index.length, commonValues: common };
  }

  // Called by the site operator. A batch id makes a retry idempotent.
  async issue(batch, names, lifetime, scope) {
    if (!ID_RE.test(batch) || !Number.isSafeInteger(lifetime) || lifetime <= 0 || !Number.isSafeInteger(this.now() + lifetime)
        || !names.length || names.some((s) => !s.trim()) || new Set(names).size !== names.length) throw new Error('Invalid visit batch');
    const existing = await this.readers(batch);
    if (existing.length) return existing.map(visible);
    const { index, leftOut } = await this.survey(scope);
    if (!index.length) throw new Error('No conversations to share');
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await mkdir(join(this.dir, batch), { mode: 0o700 });
    await writeJsonAtomic(join(this.dir, batch, 'index.json'), index);
    const createdAt = this.now();
    const records = names.map((name) => ({
      id: randomUUID(), seed: random(), name, createdAt, expiresAt: createdAt + lifetime, count: index.length, leftOut,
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
    if (!this.manifests.has(batch)) {
      // Titles of an older visit were filtered by the rules of their day.
      const index = await readJson(join(this.dir, batch, 'index.json'));
      this.manifests.set(batch, index.map((row) => ({ ...row, title: visitText(row.title) || '未命名对话' })));
    }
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
