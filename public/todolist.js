// 待办清单 (Todos) L2 scannable list + L3 full detail/editor drill-down.
// Every list item stays strictly clamped to 1-2 lines so long multi-paragraph notes never form a wall of text;
// tapping any todo drills into L3 Detail for full reading, editing, priority, AI execution & task conversion.
import { icon } from './icons.js';
import { el } from './dom.js';
import { makeSortable } from './sortable.js';
import { drillGroup, drillRow } from './drilldown.js';

let ctx = null;
let root = null;
const ui = {};
const st = {
  list: [], loaded: false, error: '', showDone: false, busy: new Set(), seq: 0,
  filter: '', prio: '', sortMode: false, detailId: null,
};

const PRIO_OPTS = [['low', '低优'], ['normal', '普通'], ['high', '高优']];
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export function initTodos(c, node) {
  ctx = c;
  root = node;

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
  ui.filterIn.setAttribute('aria-label', '筛选待办');
  ui.filterIn.addEventListener('input', () => { st.filter = ui.filterIn.value; render(); });
  ui.prioBtn = el('button', 'btn btn-ghost btn-sm', '仅高优');
  ui.prioBtn.type = 'button';
  ui.prioBtn.setAttribute('aria-pressed', 'false');
  ui.prioBtn.addEventListener('click', () => {
    st.prio = st.prio === 'high' ? '' : 'high';
    ui.prioBtn.setAttribute('aria-pressed', String(st.prio === 'high'));
    render();
  });
  ui.sortBtn = el('button', 'btn btn-ghost btn-sm td-sort-toggle', '排序');
  ui.sortBtn.type = 'button';
  ui.sortBtn.setAttribute('aria-pressed', 'false');
  ui.sortBtn.addEventListener('click', () => {
    st.sortMode = !st.sortMode;
    ui.sortBtn.setAttribute('aria-pressed', String(st.sortMode));
    ui.sortBtn.textContent = st.sortMode ? '完成排序' : '排序';
    root.classList.toggle('td-sorting-mode', st.sortMode);
    render();
  });
  ui.filterBar.append(ui.filterIn, ui.prioBtn, ui.sortBtn);

  ui.error = el('p', 'sheet-error');
  ui.error.hidden = true;
  ui.open = el('ul', 'td-list');
  ui.open.setAttribute('aria-label', '未完成');
  ui.empty = el('div', 'uc-empty td-empty');
  ui.empty.append(icon('todo', 28), el('p', 'uc-empty-title', '没有未完成的待办'), el('p', 'uc-empty-text', '待办不设截止时间，点进任意一条可查看完整备注或交给 AI 执行。'));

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

window.addEventListener('mb:back', () => { if (st.error) onTodosEvent(); });

export function onTodosEvent() {
  if (root?.closest('dialog')?.open) loadTodos();
}

function apply(d) {
  if (Array.isArray(d?.todos)) st.list = d.todos;
  const open = st.list.filter((t) => !t.done).length;
  ctx.setCount('todos', open ? String(open) : '');
}

async function change(path, opts, { key = null, after } = {}) {
  st.seq += 1;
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
  li?.classList.add('ticking');
  li?.querySelector('.td-check')?.setAttribute('aria-checked', String(!t.done));
  setTimeout(() => change(`/api/todos/${t.id}`, { method: 'PATCH', body: { done: !t.done } }, { key: t.id }), t.done ? 0 : 240);
}

function saveOrder(ids) {
  const byId = new Map(st.list.map((t) => [t.id, t]));
  st.list = [...ids.map((id) => byId.get(id)).filter(Boolean), ...st.list.filter((t) => t.done)];
  change('/api/todos/order', { method: 'PUT', body: { ids } });
}

async function remove(t, fromDetail = false) {
  if (!(await ctx.confirm('删除这条待办？', t.text, '删除', true))) return;
  const ok = await change(`/api/todos/${t.id}`, { method: 'DELETE' }, { key: t.id });
  if (ok && fromDetail) ctx.popDetail?.();
}

async function clearDone() {
  const n = st.list.filter((t) => t.done).length;
  if (!n || !(await ctx.confirm('清除已完成的待办？', `${n} 条已完成的待办会被删除。`, '清除', true))) return;
  change('/api/todos/clear-done', { method: 'POST', body: {} });
}

/* ---------------- L3 Detail & Edit View ---------------- */

function openTodoDetail(t) {
  st.detailId = t.id;
  ctx.pushDetail?.({
    title: '待办详情',
    backLabel: '待办清单',
    onPop: () => { st.detailId = null; },
    render: () => buildDetailView(t.id),
  });
}

function buildDetailView(todoId) {
  const t = st.list.find((x) => x.id === todoId);
  const wrap = el('div', 'dd-detail td-detail-view');
  if (!t) {
    wrap.append(el('p', 'sheet-muted', '这条待办已不存在。'));
    return wrap;
  }

  let curPrio = t.priority || 'normal';
  const form = el('form', 'dd-detail-card td-detail-form');
  form.noValidate = true;

  const titleLab = el('label', 'field-label', '待办标题');
  const titleIn = el('input');
  titleIn.type = 'text';
  titleIn.maxLength = 500;
  titleIn.value = t.text || '';
  titleIn.required = true;

  const prioWrap = el('div', 'ui-field');
  prioWrap.append(el('span', 'field-label', '优先级'));
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '待办优先级');
  for (const [val, label] of PRIO_OPTS) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(curPrio === val));
    b.addEventListener('click', () => {
      curPrio = val;
      for (const btn of seg.children) btn.setAttribute('aria-checked', String(btn === b));
    });
    seg.append(b);
  }
  prioWrap.append(seg);

  const noteLab = el('label', 'field-label', '详细备注');
  const noteIn = el('textarea', 'td-edit-note td-detail-note');
  noteIn.rows = Math.min(14, Math.max(5, String(t.note || '').split('\n').length + 2));
  noteIn.maxLength = 4000;
  noteIn.placeholder = '补充背景、步骤、拆解清单或链接…';
  noteIn.value = t.note || '';

  const meta = el('div', 'dd-detail-meta');
  meta.append(el('span', '', t.done ? '状态：已完成' : '状态：进行中'));
  if (t.by === 'claude') meta.append(el('span', '', '来源：AI 记录'));
  if (t.createdAt) meta.append(el('span', '', `创建于 ${String(t.createdAt).slice(0, 10)}`));

  const acts = el('div', 'dd-detail-acts');
  const saveBtn = el('button', 'btn btn-primary btn-sm', '保存修改');
  saveBtn.type = 'submit';
  const doneBtn = el('button', 'btn btn-ghost btn-sm', t.done ? '标为未完成' : '标为已完成');
  doneBtn.type = 'button';
  doneBtn.addEventListener('click', async () => {
    doneBtn.disabled = true;
    const ok = await change(`/api/todos/${t.id}`, { method: 'PATCH', body: { done: !t.done } }, { key: t.id });
    if (ok) ctx.popDetail?.();
    else doneBtn.disabled = false;
  });
  acts.append(saveBtn, doneBtn);

  form.append(titleLab, titleIn, prioWrap, noteLab, noteIn, meta, acts);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nextText = titleIn.value.trim();
    if (!nextText) { titleIn.focus(); return; }
    saveBtn.disabled = true;
    const body = {};
    if (nextText !== t.text) body.text = nextText;
    if (noteIn.value.trim() !== (t.note || '').trim()) body.note = noteIn.value.trim();
    if (curPrio !== (t.priority || 'normal')) body.priority = curPrio;
    if (!Object.keys(body).length) {
      ctx.flash('没有改动', 'ok');
      saveBtn.disabled = false;
      return;
    }
    const ok = await change(`/api/todos/${t.id}`, { method: 'PATCH', body }, { key: t.id });
    saveBtn.disabled = false;
    if (ok) { ctx.flash('已保存待办', 'ok'); ctx.popDetail?.(); }
  });
  wrap.append(form);

  // Never close the editor and act on a different version from the one on screen.
  function handOff(next, action) {
    if (st.busy.has(t.id)) { ctx.flash('待办正在保存，请稍候。'); return; }
    const current = st.list.find(x => x.id === t.id);
    if (!current || current.done || current.text !== t.text || current.note !== t.note || current.projectId !== t.projectId) {
      ctx.flash('待办已在别处更新，请先核对。');
      return;
    }
    if (titleIn.value.trim() !== t.text || noteIn.value.trim() !== (t.note || '').trim()
        || curPrio !== (t.priority || 'normal')) {
      ctx.flash('有未保存的修改。请先保存，再' + action + '。');
      saveBtn.focus();
      return;
    }
    next?.(current);
  }

  // Action directory group
  const actionRows = [];
  if (!t.done) {
    actionRows.push(
      drillRow({
        iconName: 'sparkles',
        title: '交给 AI 执行',
        subtitle: '把标题与完整备注带入新对话，直接开始推进',
        onClick: () => handOff(ctx.runTodoWithAi, '交给 AI 执行'),
      }),
      drillRow({
        iconName: 'clock',
        title: '转为定时任务',
        subtitle: '为这条待办配置定时自动执行计划',
        onClick: () => handOff(ctx.todoToTask, '转为定时任务'),
      }),
    );
  }
  const linkedId = t.sourceConvId || t.linkedConvIds?.[t.linkedConvIds.length - 1];
  if (linkedId) {
    actionRows.push(drillRow({
      iconName: 'message',
      title: '查看关联对话',
      subtitle: '跳转到记录或讨论这条待办的原对话',
      onClick: () => ctx.openConversation?.(linkedId),
    }));
  }
  actionRows.push(drillRow({
    iconName: 'trash',
    title: '删除这条待办',
    cls: 'td-danger-row',
    chevron: false,
    onClick: () => remove(t, true),
  }));
  wrap.append(drillGroup('快捷操作', actionRows));
  return wrap;
}

