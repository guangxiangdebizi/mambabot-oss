// The shared work of a project, the same for its owner (team-panel.js) and its members (team.js):
// tasks to claim, hand in and accept, and what has happened. Everything is built from text.
import { el } from './dom.js';
import { icon } from './icons.js';

const SECTIONS = [['review', '待验收'], ['doing', '进行中'], ['open', '待认领'], ['done', '已完成']];

export function ago(iso, now = Date.now()) {
  const min = Math.floor((now - Date.parse(iso)) / 60000);
  if (!Number.isFinite(min)) return '';
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  if (min < 1440) return `${Math.floor(min / 60)} 小时前`;
  if (min < 10080) return `${Math.floor(min / 1440)} 天前`;
  return new Date(iso).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

export function button(label, cls, run, ico = null) {
  const b = el('button', cls);
  b.type = 'button';
  if (ico) b.append(icon(ico, 16));
  b.append(el('span', '', label));
  b.addEventListener('click', run);
  return b;
}

let nextId = 0;
/**
 * A small form over the page. `fields`: { name, label, value, rows, max, hint, required, placeholder }.
 * `send(values)` may throw: the message shows in the form and what was typed stays.
 */
export function askForm({ title, text = '', fields = [], ok = '保存', send }) {
  const dlg = el('dialog', 'dialog jt-form');
  const form = el('form');
  form.noValidate = true;
  const h = el('h2', 'dialog-title', title);
  h.id = `jt-form-${nextId += 1}`;
  dlg.setAttribute('aria-labelledby', h.id);
  form.append(h);
  if (text) form.append(el('p', 'dialog-text', text));
  const inputs = {};
  for (const f of fields) {
    const input = el(f.rows ? 'textarea' : 'input');
    input.id = `${h.id}-${f.name}`;
    if (f.rows) input.rows = f.rows;
    input.maxLength = f.max || 4000;
    input.value = f.value || '';
    input.placeholder = f.placeholder || '';
    input.autocomplete = 'off';
    const label = el('label', 'field-label', f.label);
    label.htmlFor = input.id;
    form.append(label, input);
    if (f.hint) form.append(el('p', 'jt-hint', f.hint));
    inputs[f.name] = input;
  }
  const err = el('p', 'form-error');
  err.setAttribute('role', 'alert');
  err.hidden = true;
  const go = el('button', 'btn btn-primary', ok);
  go.type = 'submit';
  const cancel = button('取消', 'btn btn-ghost', () => dlg.close());
  cancel.dataset.close = '';
  const actions = el('div', 'dialog-actions');
  actions.append(cancel, go);
  form.append(err, actions);
  dlg.append(form);
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const values = Object.fromEntries(Object.entries(inputs).map(([k, n]) => [k, n.value.trim()]));
    const missing = fields.find((f) => f.required && !values[f.name]);
    if (missing) { err.textContent = `请填写${missing.label}`; err.hidden = false; inputs[missing.name].focus(); return; }
    go.disabled = true;
    try {
      await send(values);
      dlg.close();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
      go.disabled = false;
    }
  });
  dlg.showModal();
  (Object.values(inputs)[0] || go).focus();
}

export function activityList(items) {
  if (!items.length) return el('p', 'jt-empty', '还没有动态');
  const ul = el('ul', 'jt-activity');
  for (const a of items) {
    const li = el('li');
    const line = el('span', 'jt-what');
    line.append(el('strong', '', a.who), ` ${a.what}`);
    const time = el('time', '', ago(a.at));
    time.dateTime = a.at;
    li.append(line, time);
    ul.append(li);
  }
  return ul;
}

/**
 * hooks: me() → { id, owner, canEdit }, add(values), step(id, body), openFile(path), toast(text),
 * recent() → paths this member uploaded lately (offered when handing in).
 */
