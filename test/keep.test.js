import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Drafts, joinTexts } from '../public/drafts.js';
import { keepBlock, setChildren } from '../public/redraw.js';

/** A tab with its own localStorage view; `other(key, rec)` is what another tab saves. */
function tab(fn) {
  const saved = { window: globalThis.window, localStorage: globalThis.localStorage };
  let raw = '{}';
  let onStorage;
  globalThis.localStorage = { getItem: () => raw, setItem: (_k, v) => { raw = v; } };
  globalThis.window = { addEventListener: (_type, cb) => { onStorage = cb; } };
  const other = (key, rec) => { raw = JSON.stringify({ ...JSON.parse(raw), [key]: rec }); onStorage({ key: 'd' }); };
  try { fn(other); } finally { Object.assign(globalThis, saved); }
}

test('drafts: another tab says which drafts it changed, and an upload under way here is kept', () => tab((other) => {
  const seen = [];
  const drafts = new Drafts('d', { onExternalChange: (keys) => seen.push([...keys]) });
  const busy = { key: 1, status: 'uploading', name: 'big.zip' };
  drafts.set('c:a', 'mine', { attachments: [busy], askMode: 'add' });
  other('c:b', { text: 'typed in b', at: 1 });
  assert.deepEqual(seen, [['c:b']], 'the draft shown here is not reported');
  other('c:a', { text: 'changed there', attachments: [{ id: 'f1', name: 'x.txt' }], at: 2 });
  const d = drafts.get('c:a');
  assert.equal(d.text, 'changed there');
  assert.deepEqual(d.attachments.map((a) => a.name), ['x.txt', 'big.zip']);
}));

test('a text that comes back is put in front of what was typed since', () => {
  assert.equal(joinTexts('first', 'second'), 'first\n\nsecond');
  assert.equal(joinTexts('first', '  '), 'first');
  assert.equal(joinTexts('first', undefined), 'first');
});

test('drafts: what comes back joins a draft that was written since, no file twice, mode kept', () => tab(() => {
  const drafts = new Drafts('d');
  const f = (id) => ({ id, name: `${id}.txt`, status: 'ready' });
  drafts.set('c:a', '后写的', { attachments: [f('f2'), f('f1')], askMode: 'ask' });
  drafts.giveBack('c:a', '先写的', [f('f1')]);
  const d = drafts.get('c:a');
  assert.equal(d.text, '先写的\n\n后写的');
  assert.deepEqual(d.attachments.map((a) => a.id), ['f1', 'f2']);
  assert.equal(d.askMode, 'ask');
  drafts.giveBack('c:b', '只有文字');
  assert.deepEqual(new Drafts('d').get('c:b'), { text: '只有文字' });
}));

test('redraw: nodes that stay are never taken out of the page', () => {
  const log = [];
  const parent = {
    childNodes: [],
    insertBefore(n, ref) { log.push(`in ${n.name}`); this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, n); },
  };
  const node = (name) => ({ name, remove() { log.push(`out ${name}`); parent.childNodes.splice(parent.childNodes.indexOf(this), 1); } });
  const [h1, body, foot, h2] = ['h1', 'body', 'foot', 'h2'].map(node);
  setChildren(parent, [h1, body, foot]);
  log.length = 0;
  setChildren(parent, [h2, body]);
  assert.deepEqual(parent.childNodes.map((n) => n.name), ['h2', 'body']);
  assert.ok(!log.some((l) => l.endsWith('body')), log.join());
});

test('redraw: a group of steps is rebuilt only when one of them changed', () => {
  const cache = new Map();
  let built = 0;
  const get = (tools, running = true) => keepBlock(cache, tools, running, () => ({ n: (built += 1) }));
  const step = { id: 't1', state: 'running', summary: 'npm test' };
  assert.equal(get([step]), get([{ ...step }]));
  get([{ ...step, state: 'done' }]);
  get([{ ...step, state: 'done', output: 'ok' }]);
  assert.equal(built, 3);
});

test('the class of the code column in the reader is not styled as the source picker', async () => {
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.equal((css.match(/^\.fp-src \{/gm) || []).length, 1);
});
