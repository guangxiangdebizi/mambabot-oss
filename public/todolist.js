// 待办清单 tab of the user center. A todo has no date, deadline or reminder, so nothing in it ever
// expires: it is open until it is done, and that is the only state shown. Open items keep the
// owner's order (new ones on top, drag the handle to move one); done items fold away below and can
// be reopened or cleared. Claude can read and add items too (assistant-tasks MCP, src/todos.js).
import { icon } from './icons.js';
import { el } from './dom.js';
import { makeSortable } from './sortable.js';

let ctx = null;
let root = null;
const ui = {};
const st = { list: [], loaded: false, error: '', editing: null, menu: null, showDone: false, busy: new Set(), seq: 0, filter: '', prio: '' };

function iconBtn(name, label, onClick, cls = 'icon-btn') {
  const b = el('button', cls);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.title = label;
  b.append(icon(name, 18));
  b.addEventListener('click', onClick);
  return b;
}

export function initTodos(c, node) {
  ctx = c;
  root = node;
  // Built once: re-rendering the lists never disturbs what is being typed here.
  ui.form = el('form', 'td-add');
  ui.form.noValidate = true;
  ui.input = el('input');
  ui.input.type = 'text';
  ui.input.maxLength = 500;
  ui.input.placeholder = '添加待办，回车保存';
  ui.input.autocomplete = 'off';
  ui.input.enterKeyHint = 'done';
  ui.input.setAttribute('aria-label', '新的待办');
  ui.add = el('button', 'btn btn-primary btn-sm', '添加');
  ui.add.type = 'submit';
  ui.form.append(ui.input, ui.add);
  ui.form.addEventListener('submit', (e) => { e.preventDefault(); add(); });
  ui.filterBar = el('div', 'td-filter-bar');
  ui.filterIn = el('input');
  ui.filterIn.type = 'search';
  ui.filterIn.placeholder = '筛选待办…';
  ui.filterIn.addEventListener('input', () => { st.filter = ui.filterIn.value; render(); });
  ui.prioBtn = el('button', 'btn btn-ghost btn-sm', '仅高优');
  ui.prioBtn.type = 'button';
  ui.prioBtn.setAttribute('aria-pressed', 'false');
  ui.prioBtn.addEventListener('click', () => {
    st.prio = st.prio === 'high' ? '' : 'high';
    ui.prioBtn.setAttribute('aria-pressed', String(st.prio === 'high'));
    render();
  });
  ui.filterBar.append(ui.filterIn, ui.prioBtn);
  ui.error = el('p', 'sheet-error');
  ui.error.hidden = true;
  ui.open = el('ul', 'td-list');
  ui.open.setAttribute('aria-label', '未完成');
  ui.empty = el('div', 'uc-empty td-empty');
  ui.empty.append(icon('todo', 28), el('p', 'uc-empty-title', '没有未完成的待办'), el('p', 'uc-empty-text', '待办不设截止时间，做完勾掉就好。'));
  ui.doneHead = el('div', 'td-done-head');
  ui.doneToggle = el('button', 'td-done-toggle');
  ui.doneToggle.type = 'button';
  ui.doneToggle.addEventListener('click', () => { st.showDone = !st.showDone; render(); });
  ui.clear = el('button', 'link-btn', '清除已完成');
  ui.clear.type = 'button';
  ui.clear.addEventListener('click', clearDone);
  ui.doneHead.append(ui.doneToggle, ui.clear);
  ui.done = el('ul', 'td-list td-done');
  ui.done.setAttribute('aria-label', '已完成');
  root.append(ui.form, ui.filterBar, ui.error, ui.open, ui.empty, ui.doneHead, ui.done);
  makeSortable(root, {
    handle: '.td-grip',
    scroller: root.closest('.sheet-body'),
    onEnd: (list, ids) => { if (ids && list === ui.open) saveOrder(ids); },
  });
}

export async function loadTodos() {
  const seq = ++st.seq;
  try {
    const d = await ctx.api('/api/todos');
    if (seq !== st.seq) return;
    apply(d);
    st.error = '';
  } catch (err) {
    if (seq !== st.seq || err.status === 401) return;
    st.error = err.message;
  }
  st.loaded = true;
  render();
}

