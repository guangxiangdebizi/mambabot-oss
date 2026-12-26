// Polymorphic 4-slot layout renderer: renders composer_bar, composer_plus, topbar_tools, and
// topbar_menu strictly from uiConfig.layout[getSurface()] + widget-state bus.
// Zero hardcoded panel DOM bindings, zero MutationObserver hacks, zero !important CSS overrides.
import { el } from './dom.js';
import { icon } from './icons.js';
import {
  WIDGET_MAP, evaluateSlotItemVisible, getRuntimeFacts,
  getSurface, getWidgetState, onSurfaceChange, onWidgetStateChange, runWidget, setFocusWidgetHandler,
} from './widget-registry.js';
import { getUiConfig, isModuleAvailable, isModuleEnabled, onLifecycleChange, onUiConfigChange } from './ui-prefs.js';
import { openMenu } from './popover-ui.js';
import { trackEvent } from './behavior.js';

const $ = (id) => document.getElementById(id);

let h = {};
let rafId = 0;
let overflowObs = null;

function isWidgetPermitted(id) {
  const def = WIDGET_MAP[id];
  if (!def) return false;
  if (def.module && !isModuleEnabled(def.module)) return false;
  if (!def.module && def.requires && !isModuleAvailable(def.requires)) return false;
  if (def.runtimeFeature && h.runtimeFeature && !h.runtimeFeature(def.runtimeFeature)) return false;
  return true;
}

function activeLayoutFor(surface = getSurface()) {
  const cfg = getUiConfig();
  return cfg.layout?.[surface] || { composer_bar: [], composer_plus: [], topbar_tools: [], topbar_menu: [] };
}

function visibleItemsFor(slotId, surface = getSurface()) {
  const items = activeLayoutFor(surface)[slotId] || [];
  const facts = getRuntimeFacts();
  return items.filter((item) => isWidgetPermitted(item.id) && evaluateSlotItemVisible(item, facts));
}

function widgetIconEl(def, st, size = 18) {
  if (typeof st.iconFactory === 'function') return st.iconFactory(size);
  return icon(def.icon, size);
}

function toMenuItem(item, slotId) {
  const def = WIDGET_MAP[item.id];
  const st = getWidgetState(item.id);
  const label = st.label || def.label;
  return {
    icon: def.icon,
    iconNode: typeof st.iconFactory === 'function' ? st.iconFactory(18) : null,
    label,
    badge: st.badge || (st.active ? '已打开' : ''),
    badgeTone: st.badgeTone || (st.active ? 'accent' : ''),
    dot: st.dot || 'none',
    disabled: Boolean(st.disabled),
    active: Boolean(st.active),
    run: (anchor) => {
      if (slotId === 'composer_plus') trackEvent('plus_menu_pick', item.id, { via: 'composer_plus' });
      else if (slotId === 'topbar_menu') trackEvent('workspace_menu_pick', item.id, { via: 'topbar_menu' });
      runWidget(item.id, anchor, slotId);
    },
  };
}

/* ---------------- 1. composer_bar ---------------- */

const drawn = new WeakMap(); // host → what its buttons were made from

/** While a reply runs the page asks for a redraw several times a second. A button replaced between
    finger down and finger up never gets its click, so one that would look the same stays. */
function hasChanged(host, surface, items) {
  const now = [surface];
  for (const item of items) now.push(item.id, item.display, ...Object.entries(getWidgetState(item.id)).flat());
  const was = drawn.get(host);
  if (was?.length === now.length && was.every((v, i) => v === now[i])) return false;
  drawn.set(host, now);
  return true;
}

