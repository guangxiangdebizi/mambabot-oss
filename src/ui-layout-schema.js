// Declarative Slot x Widget layout schema, defaults, alias normalization, invariant enforcement,
// atomic layout transaction engine, and legacy field bridging. Zero local dependencies.

export const SURFACE_IDS = ['desktop', 'touch'];
export const SLOT_IDS = ['composer_bar', 'composer_plus', 'topbar_tools', 'topbar_menu'];
export const DISPLAY_MODES = ['auto', 'icon', 'icon_label', 'chip', 'menu_item'];
export const WHEN_MODES = ['auto', 'always', 'conditional'];

export const SLOT_DEFS = [
  { id: 'composer_bar', title: '输入栏快捷区', maxItems: { desktop: 6, touch: 3 }, description: '输入框底部栏（+ 与发送键之间）' },
  { id: 'composer_plus', title: '+ 号菜单', maxItems: { desktop: 20, touch: 20 }, description: '点击输入框左下角 + 弹出的菜单' },
  { id: 'topbar_tools', title: '顶栏常驻区', maxItems: { desktop: 8, touch: 3 }, description: '顶部栏右侧直接常驻的图标按钮' },
  { id: 'topbar_menu', title: '右上角折叠菜单', maxItems: { desktop: 20, touch: 20 }, description: '右上角工作区折叠按钮内的菜单项' },
];
export const SLOT_MAP = Object.fromEntries(SLOT_DEFS.map((s) => [s.id, s]));

export const SLOT_ALIASES = {
  'composer.bar': 'composer_bar', composer: 'composer_bar', input_bar: 'composer_bar', input: 'composer_bar',
  'composer.plus_menu': 'composer_plus', plus_menu: 'composer_plus', plus: 'composer_plus', attach_menu: 'composer_plus',
  topbar: 'topbar_tools', 'topbar.right': 'topbar_tools', top_bar: 'topbar_tools', header: 'topbar_tools',
  'topbar.workspace_menu': 'topbar_menu', workspace_menu: 'topbar_menu', more_menu: 'topbar_menu', overflow: 'topbar_menu',
};

