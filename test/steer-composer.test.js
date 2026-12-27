import test from 'node:test';
import assert from 'node:assert/strict';

// The page's modules look at these when they are loaded.
const node = () => ({
  dataset: {}, hidden: false, disabled: false, title: '', textContent: '', kids: [], attrs: {}, classList: { add() {}, remove() {}, toggle() {} },
  setAttribute(k, v) { this.attrs[k] = v; }, append(...n) { this.kids.push(...n); }, replaceChildren(...n) { this.kids = n; }, addEventListener() {}, focus() {},
});
globalThis.window = globalThis;
globalThis.addEventListener ??= () => {};
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
globalThis.document = { documentElement: { dataset: {} }, body: node(), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: node, createElementNS: node, addEventListener() {} };
const { attachmentBlock } = await import('../public/attachments.js');
const { createSteerController, syncStopButton } = await import('../public/steer.js');
const { initTranslate } = await import('../public/translate.js');
initTranslate({ chatKey: () => 'c:a' });

const file = (n, status = 'ready') => ({ key: n, id: `f${n}`, name: `${n}.txt`, status });

/** The composer of chat `a` while a reply runs, with `answer` deciding what the server says. */
function page({ text = '', files = [], answer = async () => ({ steered: false }) } = {}) {
  const calls = [];
  const kept = [];
  const said = [];
  const state = { conv: { id: 'a', messages: [] }, attachments: files, askMode: 'add' };
  const ui = { input: { value: text, focus() {} }, composerError: node(), stop: node() };
  const ctrl = createSteerController({
    state, ui, localId: () => 'local', runMessage: () => null, selBody: () => ({}), afterStart() {}, closeStream() {}, reloadCurrent: async () => {},
    api: async (path, opts) => { calls.push([path, opts?.body, opts?.method]); return answer(path, opts, state); },
    toast: (t) => said.push(t), setError: (n, t) => { n.textContent = t; },
    restoreComposer: (t, f) => { ui.input.value = [t, ui.input.value].filter(Boolean).join('\n\n'); state.attachments = [...f, ...state.attachments]; },
    stashDraft: (conv, t, f = []) => kept.push([conv.id, t, f.map((x) => x.id)]),
    renderAttachments() {}, autosize() {}, updateChrome() {}, drafts: { delete() {} }, draftKey: (c) => `c:${c.id}`,
  });
  return { state, ui, ctrl, calls, kept, said };
}
const goTo = (state, ui, id, text = '') => { state.conv = { id, messages: [] }; ui.input.value = text; state.attachments = []; };

test('one check for every way of sending: a failed file or one on its way', () => {
  assert.equal(attachmentBlock([]), '');
  assert.equal(attachmentBlock([file(1)]), '');
  assert.match(attachmentBlock([file(1), file(2, 'uploading')]), /还在上传/);
  assert.match(attachmentBlock([file(1), file(2, 'uploading'), file(3, 'error')]), /上传失败/, 'the one that needs a hand comes first');
});

test('打断并发送 with a failed file among good ones sends nothing and keeps everything', async () => {
  for (const bad of ['error', 'uploading']) {
    const files = [file(1), file(2, bad)];
    const p = page({ text: '看附件', files });
    await p.ctrl.steerNow({ includeComposer: true }); // ⌘/Ctrl+Enter
    await p.ctrl.steerFromButton();
    assert.deepEqual(p.calls, [], bad);
    assert.equal(p.ui.input.value, '看附件');
    assert.equal(p.state.attachments, files);
    assert.equal(p.ui.composerError.textContent, attachmentBlock(files));
  }
});

