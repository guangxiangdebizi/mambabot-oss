// Governed local-first, content-addressed collaborative memory store for MambaBot.
// Informed by CoALA (working/episodic/semantic/procedural tiers), Mem0 (add/update/supersede),
// Zep (temporal validity), Collaborative Memory (arXiv:2505.18279 dynamic access control &
// private/shared tiers), MemClaw/ArgusFleet (arXiv:2606.24535 anti-leakage, anti-staleness,
// conflict preservation & provenance), and Local-First software (plain Markdown files + hashes).
import crypto from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeAtomic, writeJsonAtomic } from './fsutil.js';
import { buildHandoffBriefWithMeta, resolveConflictOp } from './memory-ops.js';
import { NativeMemoryStore } from './memory-store.js';
import {
  WikiSearchIndex, buildWikiGraph, lintWikiCards, searchWikiCards, searchWikiCardsAsync,
} from './memory-wiki.js';
import {
  MEMORY_KINDS, MEMORY_LINT_TOOL, MEMORY_SCOPES, MEMORY_STATUSES,
  MEMORY_TOOLS, MEMORY_TOOL_NAMES, memoryToolCall,
} from './memory-mcp.js';

export {
  MEMORY_KINDS, MEMORY_LINT_TOOL, MEMORY_SCOPES, MEMORY_STATUSES,
  MEMORY_TOOLS, MEMORY_TOOL_NAMES, memoryToolCall,
};
export const DISTILL_DAYS_OPTIONS = [0, 1, 3, 7, 14];

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_BODY_BYTES = 16 * 1024;
const MAX_CARDS = 400;
const MAX_HISTORY = 6;
const MAX_OPLOG = 2000;
const MAX_TOKENS = 40;
const FRONT_MARKER = '---mambabot-memory---';

export class MemoryError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const sha256 = (text) => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

export function normalizeSlug(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!ID_RE.test(s)) throw new MemoryError(400, '记忆卡 ID 需为小写字母/数字开头，仅含字母数字与 . _ -');
  return s;
}

export function cardHash({ title, kind, scope, body }) {
  const normBody = String(body || '').replace(/\r\n/g, '\n').trim();
  return sha256(`${title}\n${kind}\n${scope}\n${normBody}`);
}

function cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  for (const t of tags) {
    const s = String(t || '').trim().slice(0, 32);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 12) break;
  }
  return out;
}

function cleanLinks(links) {
  if (!Array.isArray(links)) return [];
  const out = [];
  for (const l of links) {
    const s = String(l || '').trim().toLowerCase();
    if (ID_RE.test(s) && !out.includes(s)) out.push(s);
    if (out.length >= 16) break;
  }
  return out;
}

function serializeCardMd(card) {
  const meta = {
    id: card.id, title: card.title, kind: card.kind, scope: card.scope, status: card.status,
    pinned: Boolean(card.pinned), tags: card.tags || [], links: card.links || [],
    ...(card.projectId ? { projectId: card.projectId } : {}),
    rev: card.rev, version: card.version, createdAt: card.createdAt, updatedAt: card.updatedAt,
    validFrom: card.validFrom || card.createdAt, supersededBy: card.supersededBy || null,
    provenance: card.provenance || {},
  };
  return `${FRONT_MARKER}\n${JSON.stringify(meta, null, 2)}\n${FRONT_MARKER}\n\n${card.body.trim()}\n`;
}

function parseCardMd(text) {
  if (!text.startsWith(`${FRONT_MARKER}\n`)) return null;
  const end = text.indexOf(`\n${FRONT_MARKER}\n`, FRONT_MARKER.length);
  if (end < 0) return null;
  try {
    const meta = JSON.parse(text.slice(FRONT_MARKER.length + 1, end));
    const body = text.slice(end + FRONT_MARKER.length + 2).replace(/\r\n/g, '\n').trim();
    if (!meta?.id || !ID_RE.test(meta.id) || !body) return null;
    return { ...meta, body };
  } catch {
    return null;
  }
}

