// Shared Master-Detail / L1 -> L2 -> L3 Drilldown UI primitives for Workbench & Settings.
// Pure DOM helpers importing only dom.js & icons.js (zero business coupling, guaranteed 0 cycles).
import { el } from './dom.js';
import { icon } from './icons.js';

/**
 * Navigation stack inside a sheet body. Preserves per-level scroll position, runs `_cleanup()`
 * on pop/reset, manages header title + back button, and intercepts Escape at stack depth > 1.
 */
export function createDrillStack({ host, titleEl, backBtn, backLabelEl = null, dialog = null, onChange = null }) {
  let frames = [];

  function runCleanup(frame) {
    try { frame?.cleanup?.(); } catch { /* ignore */ }
    if (frame) frame.cleanup = null;
  }

  function syncChrome() {
    const top = frames[frames.length - 1];
    const prev = frames[frames.length - 2];
    if (titleEl && top) titleEl.textContent = top.title || '';
    const canBack = Boolean(prev);
    const parentBack = dialog?.querySelector(':scope > .sheet-head > [data-nav-back]');
    if (parentBack) {
      parentBack.hidden = canBack || !dialog.classList.contains('nav-child');
    }
    if (backBtn) {
      backBtn.hidden = !canBack;
      const lbl = top?.backLabel || prev?.title || '返回';
      const span = backLabelEl || backBtn.querySelector('span:last-child');
      if (span) span.textContent = lbl;
      backBtn.setAttribute('aria-label', `返回${lbl}`);
    }
    const head = titleEl?.closest?.('.sheet-head');
    const anyBack = canBack || Boolean(parentBack && !parentBack.hidden);
    if (head) head.classList.toggle('has-back', anyBack);
    onChange?.({ depth: frames.length, top, prev });
  }

  function mountTop(restoreScroll = false) {
    const top = frames[frames.length - 1];
    if (!top || !host) return;
    runCleanup(top);
    const node = top.render();
    top.cleanup = node?._cleanup || null;
    host.replaceChildren(node);
    syncChrome();
    if (restoreScroll) {
      requestAnimationFrame(() => { host.scrollTop = top.scrollTop || 0; });
    } else {
      host.scrollTop = 0;
    }
  }

  function reset(rootFrame) {
    for (let i = frames.length - 1; i >= 0; i -= 1) runCleanup(frames[i]);
    frames = rootFrame ? [{ ...rootFrame, scrollTop: 0, cleanup: null }] : [];
    if (frames.length) mountTop(false);
    else if (host) host.replaceChildren();
  }

  function push(frame) {
    const cur = frames[frames.length - 1];
    if (cur && host) cur.scrollTop = host.scrollTop;
    frames.push({ ...frame, scrollTop: 0, cleanup: null });
    mountTop(false);
  }

  function pop() {
    if (frames.length <= 1) return false;
    const leaving = frames.pop();
    runCleanup(leaving);
    mountTop(true);
    return true;
  }

  /** Pops back to an existing frame id (prevents A->B->A cycles when traversing Wiki links). */
  function popTo(id) {
    const idx = frames.findIndex((f) => f.id === id);
    if (idx < 0 || idx === frames.length - 1) return false;
    while (frames.length - 1 > idx) {
      const leaving = frames.pop();
      runCleanup(leaving);
    }
    mountTop(true);
    return true;
  }

  /** Replaces the top frame without growing stack depth (used when graph hops go deep). */
  function replace(frame) {
    if (!frames.length) { push(frame); return; }
    const leaving = frames.pop();
    runCleanup(leaving);
    frames.push({ ...frame, scrollTop: 0, cleanup: null });
    mountTop(false);
  }

  function rerender() {
    const top = frames[frames.length - 1];
    if (!top || !host) return;
    top.scrollTop = host.scrollTop;
    mountTop(true);
  }

  const onBack = () => pop();
  backBtn?.addEventListener('click', onBack);

  // On modal <dialog>, Chrome's CloseWatcher fires `cancel` on Escape regardless of keydown.preventDefault().
  // Intercept `cancel` in capture phase so Escape pops L3 -> L2 cleanly once without closing the dialog.
  const onCancel = (e) => {
    if (frames.length > 1) {
      e.preventDefault();
      e.stopImmediatePropagation();
      pop();
    }
  };
  dialog?.addEventListener('cancel', onCancel, true);

  return {
    reset,
    push,
    pop,
    popTo,
    replace,
    rerender,
    depth: () => frames.length,
    top: () => frames[frames.length - 1] || null,
    destroy: () => {
      for (let i = frames.length - 1; i >= 0; i -= 1) runCleanup(frames[i]);
      frames = [];
      backBtn?.removeEventListener('click', onBack);
      dialog?.removeEventListener('cancel', onCancel, true);
    },
  };
}

