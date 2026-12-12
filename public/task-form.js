// L3 Scheduled Task Detail view (prompt, config summary, run history) and Task Editor form.
// Extracted from tasks.js to keep both modules concise (< 330 lines) and strictly acyclic.
import { icon } from './icons.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';
import { drillGroup, drillRow } from './drilldown.js';

export const EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra', persistent: '持续' };
const MODES = [['daily', '每天'], ['weekdays', '工作日'], ['weekly', '每周'], ['interval', '每隔'], ['once', '单次'], ['cron', '自定义']];
const DAYS = [['1', '一'], ['2', '二'], ['3', '三'], ['4', '四'], ['5', '五'], ['6', '六'], ['0', '日']];
export const STATUS_TEXT = { running: '运行中', done: '成功', ok: '成功', failed: '失败', error: '失败', timeout: '超时', stopped: '已停止' };
export const PERM_OPTS = [['inherit', '继承全局权限'], ['auto', '自动判断'], ['acceptEdits', '自动改文件'], ['manual', '逐条确认'], ['bypassPermissions', '完全放行']];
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

export const taskRuntime = (t) => (t?.provider ? (t.machine ? `${t.provider}@${t.machine}` : t.provider === 'claude' && t.account ? `claude:${t.account}` : t.provider) : null);

