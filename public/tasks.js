// Scheduled tasks sheet (#tasks-dialog): scannable L2 list with inline switch + L3 detail & form drilldown.
import { icon } from './icons.js';
import { el } from './dom.js';
import { createDrillStack, drillGroup, drillRow } from './drilldown.js';
import { STATUS_TEXT, buildTaskDetail, buildTaskForm, whenInZone } from './task-form.js';

export { whenInZone };

const $ = (id) => document.getElementById(id);

let h = null;
let stack = null;
const tasks = { list: [], timezone: '', error: '', poll: null, loaded: false };
const zoneLabel = () => ({ 'Asia/Shanghai': '北京时间', 'Asia/Chongqing': '北京时间', 'Asia/Hong_Kong': '香港时间' }[tasks.timezone] || tasks.timezone || '服务器时区');

export function initTasks(hooks) {
  h = hooks;
  const dlg = $('tasks-dialog');
  if (!dlg) return;
  stack = createDrillStack({
    host: $('tasks-body'),
    titleEl: $('tasks-title'),
    backBtn: $('tasks-back'),
    dialog: dlg,
  });
  dlg.addEventListener('close', () => {
    stopTasksPoll();
    stack?.reset(null);
  });
}

export function stopTasksPoll() {
  clearInterval(tasks.poll);
  tasks.poll = null;
}

export function onTasksEvent() {
  if ($('tasks-dialog')?.open && stack?.depth() <= 1) loadTasks();
}

export function openTasks() {
  const dlg = $('tasks-dialog');
  if (!dlg) return;
  if (!dlg.open) dlg.showModal();
  stack?.reset(rootFrame());
  loadTasks();
  stopTasksPoll();
  tasks.poll = setInterval(() => { if (stack?.depth() <= 1) loadTasks(); }, 15000);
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
  if ($('tasks-dialog')?.open && stack?.depth() <= 1) stack.rerender();
}

async function taskAction(fn, okText, popAfter = false) {
  try {
    const data = await fn();
    if (data?.tasks) tasks.list = data.tasks;
    if (okText) h.toast(okText);
    if (popAfter) stack?.pop();
    else stack?.rerender();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

function openTaskDetail(taskId) {
  stack?.push({
    id: `task:${taskId}`,
    title: '任务详情',
    backLabel: '定时任务',
    render: () => {
      const t = tasks.list.find((x) => x.id === taskId);
      if (!t) return el('p', 'sheet-muted', '这条定时任务已不存在。');
      return buildTaskDetail(t, {
        h,
        timezone: tasks.timezone,
        onCloseDialog: () => $('tasks-dialog'),
        onEdit: (item) => openTaskForm(item),
        onRun: (item) => taskAction(() => h.api(`/api/tasks/${item.id}/run`, { method: 'POST', body: {} }), '已开始运行'),
        onToggle: (item) => taskAction(() => h.api(`/api/tasks/${item.id}`, { method: 'PATCH', body: { enabled: !item.enabled } }), item.enabled ? '已停用' : '已启用'),
        onDelete: async (item) => {
          if (!(await h.confirm('删除定时任务？', `将删除“${item.name}”，之后不会再运行。已产生的对话会保留。`))) return;
          taskAction(() => h.api(`/api/tasks/${item.id}`, { method: 'DELETE' }), '已删除', true);
        },
      });
    },
  });
}

function openTaskForm(editing = null) {
  stack?.push({
    id: editing ? `task-edit:${editing.id}` : 'task-new',
    title: editing ? '编辑定时任务' : '新建定时任务',
    backLabel: editing ? '任务详情' : '定时任务',
    render: () => buildTaskForm(editing, {
      h,
      timezone: tasks.timezone,
      onCancel: () => stack?.pop(),
      onSaved: (data) => {
        if (data?.tasks) tasks.list = data.tasks;
        stack?.pop();
        stack?.rerender();
      },
    }),
  });
}

function rootFrame() {
  return {
    id: 'tasks-root',
    title: '定时任务',
    render: () => {
      const wrap = el('div', 'dd-view');
      const bar = el('div', 'tasks-bar');
      bar.append(el('span', 'sheet-muted', `服务器时间 · ${zoneLabel()}`));
      const addBtn = el('button', 'btn btn-primary btn-sm');
      addBtn.type = 'button';
      addBtn.append(icon('plus', 15), el('span', '', '新建任务'));
      addBtn.addEventListener('click', () => openTaskForm(null));
      bar.append(addBtn);
      wrap.append(bar);

      if (tasks.error) wrap.append(el('p', 'sheet-error', tasks.error));
      if (!tasks.loaded) {
        if (!tasks.error) wrap.append(el('p', 'sheet-muted', '正在读取…'));
        return wrap;
      }
      if (!tasks.list.length) {
        const empty = el('div', 'tasks-empty');
        empty.append(el('p', 'sheet-h', '还没有定时任务'), el('p', 'sheet-muted', '可点击右上角新建，或直接对助理说“每天早上 9 点帮我……”。'));
        wrap.append(empty);
        return wrap;
      }

      const rows = tasks.list.map((t) => {
        const sw = el('button', 'switch');
        sw.type = 'button';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(t.enabled));
        sw.setAttribute('aria-label', `${t.enabled ? '停用' : '启用'}「${t.name}」`);
        sw.addEventListener('click', (e) => {
          e.stopPropagation();
          taskAction(() => h.api(`/api/tasks/${t.id}`, { method: 'PATCH', body: { enabled: !t.enabled } }), t.enabled ? '已停用' : '已启用');
        });

        const subBits = [t.scheduleText];
        if (t.enabled && t.nextRunAt) subBits.push(`下次 ${whenInZone(t.nextRunAt, tasks.timezone)}`);
        else if (!t.enabled) subBits.push('已停用');
        if (t.lastRunAt) subBits.push(`上次${STATUS_TEXT[t.lastStatus || 'done'] || t.lastStatus}`);

        const isErr = ['failed', 'error', 'timeout'].includes(t.lastStatus);
        return drillRow({
          iconName: 'clock',
          title: t.name,
          subtitle: subBits.join(' · '),
          badge: isErr ? '异常' : '',
          badgeTone: isErr ? 'danger' : '',
          trailing: sw,
          onClick: () => openTaskDetail(t.id),
        });
      });

      wrap.append(drillGroup(`共 ${tasks.list.length} 个任务`, rows));
      return wrap;
    },
  };
}
