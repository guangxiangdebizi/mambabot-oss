// Pure LLM Wiki & Hybrid Retrieval (BM25F + CJK/Latin + 1-hop [[wikilink]] Graph + Linter).
// Zero imports from memory-hub.js, ui-config.js, or HTTP layer (strictly acyclic domain module).
// Privacy invariant: EVERY function accepts only caller-filtered `visibleCards` arrays, making
// cross-scope private card leakage or existence side-channels structurally impossible.

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WIKI_LINK_RE = /\[\[([^[\]|#\r\n]{1,80})(?:#[^[\]|\r\n]{0,80})?(?:\|([^[\]\r\n]{1,120}))?\]\]/g;
const MAX_LINKS_PER_CARD = 64;
const FIELD_WEIGHTS = { id: 5.0, title: 4.0, tags: 3.0, body: 1.0 };
const FIELD_B = { id: 0.3, title: 0.4, tags: 0.3, body: 0.65 };
const BM25_K1 = 1.2;
const DAY_MS = 24 * 60 * 60 * 1000;

function normalizeTarget(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return ID_RE.test(s) ? s : null;
}

/**
 * Linear O(n) pass stripping fenced code blocks (``` / ~~~) and inline code (`...`)
 * so shell `[[ -f ... ]]` or array `a[[0]]` inside code never triggers false wikilinks.
 */
export function stripMarkdownCode(text) {
  const s = String(text || '');
  const out = [];
  let i = 0;
  let lineStart = true;
  while (i < s.length) {
    if (lineStart) {
      let j = i;
      while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j += 1;
      const ch = s[j];
      if ((ch === '`' || ch === '~') && s[j + 1] === ch && s[j + 2] === ch) {
        let len = 3;
        while (s[j + len] === ch) len += 1;
        const fence = ch.repeat(len);
        const nl = s.indexOf('\n', j + len);
        if (nl < 0) break;
        i = nl + 1;
        out.push('\n');
        // Skip until closing fence on its own line
        while (i < s.length) {
          const nextNl = s.indexOf('\n', i);
          const end = nextNl < 0 ? s.length : nextNl;
          const line = s.slice(i, end).trim();
          out.push('\n');
          i = nextNl < 0 ? s.length : nextNl + 1;
          if (line.startsWith(fence) && line.replaceAll(ch, '') === '') break;
        }
        lineStart = true;
        continue;
      }
    }
    if (s[i] === '`') {
      let ticks = 1;
      while (s[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const close = s.indexOf(delim, i + ticks);
      if (close >= 0) {
        out.push(' ');
        i = close + ticks;
        lineStart = false;
        continue;
      }
    }
    const c = s[i];
    out.push(c);
    lineStart = c === '\n';
    i += 1;
  }
  return out.join('');
}

/** Extracts validated, deduplicated `[[slug]]` / `[[slug|alias]]` targets from Markdown body. */
export function extractWikiLinks(body, selfId = null) {
  const clean = stripMarkdownCode(body);
  const out = [];
  const seen = new Set();
  WIKI_LINK_RE.lastIndex = 0;
  let m;
  while ((m = WIKI_LINK_RE.exec(clean)) !== null) {
    const rawTarget = m[1].trim();
    // Skip obvious shell/code expressions containing spaces
    if (/\s/.test(rawTarget)) continue;
    const slug = normalizeTarget(rawTarget);
    if (!slug || slug === selfId || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= MAX_LINKS_PER_CARD) break;
  }
  return out;
}

/** Builds memory-derived bidirectional Wiki link graph strictly within `visibleCards`. */
export function buildWikiGraph(visibleCards) {
  const byId = new Map();
  for (const c of visibleCards) byId.set(c.id, c);

  const outlinks = new Map();
  const backlinks = new Map();
  const unresolved = new Map();
  for (const c of visibleCards) {
    outlinks.set(c.id, []);
    backlinks.set(c.id, []);
    unresolved.set(c.id, []);
  }

  for (const c of visibleCards) {
    const explicit = Array.isArray(c.links) ? c.links.map(normalizeTarget).filter(Boolean) : [];
    const inline = extractWikiLinks(c.body, c.id);
    const merged = [];
    const seen = new Set();
    for (const slug of [...explicit, ...inline]) {
      if (slug === c.id || seen.has(slug)) continue;
      seen.add(slug);
      merged.push(slug);
      if (merged.length >= MAX_LINKS_PER_CARD) break;
    }
    const resolved = [];
    const broken = [];
    for (const target of merged) {
      if (byId.has(target)) {
        resolved.push(target);
        backlinks.get(target).push(c.id);
      } else {
        broken.push(target);
      }
    }
    outlinks.set(c.id, resolved);
    unresolved.set(c.id, broken);
  }

  return {
    outlinks,
    backlinks,
    unresolved,
    linksOf(id) {
      return {
        outlinks: outlinks.get(id) || [],
        backlinks: backlinks.get(id) || [],
        unresolvedLinks: unresolved.get(id) || [],
      };
    },
  };
}

/**
 * Splits text into Latin/numeric identifiers + CJK bigrams (with single-char CJK fallback).
 * Works cleanly for mixed strings like "修改UI", "MCP协议", "微信扫码登录", or single-char queries.
 */
export function tokenizeWikiText(raw, { maxTokens = 4096, isQuery = false } = {}) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return [];
  const out = [];
  const latinRe = /[a-z0-9][a-z0-9._-]*/g;
  let m;
  while ((m = latinRe.exec(clean)) !== null) {
    out.push(m[0]);
    if (out.length >= maxTokens) return out;
  }
  const cjkRe = /[\u4e00-\u9fff]+/g;
  while ((m = cjkRe.exec(clean)) !== null) {
    const run = m[0];
    if (run.length === 1) {
      out.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        out.push(run.slice(i, i + 2));
        if (out.length >= maxTokens) return out;
      }
      // For short queries (e.g. 2-4 chars), also retain single chars only if run length is 1 above.
      if (isQuery && run.length === 2) {
        // Bigram itself already added; keep query tight to prevent single-char noise.
      }
    }
    if (out.length >= maxTokens) return out;
  }
  return out;
}

function countTerms(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return { tf, len: tokens.length };
}

/** Caches per-card field tokenization keyed by `(id, rev)` so repeated searches are sub-millisecond. */
export class WikiSearchIndex {
  constructor() {
    this.cache = new Map();
  }

  entryFor(card) {
    const cached = this.cache.get(card.id);
    if (cached && cached.rev === card.rev) return cached;
    const fields = {
      id: countTerms(tokenizeWikiText(card.id, { maxTokens: 64 })),
      title: countTerms(tokenizeWikiText(card.title, { maxTokens: 128 })),
      tags: countTerms(tokenizeWikiText((card.tags || []).join(' '), { maxTokens: 128 })),
      body: countTerms(tokenizeWikiText(card.body, { maxTokens: 4096 })),
    };
    const allTerms = new Set();
    for (const f of Object.values(fields)) {
      for (const t of f.tf.keys()) allTerms.add(t);
    }
    const entry = { rev: card.rev, fields, allTerms, hayLower: `${card.id} ${card.title} ${(card.tags || []).join(' ')} ${card.body}`.toLowerCase() };
    this.cache.set(card.id, entry);
    return entry;
  }

  prune(activeIds) {
    for (const id of this.cache.keys()) {
      if (!activeIds.has(id)) this.cache.delete(id);
    }
  }
}

/** Extracts a readable snippet centered around the first matched term instead of blind head slicing. */
export function extractSmartExcerpt(body, query, maxLen = 320) {
  const text = String(body || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  const low = text.toLowerCase();
  const q = String(query || '').trim().toLowerCase();
  let pos = q ? low.indexOf(q) : -1;
  if (pos < 0) {
    const terms = tokenizeWikiText(q, { maxTokens: 16, isQuery: true });
    for (const t of terms) {
      const idx = low.indexOf(t);
      if (idx >= 0 && (pos < 0 || idx < pos)) pos = idx;
    }
  }
  if (pos < 0 || pos < maxLen * 0.45) return `${text.slice(0, maxLen)}…`;
  const start = Math.max(0, pos - Math.floor(maxLen * 0.35));
  const slice = text.slice(start, start + maxLen).trim();
  return `${start > 0 ? '…' : ''}${slice}${start + maxLen < text.length ? '…' : ''}`;
}

/**
 * Synchronous BM25F + optional 1-hop `[[wikilink]]` graph expansion over `visibleCards`.
 * Uses non-negative Lucene/BM25+ IDF `log(1 + (N - df + 0.5)/(df + 0.5))` so small corpora (N<=5)
 * never suffer negative IDF drop-outs.
 */
export function searchWikiCards(visibleCards, rawQuery, { limit = 12, wikiGraph = true, index = null } = {}) {
  const cap = Math.max(1, Math.min(30, Number(limit) || 12));
  const q = String(rawQuery || '').trim().toLowerCase();
  const graph = buildWikiGraph(visibleCards);
  if (!q) {
    return visibleCards.slice(0, cap).map((card) => ({
      card,
      score: 1,
      matchType: 'direct',
      via: [],
      excerpt: extractSmartExcerpt(card.body, '', 320),
      ...graph.linksOf(card.id),
    }));
  }

  const qTokens = [...new Set(tokenizeWikiText(q, { maxTokens: 32, isQuery: true }))];
  const idx = index || new WikiSearchIndex();
  const N = visibleCards.length;
  if (!N) return [];

  const entries = visibleCards.map((card) => ({ card, doc: idx.entryFor(card) }));
  if (index) index.prune(new Set(visibleCards.map((c) => c.id)));

  // Document frequency & field average lengths across visible pool
  const df = new Map();
  const avgLen = { id: 0, title: 0, tags: 0, body: 0 };
  for (const { doc } of entries) {
    for (const f of Object.keys(avgLen)) avgLen[f] += doc.fields[f].len;
    for (const t of qTokens) {
      if (doc.allTerms.has(t)) df.set(t, (df.get(t) || 0) + 1);
    }
  }
  for (const f of Object.keys(avgLen)) avgLen[f] = Math.max(1, avgLen[f] / N);

  const direct = [];
  for (const { card, doc } of entries) {
    let score = 0;
    for (const t of qTokens) {
      const nDf = df.get(t) || 0;
      if (!nDf) continue;
      const idf = Math.log(1 + (N - nDf + 0.5) / (nDf + 0.5));
      for (const [fName, weight] of Object.entries(FIELD_WEIGHTS)) {
        const tf = doc.fields[fName].tf.get(t) || 0;
        if (!tf) continue;
        const dl = doc.fields[fName].len;
        const b = FIELD_B[fName];
        const norm = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - b + (b * dl) / avgLen[fName]));
        score += weight * idf * norm;
      }
    }
    // Substring bonus prevents cross-word CJK bigram noise from outranking exact phrase matches.
    if (q.length >= 2 && doc.hayLower.includes(q)) {
      score += card.title.toLowerCase().includes(q) ? 8 : 4;
    }
    if (score > 0) {
      if (card.pinned) score += 0.35;
      direct.push({ card, score });
    }
  }

  direct.sort((a, b) => b.score - a.score || Date.parse(b.card.updatedAt) - Date.parse(a.card.updatedAt));
  const results = new Map();
  for (const hit of direct) {
    results.set(hit.card.id, {
      card: hit.card,
      score: Number(hit.score.toFixed(3)),
      matchType: 'direct',
      via: [],
      excerpt: extractSmartExcerpt(hit.card.body, q, 320),
      ...graph.linksOf(hit.card.id),
    });
  }

  // Optional 1-hop Wiki graph expansion over top-4 direct seeds (strictly within visibleCards)
  if (wikiGraph && direct.length) {
    const byId = new Map(visibleCards.map((c) => [c.id, c]));
    const seeds = direct.slice(0, 4);
    const floorScore = seeds[seeds.length - 1].score;
    const expanded = new Map();
    for (const seed of seeds) {
      const links = graph.linksOf(seed.card.id);
      const neighbors = [...new Set([...links.outlinks, ...links.backlinks])];
      const deg = neighbors.length;
      if (!deg) continue;
      for (const nid of neighbors) {
        if (results.has(nid)) continue;
        const target = byId.get(nid);
        if (!target || target.status !== 'active') continue;
        const hopScore = Math.min(floorScore * 0.85, (seed.score * 0.35) / Math.log2(2 + deg));
        const prev = expanded.get(nid);
        if (!prev) {
          expanded.set(nid, { card: target, score: hopScore, via: [seed.card.id] });
        } else {
          prev.score = Math.min(floorScore * 0.9, prev.score + hopScore * 0.5);
          if (!prev.via.includes(seed.card.id)) prev.via.push(seed.card.id);
        }
      }
    }
    for (const [nid, item] of expanded) {
      results.set(nid, {
        card: item.card,
        score: Number(item.score.toFixed(3)),
        matchType: 'graph-1hop',
        via: item.via,
        excerpt: extractSmartExcerpt(item.card.body, q, 320),
        ...graph.linksOf(nid),
      });
    }
  }

  return [...results.values()]
    .sort((a, b) => b.score - a.score || Date.parse(b.card.updatedAt) - Date.parse(a.card.updatedAt))
    .slice(0, cap);
}

/**
 * Async hybrid retrieval combining sync BM25F + 1-hop Wiki graph with an optional pluggable
 * semantic embedding provider via Reciprocal Rank Fusion (RRF, k=60) and timeout circuit-breaker.
 */
export async function searchWikiCardsAsync(visibleCards, rawQuery, {
  limit = 12, wikiGraph = true, index = null, semanticProvider = null, semanticTimeoutMs = 1500,
} = {}) {
  const lexical = searchWikiCards(visibleCards, rawQuery, { limit: Math.max(limit, 20), wikiGraph, index });
  if (!semanticProvider || !String(rawQuery || '').trim()) return lexical.slice(0, limit);

  let semanticHits = null;
  let timeout;
  try {
    const timer = new Promise((_, rej) => { timeout = setTimeout(() => rej(new Error('semantic_timeout')), semanticTimeoutMs); });
    semanticHits = await Promise.race([
      Promise.resolve(semanticProvider(String(rawQuery).trim(), visibleCards, { limit: Math.max(limit, 20) })),
      timer,
    ]);
  } catch {
    return lexical.slice(0, limit);
  } finally {
    clearTimeout(timeout);
  }
  if (!Array.isArray(semanticHits) || !semanticHits.length) return lexical.slice(0, limit);

  const byId = new Map(visibleCards.map((c) => [c.id, c]));
  const graph = buildWikiGraph(visibleCards);
  const fused = new Map();
  const K = 60;

  lexical.forEach((item, rank) => {
    fused.set(item.card.id, { ...item, rrf: 1 / (K + rank + 1) });
  });
  semanticHits.forEach((hit, rank) => {
    const id = typeof hit === 'string' ? hit : hit?.id;
    const card = byId.get(id);
    if (!card) return;
    const prev = fused.get(id);
    const boost = 1 / (K + rank + 1);
    if (prev) {
      prev.rrf += boost;
      prev.matchType = prev.matchType === 'direct' ? 'hybrid' : prev.matchType;
    } else {
      fused.set(id, {
        card,
        score: Number(boost.toFixed(4)),
        rrf: boost,
        matchType: 'semantic',
        via: [],
        excerpt: extractSmartExcerpt(card.body, rawQuery, 320),
        ...graph.linksOf(id),
      });
    }
  });

  return [...fused.values()]
    .sort((a, b) => b.rrf - a.rrf || b.score - a.score)
    .slice(0, limit)
    .map(({ rrf, ...rest }) => ({ ...rest, score: Number((rrf * 100).toFixed(3)) }));
}

/* ---------------- Fast deterministic Wiki Linter (<50ms at 400 x 16KB) ---------------- */

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Repeated tokens cast identical votes; accumulate their frequency once per bit. */
function simhash64(text) {
  const sample = String(text || '').slice(0, 2000);
  const tokens = tokenizeWikiText(sample, { maxTokens: 512 });
  if (tokens.length < 12) return null;
  const v = new Int32Array(64);
  for (const [t, weight] of countTerms(tokens).tf) {
    const h1 = fnv1a32(t);
    const h2 = fnv1a32(`${t}#`);
    for (let b = 0; b < 32; b += 1) {
      v[b] += (h1 & (1 << b)) ? weight : -weight;
      v[b + 32] += (h2 & (1 << b)) ? weight : -weight;
    }
  }
  let lo = 0;
  let hi = 0;
  for (let b = 0; b < 32; b += 1) {
    if (v[b] > 0) lo |= (1 << b);
    if (v[b + 32] > 0) hi |= (1 << b);
  }
  return [lo >>> 0, hi >>> 0];
}

function popcnt32(x) {
  let n = x >>> 0;
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function hamming64(a, b) {
  return popcnt32(a[0] ^ b[0]) + popcnt32(a[1] ^ b[1]);
}

/** Runs fast structural Wiki health checks strictly on `visibleCards`. */
export function lintWikiCards(visibleCards, { nowMs = Date.now(), oversizeBytes = 6144, staleDays = 45 } = {}) {
  const active = visibleCards.filter((c) => c.status === 'active');
  const candidates = visibleCards.filter((c) => c.status === 'candidate');
  const graph = buildWikiGraph(visibleCards);
  const issues = [];
  const push = (severity, type, card, message, relatedIds = []) => {
    issues.push({ severity, type, cardId: card.id, title: card.title, message, relatedIds });
  };

  // 1. Unresolved sync conflicts
  for (const c of candidates) {
    if ((c.tags || []).includes('conflict')) {
      push('warn', 'conflict_pending', c, '存在未合并的跨端同步冲突副本，请保留本地版或采纳冲突版。', c.links || []);
    }
  }

  // 2. Per-card checks on active cards
  const titleMap = new Map();
  const hashes = [];
  const staleCutoff = nowMs - staleDays * DAY_MS;

  for (const c of active) {
    const links = graph.linksOf(c.id);
    if (links.unresolvedLinks.length) {
      push('warn', 'broken_link', c, `存在 ${links.unresolvedLinks.length} 处断链：${links.unresolvedLinks.slice(0, 4).map((s) => `[[${s}]]`).join('、')}`, links.unresolvedLinks);
    }
    const bytes = Buffer.byteLength(c.body || '', 'utf8');
    if (bytes > oversizeBytes) {
      push('warn', 'oversize', c, `正文偏长（${(bytes / 1024).toFixed(1)} KB），建议拆分为主题页并用 [[wikilink]] 互联。`);
    }
    const ts = Date.parse(c.updatedAt || c.createdAt || '');
    if (!c.pinned && c.kind !== 'profile' && Number.isFinite(ts) && ts < staleCutoff) {
      const days = Math.floor((nowMs - ts) / DAY_MS);
      push('info', 'stale', c, `已 ${days} 天未更新，请核实是否过时或归档。`);
    }
    const normTitle = String(c.title || '').trim().toLowerCase();
    if (normTitle) {
      const prev = titleMap.get(normTitle);
      if (prev) push('warn', 'duplicate_title', c, `与卡片「${prev.id}」标题重复，建议合并或归档旧版。`, [prev.id]);
      else titleMap.set(normTitle, c);
    }
    if (active.length >= 5 && !links.outlinks.length && !links.backlinks.length && c.kind !== 'distilled') {
      push('info', 'orphan', c, '孤岛页：尚无任何 [[wikilink]] 出链或反向链接。');
    }
    if (c.kind !== 'distilled') {
      const sh = simhash64(c.body);
      if (sh) hashes.push({ card: c, sh });
    }
  }

  // 3. Fast O(N^2) Hamming over 64-bit integer pairs (400 cards = 79k XORs < 2ms)
  const dupSeen = new Set();
  for (let i = 0; i < hashes.length; i += 1) {
    for (let j = i + 1; j < hashes.length; j += 1) {
      if (hamming64(hashes[i].sh, hashes[j].sh) <= 6) {
        const a = hashes[i].card;
        const b = hashes[j].card;
        if (!dupSeen.has(b.id)) {
          dupSeen.add(b.id);
          push('warn', 'near_duplicate', b, `正文与「${a.title}」(${a.id}) 高度相似，建议编译合并。`, [a.id]);
        }
      }
    }
  }

  const sevRank = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9));

  const byType = {};
  for (const it of issues) byType[it.type] = (byType[it.type] || 0) + 1;

  return {
    ok: !issues.some((i) => i.severity === 'error' || i.severity === 'warn'),
    checkedAt: new Date(nowMs).toISOString(),
    summary: {
      total: issues.length,
      errors: issues.filter((i) => i.severity === 'error').length,
      warnings: issues.filter((i) => i.severity === 'warn').length,
      infos: issues.filter((i) => i.severity === 'info').length,
      byType,
    },
    issues: issues.slice(0, 120),
  };
}
