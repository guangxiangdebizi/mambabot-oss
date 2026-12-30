// The inline editor of the file panel: a save counts for the text that was sent, nothing more.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument, pending, tick } from './fake-dom.js';

const ui = fakeDocument({ 'fp-editor': 'div', 'fp-body': 'div' });
/** The browser's storage, and what it calls when the page is about to go. */
function storage() {
  const kept = new Map();
  return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k), key: (i) => [...kept.keys()][i] ?? null, get length() { return kept.size; } };
}
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
const leaving = new Set();
globalThis.addEventListener = (type, fn) => { if (type === 'beforeunload') leaving.add(fn); };
globalThis.removeEventListener = (type, fn) => { leaving.delete(fn); };
const { interruptedEdit, keptEdits } = await import('../public/edit-keep.js');
const { closeFileEditor, initFileEditor, isEditingFile, leaveFileEditor, openFileEditor } = await import('../public/file-editor.js');

const area = () => ui['fp-editor'].querySelector('.fe-textarea');
const status = () => ui['fp-editor'].querySelector('.fe-status').textContent;
const saveBtn = () => ui['fp-editor'].querySelector('.btn-primary');
const type = (text) => { area().value = text; area().fire('input'); };
const note = () => ui['fp-editor'].querySelector('.fe-note');
/** Whether the browser would ask before the page is left. */
const asks = () => [...leaving].some((fn) => { const e = { preventDefault() { e.stop = true; } }; fn(e); return e.stop; });
const ctrlS = () => area().fire('keydown', { ctrlKey: true, key: 's' });

/** Opens `a.md`; every request waits in `calls` until the test answers it. */
function setup({ name = '', agree = false, file = {} } = {}) {
  closeFileEditor();
  globalThis.localStorage = storage();
  const calls = [];
  const log = { toasts: [], reloads: 0, refreshes: 0, opened: [], asked: [] };
  initFileEditor({
    api: (url, opts) => { const p = pending(); calls.push({ url, ...opts, ...p }); return p.promise; },
    toast: (t) => log.toasts.push(t), confirm: async () => agree, getState: () => ({ key: 'p' }),
    reloadCurrentFile: async () => { log.reloads += 1; }, refreshCurrentFile: async () => { log.refreshes += 1; },
    askName: async (...args) => { log.asked.push(args); return typeof name === 'function' ? name(args[2]) : name; }, openAt: (at, path) => log.opened.push([at.key, path]),
  });
  openFileEditor({ ...FILE, ...file });
  return { calls, log };
}
const FILE = { key: 'p', path: 'a.md', text: 'one', mtimeMs: 10, size: 3 };
const conflict = (gone) => Object.assign(new Error('没有保存'), { status: 409, data: gone ? { gone: true } : {} });
const saved = (mtimeMs, size) => ({ file: { mtimeMs, size } });

test('text typed while a save is under way stays in the editor, unsaved', async () => {
  const { calls, log } = setup();
  type('one two');
  saveBtn().click();
  type('one two three');
  calls[0].resolve(saved(20, 7));
  await tick();
  assert.ok(isEditingFile(), 'the editor stays open');
  assert.equal(area().value, 'one two three');
  assert.match(status(), /还没保存/);
  assert.equal(log.reloads, 0);
  assert.equal(await leaveFileEditor(), false, 'leaving still asks');
  saveBtn().click();
  assert.deepEqual([calls[1].body.content, calls[1].body.expectedMtimeMs, calls[1].body.expectedSize], ['one two three', 20, 7], 'checked against the file the first save left');
  calls[1].resolve(saved(30, 13));
  await tick();
  assert.ok(!isEditingFile() && log.reloads === 1, 'nothing newer: the editor closes');
});

test('going back to the text that was sent counts as saved', async () => {
  const { calls } = setup();
  type('two');
  saveBtn().click();
  type('two!');
  type('two');
  calls[0].resolve(saved(20, 3));
  await tick();
  assert.ok(!isEditingFile());
});

test('编辑 tapped again only focuses the open editor', () => {
  setup();
  type('mine');
  document.activeElement = null;
  openFileEditor({ key: 'p', path: 'a.md', text: 'one', mtimeMs: 10, size: 3 });
  assert.equal(area().value, 'mine');
  assert.equal(document.activeElement, area());
});

test('one save at a time, from the button and Ctrl+S alike', async () => {
  const { calls } = setup();
  type('two');
  ctrlS();
  ctrlS();
  saveBtn().click();
  assert.equal(calls.length, 1);
  calls[0].reject(Object.assign(new Error('服务器出错'), { status: 500 }));
  await tick();
  assert.equal(area().value, 'two');
  ctrlS();
  assert.equal(calls.length, 2, 'a failed save can be tried again');
});

test('the answer to an editor that was left does not touch the one opened after it', async () => {
  for (const answer of [(c) => c.resolve(saved(20, 3)), (c) => c.reject(Object.assign(new Error('x'), { status: 409 }))]) {
    const { calls, log } = setup();
    type('two');
    saveBtn().click();
    closeFileEditor();
    openFileEditor({ key: 'q', path: 'b.md', text: 'other', mtimeMs: 5, size: 5 });
    type('other, edited');
    answer(calls[0]);
    await tick();
    assert.equal(area().value, 'other, edited');
    assert.equal(status(), '有未保存修改 ●');
    assert.deepEqual([log.toasts, log.reloads, log.refreshes], [[], 0, 0]);
    saveBtn().click();
    assert.match(calls[1].url, /projects\/q\/fs\/file/);
    assert.equal(calls[1].body.expectedMtimeMs, 5);
  }
});

