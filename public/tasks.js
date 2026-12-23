// Scheduled tasks sheet (#tasks-dialog): scannable L2 list with inline switch + L3 detail & form drilldown.
import { hookPanel, manualInputs } from './task-workflow.js';
import { icon } from './icons.js';
import { el } from './dom.js';
import { createDrillStack, drillGroup, drillRow } from './drilldown.js';
import { STATUS_TEXT, buildTaskDetail, buildTaskForm, whenInZone } from './task-form.js';
import { ALL_TASKS, scopeName, scopeSelect, zoneLabel } from './task-scope.js';

export { whenInZone };

const $ = (id) => document.getElementById(id);

let h = null;
let stack = null;
const tasks = { list: [], timezone: '', error: '', poll: null, loaded: false };
let scope = ALL_TASKS;
let generation = 0;
const taskHooks = () => ({ ...h, tasks: () => tasks.list, projects: () => tasks.projects || h.projects?.() || [] });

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
    generation++;
    stopTasksPoll();
    stack?.reset(null);
  });
}

export function stopTasksPoll() {
  clearInterval(tasks.poll);
  tasks.poll = null;
}

export function onTasksEvent() {
  if ($('tasks-dialog')?.open) loadTasks();
}

export function openTasks({ projectId, todo, taskId } = {}) {
  const dlg = $('tasks-dialog');
  if (!dlg) return;
  scope = projectId === undefined ? h.currentProject?.()?.id || ALL_TASKS : projectId || '';
  tasks.loaded = false;
  tasks.error = '';
  tasks.pending = todo || taskId ? { todo, taskId } : null;
  if (!dlg.open) dlg.showModal();
  stack?.reset(rootFrame());
  loadTasks();
  stopTasksPoll();
  tasks.poll = setInterval(() => { if (stack?.depth() <= 1) loadTasks(); }, 15000);
}

async function loadTasks() {
  const seq = ++generation;
  try {
    const data = await h.api('/api/tasks');
    if (seq !== generation) return;
    tasks.list = data.tasks;
    tasks.projects = data.projects;
    tasks.timezone = data.timezone;
    tasks.error = '';
    tasks.loaded = true;
  } catch (err) {
    if (seq !== generation || err.status === 401) return;
    tasks.error = err.message;
  }
  if (!$('tasks-dialog')?.open || !stack) return;
  if (stack.depth() <= 1 || stack.top()?.id.startsWith('task:')) stack.rerender();
  if (tasks.pending && tasks.loaded && stack.depth() === 1) {
    const { todo, taskId } = tasks.pending;
    tasks.pending = null;
    if (todo) openTaskForm(null, todo);
    else openTaskDetail(taskId);
  }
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
        h: taskHooks(),
        timezone: tasks.timezone,
        onCloseDialog: () => $('tasks-dialog'),
        onEdit: (item) => openTaskForm(item),
        onHook: () => stack.push({ id: 'task-hook', title: 'n8n / Webhook', render: () => hookPanel(t, h, loadTasks) }),
        onRun: (item) => {
          const run = input => h.api(`/api/tasks/${item.id}/run`, { method: 'POST', body: { input } });
          if (!item.dynamicPrompt) return taskAction(() => run(), '已开始运行');
          stack.push({ id: 'task-inputs', title: '运行参数', render: () => manualInputs(item, async input => {
            const data = await run(input);
            tasks.list = data.tasks;
            h.toast('已开始运行');
            if (stack.top()?.id === 'task-inputs') stack.pop();
          }) });
        },
        onToggle: (item) => taskAction(() => h.api(`/api/tasks/${item.id}`, { method: 'PATCH', body: { enabled: !item.enabled } }), item.enabled ? '已停用' : '已启用'),
        onDelete: async (item) => {
          if (!(await h.confirm('删除定时任务？', `将删除“${item.name}”，之后不会再运行。已产生的对话会保留。`))) return;
          taskAction(() => h.api(`/api/tasks/${item.id}`, { method: 'DELETE' }), '已删除', true);
        },
      });
    },
  });
}

function openTaskForm(editing = null, todo = null) {
  stack?.push({
    id: editing ? `task-edit:${editing.id}` : 'task-new',
    title: editing ? '编辑定时任务' : '新建定时任务',
    backLabel: editing ? '任务详情' : '定时任务',
    render: () => buildTaskForm(editing, {
      h: taskHooks(), todo,
      defaultProject: scope === ALL_TASKS ? null : scope || null,
      timezone: tasks.timezone,
      onCancel: () => stack?.pop(),
      onSaved: (data) => {
        if (data?.tasks) tasks.list = data.tasks;
        if (data?.projects) tasks.projects = data.projects;
        const saved = editing ? tasks.list.find((t) => t.id === editing.id) : data?.task;
        if (saved && scope !== ALL_TASKS) scope = saved.projectId || '';
        stack?.pop();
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
      bar.append(el('span', 'sheet-muted', `服务器时间 · ${zoneLabel(tasks.timezone)}`));
      const addBtn = el('button', 'btn btn-primary btn-sm');
      addBtn.type = 'button';
      addBtn.disabled = !tasks.loaded;
      addBtn.append(icon('plus', 15), el('span', '', '新建任务'));
      addBtn.addEventListener('click', () => openTaskForm(null));
      bar.append(addBtn);
      wrap.append(bar);

      if (tasks.error) wrap.append(el('p', 'sheet-error', tasks.error));
      if (!tasks.loaded) {
        if (!tasks.error) wrap.append(el('p', 'sheet-muted', '正在读取…'));
        return wrap;
      }
      const projects = taskHooks().projects();
      const picker = scopeSelect(projects, scope, { filter: true });
      picker.id = 'task-scope';
      picker.addEventListener('change', () => {
        scope = picker.value;
        stack.rerender();
        $('task-scope')?.focus({ preventScroll: true });
      });
      wrap.append(picker);
      const visible = tasks.list.filter((t) => scope === ALL_TASKS || (t.projectId || '') === scope);
      if (!visible.length) {
        const empty = el('div', 'tasks-empty');
        empty.append(el('p', 'sheet-h', '还没有定时任务'), el('p', 'sheet-muted', '点上面的「新建任务」，或直接对助理说“每天早上 9 点帮我……”。'));
        wrap.append(empty);
        return wrap;
      }

      const rows = visible.map((t) => {
        const sw = el('button', 'switch');
        sw.type = 'button';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(t.enabled));
        sw.setAttribute('aria-label', `${t.enabled ? '停用' : '启用'}「${t.name}」`);
        sw.addEventListener('click', (e) => {
          e.stopPropagation();
          taskAction(() => h.api(`/api/tasks/${t.id}`, { method: 'PATCH', body: { enabled: !t.enabled } }), t.enabled ? '已停用' : '已启用');
        });

        const subBits = [scopeName(t.projectId, projects), t.scheduleKind === 'once' ? '单次' : t.scheduleText];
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

      wrap.append(drillGroup(`共 ${visible.length} 个任务`, rows));
      return wrap;
    },
  };
}
