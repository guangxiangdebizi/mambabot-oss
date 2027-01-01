// L3 Scheduled Task Detail view (prompt, config summary, run history) and Task Editor form.
// Extracted from tasks.js to keep both modules concise (< 330 lines) and strictly acyclic.
import { promptControls } from './task-workflow.js';
import { fallbackControls } from './task-fallback.js';
import { poolControls } from './task-pool.js';
import { icon } from './icons.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';
import { drillGroup, drillRow } from './drilldown.js';
import { scopeName, scopeSelect, wallTime, zoneSuffix } from './task-scope.js';
import { runState } from './task-status.js';
import { isAgentId, runtimeIdOf } from './runtime-id.js';

export const EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra', persistent: '持续' };
const MODES = [['daily', '每天'], ['weekdays', '工作日'], ['weekly', '每周'], ['interval', '每隔'], ['once', '单次'], ['cron', '自定义'], ['after', '接力'], ['webhook', '外部']];
const DAYS = [['1', '一'], ['2', '二'], ['3', '三'], ['4', '四'], ['5', '五'], ['6', '六'], ['0', '日']];
export const PERM_OPTS = [['inherit', '继承全局权限'], ['auto', '自动判断'], ['acceptEdits', '自动改文件'], ['manual', '逐条确认'], ['bypassPermissions', '完全放行']];
const NOTIFY_OPTS = [['on_error', '失败、超时或需要你处理时通知'], ['always', '每次执行完都通知'], ['never', '不通知']];
const TRIGGER_TEXT = { after: '接力', webhook: '外部', manual: '手动', cron: '定时', rerun: '补跑' };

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

export const taskRuntime = runtimeIdOf;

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