test('good files go along, and a failed one holds up neither 停止 nor what is queued already', async () => {
  const good = page({ text: '看附件', files: [file(1), file(2)] });
  await good.ctrl.steerFromButton();
  assert.deepEqual(good.calls[0][1].attachments, ['f1', 'f2']);

  const p = page({ files: [file(2, 'error')] });
  await p.ctrl.steerFromButton(); // 立即发送: no draft but the failed file
  await p.ctrl.steerNow({ includeComposer: false });
  await p.ctrl.stopOnly();
  assert.deepEqual(p.calls.map(([path]) => path.split('/').at(-1)), ['steer', 'steer', 'stop']);
  assert.equal(p.calls[0][1].attachments, undefined);
  assert.equal(p.state.attachments.length, 1, 'the failed file stays, to be tried again or removed');
});

test('the button says so too: off for the draft, on for the queue; 停止 is not touched', () => {
  const look = (over) => { const [stop, steer] = [node(), node()]; syncStopButton(stop, steer, { live: true, stopping: false, steerMode: true, queuedCount: 1, ...over }); return { stop, steer }; };
  const blocked = attachmentBlock([file(1, 'error')]);
  assert.equal(look({ hasDraft: true, blocked }).steer.disabled, true);
  assert.equal(look({ hasDraft: true, blocked }).steer.title, blocked);
  assert.equal(look({ hasDraft: true, blocked }).stop.disabled, false);
  assert.equal(look({ hasDraft: false, blocked }).steer.disabled, false);
  assert.equal(look({ hasDraft: true, blocked: '' }).steer.disabled, false);
});

/* ---------- what comes back goes to the chat it came from ---------- */

const down = Object.assign(new Error('服务器出错'), { status: 500 });

test('stop and interrupt address the visible reply, never a historical retry button', async () => {
  const p = page({ text: '改变方向' });
  p.state.run = { messageId: 'answer' };
  await p.ctrl.steerNow({ replyId: 'older' });
  assert.equal(p.calls.length, 0);
  assert.equal(p.ui.input.value, '改变方向');
  await p.ctrl.steerFromButton();
  await p.ctrl.stopOnly();
  assert.deepEqual(p.calls.map(([, body]) => body.replyId), ['answer', 'answer']);
});

test('打断并发送 fails after the chat was switched: text and files go back to their own chat', async () => {
  const p = page({ text: '写给甲', files: [file(1)], answer: async () => { goTo(p.state, p.ui, 'b', '乙的草稿'); throw down; } });
  await p.ctrl.steerNow({ includeComposer: true });
  assert.deepEqual(p.kept, [['a', '写给甲', ['f1']]]);
  assert.equal(p.ui.input.value, '乙的草稿');
  assert.deepEqual(p.state.attachments, []);
  assert.equal(p.ui.composerError.textContent, '', 'no error under another chat’s composer');
  assert.match(p.said[0], /放回原对话/);
});

test('it fails in the same chat: in front of what was typed since, with the reason', async () => {
  const p = page({ text: '第一句', files: [file(1)], answer: async () => { p.ui.input.value = '后写的'; throw down; } });
  await p.ctrl.steerNow({ includeComposer: true });
  assert.equal(p.ui.input.value, '第一句\n\n后写的');
  assert.deepEqual(p.state.attachments.map((a) => a.id), ['f1']);
  assert.equal(p.ui.composerError.textContent, '服务器出错');
  assert.deepEqual(p.kept, []);
});

test('a follow-up withdrawn while the chat is switched comes back there, files and all, as it was written', async () => {
  const followup = { id: 'q1', text: 'EN: 改一下', translation: { original: '改一下' }, attachments: [{ id: 'f7', name: '图.png', image: true }] };
  const p = page({ answer: async () => { goTo(p.state, p.ui, 'b', '乙的草稿'); return { followup }; } });
  await p.ctrl.withdrawFollowup('q1');
  assert.deepEqual(p.kept, [['a', '改一下', ['f7']]]);
  assert.equal(p.ui.input.value, '乙的草稿');
  assert.deepEqual(p.state.attachments, []);

  const same = page({ text: '已写的', answer: async () => ({ followup }) });
  await same.ctrl.withdrawFollowup('q1');
  assert.equal(same.ui.input.value, '已写的\n\n改一下');
  assert.deepEqual(same.state.attachments.map((a) => a.id), ['f7']);
});
