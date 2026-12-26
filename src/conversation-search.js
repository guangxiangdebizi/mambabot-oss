// Search through everything said in every conversation, tool output included. That text is on disk
// (store.js keeps the light form in memory), so a file is first searched as plain bytes, which is
// fast, and only one that has every word is parsed. The latest come first and the search ends once
// it has as many as asked for. It gives way to other requests between files.
import { matchConversation, titleMatches, tokenizeQuery } from './search.js';

const AT_ONCE = 8;

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether the bytes of a conversation file can hold `term` (lower case), in any case. The file is
 * JSON, so the term is looked for as JSON writes it. Bytes compare as Latin-1, which is exact for
 * ASCII and for scripts without upper and lower case; other letters need the text itself.
 */
function byteTest(term) {
  const written = JSON.stringify(term).slice(1, -1);
  const cased = [...written].some((c) => c.charCodeAt(0) > 127 && (c.toUpperCase() !== c || c.toLowerCase() !== c));
  if (cased) return (raw) => raw.toString('utf8').toLowerCase().includes(written);
  const re = new RegExp(escapeRegExp(Buffer.from(written).toString('latin1')), 'i');
  return (raw) => re.test(raw.latin1Slice());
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
  const tests = terms.map(byteTest);
  for (let at = 0; at < convs.length && hits.size < want && !cancelled(); at += AT_ONCE) {
    const found = await Promise.all(convs.slice(at, at + AT_ONCE).map(async (conv) => {
      // An untitled one is found under the name the page shows for it, which is not in the file.
      const byTitle = titleMatches(conv, query);
      return store.peek(conv.id, byTitle ? null : (raw) => tests.every((test) => test(raw)));
    }));
    for (const conv of found) {
      if (hits.size >= want) break;
      const hit = conv && matchConversation(conv, query);
      if (hit) hits.set(conv.id, hit);
    }
  }
  return hits;
}