const ALL_SLOTS = [...SLOT_IDS];
export const WIDGET_DEFS = [
  { id: 'upload', label: '上传文件或图片', short: '上传', icon: 'paperclip', category: 'composer', displayKind: 'action', runtimeFeature: 'files', allowedSlots: ALL_SLOTS, aliases: ['upload_file', 'attach', 'attachment'] },
  { id: 'slash', label: '插入指令 (/)', short: '指令', icon: 'slash', category: 'composer', displayKind: 'action', allowedSlots: ALL_SLOTS, aliases: ['slash_cmd', 'commands'] },
  { id: 'perm', label: '权限模式', short: '权限', icon: 'shield', category: 'composer', displayKind: 'state', runtimeFeature: 'session', allowedSlots: ALL_SLOTS, aliases: ['permission_mode', 'permission', 'permissions'] },
  { id: 'context', label: '上下文与花费', short: '上下文', icon: 'gauge', category: 'composer', displayKind: 'metric', runtimeFeature: 'session', allowedSlots: ALL_SLOTS, aliases: ['context_meter', 'ctx', 'status'] },
  { id: 'compact', label: '压缩上下文', short: '压缩', icon: 'collapse', category: 'composer', displayKind: 'action', runtimeFeature: 'compact', supportsRule: true, defaultWhen: 'conditional', defaultConditions: [{ fact: 'context_pct', op: '>=', value: 75 }, { fact: 'can_compact', op: '==', value: true }], allowedSlots: ALL_SLOTS, aliases: ['compact_action', 'compress'] },
  { id: 'handoff', label: '写交接文档', short: '交接', icon: 'file-text', category: 'composer', displayKind: 'action', runtimeFeature: 'session', allowedSlots: ALL_SLOTS, aliases: ['handoff_doc', 'write_handoff', '交接文档'] },
  { id: 'model', label: '模型与推理强度', short: '模型', icon: 'sliders', category: 'composer', displayKind: 'state', allowedSlots: ALL_SLOTS, aliases: ['model_picker', 'composer_model'] },
  { id: 'translate', label: '发送前翻译', short: '翻译', icon: 'languages', category: 'composer', displayKind: 'toggle', allowedSlots: ALL_SLOTS, aliases: ['translate_on_send', 'translation', '翻译'] },
  { id: 'voice', label: '语音输入', short: '语音', icon: 'mic', category: 'composer', displayKind: 'action', allowedSlots: ALL_SLOTS, aliases: ['mic', 'microphone', 'speech', 'dictation'] },
  { id: 'files', label: '文件与阅读器', short: '文件', icon: 'folder', category: 'panel', displayKind: 'action', module: 'files', allowedSlots: ALL_SLOTS, aliases: ['files_panel', 'file', 'reader'] },
  { id: 'terminal', label: '终端面板', short: '终端', icon: 'terminal', category: 'panel', displayKind: 'action', module: 'terminal', allowedSlots: ALL_SLOTS, aliases: ['terminal_panel', 'term'] },
  { id: 'browser', label: '云端浏览器', short: '浏览器', icon: 'globe', category: 'panel', displayKind: 'action', module: 'browser', requires: 'browser', allowedSlots: ALL_SLOTS, aliases: ['browser_panel'] },
  { id: 'side', label: '旁路提问 (/btw)', short: '提问', icon: 'question', category: 'panel', displayKind: 'action', module: 'side', runtimeFeature: 'btw', allowedSlots: ALL_SLOTS, aliases: ['side_panel', 'btw'] },
  { id: 'git', label: 'Git 与文件快照', short: 'Git', icon: 'git-branch', category: 'panel', displayKind: 'action', allowedSlots: ALL_SLOTS, aliases: ['git_panel', 'checkpoints'] },
  { id: 'workbench', label: '效率工作台', short: '工作台', icon: 'layers', category: 'workbench', displayKind: 'action', allowedSlots: ALL_SLOTS, aliases: ['center'] },
  { id: 'daily', label: '每日任务', short: '每日', icon: 'calendar', category: 'workbench', displayKind: 'action', module: 'daily', requires: 'planner', allowedSlots: ALL_SLOTS, aliases: ['today'] },
  { id: 'todos', label: '待办清单', short: '待办', icon: 'todo', category: 'workbench', displayKind: 'action', module: 'todos', allowedSlots: ALL_SLOTS, aliases: ['todo'] },
  { id: 'memory', label: '共享协作记忆', short: '记忆', icon: 'sparkles', category: 'workbench', displayKind: 'action', module: 'memory', allowedSlots: ALL_SLOTS, aliases: ['memories'] },
  { id: 'tasks', label: '定时任务', short: '定时', icon: 'clock', category: 'workbench', displayKind: 'action', module: 'tasks', allowedSlots: ALL_SLOTS, aliases: ['schedule', 'cron'] },
  { id: 'monitor', label: '设备监控', short: '监控', icon: 'monitor', category: 'workbench', displayKind: 'action', module: 'monitor', requires: 'monitor', allowedSlots: ALL_SLOTS, aliases: ['devices'] },
  { id: 'notify', label: '通知中心', short: '通知', icon: 'bell', category: 'system', displayKind: 'action', allowedSlots: ALL_SLOTS, aliases: ['notifications', 'notification'] },
  { id: 'usage', label: '额度与用量', short: '额度', icon: 'gauge', category: 'system', displayKind: 'action', allowedSlots: ALL_SLOTS, aliases: ['usage_dashboard', 'quota'] },
  { id: 'settings', label: '系统设置', short: '设置', icon: 'settings', category: 'system', displayKind: 'action', allowedSlots: ALL_SLOTS, aliases: ['preferences', 'config'] },
];

