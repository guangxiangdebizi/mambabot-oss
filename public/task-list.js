// The list of scheduled tasks with its search and filters. Everything but the rows is made once
// per visit and only brought up to date after that: the list refreshes by itself, and that must
// not take the caret, a word being composed with an input method, or the place in the list away.
import { icon } from './icons.js';
import { el } from './dom.js';
import { drillRow } from './drilldown.js';
import { keepPlace } from './keep-place.js';
import { setChildren } from './redraw.js';
import { whenInZone } from './task-form.js';
import { NO_FILTER, excerptOf, filterTasks, marked } from './task-filter.js';
import { ALL_TASKS, scopeName, scopeSelect, zoneLabel } from './task-scope.js';
import { statusText, taskState } from './task-status.js';

// About what a phone shows at once. A list that short is read sooner than it is searched, so the
// search and the state filter come with the ninth task.
const ONE_SCREEN = 8;
const STATES = [['all', '全部'], ['on', '已启用'], ['off', '已停用']];
const selectorOf = ({ task, part }) => (task ? `[data-task="${task}"][data-part="${part}"]` : null);

function button(cls, text, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/** Only what changed: a screen reader reads out a heading that is written again. */
const say = (node, text) => { if (node.textContent !== text) node.textContent = text; };

/** Text with the words that were searched for marked. */
const withMarks = (text, words) => marked(text, words).map((p) => (p.hit ? el('mark', 'task-hit', p.text) : document.createTextNode(p.text)));

/**
 * @param box     the element the list scrolls in
 * @param filter  { query, status, scope }, kept by the caller while a task's detail is open
 * @param data    () => { list, projects, timezone, loaded, error } as last read
 * @param on      { create, open(task), toggle(task) }
 */
export function createTaskList({ box, filter, data, on }) {
  const node = el('div', 'dd-view');
  const bar = el('div', 'tasks-bar');
  const zone = el('span', 'sheet-muted');
  const add = button('btn btn-primary btn-sm', null, on.create);
  add.append(icon('plus', 15), el('span', '', '新建任务'));
  bar.append(zone, add);
  const error = el('p', 'sheet-error');
  const reading = el('p', 'sheet-muted', '正在读取…');

  const change = (patch) => { Object.assign(filter, patch); paint({ stay: false }); };

  const search = el('input');
  Object.assign(search, { type: 'search', placeholder: '搜索名称或指令', autocomplete: 'off', spellcheck: false, enterKeyHint: 'search', value: filter.query });
  search.setAttribute('aria-label', '搜索定时任务的名称或指令');
  const typed = () => { if (search.value !== filter.query) change({ query: search.value }); };
  search.addEventListener('input', (e) => { if (!e.isComposing) typed(); }); // half a word finds nothing
  search.addEventListener('compositionend', typed);
  const find = el('div', 'task-search');
  find.append(icon('search', 17), search);

  const filters = el('div', 'task-filters');
  const states = el('div', 'seg');
  states.setAttribute('role', 'radiogroup');
  states.setAttribute('aria-label', '按启用状态筛选');
  const stateButtons = STATES.map(([id, label]) => {
    const b = button('', label, () => { if (filter.status !== id) change({ status: id }); });
    b.setAttribute('role', 'radio');
    const count = el('span', 'task-count');
    b.append(count);
    return { id, b, count };
  });
  states.append(...stateButtons.map(({ b }) => b));

  let scope = null; // { is, select }
  function scopeControl(projects, counts) {
    const is = JSON.stringify(projects.map((p) => [p.id, p.name, p.archived]));
    if (scope?.is !== is) {
      const had = scope && document.activeElement === scope.select;
      const select = scopeSelect(projects, filter.scope, { filter: true });
      select.id = 'task-scope';
      select.addEventListener('change', () => change({ scope: select.value }));
      for (const option of select.options) option.dataset.label = option.text;
      scope?.select.replaceWith(select);
      scope = { is, select };
      if (had) select.focus({ preventScroll: true });
    }
    const { select } = scope;
    if (select.value !== filter.scope) select.value = filter.scope;
    for (const option of select.options) {
      const text = option.dataset.label + (counts && !option.disabled ? `（${counts.get(option.value) || 0}）` : '');
      if (option.text !== text) option.text = text;
    }
    return select;
  }

  const head = el('div', 'dd-group-head');
  const title = el('h4', 'dd-group-title');
  title.setAttribute('aria-live', 'polite');
  title.tabIndex = -1;
  const clearAll = () => {
    search.value = '';
    change(NO_FILTER);
    title.focus({ preventScroll: true }); // its button is gone; the search would bring up the keyboard
  };
  const clear = button('link-btn task-clear', '清除筛选', clearAll);
  head.append(title);
  const rowsBox = el('div', 'dd-group-list');
  const group = el('section', 'dd-group');
  group.append(head, rowsBox);

  const rows = new Map(); // task id -> { is, node }: a row that says the same stays the same element
  function rowOf(t, { projects, timezone, words }) {
    const facts = [scopeName(t.projectId, projects), t.scheduleKind === 'once' ? '单次' : t.scheduleText];
    if (t.enabled && t.nextRunAt) facts.push(`下次 ${whenInZone(t.nextRunAt, timezone)}`);
    else if (!t.enabled) facts.push('已停用');
    if (t.lastRunAt) facts.push(`上次${statusText(t.lastStatus)}`);
    const subtitle = facts.join(' · ');
    const { badge = '', tone = '', note = '' } = taskState(t);
    const excerpt = excerptOf(t, words);
    const is = JSON.stringify([t.name, t.enabled, subtitle, badge, note, excerpt, words.map((w) => w.source)]);
    const known = rows.get(t.id);
    if (known?.is === is) return known.node;

    const sw = button('switch', null, (e) => { e.stopPropagation(); on.toggle(t); });
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(t.enabled));
    sw.setAttribute('aria-label', `${t.enabled ? '停用' : '启用'}「${t.name}」`);
    Object.assign(sw.dataset, { task: t.id, part: 'switch' });
    // A badge with more to say stands before it: beside the text it would leave a narrow column on a phone.
    const row = drillRow({ iconName: 'clock', title: t.name, subtitle, ...(note ? {} : { badge, badgeTone: tone }), trailing: sw, onClick: () => on.open(t) });
    Object.assign(row.querySelector('.dd-row-main').dataset, { task: t.id, part: 'open' });
    if (words.length) row.querySelector('.dd-row-title').replaceChildren(...withMarks(t.name, words));
    const more = [];
    if (note) {
      const line = el('span', 'task-said');
      line.append(el('span', `dd-badge${tone ? ` tone-${tone}` : ''}`, badge), ` ${note}`);
      more.push(line);
    }
    if (excerpt) { const line = el('span', 'task-excerpt'); line.append(...withMarks(excerpt, words)); more.push(line); }
    row.querySelector('.dd-row-body').append(...more);
    rows.set(t.id, { is, node: row });
    return row;
  }

  const none = new Map(); // what it says -> its element, for the same reason as the rows
  function emptyState(total) {
    const searched = filter.query.trim() || filter.status !== 'all';
    const says = !total ? '还没有定时任务' : searched ? '没有符合条件的任务' : filter.scope ? '这个工作空间还没有定时任务' : '还没有全局任务';
    if (!none.has(says)) {
      const box = el('div', 'tasks-empty');
      box.append(el('p', 'sheet-h', says));
      if (!total || !searched) box.append(el('p', 'sheet-muted', '点上面的「新建任务」，或直接对助理说“每天早上 9 点帮我……”。'));
      if (total) box.append(button('btn btn-ghost btn-sm', searched ? '清除筛选' : '看全部任务', clearAll));
      none.set(says, box);
    }
    return none.get(says);
  }

  /** Shows what was read last. `stay`: a refresh keeps what is on screen where it is; a new filter does not have to. */
  function paint({ stay = true } = {}) {
    const { list, projects, timezone, loaded, error: problem } = data();
    const back = stay ? keepPlace(box, selectorOf) : null;
    say(zone, `服务器时间 · ${zoneLabel(timezone)}`);
    add.disabled = !loaded;
    say(error, problem);
    const parts = [bar, ...(problem ? [error] : [])];
    if (!loaded) parts.push(...(problem ? [] : [reading]));
    else {
      const { words, shown, states: perState, scopes } = filterTasks(list, filter);
      const many = list.length > ONE_SCREEN || Boolean(filter.query.trim()) || filter.status !== 'all';
      for (const { id, b, count } of stateButtons) {
        b.setAttribute('aria-checked', String(filter.status === id));
        say(count, String(perState.get(id) || 0));
      }
      const filtered = many && (filter.query.trim() || filter.status !== 'all' || filter.scope !== ALL_TASKS);
      say(title, filtered ? `找到 ${shown.length} 个，共 ${list.length} 个` : `共 ${shown.length} 个任务`);
      setChildren(head, filtered ? [title, clear] : [title]);
      setChildren(rowsBox, shown.map((t) => rowOf(t, { projects, timezone, words })));
      setChildren(filters, [...(many ? [find, states] : []), scopeControl(projects, many ? scopes : null)]);
      parts.push(filters, shown.length ? group : emptyState(list.length));
    }
    setChildren(node, parts);
    back?.();
  }

  // Escape in a search that says something empties it; the dialog, told right after, stays open.
  let escaped = false;
  search.addEventListener('keydown', (e) => {
    // The keyboard of a phone covers half of what was found.
    if (e.key === 'Enter' && !e.isComposing && matchMedia('(pointer: coarse)').matches) search.blur();
    escaped = e.key === 'Escape' && !e.isComposing && Boolean(search.value);
    if (!escaped) return;
    search.value = '';
    typed();
    setTimeout(() => { escaped = false; });
  });

  return { node, paint, escaped: () => escaped };
}
