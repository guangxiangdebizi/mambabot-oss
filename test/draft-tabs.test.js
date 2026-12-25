import test from 'node:test';
import assert from 'node:assert/strict';
import { createDraftTabs, setAside } from '../public/draft-tabs.js';

class Node {
  constructor(tag, page) { Object.assign(this, { tag, page, kids: [], dataset: {}, on: {}, className: '', textContent: '', value: '', attrs: {} }); }
  append(...n) { this.kids.push(...n); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(type, fn) { this.on[type] = fn; }
  dispatchEvent(e) { this.on[e.type]?.(e); }
  before(n) { shown = n; }
  remove() { if (shown === this) shown = null; }
  focus() {}
  all() { return [this, ...this.kids.flatMap((k) => k.all())]; }
}
let shown = null;
globalThis.document = { createElement: (tag) => new Node(tag) };
const file = (id) => ({ id, name: `${id}.txt`, status: 'ready' });

/** One tab on draft c:a; `other(text, files)` is what the other tab saves. */
function tab(text = '', files = []) {
  shown = null;
  const st = { key: 'c:a', files, saved: { 'c:a': { text, files } } };
  const input = new Node('textarea');
  const load = () => { const d = st.saved[st.key] || { text: '', files: [] }; input.value = d.text; st.files = d.files; tabs.settled(); };
  const tabs = createDraftTabs({
    input, composer: new Node('form'), key: () => st.key, files: () => st.files, stored: (k) => st.saved[k] || { text: '', files: [] },
    load, attach: (f) => { if (st.files.length < 8) st.files = [...st.files, f]; },
  });
  load();
  return {
    st, input, tabs, load,
    save() { st.saved[st.key] = { text: input.value, files: st.files }; tabs.settled(); },
    other(t, f = [], key = 'c:a') { st.saved[key] = { text: t, files: f }; tabs.changed(new Set([key])); },
    copies: () => (shown ? shown.all().filter((n) => n.tag === 'textarea').map((n) => n.value) : []),
    said: () => (shown ? shown.all().map((n) => n.textContent).join(' ') : ''),
    press(label) { shown.all().find((n) => n.tag === 'button' && n.textContent === label).on.click(); },
  };
}

test('nothing unsaved here: the other version is shown, with no extra control', () => {
  const t = tab('旧的');
  t.other('新的', [file('f1')]);
  assert.equal(t.input.value, '新的');
  assert.deepEqual(t.st.files.map((f) => f.id), ['f1']);
  assert.equal(shown, null);
});

test('typing here: the text stays, the other version is there to read, once and read-only', () => {
  const t = tab('旧的');
  t.input.value = '旧的，我正在写';
  t.other('旧的，那边');
  t.other('旧的，那边也在写');
  assert.equal(t.input.value, '旧的，我正在写');
  assert.deepEqual(t.copies(), ['旧的，那边也在写'], 'the newest of what is being written there, not every step');
  assert.ok(shown.all().find((n) => n.tag === 'textarea').readOnly);
  t.save();
  t.input.value += '，还在写';
  t.other('后来又一份');
  assert.deepEqual(t.copies(), ['旧的，那边也在写', '后来又一份'], 'what this tab has overwritten is kept as well');
  t.press('丢弃');
  t.press('丢弃');
  assert.equal(shown, null);
});

test('sent from here: what the other tab writes next is shown as ever', () => {
  const t = tab('要发的');
  t.input.value = '';
  t.other('下一条');
  assert.equal(t.input.value, '下一条');
  assert.equal(shown, null);
});

test('files: mine stay, theirs are named and can be taken along with the text', () => {
  const t = tab('旧的', [file('f1')]);
  t.input.value = '我写的';
  t.other('那边写的', [file('f1'), file('f2')]);
  assert.deepEqual(t.st.files.map((f) => f.id), ['f1']);
  assert.match(t.said(), /附件：f2\.txt/);
  assert.doesNotMatch(t.said(), /f1\.txt/, 'only what is not here already');
  t.press('加到输入框');
  assert.equal(t.input.value, '我写的\n\n那边写的');
  assert.deepEqual(t.st.files.map((f) => f.id), ['f1', 'f2']);
  assert.equal(shown, null);
});

test('files alone count too, and those that do not fit in stay to be taken later', () => {
  const t = tab('旧的', Array.from({ length: 7 }, (_, i) => file(`m${i}`)));
  t.input.value = '旧的加几个字';
  t.other('旧的', [file('x1'), file('x2')]);
  assert.deepEqual(t.copies(), [], 'their text is all in mine');
  t.press('加到输入框');
  assert.equal(t.st.files.length, 8);
  assert.match(t.said(), /附件：x2\.txt/);
});

test('the other tab sent or cleared it: my text stays and there is nothing to take', () => {
  const t = tab('旧的', [file('f1')]);
  t.input.value = '我还在写';
  t.other('那边正在写');
  assert.equal(t.copies().length, 1);
  t.other('');
  assert.equal(t.input.value, '我还在写');
  assert.deepEqual(t.st.files.map((f) => f.id), ['f1']);
  assert.equal(shown, null, 'they threw it away themselves');
});

test('an input method at work is never written over, saved or not', () => {
  const t = tab('旧的');
  t.input.on.compositionstart();
  t.other('那边的');
  assert.equal(t.input.value, '旧的', 'the composition would break off');
  t.input.value = '旧的ni';
  t.save();
  t.other('那边又一份');
  assert.equal(t.input.value, '旧的ni');
  t.input.value = '旧的你';
  t.input.on.compositionend();
  assert.equal(t.input.value, '旧的你');
  assert.deepEqual(t.copies(), ['那边的', '那边又一份']);

  const idle = tab('旧的');
  idle.input.on.compositionstart();
  idle.other('那边的');
  idle.input.on.compositionend(); // cancelled
  assert.equal(idle.input.value, '那边的', 'nothing came of it: shown as usual');
  assert.equal(shown, null);
});

test('a copy stays with its chat, and goes when signing out', () => {
  const t = tab('旧的');
  t.input.value = '我写的';
  t.other('那边的');
  t.save();
  t.st.key = 'c:b';
  t.load();
  assert.equal(shown, null);
  t.other('别的对话里的', [], 'c:a'); // not shown: nothing to do here
  assert.equal(shown, null);
  t.st.key = 'c:a';
  t.load();
  assert.deepEqual(t.copies(), ['那边的']);
  t.tabs.forget();
  assert.equal(shown, null);
});

test('setAside: only what would be lost', () => {
  assert.equal(setAside({ text: 'a b', files: [] }, { text: 'a b', files: [] }), null);
  assert.equal(setAside({ text: 'a b c', files: [file('1')] }, { text: ' a b ', files: [file('1')] }), null);
  assert.equal(setAside({ text: 'x', files: [] }, null), null);
  assert.deepEqual(setAside({ text: 'x', files: [] }, { text: 'y', files: [] }), { text: 'y', files: [] });
});
