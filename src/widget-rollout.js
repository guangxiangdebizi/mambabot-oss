// A widget added in a later version shows up in an owner's saved layout where the defaults put
// it, once: ui-config.json records which widgets its layout already knew, so a widget the owner
// removed later stays removed.
import { DEFAULT_LAYOUTS, SLOT_MAP, SURFACE_IDS, WIDGET_IDS } from './ui-layout-schema.js';

/** Widgets added after saved layouts started recording the widgets they knew. */
export const ROLLOUT_WIDGETS = ['voice', 'handoff', 'translate'];

/** The widget ids a saved layout already knew (null: saved before this was recorded). */
export const knownWidgets = (recorded) => (Array.isArray(recorded) ? recorded : WIDGET_IDS.filter((id) => !ROLLOUT_WIDGETS.includes(id)));

/**
 * `layout` with each widget it did not know yet placed as in the `preset` defaults (where the
 * slot has room), or null when nothing changes.
 */
export function rollOutWidgets(layout, preset, recorded) {
  const known = new Set(knownWidgets(recorded));
  const fresh = WIDGET_IDS.filter((id) => !known.has(id));
  if (!fresh.length || !layout) return null;
  const defaults = DEFAULT_LAYOUTS[preset] || DEFAULT_LAYOUTS.standard;
  const next = structuredClone(layout);
  let changed = false;
  for (const surface of SURFACE_IDS) {
    const slots = next[surface];
    if (!slots) continue;
    for (const id of fresh) {
      if (Object.values(slots).some((items) => (items || []).some((x) => x.id === id))) continue;
      for (const [slot, items] of Object.entries(defaults[surface] || {})) {
        const item = items.find((x) => x.id === id);
        const list = slots[slot] || (slots[slot] = []);
        if (!item || list.length >= (SLOT_MAP[slot]?.maxItems?.[surface] ?? Infinity)) continue;
        list.push(structuredClone(item));
        changed = true;
      }
    }
  }
  return changed ? next : null;
}
