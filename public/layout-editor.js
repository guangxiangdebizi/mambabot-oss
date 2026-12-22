// Visual dual-surface Slot x Widget Layout Editor (Settings › 外观与布局 › 按钮与菜单布局).
// Supports per-surface editing (desktop / touch), live 2-row wireframe preview, <select> slot moving,
// ↑↓ + drag reorder (sortable.js with destroy()), condition rule cycling, backend Undo & history timeline.
import { el } from './dom.js';
import { icon } from './icons.js';
import { makeSortable } from './sortable.js';
import {
  SLOT_DEFS, SLOT_IDS, WIDGET_DEFS, WIDGET_MAP, describeItemRule, getSurface,
} from './widget-registry.js';
import {
  editUiLayout, getUiConfig, getUiMeta, loadUiHistory, onUiConfigChange, resetUiConfig, undoUiConfig,
} from './ui-prefs.js';

const COMPACT_RULE_CYCLE = [
  { label: '占用 ≥75%', when: 'conditional', conditions: [{ fact: 'context_pct', op: '>=', value: '75' }, { fact: 'can_compact', op: '==', value: 'true' }] },
  { label: '占用 ≥85%', when: 'conditional', conditions: [{ fact: 'context_pct', op: '>=', value: '85' }, { fact: 'can_compact', op: '==', value: 'true' }] },
  { label: '始终显示', when: 'always', conditions: [] },
];

