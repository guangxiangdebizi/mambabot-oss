import assert from 'node:assert/strict';
import test from 'node:test';
import { Drafts } from '../public/drafts.js';
import { bindComposerMode, queueNotice, showComposerMode } from '../public/composer-mode.js';

test('outbox recovery describes the current state of the question', () => {
  assert.match(queueNotice('withdrawn'), /已撤回/);
  assert.match(queueNotice('started'), /开始处理/);
  assert.match(queueNotice('pending'), /加入.*队列/);
  assert.doesNotMatch(queueNotice(undefined), /加入|已发出/);
});

test('the mode switch skips unavailable destinations in both directions', () => {
  const handlers = {};
  let focus;
  const buttons = ['add', 'queue', 'ask'].map((mode) => ({
    dataset: { mode }, focus() { focus = mode; }, setAttribute(k, v) { this[k] = v; },
  }));
  const group = {
    querySelectorAll: () => buttons,
    querySelector: (sel) => buttons.find((b) => sel.includes(b.dataset.mode)),
    addEventListener(k, fn) { handlers[k] = fn; },
  };
  const options = { enabled: false, queue: true, mode: 'add', live: true };
  const select = (mode) => { options.mode = mode; showComposerMode(group, options); };
  bindComposerMode(group, {}, { querySelector: () => ({ addEventListener() {} }) }, select);
  select('add');
  assert.equal(group.hidden, false);
  const arrow = (key) => handlers.keydown({ key, target: buttons.find((b) => !b.tabIndex), preventDefault() {} });
  arrow('ArrowLeft');
  assert.equal(focus, 'queue');
  assert.equal(buttons[1]['aria-checked'], 'true');
  arrow('ArrowRight');
  assert.equal(focus, 'add');
  options.enabled = true;
  showComposerMode(group, options);
  arrow('ArrowLeft');
  assert.equal(focus, 'ask');
  options.queue = false;
  showComposerMode(group, options);
  arrow('ArrowLeft');
  assert.equal(focus, 'add');
});

test('a queue draft keeps its destination on reload, including attachment-only and returned items', () => {
  const map = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return map.size; }, key: (index) => [...map.keys()][index],
    getItem: (k) => map.get(k), setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k),
  } });
  const read = () => new Drafts('test').get('c:a');
  const photo = { id: 'photo', name: 'image.png', image: true, status: 'ready' };
  const drafts = new Drafts('test');
  drafts.set('c:a', '', { askMode: 'queue', attachments: [photo] });
  assert.equal(read().askMode, 'queue');
  assert.equal(read().attachments[0].url, '/api/uploads/photo');
  drafts.delete('c:a');
  drafts.giveBack('c:a', 'withdrawn', [photo], 'queue');
  assert.equal(read().askMode, 'queue');
  drafts.set('c:a', 'draft', { askMode: 'ask', attachments: [photo] });
  drafts.giveBack('c:a', 'withdrawn', [photo], 'queue');
  assert.equal(read().askMode, 'ask');
  assert.equal(read().text, 'withdrawn\n\ndraft');
  assert.equal(read().attachments.length, 1);
});
