// Full-text multi-term search across conversations (title, messages, tool outputs, attachments,
// and /btw side questions), in-chat branch search, and zero-cost live context-window metering.
import { pathTo } from './store.js';
import { ownParts } from './translate-meta.js';

export function tokenizeQuery(raw) {
  return String(raw || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
}

function makeExcerpt(raw, term) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const idx = text.toLowerCase().indexOf(term);
  if (idx < 0) return text.slice(0, 80);
  const start = Math.max(0, idx - 24);
  const end = Math.min(text.length, idx + term.length + 52);
  return `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function messageTexts(msg) {
  const chunks = [];
  // A translated message is found by what was written as well as by what was sent.
  const sent = msg.parts || [];
  ownParts(msg).forEach((p, i) => { if (p !== sent[i] && p.text) chunks.push({ field: 'text', text: p.text }); });
  for (const p of sent) {
    if ((p.type === 'text' || p.type === 'followup') && p.text) chunks.push({ field: 'text', text: p.text });
    else if (p.type === 'tool') {
      const joined = [p.summary, p.detail, p.output].filter(Boolean).join('\n');
      if (joined) chunks.push({ field: 'tool', text: joined });
    }
  }
  for (const a of msg.attachments || []) {
    if (a?.name) chunks.push({ field: 'attachment', text: a.name });
  }
  return chunks;
}

const titleText = (conv) => (conv.title || '新对话').toLowerCase();
export const titleMatches = (conv, rawQuery) => tokenizeQuery(rawQuery).every((t) => titleText(conv).includes(t));

/**
 * Evaluates a conversation against multi-term AND query `terms`.
 * Unlike the old title-short-circuit search, always inspects messages/tools/attachments/btw
 * to return `matchedMessageId`, `matchCount`, and an accurate `snippet` for direct jump.
 */
export function matchConversation(conv, rawQuery) {
  const terms = tokenizeQuery(rawQuery);
  if (!terms.length) return null;
  const title = titleText(conv);
  const titleMatchesAll = terms.every((t) => title.includes(t));

  let topMatch = null;
  let matchCount = 0;
  const seenTerms = new Set();
  for (const t of terms) if (title.includes(t)) seenTerms.add(t);

  for (const m of conv.messages || []) {
    const chunks = messageTexts(m);
    const combined = chunks.map((c) => c.text).join('\n').toLowerCase();
    for (const t of terms) if (combined.includes(t)) seenTerms.add(t);
    if (terms.every((t) => combined.includes(t))) {
      matchCount += 1;
      if (!topMatch) {
        const hitChunk = chunks.find((c) => c.text.toLowerCase().includes(terms[0])) || chunks[0];
        topMatch = { messageId: m.id, field: hitChunk?.field || 'text', excerpt: makeExcerpt(hitChunk?.text || '', terms[0]) };
      }
    }
  }

  for (const b of conv.btw || []) {
    const joined = `${b.question || ''}\n${b.answer || ''}`;
    const low = joined.toLowerCase();
    for (const t of terms) if (low.includes(t)) seenTerms.add(t);
    if (terms.every((t) => low.includes(t))) {
      matchCount += 1;
      if (!topMatch) topMatch = { messageId: null, field: 'btw', excerpt: makeExcerpt(joined, terms[0]) };
    }
  }

  const allCovered = terms.every((t) => seenTerms.has(t));
  if (!titleMatchesAll && !topMatch && !allCovered) return null;

  // Cross-message AND match fallback: locate the newest message containing the first term.
  if (!topMatch && !titleMatchesAll) {
    for (let i = (conv.messages || []).length - 1; i >= 0; i -= 1) {
      const m = conv.messages[i];
      const chunks = messageTexts(m);
      const hitChunk = chunks.find((c) => terms.some((t) => c.text.toLowerCase().includes(t)));
      if (hitChunk) {
        const t = terms.find((x) => hitChunk.text.toLowerCase().includes(x)) || terms[0];
        topMatch = { messageId: m.id, field: hitChunk.field, excerpt: makeExcerpt(hitChunk.text, t) };
        matchCount = Math.max(matchCount, 1);
        break;
      }
    }
  }

  return {
    titleMatched: titleMatchesAll,
    matchCount: matchCount || (titleMatchesAll ? 1 : 0),
    matchedMessageId: topMatch?.messageId || null,
    snippet: topMatch?.excerpt || null,
  };
}

/** Searches every message along the active branch (including deferred turns) for in-chat Cmd+F. */
export function searchInConversation(conv, rawQuery, { leafId = conv.leafId, limit = 80 } = {}) {
  const terms = tokenizeQuery(rawQuery);
  if (!terms.length) return [];
  const path = pathTo(conv, leafId);
  const hits = [];
  for (const m of path) {
    const chunks = messageTexts(m);
    const combined = chunks.map((c) => c.text).join('\n').toLowerCase();
    if (!terms.every((t) => combined.includes(t))) continue;
    const hitChunk = chunks.find((c) => c.text.toLowerCase().includes(terms[0])) || chunks[0];
    hits.push({
      messageId: m.id,
      role: m.role,
      field: hitChunk?.field || 'text',
      excerpt: makeExcerpt(hitChunk?.text || '', terms[0]),
      createdAt: m.createdAt || null,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

export { computeContextMeter } from './context-meter.js';
