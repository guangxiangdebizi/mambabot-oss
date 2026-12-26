// CSP-safe SVG DOM builders & numeric/time formatters for Usage & Insights Center.
// Pure leaf module: zero inline style="" attributes, zero <style> tags inside SVG.

const SVG_NS = 'http://www.w3.org/2000/svg';

export const PROVIDER_META = {
  claude: { label: 'Claude', cls: 'p-claude' },
  codex: { label: 'Codex', cls: 'p-codex' },
  gemini: { label: 'Antigravity', cls: 'p-gemini' },
  webhook: { label: '外部智能体', cls: 'p-other' },
};

export function providerCls(key) {
  return PROVIDER_META[String(key || '').toLowerCase()]?.cls || 'p-other';
}

export function providerName(key, fallback = '') {
  return PROVIDER_META[String(key || '').toLowerCase()]?.label || fallback || String(key || '其他');
}

export function svgEl(tag, attrs = {}, text = null) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined && v !== false) n.setAttribute(k, String(v));
  }
  if (text !== null && text !== undefined) n.textContent = String(text);
  return n;
}

export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${+(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${+(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${+(v / 1e3).toFixed(1)}k`;
  return String(Math.round(v));
}

export function fmtUsd(c) {
  const v = Number(c) || 0;
  if (v <= 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  if (v >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
  return `$${v.toFixed(2)}`;
}

export function fmtDuration(ms) {
  const v = Math.max(0, Number(ms) || 0);
  if (v < 1000) return '0s';
  const sec = Math.round(v / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  const rm = min % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

export function fmtPct(ratio, digits = 0) {
  const v = (Number(ratio) || 0) * 100;
  return `${digits ? v.toFixed(digits) : Math.round(v)}%`;
}

export function fmtDelta(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return null;
  if (Math.abs(pct) < 0.5) return { text: '持平', tone: 'flat' };
  const sign = pct > 0 ? '+' : '';
  return { text: `${sign}${Math.round(pct)}%`, tone: pct > 0 ? 'up' : 'down' };
}

export function fmtShortDate(isoDay) {
  const s = String(isoDay || '');
  return s.length >= 10 ? s.slice(5, 10) : s;
}

/** Rounds an upper bound to a clean human tick ceiling (1 / 2 / 5 * 10^k). */
export function niceCeiling(maxVal) {
  const v = Number(maxVal) || 0;
  if (v <= 0) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  const frac = v / base;
  const step = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return step * base;
}

/** Mini 56x20 inline sparkline SVG for Hero KPI Bento tiles. */
export function sparklineSvg(values, cls = 'ua-spark-accent') {
  const W = 56;
  const H = 20;
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: `ua-svg ua-spark ${cls}`, 'aria-hidden': 'true' });
  const arr = (values || []).map((v) => Math.max(0, Number(v) || 0));
  if (arr.length < 2) {
    svg.append(svgEl('line', { x1: 2, y1: H - 3, x2: W - 2, y2: H - 3, class: 'ua-spark-line' }));
    return svg;
  }
  const max = Math.max(1e-6, ...arr);
  const padX = 2;
  const padY = 3;
  const innerW = W - padX * 2;
  const innerH = H - padY * 2;
  const pts = arr.map((v, i) => [
    +(padX + (i / (arr.length - 1)) * innerW).toFixed(1),
    +(H - padY - (v / max) * innerH).toFixed(1),
  ]);
  const lineStr = pts.map(([x, y]) => `${x},${y}`).join(' ');
  const areaStr = `${pts[0][0]},${H - 1} ${lineStr} ${pts[pts.length - 1][0]},${H - 1}`;
  svg.append(
    svgEl('polygon', { points: areaStr, class: 'ua-spark-fill' }),
    svgEl('polyline', { points: lineStr, class: 'ua-spark-line', fill: 'none' }),
  );
  return svg;
}

/** Clamped monotone-like smooth SVG path (never overshoots below baseline or above ceiling). */
export function smoothCurvePath(pts, baselineY = null) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0]},${pts[0][1]}`;
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const minY = Math.min(p1[1], p2[1]);
    const maxY = baselineY !== null ? Math.min(baselineY, Math.max(p1[1], p2[1])) : Math.max(p1[1], p2[1]);
    const clampY = (y) => Math.max(minY, Math.min(maxY, y));
    const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
    const cp1y = clampY(p1[1] + (p2[1] - p0[1]) / 6);
    const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
    const cp2y = clampY(p2[1] - (p3[1] - p1[1]) / 6);
    d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

/**
 * Interactive SVG Donut Ring (120x120 viewBox, r=42, stroke-width=14).
 * Segments emit click callbacks for touch + desktop inspection.
 */
export function donutSvg({ segments, centerBig, centerSub, activeKey = null, onSelect = null }) {
  const svg = svgEl('svg', { viewBox: '0 0 120 120', class: 'ua-svg ua-donut-svg', role: 'img', 'aria-label': `引擎占比 ${centerBig}` });
  const cx = 60;
  const cy = 60;
  const r = 42;
  const C = 2 * Math.PI * r;
  svg.append(svgEl('circle', { cx, cy, r, class: 'ua-donut-track', fill: 'none', 'stroke-width': 14 }));

  const valid = (segments || []).filter((s) => s.value > 0);
  const total = valid.reduce((sum, s) => sum + s.value, 0);
  if (total > 0) {
    const gap = valid.length > 1 ? 2.5 : 0;
    let offset = 0;
    for (const seg of valid) {
      const arc = (seg.value / total) * C;
      const drawLen = Math.max(1.5, arc - gap);
      const isSelected = activeKey === seg.key;
      const circle = svgEl('circle', {
        cx, cy, r,
        fill: 'none',
        'stroke-width': isSelected ? 16.5 : 14,
        'stroke-dasharray': `${drawLen.toFixed(2)} ${(C - drawLen).toFixed(2)}`,
        'stroke-dashoffset': (-offset).toFixed(2),
        transform: `rotate(-90 ${cx} ${cy})`,
        class: `ua-donut-seg ${providerCls(seg.key)}${isSelected ? ' is-active' : ''}`,
        tabindex: onSelect ? '0' : null,
        role: onSelect ? 'button' : null,
        'aria-label': `${seg.label} ${Math.round((seg.value / total) * 100)}%`,
      });
      if (onSelect) {
        circle.addEventListener('click', () => onSelect(seg.key));
        circle.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(seg.key); }
        });
      }
      svg.append(circle);
      offset += arc;
    }
  }
  svg.append(
    svgEl('text', { x: cx, y: cy - 2, 'text-anchor': 'middle', class: 'ua-donut-big' }, centerBig || '—'),
    svgEl('text', { x: cx, y: cy + 14, 'text-anchor': 'middle', class: 'ua-donut-sub' }, centerSub || ''),
  );
  return svg;
}
