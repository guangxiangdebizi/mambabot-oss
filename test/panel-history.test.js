// Back closes the open layers one by one before it leaves the chat; no step is left that does nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSteps } from '../public/panel-history.js';

/** A browser tab: entries before the app, the app's own, and traversals that finish later. */
class Tab {
  constructor({ url = '#a', state = null } = {}) {
    this.entries = [{ url: 'other-site' }, { url, state }];
    this.at = 1;
    this.tasks = [];
    this.open = [];
    this.narrow = true;
  }

  get state() { return this.entries[this.at].state ?? null; }
  get url() { return this.entries[this.at].url; }
  get left() { return this.url === 'other-site'; }
  replaceState(state, _t, url) { this.entries[this.at] = { url, state: structuredClone(state) }; }
  pushState(state, _t, url) { this.entries.splice(this.at + 1, Infinity, { url, state: structuredClone(state) }); this.at += 1; }
  go(n) { this.tasks.push(n); }

  boot() {
    let n = 0;
    this.steps = createSteps({ history: this, href: () => this.url, openLayers: () => [...this.open], enabled: () => this.narrow, newKey: () => `k${this.entries.length}${n += 1}` });
    this.settle();
  }

  settle() {
    while (this.tasks.length) {
      const to = this.at + this.tasks.shift();
      if (to < 0 || to >= this.entries.length) continue;
      this.at = to;
      if (!this.left) this.steps.onPop();
    }
  }

  layer(name, close = () => true) {
    const l = { name, close: () => { if (close() !== false) this.hide(l); } };
    return l;
  }

  show(l) { this.open.push(l); this.steps.update(); }
  hide(l) { this.open = this.open.filter((x) => x !== l); this.steps.update(); }
  press(n = -1) { this.go(n); this.settle(); }
  names() { return this.open.map((l) => l.name); }
}
const tab = (opts) => { const t = new Tab(opts); t.boot(); return t; };

test('Back closes the panel, the next one leaves', () => {
  const t = tab();
  t.show(t.layer('files'));
  t.press();
  assert.deepEqual([t.names(), t.url], [[], '#a']);
  t.press();
  assert.ok(t.left);
});

test('closed in the page: its step is given back', () => {
  const t = tab();
  const files = t.layer('files');
  t.show(files);
  t.hide(files);
  t.settle();
  t.press();
  assert.ok(t.left, 'no Back that does nothing');
});

test('layers on top of each other close one at a time, or together on a longer jump', () => {
  const t = tab();
  for (const n of ['files', 'read', 'dialog']) t.show(t.layer(n));
  t.press();
  assert.deepEqual(t.names(), ['files', 'read']);
  t.press(-2);
  assert.deepEqual([t.names(), t.left], [[], false]);
});

test('three quick presses: two layers close, the third leaves', () => {
  const t = tab();
  t.show(t.layer('files'));
  t.show(t.layer('menu'));
  t.go(-1); t.go(-1); t.go(-1);
  t.settle();
  assert.deepEqual([t.names(), t.left], [[], true]);
});

test('one layer replaced by another uses the same step', () => {
  const t = tab();
  const menu = t.layer('menu');
  t.show(menu);
  t.open = [t.layer('settings')];
  t.steps.update();
  assert.deepEqual([t.at, t.tasks.length], [2, 0]);
  t.press();
  assert.deepEqual([t.names(), t.left], [[], false]);
});

test('another chat chosen in the drawer: Back leaves from the new chat, never through the old one', () => {
  for (const late of [false, true]) { // its address is known before or after the step is given back
    const t = tab();
    const drawer = t.layer('drawer');
    t.show(drawer);
    if (!late) t.steps.setUrl('#b');
    t.hide(drawer);
    t.settle();
    if (late) t.steps.setUrl('#b');
    assert.deepEqual([t.url, t.at], ['#b', 1]);
    t.press();
    assert.ok(t.left);
  }
});

test('reopened before the step was given back', () => {
  const t = tab();
  const files = t.layer('files');
  t.show(files);
  t.hide(files);
  t.show(files);
  t.settle();
  assert.deepEqual([t.names(), t.at], [['files'], 2]);
  t.press();
  assert.deepEqual([t.names(), t.left], [[], false]);
});

test('Forward opens nothing and leaves no empty step', () => {
  const t = tab();
  t.show(t.layer('files'));
  t.press();
  t.press(1);
  assert.deepEqual([t.names(), t.at], [[], 1]);
  t.press();
  assert.ok(t.left);
});

test('unsaved text: the editor stays, and so does its step until the owner agrees', () => {
  const t = tab();
  const ask = t.layer('confirm');
  const editor = t.layer('editor', () => { t.show(ask); return false; });
  t.show(t.layer('files'));
  t.show(editor);
  t.press();
  assert.deepEqual(t.names(), ['files', 'editor', 'confirm']);
  t.press();
  assert.deepEqual(t.names(), ['files', 'editor'], 'Back on the question is 取消');
  t.press(-2);
  assert.deepEqual(t.names(), ['files', 'editor', 'confirm'], 'nothing under it closes unasked');
  t.open = t.open.slice(0, 1); // 放弃 closes both
  t.steps.update();
  t.settle();
  t.press();
  assert.deepEqual([t.names(), t.left], [[], false]);
});

test('reload with a panel open: the step it stood on is given back', () => {
  const t = tab();
  t.show(t.layer('files'));
  t.steps.setUrl('#b');
  t.open = [];
  t.boot();
  assert.deepEqual([t.at, t.url], [1, '#b']);
  t.press();
  assert.ok(t.left);
});

test('turned to a wide screen: no steps, and nothing closes; turned back: steps again', () => {
  const t = tab();
  t.show(t.layer('files'));
  t.narrow = false;
  t.steps.update();
  t.settle();
  assert.deepEqual([t.at, t.names()], [1, ['files']]);
  t.show(t.layer('dialog'));
  assert.equal(t.entries.length - 1, 2, 'nothing is added on a wide screen');
  assert.equal(t.at, 1);
  t.narrow = true;
  t.steps.update();
  assert.equal(t.at, 3);
});

test('a link to another chat (#id) is a place of its own', () => {
  const t = tab();
  t.pushState(null, '', '#b'); // what following a fragment link does
  t.steps.onPop();
  t.show(t.layer('files'));
  t.press();
  assert.deepEqual([t.names(), t.url], [[], '#b']);
  t.press();
  assert.equal(t.url, '#a', 'the address of the chat before it is untouched');
});
