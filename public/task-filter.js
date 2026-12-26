// Which scheduled tasks the list shows: the words searched for, on or off, and the workspace, all
// at once. Pure, so that the counts on the controls and the rows cannot disagree.
import { ALL_TASKS } from './task-scope.js';

export const NO_FILTER = { query: '', status: 'all', scope: ALL_TASKS };

/** What was typed, one pattern per word; a full-width space parts words as well. */
export const wordsOf = (query) => query.split(/\s+/).filter(Boolean)
  .map((word) => new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'));

const countBy = (tasks, key) => tasks.reduce((n, t) => n.set(key(t), (n.get(key(t)) || 0) + 1), new Map());
const stateOf = (t) => (t.enabled ? 'on' : 'off');
const scopeOf = (t) => t.projectId || '';

/**
 * The tasks that have every word, in the name or the instruction, and pass the other filters.
 * `states` and `scopes` say how many each choice would show with the other filters as they are.
 */
export function filterTasks(tasks, { query, status, scope }) {
  const words = wordsOf(query);
  const found = tasks.filter((t) => words.every((w) => w.test(t.name) || w.test(t.prompt || '')));
  const here = found.filter((t) => scope === ALL_TASKS || scopeOf(t) === scope);
  const inState = (t) => status === 'all' || stateOf(t) === status;
  return {
    words, shown: here.filter(inState),
    states: countBy(here, stateOf).set('all', here.length),
    scopes: countBy(found.filter(inState), scopeOf).set(ALL_TASKS, found.filter(inState).length),
  };
}

/** `text` in pieces, those that match one of the words marked: [{ text, hit }]. */
export function marked(text, words) {
  if (!words.length) return [{ text, hit: false }];
  const out = [];
  let last = 0;
  for (const m of text.matchAll(new RegExp(words.map((w) => w.source).join('|'), 'giu'))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), hit: false });
    out.push({ text: m[0], hit: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out;
}

// Enough around a word to see what it is about in two or three lines of a phone.
const BEFORE = 10;
const AFTER = 24;
/** Not between the two halves of an emoji. */
const cut = (text, i) => (i > 0 && i < text.length && /[\uDC00-\uDFFF]/.test(text[i]) ? i - 1 : i);

/** Where the instruction has the words the name lacks, as short stretches of it; '' when the name has them all. */
export function excerptOf({ name, prompt = '' }, words) {
  const text = prompt.replace(/\s+/g, ' ').trim();
  const stretches = [];
  for (const m of words.filter((w) => !w.test(name)).map((w) => w.exec(text)).filter(Boolean).sort((a, b) => a.index - b.index)) {
    const from = cut(text, Math.max(0, m.index - BEFORE));
    const to = cut(text, Math.min(text.length, m.index + m[0].length + AFTER));
    const last = stretches.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else stretches.push({ from, to });
  }
  if (!stretches.length) return '';
  return `${stretches[0].from ? '…' : ''}${stretches.map(({ from, to }) => text.slice(from, to)).join('…')}${stretches.at(-1).to < text.length ? '…' : ''}`;
}
