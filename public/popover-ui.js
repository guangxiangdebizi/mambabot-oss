// Shared Top-Layer interactive Toast (never hidden behind <dialog>!), smart-anchored Popover,
// and rich Menu with live badges, custom icon nodes & native in-place submenu drilldown.
import { icon } from './icons.js';
import { el } from './dom.js';

const $ = (id) => document.getElementById(id);

let popAnchor = null;
let popAnchorIs = ''; // how to find the anchor again after its list or bar was redrawn
let shownPop = null;
let menuStack = [];
let menuAnchor = null;
let onCloseExtra = null;
let toastTimer = null;
let toastPaused = false;
let toastRemaining = 0;
let toastStartedAt = 0;

export function initPopoverUi({ onClose = null } = {}) {
  onCloseExtra = onClose;
  // The anchor moves with the window and the keyboard. A hidden one has nothing left to open from.
  window.addEventListener('resize', () => { if (!repositionPop()) closePops(); });
  const t = $('toast');
  if (t) {
    t.addEventListener('pointerenter', pauseToast);
    t.addEventListener('pointerleave', resumeToast);
    t.addEventListener('focusin', pauseToast);
    t.addEventListener('focusout', resumeToast);
  }
}

/* ---------------- Top-Layer interactive Toast ---------------- */

function hideToast() {
  const t = $('toast');
  if (!t) return;
  clearTimeout(toastTimer);
  toastTimer = null;
  toastPaused = false;
  try { if (t.matches(':popover-open')) t.hidePopover(); } catch { /* fallback */ }
  t.hidden = true;
  t.classList.remove('has-action');
}

function scheduleToastHide(ms) {
  clearTimeout(toastTimer);
  toastRemaining = ms;
  toastStartedAt = Date.now();
  toastTimer = setTimeout(hideToast, ms);
}

function pauseToast() {
  if (!toastTimer || toastPaused) return;
  toastPaused = true;
  clearTimeout(toastTimer);
  toastTimer = null;
  toastRemaining = Math.max(1200, toastRemaining - (Date.now() - toastStartedAt));
}

function resumeToast() {
  if (!toastPaused) return;
  toastPaused = false;
  scheduleToastHide(toastRemaining || 2500);
}

/**
 * Displays a Top-Layer toast (floats above open <dialog> modals).
 * `opts`: { duration?: number, actionLabel?: string, onAction?: () => void }
 */
export function toast(text, opts = {}) {
  const t = $('toast');
  if (!t) return;
  const hasAction = Boolean(opts?.actionLabel && typeof opts?.onAction === 'function');
  const duration = Number(opts?.duration) || (hasAction ? 8000 : 2400);
  t.replaceChildren(el('span', 'toast-text', String(text || '')));
  t.classList.toggle('has-action', hasAction);
  if (hasAction) {
    const btn = el('button', 'toast-action', opts.actionLabel);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      hideToast();
      opts.onAction();
    });
    t.append(btn);
  }
  t.hidden = false;
  try {
    if (typeof t.showPopover === 'function') {
      if (t.matches(':popover-open')) t.hidePopover();
      t.showPopover();
    }
  } catch { /* fallback to fixed z-index */ }
  toastPaused = false;
  scheduleToastHide(duration);
}

/* ---------------- Popover positioning ---------------- */

const ANCHOR_KEYS = ['widgetId', 'slot', 'action', 'id', 'project', 'itemPath'];

/** A selector for the button itself or, once its list or bar has been redrawn, for its successor. */
export function anchorSelector(node) {
  if (!node) return '';
  if (node.id) return `#${CSS.escape(node.id)}`;
  const keys = ANCHOR_KEYS.filter((k) => node.dataset?.[k]);
  if (!keys.length) return '';
  const menu = node.getAttribute('aria-haspopup');
  return node.tagName.toLowerCase() + (menu ? `[aria-haspopup="${menu}"]` : '')
    + keys.map((k) => `[data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${CSS.escape(node.dataset[k])}"]`).join('');
}

/** `node` while it is on the page, else the button drawn in its place (or `node` when there is none). */
export function liveAnchor(node, selector = anchorSelector(node)) {
  return node?.isConnected ? node : (selector && document.querySelector(selector)) || node;
}