export class MemoryHub {
  /** @param texts  () => memoryTexts of the reply language set now, for the index of a native directory */
  constructor(dataDir, { now = () => Date.now(), nodeId = null, nativeDir = null, texts = undefined } = {}) {
    this.root = join(dataDir, 'memory');
    this.cardsDir = join(this.root, 'cards');
    this.native = nativeDir ? new NativeMemoryStore(nativeDir, cardHash, texts) : null;
    this.indexPath = join(this.root, this.native ? 'native-' + sha256(nativeDir).slice(0, 16) + '.json' : 'index.json');
    this.tokensPath = join(this.root, 'tokens.json');
    this.oplogPath = join(this.root, 'oplog.jsonl');
    this.now = now;
    this.nodeId = nodeId;
    this.cards = new Map();
    this.tokens = [];
    this.oplog = [];
    this.wikiIndex = new WikiSearchIndex();
    this.semanticProvider = null;
    this.writeChain = Promise.resolve();
  }

  /** Registers an optional pluggable semantic embedding retrieval provider (async fn). */
  setSemanticProvider(fn) {
    this.semanticProvider = typeof fn === 'function' ? fn : null;
  }

  async load() {
    await ensurePrivateDir(this.root);
    await ensurePrivateDir(this.cardsDir);
    const saved = await readJson(this.indexPath, null);
    this.nodeId = saved?.nodeId || this.nodeId || `mb-${crypto.randomBytes(6).toString('hex')}`;
    const indexed = new Map();
    for (const c of Array.isArray(saved?.cards) ? saved.cards : []) {
      if (c?.id && ID_RE.test(c.id)) indexed.set(c.id, c);
    }
    // Reconcile plain Markdown files on disk (local-first: external edits or git/Syncthing syncs take effect).
    const names = this.native ? [] : await readdir(this.cardsDir).catch(() => []);
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const raw = await readFile(join(this.cardsDir, name), 'utf8').catch(() => '');
      const parsed = parseCardMd(raw);
      if (!parsed) continue;
      const existing = indexed.get(parsed.id);
      const rev = cardHash(parsed);
      const merged = {
        ...existing,
        ...parsed,
        rev,
        history: Array.isArray(existing?.history) ? existing.history : [],
      };
      indexed.set(parsed.id, merged);
    }
    this.cards = this.native ? this.native.scan(indexed) : indexed;
    const tokData = await readJson(this.tokensPath, { tokens: [] });
    this.tokens = Array.isArray(tokData?.tokens) ? tokData.tokens : [];
    const opRaw = await readFile(this.oplogPath, 'utf8').catch(() => '');
    this.oplog = opRaw.split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean).slice(-MAX_OPLOG);
    if (!saved?.nodeId || this.native) await this.saveIndex();
  }

  refreshNative() {
    if (!this.native) return false;
    const cards = this.native.scan(this.cards);
    const changed = cards.size !== this.cards.size || [...cards].some(([id, c]) => c.rev !== this.cards.get(id)?.rev
      || c.status !== this.cards.get(id)?.status || c.version !== this.cards.get(id)?.version);
    this.cards = cards;
    if (changed) this.saveIndex().catch(() => {});
    return changed;
  }

  /** The reply language changed: the index of the native directory says so at once, not with the next card. */
  rewriteNativeIndex() { this.native?.updateIndex(this.cards); }

  saveIndex() {
    const payload = { nodeId: this.nodeId, updatedAt: new Date(this.now()).toISOString(), cards: [...this.cards.values()] };
    this.writeChain = this.writeChain.catch(() => {}).then(() => writeJsonAtomic(this.indexPath, payload));
    return this.writeChain;
  }

  saveTokens() {
    this.writeChain = this.writeChain.catch(() => {}).then(() => writeJsonAtomic(this.tokensPath, { tokens: this.tokens }));
    return this.writeChain;
  }

  appendOp(entry) {
    const rec = { ts: new Date(this.now()).toISOString(), ...entry };
    this.oplog.push(rec);
    if (this.oplog.length > MAX_OPLOG) this.oplog = this.oplog.slice(-MAX_OPLOG);
    const text = `${this.oplog.map((o) => JSON.stringify(o)).join('\n')}\n`;
    this.writeChain = this.writeChain.catch(() => {}).then(() => writeAtomic(this.oplogPath, text));
    return this.writeChain;
  }

  writeCardFile(card) {
    const p = join(this.cardsDir, `${card.id}.md`);
    const content = serializeCardMd(card);
    this.writeChain = this.writeChain.catch(() => {}).then(() => writeAtomic(p, content));
    return this.writeChain;
  }

  /** Lists cards with optional scope/kind/status filter. External peers only see `shared` cards. */
  list({ kind = null, scope = null, status = null, includeArchived = false, external = false } = {}) {
    let out = [...this.cards.values()];
    if (external) out = out.filter((c) => c.scope === 'shared');
    if (scope && MEMORY_SCOPES.includes(scope)) out = out.filter((c) => c.scope === scope);
    if (kind && MEMORY_KINDS.includes(kind)) out = out.filter((c) => c.kind === kind);
    if (status && MEMORY_STATUSES.includes(status)) out = out.filter((c) => c.status === status);
    else if (!includeArchived) out = out.filter((c) => c.status !== 'archived');
    return out.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  get(id, { external = false } = {}) {
    if (!id || !ID_RE.test(String(id))) return null;
    const c = this.cards.get(String(id));
    if (!c) return null;
    if (external && c.scope !== 'shared') return null;
    return c;
  }

  graph({ external = false, includeArchived = false } = {}) {
    return buildWikiGraph(this.list({ external, includeArchived }));
  }

  cardLinks(id, { external = false } = {}) {
    return this.graph({ external }).linksOf(id);
  }

  lint({ external = false, oversizeBytes = 6144, staleDays = 45 } = {}) {
    return lintWikiCards(this.list({ external, includeArchived: false }), { nowMs: this.now(), oversizeBytes, staleDays });
  }

  searchDetailed(query, { kind = null, projectId = null, limit = 12, external = false, wikiGraph = true } = {}) {
    const pool = this.list({ kind, external }).filter((c) => !projectId || !c.projectId || c.projectId === projectId);
    return searchWikiCards(pool, query, { limit, wikiGraph, index: this.wikiIndex });
  }

  /** Synchronous search contract (returns Card[], preserving compatibility with sync callers). */
  search(query, opts = {}) {
    return this.searchDetailed(query, opts).map((x) => x.card);
  }

  /** Async hybrid search combining BM25F + 1-hop Wiki graph + optional pluggable semantic provider. */
  async searchAsync(query, { kind = null, projectId = null, limit = 12, external = false, wikiGraph = true } = {}) {
    const pool = this.list({ kind, external }).filter((c) => !projectId || !c.projectId || c.projectId === projectId);
    const hits = await searchWikiCardsAsync(pool, query, {
      limit, wikiGraph, index: this.wikiIndex, semanticProvider: this.semanticProvider,
    });
    if (external && pool.some(c => this.get(c.id, { external })?.rev !== c.rev)) {
      return this.searchDetailed(query, { kind, projectId, limit, external, wikiGraph });
    }
    return hits;
  }

  /** Creates or updates a memory card with optimistic concurrency (`baseRev`) and full provenance. */
  async upsert(input, ctx = {}) {
    this.refreshNative();
    if (!input || typeof input !== 'object') throw new MemoryError(400, '请求体必须是 JSON 对象');
    const external = Boolean(ctx.external);
    const id = input.id ? normalizeSlug(input.id) : normalizeSlug(`${input.kind || 'shared'}-${crypto.randomBytes(3).toString('hex')}`);
    const existing = this.cards.get(id) || null;
    if (external && existing && existing.scope !== 'shared') {
      throw new MemoryError(403, '该记忆卡为仅本机私有，外部节点无权访问');
    }
    const nonArchivedCount = [...this.cards.values()].filter((c) => c.status !== 'archived').length;
    if (!existing && nonArchivedCount >= MAX_CARDS) {
      throw new MemoryError(400, `活跃记忆卡数量已达上限（${MAX_CARDS} 张），请先归档或合并旧卡片`);
    }
    const title = String(input.title ?? existing?.title ?? '').trim().slice(0, 120);
    if (!title) throw new MemoryError(400, '标题不能为空');
    const body = String(input.body ?? existing?.body ?? '').replace(/\r\n/g, '\n').trim();
    if (!body) throw new MemoryError(400, '记忆内容不能为空');
    if (body.includes('\0') || Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
      throw new MemoryError(400, `单张记忆卡内容需在 ${Math.round(MAX_BODY_BYTES / 1024)} KB 以内且不含空字符`);
    }
    const kind = input.kind !== undefined ? String(input.kind) : (existing?.kind || 'shared');
    if (!MEMORY_KINDS.includes(kind)) throw new MemoryError(400, `不支持的记忆类型：${kind}`);
    const scope = external ? 'shared' : (input.scope !== undefined ? String(input.scope) : (existing?.scope || 'shared'));
    if (!MEMORY_SCOPES.includes(scope)) throw new MemoryError(400, `不支持的共享范围：${scope}`);
    const status = input.status !== undefined ? String(input.status) : (existing?.status || 'active');
    if (!MEMORY_STATUSES.includes(status)) throw new MemoryError(400, `不支持的状态：${status}`);
    const pinned = input.pinned !== undefined ? Boolean(input.pinned) : Boolean(existing?.pinned);
    const tags = input.tags !== undefined ? cleanTags(input.tags) : (existing?.tags || []);
    const links = input.links !== undefined ? cleanLinks(input.links) : (existing?.links || []);
    const projectId = input.projectId !== undefined ? (input.projectId ? String(input.projectId).trim().slice(0, 64) : null) : (existing?.projectId || null);

    if (existing && input.baseRev && input.baseRev !== existing.rev) {
      throw new MemoryError(409, '记忆卡已被其他设备或会话更新，请先刷新最新版本后再保存', {
        conflict: true, currentRev: existing.rev, current: existing,
      });
    }

    const nowIso = new Date(this.now()).toISOString();
    const rev = cardHash({ title, kind, scope, body });
    const unchanged = Boolean(existing && existing.rev === rev && existing.status === status
      && existing.pinned === pinned && (existing.projectId || null) === projectId
      && JSON.stringify(existing.tags) === JSON.stringify(tags)
      && JSON.stringify(existing.links) === JSON.stringify(links));
    if (unchanged) return { card: existing, unchanged: true };

    const history = existing && existing.scope === scope
      ? [{
        rev: existing.rev, version: existing.version, updatedAt: existing.updatedAt,
        actor: existing.provenance?.actor || 'owner', device: existing.provenance?.device || 'local',
        title: existing.title, body: existing.body,
      }, ...(existing.history || [])].slice(0, MAX_HISTORY)
      : [];
    const provenance = {
      source: ctx.source || existing?.provenance?.source || 'owner',
      actor: String(ctx.actor || 'owner').slice(0, 64),
      provider: String(ctx.provider || 'web').slice(0, 32),
      device: String(ctx.device || 'mambabot-host').slice(0, 64),
      evidence: Array.isArray(input.evidence) ? input.evidence.slice(0, 12).map((x) => String(x).slice(0, 64)) : (existing?.provenance?.evidence || []),
    };

    const card = {
      id, title, kind, scope, status, pinned, tags, links, ...(projectId ? { projectId } : {}), body, rev,
      version: existing ? (existing.version || 1) + 1 : 1,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
      validFrom: input.validFrom || existing?.validFrom || nowIso,
      supersededBy: input.supersededBy || null,
      provenance,
      history,
    };

    // Optional explicit supersession of an older card (Zep / Mem0 lifecycle)
    if (input.supersedes && ID_RE.test(String(input.supersedes)) && input.supersedes !== id) {
      const old = this.cards.get(String(input.supersedes));
      if (old && (!external || old.scope === 'shared')) {
        const archived = { ...old, status: 'archived', supersededBy: id, updatedAt: nowIso };
        if (this.native) this.native.write(archived, new Map(this.cards).set(old.id, archived));
        this.cards.set(old.id, archived);
        if (!this.native) await this.writeCardFile(archived);
      }
    }

    if (this.native) this.native.write(card, new Map(this.cards).set(id, card));
    this.cards.set(id, card);
    if (!this.native) await this.writeCardFile(card);
    await this.saveIndex();
    await this.appendOp({
      op: existing ? 'update' : 'create',
      cardId: id, rev, prevRev: existing?.rev || null,
      actor: provenance.actor, provider: provenance.provider, device: provenance.device,
    });
    return { card, unchanged: false };
  }

  async archive(id, { hard = false, external = false, actor = 'owner', device = 'mambabot-host', provider = 'web' } = {}) {
    this.refreshNative();
    const card = this.get(id, { external });
    if (!card) throw new MemoryError(404, '记忆卡不存在');
    if (hard && !external) {
      if (this.native) {
        const next = new Map(this.cards);
        next.delete(card.id);
        this.native.write(card, next, true);
      }
      this.cards.delete(card.id);
      if (!this.native) await rm(join(this.cardsDir, `${card.id}.md`), { force: true }).catch(() => {});
      await this.saveIndex();
      await this.appendOp({ op: 'delete', cardId: card.id, prevRev: card.rev, actor, device, provider });
      return { deleted: true, id: card.id };
    }
    const archived = { ...card, status: 'archived', updatedAt: new Date(this.now()).toISOString() };
    if (this.native) this.native.write(archived, new Map(this.cards).set(card.id, archived));
    this.cards.set(card.id, archived);
    if (!this.native) await this.writeCardFile(archived);
    await this.saveIndex();
    await this.appendOp({ op: 'archive', cardId: card.id, prevRev: card.rev, actor, device, provider });
    return { archived: true, card: archived };
  }

  /**
   * Conflict-preserving decentralized sync push/pull.
   * - Identical `rev`: NOOP.
   * - `baseRev === local.rev` (or new card): fast-forward write.
   * - Divergent concurrent edit: preserves local head AND writes `<id>.conflict-<short>` so no edit is lost.
   */
  async syncPush({ cards = [], device = 'peer', vendor = 'cli', actor = 'peer' } = {}) {
    if (!Array.isArray(cards)) throw new MemoryError(400, 'cards 必须是数组');
    const applied = [];
    const unchanged = [];
    const conflicts = [];
    for (const raw of cards.slice(0, 60)) {
      if (!raw || typeof raw !== 'object' || !raw.id) continue;
      let id;
      try { id = normalizeSlug(raw.id); } catch { continue; }
      const existing = this.cards.get(id);
      if (existing && existing.scope !== 'shared') {
        conflicts.push({ id, reason: 'private_on_host' });
        continue;
      }
      const nextRev = cardHash({
        title: String(raw.title || existing?.title || id).trim().slice(0, 120),
        kind: MEMORY_KINDS.includes(raw.kind) ? raw.kind : (existing?.kind || 'shared'),
        scope: 'shared',
        body: String(raw.body || '').replace(/\r\n/g, '\n').trim(),
      });
      if (existing && existing.rev === nextRev) {
        unchanged.push(id);
        continue;
      }
      if (existing && raw.baseRev !== existing.rev) {
        // Non-destructive conflict preservation: keep local card intact and save peer's version as candidate.
        const cid = normalizeSlug(`${id.slice(0, 44)}-conflict-${nextRev.slice(0, 8)}`);
        const res = await this.upsert({
          id: cid,
          title: `${raw.title || existing.title}（来自 ${device} 的冲突副本）`.slice(0, 120),
          kind: MEMORY_KINDS.includes(raw.kind) ? raw.kind : existing.kind,
          scope: 'shared',
          status: 'candidate',
          tags: [...new Set([...(raw.tags || []), 'conflict', `from:${device}`])].slice(0, 12),
          links: [id],
          body: String(raw.body || ''),
        }, { external: true, source: 'sync', actor, provider: vendor, device });
        conflicts.push({ id, conflictCardId: res.card.id, hostRev: existing.rev, peerRev: nextRev });
        continue;
      }
      const res = await this.upsert({
        id,
        title: raw.title || existing?.title || id,
        kind: MEMORY_KINDS.includes(raw.kind) ? raw.kind : 'shared',
        scope: 'shared',
        status: raw.status === 'archived' ? 'archived' : 'active',
        pinned: Boolean(raw.pinned),
        tags: raw.tags,
        links: raw.links,
        body: raw.body,
        baseRev: existing?.rev,
      }, { external: true, source: 'sync', actor, provider: vendor, device });
      applied.push({ id: res.card.id, rev: res.card.rev });
    }
    return { nodeId: this.nodeId, applied, unchanged, conflicts, cards: this.list({ external: true }) };
  }

  /** Restores a previous body snapshot from card history (1-click rollback). */
  async rollback(id, version, ctx = {}) {
    const card = this.get(id);
    if (!card) throw new MemoryError(404, '记忆卡不存在');
    const snap = (card.history || []).find((h) => Number(h.version) === Number(version));
    if (!snap || !snap.body) throw new MemoryError(404, '该历史版本没有正文快照，无法回滚');
    return this.upsert({ id: card.id, title: snap.title || card.title, body: snap.body }, { ...ctx, source: 'owner' });
  }

  async resolveConflict(conflictId, opts = {}) {
    try { return await resolveConflictOp(this, conflictId, opts); }
    catch (err) { throw err instanceof MemoryError ? err : new MemoryError(err.status || 400, err.message); }
  }

  /** Compact Letta/MemGPT-style core memory brief + budget transparency metadata. */
  buildHandoffBriefMeta(opts = {}) {
    return buildHandoffBriefWithMeta(this.list(), opts);
  }

  buildHandoffBrief(opts = {}) {
    return this.buildHandoffBriefMeta(opts).text;
  }

  /** Renders all active shared cards as a clean single Markdown bundle for external CLI file sync. */
  renderBundleMarkdown({ external = true } = {}) {
    const list = this.list({ status: 'active', external });
    const lines = [
      `# MambaBot Shared Memory (${this.nodeId})`,
      `> Synced at ${new Date(this.now()).toISOString()} · ${list.length} active shared cards`,
      '',
    ];
    for (const c of list) {
      lines.push(`## ${c.title} (\`${c.id}\`, ${c.kind}, v${c.version})`);
      if (c.tags?.length) lines.push(`Tags: ${c.tags.join(', ')}`);
      lines.push('', c.body.trim(), '');
    }
    return `${lines.join('\n').trim()}\n`;
  }

  stats() {
    const all = [...this.cards.values()];
    const active = all.filter((c) => c.status === 'active');
    const candidates = all.filter((c) => c.status === 'candidate');
    const shared = active.filter((c) => c.scope === 'shared');
    const byKind = {};
    for (const k of MEMORY_KINDS) byKind[k] = active.filter((c) => c.kind === k).length;
    return {
      nodeId: this.nodeId,
      total: all.length,
      active: active.length,
      candidates: candidates.length,
      shared: shared.length,
      archived: all.length - active.length - candidates.length,
      pinned: active.filter((c) => c.pinned).length,
      tokens: this.tokens.length,
      byKind,
    };
  }

  /* ---------------- Scoped revocable connector tokens ---------------- */

  publicTokens() {
    return this.tokens.map(({ hash, ...rest }) => rest);
  }

  async createToken({ name = '', device = '', vendor = 'mcp', write = true } = {}) {
    if (this.tokens.length >= MAX_TOKENS) throw new MemoryError(400, `接入令牌数量已达上限（${MAX_TOKENS} 个）`);
    const cleanName = String(name || '').trim().slice(0, 60);
    if (!cleanName) throw new MemoryError(400, '请为接入设备/CLI 填写名称');
    const raw = `mbm_${crypto.randomBytes(24).toString('base64url')}`;
    const rec = {
      id: crypto.randomUUID(),
      name: cleanName,
      device: String(device || cleanName).trim().slice(0, 60),
      vendor: String(vendor || 'mcp').trim().slice(0, 32),
      scopes: write ? ['read', 'write'] : ['read'],
      prefix: raw.slice(0, 10),
      hash: sha256(raw),
      createdAt: new Date(this.now()).toISOString(),
      lastUsedAt: null,
    };
    this.tokens.unshift(rec);
    await this.saveTokens();
    const { hash, ...pub } = rec;
    return { token: raw, record: pub };
  }

  async revokeToken(id) {
    const before = this.tokens.length;
    this.tokens = this.tokens.filter((t) => t.id !== id);
    if (this.tokens.length === before) throw new MemoryError(404, '接入令牌不存在');
    await this.saveTokens();
    return true;
  }

  authenticateToken(bearer, { needWrite = false } = {}) {
    const raw = String(bearer || '').replace(/^Bearer\s+/i, '').trim();
    if (!raw) return null;
    const h = sha256(raw);
    const hit = this.tokens.find((t) => t.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(t.hash), Buffer.from(h)));
    if (!hit) return null;
    if (needWrite && !hit.scopes.includes('write')) throw new MemoryError(403, '该接入令牌为只读权限');
    hit.lastUsedAt = new Date(this.now()).toISOString();
    this.saveTokens().catch(() => {});
    return hit;
  }
}