export function onTodosEvent() {
  if (root?.closest('dialog')?.open) loadTodos();
}

function apply(d) {
  if (Array.isArray(d?.todos)) st.list = d.todos;
  const open = st.list.filter((t) => !t.done).length;
  ctx.setCount('todos', open ? String(open) : '');
}

/** One change on the server; the list it answers with replaces ours. */
async function change(path, opts, { key = null, after } = {}) {
  st.seq += 1; // an older load must not overwrite this answer
  if (key) st.busy.add(key);
  render();
  try {
    const d = await ctx.api(path, opts);
    apply(d);
    after?.(d);
    ctx.changed();
    return true;
  } catch (err) {
    if (err.status !== 401) ctx.flash(err.message);
    if (err.status === 409 || err.status === 404) loadTodos();
    return false;
  } finally {
    if (key) st.busy.delete(key);
    render();
  }
}

async function add() {
  const text = ui.input.value.trim();
  if (!text) { ui.input.focus(); return; }
  ui.add.disabled = true;
  const ok = await change('/api/todos', { method: 'POST', body: { text } });
  ui.add.disabled = false;
  if (ok) ui.input.value = '';
  ui.input.focus();
}

function toggle(t, li) {
  if (st.busy.has(t.id)) return;
  // Let the tick show for a moment before the item moves to the other list.
  li.classList.add('ticking');
  li.querySelector('.td-check')?.setAttribute('aria-checked', String(!t.done));
  setTimeout(() => change(`/api/todos/${t.id}`, { method: 'PATCH', body: { done: !t.done } }, { key: t.id }), t.done ? 0 : 280);
}

function saveOrder(ids) {
  const byId = new Map(st.list.map((t) => [t.id, t]));
  st.list = [...ids.map((id) => byId.get(id)).filter(Boolean), ...st.list.filter((t) => t.done)];
  change('/api/todos/order', { method: 'PUT', body: { ids } });
}

async function remove(t) {
  if (!(await ctx.confirm('删除这条待办？', t.text, '删除', true))) return;
  change(`/api/todos/${t.id}`, { method: 'DELETE' }, { key: t.id });
}

async function clearDone() {
  const n = st.list.filter((t) => t.done).length;
  if (!n || !(await ctx.confirm('清除已完成的待办？', `${n} 条已完成的待办会被删除。`, '清除', true))) return;
  change('/api/todos/clear-done', { method: 'POST', body: {} });
}

function saveEdit(t, text, note) {
  const body = {};
  if (text.trim() !== t.text) body.text = text;
  if (note.trim() !== (t.note || '')) body.note = note;
  st.editing = null;
  if (!Object.keys(body).length) { render(); return; }
  change(`/api/todos/${t.id}`, { method: 'PATCH', body }, { key: t.id });
}

/* ---------------- rendering ---------------- */

function editor(t) {
  const form = el('form', 'td-edit');
  form.noValidate = true;
  const text = el('input');
  text.type = 'text';
  text.maxLength = 500;
  text.value = t.text;
  text.setAttribute('aria-label', '待办内容');
  const note = el('textarea', 'td-edit-note');
  note.rows = 2;
  note.maxLength = 4000;
  note.placeholder = '备注（可选）';
  note.value = t.note || '';
  note.setAttribute('aria-label', '备注');
  const actions = el('div', 'td-edit-actions');
  const del = el('button', 'btn btn-ghost btn-sm td-del', '删除');
  del.type = 'button';
  del.addEventListener('click', () => { st.editing = null; remove(t); });
  const cancel = el('button', 'btn btn-ghost btn-sm', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', () => { st.editing = null; render(); });
  const save = el('button', 'btn btn-primary btn-sm', '保存');
  save.type = 'submit';
  actions.append(del, el('span', 'td-edit-gap'), cancel, save);
  form.append(text, note, actions);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!text.value.trim()) { text.focus(); return; }
    saveEdit(t, text.value, note.value);
  });
  // Esc leaves the editor, not the whole sheet.
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); st.editing = null; render(); }
    if (e.key === 'Enter' && e.target === note && (e.ctrlKey || e.metaKey)) form.requestSubmit();
  });
  requestAnimationFrame(() => { if (text.isConnected) { text.focus(); text.setSelectionRange(text.value.length, text.value.length); } });
  return form;
}

