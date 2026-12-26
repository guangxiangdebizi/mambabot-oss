// Tab 1 (总览与趋势) & Tab 2 (归因账本) views for the MambaBot Usage & Insights Center.
// Strict single-unit visual honesty: attribution bars NEVER mix USD and raw token counts!
import { el } from './dom.js';
import { icon } from './icons.js';
import {
  donutSvg, fmtDelta, fmtDuration, fmtPct, fmtShortDate, fmtTokens, fmtUsd,
  niceCeiling, providerCls, providerName, smoothCurvePath, sparklineSvg, svgEl,
} from './usage-svg.js';

const TREND_METRICS = [
  { id: 'runs', label: '调用次数', fmt: (v) => `${Math.round(v)} 次`, read: (d) => d.runs || 0, readProv: (p) => p?.runs || 0 },
  { id: 'active', label: '活跃时长', fmt: (v) => fmtDuration(v), read: (d) => d.activeUsageMs || 0, readProv: (p) => p?.aiComputeMs || 0 },
  { id: 'tokens', label: '净 Tokens', fmt: (v) => `${fmtTokens(v)} tok`, read: (d) => d.nonCacheReadTokens || 0, readProv: (p) => p?.nonCacheReadTokens || 0 },
];

const ATTR_METRICS = [
  { id: 'runs', label: '按次数', short: '次', read: (x) => x.runs || 0, fmt: (v) => `${Math.round(v)} 次`, compact: (v) => `${Math.round(v)}` },
  { id: 'tokens', label: '净 Tokens', short: 'tok', read: (x) => x.nonCacheReadTokens || 0, fmt: (v) => `${fmtTokens(v)} tok`, compact: (v) => fmtTokens(v) },
  { id: 'time', label: '计算耗时', short: '耗时', read: (x) => x.aiComputeMs || 0, fmt: (v) => fmtDuration(v), compact: (v) => fmtDuration(v) },
  { id: 'cost', label: 'API 折算', short: 'USD', read: (x) => x.costUsd || 0, fmt: (v, x) => (v > 0 ? fmtUsd(v) : (x?.unpricedRuns > 0 ? '未定价' : '—')), compact: (v, x) => (v > 0 ? fmtUsd(v) : (x?.unpricedRuns > 0 ? '未定价' : '$0')) },
];

function groupIntoWeeks(daily) {
  if (!daily?.length || daily.length <= 42) return { bins: daily || [], weekly: false };
  const out = [];
  for (let i = 0; i < daily.length; i += 7) {
    const slice = daily.slice(i, i + 7);
    const first = slice[0];
    const last = slice[slice.length - 1];
    const byProvider = {};
    let runs = 0; let activeUsageMs = 0; let nonCacheReadTokens = 0; let costUsd = 0; let aiComputeMs = 0; let humanPrompts = 0;
    for (const d of slice) {
      runs += d.runs || 0;
      activeUsageMs += d.activeUsageMs || 0;
      nonCacheReadTokens += d.nonCacheReadTokens || 0;
      costUsd += d.costUsd || 0;
      aiComputeMs += d.aiComputeMs || 0;
      humanPrompts += d.humanPrompts || 0;
      for (const [pk, pv] of Object.entries(d.byProvider || {})) {
        const cur = byProvider[pk] || { runs: 0, nonCacheReadTokens: 0, aiComputeMs: 0, costUsd: 0 };
        cur.runs += pv.runs || 0;
        cur.nonCacheReadTokens += pv.nonCacheReadTokens || 0;
        cur.aiComputeMs += pv.aiComputeMs || 0;
        cur.costUsd += pv.costUsd || 0;
        byProvider[pk] = cur;
      }
    }
    out.push({
      key: `${first.key}~${last.key}`,
      label: fmtShortDate(first.key),
      fullRange: `${fmtShortDate(first.key)} – ${fmtShortDate(last.key)}`,
      runs, activeUsageMs, nonCacheReadTokens, costUsd, aiComputeMs, humanPrompts, byProvider,
    });
  }
  return { bins: out, weekly: true };
}