export function selText(h, model, effort, rt = null, pooled = false) {
  const r = rt ? h.runtimes().find((x) => x.id === rt) : null;
  if (isAgentId(rt)) return r?.name || '外部智能体已移除，请编辑任务重新选择';
  const def = r ? r.defaultModel : h.prefs();
  const m = findModel(h, model || def?.model || 'default', rt);
  const name = m?.displayName || model || def?.model || 'default';
  const eff = effort || m?.inferredEffort || (model ? m?.defaultEffort || null : def?.effort || m?.defaultEffort || null);
  const effText = eff ? (EFFORT_LABEL[eff] || eff) : '模型默认强度';
  const where = !pooled && r && h.runtimes().length > 1 ? `${r.name} · ` : '';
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

/** What the last run left for the owner; opens the chat it was said in. */
function noteButton(text, onClick) {
  const b = el('button', 'task-note');
  b.type = 'button';
  b.append(el('span', '', text), icon('chevron-right', 15));
  b.addEventListener('click', onClick);
  return b;
}

/* ---------------- L3 Task Detail View ---------------- */

/** @param known  { runs } the history as shown last, so that a refresh does not empty it first */
export function buildTaskDetail(t, { h, timezone, known = {}, onEdit, onHook, onRun, onToggle, onSkipRerun, onDelete, onCloseDialog }) {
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
    el('span', '', (t.scheduleKind === 'once' ? `单次 · ${wallTime(t.runAt, timezone).replace('T', ' ')}` : t.scheduleText) + zoneSuffix(timezone)),
    ...(t.enabled && t.nextRunAt ? [el('span', '', `下次：${whenInZone(t.nextRunAt, timezone)}${zoneSuffix(timezone)}`)] : []),
    ...(t.createdBy === 'claude' ? [el('span', '', '助理创建')] : []),
  );
  card.append(head, schedLine);
  if (t.lastOutcome === 'needs_owner') {
    card.append(noteButton(`需要你处理：${t.lastSummary}`, () => { closeDialogStack(onCloseDialog()); h.openConversation(t.lastConversationId); }));
  }
  if (t.lastHandoffSkipped) card.append(el('p', 'sheet-muted', '上次没有收到最终完成报告，已跳过接力和结果回调。'));
  if (t.rerun) {
    const wait = el('div', 'task-wait');
    wait.append(el('span', '', `${t.rerun.text}${zoneSuffix(timezone)}`), btn('不用再跑', 'btn btn-ghost btn-sm', () => onSkipRerun(t)));
    card.append(wait);
  }
  card.append(el('p', 'dd-detail-body', t.prompt || ''));

  const acts = el('div', 'dd-detail-acts');
  acts.append(
    btn('立即运行', 'btn btn-primary btn-sm', () => onRun(t), 'arrow-up'),
    btn('编辑', 'btn btn-ghost btn-sm', () => onEdit(t), 'pencil'),
    btn('n8n / Webhook', 'btn btn-ghost btn-sm', onHook),
    btn(t.enabled ? '停用' : '启用', 'btn btn-ghost btn-sm', () => onToggle(t)),
    btn('让助理改', 'btn btn-ghost btn-sm', () => {
      closeDialogStack(onCloseDialog());
      h.newChat(t.missingProject ? null : t.projectId || null);
      h.setComposer(`请帮我修改定时任务「${t.name}」（id: ${t.id}）：`);
    }, 'sparkles'),
    btn('删除', 'btn btn-ghost btn-sm danger-text', () => onDelete(t), 'trash'),
  );
  card.append(acts);
  wrap.append(card);

  // 2. Structured config KV
  const cfgCard = el('div', 'dd-detail-card');
  cfgCard.append(el('h4', 'dd-group-title', '执行配置'));
  const dl = el('dl', 'kv');
  const outside = isAgentId(taskRuntime(t)); // it has its own ways there: no permission, no limits of ours to speak of
  dl.append(el('dt', '', outside ? '交给' : '模型与引擎'), el('dd', '', selText(h, t.model, t.effort, taskRuntime(t), !!t.accountPool)));
  if (Array.isArray(t.accountPool)) {
    const names = new Map(h.runtimes().map(r => [r.id, r.name]));
    dl.append(el('dt', '', '按额度调度'), el('dd', '', t.accountPool.map(id => names.get(id) || '已移除的账号').join('、')));
  }
  if (t.fallback) dl.append(el('dt', '', '额度用完时改用'), el('dd', '', selText(h, t.fallback.model, t.fallback.effort, t.fallback.runtime)));
  dl.append(el('dt', '', '目标对话'), el('dd', '', t.target === 'same' ? '写入同一个对话' : '每次新建对话'));
  dl.append(el('dt', '', '任务归属'), el('dd', '', scopeName(t.projectId, h.projects())));
  if (!outside) dl.append(el('dt', '', '执行权限'), el('dd', '', PERM_OPTS.find(([k]) => k === (t.permissionMode || 'inherit'))?.[1] || t.permissionMode));
  dl.append(el('dt', '', '通知'), el('dd', '', NOTIFY_OPTS.find(([k]) => k === (t.notifyMode || 'on_error'))?.[1] || t.notifyMode));
  if (t.requireOk) dl.append(el('dt', '', '接力与回调'), el('dd', '', '仅在 AI 明确报告完成后执行'));
  const next = h.tasks().filter(x => x.afterTaskId === t.id).map(x => x.name + (x.enabled ? '' : '（停用）'));
  if (next.length) dl.append(el('dt', '', '下游任务'), el('dd', '', next.join('、')));
  if (t.dynamicPrompt) dl.append(el('dt', '', '动态指令'), el('dd', '', '已开启'));
  if (t.webhookHost) dl.append(el('dt', '', '结果发送至'), el('dd', '', t.webhookHost));
  const hardSec = t.timeoutSec ?? 3600;
  const stallSec = t.stallTimeoutSec ?? 600;
  if (!outside) dl.append(el('dt', '', '超时策略'), el('dd', '', `最长 ${hardSec} 秒 · ${stallSec > 0 ? `无响应 ${stallSec} 秒终止` : '已关闭无响应终止'}`));
  if (t.stats?.total || t.stats?.open) {
    const { total, done, open = 0, handoffSkipped = 0 } = t.stats;
    dl.append(el('dt', '', '历史统计'), el('dd', '', [
      total && `近 ${total} 次 · 运行成功率 ${Math.round((done / total) * 100)}%`,
      handoffSkipped && `其中 ${handoffSkipped} 次未接力`, open && `${total ? '另有 ' : ''}${open} 次不知道结果`,
    ].filter(Boolean).join('，')));
  }
  cfgCard.append(dl);
  wrap.append(cfgCard);

  // 3. Auto-loaded Run History
  const history = el('div', 'dd-group');
  wrap.append(history);
  const says = (text) => history.replaceChildren(el('h4', 'dd-group-title', '执行历史'), el('p', 'sheet-muted', text));
  const showRuns = (runs) => {
    if (!runs.length) { says('还没有运行记录。'); return; }
    const rows = runs.slice(0, 12).map((r) => {
      const dur = r.durationMs ? `${Math.round(r.durationMs / 1000)}s` : '—';
      const cost = r.costUsd ? ` · $${r.costUsd.toFixed(3)}` : '';
      const { badge, tone } = runState(r);
      const waiting = r.status === 'submitted' && (r.nextIds?.length || r.hookVersion) ? ' · 没有拿到结果，所以没有接力，也没有发送结果' : '';
      const row = drillRow({
        title: `${whenInZone(r.startedAt, timezone)}${zoneSuffix(timezone)}`,
        subtitle: `${TRIGGER_TEXT[r.trigger] || ''} · ${dur}${cost}${r.delivery ? ' · Webhook ' + r.delivery : ''}${r.error ? ` · ${r.error}` : ''}${waiting}`,
        badge,
        badgeTone: tone,
        chevron: Boolean(r.conversationId),
        onClick: r.conversationId ? () => { closeDialogStack(onCloseDialog()); h.openConversation(r.conversationId); } : null,
      });
      const said = [r.poolDecision, r.handoffSkipped && '未收到最终完成报告，已跳过接力和结果回调。',
        r.previousReport && `切换前的报告（仅供参考） · ${r.previousReport.summary}`, r.summary, r.note && `${r.note}${zoneSuffix(timezone)}`].filter(Boolean);
      row.querySelector('.dd-row-body').append(...said.map((line) => el('span', 'task-said', line)));
      return row;
    });
    history.replaceChildren(drillGroup(`执行历史（近 ${rows.length} 次）`, rows));
  };
  if (known.runs) showRuns(known.runs);
  else says('正在读取执行记录…');

  let alive = true;
  h.api(`/api/tasks/${t.id}/runs`).then(({ runs = [] }) => {
    if (!alive || JSON.stringify(runs) === JSON.stringify(known.runs)) return;
    known.runs = runs;
    showRuns(runs);
  }).catch((err) => {
    if (alive && err.status !== 401) history.replaceChildren(el('p', 'sheet-error', err.message));
  });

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
  if (em && Number(em[1]) < 60 && hr === '*' && dom === '*' && mon === '*' && dow === '*') return { ...s, mode: 'interval', every: Number(em[1]), unit: 'm' };
  const eh = hr.match(/^\*\/(\d+)$/);
  if (mi === '0' && eh && Number(eh[1]) < 24 && dom === '*' && mon === '*' && dow === '*') return { ...s, mode: 'interval', every: Number(eh[1]), unit: 'h' };
  return { ...s, mode: 'cron' };
}

