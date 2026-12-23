import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fitText, keepEnd, measureRoomAbove } from '../public/geometry.js';

const PUBLIC = new URL('../public/', import.meta.url);
const read = (name) => readFile(new URL(name, PUBLIC), 'utf8');

/** Runs `fn` with a ResizeObserver and requestAnimationFrame that act only when told to. */
function withLayout(fn) {
  const saved = { ro: globalThis.ResizeObserver, raf: globalThis.requestAnimationFrame, mo: globalThis.MutationObserver };
  const seen = [];
  let frames = [];
  globalThis.ResizeObserver = class { constructor(cb) { this.cb = cb; } observe(node) { seen.push({ node, cb: this.cb }); } unobserve(node) { seen.splice(seen.findIndex((s) => s.node === node), 1); } };
  let added = () => {};
  globalThis.MutationObserver = class { constructor(cb) { added = (...nodes) => cb([{ addedNodes: nodes }]); } observe() {} };
  globalThis.requestAnimationFrame = (cb) => { frames.push(cb); };
  const resized = (node) => { for (const s of seen) if (s.node === node) s.cb(); };
  const frame = () => { const run = frames; frames = []; for (const cb of run) cb(); };
  try { fn({ resized, frame, add: (...n) => added(...n) }); } finally { globalThis.ResizeObserver = saved.ro; globalThis.requestAnimationFrame = saved.raf; globalThis.MutationObserver = saved.mo; }
}

test('fitText: fits on call, refits on a new width, never keeps a height measured while hidden', () => withLayout(({ resized, frame }) => {
  const field = { clientWidth: 0, scrollHeight: 0, style: {} };
  const fit = fitText(field);
  fit(); // its panel is hidden: everything measures 0
  assert.equal(field.style.height, '', 'the stylesheet decides until it can be measured');
  Object.assign(field, { clientWidth: 300, scrollHeight: 36 });
  resized(field);
  frame();
  assert.equal(field.style.height, '36px', 'shown: fitted without anyone calling');
  Object.assign(field, { clientWidth: 150, scrollHeight: 60 });
  resized(field);
  frame();
  assert.equal(field.style.height, '60px', 'narrower: the text wraps into more lines');
  field.scrollHeight = 999;
  resized(field); // its own new height reports a resize too
  frame();
  assert.equal(field.style.height, '60px', 'the same width is not measured again');
}));

test('keepEnd: follows a shorter pane and a late image, only for a reader at the end', () => withLayout(({ resized, add }) => {
  const on = {};
  let stuck = true;
  let followed = 0;
  const pane = { addEventListener: (type, cb, capture) => { assert.equal(capture, true, 'load does not bubble; scroll is seen before the pane decides where the reader is'); on[type] = cb; } };
  keepEnd(pane, () => stuck, () => { followed += 1; });
  resized(pane);
  assert.equal(followed, 1);
  const img = { tagName: 'IMG', complete: false, isConnected: true, naturalHeight: 0 };
  add(img);
  resized(img);
  assert.equal(followed, 2, 'its size is known long before it has loaded');
  on.load({ target: img });
  resized(img);
  assert.equal(followed, 3, 'loaded: not watched any more');
  const late = { ...img };
  add(late);
  on.scroll();
  assert.equal(followed, 3, 'the reader scrolls: nothing has changed');
  late.naturalHeight = 320;
  on.scroll();
  on.scroll();
  assert.equal(followed, 4, 'the browser scrolled because the image took its place: once');
  on.load({ target: { tagName: 'IFRAME' } });
  assert.equal(followed, 4, 'a preview the reader opened stays where it was opened');
  stuck = false;
  resized(pane);
  on.load({ target: { tagName: 'IMG' } });
  assert.equal(followed, 4, 'reading further up is never interrupted');
}));

test('measureRoomAbove: the room follows the pane that gives way', () => withLayout(({ resized }) => {
  const vars = {};
  const dock = { offsetTop: 700, style: { setProperty: (k, v) => { vars[k] = v; } } };
  const pane = {};
  measureRoomAbove(dock, pane);
  resized(pane);
  assert.equal(vars['--room-above'], '700px');
  dock.offsetTop = 130;
  resized(pane);
  assert.equal(vars['--room-above'], '130px');
}));

/* ---------- contracts between the stylesheets and the modules, checked without a browser ---------- */

const rules = (css) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
const bodyOf = (list, sel) => list.filter((r) => r.sel.split(',').some((s) => s.trim() === sel)).map((r) => r.body).join(';');

test('the shell never scrolls and the chat contains its own positioned text (#43)', async () => {
  const css = rules(await read('style.css'));
  assert.match(bodyOf(css, '.app'), /position:\s*relative/);
  assert.match(bodyOf(css, '.app'), /overflow:\s*clip/);
  assert.match(bodyOf(css, '.scroller'), /position:\s*relative/);
});

test('popovers and upward lists stay inside the screen and scroll', async () => {
  const css = rules(await read('style.css'));
  assert.match(bodyOf(css, '.popover'), /max-height:\s*calc\(100dvh/);
  assert.match(bodyOf(css, '.popover'), /overflow-y:\s*auto/);
  assert.match(bodyOf(css, '.slash-pop'), /max-height:[^;]*--room-above/);
  assert.match(bodyOf(rules(await read('palette.css')), '.mention-pop'), /max-height:[^;]*--room-above/);
});

test('table columns never shrink to single letters: no overflow-wrap: anywhere on cells', async () => {
  for (const name of (await readdir(PUBLIC)).filter((n) => n.endsWith('.css'))) {
    for (const { sel, body } of rules(await read(name))) {
      if (/(^|[\s>.])(td|th|table|table-wrap|grid|grid-wrap)\b(?![\w-])/.test(sel)) assert.doesNotMatch(body, /overflow-wrap:\s*anywhere/, `${name}: ${sel}`);
    }
  }
  assert.match(bodyOf(rules(await read('style.css')), '.table-wrap'), /overflow-wrap:\s*break-word/, 'resets what the message passes on');
});

test('text fields are sized in one place', async () => {
  for (const name of (await readdir(PUBLIC)).filter((n) => n.endsWith('.js') && n !== 'geometry.js')) {
    assert.doesNotMatch(await read(name), /\.style\.height = 'auto'/, `${name}: use fitText() from geometry.js`);
  }
});
