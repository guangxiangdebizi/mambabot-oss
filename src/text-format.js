// The form of a text file: its encoding, byte order mark and line ends. The page's editor knows only
// text with LF (a textarea turns every line end into one), so a save is put back into the form the
// file has on disk: lines that were not changed keep their very bytes, new ones get the file's
// encoding and the line end of what stood there. Pure functions on buffers.

export class TextFormatError extends Error {}

const BOM = { 'utf-8': [0xef, 0xbb, 0xbf], 'utf-16le': [0xff, 0xfe], 'utf-16be': [0xfe, 0xff] };
const END = { LF: '\n', CRLF: '\r\n', CR: '\r' };
const CR = 13;
const LF = 10;
const LOST = '\ufffd'; // stands in a text for bytes that mean nothing in its encoding

// A byte order mark inside the text is a character like any other: the one at the start is taken off by hand.
const decoder = (encoding, fatal = false) => new TextDecoder(encoding, { fatal, ignoreBOM: true });

/** `bytes` if they are UTF-8, else null. `cut`: they may end within a character, which is left out. */
function utf8Part(bytes, cut) {
  for (let n = 0; n <= (cut ? 3 : 0); n += 1) {
    const part = bytes.subarray(0, bytes.length - n);
    try { decoder('utf-8', true).decode(part); return part; } catch { /* one byte less */ }
  }
  return null;
}

/**
 * UTF-8 (BOM or not), UTF-16 with a BOM, else GB18030: Windows tools in China still write GBK text
 * by default. `cut`: the buffer is the beginning of a longer file. Returns { encoding, bom (its
 * length), body (the bytes of the text) }.
 */
export function detect(buf, cut = false) {
  const marked = Object.keys(BOM).find((e) => BOM[e].every((byte, i) => buf[i] === byte));
  const bom = marked ? BOM[marked].length : 0;
  const body = buf.subarray(bom);
  if (marked && marked !== 'utf-8') return { encoding: marked, bom, body };
  const utf8 = utf8Part(body, cut);
  return utf8 ? { encoding: 'utf-8', bom, body: utf8 } : { encoding: 'gb18030', bom, body };
}

/**
 * The text of a file, and how it is written, to show that and to write a copy the same way:
 * { text, format: { encoding, bom, end: LF | CRLF | CR | mixed } }.
 */
export function readText(buf, cut = false) {
  const { encoding, bom, body } = detect(buf, cut);
  const text = decoder(encoding).decode(body);
  const ends = new Set(text.match(/\r\n|\r|\n/g));
  const end = ends.size > 1 ? 'mixed' : Object.keys(END).find((k) => ends.has(END[k])) || 'LF';
  return { text: cut && encoding === 'gb18030' ? text.replace(/\ufffd+$/, '') : text, format: { encoding, bom: bom > 0, end } };
}

export const decodeText = (buf, cut = false) => readText(buf, cut).text;

/** UTF-16 is text full of zero bytes, which otherwise tell a binary file. */
export const isUtf16 = (buf) => ['utf-16le', 'utf-16be'].some((e) => BOM[e].every((byte, i) => buf[i] === byte));

/* ---------------- encoding ---------------- */

const gbFour = (n) => Buffer.from([0x81 + Math.floor(n / 12600), 0x30 + (Math.floor(n / 1260) % 10), 0x81 + (Math.floor(n / 10) % 126), 0x30 + (n % 10)]);
let gb = null; // character of the basic plane -> its GB18030 bytes

/** Node decodes GB18030 but cannot encode it: its own decoder, asked for every code, gives the table. */
function gbTable() {
  if (gb) return gb;
  gb = new Map();
  const dec = decoder('gb18030');
  const learn = (codes) => {
    const text = dec.decode(Buffer.concat(codes));
    if (text.length === codes.length) codes.forEach((code, i) => { if (text[i] !== LOST && !gb.has(text[i])) gb.set(text[i], code); });
    else if (codes.length > 1) { // a code without a character of its own puts those after it off by one
      const half = codes.length >> 1;
      learn(codes.slice(0, half));
      learn(codes.slice(half));
    }
  };
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    const row = [];
    for (let trail = 0x40; trail <= 0xfe; trail += 1) if (trail !== 0x7f) row.push(Buffer.from([lead, trail]));
    learn(row);
  }
  learn(Array.from({ length: 39420 }, (_, n) => gbFour(n))); // four bytes: the rest of the basic plane
  gb.set(LOST, gbFour(39417));
  return gb;
}

function encodeGb(text) {
  const out = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const code = cp < 0x80 ? Buffer.from([cp]) : cp > 0xffff ? gbFour(189000 + cp - 0x10000) : gbTable().get(ch);
    if (!code) throw new TextFormatError(`这个文件是 GBK 编码，存不下字符“${ch}”`);
    out.push(code);
  }
  return Buffer.concat(out);
}

function encode(text, encoding) {
  if (encoding === 'gb18030') return encodeGb(text);
  if (encoding === 'utf-8') return Buffer.from(text, 'utf8');
  const bytes = Buffer.from(text, 'utf16le');
  return encoding === 'utf-16be' ? bytes.swap16() : bytes;
}