function scheduleError(s) {
  if (s.mode === 'weekly' && !s.days.length) return '请至少选择星期几执行。';
  if (['daily', 'weekdays', 'weekly'].includes(s.mode) && !s.time) return '请选择执行时刻。';
  if (s.mode !== 'interval') return '';
  const limit = s.unit === 'h' ? 24 : 60;
  if (!Number.isInteger(s.every) || s.every < 1 || s.every >= limit) {
    return limit === 24 ? '请输入 1–23 的整数。每 24 小时可选「每天」并设置时刻。' : '请输入 1–59 的整数。每 60 分钟可选 1 小时。';
  }
  return '';
}

function toCron(s) {
  const [hh, mm] = (s.time || '09:00').split(':').map(Number);
  switch (s.mode) {
    case 'daily': return `${mm} ${hh} * * *`;
    case 'weekdays': return `${mm} ${hh} * * 1-5`;
    case 'weekly': return `${mm} ${hh} * * ${s.days.slice().sort().join(',')}`;
    case 'interval': return s.unit === 'h' ? `0 */${s.every} * * *` : `*/${s.every} * * * *`;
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

export function buildTaskForm(t, { h, timezone, onSaved, onCancel, defaultProject = null, todo = null }) {
  const originalWall = t?.runAt ? wallTime(t.runAt, timezone) : '';
  const s = t?.scheduleKind === 'once'
    ? { mode: 'once', time: '09:00', days: ['1'], every: 30, unit: 'm', cron: '0 9 * * *', runAt: originalWall }
    : { ...fromCron(t?.cron), runAt: '' };
  const isEvent = () => ['after', 'webhook'].includes(s.mode);
  if (['after', 'webhook'].includes(t?.scheduleKind)) s.mode = t.scheduleKind;
  const parent = el('select');
  const form = el('form', 'task-form');
  form.noValidate = true;

  // One intent per open create form, including retries after the response is lost.
  const clientId = t ? null : Array.from(crypto.getRandomValues(new Uint8Array(16)),
    n => n.toString(16).padStart(2, '0')).join('');
  const name = el('input');
  name.maxLength = 60;
  name.value = t?.name || todo?.text?.slice(0, 60) || '';
  name.placeholder = '例如：每日晨报';
  const prompt = el('textarea', 'task-textarea');
  prompt.rows = 4;
  prompt.maxLength = 8000;
  prompt.value = t?.prompt || [todo?.text, todo?.note].filter(Boolean).join('\n');
  prompt.placeholder = '到点时发给助理的完整指令…';

  const dynamic = promptControls(t, prompt);
  const sched = el('fieldset', 'sched');
  sched.append(el('legend', 'field-label', '触发方式' + zoneSuffix(timezone)));
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '重复方式');
  const detail = el('div', 'sched-detail');
  const preview = el('p', 'sched-preview', '');
  preview.setAttribute('aria-live', 'polite');
  let previewTimer = null;
  let previewSeq = 0;

  const updatePreview = () => {
    const seq = ++previewSeq;
    clearTimeout(previewTimer);
    if (scheduleError(s)) {
      preview.className = 'sched-preview bad';
      preview.textContent = scheduleError(s);
      return;
    }
    if (isEvent()) {
      preview.className = 'sched-preview';
      const up = s.mode === 'after' && h.tasks().find((x) => x.id === parent.value);
      preview.textContent = s.mode === 'webhook' ? '保存后在任务详情的 n8n / Webhook 中生成密钥。仅外部或手动触发。'
        : `${up?.requireOk ? '上游运行成功且明确报告完成后执行。' : '上游成功后立即执行。'}开启动态指令，用 {{upstream.output}} 接收结果。${isAgentId(taskRuntime(up)) ? '上游交给外部智能体：它直接返回结果才会接力，只显示已提交时不会。' : ''}`;
      return;
    }
    if (s.mode === 'once') {
      preview.className = s.runAt ? 'sched-preview' : 'sched-preview bad';
      preview.textContent = s.runAt ? `单次触发：${s.runAt.replace('T', ' ')}${zoneSuffix(timezone)}，触发后自动停用` : '请选择触发日期与时间';
      return;
    }
    previewTimer = setTimeout(async () => {
      try {
        const r = await h.api('/api/tasks/preview', { method: 'POST', body: { cron: toCron(s) } });
        if (seq !== previewSeq) return;
        preview.className = 'sched-preview';
        preview.textContent = `${r.text}${zoneSuffix(timezone)} · 下次：${r.next.map((x) => whenInZone(x, timezone)).join('、')}`;
      } catch (err) {
        if (seq !== previewSeq) return;
        preview.className = 'sched-preview bad';
        preview.textContent = err.message;
      }
    }, 250);
  };

  const renderDetail = () => {
    detail.replaceChildren();
    if (s.mode === 'after') {
      const selected = parent.value || t?.afterTaskId || '';
      parent.replaceChildren(new Option('请选择同一工作空间的任务', ''));
      for (const item of h.tasks()) {
        if (item.id === t?.id || (item.projectId || '') !== projSel.value) continue;
        parent.add(new Option(item.name + (item.enabled ? '' : '（停用）'), item.id));
      }
      parent.value = selected;
      if (parent.selectedIndex < 0) parent.selectedIndex = 0;
      detail.append(field('上游任务', parent, 'task-parent'));
    }
    for (const b of seg.children) b.setAttribute('aria-checked', String(b.dataset.mode === s.mode));
    if (['daily', 'weekdays', 'weekly'].includes(s.mode)) {
      const time = el('input');
      time.type = 'time';
      time.value = s.time;
      time.addEventListener('input', () => { s.time = time.value; updatePreview(); });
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
      const n = el('input'); n.type = 'number'; n.min = '1'; n.max = s.unit === 'h' ? '23' : '59'; n.value = s.every ? String(s.every) : '';
      const unit = el('select');
      for (const [v, l] of [['m', '分钟'], ['h', '小时']]) unit.append(Object.assign(el('option', '', l), { value: v }));
      unit.value = s.unit;
      n.addEventListener('input', () => { s.every = Number(n.value); updatePreview(); });
      unit.addEventListener('change', () => { s.unit = unit.value; n.max = s.unit === 'h' ? '23' : '59'; updatePreview(); });
      row.append(el('span', '', '每'), n, unit);
      detail.append(row);
    }
    if (s.mode === 'once') {
      const dt = el('input');
      dt.type = 'datetime-local';
      dt.value = s.runAt || wallTime(Date.now() + 3600000, timezone);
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
    b.addEventListener('click', () => { if (mode === 'cron' && !isEvent() && !scheduleError(s)) s.cron = toCron(s); s.mode = mode; renderDetail(); });
    seg.append(b);
  }
  sched.append(seg, detail, preview);

  const runtimes = h.runtimes();
  const runtimeOf = (id) => runtimes.find((r) => r.id === id) || null;
  const runtime = el('select');
  for (const r of runtimes) runtime.append(Object.assign(el('option', '', r.available ? r.name : `${r.name}（不可用）`), { value: r.id }));
  const boundRuntime = taskRuntime(t);
  const missing = boundRuntime && !runtimeOf(boundRuntime);
  if (missing) runtime.add(new Option(isAgentId(boundRuntime) ? '外部智能体（已移除，请重新选择）' : `${boundRuntime}（未接入，保留原设置）`, boundRuntime));
  // A new task goes to an agent on another platform only when it is picked here.
  const here = h.currentRuntime();
  runtime.value = boundRuntime || (!here?.agent && here?.id) || h.defaultRuntime() || runtimes[0]?.id || '';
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
  let changedModel = false;
  const syncBinding = () => {
    model.disabled = missing && runtime.value === boundRuntime;
    if (model.disabled) effort.disabled = true;
  };
  syncBinding();
  parent.addEventListener('change', () => updatePreview());
  runtime.addEventListener('change', () => { changedModel = true; fillModels(model.value); fillEffort(effort.value); syncBinding(); });
  model.addEventListener('change', () => { changedModel = true; fillEffort(effort.value); });
  effort.addEventListener('change', () => { changedModel = true; });

  const runtimeField = field('AI 服务与账号', runtime, 'task-runtime');
  const fallback = fallbackControls(t, h, runtime, EFFORT_LABEL);
  const pool = poolControls(t, { runtimes, runtime, runtimeField, model, effort, fallback });

  const projSel = scopeSelect(h.projects(), t ? t.projectId : defaultProject);
  projSel.addEventListener('change', () => { if (s.mode === 'after' && projSel.value !== '+') renderDetail(); });
  if (h.newProject) {
    let selected = projSel.value;
    const add = new Option('＋ 新建工作空间（项目）', '+');
    projSel.add(add);
    projSel.onchange = () => {
      if (projSel.value !== '+') { selected = projSel.value; return; }
      projSel.value = selected;
      h.newProject((p) => {
        if (!projSel.isConnected) return;
        projSel.add(new Option(`工作空间 · ${p.name}`, p.id), add);
        selected = projSel.value = p.id;
        if (s.mode === 'after') renderDetail();
        projSel.focus();
      });
    };
  }

  const permSel = el('select');
  for (const [v, l] of PERM_OPTS) permSel.append(Object.assign(el('option', '', l), { value: v }));
  permSel.value = t?.permissionMode || 'inherit';

  const notifySel = el('select');
  for (const [v, l] of NOTIFY_OPTS) notifySel.append(Object.assign(el('option', '', l), { value: v }));
  notifySel.value = t?.notifyMode || 'on_error';

  const timeoutIn = el('input');
  timeoutIn.type = 'number'; timeoutIn.min = '60'; timeoutIn.max = '14400'; timeoutIn.value = String(t?.timeoutSec ?? 3600);
  const stallIn = el('input');
  stallIn.type = 'number'; stallIn.min = '0'; stallIn.max = '3600'; stallIn.value = String(t?.stallTimeoutSec ?? 600);
  stallIn.placeholder = '0 表示不检测无响应';

  // Fields that mean something only to an AI that works here.
  const own = [field('模型', model, 'task-model'), field('推理强度', effort, 'task-effort'), field('权限模式', permSel, 'task-perm'),
    field('最长运行上限（秒）', timeoutIn, 'task-timeout'), field('无响应超时（秒，0 为关闭）', stallIn, 'task-stall-timeout')];
  const agentNote = el('p', 'sheet-muted');
  const syncAgent = () => {
    const agent = isAgentId(runtime.value);
    for (const f of own) f.hidden = agent;
    agentNote.hidden = !agent;
    const { name = '', agent: at } = runtimeOf(runtime.value) || {};
    agentNote.textContent = at ? `到点直接把指令的文字发给「${name}」（${at.host}），不再询问。它没有返回结果时，这次记为已提交，接力任务不会启动。`
      : '原来的外部智能体已移除，不会自动换成别的服务。重新选一个再保存，不然到点会执行失败。';
  };
  runtime.addEventListener('change', syncAgent);
  syncAgent();

  const target = el('fieldset', 'radios');
  target.append(el('legend', 'field-label', '结果发到'));
  for (const [v, l] of [['new', '每次新建对话'], ['same', '写入同一个对话']]) {
    const lab = el('label', 'radio');
    const r = el('input'); r.type = 'radio'; r.name = 'task-target'; r.value = v; r.checked = (t?.target || 'new') === v;
    lab.append(r, el('span', '', l));
    target.append(lab);
  }
  const requireOk = Object.assign(el('input'), { id: 'task-require-ok', type: 'checkbox', checked: !!t?.requireOk });
  const condition = el('label', 'radio');
  condition.append(requireOk, el('span', '', '只有 AI 明确报告完成，才启动下游任务和结果回调'));
  const help = el('p', 'sheet-muted', '需要你处理、未报告或服务不支持报告时，本次不会接力或发送结果。');
  const syncCondition = () => { help.hidden = !requireOk.checked; };
  requireOk.onchange = syncCondition;
  syncCondition();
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
    field('名称', name, 'task-name'), field('指令', prompt, 'task-prompt'), dynamic.wrap, sched,
    ...(runtimes.length > 1 || missing ? [runtimeField] : []), agentNote,
    own[0], own[1], pool.wrap, fallback.wrap,
    field('任务归属', projSel, 'task-project'),
    own[2], own[3], own[4],
    field('通知策略', notifySel, 'task-notify'),
    target, condition, help, enabledLab, err, actions,
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (scheduleError(s)) {
      updatePreview();
      detail.querySelector('input,button')?.focus();
      preview.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!pool.validate(changedModel)) return;
    const isOnce = s.mode === 'once';
    const body = {
      name: name.value, prompt: prompt.value,
      ...(t?.updatedAt ? { ifUpdatedAt: t.updatedAt } : {}),
      scheduleKind: isEvent() ? s.mode : isOnce ? 'once' : 'cron',
      ...(isEvent() ? { afterTaskId: s.mode === 'after' ? parent.value : null } : isOnce ? { runAt: s.runAt && s.runAt === originalWall ? t.runAt : s.runAt } : { cron: toCron(s) }),
      ...(!t?.accountPool || enabled.checked !== t.enabled ? { enabled: enabled.checked } : {}),
      ...(!t || (changedModel && !model.disabled) ? {
        ...(runtime.value ? { runtime: runtime.value } : {}),
        model: model.value || null, effort: effort.value || null,
      } : {}),
      projectId: projSel.value || null,
      permissionMode: permSel.value || 'inherit',
      timeoutSec: Number(timeoutIn.value) || 3600,
      stallTimeoutSec: stallIn.value === '' ? 600 : Math.max(0, Math.round(Number(stallIn.value) || 0)),
      notifyMode: notifySel.value || 'on_error', requireOk: requireOk.checked,
      target: form.querySelector('input[name="task-target"]:checked')?.value || 'new',
    };
    save.disabled = true;
    try {
      Object.assign(body, dynamic.fields(), pool.fields());
      const data = t
        ? await h.api(`/api/tasks/${t.id}`, { method: 'PATCH', body })
        : await h.api('/api/tasks', { method: 'POST', body: { ...body, clientId } });
      h.toast(t ? '已保存' : '已创建');
      onSaved(data);
    } catch (ex) {
      if (ex.status === 401) return;
      err.textContent = ex.message;
      err.hidden = false;
      err.scrollIntoView({ block: 'nearest' });
      save.disabled = false;
    }
  });
  form._cleanup = () => { clearTimeout(previewTimer); previewSeq++; };
  queueMicrotask(() => { renderDetail(); name.focus(); });
  return form;
}
