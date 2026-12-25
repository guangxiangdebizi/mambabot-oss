// What a selection says as it was written: a drawn formula and a chat's title stand for a source
// that is longer, and copying or quoting them gives that source.
const CHAT = '.chat-link';
const ALL = `.md-math-ok, ${CHAT}`;

function sourceOf(n) {
  if (n.matches(CHAT)) return n.dataset.source;
  return n.dataset.display === '1' ? `$$${n.dataset.tex}$$` : `$${n.dataset.tex}$`;
}

/** Null when nothing in the selection stands for something else. `kinds`: a selector. */
export function selectedSource(sel, kinds = ALL) {
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const at = range.commonAncestorContainer;
  // A title selected from end to end has only its text in the range; a part of one is just words.
  const link = (at.nodeType === 1 ? at : at.parentElement)?.closest(CHAT);
  if (link) return range.toString() === link.textContent ? link.dataset.source : null;
  const frag = range.cloneContents();
  const nodes = frag.querySelectorAll(kinds);
  if (!nodes.length) return null;
  for (const n of nodes) n.replaceWith(sourceOf(n));
  const box = document.createElement('div');
  box.className = 'md-copy-box';
  box.append(frag);
  document.body.append(box);
  const text = box.innerText;
  box.remove();
  return text;
}

let installed = false;
export function installCopy() {
  if (installed) return;
  installed = true;
  document.addEventListener('copy', (e) => {
    const text = e.clipboardData && selectedSource(document.getSelection());
    if (!text) return;
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  });
}
