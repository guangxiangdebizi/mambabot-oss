import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TRIES, QUIET_EDITING_MS, QUIET_MS, classify, createGuard, isEditable } from '../public/viewport.js';

const REST = { locked: true, scale: 1, panX: 0, panY: 0, layoutHeight: 774, visualHeight: 774, editing: false };
const at = (over) => ({ ...REST, ...over });

test('classify: who owns the pan', () => {
  const cases = [
    ['at rest', {}, 'aligned'],
    ['sub-pixel noise', { panY: 0.67 }, 'aligned'],
    ['#43: keyboard gone, pan left behind', { panY: 487 }, 'displaced'],
    ['sideways pan', { panX: 20 }, 'displaced'],
    ['keyboard open while editing', { panY: 349, visualHeight: 425, editing: true }, 'keyboard'],
    ['keyboard open, nothing to pan', { visualHeight: 425, editing: true }, 'keyboard'],
    ['hardware keyboard: only the accessory bar covers', { panY: 55, visualHeight: 719, editing: true }, 'keyboard'],
    ['blurred, but the browser still reports a smaller viewport', { panY: 24, visualHeight: 750 }, 'displaced'],
    ['still focused after the keyboard was put away', { panY: 487, editing: true }, 'displaced'],
    ['resizes-content: layout shrank with the keyboard', { layoutHeight: 425, visualHeight: 425, editing: true }, 'aligned'],
    ['resizes-content, yet panned', { panY: 200, layoutHeight: 425, visualHeight: 425, editing: true }, 'displaced'],
    ['pinch-zoomed and panned', { panY: 300, panX: 90, scale: 2, visualHeight: 387 }, 'zoomed'],
    ['share page scrolls by design', { locked: false, panY: 900 }, 'free'],
    ['rubber band above the top', { panY: -40 }, 'aligned'],
  ];
  for (const [name, over, want] of cases) assert.equal(classify(at(over)), want, name);
});

/** A fake page: `m` is what the guard reads; time moves only through tick(). */
function rig({ obeys = true } = {}) {
  const page = { m: at({}), restores: 0 };
  let clock = 0;
  let seq = 0;
  const timers = new Map();
  const guard = createGuard({
    read: () => page.m,
    restore: () => {
      page.restores += 1;
      if (obeys) page.m = { ...page.m, panX: 0, panY: 0 };
      guard.poke(); // the scroll event our own correction causes
    },
    now: () => clock,
    setTimer: (fn, ms) => { seq += 1; timers.set(seq, { fn, due: clock + ms }); return seq; },
    clearTimer: (id) => timers.delete(id),
  });
  const tick = (ms) => {
    const end = clock + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      timers.delete(next[0]);
      clock = next[1].due;
      next[1].fn();
    }
    clock = end;
  };
  return { page, guard, tick, pending: () => timers.size };
}

test('#43: open, close, pan left behind: corrected once, then idle', () => {
  const { page, guard, tick, pending } = rig();
  page.m = at({ panY: 487, visualHeight: 326, editing: true });
  guard.poke(true);
  tick(5000);
  assert.equal(page.restores, 0, 'keyboard open: hands off');
  page.m = at({ panY: 487 });
  guard.poke(true);
  tick(QUIET_MS - 1);
  assert.equal(page.restores, 0, 'not before it settles');
  tick(2000);
  assert.equal(page.restores, 1);
  assert.equal(page.m.panY, 0);
  assert.equal(pending(), 0, 'no timer left running');
});

test('a closing animation is not interrupted', () => {
  const { page, guard, tick } = rig();
  for (let panY = 480; panY > 0; panY -= 40) { page.m = at({ panY }); guard.poke(); tick(100); }
  assert.equal(page.restores, 0);
  page.m = at({});
  guard.poke();
  tick(2000);
  assert.equal(page.restores, 0, 'the browser came back by itself');
});

test('an opening keyboard: the pan arrives before the smaller viewport', () => {
  const { page, guard, tick } = rig();
  page.m = at({ panY: 300, editing: true });
  guard.poke(true);
  tick(QUIET_EDITING_MS - 100);
  page.m = at({ panY: 349, visualHeight: 425, editing: true });
  guard.poke();
  tick(5000);
  assert.equal(page.restores, 0);
});

test('tapping 补充/提问 (blur, then focus again) does not disturb an open keyboard', () => {
  const { page, guard, tick } = rig();
  page.m = at({ panY: 349, visualHeight: 425, editing: false });
  guard.poke(true);
  tick(60);
  page.m = { ...page.m, editing: true };
  guard.poke(true);
  tick(5000);
  assert.equal(page.restores, 0);
});

test('a browser that ignores the correction is not fought forever', () => {
  const { page, guard, tick, pending } = rig({ obeys: false });
  page.m = at({ panY: 24 });
  guard.poke(true);
  tick(60000);
  assert.equal(page.restores, MAX_TRIES);
  assert.equal(pending(), 0);
  guard.poke(); // a viewport event alone (maybe our own echo) grants no new tries
  tick(60000);
  assert.equal(page.restores, MAX_TRIES);
  guard.poke(true); // the reader did something: try again
  tick(60000);
  assert.equal(page.restores, MAX_TRIES * 2);
});

test('stop() cancels a pending correction', () => {
  const { page, guard, tick } = rig();
  page.m = at({ panY: 487 });
  guard.poke();
  guard.stop();
  tick(5000);
  assert.equal(page.restores, 0);
});

test('isEditable: what can hold a keyboard open', () => {
  for (const n of [{ tagName: 'TEXTAREA' }, { tagName: 'INPUT', type: 'search' }, { tagName: 'INPUT', type: 'password' },
    { tagName: 'SELECT' }, { tagName: 'IFRAME' }, { tagName: 'DIV', isContentEditable: true }]) assert.equal(isEditable(n), true, JSON.stringify(n));
  for (const n of [null, { tagName: 'BODY' }, { tagName: 'BUTTON' }, { tagName: 'INPUT', type: 'checkbox' },
    { tagName: 'INPUT', type: 'file' }]) assert.equal(isEditable(n), false, JSON.stringify(n));
});
