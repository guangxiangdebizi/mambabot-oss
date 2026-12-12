// Scheduled tasks sheet (定时任务): list, toggle, run now, friendly cron builder and editor.
import { icon } from './icons.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';

let h = null;
const $ = (id) => document.getElementById(id);

const EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra' };
const MODES = [['daily', '每天'], ['weekdays', '工作日'], ['weekly', '每周'], ['interval', '每隔'], ['once', '单次'], ['cron', '自定义']];
const DAYS = [['1', '一'], ['2', '二'], ['3', '三'], ['4', '四'], ['5', '五'], ['6', '六'], ['0', '日']];
const STATUS_TEXT = { running: '运行中', done: '成功', ok: '成功', failed: '失败', error: '失败', timeout: '超时', stopped: '已停止' };
const PERM_OPTS = [['inherit', '继承全局权限'], ['auto', '自动判断'], ['acceptEdits', '自动改文件'], ['manual', '逐条确认'], ['bypassPermissions', '完全放行']];
const NOTIFY_OPTS = [['on_error', '仅失败/超时推送'], ['always', '每次完成都推送'], ['never', '不推送']];

const pad = (n) => String(n).padStart(2, '0');
function partsIn(date, tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), t: `${p.hour}:${p.minute}` };
}

export function whenInZone(iso, tz) {
  if (!iso) return '—';
  let a;
  let b;
  try {
    a = partsIn(new Date(iso), tz);
    b = partsIn(new Date(), tz);
  } catch {
    a = partsIn(new Date(iso));
    b = partsIn(new Date());
  }
  const diff = Math.round((Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) / 86400000);
  if (diff === 0) return `今天 ${a.t}`;
  if (diff === 1) return `明天 ${a.t}`;
  if (diff === -1) return `昨天 ${a.t}`;
  return `${a.m}月${a.d}日 ${a.t}`;
}

function button(text, cls, onClick, iconName) {
  const b = el('button', cls);
  b.type = 'button';
  if (iconName) b.append(icon(iconName, 16));
  b.append(el('span', '', text));
  b.addEventListener('click', onClick);
  return b;
}

const runtimeOf = (id) => h.runtimes().find((r) => r.id === id) || null;
const taskRuntime = (t) => (t?.provider ? (t.machine ? `${t.provider}@${t.machine}` : t.provider === 'claude' && t.account ? `claude:${t.account}` : t.provider) : null);

function findModel(value, rt = null) {
  const list = rt ? runtimeOf(rt)?.models || [] : h.models();
  const direct = list.find((m) => m.value === value);
  if (direct) return direct;
  for (const m of list) {
    if (!m.variants) continue;
    for (const [eff, vid] of Object.entries(m.variants)) {
      if (vid === value) return { ...m, inferredEffort: eff };
    }
  }
  return null;
}

function selText(model, effort, rt = null) {
  const r = rt ? runtimeOf(rt) : null;
  const def = r ? r.defaultModel : h.prefs();
  const m = findModel(model || def?.model || 'default', rt);
  const name = m?.displayName || model || def?.model || 'default';
  const eff = effort || m?.inferredEffort || (model ? m?.defaultEffort || null : def?.effort || m?.defaultEffort || null);
  const effText = eff ? (EFFORT_LABEL[eff] || eff) : '模型默认强度';
  const where = r && h.runtimes().length > 1 ? `${r.name} · ` : '';
  if (model) return `${where}${name} · ${effText}`;
  if (effort) return `${where}默认模型（当前 ${name}）· ${effText}`;
  return `${where}跟随默认（当前 ${name} · ${effText}）`;
}

const tasks = { list: [], timezone: '', view: 'list', editing: null, error: '', poll: null, loaded: false };
const zoneLabel = () => ({ 'Asia/Shanghai': '北京时间', 'Asia/Chongqing': '北京时间', 'Asia/Hong_Kong': '香港时间' }[tasks.timezone] || tasks.timezone || '服务器时区');

export function initTasks(hooks) {
  h = hooks;
}

export function stopTasksPoll() {
  clearInterval(tasks.poll);
}

/** Real-time SSE wakeup when a scheduled task starts, settles, or changes. */
export function onTasksEvent() {
  const dlg = $('tasks-dialog');
  if (dlg?.open && tasks.view === 'list') loadTasks();
}

