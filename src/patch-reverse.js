// What a text was before an edit, worked out from the text as it is now and the edit's own record.
// Exact or nothing: a record that does not fit the text gives `undefined`, never a guess.

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const NO_NEWLINE = '\\ No newline at end of file';

/** Lines with their ends, so that joining them gives the text back whatever it uses for a line end. */
const linesOf = (text) => text.match(/[^\n]*\n|[^\n]+$/g) || [];

/** The hunks of a unified diff: where each lies in the new text, and its lines on both sides. */
function hunksOf(diff) {
  const hunks = [];
  let hunk = null;
  let last = [];
  for (const line of diff.replace(/\n$/, '').split('\n')) {
    const head = HUNK.exec(line);
    if (head) {
      const count = head[2] === undefined ? 1 : Number(head[2]);
      // "+7,0": nothing is left of the hunk, and its place is after line 7.
      hunk = { from: count ? Number(head[1]) - 1 : Number(head[1]), count, before: [], after: [] };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (/^(---|\+\+\+|diff |index )/.test(line)) continue;
      return null;
    }
    if (line === NO_NEWLINE) { for (const side of last) side.push(side.pop().replace(/\n$/, '')); continue; }
    const sides = { ' ': [hunk.before, hunk.after], '-': [hunk.before], '+': [hunk.after] }[line[0]];
    // An empty line of context may have lost its leading space on the way.
    if (!sides && line !== '') return null;
    last = sides || [hunk.before, hunk.after];
    for (const side of last) side.push(`${line.slice(1)}\n`);
  }
  return hunks.length && hunks.every((h) => h.after.length === h.count) ? hunks : null;
}

/** The text before `diff` (unified, as Codex reports a change) was applied to it. */
export function beforeDiff(text, diff) {
  const hunks = hunksOf(diff);
  if (!hunks) return undefined;
  const now = linesOf(text);
  const out = [];
  let at = 0;
  for (const { from, before, after } of hunks) {
    if (from < at || from > now.length || after.some((line, i) => now[from + i] !== line)) return undefined;
    out.push(...now.slice(at, from), ...before);
    at = from + after.length;
  }
  return [...out, ...now.slice(at)].join('');
}

/**
 * The text before `edits` ({ oldText, newText }, as ACP agents report one tool call): each is the
 * whole file or a passage of it, and a passage counts only where it occurs once. null: the file
 * did not exist. `isNew`: whether it was made since the turn began, undefined when nobody can tell.
 */
export function beforeEdits(text, edits, { isNew }) {
  let now = text;
  for (const { oldText = null, newText } of [...edits].reverse()) {
    if (typeof newText !== 'string' || now === null) return undefined;
    if (newText === now) {
      now = oldText || (isNew === false ? '' : null); // agents leave an empty old text out
    } else {
      const at = newText ? now.indexOf(newText) : -1;
      if (isNew && !oldText) return undefined; // made by this call, and changed again since
      if (at < 0 || now.indexOf(newText, at + 1) >= 0) return undefined;
      now = `${now.slice(0, at)}${oldText || ''}${now.slice(at + newText.length)}`;
    }
  }
  return now;
}
