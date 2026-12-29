// Search through everything said in every conversation, tool output included. That text is on disk
// (store.js keeps the light form in memory). On disk, use the optional reader or check the raw
// bytes before parsing in Node. Process recent conversations first and stop once the page is full.
import { matchConversation, titleMatches, tokenizeQuery } from './search.js';

const AT_ONCE = 8;

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Query terms are already lower case. JSON.stringify writes Chinese, digits and other
// uncased text as literal UTF-8. Check these bytes before allocating a string for the file.
// ASCII letters can be folded on a Latin-1 view. Other alphabets need the decoded text.
function fileTest(terms) {
  const exact = [];
  const folded = [];
  for (const term of terms) {
    const written = JSON.stringify(term).slice(1, -1);
    if (written.toUpperCase() === written) exact.push(Buffer.from(written));
    else folded.push(written);
  }
  const unicode = folded.some((word) => [...word].some((c) => c.charCodeAt(0) > 127 && c.toUpperCase() !== c));
  const patterns = unicode ? [] : folded.map((word) => new RegExp(escapeRegExp(Buffer.from(word).toString('latin1')), 'i'));
  return (raw) => {
    for (const bytes of exact) if (!raw.includes(bytes)) return false;
    if (!folded.length) return true;
    if (unicode) {
      const text = raw.toString('utf8').toLowerCase();
      return folded.every((word) => text.includes(word));
    }
    const text = raw.latin1Slice();
    return patterns.every((re) => re.test(text));
  };
}

/**
 * The hits among `convs` (in their order) as a map of id -> matchConversation's result.
 * @param want  stop after this many
 * @param cancelled  () => true once nobody waits for the answer
 */
export async function searchConversations(store, convs, query, { want = Infinity, cancelled = () => false } = {}) {
  const hits = new Map();
  const terms = tokenizeQuery(query);
  if (!terms.length) return hits;
  const test = fileTest(terms);
  // The default title isn't stored. It may supply only some words of an AND query.
  const rest = terms.filter((term) => !titleMatches({}, term));
  const untitled = rest.length === terms.length ? test : fileTest(rest);
  async function read(conv) {
    if (store.reader && store.resident(conv.id) === undefined) {
      const hit = await store.reader(conv.id, terms);
      if (hit !== undefined) return { hit };
    }
    const wanted = conv.title ? test : untitled;
    const whole = await store.peek(conv.id, titleMatches(conv, query) ? null : wanted);
    return { whole };
  }
  for (let at = 0; at < convs.length && hits.size < want && !cancelled(); at += AT_ONCE) {
    const batch = convs.slice(at, at + AT_ONCE);
    const found = await Promise.all(batch.map(read));
    for (let i = 0; i < found.length && hits.size < want; i += 1) {
      // Another read in this batch may have outlasted an edit or deletion.
      // Only undefined means the disk result is still authoritative.
      const { id } = batch[i];
      const live = store.resident?.(id);
      const whole = live === undefined ? found[i].whole : live;
      const hit = whole === undefined ? found[i].hit : whole?.id === id && matchConversation(whole, query);
      if (hit) hits.set(id, hit);
    }
  }
  return hits;
}