function renderComposerSlot(surface) {
  const host = $('composer-slot');
  if (!host) return;
  const items = visibleItemsFor('composer_bar', surface);
  if (!hasChanged(host, surface, items)) return;
  host.hidden = items.length === 0;
  host.replaceChildren();
  const isTouch = surface === 'touch';
  for (const item of items) {
    const def = WIDGET_MAP[item.id];
    const st = getWidgetState(item.id);
    const disp = item.display || 'auto';
    const isIconOnly = disp === 'icon'
      || (disp === 'auto' && def.displayKind === 'action' && (isTouch || def.category !== 'composer'))
      || (disp === 'auto' && item.id === 'context' && isTouch)
      || (disp === 'auto' && def.displayKind === 'toggle' && !st.active);

    const btn = el('button', `w-slot-btn ${isIconOnly ? 'w-icon-btn' : 'w-pill'}${st.active ? ' is-active' : ''}${st.dot === 'danger' ? ' is-danger' : ''}`);
    btn.type = 'button';
    btn.dataset.widgetId = item.id;
    btn.dataset.slot = 'composer_bar';
    btn.dataset.tip = st.tip || def.label;
    btn.setAttribute('aria-label', st.tip || def.label);
    if (st.active !== undefined) btn.setAttribute(def.displayKind === 'toggle' ? 'aria-pressed' : 'aria-expanded', String(Boolean(st.active)));
    if (st.disabled) btn.disabled = true;

    btn.append(widgetIconEl(def, st, isIconOnly ? 17 : 15));
    if (!isIconOnly) {
      if (def.displayKind === 'metric') {
        const val = st.shortBadge || st.badge || def.short;
        if (val) btn.append(el('span', 'w-value', val));
      } else if (def.displayKind === 'toggle') {
        btn.append(el('span', 'w-value', st.shortBadge || def.short), icon('chevron-down', 12));
      } else if (def.displayKind === 'state') {
        btn.append(el('span', 'w-value', st.shortBadge || st.badge || def.short));
      } else {
        btn.append(el('span', 'w-label', st.shortLabel || def.short));
      }
    }
    if (st.dot && st.dot !== 'none' && item.id !== 'context') {
      const dot = el('span', `w-dot tone-${st.dot}${st.pulse ? ' pulse' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      btn.append(dot);
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      trackEvent('slot_click', item.id, { via: 'composer_bar' });
      runWidget(item.id, btn, 'composer_bar');
    });
    host.append(btn);
  }
  syncComposerOverflow();
}

let overflowWatch = null;

function syncComposerOverflow() {
  const host = $('composer-slot');
  if (!host) return;
  if (!overflowWatch && typeof ResizeObserver === 'function') {
    overflowWatch = new ResizeObserver(syncComposerOverflow);
    overflowWatch.observe(host);
  }
  const last = host.lastElementChild;
  const end = last ? last.getBoundingClientRect().right - host.getBoundingClientRect().left + host.scrollLeft : 0;
  host.classList.toggle('is-overflowing', end > host.clientWidth + 2);
}

/* ---------------- 2. composer_plus ---------------- */

function renderAttachTrigger(surface) {
  const btn = $('attach-btn');
  if (!btn) return;
  const items = visibleItemsFor('composer_plus', surface);
  btn.hidden = items.length === 0;
}

export function openPlusMenu(anchor) {
  const surface = getSurface();
  const visible = visibleItemsFor('composer_plus', surface);
  const items = visible.map((it) => toMenuItem(it, 'composer_plus'));
  if (items.length) items.push({ divider: true });
  if (!h.runtimeFeature || h.runtimeFeature('files')) items.push({
    icon: 'file',
    label: '把输入框文字转成 Markdown 附件',
    disabled: !$('input')?.value.trim(),
    run: () => window.dispatchEvent(new CustomEvent('mambabot:paste-as-md')),
  });
  items.push({
    icon: 'sliders',
    label: '调整按钮与菜单布局…',
    run: () => h.openLayoutEditor?.(),
  });
  openMenu(anchor, items);
}

/* ---------------- 3. topbar_tools ---------------- */

function renderTopbarTools(surface) {
  const host = $('topbar-tools');
  if (!host) return;
  const items = visibleItemsFor('topbar_tools', surface);
  const style = getUiConfig().topbar?.style || 'collapsed';
  host.hidden = items.length === 0;
  host.replaceChildren();
  for (const item of items) {
    const def = WIDGET_MAP[item.id];
    const st = getWidgetState(item.id);
    const disp = item.display || 'auto';
    const wantLabel = surface === 'desktop' && (disp === 'icon_label' || (disp === 'auto' && style === 'labeled'));
    const hasValue = def.displayKind === 'metric' || def.displayKind === 'state';
    const btn = el('button', `top-chip w-top-btn${wantLabel || (hasValue && disp !== 'icon') ? '' : ' is-icon'}${st.active ? ' is-active' : ''}${st.pulse ? ' waiting' : ''}`);
    btn.type = 'button';
    btn.dataset.widgetId = item.id;
    btn.dataset.slot = 'topbar_tools';
    btn.dataset.tip = st.tip || def.label;
    btn.dataset.tipPos = 'bottom';
    btn.setAttribute('aria-label', st.tip || def.label);
    if (st.active !== undefined) btn.setAttribute('aria-expanded', String(Boolean(st.active)));
    if (st.disabled) btn.disabled = true;

    btn.append(widgetIconEl(def, st, 18));
    if (hasValue && disp !== 'icon' && (st.shortBadge || st.badge)) {
      btn.append(el('span', 'w-value', st.shortBadge || st.badge));
    } else if (wantLabel) {
      btn.append(el('span', 'w-label top-chip-text', st.shortLabel || def.short));
    }
    if (st.dot && st.dot !== 'none' && item.id !== 'context') {
      const dot = el('span', `ws-dot${st.dot === 'warn' || st.dot === 'danger' ? ` ${st.dot}` : ''}${st.pulse ? ' pulse' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      btn.append(dot);
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      trackEvent('slot_click', item.id, { via: 'topbar_tools' });
      runWidget(item.id, btn, 'topbar_tools');
    });
    host.append(btn);
  }
}

/* ---------------- 4. topbar_menu ---------------- */

function renderTopbarMenuTrigger(surface) {
  const wsBtn = $('workspace-btn');
  const wsDot = $('workspace-dot');
  if (!wsBtn) return;
  const items = visibleItemsFor('topbar_menu', surface);
  wsBtn.hidden = items.length === 0;
  if (!items.length) return;

  let iconName = 'panels';
  // Say what is inside rather than a generic 「工具面板」: 「文件、终端、浏览器」.
  const names = items.map((x) => WIDGET_MAP[x.id]?.short).filter(Boolean);
  let tip = names.length > 4 ? `${names.slice(0, 3).join('、')} 等 ${names.length} 项` : names.join('、');
  if (items.length === 1) {
    const def = WIDGET_MAP[items[0].id];
    const st = getWidgetState(items[0].id);
    iconName = def.icon;
    tip = st.tip || def.label;
  }
  wsBtn.dataset.tip = tip;
  wsBtn.setAttribute('aria-label', tip);
  if (wsBtn.dataset.wsIcon !== iconName) {
    wsBtn.dataset.wsIcon = iconName;
    wsBtn.querySelector(':scope > svg')?.remove();
    wsBtn.prepend(icon(iconName));
  }

  let level = 'none';
  let pulse = false;
  for (const it of items) {
    const st = getWidgetState(it.id);
    if (st.dot === 'danger' || st.dot === 'warn') { level = st.dot; if (st.pulse) pulse = true; break; }
    if (st.dot === 'info' || st.active) level = 'info';
  }
  wsBtn.classList.toggle('waiting', level === 'warn' || level === 'danger');
  if (wsDot) {
    wsDot.hidden = level === 'none';
    wsDot.classList.toggle('warn', level === 'warn' || level === 'danger');
    wsDot.classList.toggle('pulse', pulse);
  }
}

function openTopbarMenu(anchor) {
  const surface = getSurface();
  const visible = visibleItemsFor('topbar_menu', surface);
  if (visible.length === 1) {
    h.onWorkspacePick?.(visible[0].id);
    runWidget(visible[0].id, anchor, 'topbar_menu');
    return;
  }
  const items = visible.map((it) => {
    const m = toMenuItem(it, 'topbar_menu');
    const origRun = m.run;
    if (origRun) m.run = (a) => { h.onWorkspacePick?.(it.id); origRun(a); };
    return m;
  });
  if (items.length) items.push({ divider: true });
  items.push({ icon: 'sliders', label: '自定义界面布局…', run: () => h.openLayoutEditor?.() });
  openMenu(anchor, items);
}

/* ---------------- Highlight AI SSE slot changes ---------------- */

export function flashChangedSlots(slotIds = []) {
  const map = { composer_bar: 'composer-slot', composer_plus: 'attach-btn', topbar_tools: 'topbar-tools', topbar_menu: 'workspace-btn' };
  for (const s of slotIds) {
    const node = $(map[s]);
    if (!node) continue;
    node.classList.remove('slot-just-changed');
    void node.offsetWidth;
    node.classList.add('slot-just-changed');
    setTimeout(() => node.classList.remove('slot-just-changed'), 1100);
  }
}

/* ---------------- Master render & wiring ---------------- */

export function renderSlots() {
  rafId = 0;
  const surface = getSurface();
  renderComposerSlot(surface);
  renderAttachTrigger(surface);
  renderTopbarTools(surface);
  renderTopbarMenuTrigger(surface);
}

export function scheduleSlotsRender() {
  if (!rafId) rafId = requestAnimationFrame(renderSlots);
}

export function initSlotRenderer(hooks) {
  h = hooks;
  setFocusWidgetHandler((id) => {
    const direct = document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`);
    if (direct && !direct.hidden) { direct.focus(); return; }
    const surface = getSurface();
    const lay = activeLayoutFor(surface);
    if (lay.topbar_menu?.some((x) => x.id === id)) { $('workspace-btn')?.focus(); return; }
    if (lay.composer_plus?.some((x) => x.id === id)) { $('attach-btn')?.focus(); }
  });

  const wsBtn = $('workspace-btn');
  wsBtn?.addEventListener('click', (e) => { e.stopPropagation(); openTopbarMenu(wsBtn); });

  const compSlot = $('composer-slot');
  if (compSlot && typeof ResizeObserver !== 'undefined') {
    overflowObs?.disconnect();
    overflowObs = new ResizeObserver(syncComposerOverflow);
    overflowObs.observe(compSlot);
  }

  onSurfaceChange(scheduleSlotsRender);
  onWidgetStateChange(scheduleSlotsRender);
  onLifecycleChange(scheduleSlotsRender);
  onUiConfigChange((_cfg, source, meta) => {
    scheduleSlotsRender();
    if (source === 'sse' && meta?.mutation?.diffSlots?.length) {
      requestAnimationFrame(() => flashChangedSlots(meta.mutation.diffSlots));
    }
  });
  renderSlots();
}