/** The anchor is gone for good, the layer is still in use: it only has to stay inside the window. */
function keepOnScreen(pop) {
  const r = pop.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - r.width - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(r.top, window.innerHeight - r.height - 8))}px`;
}

export function positionPop(pop, anchor) {
  if (!pop || !anchor) return;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth || 220;
  const h = pop.offsetHeight || 160;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  pop.style.left = `${left}px`;
  // Never cover the composer text area when opened from inside `.composer`.
  const composer = anchor.closest?.('.composer');
  if (composer) {
    const cr = composer.getBoundingClientRect();
    const topAbove = Math.max(8, cr.top - h - 8);
    pop.style.top = `${topAbove}px`;
    return;
  }
  const below = r.bottom + 6;
  pop.style.top = `${below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : below}px`;
}

/** Places the open popover again, after the window or its own content changed size; false when its anchor is hidden. */
export function repositionPop() {
  if (!shownPop) return true;
  popAnchor = liveAnchor(popAnchor, popAnchorIs);
  if (!popAnchor?.isConnected) keepOnScreen(shownPop);
  else if (popAnchor.getClientRects().length) positionPop(shownPop, popAnchor);
  else return false;
  return true;
}

export function openPop(pop, anchor) {
  closePops();
  popAnchorIs = anchorSelector(anchor);
  popAnchor = liveAnchor(anchor, popAnchorIs);
  shownPop = pop;
  pop.hidden = false;
  const scrim = $('pop-scrim');
  if (scrim) scrim.hidden = false;
  popAnchor?.setAttribute('aria-expanded', 'true');
  positionPop(pop, popAnchor);
}

export function closePops(restoreFocus = false) {
  for (const id of ['model-pop', 'menu-pop', 'ctx-pop']) {
    const n = $(id);
    if (n) n.hidden = true;
  }
  menuStack = [];
  menuAnchor = null;
  onCloseExtra?.();
  const scrim = $('pop-scrim');
  if (scrim) scrim.hidden = true;
  popAnchor = liveAnchor(popAnchor, popAnchorIs);
  if (popAnchor) {
    popAnchor.setAttribute('aria-expanded', 'false');
    if (restoreFocus && popAnchor.isConnected) popAnchor.focus();
  }
  popAnchor = null;
  shownPop = null;
}

/* ---------------- Rich Menu with native in-place Submenu ---------------- */

function renderMenuFrame(frame) {
  const menuPop = $('menu-pop');
  if (!menuPop) return;
  menuPop.replaceChildren();
  if (menuStack.length > 1 || frame.title) {
    const head = el('div', 'w-menu-head');
    if (menuStack.length > 1) {
      const back = el('button', 'w-menu-back');
      back.type = 'button';
      back.append(icon('chevron-left', 16), el('span', '', frame.backLabel || '返回'));
      back.addEventListener('click', (e) => {
        e.stopPropagation();
        menuStack.pop();
        renderMenuFrame(menuStack[menuStack.length - 1]);
        positionPop(menuPop, liveAnchor(menuAnchor));
        menuPop.querySelector('.menu-item')?.focus();
      });
      head.append(back);
    }
    if (frame.title) head.append(el('span', 'w-menu-title', frame.title));
    menuPop.append(head);
  }
  for (const item of frame.items || []) {
    if (item.divider) {
      menuPop.append(el('div', 'w-menu-divider'));
      continue;
    }
    const b = el('button', `menu-item${item.danger ? ' danger' : ''}${item.active ? ' active' : ''}`);
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    if (item.disabled) b.disabled = true;
    const icoWrap = el('span', 'w-menu-ico');
    icoWrap.append(item.iconNode ? item.iconNode : icon(item.icon || 'sparkles', 18));
    const lbl = el('span', 'w-menu-label', item.label || '');
    b.append(icoWrap, lbl);
    if (item.dot && item.dot !== 'none') {
      const d = el('span', `w-menu-dot tone-${item.dot}`);
      d.setAttribute('aria-hidden', 'true');
      b.append(d);
    }
    if (item.badge) b.append(el('span', `w-menu-badge${item.badgeTone ? ` tone-${item.badgeTone}` : ''}`, item.badge));
    if (item.submenu) b.append(icon('chevron-right', 15));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (item.submenu) {
        const sub = typeof item.submenu === 'function' ? item.submenu() : item.submenu;
        menuStack.push({ title: sub.title || item.label, backLabel: sub.backLabel || '返回', items: sub.items || [] });
        renderMenuFrame(menuStack[menuStack.length - 1]);
        positionPop(menuPop, liveAnchor(menuAnchor));
        menuPop.querySelector('.menu-item')?.focus();
        return;
      }
      closePops();
      item.run?.(menuAnchor);
    });
    menuPop.append(b);
  }
}

export function openMenu(anchor, items, opts = {}) {
  const menuPop = $('menu-pop');
  if (!menuPop) return;
  menuAnchor = anchor;
  menuStack = [{ title: opts.title || '', backLabel: opts.backLabel || '返回', items }];
  renderMenuFrame(menuStack[0]);
  openPop(menuPop, anchor);
  menuPop.querySelector('.menu-item')?.focus();
}

export function handleMenuBackKey(e) {
  const menuPop = $('menu-pop');
  if (!menuPop || menuPop.hidden || menuStack.length <= 1) return false;
  if (e.key === 'ArrowLeft' || e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    menuStack.pop();
    renderMenuFrame(menuStack[menuStack.length - 1]);
    positionPop(menuPop, liveAnchor(menuAnchor));
    menuPop.querySelector('.menu-item')?.focus();
    return true;
  }
  return false;
}
