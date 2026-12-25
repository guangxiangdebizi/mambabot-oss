/**
 * Back closes what is open on top of the chat before it leaves the chat (narrow screens).
 *
 * Model. Every open layer (a panel, the drawer, a menu, a dialog, …) stands on one step of the
 * page's own history, so `depth` (steps above the chat's entry) equals the number of open layers:
 *   a layer opens                 → one step is added, at the tap that opened it: browsers pass over
 *                                   steps that were added without one;
 *   Back                          → the entry says how deep it is; the layers above that are closed,
 *                                   topmost first;
 *   closed in the page, or Escape → its step is given back, so no Back is left that does nothing;
 *   one replaced by another       → same number, nothing happens;
 *   Forward to a step given back  → nothing is opened again, the page returns to where it was.
 * A layer may stay open when asked to close (unsaved text): its step is added again.
 *
 * On Android, Back asks an open <dialog> to close (`cancel`) and does not touch the history; the
 * step is then given back like after any other close. Where Back does move the history, the dialog
 * is asked with the same `cancel`. Either way it is asked once.
 *
 * Which layers there are is not known here: see layers.js.
 */

/** The rules without the page: `openLayers()` lists what is open, lowest first when it opened at once. */
export function createSteps({ history, href, openLayers, enabled, newKey }) {
  let key = ''; // which chat entry the steps belong to: a typed #id starts another one
  let depth = 0;
  let url = '';
  let returning = false; // our own way back is not over yet
  let stack = []; // open layers, in the order they opened

  const mark = (d) => ({ mbBack: { key, depth: d } });
  function order() {
    const open = openLayers();
    stack = [...stack.filter((l) => open.includes(l)), ...open.filter((l) => !stack.includes(l))];
  }

  function adopt() {
    const at = history.state?.mbBack;
    key = at?.key || newKey();
    depth = at?.depth || 0;
    url = href();
    if (!at) history.replaceState(mark(0), '', url);
  }

  /** Brings the number of steps in line with what is open. */
  function update() {
    order();
    if (returning) return; // popstate calls again
    const want = enabled() ? stack.length : 0;
    while (depth < want) { depth += 1; history.pushState(mark(depth), '', url); }
    if (depth > want) { returning = true; history.go(want - depth); }
  }

  function onPop() {
    const at = history.state?.mbBack;
    const ours = returning;
    returning = false;
    if (at?.key !== key) { adopt(); update(); return; }
    depth = at.depth;
    // The chat may have changed while a step was above this entry.
    if (href() !== url) history.replaceState(history.state, '', url);
    order();
    if (!ours && enabled()) {
      for (const layer of stack.slice(depth).reverse()) {
        layer.close();
        if (openLayers().includes(layer)) break; // it asks first, or went one level up inside itself
      }
    }
    update();
  }

  /** The address of the chat shown, on whichever step the page is. */
  function setUrl(next) {
    history.replaceState(history.state, '', next);
    url = href();
  }

  adopt();
  update(); // after a reload on a step: what stood on it is not open any more
  return { update, onPop, setUrl };
}

/** Asks a dialog to close the way Escape does; true-to-form handlers may keep it open. */
function askToClose(dialog) {
  if (dialog.dispatchEvent(new Event('cancel', { cancelable: true })) && dialog.open) dialog.close();
}

/**
 * @param narrow  MediaQueryList: steps exist only while it matches
 * @param layers  [{ nodes, isOpen, close }]: `nodes` are watched for `hidden`, `class` and `data-*`
 * @returns       (url) => void, to be used instead of history.replaceState for the chat's address
 */
export function installPanelHistory(narrow, layers) {
  const dialogs = new WeakMap(); // every modal dialog is a layer, also those made later
  const dialogLayer = (d) => {
    if (!dialogs.has(d)) dialogs.set(d, { close: () => askToClose(d) });
    return dialogs.get(d);
  };
  const steps = createSteps({
    history: window.history,
    href: () => location.href,
    openLayers: () => [...layers.filter((l) => l.isOpen()), ...[...document.querySelectorAll('dialog:modal')].map(dialogLayer)],
    enabled: () => narrow.matches,
    newKey: () => Math.random().toString(36).slice(2),
  });
  window.addEventListener('popstate', steps.onPop);
  narrow.addEventListener('change', steps.update);
  const watch = new MutationObserver(steps.update);
  for (const n of new Set(layers.flatMap((l) => l.nodes))) watch.observe(n, { attributes: true, attributeFilter: ['hidden', 'class', 'data-browsed'] });
  new MutationObserver(steps.update).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
  return steps.setUrl;
}
