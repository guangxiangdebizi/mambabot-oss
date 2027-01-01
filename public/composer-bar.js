// The row under the composer holds as many controls as fit. How many there are depends on the
// moment (a reply runs, a draft is written, translation is on, a label counts what is queued) and
// the row's own width, not the screen's (a side panel narrows it on a desktop too). So the row is
// measured: it tightens one step at a time (slots.css, data-tight) until everything fits.

const STEPS = ['', '1', '1 2', '1 2 3', '1 2 3 4'];
const EXTRA = 2; // the last steps let the tools scroll rather than give up more

/** Does the row hold everything? From step `EXTRA` on the tools may scroll, one of them in sight. */
export function fits(bar, slot, step) {
  const end = bar.lastElementChild; // 发送 and 停止; scrollWidth would count their larger touch areas
  if (end.offsetLeft + end.offsetWidth > bar.offsetLeft + bar.clientWidth) return false;
  if (step >= EXTRA) return true;
  const last = slot.hidden ? null : slot.lastElementChild;
  return !last || last.offsetLeft + last.offsetWidth <= slot.offsetLeft + slot.clientWidth + 1;
}

/** Tightens the row as far as it has to be, and no further. */
export function fitBar(bar, slot) {
  for (let step = 0; step < STEPS.length; step += 1) {
    if (STEPS[step]) bar.dataset.tight = STEPS[step]; else delete bar.dataset.tight;
    if (fits(bar, slot, step)) return step;
  }
  return STEPS.length - 1;
}

/** What the row shows, read without a layout: it is redrawn several times a second while a reply runs. */
const contents = (bar) => [...bar.querySelectorAll('button')]
  .map((b) => (b.closest('[hidden]') ? '' : `${b.id || b.dataset.widgetId || b.dataset.mode}:${b.className}:${b.textContent}`)).join('|');

export function watchBar(bar, slot) {
  let shown = '';
  let width = 0;
  const check = () => {
    const now = contents(bar);
    if (now === shown || !width) return;
    shown = now;
    fitBar(bar, slot);
  };
  new ResizeObserver(() => {
    if (bar.clientWidth === width) return;
    width = bar.clientWidth;
    shown = '';
    check();
  }).observe(bar);
  // Before the next paint, whoever changed it.
  new MutationObserver(check).observe(bar, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
}