/**
 * Clean iOS/Linear-style directory or scannable list row.
 * Leading (checkbox) & trailing (switch/drag) sit outside `.dd-row-main` with stopPropagation.
 */
export function drillRow({
  iconName = '', leading = null, title = '', subtitle = '', value = '', dot = '',
  badge = '', badgeTone = '', trailing = null, chevron = true, cls = '', onClick = null,
} = {}) {
  const row = el('div', `dd-row${cls ? ` ${cls}` : ''}`);
  if (leading) {
    const lw = el('div', 'dd-row-lead');
    lw.append(leading);
    row.append(lw);
  }
  const main = onClick ? el('button', 'dd-row-main') : el('div', 'dd-row-main static');
  if (onClick) {
    main.type = 'button';
    main.addEventListener('click', onClick);
  }
  if (iconName) {
    const ico = el('span', 'dd-row-ico');
    ico.append(icon(iconName, 17));
    main.append(ico);
  }
  const body = el('span', 'dd-row-body');
  const titleEl = el('span', 'dd-row-title', title);
  body.append(titleEl);
  if (subtitle) body.append(el('span', 'dd-row-sub', subtitle));
  main.append(body);

  const right = el('span', 'dd-row-right');
  if (dot) {
    const d = el('span', `dd-dot tone-${dot}`);
    d.setAttribute('aria-hidden', 'true');
    right.append(d);
  }
  if (badge) right.append(el('span', `dd-badge${badgeTone ? ` tone-${badgeTone}` : ''}`, badge));
  if (value) right.append(el('span', 'dd-value', value));
  if (chevron && onClick) right.append(icon('chevron-right', 15));
  if (right.children.length) main.append(right);
  row.append(main);

  if (trailing) {
    const tw = el('div', 'dd-row-trail');
    tw.append(trailing);
    row.append(tw);
  }
  return row;
}

/** Grouped rounded list section with optional title, header action, and concise footer. */
export function drillGroup(title, rows = [], { action = null, footer = '' } = {}) {
  const sec = el('section', 'dd-group');
  if (title || action) {
    const head = el('div', 'dd-group-head');
    if (title) head.append(el('h4', 'dd-group-title', title));
    if (action) head.append(action);
    sec.append(head);
  }
  const list = el('div', 'dd-group-list');
  for (const r of rows) if (r) list.append(r);
  sec.append(list);
  const cleanups = rows.map((r) => r?._cleanup).filter(Boolean);
  if (cleanups.length) sec._cleanup = () => { for (const f of cleanups) f(); };
  if (footer) sec.append(el('p', 'dd-group-foot', footer));
  return sec;
}

/** Safe pure-DOM inline Markdown renderer for **bold** and `code` (no innerHTML). */
export function renderInlineMd(text) {
  const frag = document.createDocumentFragment();
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  const s = String(text || '');
  let last = 0;
  for (const m of s.matchAll(re)) {
    if (m.index > last) frag.append(document.createTextNode(s.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('**')) frag.append(el('strong', '', tok.slice(2, -2)));
    else frag.append(el('code', 'dd-inline-code', tok.slice(1, -1)));
    last = m.index + tok.length;
  }
  if (last < s.length) frag.append(document.createTextNode(s.slice(last)));
  return frag;
}