/* ---------------- L2 Scannable List Item ---------------- */

function item(t) {
  const busy = st.busy.has(t.id);
  const li = el('li', `td-item dd-td-item${t.done ? ' done' : ''}${busy ? ' busy' : ''}`);
  if (!t.done) li.dataset.sortId = t.id;

  const check = el('button', 'td-check');
  check.type = 'button';
  check.setAttribute('role', 'checkbox');
  check.setAttribute('aria-checked', String(t.done));
  check.setAttribute('aria-label', `${t.done ? '标为未完成' : '完成'}：${t.text}`);
  check.append(icon('check', 14));
  check.disabled = busy;
  check.addEventListener('click', (e) => { e.stopPropagation(); toggle(t, li); });

  const main = el('button', 'td-row-btn');
  main.type = 'button';
  main.addEventListener('click', () => openTodoDetail(t));

  const body = el('span', 'td-row-body');
  const head = el('span', 'td-row-head');
  const title = el('span', 'td-row-title', t.text);
  if (t.priority === 'high') title.prepend(el('span', 'dd-badge tone-danger', '高优'));
  head.append(title);
  body.append(head);

  const preview = oneLine(t.note);
  const metaBits = [];
  if (t.by === 'claude') metaBits.push('AI 记的');
  if (t.sourceConvId || t.linkedConvIds?.length) metaBits.push('有关联对话');
  const subText = preview || metaBits.join(' · ');
  if (subText) body.append(el('span', 'td-row-sub', preview && metaBits.length ? `${metaBits.join(' · ')} · ${preview}` : subText));

  main.append(body, icon('chevron-right', 15));
  li.append(check, main);

  if (!t.done) {
    const grip = el('span', 'td-grip');
    grip.title = '拖动排序';
    grip.append(icon('grip', 17));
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
  if (ui.filterBar) ui.filterBar.hidden = st.list.length < 2 && !q && !st.prio;
  if (ui.sortBtn) ui.sortBtn.hidden = open.length < 2;
  ui.open.replaceChildren(...open.map(item));
  ui.open.hidden = !open.length;
  ui.empty.hidden = !st.loaded || open.length > 0 || Boolean(st.error);
  ui.doneHead.hidden = !done.length;
  ui.doneToggle.replaceChildren(el('span', '', `已完成 ${done.length}`), icon('chevron-down', 16));
  ui.doneToggle.setAttribute('aria-expanded', String(st.showDone));
  ui.done.hidden = !st.showDone || !done.length;
  ui.done.replaceChildren(...(st.showDone ? done.map(item) : []));
}