export const WIDGET_IDS = WIDGET_DEFS.map((w) => w.id);
export const WIDGET_MAP = Object.fromEntries(WIDGET_DEFS.map((w) => [w.id, w]));
export const WIDGET_ALIASES = Object.fromEntries(WIDGET_DEFS.flatMap((w) => (w.aliases || []).map((a) => [a, w.id])));
export const LEGACY_TOPBAR_PANEL_IDS = ['files', 'terminal', 'browser', 'side'];

export const CONDITION_FACTS = {
  context_pct: { type: 'number', min: 0, max: 100, description: '当前对话上下文占用百分比 (0-100)' },
  run_state: { type: 'enum', values: ['idle', 'running', 'stopping'], description: '当前对话运行状态' },
  has_conversation: { type: 'boolean', description: '当前是否已打开对话' },
  can_compact: { type: 'boolean', description: '当前引擎与会话是否支持压缩上下文' },
  has_unread_notify: { type: 'boolean', description: '是否存在未读通知' },
  lifecycle_stage: { type: 'enum', values: ['onboarding', 'familiar', 'veteran'], description: '当前用户使用成熟度阶段' },
};
export const CONDITION_FACT_IDS = Object.keys(CONDITION_FACTS);
export const CONDITION_OPS = ['==', '!=', '>=', '<=', '>', '<', 'in'];

const it = (id, extra) => (extra ? { id, ...extra } : { id });

// Each widget has one place per preset and surface: Settings and plan usage are reached from the
// sidebar's 设置 row (not the + menu), panels from the top-right menu, and 旁路提问 from the + menu.
export const DEFAULT_LAYOUTS = {
  simple: {
    desktop: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files')],
    },
    touch: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files')],
    },
  },
  standard: {
    desktop: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('perm'), it('side'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files'), it('terminal'), it('browser')],
    },
    touch: {
      composer_bar: [it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('perm'), it('side'), it('context'), it('compact'), it('handoff')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files'), it('terminal'), it('browser')],
    },
  },
  pro: {
    desktop: {
      composer_bar: [it('perm'), it('context'), it('compact'), it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('handoff')],
      topbar_tools: [it('files'), it('terminal'), it('browser'), it('side'), it('notify')],
      topbar_menu: [it('git'), it('tasks'), it('monitor')],
    },
    touch: {
      composer_bar: [it('context'), it('translate'), it('voice', { display: 'icon' })],
      composer_plus: [it('upload'), it('slash'), it('perm'), it('compact'), it('handoff'), it('side')],
      topbar_tools: [it('notify')],
      topbar_menu: [it('files'), it('terminal'), it('browser'), it('git')],
    },
  },
};

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => structuredClone(v);