export function openTasks() {
  const dlg = $('tasks-dialog');
  tasks.view = 'list';
  if (!dlg.open) dlg.showModal();
  renderTasks();
  loadTasks();
  clearInterval(tasks.poll);
  tasks.poll = setInterval(() => { if (tasks.view === 'list') loadTasks(); }, 15000);
}

async function loadTasks() {
  try {
    const data = await h.api('/api/tasks');
    tasks.list = data.tasks;
    tasks.timezone = data.timezone;
    tasks.error = '';
    tasks.loaded = true;
  } catch (err) {
    if (err.status === 401) return;
    tasks.error = err.message;
  }
  if (tasks.view === 'list') renderTasks();
}

async function taskAction(fn, okText) {
  try {
    const data = await fn();
    if (data?.tasks) tasks.list = data.tasks;
    if (okText) h.toast(okText);
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
  renderTasks();
}

function renderTasks() {
  const body = $('tasks-body');
  body.replaceChildren();
  if (tasks.view === 'form') { body.append(taskForm(tasks.editing)); return; }

  const bar = el('div', 'tasks-bar');
  bar.append(el('p', 'sheet-muted', `按服务器时间（${zoneLabel()}）运行。任务里需要授权的操作，仍会在对应对话里等你确认。`));
  bar.append(button('新建任务', 'btn btn-primary btn-sm', () => { tasks.view = 'form'; tasks.editing = null; renderTasks(); }, 'plus'));
  body.append(bar);
  if (tasks.error) body.append(el('p', 'sheet-error', tasks.error));
  if (!tasks.loaded) {
    if (!tasks.error) body.append(el('p', 'sheet-muted', '正在读取…'));
    return;
  }
  if (!tasks.list.length) {
    const empty = el('div', 'tasks-empty');
    empty.append(el('p', 'sheet-h', '还没有定时任务'), el('p', 'sheet-muted', '可以在这里新建，也可以直接对助理说“每天早上 9 点帮我……”，它会创建任务并请你确认。'));
    body.append(empty);
    return;
  }
  const list = el('ul', 'task-list');
  for (const t of tasks.list) list.append(taskCard(t));
  body.append(list);
}

function taskCard(t) {
  const li = el('li', `task-card${t.enabled ? '' : ' off'}`);
  const head = el('div', 'task-head');
  head.append(el('span', 'task-name', t.name));
  if (t.createdBy === 'claude') head.append(el('span', 'task-badge', '助理创建'));
  const sw = el('button', 'switch');
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-checked', String(t.enabled));
  sw.setAttribute('aria-label', `${t.enabled ? '停用' : '启用'}「${t.name}」`);
  sw.addEventListener('click', () => taskAction(() => h.api(`/api/tasks/${t.id}`, { method: 'PATCH', body: { enabled: !t.enabled } }), t.enabled ? '已停用' : '已启用'));
  head.append(sw);

  const sched = el('p', 'task-sched');
  sched.append(icon('clock', 14), el('span', '', t.scheduleText));
  if (t.enabled && t.nextRunAt) sched.append(el('span', 'task-next', `下次 ${whenInZone(t.nextRunAt, tasks.timezone)}`));
  if (!t.enabled) sched.append(el('span', 'task-next', '已停用'));
  const prompt = el('p', 'task-prompt', t.prompt);

  const meta = el('div', 'task-meta');
  if (t.lastRunAt) {
    const stKey = t.lastStatus || 'done';
    const stLabel = STATUS_TEXT[stKey] || stKey;
    const isErr = ['failed', 'error', 'timeout'].includes(stKey);
    const desc = `上次 ${whenInZone(t.lastRunAt, tasks.timezone)} · ${stLabel}${isErr && t.lastError ? `：${t.lastError}` : ''}`;
    meta.append(el('span', `tk-st-${stKey}`, desc));
    if (t.lastConversationId && stKey !== 'failed') {
      meta.append(button('查看对话', 'link-btn', () => { closeDialogStack($('tasks-dialog')); h.openConversation(t.lastConversationId); }));
    }
  } else {
    meta.append(el('span', '', '还没有运行过'));
  }
  if (t.stats?.total) {
    const rate = Math.round((t.stats.ok / t.stats.total) * 100);
    meta.append(el('span', '', `· 近 ${t.stats.total} 次成功率 ${rate}%`));
  }
  meta.append(el('span', '', t.target === 'same' ? '· 写入同一个对话' : '· 每次新建对话'));
  const proj = t.projectId ? (h.projects?.() || []).find((p) => p.id === t.projectId) : null;
  const extraBits = [
    `模型：${selText(t.model, t.effort, taskRuntime(t))}`,
    ...(proj ? [`项目：${proj.name}`] : []),
    ...(t.permissionMode && t.permissionMode !== 'inherit' ? [`权限：${PERM_OPTS.find(([k]) => k === t.permissionMode)?.[1] || t.permissionMode}`] : []),
    ...(t.timeoutSec ? [`超时 ${t.timeoutSec}s`] : []),
  ];
  const modelLine = el('p', 'task-model', extraBits.join(' · '));

  const runsHost = el('div', 'tk-runs');
  runsHost.hidden = true;
  const toggleRuns = async () => {
    if (!runsHost.hidden) { runsHost.hidden = true; return; }
    runsHost.hidden = false;
    runsHost.replaceChildren(el('p', 'sheet-muted', '读取执行历史…'));
    try {
      const { runs } = await h.api(`/api/tasks/${t.id}/runs`);
      if (!runs?.length) { runsHost.replaceChildren(el('p', 'sheet-muted', '暂无历史记录')); return; }
      runsHost.replaceChildren(...runs.slice(0, 10).map((r) => {
        const row = el('div', 'tk-run-row');
        const dur = r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : '—';
        const cost = r.costUsd ? ` · $${r.costUsd.toFixed(3)}` : '';
        row.append(
          el('span', `tk-st-${r.status}`, `${whenInZone(r.startedAt, tasks.timezone)} · ${STATUS_TEXT[r.status] || r.status} (${dur}${cost})`),
          ...(r.conversationId ? [button('对话', 'link-btn', () => { closeDialogStack($('tasks-dialog')); h.openConversation(r.conversationId); })] : []),
        );
        return row;
      }));
    } catch (err) {
      if (err.status !== 401) runsHost.replaceChildren(el('p', 'sheet-error', err.message));
    }
  };

  const actions = el('div', 'task-actions');
  actions.append(
    button('编辑', 'btn btn-ghost btn-sm', () => { tasks.view = 'form'; tasks.editing = t; renderTasks(); }, 'pencil'),
    button('立即运行', 'btn btn-ghost btn-sm', () => taskAction(() => h.api(`/api/tasks/${t.id}/run`, { method: 'POST', body: {} }), '已开始运行'), 'arrow-up'),
    button('执行历史', 'btn btn-ghost btn-sm', toggleRuns, 'clock'),
    button('让助理修改', 'btn btn-ghost btn-sm', () => {
      closeDialogStack($('tasks-dialog')); // and the user center under it, if opened from there
      h.newChat();
      h.setComposer(`请帮我修改定时任务「${t.name}」（id: ${t.id}）：`);
    }, 'edit'),
    button('删除', 'btn btn-ghost btn-sm danger-text', async () => {
      if (!(await h.confirm('删除定时任务？', `将删除“${t.name}”，之后不会再运行。已产生的对话会保留。`))) return;
      taskAction(() => h.api(`/api/tasks/${t.id}`, { method: 'DELETE' }), '已删除');
    }, 'trash'),
  );
  li.append(head, sched, modelLine, prompt, meta, actions, runsHost);
  return li;
}

function fromCron(cron) {
  const p = String(cron || '').split(' ');
  const s = { mode: 'daily', time: '09:00', days: ['1'], every: 30, unit: 'm', cron: cron || '0 9 * * *' };
  if (p.length !== 5) return s;
  const [mi, hr, dom, mon, dow] = p;
  const num = (x) => /^\d+$/.test(x);
  if (num(mi) && num(hr) && dom === '*' && mon === '*') {
    s.time = `${pad(hr)}:${pad(mi)}`;
    if (dow === '*') return { ...s, mode: 'daily' };
    if (dow === '1-5') return { ...s, mode: 'weekdays' };
    if (/^[0-7](,[0-7])*$/.test(dow)) return { ...s, mode: 'weekly', days: dow.split(',').map((d) => String(Number(d) % 7)) };
  }
  const em = mi.match(/^\*\/(\d+)$/);
  if (em && hr === '*' && dom === '*' && mon === '*' && dow === '*') return { ...s, mode: 'interval', every: Number(em[1]), unit: 'm' };
  const eh = hr.match(/^\*\/(\d+)$/);
  if (mi === '0' && eh && dom === '*' && mon === '*' && dow === '*') return { ...s, mode: 'interval', every: Number(eh[1]), unit: 'h' };
  return { ...s, mode: 'cron' };
}

function toCron(s) {
  const [hh, mm] = (s.time || '09:00').split(':').map(Number);
  switch (s.mode) {
    case 'daily': return `${mm} ${hh} * * *`;
    case 'weekdays': return `${mm} ${hh} * * 1-5`;
    case 'weekly': return `${mm} ${hh} * * ${(s.days.length ? s.days : ['1']).slice().sort().join(',')}`;
    case 'interval': return s.unit === 'h' ? `0 */${Math.max(1, Math.min(23, s.every | 0))} * * *` : `*/${Math.max(1, Math.min(59, s.every | 0))} * * * *`;
    default: return s.cron.trim();
  }
}

function field(label, control, id) {
  const wrap = el('div', 'field');
  const l = el('label', 'field-label', label);
  l.htmlFor = id;
  control.id = id;
  wrap.append(l, control);
  return wrap;
}

function taskForm(t) {
  const s = t?.scheduleKind === 'once'
    ? { mode: 'once', time: '09:00', days: ['1'], every: 30, unit: 'm', cron: '0 9 * * *', runAt: t.runAt ? t.runAt.slice(0, 16) : '' }
    : { ...fromCron(t?.cron), runAt: '' };
  const form = el('form', 'task-form');
  form.noValidate = true;

  const name = el('input');
  name.maxLength = 60;
  name.value = t?.name || '';
  name.placeholder = '例如：每日晨报';
  const prompt = el('textarea', 'task-textarea');
  prompt.rows = 4;
  prompt.maxLength = 8000;
  prompt.value = t?.prompt || '';
  prompt.placeholder = '到点时发给助理的完整指令，例如：汇总我关注的新闻，列出 5 条要点。';

  const sched = el('fieldset', 'sched');
  sched.append(el('legend', 'field-label', '时间'));
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '重复方式');
  const detail = el('div', 'sched-detail');
  const preview = el('p', 'sched-preview', '');
  preview.setAttribute('aria-live', 'polite');
  let previewTimer = null;
  const updatePreview = () => {
    clearTimeout(previewTimer);
    if (s.mode === 'once') {
      preview.className = s.runAt ? 'sched-preview' : 'sched-preview bad';
      preview.textContent = s.runAt ? `单次触发：${whenInZone(new Date(s.runAt).toISOString(), tasks.timezone)}（触发后自动停用）` : '请选择触发日期与时间';
      return;
    }
    previewTimer = setTimeout(async () => {
      const cron = toCron(s);
      try {
        const r = await h.api('/api/tasks/preview', { method: 'POST', body: { cron } });
        preview.className = 'sched-preview';
        preview.textContent = `${r.text} · 接下来：${r.next.map((x) => whenInZone(x, tasks.timezone)).join('、')}`;
      } catch (err) {
        preview.className = 'sched-preview bad';
        preview.textContent = err.message;
      }
    }, 250);
  };
  const renderDetail = () => {
    detail.replaceChildren();
    for (const b of seg.children) b.setAttribute('aria-checked', String(b.dataset.mode === s.mode));
    if (['daily', 'weekdays', 'weekly'].includes(s.mode)) {
      const time = el('input');
      time.type = 'time';
      time.value = s.time;
      time.addEventListener('input', () => { s.time = time.value || '09:00'; updatePreview(); });
      detail.append(field('时刻', time, 'task-time'));
    }
    if (s.mode === 'weekly') {
      const days = el('div', 'days');
      days.setAttribute('role', 'group');
      days.setAttribute('aria-label', '星期');
      for (const [v, label] of DAYS) {
        const b = el('button', 'day', label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(s.days.includes(v)));
        b.setAttribute('aria-label', `周${label}`);
        b.addEventListener('click', () => {
          s.days = s.days.includes(v) ? s.days.filter((d) => d !== v) : [...s.days, v];
          b.setAttribute('aria-pressed', String(s.days.includes(v)));
          updatePreview();
        });
        days.append(b);
      }
      detail.append(days);
    }
    if (s.mode === 'interval') {
      const row = el('div', 'inline-row');
      const n = el('input');
      n.type = 'number';
      n.min = '1';
      n.max = '59';
      n.value = String(s.every);
      n.setAttribute('aria-label', '间隔');
      const unit = el('select');
      unit.setAttribute('aria-label', '单位');
      for (const [v, l] of [['m', '分钟'], ['h', '小时']]) { const o = el('option', '', l); o.value = v; unit.append(o); }
      unit.value = s.unit;
      n.addEventListener('input', () => { s.every = Number(n.value) || 1; updatePreview(); });
      unit.addEventListener('change', () => { s.unit = unit.value; updatePreview(); });
      row.append(el('span', '', '每'), n, unit);
      detail.append(row);
    }
    if (s.mode === 'once') {
      const dt = el('input');
      dt.type = 'datetime-local';
      dt.value = s.runAt || new Date(Date.now() + 3600000 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      s.runAt = dt.value;
      dt.addEventListener('input', () => { s.runAt = dt.value; updatePreview(); });
      detail.append(field('触发时间', dt, 'task-runat'));
    }
    if (s.mode === 'cron') {
      const c = el('input', 'mono');
      c.value = s.cron;
      c.placeholder = '分 时 日 月 星期，例如 0 9 * * 1-5';
      c.spellcheck = false;
      c.addEventListener('input', () => { s.cron = c.value; updatePreview(); });
      detail.append(field('cron 表达式', c, 'task-cron'));
    }
    updatePreview();
  };
  for (const [mode, label] of MODES) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.mode = mode;
    b.setAttribute('role', 'radio');
    b.addEventListener('click', () => {
      if (mode === 'cron') s.cron = toCron(s);
      s.mode = mode;
      renderDetail();
    });
    seg.append(b);
  }
  sched.append(seg, detail, preview);

  const runtimes = h.runtimes();
  const runtime = el('select');
  for (const r of runtimes) { const o = el('option', '', r.available ? r.name : `${r.name}（${r.message || '不可用'}）`); o.value = r.id; runtime.append(o); }
  runtime.value = (taskRuntime(t) && runtimeOf(taskRuntime(t)) ? taskRuntime(t) : null) || h.currentRuntime()?.id || h.defaultRuntime() || runtimes[0]?.id || '';
  const model = el('select');
  const effort = el('select');
  const defOf = () => runtimeOf(runtime.value)?.defaultModel || h.prefs();
  const fillModels = (keep) => {
    const r = runtimeOf(runtime.value);
    const list = r ? r.models : h.models();
    const dm = findModel(defOf().model || 'default', r ? runtime.value : null);
    const matched = keep ? findModel(keep, r ? runtime.value : null) : null;
    model.replaceChildren();
    const def = el('option', '', `跟随默认（当前 ${dm?.displayName || defOf().model || 'default'}）`);
    def.value = '';
    model.append(def);
    for (const m of list) { const o = el('option', '', m.displayName); o.value = m.value; model.append(o); }
    model.value = matched && list.some((m) => m.value === matched.value) ? matched.value : '';
    return matched?.inferredEffort || null;
  };
  const fillEffort = (keep) => {
    const rt = runtimeOf(runtime.value) ? runtime.value : null;
    const m = model.value ? findModel(model.value, rt) : findModel(defOf().model || 'default', rt);
    const levels = m?.efforts || [];
    effort.replaceChildren();
    const de = defOf().effort || m?.defaultEffort;
    const d = el('option', '', model.value ? (m?.defaultEffort ? `模型默认（${EFFORT_LABEL[m.defaultEffort] || m.defaultEffort}）` : '模型默认') : `跟随默认（当前 ${de ? (EFFORT_LABEL[de] || de) : '模型默认'}）`);
    d.value = '';
    effort.append(d);
    for (const e of levels) { const o = el('option', '', EFFORT_LABEL[e] || e); o.value = e; effort.append(o); }
    effort.value = levels.includes(keep) ? keep : '';
    effort.disabled = !levels.length;
  };
  const inferred = fillModels(t?.model || '');
  fillEffort(t?.effort || inferred || '');
  runtime.addEventListener('change', () => { fillModels(model.value); fillEffort(effort.value); });
  model.addEventListener('change', () => fillEffort(effort.value));

  const projSel = el('select');
  projSel.append(Object.assign(el('option', '', '默认工作目录'), { value: '' }));
  for (const p of h.projects?.() || []) projSel.append(Object.assign(el('option', '', p.name), { value: p.id }));
  projSel.value = t?.projectId || '';

  const permSel = el('select');
  for (const [v, l] of PERM_OPTS) permSel.append(Object.assign(el('option', '', l), { value: v }));
  permSel.value = t?.permissionMode || 'inherit';

  const notifySel = el('select');
  for (const [v, l] of NOTIFY_OPTS) notifySel.append(Object.assign(el('option', '', l), { value: v }));
  notifySel.value = t?.notifyMode || 'on_error';

  const timeoutIn = el('input');
  timeoutIn.type = 'number';
  timeoutIn.min = '30';
  timeoutIn.max = '7200';
  timeoutIn.value = String(t?.timeoutSec || 600);

  const target = el('fieldset', 'radios');
  target.append(el('legend', 'field-label', '结果发到'));
  for (const [v, l] of [['new', '每次新建一个对话'], ['same', '始终写入同一个对话']]) {
    const lab = el('label', 'radio');
    const r = el('input');
    r.type = 'radio';
    r.name = 'task-target';
    r.value = v;
    r.checked = (t?.target || 'new') === v;
    lab.append(r, el('span', '', l));
    target.append(lab);
  }
  const enabledLab = el('label', 'radio');
  const enabled = el('input');
  enabled.type = 'checkbox';
  enabled.checked = t ? t.enabled : true;
  enabledLab.append(enabled, el('span', '', '启用'));

  const err = el('p', 'sheet-error');
  err.hidden = true;
  const actions = el('div', 'dialog-actions');
  const cancel = button('取消', 'btn btn-ghost', () => { tasks.view = 'list'; renderTasks(); loadTasks(); });
  const save = el('button', 'btn btn-primary', t ? '保存' : '创建');
  save.type = 'submit';
  actions.append(cancel, save);

  form.append(
    el('h3', 'sheet-h', t ? '编辑定时任务' : '新建定时任务'),
    field('名称', name, 'task-name'), field('指令', prompt, 'task-prompt'), sched,
    ...(runtimes.length > 1 ? [field('AI 服务与账号', runtime, 'task-runtime')] : []),
    field('模型', model, 'task-model'), field('推理强度', effort, 'task-effort'),
    field('所属项目', projSel, 'task-project'),
    field('权限模式', permSel, 'task-perm'),
    field('超时上限（秒）', timeoutIn, 'task-timeout'),
    field('通知策略', notifySel, 'task-notify'),
    target, enabledLab, err, actions,
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const isOnce = s.mode === 'once';
    const body = {
      name: name.value, prompt: prompt.value,
      scheduleKind: isOnce ? 'once' : 'cron',
      ...(isOnce ? { runAt: s.runAt ? new Date(s.runAt).toISOString() : '' } : { cron: toCron(s) }),
      enabled: enabled.checked,
      ...(runtime.value ? { runtime: runtime.value } : {}),
      model: model.value || null, effort: effort.value || null,
      projectId: projSel.value || null,
      permissionMode: permSel.value || 'inherit',
      timeoutSec: Number(timeoutIn.value) || 600,
      notifyMode: notifySel.value || 'on_error',
      target: form.querySelector('input[name="task-target"]:checked')?.value || 'new',
    };
    save.disabled = true;
    try {
      const data = t
        ? await h.api(`/api/tasks/${t.id}`, { method: 'PATCH', body })
        : await h.api('/api/tasks', { method: 'POST', body });
      tasks.list = data.tasks;
      tasks.view = 'list';
      h.toast(t ? '已保存' : '已创建');
      renderTasks();
    } catch (ex) {
      if (ex.status === 401) return;
      err.textContent = ex.message;
      err.hidden = false;
      save.disabled = false;
    }
  });
  queueMicrotask(() => { renderDetail(); name.focus(); });
  return form;
}