function findModel(h, value, rt = null) {
  const r = rt ? h.runtimes().find((x) => x.id === rt) : null;
  const list = r ? r.models || [] : h.models();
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

export function selText(h, model, effort, rt = null) {
  const r = rt ? h.runtimes().find((x) => x.id === rt) : null;
  const def = r ? r.defaultModel : h.prefs();
  const m = findModel(h, model || def?.model || 'default', rt);
  const name = m?.displayName || model || def?.model || 'default';
  const eff = effort || m?.inferredEffort || (model ? m?.defaultEffort || null : def?.effort || m?.defaultEffort || null);
  const effText = eff ? (EFFORT_LABEL[eff] || eff) : '模型默认强度';
  const where = r && h.runtimes().length > 1 ? `${r.name} · ` : '';
  if (model) return `${where}${name} · ${effText}`;
  if (effort) return `${where}默认模型（${name}）· ${effText}`;
  return `${where}跟随默认（${name} · ${effText}）`;
}

function btn(text, cls, onClick, iconName) {
  const b = el('button', cls);
  b.type = 'button';
  if (iconName) b.append(icon(iconName, 15));
  b.append(el('span', '', text));
  b.addEventListener('click', onClick);
  return b;
}

/* ---------------- L3 Task Detail View ---------------- */

export function buildTaskDetail(t, { h, timezone, onEdit, onRun, onToggle, onDelete, onCloseDialog }) {
  const wrap = el('div', 'dd-detail');

  // 1. Prompt & status summary card
  const card = el('div', 'dd-detail-card');
  const head = el('div', 'dd-detail-head');
  head.append(
    el('h3', 'dd-detail-title', t.name),
    el('span', `dd-badge ${t.enabled ? 'tone-ok' : ''}`, t.enabled ? '已启用' : '已停用'),
  );
  const schedLine = el('p', 'dd-detail-meta');
  schedLine.append(
    el('span', '', t.scheduleText),
    ...(t.enabled && t.nextRunAt ? [el('span', '', `下次：${whenInZone(t.nextRunAt, timezone)}`)] : []),
    ...(t.createdBy === 'claude' ? [el('span', '', '助理创建')] : []),
  );
  card.append(head, schedLine, el('p', 'dd-detail-body', t.prompt || ''));

  const acts = el('div', 'dd-detail-acts');
  acts.append(
    btn('立即运行', 'btn btn-primary btn-sm', () => onRun(t), 'arrow-up'),
    btn('编辑', 'btn btn-ghost btn-sm', () => onEdit(t), 'pencil'),
    btn(t.enabled ? '停用' : '启用', 'btn btn-ghost btn-sm', () => onToggle(t)),
    btn('让助理改', 'btn btn-ghost btn-sm', () => {
      closeDialogStack(onCloseDialog());
      h.newChat();
      h.setComposer(`请帮我修改定时任务「${t.name}」（id: ${t.id}）：`);
    }, 'sparkles'),
    btn('删除', 'btn btn-ghost btn-sm danger-text', () => onDelete(t), 'trash'),
  );
  card.append(acts);
  wrap.append(card);

  // 2. Structured config KV
  const cfgCard = el('div', 'dd-detail-card');
  cfgCard.append(el('h4', 'dd-group-title', '执行配置'));
  const proj = t.projectId ? (h.projects?.() || []).find((p) => p.id === t.projectId) : null;
  const dl = el('dl', 'kv');
  dl.append(el('dt', '', '模型与引擎'), el('dd', '', selText(h, t.model, t.effort, taskRuntime(t))));
  dl.append(el('dt', '', '目标对话'), el('dd', '', t.target === 'same' ? '写入同一个对话' : '每次新建对话'));
  if (proj) dl.append(el('dt', '', '所属项目'), el('dd', '', proj.name));
  dl.append(el('dt', '', '执行权限'), el('dd', '', PERM_OPTS.find(([k]) => k === (t.permissionMode || 'inherit'))?.[1] || t.permissionMode));
  if (t.timeoutSec) dl.append(el('dt', '', '超时上限'), el('dd', '', `${t.timeoutSec} 秒`));
  if (t.stats?.total) {
    const rate = Math.round((t.stats.ok / t.stats.total) * 100);
    dl.append(el('dt', '', '历史统计'), el('dd', '', `近 ${t.stats.total} 次 · 成功率 ${rate}%`));
  }
  cfgCard.append(dl);
  wrap.append(cfgCard);

  // 3. Auto-loaded Run History
  const runsHost = el('div', 'dd-group');
  runsHost.append(el('h4', 'dd-group-title', '执行历史'), el('p', 'sheet-muted', '正在读取执行记录…'));
  wrap.append(runsHost);

  let alive = true;
  (async () => {
    try {
      const { runs } = await h.api(`/api/tasks/${t.id}/runs`);
      if (!alive) return;
      if (!runs?.length) {
        runsHost.replaceChildren(el('h4', 'dd-group-title', '执行历史'), el('p', 'sheet-muted', '还没有运行记录。'));
        return;
      }
      const rows = runs.slice(0, 12).map((r) => {
        const dur = r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : '—';
        const cost = r.costUsd ? ` · $${r.costUsd.toFixed(3)}` : '';
        const tone = ['failed', 'error', 'timeout'].includes(r.status) ? 'danger' : r.status === 'running' ? 'warn' : 'ok';
        return drillRow({
          title: `${whenInZone(r.startedAt, timezone)}`,
          subtitle: `${dur}${cost}${r.error ? ` · ${r.error}` : ''}`,
          badge: STATUS_TEXT[r.status] || r.status,
          badgeTone: tone,
          chevron: Boolean(r.conversationId),
          onClick: r.conversationId ? () => { closeDialogStack(onCloseDialog()); h.openConversation(r.conversationId); } : null,
        });
      });
      runsHost.replaceChildren(drillGroup(`执行历史（近 ${runs.length} 次）`, rows));
    } catch (err) {
      if (alive && err.status !== 401) runsHost.replaceChildren(el('p', 'sheet-error', err.message));
    }
  })();

  wrap._cleanup = () => { alive = false; };
  return wrap;
}

/* ---------------- L3 Task Form ---------------- */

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

export function buildTaskForm(t, { h, timezone, onSaved, onCancel }) {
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
  prompt.placeholder = '到点时发给助理的完整指令…';

  const sched = el('fieldset', 'sched');
  sched.append(el('legend', 'field-label', '触发时间'));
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
      preview.textContent = s.runAt ? `单次触发：${whenInZone(new Date(s.runAt).toISOString(), timezone)}（触发后自动停用）` : '请选择触发日期与时间';
      return;
    }
    previewTimer = setTimeout(async () => {
      try {
        const r = await h.api('/api/tasks/preview', { method: 'POST', body: { cron: toCron(s) } });
        preview.className = 'sched-preview';
        preview.textContent = `${r.text} · 下次：${r.next.map((x) => whenInZone(x, timezone)).join('、')}`;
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
      for (const [v, label] of DAYS) {
        const b = el('button', 'day', label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(s.days.includes(v)));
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
      const n = el('input'); n.type = 'number'; n.min = '1'; n.max = '59'; n.value = String(s.every);
      const unit = el('select');
      for (const [v, l] of [['m', '分钟'], ['h', '小时']]) unit.append(Object.assign(el('option', '', l), { value: v }));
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
      c.value = s.cron; c.placeholder = '0 9 * * 1-5'; c.spellcheck = false;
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
    b.addEventListener('click', () => { if (mode === 'cron') s.cron = toCron(s); s.mode = mode; renderDetail(); });
    seg.append(b);
  }
  sched.append(seg, detail, preview);

  const runtimes = h.runtimes();
  const runtimeOf = (id) => runtimes.find((r) => r.id === id) || null;
  const runtime = el('select');
  for (const r of runtimes) runtime.append(Object.assign(el('option', '', r.available ? r.name : `${r.name}（不可用）`), { value: r.id }));
  runtime.value = (taskRuntime(t) && runtimeOf(taskRuntime(t)) ? taskRuntime(t) : null) || h.currentRuntime()?.id || h.defaultRuntime() || runtimes[0]?.id || '';
  const model = el('select');
  const effort = el('select');
  const defOf = () => runtimeOf(runtime.value)?.defaultModel || h.prefs();
  const fillModels = (keep) => {
    const r = runtimeOf(runtime.value);
    const list = r ? r.models : h.models();
    const dm = findModel(h, defOf().model || 'default', r ? runtime.value : null);
    const matched = keep ? findModel(h, keep, r ? runtime.value : null) : null;
    model.replaceChildren(Object.assign(el('option', '', `跟随默认（${dm?.displayName || defOf().model || 'default'}）`), { value: '' }));
    for (const m of list) model.append(Object.assign(el('option', '', m.displayName), { value: m.value }));
    model.value = matched && list.some((m) => m.value === matched.value) ? matched.value : '';
    return matched?.inferredEffort || null;
  };
  const fillEffort = (keep) => {
    const rt = runtimeOf(runtime.value) ? runtime.value : null;
    const m = model.value ? findModel(h, model.value, rt) : findModel(h, defOf().model || 'default', rt);
    const levels = m?.efforts || [];
    const de = defOf().effort || m?.defaultEffort;
    effort.replaceChildren(Object.assign(el('option', '', `默认（${de ? (EFFORT_LABEL[de] || de) : '标准'}）`), { value: '' }));
    for (const e of levels) effort.append(Object.assign(el('option', '', EFFORT_LABEL[e] || e), { value: e }));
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
  timeoutIn.type = 'number'; timeoutIn.min = '30'; timeoutIn.max = '7200'; timeoutIn.value = String(t?.timeoutSec || 600);

  const target = el('fieldset', 'radios');
  target.append(el('legend', 'field-label', '结果发到'));
  for (const [v, l] of [['new', '每次新建对话'], ['same', '写入同一个对话']]) {
    const lab = el('label', 'radio');
    const r = el('input'); r.type = 'radio'; r.name = 'task-target'; r.value = v; r.checked = (t?.target || 'new') === v;
    lab.append(r, el('span', '', l));
    target.append(lab);
  }
  const enabledLab = el('label', 'radio');
  const enabled = el('input'); enabled.type = 'checkbox'; enabled.checked = t ? t.enabled : true;
  enabledLab.append(enabled, el('span', '', '启用此任务'));

  const err = el('p', 'sheet-error');
  err.hidden = true;
  const actions = el('div', 'dialog-actions');
  const cancel = btn('取消', 'btn btn-ghost', onCancel);
  const save = el('button', 'btn btn-primary', t ? '保存' : '创建');
  save.type = 'submit';
  actions.append(cancel, save);

  form.append(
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
      h.toast(t ? '已保存' : '已创建');
      onSaved(data);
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
