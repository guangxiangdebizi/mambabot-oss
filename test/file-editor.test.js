// The inline editor of the file panel: a save counts for the text that was sent, nothing more.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument, pending, tick } from './fake-dom.js';

const ui = fakeDocument({ 'fp-editor': 'div', 'fp-body': 'div' });
const { closeFileEditor, initFileEditor, isEditingFile, leaveFileEditor, openFileEditor } = await import('../public/file-editor.js');

const area = () => ui['fp-editor'].querySelector('.fe-textarea');
const status = () => ui['fp-editor'].querySelector('.fe-status').textContent;
const saveBtn = () => ui['fp-editor'].querySelector('.btn-primary');
const type = (text) => { area().value = text; area().fire('input'); };
const ctrlS = () => area().fire('keydown', { ctrlKey: true, key: 's' });

/** Opens `a.md`; every request waits in `calls` until the test answers it. */
function setup() {
  closeFileEditor();
  const calls = [];
  const log = { toasts: [], reloads: 0, refreshes: 0 };
  initFileEditor({
    api: (url, opts) => { const p = pending(); calls.push({ url, ...opts, ...p }); return p.promise; },
    toast: (t) => log.toasts.push(t), confirm: async () => false, getState: () => ({ key: 'p' }),
    reloadCurrentFile: async () => { log.reloads += 1; }, refreshCurrentFile: async () => { log.refreshes += 1; },
  });
  openFileEditor({ key: 'p', path: 'a.md', text: 'one', mtimeMs: 10, size: 3 });
  return { calls, log };
}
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
