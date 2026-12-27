import test from 'node:test';
import assert from 'node:assert/strict';
import { Drafts } from '../public/drafts.js';
import { storage } from './browser-storage.js';

const node = () => ({
  dataset: {}, style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, append() {}, replaceChildren() {}, addEventListener() {}, focus() {}, querySelector: () => null,
});
let onStorage = () => {};
globalThis.window = globalThis;
globalThis.addEventListener = (type, fn) => { if (type === 'storage') onStorage = fn; };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage = storage();
globalThis.document = { documentElement: { dataset: {} }, body: node(), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: node, createElementNS: node, addEventListener() {} };
/** Uploads end when the test says so, in any order. */
const sent = new Map();
globalThis.XMLHttpRequest = class {
  upload = {};
  headers = {};
  open() {}
  abort() { this.aborted = true; }
  setRequestHeader(k, v) { this.headers[k] = v; }
  send() { sent.set(decodeURIComponent(this.headers['X-File-Name']), this); }
  arrive(id) { Object.assign(this, { status: 201, responseText: JSON.stringify({ attachment: { id, image: false } }) }); this.onload(); }
};
const { createAttachments } = await import('../public/attachments.js');
const settle = () => new Promise((r) => { setTimeout(r, 5); });

/** The composer of app.js, reduced to showing one draft at a time. */
function page() {
  localStorage.clear();
  sent.clear();
  const drafts = new Drafts('d');
  const state = { attachments: [] };
  let key = 'c:a';
  let text = '';
  const save = () => drafts.set(key, text, state.attachments.length ? { attachments: state.attachments, askMode: 'add' } : null);
  const files = createAttachments({
    state, list: node(), input: node(), api: async () => ({}), toast() {}, loggedOut() {}, changed: save, parked: (a) => drafts.uploadReady(a),
    kept: (a) => state.attachments.includes(a) || drafts.allExtras().some((d) => d.attachments?.includes(a)),
  });
  return {
    state, drafts, type(t) { text = t; save(); },
    async add(...names) { files.add(names.map((name) => new File(['x'], name, { type: 'text/plain' }))); await settle(); },
    show(k) { save(); key = k; const d = drafts.get(k); text = d?.text || ''; state.attachments = d?.attachments || []; files.render(); return d; },
    /** What a reload of the page finds. */
    stored: (k) => new Drafts('d').get(k),
  };
}
const names = (d) => (d?.attachments || []).map((a) => a.name);

test('several uploads end out of order while another chat is shown: all are kept, in their order', async () => {
  const p = page();
  p.type('看这三个');
  await p.add('1.txt', '2.txt', '3.txt');
  p.show('c:b');
  p.type('乙的草稿');
  for (const n of [3, 1, 2]) { sent.get(`${n}.txt`).arrive(`f${n}`); await settle(); }
  assert.deepEqual(names(p.stored('c:a')), ['1.txt', '2.txt', '3.txt'], 'after a reload');
  assert.equal(p.stored('c:a').text, '看这三个');
  assert.equal(p.stored('c:b').text, '乙的草稿');
  assert.deepEqual(names(p.stored('c:b')), []);
  assert.deepEqual(p.show('c:a').attachments.map((a) => [a.id, a.status]), [['f1', 'ready'], ['f2', 'ready'], ['f3', 'ready']]);
});

test('a file that arrived while parked survives the other tab changing that draft', async () => {
  const p = page();
  p.type('甲');
  await p.add('1.txt');
  p.show('c:b');
  sent.get('1.txt').arrive('f1');
  await settle();
  const rec = JSON.parse(localStorage.getItem('d/c:a'));
  rec.text = '甲，另一页补了一句';
  localStorage.setItem('d/c:a', JSON.stringify(rec));
  onStorage({ key: 'd/c:a' });
  const d = p.show('c:a');
  assert.equal(d.text, '甲，另一页补了一句');
  assert.deepEqual(names(d), ['1.txt']);
});

test('removed or thrown away before it arrives: it does not come back', async () => {
  const p = page();
  await p.add('1.txt', '2.txt');
  p.show('c:b');
  p.drafts.get('c:a').attachments.splice(0, 1); // taken out of the draft
  sent.get('1.txt').arrive('f1');
  sent.get('2.txt').arrive('f2');
  await settle();
  assert.deepEqual(names(p.stored('c:a')), ['2.txt']);
  await p.add('3.txt');
  p.show('c:a');
  p.drafts.delete('c:b'); // that chat was deleted
  sent.get('3.txt').arrive('f3');
  await settle();
  assert.equal(p.stored('c:b'), null);
});

test('back in its chat before it arrives: saved from there, once', async () => {
  const p = page();
  await p.add('1.txt');
  p.show('c:b');
  p.show('c:a');
  sent.get('1.txt').arrive('f1');
  await settle();
  assert.deepEqual(p.state.attachments.map((a) => a.status), ['ready']);
  assert.deepEqual(names(p.stored('c:a')), ['1.txt']);
});

test('a file in the next draft finishes uploading after the conversation gets its id', async () => {
  const p = page();
  p.show('pending:initial');
  p.type('next');
  await p.add('next.txt');
  p.show('new:');
  p.type('different draft');
  p.drafts.move('pending:initial', 'c:created');
  sent.get('next.txt').arrive('f9');
  await settle();
  assert.deepEqual(names(p.stored('c:created')), ['next.txt']);
  assert.equal(p.stored('c:created').text, 'next');
  assert.equal(p.stored('new:').text, 'different draft');
  assert.equal(p.stored('pending:initial'), null);
});