export function layoutEditorPane(sh) {
  const wrap = el('div', 'le-wrap');
  let editingSurface = getSurface();
  let otherSurfaceChanged = false;
  let lastChangedWidgets = new Set();
  let sortable = null;
  let historyOpen = false;
  let historyData = [];

  const scroller = () => document.getElementById('settings-body') || wrap;

  async function runOps(ops, reason) {
    try {
      await editUiLayout({ surface: editingSurface, ops, reason });
    } catch (err) {
      if (err.status !== 401) sh.toast?.(err.message);
    }
  }

  function cycleCompactRule(item, slotId) {
    const curLabel = describeItemRule(item);
    const idx = COMPACT_RULE_CYCLE.findIndex((x) => x.label === curLabel);
    const next = COMPACT_RULE_CYCLE[(idx + 1) % COMPACT_RULE_CYCLE.length];
    runOps([{
      op: 'set_rule', widget: item.id, slot: slotId,
      when: next.when, ...(next.conditions.length ? { conditions: next.conditions } : { conditions: [] }),
    }], `压缩上下文规则改为「${next.label}」`);
  }

  function buildPreview(surfLayout) {
    const box = el('div', 'le-preview');
    const topRow = el('div', 'le-prev-row');
    topRow.append(el('span', 'le-prev-tag', '顶栏'));
    for (const it of surfLayout.topbar_tools || []) {
      const w = WIDGET_MAP[it.id];
      if (!w) continue;
      const c = el('span', 'le-prev-chip');
      c.append(icon(w.icon, 12), el('span', '', w.short));
      topRow.append(c);
    }
    if ((surfLayout.topbar_menu || []).length) {
      topRow.append(el('span', 'le-prev-chip', `⊞ ${(surfLayout.topbar_menu || []).length}`));
    }

    const compRow = el('div', 'le-prev-row');
    compRow.append(el('span', 'le-prev-tag', '输入栏'));
    if ((surfLayout.composer_plus || []).length) compRow.append(el('span', 'le-prev-chip', `+ (${surfLayout.composer_plus.length})`));
    for (const it of surfLayout.composer_bar || []) {
      const w = WIDGET_MAP[it.id];
      if (!w) continue;
      const c = el('span', 'le-prev-chip');
      c.append(icon(w.icon, 12), el('span', '', w.short));
      compRow.append(c);
    }
    compRow.append(el('span', 'le-prev-chip le-prev-send', '↑ 发送'));
    box.append(topRow, compRow);
    return box;
  }

  function buildRow(item, slotId, idx, total) {
    const w = WIDGET_MAP[item.id];
    const row = el('div', `le-row${lastChangedWidgets.has(item.id) ? ' ui-just-changed' : ''}`);
    row.dataset.sortId = item.id;
    row.dataset.leFocus = `${slotId}:${item.id}`;

    const grip = el('span', 'le-grip');
    grip.title = '拖动排序或跨槽移动';
    grip.append(icon('grip', 15));

    const ico = el('span', 'le-ico');
    ico.append(icon(w.icon, 15));

    const name = el('span', 'le-name');
    name.append(el('span', 'le-name-text', w.label));
    row.append(grip, ico, name);

    if (w.supportsRule) {
      const ruleBtn = el('button', 'le-rule-btn', describeItemRule(item) || '条件');
      ruleBtn.type = 'button';
      ruleBtn.title = '点击切换显示条件';
      ruleBtn.addEventListener('click', () => cycleCompactRule(item, slotId));
      name.append(ruleBtn);
    }

    const sel = el('select', 'le-select');
    sel.setAttribute('aria-label', `${w.label} 所在位置`);
    for (const s of SLOT_DEFS) {
      const o = el('option', '', s.title);
      o.value = s.id;
      if (s.id === slotId) o.selected = true;
      sel.append(o);
    }
    const hidOpt = el('option', '', '隐藏（保留 / 与 ⌘K）');
    hidOpt.value = 'hidden';
    sel.append(hidOpt);
    sel.addEventListener('change', () => {
      if (sel.value === 'hidden') runOps([{ op: 'remove', widget: item.id, slot: slotId }], `隐藏「${w.label}」`);
      else if (sel.value !== slotId) runOps([{ op: 'place', widget: item.id, slot: sel.value, fromSlot: slotId, mode: 'move' }], `将「${w.label}」移至${SLOT_DEFS.find((x) => x.id === sel.value)?.title}`);
    });
    row.append(sel);

    const mv = el('div', 'le-mv');
    const up = el('button', '');
    up.type = 'button';
    up.setAttribute('aria-label', `上移 ${w.label}`);
    up.disabled = idx === 0;
    up.append(icon('chevron-up', 14));
    up.addEventListener('click', () => {
      const ids = (getUiConfig().layout?.[editingSurface]?.[slotId] || []).map((x) => x.id);
      if (idx <= 0) return;
      [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
      runOps([{ op: 'reorder', slot: slotId, order: ids }], `调整「${w.label}」顺序`);
    });
    const down = el('button', '');
    down.type = 'button';
    down.setAttribute('aria-label', `下移 ${w.label}`);
    down.disabled = idx >= total - 1;
    down.append(icon('chevron-down', 14));
    down.addEventListener('click', () => {
      const ids = (getUiConfig().layout?.[editingSurface]?.[slotId] || []).map((x) => x.id);
      if (idx >= ids.length - 1) return;
      [ids[idx], ids[idx + 1]] = [ids[idx + 1], ids[idx]];
      runOps([{ op: 'reorder', slot: slotId, order: ids }], `调整「${w.label}」顺序`);
    });
    mv.append(up, down);
    row.append(mv);
    return row;
  }

  async function refreshHistory() {
    try {
      const res = await loadUiHistory();
      historyData = res.history || [];
    } catch { historyData = []; }
    render();
  }

  function render() {
    const scr = scroller();
    const savedScroll = scr.scrollTop;
    const focusedKey = document.activeElement?.closest?.('[data-le-focus]')?.dataset.leFocus || null;

    sortable?.destroy?.();
    sortable = null;
    wrap.replaceChildren();

    const cfg = getUiConfig();
    const meta = getUiMeta();
    const curDevice = getSurface();
    const surfLayout = cfg.layout?.[editingSurface] || { composer_bar: [], composer_plus: [], topbar_tools: [], topbar_menu: [] };

    // 1. Surface switcher + Undo / Reset controls
    const bar = el('div', 'le-bar');
    const seg = el('div', 'seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', '选择要定制的设备端型');
    for (const [id, text] of [['desktop', curDevice === 'desktop' ? '桌面端（当前）' : '桌面端'], ['touch', curDevice === 'touch' ? '手机 / 触屏（当前）' : '手机 / 触屏']]) {
      const b = el('button', '', text);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(editingSurface === id));
      if (otherSurfaceChanged && id !== editingSurface) b.append(el('span', 'le-surf-dot'));
      b.addEventListener('click', () => {
        if (editingSurface === id) return;
        editingSurface = id;
        otherSurfaceChanged = false;
        render();
      });
      seg.append(b);
    }

    const acts = el('div', 'le-bar-acts');
    const undoBtn = el('button', 'btn btn-ghost btn-sm', meta.undoDepth ? `撤销 (${meta.undoDepth})` : '撤销');
    undoBtn.type = 'button';
    undoBtn.disabled = !meta.canUndo;
    undoBtn.addEventListener('click', () => undoUiConfig().catch((err) => sh.toast?.(err.message)));
    const resetBtn = el('button', 'btn btn-ghost btn-sm', '恢复本端默认');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => resetUiConfig(editingSurface).catch((err) => sh.toast?.(err.message)));
    acts.append(undoBtn, resetBtn);
    bar.append(seg, acts);
    wrap.append(bar);

    // 2. Live 2-row wireframe preview
    wrap.append(buildPreview(surfLayout));

    // 3. 4 draggable Slot groups
    const placedIds = new Set();
    const groupsHost = el('div', 'le-wrap');
    for (const slotDef of SLOT_DEFS) {
      const list = surfLayout[slotDef.id] || [];
      for (const it of list) placedIds.add(it.id);
      const cap = slotDef.maxItems[editingSurface];
      const grp = el('div', 'le-group');
      const head = el('div', 'le-group-head');
      head.append(
        el('span', 'le-group-title', slotDef.title),
        el('span', 'le-group-cap', `${list.length} / ${cap}`),
      );
      const listEl = el('div', 'le-slot-list');
      listEl.dataset.sortGroup = 'layout-slots';
      listEl.dataset.slotId = slotDef.id;
      if (!list.length) {
        listEl.append(el('p', 'le-empty', '暂无控件（可从下方移入或拖动到此）'));
      } else {
        list.forEach((it, i) => listEl.append(buildRow(it, slotDef.id, i, list.length)));
      }
      grp.append(head, listEl);
      groupsHost.append(grp);
    }
    wrap.append(groupsHost);

    sortable = makeSortable(groupsHost, {
      handle: '.le-grip',
      scroller: scr,
      onEnd: (listEl, ids, { id, from }) => {
        if (!ids) return;
        const toSlot = listEl.dataset.slotId;
        const fromSlot = from?.dataset?.slotId;
        if (toSlot === fromSlot) {
          runOps([{ op: 'reorder', slot: toSlot, order: ids }], '调整控件顺序');
        } else {
          const ops = [
            { op: 'place', widget: id, slot: toSlot, fromSlot, mode: 'move' },
            { op: 'reorder', slot: toSlot, order: ids },
          ];
          runOps(ops, `移动「${WIDGET_MAP[id]?.label || id}」`);
        }
      },
    });

    // 4. Hidden widgets (collapsed by default; always reachable via / & Cmd+K)
    const hiddenWidgets = WIDGET_DEFS.filter((w) => !placedIds.has(w.id));
    if (hiddenWidgets.length) {
      const det = el('details', 'le-hidden-details');
      det.append(el('summary', '', `已隐藏控件（${hiddenWidgets.length} 个 · 仍可通过 / 与 ⌘K 直达）`));
      const listEl = el('div', 'le-slot-list');
      for (const w of hiddenWidgets) {
        const row = el('div', 'le-row');
        const ico = el('span', 'le-ico');
        ico.append(icon(w.icon, 15));
        const name = el('span', 'le-name', w.label);
        const sel = el('select', 'le-select');
        sel.setAttribute('aria-label', `将 ${w.label} 添加到槽位`);
        const ph = el('option', '', '放到…');
        ph.value = '';
        ph.selected = true;
        sel.append(ph);
        for (const s of SLOT_DEFS) {
          const o = el('option', '', s.title);
          o.value = s.id;
          sel.append(o);
        }
        sel.addEventListener('change', () => {
          if (!sel.value) return;
          runOps([{ op: 'place', widget: w.id, slot: sel.value, mode: 'move' }], `将「${w.label}」放到${SLOT_DEFS.find((x) => x.id === sel.value)?.title}`);
        });
        row.append(ico, name, sel);
        listEl.append(row);
      }
      det.append(listEl);
      wrap.append(det);
    }

    // 5. Recent change history timeline (backend 30-step Undo stack)
    const histDet = el('details', 'le-hidden-details');
    histDet.open = historyOpen;
    const histSum = el('summary', '', `最近变更历史${meta.undoDepth ? `（${meta.undoDepth} 步可回滚）` : ''}`);
    histDet.append(histSum);
    histDet.addEventListener('toggle', () => {
      historyOpen = histDet.open;
      if (historyOpen) refreshHistory();
    });
    if (historyOpen) {
      const hl = el('div', 'le-hist-list');
      if (!historyData.length) hl.append(el('p', 'sheet-muted', '暂无历史快照。每次手动修改或 AI 调整布局都会自动存档。'));
      else {
        for (const item of historyData.slice(0, 12)) {
          const row = el('div', 'le-hist-row');
          const m = el('div', 'le-hist-meta');
          m.append(
            el('strong', '', item.reason || `版本 #${item.rev}`),
            el('span', '', `#${item.rev} · ${item.actor === 'ai' ? 'AI 实时调整' : '手动调整'}`),
          );
          const rb = el('button', 'btn btn-ghost btn-sm', '回到此版');
          rb.type = 'button';
          rb.addEventListener('click', () => undoUiConfig({ targetRev: item.rev }).then(refreshHistory).catch((e) => sh.toast?.(e.message)));
          row.append(m, rb);
          hl.append(row);
        }
      }
      histDet.append(hl);
    }
    wrap.append(histDet);

    requestAnimationFrame(() => {
      scr.scrollTop = savedScroll;
      if (focusedKey) wrap.querySelector(`[data-le-focus="${CSS.escape(focusedKey)}"] select, [data-le-focus="${CSS.escape(focusedKey)}"] button`)?.focus();
    });
  }

  let prevLayoutSnap = structuredClone(getUiConfig().layout);
  const off = onUiConfigChange((nextCfg, source, info) => {
    if (source === 'sse') {
      const changed = new Set();
      const surf = editingSurface;
      for (const sid of SLOT_IDS) {
        const before = JSON.stringify(prevLayoutSnap?.[surf]?.[sid] || []);
        const after = JSON.stringify(nextCfg.layout?.[surf]?.[sid] || []);
        if (before !== after) {
          for (const it of nextCfg.layout?.[surf]?.[sid] || []) changed.add(it.id);
        }
      }
      const other = surf === 'desktop' ? 'touch' : 'desktop';
      if (info?.mutation?.affectedSurfaces?.includes(other) && !info.mutation.affectedSurfaces.includes(surf)) {
        otherSurfaceChanged = true;
      }
      lastChangedWidgets = changed;
      setTimeout(() => { lastChangedWidgets = new Set(); }, 1600);
    }
    prevLayoutSnap = structuredClone(nextCfg.layout);
    render();
  });

  render();
  wrap._cleanup = () => {
    sortable?.destroy?.();
    off();
  };
  return wrap;
}