/** A new file with `text`, written the way `format` says (readText); without one as typed, in UTF-8. */
export function encodeText(text, format = null) {
  const encoding = ['utf-8', 'utf-16le', 'utf-16be', 'gb18030'].includes(format?.encoding) ? format.encoding : 'utf-8';
  const marked = encoding.startsWith('utf-16') || (encoding === 'utf-8' && format?.bom);
  const end = END[format?.end];
  return Buffer.concat([Buffer.from(marked ? BOM[encoding] : []), encode(end && !text.includes('\r') ? text.replaceAll('\n', end) : text, encoding)]);
}

/* ---------------- editing ---------------- */

/** The lines of `body`: { text, end, start, stop }, the bytes of the text being start..stop. */
function linesOf(body, encoding) {
  const step = encoding.startsWith('utf-16') ? 2 : 1;
  const at = step === 1 ? (i) => body[i] : encoding === 'utf-16le' ? (i) => body[i] | (body[i + 1] << 8) : (i) => (body[i] << 8) | body[i + 1];
  const dec = decoder(encoding);
  const lines = [];
  let start = 0;
  const add = (stop, end) => lines.push({ text: dec.decode(body.subarray(start, stop)), end, start, stop });
  for (let i = 0; i + step <= body.length; i += step) {
    const c = at(i);
    if (c !== CR && c !== LF) continue;
    const both = c === CR && i + 2 * step <= body.length && at(i + step) === LF;
    add(i, both ? '\r\n' : c === CR ? '\r' : '\n');
    if (both) i += step;
    start = i + step;
  }
  add(body.length, '');
  return lines;
}

/** The lines of a text: { text, end }. */
function split(text) {
  const parts = text.split(/(\r\n|\r|\n)/);
  return Array.from({ length: (parts.length + 1) / 2 }, (_, i) => ({ text: parts[2 * i], end: parts[2 * i + 1] || '' }));
}

// Two texts with more differing lines than this have little in common, and the memory needed grows
// with the square of it (8 MB here). Beyond it the lines between the first and the last change count as new.
const MAX_CHANGES = 2000;

/** For every line of `b` the line of `a` it still is, or -1: as many as possible, in order (Myers 1986). */
export function sameLines(a, b) {
  const from = new Array(b.length).fill(-1);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) { from[head] = head; head += 1; }
  let endA = a.length;
  let endB = b.length;
  while (endA > head && endB > head && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; from[endB] = endA; }
  const n = endA - head;
  const m = endB - head;
  if (!n || !m) return from;
  // rows[d][i]: how far along `a` one gets with d changes on diagonal k = x - y = 2i - d.
  const rows = [];
  const cameFrom = (d, i) => {
    const right = i > 0 ? rows[d - 1][i - 1] + 1 : -1; // a line of `a` left out
    const down = i < d ? rows[d - 1][i] : -1; // a line of `b` put in
    return right > down ? { x: right, down: false } : { x: down, down: true };
  };
  for (let d = 0; d <= Math.min(n + m, MAX_CHANGES); d += 1) {
    const row = new Int32Array(d + 1);
    rows.push(row);
    for (let i = 0; i <= d; i += 1) {
      const k = 2 * i - d;
      let x = d ? cameFrom(d, i).x : 0;
      while (x < n && x - k < m && a[head + x] === b[head + x - k]) x += 1;
      row[i] = x;
      if (x < n || x - k < m) continue;
      let y = m;
      for (let step = d, j = i; step >= 0; step -= 1) {
        const back = step ? cameFrom(step, j) : { x: 0 };
        while (x > back.x) { x -= 1; y -= 1; from[head + y] = head + x; }
        if (back.down) y -= 1; else { x -= 1; j -= 1; }
      }
      return from;
    }
  }
  return from;
}

/** The end most lines have. */
function usualEnd(lines) {
  const count = new Map();
  for (const { end } of lines) if (end) count.set(end, (count.get(end) || 0) + 1);
  return [...count].sort((p, q) => q[1] - p[1])[0]?.[0] || '\n';
}

/** The bytes of a file that was `before` and whose text is now `text`, as the editor gives it. */
export function applyEdit(before, text) {
  if (!before.length) return encodeText(text);
  const { encoding, bom, body } = detect(before);
  const old = linesOf(body, encoding);
  const next = split(text);
  const from = sameLines(old.map((l) => l.text), next.map((l) => l.text));
  const own = text.includes('\r'); // no textarea gives these: whoever wrote them means them
  const whole = () => {
    try { return old.every((l) => encode(l.text, encoding).equals(body.subarray(l.start, l.stop))); } catch { return false; }
  };
  let intact = null; // every line can be written again from its text
  let at = 0; // the first old line nothing stands for yet
  let end = '';
  const out = [before.subarray(0, bom)];
  next.forEach((line, i) => {
    const kept = from[i] >= 0;
    if (kept) at = from[i];
    // A changed line stands where an old one was, as long as there are any before the next kept one.
    const was = kept || !from.includes(at, i) ? old[at] : null;
    if (was) at += 1;
    if (kept) out.push(body.subarray(was.start, was.stop));
    else {
      if (line.text.includes(LOST) && !(intact ??= whole())) {
        throw new TextFormatError(`第 ${i + 1} 行里有无法识别的字符，保存会损坏它。请不要改动这一行，或者下载后用别的编辑器修改`);
      }
      out.push(encode(line.text, encoding));
    }
    if (!line.end) return;
    end = own ? line.end : was?.end || end || usualEnd(old);
    out.push(encode(end, encoding));
  });
  return Buffer.concat(out);
}
