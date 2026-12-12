// Layouts saved before v0.23 carried duplicate entries: 额度与用量 and 设置 in the + menu as well as
// the sidebar, 旁路提问 in both the + menu and the top-right menu, Git and 工作台 twice in 专业极客.
// Two paths to the same thing make the owner wonder whether they differ, so each widget now has
// one place per surface. This runs once per saved file (the envelope records `layoutVersion`):
//   1. a slot still equal to a preset's old default becomes that preset's new default;
//   2. a widget left in more than one slot of a surface stays in one: a resident slot (the input
//      bar, the top bar) first, otherwise its home menu, otherwise the first slot it is in.
// Slots the owner arranged themselves keep their order and contents, apart from rule 2.
import { DEFAULT_LAYOUTS, SLOT_IDS, SURFACE_IDS, WIDGET_MAP } from './ui-layout-schema.js';

export const LAYOUT_VERSION = 2;

// The old defaults, as id lists: [composer_bar, composer_plus, topbar_tools, topbar_menu].
const OLD = {
  simple: {
    desktop: [[], ['upload', 'slash', 'context', 'compact', 'usage', 'settings'], ['notify'], ['files']],
    touch: [[], ['upload', 'slash', 'context', 'compact', 'usage', 'settings'], ['notify'], ['files']],
  },
  standard: {
    desktop: [[], ['upload', 'slash', 'perm', 'side', 'context', 'compact', 'usage', 'settings'], ['notify'], ['files', 'terminal', 'browser', 'side']],
    touch: [[], ['upload', 'slash', 'perm', 'side', 'context', 'compact', 'usage', 'settings'], ['notify'], ['files', 'terminal', 'browser', 'side']],
  },
  pro: {
    desktop: [['perm', 'context', 'compact'], ['upload', 'slash', 'git', 'workbench', 'usage', 'settings'], ['files', 'terminal', 'browser', 'side', 'notify'], ['git', 'tasks', 'monitor']],
    touch: [['context'], ['upload', 'slash', 'perm', 'compact', 'git', 'side', 'usage', 'settings'], ['notify'], ['files', 'terminal', 'browser', 'side', 'git']],
  },
};

const RESIDENT = ['composer_bar', 'topbar_tools'];
const clone = (v) => structuredClone(v);

/** The menu a widget belongs in when it is not resident: + for what acts on the message. */
export function homeMenu(id) {
  const cat = WIDGET_MAP[id]?.category;
  return cat === 'composer' || id === 'side' ? 'composer_plus' : 'topbar_menu';
}

const plainIds = (list) => (list.every((x) => Object.keys(x).length === 1) ? list.map((x) => x.id).join(',') : null);

/**
 * Keeps each widget in one slot of a surface layout (mutates it). Returns the ids that were in
 * more than one slot.
 */
export function dedupeSurface(surface) {
  const where = new Map();
  for (const slot of SLOT_IDS) {
    for (const item of surface[slot] || []) {
      if (!where.has(item.id)) where.set(item.id, []);
      where.get(item.id).push(slot);
    }
  }
  const merged = [];
  for (const [id, slots] of where) {
    if (slots.length < 2) continue;
    const keep = slots.find((s) => RESIDENT.includes(s)) || (slots.includes(homeMenu(id)) ? homeMenu(id) : slots[0]);
    for (const s of slots) if (s !== keep) surface[s] = surface[s].filter((x) => x.id !== id);
    merged.push(id);
  }
  return merged;
}

/** Applies the cleanup above to a normalized layout; returns { layout, changed }. */
export function migrateLayout(layout, preset = 'standard') {
  const next = clone(layout);
  const order = [preset, ...Object.keys(OLD).filter((p) => p !== preset)].filter((p) => OLD[p]);
  for (const surface of SURFACE_IDS) {
    const cur = next[surface];
    if (!cur) continue;
    SLOT_IDS.forEach((slot, i) => {
      const ids = plainIds(cur[slot] || []);
      if (ids === null) return;
      const from = order.find((p) => OLD[p][surface][i].join(',') === ids);
      if (from) cur[slot] = clone(DEFAULT_LAYOUTS[from][surface][slot]);
    });
    dedupeSurface(cur);
  }
  return { layout: next, changed: JSON.stringify(next) !== JSON.stringify(layout) };
}