function fail(code, message, extra = {}) {
  const err = new Error(message);
  err.status = 400;
  err.extra = { code, ...extra };
  return err;
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function didYouMean(raw, candidates) {
  const q = String(raw || '').toLowerCase();
  if (!q) return [];
  return candidates
    .map((c) => ({ c, d: c.includes(q) || q.includes(c) ? 0 : editDistance(q, c) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(x.c.length / 2)))
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((x) => x.c);
}

export function resolveSlotId(raw) {
  const s = String(raw || '').trim();
  if (SLOT_MAP[s]) return { id: s, aliased: false };
  if (SLOT_ALIASES[s]) return { id: SLOT_ALIASES[s], aliased: true };
  return { id: null, aliased: false };
}

export function resolveWidgetId(raw) {
  const s = String(raw || '').trim();
  if (WIDGET_MAP[s]) return { id: s, aliased: false };
  if (WIDGET_ALIASES[s]) return { id: WIDGET_ALIASES[s], aliased: true };
  return { id: null, aliased: false };
}

export function parseCondition(raw, { strict = false, opIndex } = {}) {
  if (!isObj(raw)) {
    if (strict) throw fail('INVALID_CONDITION', '条件项必须是对象', { opIndex, allowedFacts: CONDITION_FACT_IDS });
    return null;
  }
  const fact = String(raw.fact || '').trim();
  const spec = CONDITION_FACTS[fact];
  if (!spec) {
    if (strict) throw fail('INVALID_CONDITION', `不支持的条件因子：${fact}`, { opIndex, allowedFacts: CONDITION_FACT_IDS });
    return null;
  }
  const op = String(raw.op || '').trim();
  if (!CONDITION_OPS.includes(op)) {
    if (strict) throw fail('INVALID_CONDITION', `不支持的运算符：${op}`, { opIndex, fact, allowedOps: CONDITION_OPS });
    return null;
  }
  const rawVal = raw.value;
  let value;
  if (op === 'in') {
    const arr = Array.isArray(rawVal) ? rawVal.map((x) => String(x).trim()) : String(rawVal ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!arr.length || (spec.type === 'enum' && arr.some((x) => !spec.values.includes(x)))) {
      if (strict) throw fail('INVALID_CONDITION', `条件 ${fact} in 值无效`, { opIndex, fact, allowedValues: spec.values });
      return null;
    }
    value = arr;
  } else if (spec.type === 'number') {
    const n = Number(rawVal);
    if (!Number.isFinite(n) || n < spec.min || n > spec.max) {
      if (strict) throw fail('INVALID_CONDITION', `条件 ${fact} 需要 ${spec.min}–${spec.max} 的数字`, { opIndex, fact });
      return null;
    }
    value = Math.round(n);
  } else if (spec.type === 'boolean') {
    if (rawVal === true || rawVal === 'true') value = true;
    else if (rawVal === false || rawVal === 'false') value = false;
    else {
      if (strict) throw fail('INVALID_CONDITION', `条件 ${fact} 需要 true 或 false`, { opIndex, fact });
      return null;
    }
  } else {
    const s = String(rawVal ?? '').trim();
    if (!spec.values.includes(s)) {
      if (strict) throw fail('INVALID_CONDITION', `条件 ${fact} 必须是 ${spec.values.join(' / ')}`, { opIndex, fact, allowedValues: spec.values });
      return null;
    }
    value = s;
  }
  return { fact, op, value };
}

export function normalizeSlotItem(raw, { strict = false } = {}) {
  const input = typeof raw === 'string' ? { id: raw } : raw;
  if (!isObj(input)) {
    if (strict) throw fail('UNKNOWN_WIDGET', '槽位项格式无效', { allowedWidgets: WIDGET_IDS });
    return null;
  }
  const { id } = resolveWidgetId(input.id || input.widget);
  if (!id) {
    if (strict) {
      throw fail('UNKNOWN_WIDGET', `不支持的控件：${String(input.id || input.widget || '')}`, {
        didYouMean: didYouMean(input.id || input.widget, WIDGET_IDS),
        allowedWidgets: Object.fromEntries(WIDGET_DEFS.map((w) => [w.id, w.label])),
      });
    }
    return null;
  }
  const out = { id };
  const whenRaw = input.when ?? input.visibility;
  if (whenRaw && whenRaw !== 'auto') {
    if (WHEN_MODES.includes(whenRaw)) out.when = whenRaw;
    else if (strict) throw fail('INVALID_CONDITION', `when 必须是 ${WHEN_MODES.join(' / ')}`);
  }
  const condRaw = input.conditions ?? input.onlyWhen;
  if (Array.isArray(condRaw) && condRaw.length) {
    const parsed = condRaw.slice(0, 4).map((c) => parseCondition(c, { strict })).filter(Boolean);
    if (parsed.length) {
      out.when = 'conditional';
      out.conditions = parsed;
    }
  }
  const dispRaw = input.display ?? input.presentation;
  if (dispRaw && dispRaw !== 'auto') {
    if (DISPLAY_MODES.includes(dispRaw)) out.display = dispRaw;
    else if (strict) throw fail('INVALID_PRESENTATION', `display 必须是 ${DISPLAY_MODES.join(' / ')}`);
  }
  return out;
}

export function normalizeSurfaceLayout(raw, fallback, { strict = false } = {}) {
  const out = clone(fallback);
  if (!isObj(raw)) {
    if (strict && raw !== undefined) throw fail('INVALID_LAYOUT', '端型布局必须是对象');
    return out;
  }
  for (const [k, arr] of Object.entries(raw)) {
    const { id: slotId } = resolveSlotId(k);
    if (!slotId) {
      if (strict) throw fail('UNKNOWN_SLOT', `不支持的槽位：${k}`, { allowedSlots: Object.fromEntries(SLOT_DEFS.map((s) => [s.id, s.title])) });
      continue;
    }
    if (!Array.isArray(arr)) {
      if (strict) throw fail('INVALID_LAYOUT', `槽位 ${slotId} 必须是数组`);
      continue;
    }
    const seen = new Set();
    const list = [];
    for (const item of arr) {
      const norm = normalizeSlotItem(item, { strict });
      if (!norm || seen.has(norm.id)) continue;
      seen.add(norm.id);
      list.push(norm);
    }
    out[slotId] = list;
  }
  return out;
}

export function assertLayoutInvariants(layout, { strict = false } = {}) {
  const warnings = [];
  for (const surface of SURFACE_IDS) {
    const surf = layout[surface];
    if (!surf) continue;
    for (const slotDef of SLOT_DEFS) {
      const list = surf[slotDef.id] || [];
      const cap = slotDef.maxItems[surface];
      if (list.length > cap) {
        if (strict) {
          const fallbackSlot = slotDef.id === 'composer_bar' ? 'composer_plus' : 'topbar_menu';
          throw fail('SLOT_CAPACITY_EXCEEDED', `${surface === 'touch' ? '手机/触屏端' : '桌面端'}的「${slotDef.title}」最多容纳 ${cap} 个控件（当前 ${list.length} 个）`, {
            surface, slot: slotDef.id, maxItems: cap, currentItems: list.map((x) => x.id),
            hint: `请把超出部分移入 ${fallbackSlot}，避免窄屏挤压或溢出。`,
          });
        }
        surf[slotDef.id] = list.slice(0, cap);
        warnings.push({ code: 'TRIMMED_OVERFLOW', surface, slot: slotDef.id });
      }
    }
  }
  return warnings;
}

export function normalizeLayout(raw, fallback = DEFAULT_LAYOUTS.standard, { strict = false } = {}) {
  const base = clone(fallback);
  if (!isObj(raw)) {
    if (strict && raw !== undefined) throw fail('INVALID_LAYOUT', 'layout 配置必须是对象');
    return base;
  }
  for (const surface of SURFACE_IDS) {
    if (raw[surface] !== undefined) base[surface] = normalizeSurfaceLayout(raw[surface], base[surface], { strict });
  }
  assertLayoutInvariants(base, { strict });
  return base;
}

/** Sync legacy topbar.pinned / composer.showPermChip / showModelLabel from layout.desktop. */
export function syncLegacyProjections(cfg) {
  const desk = cfg.layout?.desktop;
  if (!desk) return cfg;
  const topIds = (desk.topbar_tools || []).map((x) => x.id);
  const compIds = (desk.composer_bar || []).map((x) => x.id);
  cfg.topbar.pinned = topIds.filter((id) => LEGACY_TOPBAR_PANEL_IDS.includes(id));
  cfg.composer.showPermChip = compIds.includes('perm');
  cfg.composer.showModelLabel = compIds.includes('model');
  return cfg;
}

/** Bridge legacy topbar.pinned / style / composer.show* patches into layout.desktop when patch.layout is omitted. */
export function bridgeLegacyToLayout(next, patch) {
  if (!next.layout?.desktop || patch.layout !== undefined) return;
  const desk = next.layout.desktop;
  const hasTopbarPatch = isObj(patch.topbar);
  if (hasTopbarPatch && patch.topbar.pinned !== undefined) {
    const wantPinned = next.topbar.pinned || [];
    const nonPanels = desk.topbar_tools.filter((x) => !LEGACY_TOPBAR_PANEL_IDS.includes(x.id));
    desk.topbar_tools = [...wantPinned.map((id) => it(id)), ...nonPanels].slice(0, SLOT_MAP.topbar_tools.maxItems.desktop);
    const keepMenu = desk.topbar_menu.filter((x) => !LEGACY_TOPBAR_PANEL_IDS.includes(x.id));
    const unpinned = LEGACY_TOPBAR_PANEL_IDS.filter((id) => !wantPinned.includes(id) && next.modules?.[id] !== false);
    desk.topbar_menu = [...unpinned.map((id) => it(id)), ...keepMenu];
  } else if (hasTopbarPatch && patch.topbar.style !== undefined && !(next.topbar.pinned || []).length) {
    if (patch.topbar.style === 'collapsed') {
      const moved = desk.topbar_tools.filter((x) => LEGACY_TOPBAR_PANEL_IDS.includes(x.id));
      desk.topbar_tools = desk.topbar_tools.filter((x) => !LEGACY_TOPBAR_PANEL_IDS.includes(x.id));
      const existing = new Set(desk.topbar_menu.map((x) => x.id));
      for (const m of moved) if (!existing.has(m.id)) desk.topbar_menu.push(m);
    }
  }
  if (isObj(patch.composer)) {
    const syncBarWidget = (wid, show, fallbackMenu) => {
      const idx = desk.composer_bar.findIndex((x) => x.id === wid);
      if (show && idx < 0 && desk.composer_bar.length < SLOT_MAP.composer_bar.maxItems.desktop) {
        desk.composer_bar.push(it(wid));
        desk.composer_plus = desk.composer_plus.filter((x) => x.id !== wid);
      } else if (!show && idx >= 0) {
        desk.composer_bar.splice(idx, 1);
        if (fallbackMenu && !desk.composer_plus.some((x) => x.id === wid)) desk.composer_plus.splice(2, 0, it(wid));
      }
    };
    if (patch.composer.showPermChip !== undefined) syncBarWidget('perm', next.composer.showPermChip, true);
    if (patch.composer.showModelLabel !== undefined) syncBarWidget('model', next.composer.showModelLabel, false);
  }
}

export function effectiveSlotsSummary(layout) {
  const out = {};
  for (const s of SURFACE_IDS) {
    out[s] = {};
    for (const slotId of SLOT_IDS) out[s][slotId] = (layout?.[s]?.[slotId] || []).map((x) => x.id);
  }
  return out;
}

export function diffLayoutSlots(before, after) {
  const changed = new Set();
  for (const s of SURFACE_IDS) {
    for (const slotId of SLOT_IDS) {
      if (JSON.stringify(before?.[s]?.[slotId] || []) !== JSON.stringify(after?.[s]?.[slotId] || [])) changed.add(slotId);
    }
  }
  return [...changed];
}

/** Atomic batch layout transaction used by both MCP `edit_ui_layout` and HTTP `POST /api/ui-config/layout`. */
export function applyLayoutOps(currentCfg, { ops = [], surface = 'both', autoEnableModule = true, serverFeatures = {} } = {}) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 20) {
    throw fail('INVALID_OPS', 'ops 必须是包含 1–20 条操作的数组');
  }
  const next = clone(currentCfg);
  const diff = [];
  const warnings = [];
  const affected = new Set();
  const resolveSurfaces = (s, opIndex) => {
    const val = s || surface || 'both';
    if (val === 'both') return [...SURFACE_IDS];
    if (SURFACE_IDS.includes(val)) return [val];
    throw fail('INVALID_SURFACE', `surface 必须是 both / desktop / touch，收到：${val}`, { opIndex });
  };

  ops.forEach((rawOp, opIndex) => {
    if (!isObj(rawOp) || !['place', 'remove', 'reorder', 'set_rule', 'reset_slot'].includes(rawOp.op)) {
      throw fail('INVALID_OP', `第 ${opIndex + 1} 条操作 op 无效`, { opIndex, allowedOps: ['place', 'remove', 'reorder', 'set_rule', 'reset_slot'] });
    }
    const targets = resolveSurfaces(rawOp.surface, opIndex);
    for (const s of targets) affected.add(s);

    const reqSlot = (val) => {
      const r = resolveSlotId(val);
      if (!r.id) throw fail('UNKNOWN_SLOT', `不支持的槽位：${String(val || '')}`, { opIndex, allowedSlots: Object.fromEntries(SLOT_DEFS.map((x) => [x.id, x.title])) });
      if (r.aliased) warnings.push({ code: 'ALIAS_NORMALIZED', kind: 'slot', from: val, to: r.id });
      return r.id;
    };
    const reqWidget = (val) => {
      const r = resolveWidgetId(val);
      if (!r.id) {
        throw fail('UNKNOWN_WIDGET', `不支持的控件：${String(val || '')}`, {
          opIndex, didYouMean: didYouMean(val, WIDGET_IDS),
          allowedWidgets: Object.fromEntries(WIDGET_DEFS.map((x) => [x.id, x.label])),
        });
      }
      if (r.aliased) warnings.push({ code: 'ALIAS_NORMALIZED', kind: 'widget', from: val, to: r.id });
      return r.id;
    };

    if (rawOp.op === 'reset_slot') {
      const slotId = reqSlot(rawOp.slot);
      const basePreset = DEFAULT_LAYOUTS[next.preset] || DEFAULT_LAYOUTS.standard;
      for (const s of targets) {
        next.layout[s][slotId] = clone(basePreset[s][slotId]);
        diff.push({ surface: s, op: 'reset_slot', slot: slotId });
      }
      return;
    }

    if (rawOp.op === 'reorder') {
      const slotId = reqSlot(rawOp.slot);
      if (!Array.isArray(rawOp.order) || !rawOp.order.length) throw fail('INVALID_ORDER', 'reorder 需要非空 order 数组', { opIndex });
      const wantIds = rawOp.order.map(reqWidget);
      for (const s of targets) {
        const list = next.layout[s][slotId];
        const byId = new Map(list.map((x) => [x.id, x]));
        const head = wantIds.map((id) => byId.get(id)).filter(Boolean);
        const headSet = new Set(head.map((x) => x.id));
        next.layout[s][slotId] = [...head, ...list.filter((x) => !headSet.has(x.id))];
        diff.push({ surface: s, op: 'reorder', slot: slotId, order: next.layout[s][slotId].map((x) => x.id) });
      }
      return;
    }

    const wid = reqWidget(rawOp.widget);
    const wDef = WIDGET_MAP[wid];

    if (rawOp.op === 'remove' || rawOp.visibility === 'never') {
      const slotFilter = rawOp.slot ? [reqSlot(rawOp.slot)] : SLOT_IDS;
      for (const s of targets) {
        for (const sid of slotFilter) {
          const beforeLen = next.layout[s][sid].length;
          next.layout[s][sid] = next.layout[s][sid].filter((x) => x.id !== wid);
          if (next.layout[s][sid].length !== beforeLen) diff.push({ surface: s, op: 'remove', slot: sid, widget: wid });
        }
      }
      return;
    }

    const patchRule = (item) => {
      const out = { ...item };
      const disp = rawOp.display ?? rawOp.presentation;
      if (disp !== undefined) {
        if (disp === 'auto') delete out.display;
        else if (DISPLAY_MODES.includes(disp)) out.display = disp;
        else throw fail('INVALID_PRESENTATION', `display 必须是 ${DISPLAY_MODES.join(' / ')}`, { opIndex });
      }
      const when = rawOp.when ?? rawOp.visibility;
      if (when !== undefined) {
        if (when === 'auto') { delete out.when; delete out.conditions; }
        else if (when === 'always') { out.when = 'always'; delete out.conditions; }
        else if (when === 'conditional') { out.when = 'conditional'; }
        else throw fail('INVALID_CONDITION', `when 必须是 ${WHEN_MODES.join(' / ')}`, { opIndex });
      }
      const conds = rawOp.conditions ?? rawOp.onlyWhen;
      if (conds !== undefined) {
        if (!Array.isArray(conds) || !conds.length) {
          delete out.conditions;
          if (out.when === 'conditional') delete out.when;
        } else {
          out.when = 'conditional';
          out.conditions = conds.slice(0, 4).map((c) => parseCondition(c, { strict: true, opIndex }));
        }
      }
      return out;
    };

    if (rawOp.op === 'set_rule') {
      const slotFilter = rawOp.slot ? [reqSlot(rawOp.slot)] : SLOT_IDS;
      let hit = false;
      for (const s of targets) {
        for (const sid of slotFilter) {
          const idx = next.layout[s][sid].findIndex((x) => x.id === wid);
          if (idx >= 0) {
            next.layout[s][sid][idx] = patchRule(next.layout[s][sid][idx]);
            diff.push({ surface: s, op: 'set_rule', slot: sid, widget: wid });
            hit = true;
          }
        }
      }
      if (!hit) warnings.push({ code: 'WIDGET_NOT_PLACED', widget: wid, message: `控件 ${wDef.label} 当前未放置在指定槽位中` });
      return;
    }

    // op === 'place'
    const slotId = reqSlot(rawOp.slot);
    if (!wDef.allowedSlots.includes(slotId)) {
      throw fail('ILLEGAL_SLOT_FOR_WIDGET', `控件 ${wid} 不支持放入槽位 ${slotId}`, { opIndex, widget: wid, slot: slotId, allowedSlotsForWidget: wDef.allowedSlots });
    }
    // One place per widget and surface (ui-layout-migrate.js): a copy would be a second path to
    // the same thing, so it is placed as a move and the caller is told.
    if (rawOp.mode === 'copy') {
      warnings.push({ code: 'DUPLICATE_MERGED', widget: wid, slot: slotId, message: `每个控件在同一端只放一处：「${wDef.label}」已移到 ${slotId}，原位置不再保留。` });
    }
    const fromSlot = rawOp.fromSlot ? reqSlot(rawOp.fromSlot) : null;
    const position = rawOp.position || 'end';
    const anchor = rawOp.anchor ? reqWidget(rawOp.anchor) : null;

    if (autoEnableModule && wDef.module && next.modules?.[wDef.module] === false) {
      const srvOk = !wDef.requires || serverFeatures[wDef.requires] !== false;
      if (srvOk) {
        next.modules[wDef.module] = true;
        warnings.push({ code: 'AUTO_ENABLED_MODULE', widget: wid, module: wDef.module, message: `已自动开启模块 ${wDef.module}，使「${wDef.label}」在界面中可见。` });
      } else {
        warnings.push({ code: 'SERVER_FEATURE_UNAVAILABLE', widget: wid, requires: wDef.requires, message: `服务器未启用 ${wDef.requires}，该控件暂不会显示。` });
      }
    }

    for (const s of targets) {
      let existing = null;
      // Taken out of every slot (fromSlot first, so its rules travel with it), placed in one.
      for (const sid of fromSlot ? [fromSlot, ...SLOT_IDS.filter((x) => x !== fromSlot)] : SLOT_IDS) {
        const idx = next.layout[s][sid].findIndex((x) => x.id === wid);
        if (idx >= 0) {
          if (!existing) existing = next.layout[s][sid][idx];
          next.layout[s][sid].splice(idx, 1);
        }
      }
      const item = patchRule(existing || { id: wid });
      const list = next.layout[s][slotId];
      let insertAt = list.length;
      if (position === 'start') insertAt = 0;
      else if (position === 'before' && anchor) {
        const ai = list.findIndex((x) => x.id === anchor);
        if (ai >= 0) insertAt = ai;
      } else if (position === 'after' && anchor) {
        const ai = list.findIndex((x) => x.id === anchor);
        if (ai >= 0) insertAt = ai + 1;
      }
      list.splice(insertAt, 0, item);
      diff.push({ surface: s, op: 'place', slot: slotId, widget: wid, index: insertAt });
    }
  });

  assertLayoutInvariants(next.layout, { strict: true });
  syncLegacyProjections(next);
  return {
    nextConfig: next,
    diff,
    affectedSurfaces: [...affected],
    warnings,
    diffSlots: diffLayoutSlots(currentCfg.layout, next.layout),
  };
}