function makeMiniSeg(options, current, ariaLabel, onPick) {
  const seg = el('div', 'seg ua-mini-seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', ariaLabel);
  for (const opt of options) {
    const b = el('button', '', opt.label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(opt.id === current));
    b.tabIndex = opt.id === current ? 0 : -1;
    b.addEventListener('click', () => { if (opt.id !== current) onPick(opt.id); });
    seg.append(b);
  }
  return seg;
}

/* ---------------- Tab 1: 总览与趋势 (Overview & Trends) ---------------- */

export function renderOverviewTab(data, uiState, { onJumpTab, onStateChange }) {
  const wrap = el('div', 'ua-tab-body');
  const daily = data.daily || [];
  const eng = data.engagement || {};
  const tok = data.tokens || {};
  const cost = data.cost || {};
  const delta = data.delta || null;

  // (a) Hero KPI Bento (2x2 mobile / 4x1 desktop) with sparklines & period deltas
  const bento = el('div', 'ua-bento');
  const kpiTile = ({ val, label, sub, deltaPct, series, sparkCls }) => {
    const tile = el('div', 'ua-kpi-tile');
    const top = el('div', 'ua-kpi-top');
    top.append(el('span', 'ua-kpi-lbl', label));
    const dInfo = fmtDelta(deltaPct);
    if (dInfo) top.append(el('span', `ua-delta is-${dInfo.tone}`, dInfo.text));
    const mid = el('div', 'ua-kpi-mid');
    mid.append(el('strong', 'ua-kpi-val', val), sparklineSvg(series, sparkCls));
    tile.append(top, mid, el('span', 'ua-kpi-sub', sub));
    return tile;
  };

  const recentSpark = daily.slice(-14);
  bento.append(
    kpiTile({
      val: String(data.totalRuns || 0),
      label: data.meta?.scope === 'human' ? '人工调用轮次' : '总调用轮次',
      sub: `${data.habits?.interaction?.humanConversations || 0} 个对话 · 活跃 ${eng.activeDays || 0} 天`,
      deltaPct: delta?.runsPct,
      series: recentSpark.map((d) => d.runs || 0),
      sparkCls: 'ua-spark-accent',
    }),
    kpiTile({
      val: fmtDuration(eng.activeUsageMs || 0),
      label: '你的活跃投入',
      sub: `日均 ${fmtDuration(eng.avgDailyActiveMs || 0)} · 连续 ${eng.currentStreakDays || 0} 天`,
      deltaPct: delta?.activeMsPct,
      series: recentSpark.map((d) => d.activeUsageMs || 0),
      sparkCls: 'ua-spark-ok',
    }),
    kpiTile({
      val: fmtTokens(tok.nonCacheRead ?? data.totalTokens),
      label: '净工作 Tokens',
      sub: `缓存命中 ${fmtPct(tok.cacheHitRate || 0)} · 总吞吐 ${fmtTokens(tok.gross ?? data.totalTokens)}`,
      deltaPct: delta?.nonCacheTokensPct,
      series: recentSpark.map((d) => d.nonCacheReadTokens || 0),
      sparkCls: 'ua-spark-codex',
    }),
    kpiTile({
      val: fmtUsd(data.totalCostUsd || 0),
      label: 'API 折算参考',
      sub: cost.coveragePct > 0 ? `覆盖 ${Math.round(cost.coveragePct)}% 调用 · 订阅非账单` : '订阅套餐未上报单价',
      deltaPct: delta?.costPct,
      series: recentSpark.map((d) => d.costUsd || 0),
      sparkCls: 'ua-spark-claude',
    }),
  );
  wrap.append(bento);

  // (b) Interactive Daily Trend Chart (Stacked Engine Bars OR Smooth Area + Live Inspection Strip)
  const trendCard = el('div', 'ua-card');
  const tHead = el('div', 'ua-card-head');
  const tTitle = el('div', 'ua-card-title-wrap');
  const { bins, weekly } = groupIntoWeeks(daily);
  tTitle.append(
    el('h4', 'ua-card-title', weekly ? '按周用量趋势' : '每日用量趋势'),
    el('span', 'ua-card-hint', '点击或点按柱体查看当日明细'),
  );
  const tCtrls = el('div', 'ua-card-ctrls');
  const metricDef = TREND_METRICS.find((m) => m.id === uiState.trendMetric) || TREND_METRICS[0];
  const chartMode = uiState.trendMode === 'area' ? 'area' : 'bar';
  tCtrls.append(
    makeMiniSeg(TREND_METRICS, metricDef.id, '趋势指标', (id) => { uiState.trendMetric = id; onStateChange(); }),
    makeMiniSeg([{ id: 'bar', label: '柱状' }, { id: 'area', label: '面积' }], chartMode, '图表样式', (id) => { uiState.trendMode = id; onStateChange(); }),
  );
  tHead.append(tTitle, tCtrls);
  trendCard.append(tHead);

  const inspect = el('div', 'ua-inspect');
  inspect.setAttribute('aria-live', 'polite');

  const W = 560;
  const H = 168;
  const padL = 44;
  const padR = 10;
  const padT = 12;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const vals = bins.map((b) => metricDef.read(b));
  const yMax = niceCeiling(Math.max(1, ...vals));

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'ua-svg ua-trend-svg', role: 'img', 'aria-label': `${metricDef.label}趋势图` });
  const fmtTick = (v) => (metricDef.id === 'active' ? fmtDuration(v) : metricDef.id === 'tokens' ? fmtTokens(v) : String(Math.round(v)));
  for (const frac of [0, 0.5, 1]) {
    const y = +(padT + plotH * (1 - frac)).toFixed(1);
    svg.append(
      svgEl('line', { x1: padL, y1: y, x2: W - padR, y2: y, class: 'ua-grid-line' }),
      svgEl('text', { x: padL - 6, y: y + 3.5, 'text-anchor': 'end', class: 'ua-axis-lbl' }, fmtTick(yMax * frac)),
    );
  }

  let selectedIdx = bins.length - 1;
  for (let i = bins.length - 1; i >= 0; i -= 1) {
    if (vals[i] > 0) { selectedIdx = i; break; }
  }
  const hitRects = [];
  const updateInspect = (idx) => {
    selectedIdx = idx;
    const d = bins[idx];
    hitRects.forEach((r, i) => r.classList.toggle('is-selected', i === idx));
    inspect.replaceChildren();
    if (!d) return;
    const parts = [
      el('strong', 'ua-inspect-key', d.fullRange || d.key),
      el('span', 'ua-inspect-val', `${d.runs || 0} 次调用`),
      el('span', 'ua-inspect-val', `活跃 ${fmtDuration(d.activeUsageMs || 0)}`),
      el('span', 'ua-inspect-val', `净 ${fmtTokens(d.nonCacheReadTokens || 0)} tok`),
    ];
    const provs = Object.entries(d.byProvider || {}).filter(([, p]) => p.runs > 0).sort((a, b) => b[1].runs - a[1].runs);
    if (provs.length) {
      const pTxt = provs.map(([k, p]) => `${providerName(k)} ${p.runs}`).join(' / ');
      parts.push(el('span', 'ua-inspect-muted', pTxt));
    }
    inspect.append(...parts);
  };

  const n = Math.max(1, bins.length);
  const slotW = plotW / n;
  const provOrder = ['claude', 'codex', 'gemini'];

  if (chartMode === 'area') {
    const pts = bins.map((b, i) => [
      padL + slotW * (i + 0.5),
      padT + plotH * (1 - (metricDef.read(b) / yMax)),
    ]);
    const lineD = smoothCurvePath(pts, padT + plotH);
    const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0][0].toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
    svg.append(
      svgEl('path', { d: areaD, class: 'ua-area' }),
      svgEl('path', { d: lineD, class: 'ua-area-line', fill: 'none' }),
    );
    pts.forEach(([x, y], i) => {
      if (vals[i] > 0) svg.append(svgEl('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: n > 24 ? 2 : 3, class: 'ua-area-dot' }));
    });
  } else {
    const barW = Math.max(3, Math.min(26, slotW * 0.66));
    bins.forEach((b, i) => {
      const x = +(padL + slotW * i + (slotW - barW) / 2).toFixed(1);
      const totalV = metricDef.read(b);
      if (totalV <= 0) return;
      if (metricDef.id === 'active') {
        const h = Math.max(2, (totalV / yMax) * plotH);
        svg.append(svgEl('rect', { x, y: +(padT + plotH - h).toFixed(1), width: +barW.toFixed(1), height: +h.toFixed(1), rx: 2, class: 'ua-bar-seg p-accent' }));
        return;
      }
      const bp = b.byProvider || {};
      const keys = [...provOrder.filter((k) => bp[k]), ...Object.keys(bp).filter((k) => !provOrder.includes(k))];
      let yCursor = padT + plotH;
      const sumP = keys.reduce((s, k) => s + metricDef.readProv(bp[k]), 0) || totalV;
      const totalH = Math.max(2, (totalV / yMax) * plotH);
      for (const pk of keys) {
        const pv = metricDef.readProv(bp[pk]);
        if (pv <= 0) continue;
        const segH = Math.max(1.5, (pv / sumP) * totalH);
        yCursor -= segH;
        svg.append(svgEl('rect', {
          x, y: +Math.max(padT, yCursor).toFixed(1), width: +barW.toFixed(1), height: +segH.toFixed(1),
          rx: 1.5, class: `ua-bar-seg ${providerCls(pk)}`,
        }));
      }
    });
  }

  // X-axis labels (max 6 labels cleanly spaced so zero label collision)
  const maxXLabels = Math.min(6, n);
  const labelStep = maxXLabels <= 1 ? 1 : Math.ceil((n - 1) / (maxXLabels - 1));
  const xAxisG = svgEl('g', { class: 'ua-axis-x' });
  for (let i = 0; i < n; i += labelStep) {
    const cx = +(padL + slotW * (i + 0.5)).toFixed(1);
    const lbl = bins[i].label ? fmtShortDate(bins[i].label) : fmtShortDate(bins[i].key);
    xAxisG.append(svgEl('text', { x: cx, y: H - 6, 'text-anchor': 'middle', class: 'ua-axis-lbl' }, lbl));
  }
  svg.append(xAxisG);

  // Full-column interactive hit rects
  bins.forEach((b, i) => {
    const rect = svgEl('rect', {
      x: +(padL + slotW * i).toFixed(1), y: padT, width: +Math.max(4, slotW).toFixed(1), height: plotH,
      class: 'ua-hit', tabindex: '0', role: 'button', 'aria-label': `${b.fullRange || b.key} ${metricDef.fmt(vals[i])}`,
    });
    rect.addEventListener('click', () => updateInspect(i));
    rect.addEventListener('mouseenter', () => updateInspect(i));
    rect.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); updateInspect(i); }
    });
    hitRects.push(rect);
    svg.append(rect);
  });

  // Legend row for stacked engine bars
  const leg = el('div', 'ua-legend-inline');
  if (chartMode === 'bar' && metricDef.id !== 'active') {
    const there = data.byProvider || [];
    const named = (cls, text) => {
      const item = el('span', 'ua-leg-item');
      item.append(el('span', `ua-dot ${cls}`), el('span', '', text));
      leg.append(item);
    };
    for (const pk of provOrder) if (there.some((p) => p.key === pk)) named(providerCls(pk), providerName(pk));
    const others = there.filter((p) => !provOrder.includes(p.key)); // they share one colour
    if (others.length) named('p-other', others.map((p) => providerName(p.key, p.label)).join('、'));
  }
  trendCard.append(svg);
  if (leg.childElementCount) trendCard.append(leg);
  trendCard.append(inspect);
  updateInspect(selectedIdx);
  wrap.append(trendCard);

  // Quick Insight Bridge Pills (click to jump directly into deep tabs)
  const bridges = el('div', 'ua-bridges');
  const peak = data.circadian?.peakWindow;
  const topWord = data.topics?.words?.[0];
  const topTool = data.habits?.tools?.byCategory?.[0];
  const bridgeBtn = (ico, title, desc, targetTab) => {
    const b = el('button', 'ua-bridge-card');
    b.type = 'button';
    const txt = el('span', 'ua-bridge-txt');
    txt.append(el('strong', '', title), el('span', '', desc));
    b.append(icon(ico, 16), txt, icon('chevron-right', 15));
    b.addEventListener('click', () => onJumpTab?.(targetTab));
    return b;
  };
  if (peak && data.circadian?.totalHuman > 0) {
    bridges.append(bridgeBtn(
      'clock',
      `高频窗口 ${peak.label}`,
      `单次会话中位 ${fmtDuration(eng.sessions?.medianMs || 0)} · 查看 24h 热力图`,
      'rhythm',
    ));
  }
  if (topWord || topTool) {
    const bits = [
      topWord ? `高频词「${topWord.display}」` : null,
      topTool ? `${topTool.label} ${Math.round(topTool.share * 100)}%` : null,
    ].filter(Boolean).join(' · ');
    bridges.append(bridgeBtn('sparkles', bits || '词云与用户画像', '查看高频词云、工具偏好与行为指纹', 'portrait'));
  }
  if (bridges.childElementCount) wrap.append(bridges);

  return wrap;
}

