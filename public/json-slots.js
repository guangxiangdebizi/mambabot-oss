// Where the strings of a JSON text are, so that one can be swapped for another without touching the
// rest: a text that is parsed and written anew loses its layout and the digits of long numbers.
const SLOT = /\{\{\s*text\s*\}\}/;
const STRING_OR_SLOT = /"(?:[^"\\]|\\.)*"|\{\{\s*text\s*\}\}/g;
export const TEXT_SLOT = '"{{text}}"';

/** As the server keeps it (src/json-template.js): {{text}} may be typed without quotes. */
export const quoteSlots = (text) => text.replace(STRING_OR_SLOT, (t) => (t[0] === '"' ? t : TEXT_SLOT));

/** [{ name: 'content.text', literal, start, end, slot }] for every string value; null when it is no JSON. */
export function stringsIn(text) {
  try { JSON.parse(text); } catch { return null; }
  const out = [];
  let i = 0;
  const skip = () => { while (i < text.length && /\s/.test(text[i])) i += 1; };
  const string = () => {
    const start = i;
    i += 1;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i += 1;
    return { start, end: i, literal: text.slice(start, i) };
  };
  const items = (close, each) => {
    i += 1;
    skip();
    for (let n = 0; text[i] !== close; n += 1) {
      each(n);
      skip();
      if (text[i] === ',') { i += 1; skip(); }
    }
    i += 1;
  };
  const value = (path) => {
    skip();
    if (text[i] === '"') {
      const s = string();
      out.push({ name: path.join('.'), ...s, slot: SLOT.test(s.literal) });
    } else if (text[i] === '{') {
      items('}', () => {
        const key = JSON.parse(string().literal);
        skip();
        i += 1; // the colon
        value([...path, key]);
      });
    } else if (text[i] === '[') items(']', (n) => value([...path, n]));
    else while (i < text.length && !/[\s,\]}]/.test(text[i])) i += 1;
  };
  value([]);
  return out;
}

/** `text` with the values of `changes` ({ name: literal }) put in place. */
export function swapStrings(text, changes) {
  return (stringsIn(text) || []).filter((s) => Object.hasOwn(changes, s.name))
    .reduceRight((out, s) => out.slice(0, s.start) + changes[s.name] + out.slice(s.end), text);
}
