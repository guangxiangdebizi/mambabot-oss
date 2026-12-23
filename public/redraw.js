/**
 * A running reply is redrawn several times a second. What did not change must stay the same node in
 * the same place: replacing it closes the details a reader opened, scrolls their box back to the
 * top and drops the text they were selecting.
 */

/** Makes `nodes` the children of `parent`; those already there are never taken out. */
export function setChildren(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.childNodes]) if (!wanted.has(child)) child.remove();
  nodes.forEach((node, i) => { if (parent.childNodes[i] !== node) parent.insertBefore(node, parent.childNodes[i] || null); });
}

/** The block built for a group of tool steps, the same one for as long as nothing in it changes. */
export function keepBlock(cache, tools, running, build) {
  const is = JSON.stringify([running, tools.map((t) => [t.id, t.state, t.summary, t.detail?.length, t.output?.length, t.deferredDetail])]);
  const hit = cache.get(tools[0].id);
  if (hit?.is === is) return hit.node;
  const node = build();
  cache.set(tools[0].id, { is, node });
  return node;
}

/** Text is being selected in `node`: a new version would drop the selection, so it can wait. */
export function isHeld(node) {
  const sel = document.getSelection();
  return Boolean(node && sel && !sel.isCollapsed && node.contains(sel.anchorNode));
}
