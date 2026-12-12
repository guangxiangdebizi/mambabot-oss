// Rich tool-call & approval visualizers:
// 1. Line-level LCS Unified Diff renderer for Edit / Write / MultiEdit / fileChange.
// 2. Expandable, searchable, copyable tool output viewer (eliminating the dead-end 2000-char slice).
import { el } from './dom.js';

const MAX_DIFF_LINES = 180;
const OUTPUT_PREVIEW = 2000;

/** Extracts `{ filePath, oldText, newText }` from structured `part.diff` or legacy Edit detail text. */
export function extractDiff(part) {
  if (part?.diff && (typeof part.diff.oldText === 'string' || typeof part.diff.newText === 'string')) {
    return part.diff;
  }
  const detail = String(part?.detail || '');
  const m = detail.match(/^文件：([^\n]+)\n\n— 原内容 —\n([\s\S]*?)\n\n— 新内容 —\n([\s\S]*)$/);
  if (m) return { filePath: m[1].trim(), oldText: m[2], newText: m[3] };
  return null;
}

/** Lightweight O(N*M) LCS line diff capped at MAX_DIFF_LINES per side to keep UI instant. */
export function computeLineDiff(oldText = '', newText = '') {
  const a = oldText ? String(oldText).replace(/\r\n?/g, '\n').split('\n') : [];
  const b = newText ? String(newText).replace(/\r\n?/g, '\n').split('\n') : [];
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    return [
      ...a.slice(0, MAX_DIFF_LINES).map((line) => ({ kind: 'del', text: line })),
      ...(a.length > MAX_DIFF_LINES ? [{ kind: 'meta', text: `…（旧内容省略 ${a.length - MAX_DIFF_LINES} 行）` }] : []),
      ...b.slice(0, MAX_DIFF_LINES).map((line) => ({ kind: 'add', text: line })),
      ...(b.length > MAX_DIFF_LINES ? [{ kind: 'meta', text: `…（新内容省略 ${b.length - MAX_DIFF_LINES} 行）` }] : []),
    ];
  }
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ kind: 'ctx', text: a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ kind: 'del', text: a[i] }); i += 1; }
    else { out.push({ kind: 'add', text: b[j] }); j += 1; }
  }
  while (i < n) { out.push({ kind: 'del', text: a[i] }); i += 1; }
  while (j < m) { out.push({ kind: 'add', text: b[j] }); j += 1; }
  return out;
}

/** Builds a crisp red/green Unified Diff DOM node for Edit/Write tools and approvals. */
export function buildDiffNode(diff) {
  const rows = computeLineDiff(diff.oldText, diff.newText);
  const adds = rows.filter((r) => r.kind === 'add').length;
  const dels = rows.filter((r) => r.kind === 'del').length;

  const box = el('div', 'diff-box');
  const head = el('div', 'diff-head');
  head.append(
    el('span', 'diff-file', diff.filePath || '文件改动'),
    el('span', 'diff-stats', `+${adds} -${dels}`),
  );
  const pre = el('pre', 'diff-body');
  for (const r of rows) {
    const line = el('div', `diff-line diff-${r.kind}`);
    const sigil = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : r.kind === 'meta' ? '…' : ' ';
    line.append(el('span', 'diff-sigil', sigil), el('span', 'diff-text', r.text));
    pre.append(line);
  }
  box.append(head, pre);
  return box;
}

/** Builds an expandable, searchable, copyable tool output block. */
export function buildToolOutputNode(rawOutput, { toast } = {}) {
  const text = String(rawOutput || '');
  const isLong = text.length > OUTPUT_PREVIEW;
  let expanded = !isLong;
  let filter = '';

  const wrap = el('div', 'tool-out-wrap');
  const bar = el('div', 'tool-out-bar');
  const meta = el('span', 'tool-out-meta', `${text.length} 字符`);
  const acts = el('div', 'tool-out-acts');

  let searchInput = null;
  if (isLong || text.includes('\n')) {
    searchInput = el('input', 'tool-out-search');
    searchInput.type = 'search';
    searchInput.placeholder = '筛行…';
    searchInput.setAttribute('aria-label', '在输出中筛选包含关键词的行');
    acts.append(searchInput);
  }

  const copyBtn = el('button', 'link-btn', '复制');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1400);
    } catch {
      toast?.('复制失败，请手动选择');
    }
  });
  acts.append(copyBtn);

  let expandBtn = null;
  if (isLong) {
    expandBtn = el('button', 'link-btn', `展开全部 (${text.length} 字)`);
    expandBtn.type = 'button';
    acts.append(expandBtn);
  }
  bar.append(meta, acts);

  const pre = el('pre', 'tool-output');
  const renderText = () => {
    const q = filter.trim().toLowerCase();
    if (q) {
      const matched = text.split('\n').filter((l) => l.toLowerCase().includes(q));
      pre.textContent = matched.length ? matched.join('\n') : '（没有匹配的输出行）';
      meta.textContent = `命中 ${matched.length} 行`;
      return;
    }
    meta.textContent = `${text.length} 字符`;
    pre.textContent = expanded ? text : `${text.slice(0, OUTPUT_PREVIEW)}\n…（已折叠，剩余 ${text.length - OUTPUT_PREVIEW} 字）`;
    if (expandBtn) expandBtn.textContent = expanded ? '收起' : `展开全部 (${text.length} 字)`;
  };

  searchInput?.addEventListener('input', () => { filter = searchInput.value; renderText(); });
  expandBtn?.addEventListener('click', () => { expanded = !expanded; renderText(); });
  renderText();
  wrap.append(bar, pre);
  return wrap;
}
