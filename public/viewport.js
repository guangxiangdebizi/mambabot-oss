/**
 * Keeps the app shell aligned with the screen after the on-screen keyboard closes.
 *
 * Model. The shell (#app-view, the login view, a full-screen sheet) is exactly as tall as the
 * layout viewport and scrolls only inside its own panes; the document itself never scrolls.
 * So the page has one resting position: visual viewport origin = document origin ("pan" = 0).
 * The browser may pan away from it for two reasons only: the reader pinch-zoomed, or a keyboard
 * covers part of the layout viewport while a field is being edited.
 *
 * Invariant. With neither reason present, pan is 0. Browsers that shrink the layout viewport for
 * the keyboard (interactive-widget=resizes-content) cover nothing, so there it always holds.
 *
 * States (classify):
 *   free       the page scrolls by design (share page); not ours
 *   zoomed     pinch-zoomed; the pan belongs to the reader
 *   keyboard   editing with part of the viewport covered; the pan belongs to the browser
 *   aligned    at rest
 *   displaced  none of the above, yet panned: the only state that is corrected
 *
 * A displaced page is corrected only after it has been still for a while, so an animation or a
 * keyboard that is still opening is never fought. There is no keyboard-height guess and no
 * user-agent check. #43.
 */

const EPS = 1; // CSS px; viewport metrics are fractional
export const QUIET_MS = 250; // no viewport, focus or touch event for this long = settled
export const QUIET_EDITING_MS = 700; // a focused field: its keyboard may still be on the way
export const MAX_TRIES = 3; // per user action, in case the browser refuses the correction

/** @returns {'free'|'zoomed'|'keyboard'|'aligned'|'displaced'} */
export function classify({ locked, scale, panX, panY, layoutHeight, visualHeight, editing }) {
  if (!locked) return 'free';
  if (Math.abs(scale - 1) > 0.01) return 'zoomed';
  if (editing && layoutHeight - visualHeight > EPS) return 'keyboard';
  return Math.max(panX, panY) > EPS ? 'displaced' : 'aligned';
}

/** The state machine without the DOM: `read` returns classify()'s input, `restore` sets pan to 0. */
export function createGuard({ read, restore, now, setTimer, clearTimer }) {
  let timer = null;
  let last = 0; // time of the latest event
  let tries = 0;

  function check() {
    timer = null;
    const m = read();
    const phase = classify(m);
    if (phase !== 'displaced') { tries = 0; return; }
    const wait = last + (m.editing ? QUIET_EDITING_MS : QUIET_MS) - now();
    if (wait > 0) { timer = setTimer(check, wait); return; }
    if (tries >= MAX_TRIES) return;
    tries += 1;
    timer = setTimer(check, QUIET_MS); // verify; retries if the browser ignored it
    last = now();
    restore();
  }

  /** `byUser`: focus, touch or return to the page. Viewport events may be our own echo. */
  function poke(byUser = false) {
    last = now();
    if (byUser) tries = 0;
    if (timer === null) timer = setTimer(check, QUIET_MS);
  }

  function stop() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  return { poke, stop };
}

const NOT_TYPED = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);

/** Can this element have a keyboard or picker open? A frame may hold a field we cannot see. */
export function isEditable(node) {
  if (!node) return false;
  const tag = String(node.tagName || '').toUpperCase();
  if (tag === 'INPUT') return !NOT_TYPED.has(node.type);
  return tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'IFRAME' || Boolean(node.isContentEditable);
}

function start(win) {
  const doc = win.document;
  const vv = win.visualViewport;
  const guard = createGuard({
    read: () => ({
      locked: win.getComputedStyle(doc.body).overflowY === 'hidden',
      scale: vv.scale,
      panX: vv.pageLeft,
      panY: vv.pageTop,
      layoutHeight: doc.documentElement.clientHeight,
      visualHeight: vv.height,
      editing: isEditable(doc.activeElement),
    }),
    restore: () => win.scrollTo(0, 0),
    now: () => win.performance.now(),
    setTimer: (fn, ms) => win.setTimeout(fn, ms),
    clearTimer: (id) => win.clearTimeout(id),
  });
  const moved = () => guard.poke();
  const acted = () => guard.poke(true);
  const passive = { passive: true };
  vv.addEventListener('resize', moved);
  vv.addEventListener('scroll', moved);
  win.addEventListener('scroll', moved, passive);
  win.addEventListener('pageshow', acted);
  for (const type of ['focusin', 'focusout', 'visibilitychange']) doc.addEventListener(type, acted);
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) doc.addEventListener(type, acted, passive);
}

// Starts itself in a browser; importing it in Node (tests) has no side effects.
if (globalThis.document && globalThis.visualViewport) start(globalThis);
