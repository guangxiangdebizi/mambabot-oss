import { el } from './dom.js';
import { icon } from './icons.js';

// Quoting a selection of the chat: select text in a message and an 引用 button appears, which
// puts it into the composer as a Markdown quote.

const coarse = window.matchMedia('(pointer: coarse)');
let ui = {}; // { messages, scroller, composer, append(text) }

export const quoteLines = (text) => text.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');

const quoteBtn = el('button', 'quote-btn');
quoteBtn.type = 'button';
quoteBtn.hidden = true;
quoteBtn.append(icon('quote', 16), el('span', '', '引用'));
quoteBtn.setAttribute('aria-label', '引用选中的内容到输入框');
let pendingQuote = null;
let quoteHide = null;
let selecting = false;

/** The selected text in the chat as a Markdown quote (code stays a code block), or null. */
function selectionQuote() {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const anc = node.nodeType === 1 ? node : node.parentElement;
  if (!anc || !ui.messages.contains(anc) || anc.closest('.edit-box, textarea, button')) return null;
  const raw = sel.toString().replace(/[​‎‏]/g, '');
  if (!raw.trim()) return null;
  const pre = anc.closest('pre');
  let text;
  if (pre) {
    const lang = pre.closest('.code-block')?.querySelector('.code-lang')?.textContent || '';
    const body = raw.replace(/^\n+|\s+$/g, '');
    const fence = body.includes('```') ? '````' : '```';
    text = `${fence}${lang && lang !== '代码' ? lang : ''}\n${body}\n${fence}`;
  } else {
    text = quoteLines(raw.trim().replace(/\n{3,}/g, '\n\n'));
  }
  return { text, rect: range.getBoundingClientRect() };
}

function placeQuoteBtn() {
  clearTimeout(quoteHide);
  const q = selecting ? null : selectionQuote();
  if (!q) {
    // A short grace period: on phones tapping the button can clear the selection first.
    quoteHide = setTimeout(() => { quoteBtn.hidden = true; pendingQuote = null; }, 300);
    return;
  }
  pendingQuote = q.text;
  quoteBtn.hidden = false;
  const w = quoteBtn.offsetWidth;
  const hgt = quoteBtn.offsetHeight;
  let left;
  let top;
  if (coarse.matches) {
    // Above the composer, away from the system's copy / select-all menu.
    const r = ui.composer.getBoundingClientRect();
    left = r.left + (r.width - w) / 2;
    top = r.top - hgt - 10;
  } else {
    const r = q.rect;
    left = r.left + (r.width - w) / 2;
    top = r.top - hgt - 8;
    if (top < 8) top = r.bottom + 8;
  }
  quoteBtn.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, left))}px`;
  quoteBtn.style.top = `${Math.max(8, top)}px`;
}

/** @param h  the chat's elements, and append(block), which adds to the composer */
export function initQuote(h) {
  ui = h;
  document.body.append(quoteBtn);
  quoteBtn.addEventListener('pointerdown', (e) => e.preventDefault());
  quoteBtn.addEventListener('click', () => {
    if (!pendingQuote) return;
    ui.append(pendingQuote);
    document.getSelection()?.removeAllRanges();
    quoteBtn.hidden = true;
    pendingQuote = null;
  });
  let quoteRaf = null;
  const schedulePlaceQuote = () => {
    if (quoteRaf) return;
    quoteRaf = requestAnimationFrame(() => { quoteRaf = null; placeQuoteBtn(); });
  };
  document.addEventListener('selectionchange', schedulePlaceQuote);
  // With a mouse the button appears once the drag ends.
  ui.messages.addEventListener('mousedown', (e) => { if (e.button === 0) { selecting = true; quoteBtn.hidden = true; } });
  document.addEventListener('mouseup', () => { if (selecting) { selecting = false; schedulePlaceQuote(); } });
  ui.scroller.addEventListener('scroll', () => { if (!quoteBtn.hidden) schedulePlaceQuote(); }, { passive: true });
}
