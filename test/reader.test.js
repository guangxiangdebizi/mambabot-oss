// v0.23 reader: math ($…$, $$…$$, \(…\), \[…\]) and Mermaid in Markdown; the static files
// they need (KaTeX fonts, Mermaid chunks, the Mermaid frame) and their headers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBlocks, parseInline, imageRefs } from '../public/markdown.js';
import { findInPage, pageText, spanRanges } from '../public/pdf-find.js';
import { makeDirs, request, startApp } from './helpers.js';

const toks = (s) => parseInline(s).map((t) => (t.type === 'math' ? [t.display ? 'D' : 'M', t.tex] : t.type === 'text' ? t.text : t.type));

test('inline math: $…$ with Pandoc rules, \\(…\\), $$…$$ and \\[…\\] inside a paragraph', () => {
  assert.deepEqual(toks('质能方程 $E=mc^2$，其中 $c$ 是光速'), ['质能方程 ', ['M', 'E=mc^2'], '，其中 ', ['M', 'c'], ' 是光速']);
  assert.deepEqual(toks('$a_1 + b_2$ and *em*'), [['M', 'a_1 + b_2'], ' and ', 'em'], 'underscores inside math are not emphasis');
  assert.deepEqual(toks('**$x$**'), ['strong']);
  assert.deepEqual(parseInline('**$x$**')[0].children.map((t) => t.type), ['math']);
  assert.deepEqual(toks(String.raw`行内 \(x^2\) 和 \[y = 1\]`), ['行内 ', ['M', 'x^2'], ' 和 ', ['D', 'y = 1']]);
  assert.deepEqual(toks('见 $$\\sum_i x_i$$ 一式'), ['见 ', ['D', '\\sum_i x_i'], ' 一式']);
  assert.deepEqual(toks(String.raw`$\$5$ 的公式`), [['M', String.raw`\$5`], ' 的公式'], 'an escaped dollar inside math');
  assert.deepEqual(toks(String.raw`a \$ b`), [String.raw`a \$ b`]);
  const t = parseInline('x $y$ z')[1];
  assert.equal(t.raw, '$y$', 'the source is kept for the fallback');
});

test('inline math: prices, shell variables and code spans stay text', () => {
  for (const s of [
    'price $5 and $10', 'costs $5, $10 or $15', '$5-$10', '$5/$10 each', 'US$5 and US$10', '$HOME/$USER', 'echo $A$B', 'from $PATH:$HOME',
    '$ x$', '$x $', '$x$5', '$n$th', '$$', '$$ $$', 'a $ b $', 'money: $100 vs $200.',
  ]) assert.deepEqual(toks(s), [s], s);
  assert.deepEqual(toks('`$x$` 与 `$$y$$`'), ['code', ' 与 ', 'code']);
  assert.deepEqual(toks('$a `b$` c'), ['$a ', 'code', ' c'], 'math does not run into a code span');
  assert.deepEqual(toks('two lines $a\nb$'), ['two lines $a\nb$'], '$…$ does not span lines');
});

test('display math blocks: $$ and \\[ on their own lines, streaming and malformed input', () => {
  const blocks = parseBlocks('文字\n$$\nE = mc^2\n$$\n后文\n\n\\[\na \\\\ b\n\\]\n\n$$ x^2 $$\n\n- 列表\n\n  $$\\int_0^1 f$$');
  assert.deepEqual(blocks.map((b) => b.type), ['paragraph', 'math', 'paragraph', 'math', 'math', 'list']);
  assert.equal(blocks[1].tex, 'E = mc^2');
  assert.equal(blocks[1].raw, '$$\nE = mc^2\n$$');
  assert.equal(blocks[3].tex, 'a \\\\ b');
  assert.equal(blocks[4].tex, 'x^2');
  assert.equal(blocks[5].items[0][1].type, 'math', 'display math inside a list item');
  // Still streaming: the closing $$ has not arrived, so the lines stay text until it does.
  assert.deepEqual(parseBlocks('$$\nE = mc^2').map((b) => b.type), ['paragraph']);
  assert.deepEqual(parseBlocks('$$\nE = mc^2\n$$').map((b) => b.type), ['math']);
  // Never closed before a blank line or a fence: text, and the rest of the reply is untouched.
  const loose = parseBlocks('$$ 这是两美元\n\n# 标题\n\n```js\n$$\n```');
  assert.deepEqual(loose.map((b) => b.type), ['paragraph', 'heading', 'code']);
  assert.deepEqual(parseBlocks('$$\n\n$$').map((b) => b.type), ['paragraph', 'paragraph'], 'empty math is text');
  assert.deepEqual(parseBlocks('$$ a $$ 之后还有字').map((b) => b.type), ['paragraph'], 'text after the closing $$ keeps it inline');
  assert.deepEqual(parseBlocks('```\n$$\nx\n$$\n```').map((b) => b.type), ['code'], 'code blocks are untouched');
  assert.deepEqual(imageRefs('$$\n![x](a.png)\n$$\n\n![y](b.png)'), ['b.png']);
});

