// First-principles per-CLI Context Ring Gauge SVG icon, native metric formatting,
// reactive widget-state synchronization, and zero-latency lightweight Context Popover (#ctx-pop).
import { el } from './dom.js';
import { icon } from './icons.js';
import { setWidgetState } from './widget-registry.js';
import { closePops, openPop } from './popover-ui.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const R = 8.5;
const CIRC = 2 * Math.PI * R; // ~53.407
const $ = (id) => document.getElementById(id);

const PROVIDER_LABELS = { claude: 'Claude Code', codex: 'Codex CLI', gemini: 'Antigravity', webhook: '外部智能体' };

let currentMeter = null;
const listeners = new Set();
const popSections = [];

/** Adds rows to the context popover (「上下文额度」, 「自动压缩」); `fn(meter)` → a node or null. */
export function addContextPopSection(fn, { first = false } = {}) { popSections[first ? 'unshift' : 'push'](fn); }

export const fmtTok = (n) => (n === null || n === undefined ? '—'
  : n >= 1e6 ? `${+(n / 1e6).toFixed(n >= 10e6 ? 1 : 2)}M`
    : n >= 1000 ? `${+(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(Math.round(n)));

function svgNode(tag, attrs = {}) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

/** Creates a live SVG Context Ring Gauge (pure DOM, CSP safe). */
export function createContextRing(meter, { size = 18 } = {}) {
  const svg = svgNode('svg', {
    class: 'ctx-ring', width: size, height: size, viewBox: '0 0 24 24',
    fill: 'none', 'aria-hidden': 'true',
  });
  const track = svgNode('circle', { class: 'ctx-ring-track', cx: 12, cy: 12, r: R, 'stroke-width': 2.3 });
  const arc = svgNode('circle', {
    class: 'ctx-ring-arc', cx: 12, cy: 12, r: R, 'stroke-width': 2.3,
    'stroke-linecap': 'round', transform: 'rotate(-90 12 12)',
    'stroke-dasharray': CIRC.toFixed(2), 'stroke-dashoffset': CIRC.toFixed(2),
  });
  const dash = svgNode('path', { class: 'ctx-ring-dash', d: 'M9 12h6', 'stroke-width': 2, 'stroke-linecap': 'round' });
  const dot = svgNode('circle', { class: 'ctx-ring-dot', cx: 12, cy: 12, r: 1.7 });
  svg.append(track, arc, dash, dot);
  updateContextRing(svg, meter);
  return svg;
}

/** Updates an existing Context Ring SVG in-place (zero DOM rebuild, smooth stroke transition). */
export function updateContextRing(svg, meter) {
  if (!svg) return;
  const st = meter?.state || 'empty';
  const hasNum = (st === 'ready' || st === 'compacted') && Number.isFinite(meter?.usedPct);
  const dashed = st === 'unsupported' || st === 'pending_switch' || st === 'probe_needed';
  const tone = hasNum ? (meter.tone || 'ok') : 'muted';
  svg.dataset.state = st;
  svg.dataset.tone = tone;
  svg.classList.toggle('is-live', Boolean(meter?.live));
  svg.classList.toggle('is-dashed', dashed);

  const arc = svg.querySelector('.ctx-ring-arc');
  const dash = svg.querySelector('.ctx-ring-dash');
  const dot = svg.querySelector('.ctx-ring-dot');
  if (arc) {
    if (hasNum) {
      const rawFrac = Math.max(0, Math.min(1, meter.usedPct / 100));
      const frac = meter.usedTokens > 0 ? Math.max(0.04, rawFrac) : rawFrac;
      arc.setAttribute('stroke-dashoffset', (CIRC * (1 - frac)).toFixed(2));
      arc.style.display = '';
    } else {
      arc.setAttribute('stroke-dashoffset', CIRC.toFixed(2));
      arc.style.display = 'none';
    }
  }
  if (dash) dash.style.display = dashed ? '' : 'none';
  if (dot) dot.style.display = hasNum && tone === 'crit' ? '' : 'none';
}

/** Returns CLI-native labels for every slot without hardcoding if-else per provider in UI components. */
export function formatContextLabels(meter) {
  if (!meter || meter.state === 'empty') {
    return {
      short: '', badge: '', menuLabel: '上下文与花费', primary: '暂无记录',
      sub: '发出一条消息后会显示当前上下文窗口', tip: '上下文与花费', tone: 'muted',
    };
  }
  const cli = PROVIDER_LABELS[meter.provider] || meter.provider || 'AI';
  const isCodex = meter.displayMetric === 'remaining';
  if (meter.state === 'ready' || meter.state === 'compacted') {
    const usedP = meter.usedPct ?? 0;
    const remP = meter.remainingPct ?? Math.max(0, 100 - usedP);
    const short = isCodex ? `剩${remP}%` : `${usedP}%`;
    const primary = isCodex ? `剩 ${remP}%` : `已用 ${usedP}%`;
    const winSuffix = meter.windowKind === 'effective' ? '有效窗口' : 'tokens';
    const ratio = `${fmtTok(meter.usedTokens)} / ${fmtTok(meter.maxTokens)} ${winSuffix}`;
    const sub = isCodex ? `已用 ${ratio}（${usedP}%）` : ratio;
    const badge = meter.state === 'compacted' ? `${primary} · 已压缩` : primary;
    return {
      short, badge, menuLabel: '上下文与花费', primary, sub,
      tip: `${cli} · ${primary} · ${ratio}`, tone: meter.tone || 'ok',
    };
  }
  const short = '—';
  const badge = meter.state === 'pending_switch' ? '待开新会话' : meter.state === 'probe_needed' ? '点击探测' : '不支持';
  const primary = meter.state === 'pending_switch' ? '引擎已切换' : meter.state === 'probe_needed' ? '待即时探测' : '暂不支持实时统计';
  const sub = meter.reason || `${cli} 暂无实时上下文数据`;
  return { short, badge, menuLabel: '上下文与花费', primary, sub, tip: `${cli} · ${sub}`, tone: 'muted' };
}

export function getContextMeter() { return currentMeter; }

let history = {};
export function setCompactionHistory(next) {
  if (next.count === history.count && next.last?.preTokens === history.last?.preTokens) return;
  history = { ...next };
  setContextMeter(currentMeter);
}

export function onContextMeterChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Single entry point for syncing live/loaded/probed ContextMeter into the entire UI. */
export function setContextMeter(meter) {
  currentMeter = meter && typeof meter === 'object' ? meter : null;
  const labels = formatContextLabels(currentMeter);
  const dot = currentMeter?.tone === 'crit' ? 'danger' : currentMeter?.tone === 'warn' ? 'warn' : 'none';
  const hasNum = (currentMeter?.state === 'ready' || currentMeter?.state === 'compacted') && Number.isFinite(currentMeter?.usedPct);

  setWidgetState('context', {
    available: true,
    iconFactory: (size) => createContextRing(currentMeter, { size }),
    badge: history.count ? `${labels.badge} · 自动压缩 ${history.count} 次` : labels.badge,
    shortBadge: history.count ? `${labels.short} · 压${history.count}` : labels.short,
    badgeTone: labels.tone,
    dot,
    tip: labels.tip,
    meta: currentMeter,
  });

  const compactLabel = currentMeter?.compactKind === 'summary_handoff' ? '摘要压缩并续接' : '压缩上下文';
  setWidgetState('compact', {
    available: currentMeter ? currentMeter.compactKind !== 'none' : true,
    label: compactLabel,
    badge: hasNum ? (currentMeter.displayMetric === 'remaining' ? `剩 ${currentMeter.remainingPct}%` : `已用 ${currentMeter.usedPct}%`) : '',
    badgeTone: labels.tone,
    dot: currentMeter?.tone === 'crit' ? 'danger' : currentMeter?.tone === 'warn' ? 'warn' : 'none',
    disabled: Boolean(currentMeter?.live || !currentMeter?.canCompact),
    tip: `${compactLabel} (/compact)`,
    meta: currentMeter,
  });

  for (const fn of listeners) {
    try { fn(currentMeter); } catch { /* ignore */ }
  }
}

/** Zero-latency lightweight Context Popover anchored to the ring button in composer_bar / topbar_tools. */
export function openContextPopover(anchor, { onCompact, onOpenStatus, isLive } = {}) {
  const pop = $('ctx-pop');
  if (!pop) { onOpenStatus?.(); return; }
  const m = currentMeter;
  const labels = formatContextLabels(m);
  const cli = PROVIDER_LABELS[m?.provider] || 'AI';
  const hasNum = (m?.state === 'ready' || m?.state === 'compacted') && Number.isFinite(m?.usedPct);
  const running = Boolean(m?.live || isLive?.());

  const head = el('div', 'ctx-pop-head');
  head.append(createContextRing(m, { size: 30 }));
  const headText = el('div', 'ctx-pop-title');
  headText.append(
    el('strong', `ctx-pop-primary tone-${labels.tone}`, labels.primary),
    el('span', 'ctx-pop-sub', labels.sub),
  );
  head.append(headText);

  const body = el('div', 'ctx-pop-body');
  if (hasNum) {
    const bar = el('div', 'ctx-pop-bar');
    const fill = el('span', `ctx-pop-fill tone-${labels.tone}`);
    fill.style.width = `${m.usedPct}%`;
    bar.append(fill);
    if (m.autocompactBufferTokens && m.maxTokens > 0) {
      const threshPct = Math.max(5, Math.min(98, Math.round(((m.maxTokens - m.autocompactBufferTokens) / m.maxTokens) * 100)));
      const mark = el('span', 'ctx-pop-mark');
      mark.style.left = `${threshPct}%`;
      mark.title = `扣除引擎预留空间后约 ${threshPct}%，压缩可能更早`;
      bar.append(mark);
    }
    body.append(bar);
  }
  const metaParts = [cli, m?.model, m?.machine ? `远程：${m.machine}` : null, m?.live ? '实时更新中' : null].filter(Boolean);
  if (metaParts.length) body.append(el('p', 'ctx-pop-meta', metaParts.join(' · ')));
  if (history.count) {
    const before = history.last?.preTokens;
    body.append(el('p', 'ctx-pop-meta', `本对话自动压缩 ${history.count} 次` + (before ? `，上次压缩前 ${before.toLocaleString()} tokens` : '')));
  }

  const foot = el('div', 'ctx-pop-foot');
  if (m?.compactKind !== 'none') {
    const canNow = !running && Boolean(m?.canCompact);
    const compText = m?.compactKind === 'summary_handoff' ? '摘要压缩并续接' : '压缩上下文 (/compact)';
    const urgent = hasNum && (m.tone === 'warn' || m.tone === 'crit');
    const compBtn = el('button', `btn btn-sm ${urgent && canNow ? 'btn-primary' : 'btn-ghost'}`, compText);
    compBtn.type = 'button';
    compBtn.disabled = !canNow;
    if (!canNow) compBtn.title = running ? '回复进行中，暂时无法压缩' : '当前分支尚未建立可压缩的会话';
    compBtn.addEventListener('click', () => {
      closePops();
      onCompact?.();
    });
    foot.append(compBtn);
  }
  const statusBtn = el('button', 'link-btn ctx-pop-more', '详细占比与花费 (/status) ›');
  statusBtn.type = 'button';
  statusBtn.addEventListener('click', () => {
    closePops();
    onOpenStatus?.();
  });
  foot.append(statusBtn);

  const extra = popSections.map((fn) => { try { return fn(m); } catch { return null; } }).filter(Boolean);
  pop.replaceChildren(head, body, ...extra, foot);
  openPop(pop, anchor);
}
