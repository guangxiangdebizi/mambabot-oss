/**
 * Geometry that has to follow a box when the box itself changes size: the on-screen keyboard
 * opens, a panel narrows the chat, a draft grows, the window is resized. A size computed once, on
 * input or on opening, is wrong after any of these. Everything here watches the box
 * (ResizeObserver) instead of the events that may have changed it.
 */

/**
 * Keeps a textarea as tall as its text; the stylesheet's max-height is the only cap. Returns the
 * function to call after changing its value. Refits by itself when the width changes, which
 * includes a field filled while its panel was hidden: nothing can be measured until it is shown.
 */
export function fitText(field) {
  let width = 0;
  const fit = () => {
    field.style.height = 'auto';
    field.style.height = field.clientWidth ? `${field.scrollHeight}px` : '';
  };
  new ResizeObserver(() => {
    if (field.clientWidth === width) return;
    width = field.clientWidth;
    requestAnimationFrame(fit); // not here: a resize inside the callback is reported as an error
  }).observe(field);
  return fit;
}

/**
 * A pane that follows its end (the chat, the 提问 feed) goes on showing it when the pane gets
 * shorter, or when an image in it gets its size: well before it has loaded on a slow connection,
 * and a scroll in between would read as leaving the end. `stuck()`: is the reader at the end?
 * Growing content alone is not followed: opening 查看详情 must not move what was tapped.
 */
export function keepEnd(pane, stuck, follow) {
  const settle = () => { if (stuck()) follow(); };
  const sizes = new ResizeObserver(settle);
  sizes.observe(pane);
  const coming = new Set();
  const watch = (node) => {
    for (const img of node.tagName === 'IMG' ? [node] : node.querySelectorAll?.('img') || []) if (!img.complete) { coming.add(img); sizes.observe(img); }
  };
  new MutationObserver((records) => { for (const r of records) r.addedNodes.forEach(watch); }).observe(pane, { childList: true, subtree: true });
  pane.addEventListener('load', (e) => { if (e.target.tagName === 'IMG') { coming.delete(e.target); sizes.unobserve(e.target); settle(); } }, true);
  // The browser itself scrolls (scroll anchoring) when an image takes its place, before any observer runs.
  pane.addEventListener('scroll', () => {
    let sized = false;
    for (const img of coming) {
      if (img.isConnected && !img.naturalHeight) continue;
      coming.delete(img);
      sized ||= img.isConnected;
    }
    if (sized) settle();
  }, true);
}

/**
 * Lists that open upwards from `dock` may be as tall as the room above it, which shrinks with the
 * keyboard and with a growing draft: kept in --room-above. `pane` is what gives way to the dock.
 */
export function measureRoomAbove(dock, pane) {
  new ResizeObserver(() => dock.style.setProperty('--room-above', `${dock.offsetTop}px`)).observe(pane);
}