test('a file read again after its editor was left shows what the late save wrote', async () => {
  const { calls, log } = setup();
  type('two');
  saveBtn().click();
  closeFileEditor();
  calls[0].resolve(saved(20, 3));
  await tick();
  assert.equal(log.refreshes, 1);
});

test('changed elsewhere (409): the text stays, and so does the version it is checked against', async () => {
  const { calls, log } = setup();
  type('mine');
  saveBtn().click();
  calls[0].reject(Object.assign(new Error('文件刚被 AI 或其他进程修改'), { status: 409 }));
  await tick();
  assert.equal(area().value, 'mine');
  assert.equal(status(), '文件已在别处修改，未保存');
  assert.equal(log.reloads, 0);
  assert.ok(!saveBtn().disabled);
  saveBtn().click();
  assert.equal(calls[1].body.expectedMtimeMs, 10, 'still refused: nothing there is overwritten');
});

test('a Windows file is not changed by being opened, nor by typing something and taking it back', () => {
  setup({ file: { text: 'one\r\ntwo\r\n', format: { encoding: 'gb18030', bom: false, end: 'CRLF' } } });
  assert.equal(ui['fp-editor'].querySelector('.fe-format').textContent, 'GBK · CRLF');
  type('one\ntwo!\n');
  assert.ok(asks());
  type('one\ntwo\n');
  assert.equal(status(), '已同步');
  assert.ok(!asks());
});

test('leaving the page is questioned exactly while something would be lost', async () => {
  const { calls } = setup({ agree: true });
  assert.ok(!asks());
  type('two');
  assert.ok(asks());
  saveBtn().click();
  assert.ok(asks(), 'not answered yet');
  calls[0].resolve(saved(20, 3));
  await tick();
  assert.ok(!asks());
  setup({ agree: true });
  type('two');
  assert.equal(await leaveFileEditor(), true, 'given up');
  assert.ok(!asks());
  assert.equal(keptEdits().length, 0);
});

test('changed or moved elsewhere: the text can go to a place of its own, and only there', async () => {
  for (const gone of [false, true]) {
    const { calls, log } = setup({ name: (offered) => offered });
    type('mine');
    saveBtn().click();
    calls[0].reject(conflict(gone));
    await tick();
    assert.match(note().textContent, gone ? /没有重新创建/ : /没有覆盖它/);
    note().querySelector('button').click();
    await tick();
    const { path, content, createOnly, expectedMtimeMs } = calls[1].body;
    assert.deepEqual([path, content, createOnly, expectedMtimeMs], [gone ? 'a.md' : 'a-副本.md', 'mine', true, undefined]);
    calls[1].resolve({ file: {} });
    await tick();
    assert.ok(!isEditingFile() && !asks());
    assert.deepEqual(log.opened, [['p', path]]);
    assert.equal(keptEdits().length, 0);
  }
});

test('a copy that finds its place taken, or text typed meanwhile, leaves the editor open', async () => {
  const { calls, log } = setup({ name: 'b.md' });
  type('mine');
  saveBtn().click();
  calls[0].reject(conflict(true));
  await tick();
  const copy = () => note().querySelector('button').click();
  copy();
  await tick();
  calls[1].reject(Object.assign(new Error('文件已存在'), { status: 409 }));
  await tick();
  assert.ok(isEditingFile() && log.toasts.at(-1) === '文件已存在');
  copy();
  await tick();
  type('mine, more');
  calls[2].resolve({ file: {} });
  await tick();
  assert.ok(isEditingFile() && asks());
  assert.match(note().textContent, /b\.md.*还没保存/);
});

test('an edit outlives the page: found again with the version it was made from, and given up only when told to', async () => {
  setup();
  type('one, edited');
  closeFileEditor(); // the page is gone
  assert.deepEqual([interruptedEdit().mine, interruptedEdit().edit.text], [true, 'one, edited']);
  sessionStorage.removeItem('aw.editing');
  assert.equal(interruptedEdit().mine, false, 'another start only offers it');
  // The file has changed in between: the edit is there, and saving it is checked against what it was made from.
  openFileEditor({ ...FILE, text: 'one, by the AI', mtimeMs: 50, size: 14 });
  assert.equal(area().value, 'one, edited');
  assert.match(note().textContent, /找回了/);
  assert.ok(asks());
  note().querySelector('button').click();
  assert.equal(area().value, 'one, by the AI');
  assert.ok(!asks() && note().hidden);
  assert.equal(keptEdits().length, 0);
  // Not there any more: the edit is all there is.
  type('mine');
  closeFileEditor();
  openFileEditor({ ...FILE, text: null, mtimeMs: null, size: null });
  assert.equal(area().value, 'mine');
  assert.ok(asks());
  closeFileEditor();
});

test('a second independent editor cannot remove a closed tab’s work', async () => {
  const { keepEdit } = await import('../public/edit-keep.js');
  const { calls } = setup();
  keepEdit({ ...FILE, text: 'first tab' });
  type('second tab');
  assert.ok(asks());
  saveBtn().click();
  calls[0].resolve(saved(20, 10));
  await tick();
  assert.deepEqual(keptEdits().map(e => e.text), ['first tab']);
});

test('a storage failure never evicts an unrelated unsaved file', async () => {
  const { keepEdit } = await import('../public/edit-keep.js');
  setup();
  keepEdit({ ...FILE, path: 'other.md', text: 'unrelated' });
  const set = localStorage.setItem;
  localStorage.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
  try {
    type('new words');
    assert.ok(asks());
    assert.deepEqual(keptEdits().map(e => e.text), ['unrelated']);
  } finally { localStorage.setItem = set; }
});
