// Keeps what the owner is reading (and the focused control) in place while a scrolling list is
// rebuilt underneath: quota figures and model lists arrive one by one while the menu is open.

/** `selectorOf(dataset)` names a control so that its successor can be found, or null. */
export function keepPlace(box, selectorOf) {
  const active = box.contains(document.activeElement) ? selectorOf(document.activeElement.dataset) : null;
  const was = box.scrollTop;
  const atEnd = was > 0 && box.scrollHeight - box.clientHeight - was <= 2;
  const top = () => box.getBoundingClientRect().top;
  let anchor = null;
  if (was > 0 && !atEnd) {
    const edge = top();
    for (const node of box.querySelectorAll('button')) {
      const selector = node.offsetParent && node.getBoundingClientRect().top >= edge && selectorOf(node.dataset);
      if (selector) { anchor = { selector, at: node.getBoundingClientRect().top - edge }; break; }
    }
  }
  return () => {
    // Focus first: it must neither scroll by itself nor be lost when its button was replaced.
    if (active && !box.contains(document.activeElement)) box.querySelector(active)?.focus({ preventScroll: true });
    if (!was) return;
    box.scrollTop = atEnd ? box.scrollHeight : was;
    const now = anchor && box.querySelector(anchor.selector);
    if (now?.offsetParent) box.scrollTop += now.getBoundingClientRect().top - top() - anchor.at;
  };
}