export function createTaskBoard(hooks) {
  const opened = new Set();
  let showDone = false;
  let redraw = () => {};

  const run = (id, body, said) => async () => {
    try {
      await hooks.step(id, body);
      if (said) hooks.toast(said);
    } catch (err) { hooks.toast(err.message); }
  };
  const taskForm = (t) => askForm({
    title: t ? '修改任务' : '新建任务',
    fields: [
      { name: 'title', label: '任务名称', value: t?.title, max: 120, required: true, placeholder: '例如：给第一条视频配音效' },
      { name: 'note', label: '说明', value: t?.note, rows: 5, placeholder: '目标、素材在哪、怎样算完成' },
    ],
    ok: t ? '保存' : '新建',
    send: (v) => (t ? hooks.step(t.id, { action: 'edit', ...v }) : hooks.add(v)),
  });
  const submitForm = (t) => askForm({
    title: '交付任务',
    fields: [
      { name: 'result', label: '交付说明', value: t.result, rows: 4, placeholder: '做了什么、怎么看效果' },
      { name: 'files', label: '成果文件', value: (t.files.length ? t.files : hooks.recent?.() || []).join('\n'), rows: 2, hint: '先在「文件」里上传，再把路径写在这里，每行一个。' },
    ],
    ok: '交付',
    send: ({ result, files }) => hooks.step(t.id, { action: 'submit', result, files: files.split('\n').map((s) => s.trim()).filter(Boolean) }),
  });
  const returnForm = (t) => askForm({
    title: '退回修改',
    fields: [{ name: 'feedback', label: '修改意见', rows: 4, max: 2000, required: true, placeholder: '哪里要改、改成什么样' }],
    ok: '退回',
    send: (v) => hooks.step(t.id, { action: 'return', ...v }),
  });

  function mainAction(t, me) {
    if (!me.canEdit) return null;
    if (t.status === 'open' && !me.owner) return button('认领', 'btn btn-primary btn-sm', run(t.id, { action: 'claim' }, '已认领'));
    if (t.status === 'doing' && t.assignee === me.id) return button('交付', 'btn btn-primary btn-sm', () => submitForm(t));
    if (t.status === 'review' && me.owner) return button('通过', 'btn btn-primary btn-sm', run(t.id, { action: 'accept' }, '已完成'));
    return null;
  }

  function moreActions(t, me) {
    if (!me.canEdit) return [];
    const out = [];
    const link = (label, fn, cls = '') => out.push(button(label, `link-btn${cls}`, fn));
    if (t.status === 'review' && me.owner) link('退回修改', () => returnForm(t));
    if (t.status === 'review' && t.assignee === me.id) link('重新交付', () => submitForm(t));
    if (t.status === 'open' && me.owner) link('我来做', run(t.id, { action: 'claim' }));
    if (['doing', 'review'].includes(t.status) && (t.assignee === me.id || me.owner)) link('放回待认领', run(t.id, { action: 'release' }));
    if (t.status === 'done' && me.owner) link('重新打开', run(t.id, { action: 'reopen' }));
    if (me.owner && ['open', 'doing'].includes(t.status)) link('标为完成', run(t.id, { action: 'accept' }, '已完成'));
    if ((me.owner || t.by === me.id) && t.status !== 'done') link('修改', () => taskForm(t));
    if (me.owner || t.by === me.id) {
      link('删除', () => askForm({ title: '删除任务？', text: `「${t.title}」删除后无法恢复。`, ok: '删除', send: () => hooks.step(t.id, { action: 'remove' }) }), ' danger-text');
    }
    return out;
  }

  function card(t, me) {
    const box = el('article', `jt-task jt-${t.status}`);
    const row = el('div', 'jt-task-row');
    const isOpen = opened.has(t.id);
    const main = el('button', 'jt-task-main');
    main.type = 'button';
    main.dataset.id = t.id;
    main.setAttribute('aria-expanded', String(isOpen));
    const sub = [t.assignee === me.id ? '我' : t.assigneeName || `${t.byName}新建`, ago(t.updatedAt)];
    if (t.status === 'doing' && t.feedback) sub.unshift('被退回');
    main.append(el('span', 'jt-task-title', t.title), el('span', 'jt-task-sub', sub.filter(Boolean).join(' · ')));
    main.addEventListener('click', () => { if (!opened.delete(t.id)) opened.add(t.id); redraw(t.id); });
    row.append(main);
    const act = mainAction(t, me);
    if (act) row.append(act);
    box.append(row);
    if (!isOpen) return box;
    const more = el('div', 'jt-task-more');
    const part = (label, body) => { if (body) more.append(el('h4', '', label), el('p', 'jt-text', body)); };
    part('说明', t.note);
    part('修改意见', t.feedback);
    part('交付说明', t.result);
    if (t.files.length) {
      const ul = el('ul', 'jt-files');
      for (const f of t.files) { const li = el('li'); li.append(button(f, 'jt-file-link', () => hooks.openFile(f), 'file')); ul.append(li); }
      more.append(el('h4', '', '成果文件'), ul);
    }
    if (!more.childNodes.length) more.append(el('p', 'jt-hint', '没有更多说明'));
    const acts = moreActions(t, me);
    if (acts.length) { const bar = el('div', 'jt-task-acts'); bar.append(...acts); more.append(bar); }
    box.append(more);
    return box;
  }

  return {
    onRedraw(fn) { redraw = fn; },
    render(tasks) {
      const me = hooks.me();
      const box = el('div', 'jt-board');
      if (me.canEdit) box.append(button('新建任务', 'btn btn-ghost btn-sm jt-add', () => taskForm(null), 'plus'));
      if (!tasks.length) box.append(el('p', 'jt-empty', me.canEdit ? '还没有任务。把要做的事拆成几条，大家各自认领。' : '还没有任务'));
      for (const [status, label] of SECTIONS) {
        const list = tasks.filter((t) => t.status === status);
        if (!list.length) continue;
        const sec = el('section', 'jt-section');
        const head = el('h3', '', `${label} ${list.length}`);
        if (status === 'done') {
          head.replaceChildren(button(`${label} ${list.length}`, 'jt-fold', () => { showDone = !showDone; redraw(); }, showDone ? 'chevron-down' : 'chevron-right'));
        }
        sec.append(head);
        if (status !== 'done' || showDone) for (const t of list) sec.append(card(t, me));
        box.append(sec);
      }
      return box;
    },
  };
}
