// Texts that are read together (every conversation of a visit, the copies shared with one project):
// a value recognised in one of them is hidden in all of them, also where it is quoted without its
// label. Two passes: findSecrets collects the values, then one scan per text looks for them.
import { findSecrets, isPassphrase, isStrong } from './secret-values.js';

const HEAD = 4; // literals are looked up by their first four characters
const DATE = /^(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

/**
 * How far a recognised value is looked for beyond the place it was found in.
 * - `anywhere`: nothing ordinary looks like it, so also inside a longer word ("-pDemoPass2026").
 * - `alone`: a weak password such as demo2026 or 834512, or a number with a check digit. Only where
 *   it stands by itself, and a weak one not at all once it turns out to be common.
 * - null: too short, a plain word or a date. Hidden next to its label, nowhere else.
 */
export function reachOf(value, kind) {
  if (kind === 'id-card' || kind === 'bank-card' || kind === 'identity') return 'alone';
  if (isStrong(value) || isPassphrase(value)) return 'anywhere';
  if (value.length < 6 || DATE.test(value)) return null;
  if (/\d/.test(value)) return 'alone';
  const letters = /^[A-Za-z]+$/.test(value);
  return !letters || (value.length >= 8 && /[a-z][A-Z]/.test(value)) ? 'alone' : null;
}
const isWeak = (literal) => literal.reach === 'alone' && !literal.sure;

/** More conversations than this quoting a weak value: it is an ordinary word, not this password. */
export const commonFrom = (documents) => Math.max(5, Math.ceil(documents / 100));

// The same value inside JSON or an address looks different.
function spellings(value) {
  const all = new Set([value, JSON.stringify(value).slice(1, -1)]);
  try { all.add(JSON.parse(`"${value}"`)); } catch { /* not written as JSON */ }
  if (value.isWellFormed()) all.add(encodeURIComponent(value));
  return [...all].filter((s) => s.length >= HEAD);
}

/** Values to look for, collected with `add` and ready after `seal`. */
export class Literals {
  constructor() {
    this.byHead = new Map();
    this.known = new Set();
    this.first = new Uint8Array(65536);
  }

  add(value, kind) {
    const reach = reachOf(value, kind);
    if (!reach || this.known.has(value)) return;
    this.known.add(value);
    const literal = { reach, sure: kind.endsWith('-card') || kind === 'identity' };
    for (const text of spellings(value)) {
      const head = text.slice(0, HEAD);
      if (!this.byHead.has(head)) this.byHead.set(head, []);
      this.byHead.get(head).push({ text, literal });
      this.first[Literals.slot(text, 0)] = 1;
    }
  }

  /** Adds what `text` gives away and returns all that was found in it. */
  read(text) {
    const found = findSecrets(text);
    for (const f of found) if (f.spread) for (const value of [f.value, ...f.parts]) this.add(value, f.kind);
    return found;
  }

  seal() {
    for (const list of this.byHead.values()) list.sort((a, b) => b.text.length - a.text.length);
    return this;
  }

  static slot(text, i) { return (text.charCodeAt(i) * 31 + text.charCodeAt(i + 1) * 7 + text.charCodeAt(i + 2)) & 65535; }

  /** Places in `text` where one of the values stands: `{ start, end, literal }`. */
  find(text) {
    const hits = [];
    if (!this.byHead.size) return hits;
    const last = text.length - HEAD;
    for (let i = 0; i <= last; i++) {
      if (!this.first[Literals.slot(text, i)]) continue;
      for (const { text: value, literal } of this.byHead.get(text.slice(i, i + HEAD)) || []) {
        if (!text.startsWith(value, i)) continue;
        const end = i + value.length;
        if (literal.reach === 'alone' && (isWordChar(text, i - 1) || isWordChar(text, end))) continue;
        hits.push({ start: i, end, literal });
        i = end - 1;
        break;
      }
    }
    const clipped = this.clipped(text);
    if (clipped) hits.push(clipped);
    return hits;
  }

  /** A title is cut off after so many characters ("… DemoPa…"): the start of a value counts there. */
  clipped(text) {
    if (!text.endsWith('…')) return null;
    const end = text.length - 1;
    for (let i = Math.max(0, end - 64); i <= end - HEAD; i++) {
      for (const { text: value, literal } of this.byHead.get(text.slice(i, i + HEAD)) || []) {
        if (value.length > end - i && !isWordChar(text, i - 1) && value.startsWith(text.slice(i, end))) return { start: i, end, literal };
      }
    }
    return null;
  }
}
const isWordChar = (text, i) => i >= 0 && i < text.length && /[A-Za-z0-9]/.test(text[i]);

/** Widens each finding to what has to be hidden with it: `[start, end, 'value' | 'line']`, in order, without overlaps. */
export function hiddenSpans(text, found, cuts = []) {
  const all = [...found.map((f) => [f.start, f.end, f.hide]), ...cuts.map(([start, end]) => [start, end, 'value'])]
    .sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const spans = [];
  for (let [start, end, hide] of all) {
    const before = spans.at(-1);
    if (before && start < before[1] && end <= before[1]) continue;
    if (hide === 'line') {
      start = text.lastIndexOf('\n', start - 1) + 1;
      const stop = text.indexOf('\n', end);
      end = stop < 0 ? text.length : stop;
    }
    while (spans.length && spans.at(-1)[1] > start) {
      const [s, e, h] = spans.pop();
      start = Math.min(s, start);
      end = Math.max(e, end);
      if (h === 'line') hide = 'line';
    }
    spans.push([start, end, hide]);
  }
  return spans;
}

/**
 * `documents`: the texts of each conversation. For each of them: `found`, how many values of each
 * kind it holds, `quotes`, how often it repeats a value without its label, and for every text `cuts`,
 * where those quotes stand, and `secrets`, what findSecrets found. `common`: how many weak values were left alone because they are ordinary.
 * `literals`: values known beforehand, sealed, when only a part of what belongs together is read.
 */
export function examine(documents, literals = null) {
  const known = literals || new Literals();
  const secrets = documents.map((texts) => texts.map((text) => (literals ? findSecrets(text) : known.read(text))));
  if (!literals) known.seal();
  const seen = new Map(); // literal -> in how many documents it is quoted
  const rows = documents.map((texts, d) => {
    const places = texts.map((text, t) => {
      const hits = known.find(text);
      if (!hits.length) return hits;
      const spans = hiddenSpans(text, secrets[d][t]);
      let at = 0;
      return hits.filter(({ start, end }) => {
        while (at < spans.length && spans[at][1] <= start) at += 1;
        return !(at < spans.length && spans[at][0] <= start && spans[at][1] >= end);
      });
    });
    for (const literal of new Set(places.flat().map((h) => h.literal))) seen.set(literal, (seen.get(literal) || 0) + 1);
    return places;
  });
  const limit = commonFrom(documents.length);
  const dropped = new Set();
  const result = rows.map((places, d) => {
    const cuts = places.map((hits) => hits.filter(({ literal }) => {
      if (!isWeak(literal) || seen.get(literal) <= limit) return true;
      dropped.add(literal);
      return false;
    }).map(({ start, end }) => [start, end]));
    const found = {};
    for (const { kind } of secrets[d].flat()) found[kind] = (found[kind] || 0) + 1;
    return { found, quotes: cuts.reduce((n, c) => n + c.length, 0), cuts, secrets: secrets[d] };
  });
  return { documents: result, common: dropped.size };
}
