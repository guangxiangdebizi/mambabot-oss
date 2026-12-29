// Full-text multi-term search across conversations (title, messages, tool outputs, attachments,
// and /btw side questions), in-chat branch search, and zero-cost live context-window metering.
import { pathTo } from './store.js';
import { ownParts } from './translate-meta.js';
import { textSlice } from './retained-text.js';

export function tokenizeQuery(raw) {
  return String(raw || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
}

function makeExcerpt({ chunk, term }) {
  const text = chunk.strings.join('\n').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const idx = text.toLowerCase().indexOf(term);
  if (idx < 0) return textSlice(text, 0, 80);
  const start = Math.max(0, idx - 24);
  const end = idx + term.length + 52;
  return `${start ? '…' : ''}${textSlice(text, start, end)}${end < text.length ? '…' : ''}`;
}

function* messageChunks(msg) {
  // Translations are found by what was written as well as by what was sent. Originals come first.
  const sent = msg.parts || [];
  const own = ownParts(msg);
  if (own !== sent) {
    for (let i = 0; i < own.length; i++) {
      if (own[i] !== sent[i] && own[i].text) yield { field: 'text', strings: [own[i].text] };
    }
  }
  for (const p of sent) {
    if ((p.type === 'text' || p.type === 'followup') && p.text) yield { field: 'text', strings: [p.text] };
    else if (p.type === 'tool') yield { field: 'tool', strings: [p.summary, p.detail, p.output].filter(Boolean) };
  }
  for (const a of msg.attachments || []) {
    if (a?.name) yield { field: 'attachment', strings: [a.name] };
  }
}

const titleText = (conv) => conv.title || '新对话';
export function titleMatches(conv, rawQuery) {
  const title = titleText(conv).toLowerCase();
  return tokenizeQuery(rawQuery).every((t) => title.includes(t));
}

// One bit per query term (at most twelve). A term contains no whitespace, so it can never
// span a newline between fields. Fold each string once and join only the selected excerpt.
function coveredBy(text, terms, mask = 0) {
  const low = String(text).toLowerCase();
  for (let i = 0; i < terms.length; i++) {
    if (!(mask & (1 << i)) && low.includes(terms[i])) mask |= 1 << i;
  }
  return mask;
}

function scanMessage(message, terms, all) {
  let mask = 0;
  let firstChunk = null;
  let firstTerm = null;
  for (const chunk of messageChunks(message)) {
    const before = mask;
    for (const text of chunk.strings) {
      mask = coveredBy(text, terms, mask);
      if (mask === all) break;
    }
    // A full match shows the first query term. A partial one shows the first matching
    // chunk, with ties inside that chunk broken by query order, even within one tool.
    if (!(before & 1) && (mask & 1)) firstTerm = { chunk, term: terms[0] };
    if (mask === all) return { mask, hit: firstTerm };
    if (!before && mask) firstChunk = { chunk, term: terms.find((_, i) => mask & (1 << i)) };
  }
  return { mask, hit: firstChunk };
}

/** Count every full match, also when the title alone qualifies for the search. */
export function matchConversation(conv, rawQuery) {
  const terms = tokenizeQuery(rawQuery);
  if (!terms.length) return null;
  const all = (1 << terms.length) - 1;
  let seen = coveredBy(titleText(conv), terms);
  const titleMatched = seen === all;
  let top = null;
  let fallback = null;
  let matchCount = 0;
  for (const m of conv.messages || []) {
    const { mask, hit } = scanMessage(m, terms, all);
    seen |= mask;
    if (mask === all) {
      matchCount += 1;
      top ||= { messageId: m.id, hit };
    } else if (hit && !top && !titleMatched) {
      // If only the conversation as a whole matches, jump to its last matching message.
      fallback = { messageId: m.id, hit };
    }
  }
  for (const b of conv.btw || []) {
    const strings = [b.question || '', b.answer || ''];
    const mask = coveredBy(strings[1], terms, coveredBy(strings[0], terms));
    seen |= mask;
    if (mask === all) {
      matchCount += 1;
      top ||= { messageId: null, hit: { chunk: { strings }, term: terms[0] } };
    }
  }
  if (seen !== all) return null;
  const selected = top || fallback;
  return {
    titleMatched,
    matchCount: matchCount || (titleMatched || selected ? 1 : 0),
    matchedMessageId: selected?.messageId || null,
    snippet: selected ? makeExcerpt(selected.hit) || null : null,
  };
}

/** Searches every message along the active branch (including deferred turns) for in-chat Cmd+F. */
export function searchInConversation(conv, rawQuery, { leafId = conv.leafId, limit = 80 } = {}) {
  const terms = tokenizeQuery(rawQuery);
  if (!terms.length) return [];
  const all = (1 << terms.length) - 1;
  const hits = [];
  for (const m of pathTo(conv, leafId)) {
    const { mask, hit } = scanMessage(m, terms, all);
    if (mask !== all) continue;
    hits.push({
      messageId: m.id,
      role: m.role,
      field: hit.chunk.field,
      excerpt: makeExcerpt(hit),
      createdAt: m.createdAt || null,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

export { computeContextMeter } from './context-meter.js';
