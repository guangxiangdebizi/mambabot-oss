// Prompt templates in the page: the owner's list (/api/snippets), putting one into the composer
// with its placeholders filled, and the rows the "/" menu (/p) and Cmd+K show for them.
// The Settings page that edits them is snippets-settings.js.
import { el } from './dom.js';
import { fillSnippet, localDay, matchSnippets, placeholdersIn } from './snippet-fill.js';

const FRESH_MS = 15000;
const SELECTION_MS = 120000;

let h = null;
let list = null;
let loadedAt = 0;
let loading = null;
let picked = { text: '', at: 0 };

const preview = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** `hooks`: api, toast, input, setComposer, openSettings. */
export function initSnippets(hooks) {
  h = hooks;
  // Text selected in the conversation, kept for {{selection}}: typing "/p" or opening Cmd+K
  // moves the focus, and with it the page's selection.
  document.addEventListener('selectionchange', () => {
    const sel = document.getSelection();
    const text = sel?.toString().trim();
    const node = sel?.anchorNode?.nodeType === 1 ? sel.anchorNode : sel?.anchorNode?.parentElement;
    if (!text || !node || node.closest('form, input, textarea, dialog, [contenteditable]')) return;
    picked = { text, at: Date.now() };
  });
}

/** The list, read again when older than a few seconds; `onFresh` runs once a new copy is in. */
export function snippetList(onFresh = null) {
  if (h && !loading && (!list || Date.now() - loadedAt > FRESH_MS)) {
    loading = h.api('/api/snippets')
      .then((r) => { list = r.snippets || []; loadedAt = Date.now(); onFresh?.(); })
      .catch(() => {})
      .finally(() => { loading = null; });
  }
  return list || [];
}

/** After Settings changed the list. */
export function setSnippetList(next) {
  list = next;
  loadedAt = Date.now();
}

function selectedText() {
  const sel = document.getSelection();
  const node = sel?.anchorNode?.nodeType === 1 ? sel.anchorNode : sel?.anchorNode?.parentElement;
  const now = sel?.toString().trim();
  if (now && node && !node.closest('form, input, textarea, dialog')) return now;
  return Date.now() - picked.at < SELECTION_MS ? picked.text : '';
}

/**
 * Puts template `s` into the composer. From the "/" menu it replaces the "/p …" typed there;
 * otherwise it goes in at the caret. {{selection}} is the text selected in the conversation,
 * or else what the composer already holds (which the template then takes in).
 */
export async function insertSnippet(s, { fromSlash = false } = {}) {
  const input = h.input();
  const uses = placeholdersIn(s.text);
  const typed = fromSlash ? '' : input.value;
  let selection = '';
  let takesTyped = false;
  if (uses.includes('selection')) {
    selection = selectedText();
    if (!selection && typed.trim()) { selection = typed.trim(); takesTyped = true; }
    picked = { text: '', at: 0 };
  }
  let clipboard = '';
  if (uses.includes('clipboard')) {
    try { clipboard = await navigator.clipboard.readText(); } catch { h.toast?.('没能读取剪贴板，模板里剪贴板的位置先空着'); }
  }
  const keys = uses.filter(k => k.startsWith('input.'));
  const fields = keys.length ? await requestFields(s.name, keys) : {};
  if (!fields) return;
  const text = fillSnippet(s.text, { ...fields, selection, clipboard, date: localDay() });
  if (fromSlash || takesTyped || !typed) { h.setComposer(text); return; }
  const a = input.selectionStart ?? typed.length;
  const b = input.selectionEnd ?? a;
  h.setComposer(`${typed.slice(0, a)}${text}${typed.slice(b)}`);
  input.setSelectionRange(a + text.length, a + text.length);
}

/** Rows for the "/" menu while the composer holds "/p" or "/p <name>". */
export function slashSnippetRows(q, onFresh) {
  const all = snippetList(onFresh);
  const rows = matchSnippets(all, q).slice(0, 20).map((s) => ({
    name: `p ${s.name}`, description: preview(s.text), web: true, badge: '模板', run: () => insertSnippet(s, { fromSlash: true }),
  }));
  if (!all.length && list && !q) {
    rows.push({ name: 'p', description: '还没有模板：在设置里添加，或在对话里让 AI「把这段存成模板」', web: true, badge: '模板', run: () => h.openSettings?.('snippets') });
  }
  return rows;
}

/** Rows for Cmd+K: a few recent templates, or the ones matching what was typed. */
export function paletteSnippetRows(q, onFresh) {
  const all = snippetList(onFresh);
  const found = q ? matchSnippets(all, q).slice(0, 12) : all.slice(0, 5);
  return found.map((s) => ({
    id: `snippet:${s.id}`, group: '常用模板', icon: 'braces', label: s.name, sub: preview(s.text), hint: '插入', run: () => insertSnippet(s),
  }));
}

function requestFields(name, keys) {
  const dialog = el('dialog', 'dialog snippet-inputs');
  const form = el('form');
  form.method = 'dialog';
  form.append(el('h2', 'dialog-title', name));
  for (const key of keys) {
    const label = el('label', 'field-label', key.slice(6));
    label.append(Object.assign(el('input'), { name: key, required: true, autocomplete: 'off' }));
    form.append(label);
  }
  const actions = el('div', 'dialog-actions');
  const cancel = Object.assign(el('button', 'btn btn-ghost', '取消'), { type: 'button' });
  cancel.onclick = () => dialog.close();
  actions.append(cancel, Object.assign(el('button', 'btn btn-primary', '插入指令'), { value: 'ok' }));
  form.append(actions);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'ok' ? Object.fromEntries(new FormData(form)) : null);
    };
    dialog.showModal();
  });
}
