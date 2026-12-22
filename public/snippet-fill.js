// Prompt template placeholders and name matching. No DOM and no imports: the page passes the
// values in (snippets.js), and the server tests import this file as it is.

export const PLACEHOLDERS = [
  { key: 'selection', label: '选中的文字' },
  { key: 'clipboard', label: '剪贴板' },
  { key: 'input.主题', label: '自定义变量' },
  { key: 'date', label: '今天的日期' },
];
const RE = /\{\{\s*(selection|clipboard|date|input\.[^\s{}]+)\s*\}\}/gi;

const normalized = key => key.includes('.') ? 'input.' + key.slice(6) : key.toLowerCase();

/** Built-in names ignore case. Custom field names keep it. */
export const placeholdersIn = (text) => [...new Set([...String(text || '').matchAll(RE)].map((m) => normalized(m[1])))];

/** `text` with each known placeholder replaced by its value (missing values become empty). */
export function fillSnippet(text, vars = {}) {
  return String(text || '').replace(RE, (_, k) => String(vars[normalized(k)] ?? ''));
}

export function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Templates whose name starts with `q`, then those whose name or text holds it. */
export function matchSnippets(list, q) {
  const k = String(q || '').trim().toLowerCase();
  if (!k) return [...list];
  const starts = list.filter((s) => s.name.toLowerCase().startsWith(k));
  const has = list.filter((s) => !starts.includes(s) && (s.name.toLowerCase().includes(k) || s.text.toLowerCase().includes(k)));
  return [...starts, ...has];
}

/** "/p" or "/p <name>" in the composer: the name typed so far ('' for just "/p"), else null. */
export function snippetQuery(value) {
  const m = String(value || '').match(/^\/p(?:\s+([^\n]*))?$/);
  return m ? (m[1] || '').trim() : null;
}
