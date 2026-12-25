import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fitBar, watchBar } from '../public/composer-bar.js';

/**
 * A row laid out as flexbox does it: everything keeps its width except the tools, which shrink to
 * `least`. Widths per step, as measured in Chromium on a phone with translation switched on.
 */
function row(width, { tools = [[105, 32], [32, 32], [32, 32], [32, 32]], mode = [102, 84, 76, 76], steer = [102, 40, 40, 30], other = [40 + 72 + 34, 40 + 72 + 24, 40 + 72 + 16, 40 + 72 + 16], least = 34 } = {}) {
  const step = () => (bar.dataset.tight ? bar.dataset.tight.split(' ').length : 0);
  const now = () => {
    const i = step();
    const want = tools[i].reduce((a, b) => a + b + 2, -2);
    const rest = mode[i] + steer[i] + other[i];
    const slotWidth = Math.max(Math.min(want, width - rest), Math.min(least, want));
    return { want, slotWidth, total: rest + slotWidth };
  };
  const slot = { hidden: false, offsetLeft: 42, get clientWidth() { return now().slotWidth; }, lastElementChild: { offsetWidth: 0, get offsetLeft() { return 42 + now().want; } } };
  const bar = { dataset: {}, clientWidth: width, offsetLeft: 0, lastElementChild: { offsetWidth: 0, get offsetLeft() { return now().total; } } };
  return { bar, slot, now };
}

test('the row tightens only as far as it must, and always ends inside', () => {
  const steps = {};
  for (const w of [320, 340, 360, 375, 390, 393, 412, 430, 431, 768, 1280]) {
    const r = row(w - 34);
    steps[w] = fitBar(r.bar, r.slot);
    assert.ok(r.now().total <= w - 34, `${w}: ends at ${r.now().total}`);
    assert.ok(r.now().slotWidth >= 34, `${w}: a tool is in sight`);
  }
  assert.equal(steps[1280], 0);
  assert.equal(steps[768], 0);
  assert.equal(steps[431], steps[430], 'no width where the layout jumps for no reason');
  assert.ok(steps[360] >= steps[390]);
});

test('without the translate switch the row is held together too (#47)', () => {
  const r = row(326, { tools: [[32], [32], [32], [32]] });
  assert.ok(fitBar(r.bar, r.slot) > 0);
  assert.ok(r.now().total <= 326);
  assert.equal(r.now().slotWidth, 32, 'the voice button is whole');
});

test('a wide row is never tight, and loosens again once there is room', () => {
  const r = row(700);
  r.bar.dataset.tight = '1 2';
  assert.equal(fitBar(r.bar, r.slot), 0);
  assert.equal(r.bar.dataset.tight, undefined);
});

test('measured only when the row shows something else or gets another width', () => {
  const saved = { ro: globalThis.ResizeObserver, mo: globalThis.MutationObserver };
  let resized;
  let changed;
  globalThis.ResizeObserver = class { constructor(cb) { resized = cb; } observe() {} };
  globalThis.MutationObserver = class { constructor(cb) { changed = cb; } observe() {} };
  try {
    const r = row(326);
    let measured = 0;
    const end = r.bar.lastElementChild;
    r.bar.lastElementChild = { offsetWidth: 0, get offsetLeft() { measured += 1; return end.offsetLeft; } };
    const send = { id: 'send', className: '', textContent: '', dataset: {}, closest: () => null };
    r.bar.querySelectorAll = () => [send];
    watchBar(r.bar, r.slot);
    resized();
    const once = measured;
    assert.ok(once > 0);
    for (let i = 0; i < 50; i += 1) changed(); // a streaming reply redraws the same buttons
    resized();
    assert.equal(measured, once);
    send.textContent = '立即发送 (2)';
    changed();
    assert.ok(measured > once);
  } finally { globalThis.ResizeObserver = saved.ro; globalThis.MutationObserver = saved.mo; }
});

test('one set of rules, not tied to a screen width or to the translate switch', async () => {
  const css = (name) => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8').then((s) => s.replace(/\/\*[\s\S]*?\*\//g, ''));
  assert.doesNotMatch(await css('translate.css'), /composer-bar|steer-now-btn|ask-mode button/);
  const slots = await css('slots.css');
  assert.match(slots, /\.slot-composer:not\(:empty\)\s*\{\s*min-width:\s*34px/);
  assert.match(slots, /\.composer-bar\[data-tight\][^{]*\.steer-rest/);
  for (const [, sel, body] of slots.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/\[data-tight/.test(sel) && /\.send-btn|\.stop/.test(sel)) assert.fail(`发送 and 停止 keep their size: ${sel} {${body}}`);
  }
});
