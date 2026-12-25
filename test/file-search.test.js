// The file panel's search: results belong to the folder shown and to the words typed last.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument, pending, tick } from './fake-dom.js';

const ids = { input: 'input', modeBtn: 'button', results: 'div', tree: 'div' };
fakeDocument();
const { initFileSearch } = await import('../public/file-search.js');

function setup() {
  const ui = fakeDocument(ids);
  const st = { key: 'a', remote: null, view: null };
  const calls = [];
  const opened = [];
  const panel = { open: true };
  const search = initFileSearch(ui, {
    api: (url, { signal }) => { const p = pending(); calls.push({ url, signal, ...p }); return p.promise; },
    getState: () => st, isOpen: () => panel.open, openHit: (...a) => opened.push(a),
  });
  const type = (text) => { ui.input.value = text; ui.input.fire('input'); };
  const shown = () => ui.results.querySelectorAll('.fp-hit-path').map((n) => n.textContent);
  return { ui, st, calls, opened, panel, search, type, shown };
}
const settle = () => new Promise((r) => { setTimeout(r, 220); });
const found = (...paths) => ({ items: paths.map((p) => { const [path, line] = p.split(':'); return line ? { path, line: Number(line), text: 'x' } : { path }; }) });

test('words changed quickly: one request, and an answer to older words is dropped', async () => {
  const t = setup();
  t.type('al'); t.type('alp'); t.type('alpha');
  await settle();
  assert.equal(t.calls.length, 1);
  assert.match(t.calls[0].url, /projects\/a\/search\?mode=files&q=alpha/);
  t.type('beta');
  assert.ok(t.calls[0].signal.aborted, 'the server need not go on');
  await settle();
  t.calls[1].resolve(found('beta.md'));
  await tick();
  t.calls[0].resolve(found('alpha.md'));
  await tick();
  assert.deepEqual(t.shown(), ['beta.md']);
});

test('an answer that arrives after the words were cleared does not hide the tree', async () => {
  const t = setup();
  t.type('alpha');
  await settle();
  t.type('');
  assert.ok(t.ui.results.hidden && !t.ui.tree.hidden);
  t.calls[0].resolve(found('alpha.md'));
  await tick();
  assert.ok(t.ui.results.hidden && !t.ui.tree.hidden);
  assert.deepEqual(t.shown(), []);
});

test('another project: the old results go at once and the same words are searched there', async () => {
  const t = setup();
  t.type('alpha');
  await settle();
  t.calls[0].resolve(found('only-in-a.md'));
  await tick();
  assert.deepEqual(t.shown(), ['only-in-a.md']);
  t.type('alpha2');
  await settle();
  t.st.key = 'b';
  t.search.reset();
  assert.deepEqual(t.shown(), []);
  assert.match(t.calls[2].url, /projects\/b\/search\?mode=files&q=alpha2/);
  t.calls[1].resolve(found('late-from-a.md'));
  t.calls[2].resolve(found('in-b.md'));
  await tick();
  assert.deepEqual(t.shown(), ['in-b.md']);
});

test('while the panel is closed the new project is not searched; opening it does', () => {
  const t = setup();
  t.type('alpha');
  t.panel.open = false;
  t.st.key = 'b';
  t.search.reset();
  assert.equal(t.calls.length, 0);
  t.panel.open = true;
  t.search.sync();
  assert.equal(t.calls.length, 1);
  assert.match(t.calls[0].url, /projects\/b\//);
});

test('a source without full-text search says so, whatever arrives from the one before', async () => {
  const t = setup();
  t.type('alpha');
  await settle();
  t.st.remote = { machineId: 'm', root: '/x' };
  t.search.reset();
  t.calls[0].resolve(found('alpha.md'));
  await tick();
  assert.equal(t.calls.length, 1);
  assert.deepEqual(t.shown(), []);
  assert.match(t.ui.results.textContent, /暂不支持/);
});

test('a content hit opens at its line; coming back restores the results and their position', async () => {
  const t = setup();
  await t.ui.modeBtn.click();
  t.type('needle');
  await settle();
  assert.match(t.calls[0].url, /mode=grep/);
  t.calls[0].resolve(found('a.md:3', 'b.md:40'));
  await tick();
  t.ui.results.scrollTop = 120;
  const second = t.ui.results.querySelectorAll('.fp-search-hit')[1];
  await second.click();
  assert.deepEqual(t.opened, [['b.md', 40]]);
  t.st.view = {};
  t.search.sync();
  assert.ok(t.ui.results.hidden && t.ui.tree.hidden);
  t.ui.results.scrollTop = 0; // what a hidden box may come back with
  t.st.view = null;
  t.search.sync();
  assert.ok(!t.ui.results.hidden);
  assert.equal(t.ui.results.scrollTop, 120);
  assert.equal(document.activeElement, second);
  assert.equal(t.calls.length, 1, 'nothing is searched again');
});
