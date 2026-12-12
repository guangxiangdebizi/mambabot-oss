// Interactive searchable & sortable grid table for CSV/TSV and Excel Sheet previews.
// Preserves Excel merged-cell layouts cleanly while still enabling instant keyword row filtering.
import { el } from './dom.js';

const colName = (i) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

const NUM_RE = /^-?[\d,]+(\.\d+)?%?$/;
const toNum = (v) => {
  const s = String(v ?? '').trim();
  if (!NUM_RE.test(s)) return null;
  const n = Number(s.replace(/[,%]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** Builds a searchable, column-sortable table view from `{ rows, cols, merges }`. */
export function interactiveTable(t, { colLetters = false, header = false } = {}) {
  const container = el('div', 'grid-interactive');
  const hasMerges = Boolean(t.merges?.length);

  const tools = el('div', 'grid-tools');
  const search = el('input', 'grid-filter');
  search.type = 'search';
  search.placeholder = '过滤表格行…';
  search.setAttribute('aria-label', '过滤表格内容');
  const count = el('span', 'grid-count');
  tools.append(search, count);
  container.append(tools);

  const wrap = el('div', 'grid-wrap');
  container.append(wrap);

  let query = '';
  let sortCol = -1;
  let sortDir = 0; // 0 none, 1 asc, -1 desc

  const headRow = header && t.rows.length > 0 ? t.rows[0] : null;
  const baseBody = header && t.rows.length > 0 ? t.rows.slice(1) : t.rows;

  const renderMerged = () => {
    const table = el('table', 'grid');
    const covered = new Set();
    const spans = new Map();
    for (const [r0, c0, r1, c1] of t.merges || []) {
      spans.set(`${r0},${c0}`, { rs: r1 - r0 + 1, cs: c1 - c0 + 1 });
      for (let r = r0; r <= r1; r += 1) for (let c = c0; c <= c1; c += 1) if (r !== r0 || c !== c0) covered.add(`${r},${c}`);
    }
    if (colLetters) {
      const thead = el('thead');
      const tr = el('tr');
      tr.append(el('th', 'grid-corner'));
      for (let c = 0; c < t.cols; c += 1) tr.append(el('th', 'grid-col', colName(c)));
      thead.append(tr);
      table.append(thead);
    }
    const tbody = el('tbody');
    const q = query.toLowerCase();
    let shown = 0;
    t.rows.forEach((row, r) => {
      const match = !q || row.some((cell) => String(cell ?? '').toLowerCase().includes(q));
      const tr = el('tr');
      if (!match && (!header || r !== 0)) tr.hidden = true;
      else shown += 1;
      if (header && r === 0) tr.className = 'grid-head';
      tr.append(el('th', 'grid-row', String(r + 1)));
      for (let c = 0; c < t.cols; c += 1) {
        const key = `${r},${c}`;
        if (covered.has(key)) continue;
        const td = el('td', '', row[c] ?? '');
        const span = spans.get(key);
        if (span) { td.rowSpan = span.rs; td.colSpan = span.cs; }
        if (NUM_RE.test(row[c] ?? '')) td.className = 'num';
        tr.append(td);
      }
      tbody.append(tr);
    });
    table.append(tbody);
    wrap.replaceChildren(table);
    count.textContent = q ? `匹配 ${shown} / ${t.rows.length} 行` : `${t.rows.length} 行 × ${t.cols} 列`;
  };

  const renderFlat = () => {
    const q = query.toLowerCase();
    let rows = baseBody.map((row, idx) => ({ row, idx: idx + (headRow ? 2 : 1) }));
    if (q) rows = rows.filter(({ row }) => row.some((c) => String(c ?? '').toLowerCase().includes(q)));
    if (sortCol >= 0 && sortDir !== 0) {
      rows = [...rows].sort((a, b) => {
        const va = a.row[sortCol] ?? '';
        const vb = b.row[sortCol] ?? '';
        const na = toNum(va);
        const nb = toNum(vb);
        if (na !== null && nb !== null) return (na - nb) * sortDir;
        return String(va).localeCompare(String(vb), 'zh-CN', { numeric: true }) * sortDir;
      });
    }

    const table = el('table', 'grid');
    const thead = el('thead');
    const htr = el('tr');
    htr.append(el('th', 'grid-corner', '#'));
    for (let c = 0; c < t.cols; c += 1) {
      const label = headRow ? (headRow[c] || colName(c)) : colName(c);
      const mark = sortCol === c ? (sortDir === 1 ? ' ▲' : ' ▼') : '';
      const th = el('th', `grid-col grid-sort${sortCol === c ? ' active' : ''}`, `${label}${mark}`);
      th.title = '点击按此列排序';
      th.addEventListener('click', () => {
        if (sortCol !== c) { sortCol = c; sortDir = 1; }
        else if (sortDir === 1) sortDir = -1;
        else { sortCol = -1; sortDir = 0; }
        renderFlat();
      });
      htr.append(th);
    }
    thead.append(htr);
    table.append(thead);

    const tbody = el('tbody');
    for (const { row, idx } of rows) {
      const tr = el('tr');
      tr.append(el('th', 'grid-row', String(idx)));
      for (let c = 0; c < t.cols; c += 1) {
        const val = row[c] ?? '';
        const td = el('td', NUM_RE.test(val) ? 'num' : '', val);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(tbody);
    wrap.replaceChildren(table);
    count.textContent = q ? `匹配 ${rows.length} / ${baseBody.length} 行` : `${baseBody.length} 行 × ${t.cols} 列`;
  };

  const render = () => (hasMerges ? renderMerged() : renderFlat());
  search.addEventListener('input', () => { query = search.value.trim(); render(); });
  render();
  return container;
}