function item(t) {
  const busy = st.busy.has(t.id);
  const li = el('li', `td-item${t.done ? ' done' : ''}${busy ? ' busy' : ''}`);
  if (!t.done) li.dataset.sortId = t.id;
  const check = el('button', 'td-check');
  check.type = 'button';
  check.setAttribute('role', 'checkbox');
  check.setAttribute('aria-checked', String(t.done));
  check.setAttribute('aria-label', `${t.done ? '标为未完成' : '完成'}：${t.text}`);
  check.append(icon('check', 14));
  check.disabled = busy;
  check.addEventListener('click', () => toggle(t, li));
  li.append(check);
  if (st.editing === t.id) {
    st.menu = null;
    li.classList.add('editing');
    li.append(editor(t));
    return li;
  }
  const main = el('div', 'td-main');
  // Tapping the text opens the editor (on touch screens the only way in; it also deletes).
  const text = el('button', 'td-text', t.text);
  text.type = 'button';
  text.title = '编辑';
  text.addEventListener('click', () => { st.editing = t.id; render(); });
  if (t.priority === 'high') main.append(el('span', 'td-prio-high', '高优'));
  main.append(text);
  if (t.note) main.append(el('p', 'td-note', t.note));
  if (t.by === 'claude') main.append(el('span', 'td-by', 'AI 记的'));
  if (t.sourceConvId || t.linkedConvIds?.length) {
    const cid = t.sourceConvId || t.linkedConvIds[t.linkedConvIds.length - 1];
    const lnk = el('button', 'link-btn', '查看关联对话');
    lnk.type = 'button';
    lnk.addEventListener('click', () => ctx.openConversation?.(cid));
    main.append(lnk);
  }
  // With a mouse, 编辑 / 交给 AI / 删除 appear on hover. On a touch screen (no hover) a visible ··· shows them.
  const actions = el('div', 'td-actions');
  const menuOpen = st.menu === t.id;
  if (menuOpen) li.classList.add('menu-open');
  const more = iconBtn('more', menuOpen ? '收起操作' : '更多操作', () => { st.menu = menuOpen ? null : t.id; render(); }, 'icon-btn td-more');
  more.setAttribute('aria-expanded', String(menuOpen));
  actions.append(
    more,
    ...(!t.done ? [
      iconBtn('sparkles', '交给 AI 执行', () => { st.menu = null; ctx.runTodoWithAi?.(t); }, 'icon-btn td-act'),
      iconBtn('clock', '转为定时任务', () => { st.menu = null; ctx.todoToTask?.(t); }, 'icon-btn td-act'),
    ] : []),
    iconBtn('pencil', '编辑', () => { st.editing = t.id; render(); }, 'icon-btn td-act'),
    iconBtn('trash', '删除', () => { st.menu = null; remove(t); }, 'icon-btn td-act'),
  );
  li.append(main, actions);
  // Only open items can be reordered; done ones have no handle and no empty column for it.
  if (!t.done) {
    const grip = el('span', 'td-grip');
    grip.title = '拖动排序';
    grip.append(icon('grip', 18));
    li.append(grip);
  }
  return li;
}

function render() {
  if (!root) return;
  ui.error.textContent = st.error;
  ui.error.hidden = !st.error;
  const q = st.filter.trim().toLowerCase();
  const match = (t) => (!q || `${t.text} ${t.note || ''}`.toLowerCase().includes(q)) && (!st.prio || t.priority === st.prio);
  const open = st.list.filter((t) => !t.done && match(t));
  const done = st.list.filter((t) => t.done && match(t));
  if (ui.filterBar) ui.filterBar.hidden = st.list.length < 3 && !q && !st.prio;
  ui.open.replaceChildren(...open.map(item));
  ui.open.hidden = !open.length;
  ui.empty.hidden = !st.loaded || open.length > 0 || Boolean(st.error);
  ui.doneHead.hidden = !done.length;
  ui.doneToggle.replaceChildren(el('span', '', `已完成 ${done.length}`), icon('chevron-down', 16));
  ui.doneToggle.setAttribute('aria-expanded', String(st.showDone));
  ui.done.hidden = !st.showDone || !done.length;
  ui.done.replaceChildren(...(st.showDone ? done.map(item) : []));
}
