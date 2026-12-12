// Dialog navigation stack (对话框导航栈). A sheet opened from inside another sheet (定时任务 from
// 用户中心, say) is shown on top of it instead of replacing it. Modal dialogs already form a stack
// in the browser's top layer, so the parent stays open, inert, underneath. Leaving the child then
// decides where to go:
//   ‹ back button, Esc, a tap on the backdrop  → one level back (the parent is still there);
//   × (any [data-close] inside the child)       → the whole stack closes, back to the chat.
// A sheet opened on its own (the + menu, /usage, /tasks, the permission chip) has no parent: no
// back button, and closing it works exactly as before. Nothing here knows which sheets exist, and
// the sheets' own modules (extras.js, tasks.js, monitor.js) are unchanged: they open and close
// their dialogs as they always did, and this module listens.
//
// `place(child, on)` lets the parent lay the child out (the user center puts it over its right
// pane on a wide screen); it is called again on resize and with on=false when the child leaves.
// A tap on the child's backdrop that lands on a [data-nav-forward] element of the parent (another
// entry of the center's side navigation) goes on to that element once the child has closed.
import { icon } from './icons.js';
import { el } from './dom.js';

const links = new Map(); // open child dialog -> { parent, exit, onBack, place, at }
const wired = new WeakSet();

function backButton(child) {
  let b = child.querySelector(':scope > .sheet-head > .nav-back[data-nav-back]');
  if (!b) {
    b = el('button', 'nav-back');
    b.type = 'button';
    b.dataset.navBack = '';
    b.hidden = true;
    child.querySelector(':scope > .sheet-head')?.prepend(b);
  }
  return b;
}

function wire(child) {
  if (wired.has(child)) return;
  wired.add(child);
  // Capture phase: the exit is decided before the sheet's own click handler closes it.
  child.addEventListener('click', (e) => {
    const link = links.get(child);
    if (!link) return;
    if (e.target.closest('[data-nav-back]')) {
      e.stopPropagation();
      link.exit = 'back';
      child.close();
    } else if (e.target.closest('[data-close]')) {
      link.exit = 'all';
    } else if (e.target === child) {
      const r = child.getBoundingClientRect();
      const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      link.exit = 'back';
      link.at = outside ? { x: e.clientX, y: e.clientY } : null;
    }
  }, true);
  child.addEventListener('cancel', () => { const link = links.get(child); if (link) link.exit = 'back'; });
  child.addEventListener('close', () => settle(child));
}

function settle(child) {
  const link = links.get(child);
  if (!link) return;
  links.delete(child);
  backButton(child).hidden = true;
  child.classList.remove('nav-child');
  link.place?.(child, false);
  if (link.exit === 'all') {
    if (link.parent.open) closeDialogStack(link.parent);
    return;
  }
  link.onBack?.(child);
  if (!link.at || !link.parent.open) return;
  const target = document.elementFromPoint(link.at.x, link.at.y)?.closest('[data-nav-forward]');
  if (target && link.parent.contains(target)) target.click();
}

/**
 * Opens `child` on top of `parent` (when the parent is open; otherwise just opens it). `open` is
 * the child's own opener (openTasks, openSettings…), which shows the dialog and fills it.
 */
export function openFrom(parent, child, open, { back = '返回', onBack = null, place = null } = {}) {
  if (!parent?.open || !child || parent === child || child.open) { open(); return; }
  wire(child);
  links.set(child, { parent, exit: 'back', onBack, place, at: null });
  const b = backButton(child);
  b.replaceChildren(icon('chevron-left', 18), el('span', '', back));
  b.setAttribute('aria-label', `返回${back}`);
  b.hidden = false;
  child.classList.add('nav-child');
  open();
  if (!child.open) { settle(child); return; }
  place?.(child, true);
}

/** Closes a dialog and every dialog it was opened from (e.g. 查看对话 inside 定时任务). */
export function closeDialogStack(dlg) {
  const link = links.get(dlg);
  if (link) link.exit = 'all';
  if (dlg.open) dlg.close();
  else if (link) settle(dlg);
}

/** True while `dlg` sits on top of another dialog. */
export const isStacked = (dlg) => links.has(dlg);

window.addEventListener('resize', () => {
  for (const [child, link] of links) if (child.open) link.place?.(child, true);
});