/* ---------------- Tab 2: 归因账本 (Attribution Ledger) ---------------- */

export function renderAttributionTab(data, uiState, { onStateChange, onOpenProject }) {
  const wrap = el('div', 'ua-tab-body');
  const metricDef = ATTR_METRICS.find((m) => m.id === uiState.attrMetric) || ATTR_METRICS[1];

  // Single-Axis Metric Switcher (strictly prevents USD vs Token bar inversion!)
  const bar = el('div', 'ua-subbar');
  bar.append(
    el('span', 'ua-subbar-lbl', '统一归因口径'),
    makeMiniSeg(ATTR_METRICS, metricDef.id, '归因排序与比例尺口径', (id) => { uiState.attrMetric = id; onStateChange(); }),
  );
  wrap.append(bar);

  if (metricDef.id === 'cost') {
    const c = data.cost || {};
    const parts = [];
    if (c.reportedCostUsd > 0) parts.push(`CLI 实报 ${fmtUsd(c.reportedCostUsd)}`);
    if (c.estimatedCostUsd > 0) parts.push(`官方牌价估算 ${fmtUsd(c.estimatedCostUsd)}`);
    const unp = c.unpricedRuns > 0 ? `；另有 ${c.unpricedRuns} 次混合编排/无公开牌价模型未折算` : '';
    const extra = parts.length ? `（${parts.join(' + ')}，已覆盖 ${Math.round(c.coveragePct || 0)}% 调用${unp}）` : '';
    wrap.append(el('p', 'ua-note', `${c.note || '金额为 API 牌价折算参考（订阅套餐并非实际扣费）；未上报或无公开费率的模型不强行估算。'}${extra}`));
  }

  // (c) 2-Column Visual Pair: Engine Share Donut + Token Anatomy 4-Segment Composition Bar
  const pair = el('div', 'ua-pair-grid');

  // Left: Engine Share Donut
  const engCard = el('div', 'ua-card');
  engCard.append(el('h4', 'ua-card-title', '按引擎占比'));
  const provRows = (data.byProvider || []).slice().sort((a, b) => metricDef.read(b) - metricDef.read(a) || b.runs - a.runs);
  const provSum = provRows.reduce((s, x) => s + metricDef.read(x), 0);
  const donutRow = el('div', 'ua-donut-wrap');
  const donutHost = el('div', 'ua-donut-host');
  const legList = el('div', 'ua-donut-legend');
  let activeProv = uiState.activeProv || null;

  const paintDonut = () => {
    const picked = provRows.find((p) => p.key === activeProv);
    const big = picked ? metricDef.compact(metricDef.read(picked), picked) : (provSum > 0 ? metricDef.compact(provSum) : '0');
    const pickedVal = picked ? metricDef.read(picked) : 0;
    const sub = picked
      ? (metricDef.id === 'cost' && pickedVal <= 0 && picked.unpricedRuns > 0
        ? `${picked.label} · ${picked.unpricedRuns} 次未定价`
        : `${picked.label} ${provSum ? Math.round((pickedVal / provSum) * 100) : 0}%`)
      : metricDef.label.replace(/^按/, '');
    donutHost.replaceChildren(donutSvg({
      segments: provRows.map((p) => ({ key: p.key, label: p.label, value: metricDef.read(p) })),
      centerBig: big,
      centerSub: sub,
      activeKey: activeProv,
      onSelect: (k) => { activeProv = activeProv === k ? null : k; uiState.activeProv = activeProv; paintDonut(); },
    }));
    legList.replaceChildren();
    for (const p of provRows) {
      const v = metricDef.read(p);
      const pct = provSum > 0 ? Math.round((v / provSum) * 100) : 0;
      const btn = el('button', `ua-leg-row${activeProv === p.key ? ' is-active' : ''}`);
      btn.type = 'button';
      const valText = metricDef.id === 'cost' && v <= 0 && p.unpricedRuns > 0
        ? `未定价 · ${p.runs} 次`
        : `${metricDef.compact(v, p)} · ${pct}%`;
      btn.append(
        el('span', `ua-dot ${providerCls(p.key)}`),
        el('span', 'ua-leg-name', p.label),
        el('span', 'ua-leg-val', valText),
      );
      btn.addEventListener('click', () => { activeProv = activeProv === p.key ? null : p.key; uiState.activeProv = activeProv; paintDonut(); });
      legList.append(btn);
    }
  };
  paintDonut();
  donutRow.append(donutHost, legList);
  engCard.append(donutRow);

  // Right: Token Anatomy Card (Input / Output / Cache Write / Cache Read + Cache Hit Hero)
  const tokCard = el('div', 'ua-card');
  const tokHead = el('div', 'ua-card-head');
  const t = data.tokens || {};
  tokHead.append(
    el('h4', 'ua-card-title', 'Token 构成剖析'),
    el('span', 'ua-hit-badge', `缓存命中 ${fmtPct(t.cacheHitRate || 0, 1)}`),
  );
  tokCard.append(tokHead);

  const parts = [
    { key: 'in', label: '净输入 Input', val: t.input || 0, cls: 't-in' },
    { key: 'out', label: '生成输出 Output', val: t.output || 0, cls: 't-out' },
    { key: 'cw', label: '缓存写入 Write', val: t.cacheWrite || 0, cls: 't-cw' },
    { key: 'cr', label: '缓存复用 Read', val: t.cacheRead || 0, cls: 't-cr' },
  ];
  const gross = Math.max(1, parts.reduce((s, p) => s + p.val, 0));
  const compBar = el('div', 'ua-comp-bar');
  compBar.setAttribute('aria-label', 'Token 构成比例条');
  for (const p of parts) {
    if (p.val <= 0) continue;
    const seg = el('span', `ua-comp-seg ${p.cls}`);
    seg.style.width = `${Math.max(2, (p.val / gross) * 100)}%`;
    compBar.append(seg);
  }
  const tokGrid = el('div', 'ua-tok-grid');
  for (const p of parts) {
    const cell = el('div', 'ua-tok-cell');
    const lbl = el('span', 'ua-tok-lbl');
    lbl.append(el('span', `ua-dot ${p.cls}`), el('span', '', p.label));
    cell.append(lbl, el('strong', 'ua-tok-val', `${fmtTokens(p.val)} (${((p.val / gross) * 100).toFixed(1)}%)`));
    tokGrid.append(cell);
  }
  tokCard.append(compBar, tokGrid);
  pair.append(engCard, tokCard);
  wrap.append(pair);

  // (d) Anti-Truncation Single-Metric Ranked Leaderboards (Models & Projects)
  const renderBoard = (title, items, { expandableKey, clickable = false, showProviderDot = false } = {}) => {
    const card = el('div', 'ua-card');
    const sorted = (items || []).slice().sort((a, b) => metricDef.read(b) - metricDef.read(a) || b.runs - a.runs);
    const totalVal = sorted.reduce((s, x) => s + metricDef.read(x), 0);
    const maxVal = sorted.length ? metricDef.read(sorted[0]) : 0;
    const expanded = Boolean(uiState.expanded?.[expandableKey]);
    const visible = expanded ? sorted : sorted.slice(0, 6);

    const head = el('div', 'ua-card-head');
    head.append(el('h4', 'ua-card-title', title), el('span', 'ua-card-hint', clickable ? '点击项目查看对话明细' : `${sorted.length} 项`));
    card.append(head);

    const list = el('div', 'ua-rank-list');
    visible.forEach((item, idx) => {
      const primaryVal = metricDef.read(item);
      const widthPct = maxVal > 0 && primaryVal > 0 ? Math.max(2, Math.round((primaryVal / maxVal) * 100)) : 0;
      const share = totalVal > 0 && primaryVal > 0
        ? `${Math.round((primaryVal / totalVal) * 100)}%`
        : (metricDef.id === 'cost' && item.unpricedRuns > 0 ? '—' : '0%');
      const row = el(clickable ? 'button' : 'div', `ua-rank-row${clickable ? ' is-clickable' : ''}`);
      if (clickable) row.type = 'button';

      const top = el('div', 'ua-rank-top');
      const left = el('span', 'ua-rank-name');
      left.append(el('span', 'ua-rank-idx', `#${idx + 1}`));
      if (showProviderDot && item.provider) left.append(el('span', `ua-dot ${providerCls(item.provider)}`));
      left.append(el('span', 'ua-rank-lbl', item.label));

      const right = el('span', 'ua-rank-primary');
      right.append(el('strong', '', metricDef.fmt(primaryVal, item)), el('span', 'ua-rank-pct', share));
      if (clickable) right.append(icon('chevron-right', 14));
      top.append(left, right);

      const track = el('div', 'ua-rank-track');
      const fill = el('span', `ua-attr-fill ${showProviderDot && item.provider ? providerCls(item.provider) : 'p-accent'}`);
      fill.style.width = `${widthPct}%`;
      track.append(fill);

      const sub = el('div', 'ua-rank-sub');
      const metaBits = [
        `${item.runs} 次`,
        `净 ${fmtTokens(item.nonCacheReadTokens)} tok`,
        item.aiComputeMs ? `算力 ${fmtDuration(item.aiComputeMs)}` : null,
        item.costUsd > 0 ? fmtUsd(item.costUsd) : null,
        item.unpricedRuns > 0 ? `未定价 ${item.unpricedRuns} 次` : null,
      ].filter(Boolean);
      sub.textContent = metaBits.join(' · ');

      row.append(top, track, sub);
      if (clickable && onOpenProject) row.addEventListener('click', () => onOpenProject(item));
      list.append(row);
    });
    card.append(list);

    if (sorted.length > 6) {
      const more = el('button', 'link-btn ua-more-btn', expanded ? '收起' : `展开其余 ${sorted.length - 6} 项`);
      more.type = 'button';
      more.addEventListener('click', () => {
        uiState.expanded = { ...(uiState.expanded || {}), [expandableKey]: !expanded };
        onStateChange();
      });
      card.append(more);
    }
    return card;
  };

  const boards = el('div', 'ua-boards-grid');
  boards.append(
    renderBoard('按模型归因', data.byModel, { expandableKey: 'models', showProviderDot: true }),
    renderBoard('按项目归因', data.byProject, { expandableKey: 'projects', clickable: true }),
  );
  wrap.append(boards);
  if (data.autoCompactions) {
    const { count, chats, models } = data.autoCompactions;
    const card = el('div', 'ua-card');
    card.append(el('h4', 'ua-card-title', `自动压缩 · ${count} 次`));
    for (const [label, rows] of [['按对话', chats], ['按模型', models]]) {
      if (!rows.length) continue;
      const group = el('details', '');
      group.append(el('summary', '', label + ' · ' + rows.length + ' 项'));
      for (const item of rows) {
        const row = el('div', 'ua-rank-top');
        row.append(el('span', 'ua-rank-lbl', item.label), el('strong', 'ua-rank-primary', item.count + ' 次'));
        group.append(row);
      }
      card.append(group);
    }
    wrap.append(card);
  }
  return wrap;
}
