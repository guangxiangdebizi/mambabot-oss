// Text search for the PDF reader (pdfview.js): page text from pdf.js text content, matches,
// and where each match falls in the text layer's spans. No DOM here except paintHits.

/** Page text as one string; starts[i] is where text item i begins in it. */
export function pageText(items) {
  let str = '';
  const starts = [];
  for (const it of items) {
    if (it.str === undefined) continue; // marked-content markers have no text
    starts.push(str.length);
    str += it.str;
    if (it.hasEOL) str += '\n';
  }
  return { str, starts, folded: fold(str) };
}

/** Case-insensitive, line breaks as spaces; same length as the input so offsets still match. */
export function fold(s) {
  const low = s.toLowerCase();
  return (low.length === s.length ? low : s).replace(/\s/g, ' ');
}

/** Every match of `query` in a page's folded text: [{ start, end }]. */
export function findInPage(folded, query) {
  const needle = fold(query.trim()).replace(/ +/g, ' ');
  const out = [];
  if (!needle) return out;
  for (let i = folded.indexOf(needle); i >= 0; i = folded.indexOf(needle, i + needle.length)) out.push({ start: i, end: i + needle.length });
  return out;
}

/**
 * Splits matches over the text layer's spans: Map(span index -> [[from, to, current]]), offsets
 * within that span's own string. A match may cross several spans.
 */
export function spanRanges(starts, strs, hits) {
  const per = new Map();
  for (const h of hits) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { // last span starting at or before the match
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= h.start) lo = mid; else hi = mid - 1;
    }
    for (let i = lo; i < starts.length && starts[i] < h.end; i += 1) {
      const from = Math.max(h.start - starts[i], 0);
      const to = Math.min(h.end - starts[i], strs[i]?.length ?? 0);
      if (to <= from) continue;
      if (!per.has(i)) per.set(i, []);
      per.get(i).push([from, to, Boolean(h.current)]);
    }
  }
  for (const list of per.values()) list.sort((a, b) => a[0] - b[0]);
  return per;
}

/**
 * Marks matches in a rendered text layer; returns the span indexes it changed, so the next
 * call can put their plain text back first.
 */
export function paintHits(layer, hits, previous = []) {
  const { divs, strs, starts } = layer;
  for (const i of previous) if (divs[i]) divs[i].textContent = strs[i];
  const changed = [];
  for (const [i, ranges] of spanRanges(starts, strs, hits)) {
    const div = divs[i];
    const s = strs[i];
    if (!div) continue;
    div.textContent = '';
    let at = 0;
    for (const [from, to, current] of ranges) {
      if (from > at) div.append(s.slice(at, from));
      const mark = document.createElement('span');
      mark.className = current ? 'pdf-hit current' : 'pdf-hit';
      mark.textContent = s.slice(Math.max(from, at), to);
      div.append(mark);
      at = Math.max(at, to);
    }
    if (at < s.length) div.append(s.slice(at));
    changed.push(i);
  }
  return changed;
}