test('code fences report whether they are closed (Mermaid renders only complete blocks)', () => {
  const [done] = parseBlocks('```mermaid\ngraph TD\nA-->B\n```');
  assert.equal(done.lang, 'mermaid');
  assert.equal(done.open, undefined);
  const [streaming] = parseBlocks('```mermaid\ngraph TD\nA-->');
  assert.equal(streaming.open, true);
});

test('PDF search: page text from text items, case-insensitive matches across items and line ends', () => {
  const items = [
    { str: 'Photo', hasEOL: false }, { type: 'beginMarkedContent' }, { str: 'synthesis happens', hasEOL: true },
    { type: 'endMarkedContent' }, { str: 'in the chloroplast; PHOTOSYNTHESIS again.', hasEOL: false },
  ];
  const t = pageText(items);
  assert.equal(t.str, 'Photosynthesis happens\nin the chloroplast; PHOTOSYNTHESIS again.');
  assert.deepEqual(t.starts, [0, 5, 23], 'one start per text item; marked-content entries have no span');
  const hits = findInPage(t.folded, '  photosynthesis ');
  assert.deepEqual(hits, [{ start: 0, end: 14 }, { start: 43, end: 57 }]);
  assert.deepEqual(findInPage(t.folded, 'happens in'), [{ start: 15, end: 25 }], 'a match across a line end');
  assert.deepEqual(findInPage(t.folded, ''), []);
  assert.deepEqual(findInPage(t.folded, 'zzz'), []);
  // Where each match is drawn: split over the spans it covers, offsets inside each span.
  const strs = items.filter((i) => i.str !== undefined).map((i) => i.str);
  const per = spanRanges(t.starts, strs, [{ ...hits[0], current: true }, hits[1], { start: 15, end: 25 }]);
  assert.deepEqual([...per.entries()], [
    [0, [[0, 5, true]]],
    [1, [[0, 9, true], [10, 17, false]]],
    [2, [[0, 2, false], [20, 34, false]]],
  ]);
  assert.equal(spanRanges([], [], hits).size, 0);
});

test('static files: KaTeX fonts, Mermaid chunks and the Mermaid frame have the right types and headers', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const font = await request(ctx.port, 'GET', '/vendor/katex/0.19.1/fonts/KaTeX_Main-Regular.woff2');
    assert.equal(font.status, 200);
    assert.equal(font.headers['content-type'], 'font/woff2');
    assert.match(font.headers['cache-control'], /immutable/);
    const css = await request(ctx.port, 'GET', '/vendor/katex/0.19.1/katex.min.css');
    assert.match(css.headers['content-type'], /text\/css/);
    assert.ok(!/https?:\/\//.test(css.text.replace(/http:\/\/www\.w3\.org\/[\w/.]+/g, '')), 'no external URLs in the KaTeX stylesheet');
    const entry = await request(ctx.port, 'GET', '/vendor/mermaid/12.4.1/mermaid.esm.min.mjs');
    assert.equal(entry.status, 200);
    assert.match(entry.headers['content-type'], /text\/javascript/);
    assert.match(entry.headers['cache-control'], /immutable/);
    const chunk = entry.text.match(/"\.\/(chunks\/mermaid\.esm\.min\/[\w-]+\.mjs)"/)[1];
    assert.equal((await request(ctx.port, 'GET', `/vendor/mermaid/12.4.1/${chunk}`)).status, 200);
    const frame = await request(ctx.port, 'GET', '/mermaid-frame.html');
    assert.equal(frame.status, 200);
    assert.equal(frame.headers['x-frame-options'], 'SAMEORIGIN');
    const csp = frame.headers['content-security-policy'];
    assert.match(csp, /frame-ancestors 'self'/);
    assert.match(csp, /script-src 'self'(;|$)/, 'no inline or eval scripts in the frame');
    assert.match(csp, /connect-src 'none'/);
    // Everything else keeps the app's policy.
    const page = await request(ctx.port, 'GET', '/share.html');
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  } finally {
    await ctx.app.close?.();
    await dirs.cleanup();
  }
});
