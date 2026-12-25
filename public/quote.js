import { el } from './dom.js';
import { icon } from './icons.js';
import { selectedSource } from './copy-source.js';

// Generalized selection floating bar across Messages, File Reader (#fp-body), and Terminal (#tm-feed):
// offers both [引用] (quote into composer, keeping code/filename fence) and [旁路提问] (/btw).

const coarse = window.matchMedia('(pointer: coarse)');
let ui = {}; // { messages, scroller, composer, jump, append(text), askSide?(text), canSide?() }

export const quoteLines = (text) => text.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');

const bar = el('div', 'quote-bar');
bar.hidden = true;
bar.setAttribute('role', 'toolbar');
bar.setAttribute('aria-label', '选中文本操作');

const quoteBtn = el('button', '');
quoteBtn.type = 'button';
quoteBtn.append(icon('quote', 14), el('span', '', '引用'));
quoteBtn.setAttribute('aria-label', '引用选中的内容到输入框');

const btwBtn = el('button', '');
btwBtn.type = 'button';
btwBtn.append(icon('question', 14), el('span', '', '旁路提问'));
btwBtn.setAttribute('aria-label', '对选中内容发起旁路提问');

bar.append(quoteBtn, btwBtn);

let pendingQuote = null;
let pendingRaw = null;
let quoteHide = null;
let selecting = false;

function fenceCode(body, lang = '') {
  const clean = body.replace(/^\n+|\s+$/g, '');
  const fence = clean.includes('```') ? '````' : '```';
  return `${fence}${lang && lang !== '代码' ? lang : ''}\n${clean}\n${fence}`;
}

/** Extracts formatted quote from a selection in #messages, #fp-body, or #tm-feed. */
function selectionQuote() {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const anc = node.nodeType === 1 ? node : node.parentElement;
  if (!anc || anc.closest('.edit-box, textarea, input, button')) return null;

  const inMessages = ui.messages?.contains(anc);
  const fpBody = document.getElementById('fp-body');
  const inReader = fpBody && !fpBody.hidden && fpBody.contains(anc);
  const tmFeed = document.getElementById('tm-feed');
  const inTerminal = tmFeed && tmFeed.contains(anc);
  if (!inMessages && !inReader && !inTerminal) return null;

  const raw = ((inMessages && selectedSource(sel, '.chat-link')) || sel.toString()).replace(/[\u200b\u200e\u200f]/g, '');
  if (!raw.trim()) return null;

  let text;
  if (inReader) {
    const filePath = document.getElementById('fp-path')?.textContent?.replace(/[\u200e\u200f]/g, '').trim() || '';
    const ext = filePath.split('.').pop()?.toLowerCase() || '';
    const lang = /^[a-z0-9]{1,8}$/.test(ext) && !['md', 'txt'].includes(ext) ? ext : '';
    const header = filePath ? `摘自 \`${filePath}\`：\n` : '';
    text = anc.closest('pre, code') || lang ? `${header}${fenceCode(raw, lang)}` : `${header}${quoteLines(raw.trim().replace(/\n{3,}/g, '\n\n'))}`;
  } else if (inTerminal) {
    text = `终端输出片段：\n${fenceCode(raw, 'text')}`;
  } else {
    const pre = anc.closest('pre');
    if (pre) {
      const lang = pre.closest('.code-block')?.querySelector('.code-lang')?.textContent || '';
      text = fenceCode(raw, lang);
    } else {
      text = quoteLines(raw.trim().replace(/\n{3,}/g, '\n\n'));
    }
  }
  return { text, raw: raw.trim(), rect: range.getBoundingClientRect() };
}

function hideBar() {
  bar.hidden = true;
  pendingQuote = null;
  pendingRaw = null;
}

function placeQuoteBtn() {
  clearTimeout(quoteHide);
  const q = selecting ? null : selectionQuote();
  if (!q) {
    quoteHide = setTimeout(hideBar, 280);
    return;
  }
  pendingQuote = q.text;
  pendingRaw = q.raw;
  btwBtn.hidden = !(ui.askSide && (ui.canSide ? ui.canSide() : true));
  bar.hidden = false;
  const w = bar.offsetWidth;
  const hgt = bar.offsetHeight;
  let left;
  let top;
  if (coarse.matches) {
    const r = ui.composer.getBoundingClientRect();
    const jumpRect = ui.jump && !ui.jump.hidden ? ui.jump.getBoundingClientRect() : null;
    left = r.left + (r.width - w) / 2;
    top = jumpRect ? Math.min(r.top, jumpRect.top) - hgt - 10 : r.top - hgt - 10;
  } else {
    const r = q.rect;
    left = r.left + (r.width - w) / 2;
    top = r.top - hgt - 8;
    if (top < 8) top = r.bottom + 8;
  }
  bar.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, left))}px`;
  bar.style.top = `${Math.max(8, top)}px`;
}

/** @param h  { messages, scroller, composer, jump, append(block), askSide?(text), canSide?() } */
export function initQuote(h) {
  ui = h;
  document.body.append(bar);
  bar.addEventListener('pointerdown', (e) => e.preventDefault());
  quoteBtn.addEventListener('click', () => {
    if (!pendingQuote) return;
    ui.append(pendingQuote);
    document.getSelection()?.removeAllRanges();
    hideBar();
  });
  btwBtn.addEventListener('click', () => {
    if (!pendingRaw) return;
    const snippet = pendingRaw.length > 600 ? `${pendingRaw.slice(0, 600)}…` : pendingRaw;
    ui.askSide?.(`解释一下这段内容：\n${pendingQuote || quoteLines(snippet)}`);
    document.getSelection()?.removeAllRanges();
    hideBar();
  });

  let quoteRaf = null;
  const schedule = () => {
    if (quoteRaf) return;
    quoteRaf = requestAnimationFrame(() => { quoteRaf = null; placeQuoteBtn(); });
  };
  document.addEventListener('selectionchange', schedule);
  for (const elRoot of [ui.messages, document.getElementById('fp-body'), document.getElementById('tm-feed')]) {
    elRoot?.addEventListener('mousedown', (e) => { if (e.button === 0) { selecting = true; bar.hidden = true; } });
  }
  document.addEventListener('mouseup', () => { if (selecting) { selecting = false; schedule(); } });
  const follow = () => { if (!bar.hidden) schedule(); };
  ui.scroller.addEventListener('scroll', follow, { passive: true });
  window.addEventListener('resize', follow);
}
