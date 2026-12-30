// Scheduled tasks sheet (#tasks-dialog): what it knows of the tasks, and the way from the list
// (task-list.js) to a task's detail and form (task-form.js) and back.
import { hookPanel, manualInputs } from './task-workflow.js';
import { el } from './dom.js';
import { createDrillStack } from './drilldown.js';
import { NO_FILTER } from './task-filter.js';
import { buildTaskDetail, buildTaskForm, whenInZone } from './task-form.js';
import { createTaskList } from './task-list.js';
import { ALL_TASKS } from './task-scope.js';

export { whenInZone };

const $ = (id) => document.getElementById(id);

let h = null;
let stack = null;
const tasks = { list: [], rev: '', timezone: '', error: '', poll: null, loaded: false }; // rev: of what was read last
const filter = { ...NO_FILTER }; // of the list, while a task's detail is open too
let list = null;
let detail = null; // { is, runs } of the task that is open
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
  dlg.addEventListener('cancel', (e) => { if (list?.escaped()) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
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
  Object.assign(filter, NO_FILTER, { scope: projectId === undefined ? h.currentProject?.()?.id || ALL_TASKS : projectId || '' });
  tasks.loaded = false;
  tasks.error = '';
  tasks.pending = todo || taskId ? { todo, taskId } : null;
  if (!dlg.open) dlg.showModal();
  stack?.reset(rootFrame());
  loadTasks();
  stopTasksPoll();
  tasks.poll = setInterval(() => { if (stack?.depth() <= 1) loadTasks(); }, 15000);
}

const aboutTask = (id) => JSON.stringify(tasks.list.filter((t) => t.id === id || t.afterTaskId === id));

/** Shows what was read last, leaving alone what still says the same. */
function redraw() {
  const { id = '' } = stack?.top() || {};
  if (stack?.depth() <= 1) list?.paint();
  else if (id.startsWith('task:') && detail?.is !== aboutTask(id.slice(5))) stack.rerender();
}

async function loadTasks() {
  const seq = ++generation;
  try {
    const data = await h.api(`/api/tasks${tasks.rev ? `?rev=${tasks.rev}` : ''}`);
    if (seq !== generation) return;
    if (!data.unchanged) {
      tasks.list = data.tasks;
      tasks.projects = data.projects;
      tasks.timezone = data.timezone;
      tasks.rev = data.rev;
    }
    tasks.error = '';
    tasks.loaded = true;
  } catch (err) {
    if (seq !== generation || err.status === 401) return;
    tasks.error = err.message;
  }
  if (!$('tasks-dialog')?.open || !stack) return;
  redraw();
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
    if (data?.tasks) {
      tasks.list = data.tasks;
      generation += 1; // a list still on its way was read before this change
    }
    if (okText) h.toast(okText);
    if (popAfter) stack?.pop();
    else redraw();
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
  }
}

function openTaskDetail(taskId) {
  detail = { is: '', runs: null };
  stack?.push({
    id: `task:${taskId}`,
    title: '任务详情',
    backLabel: '定时任务',
    render: () => {
      const t = tasks.list.find((x) => x.id === taskId);
      detail.is = aboutTask(taskId);
      if (!t) return el('p', 'sheet-muted', '这条定时任务已不存在。');
      return buildTaskDetail(t, {
        h: taskHooks(),
        timezone: tasks.timezone,
        known: detail,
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
        onSkipRerun: (item) => taskAction(() => h.api(`/api/tasks/${item.id}`, { method: 'PATCH', body: { rerun: null } }), '这次不再跑了'),
        onDelete: async (item) => {
          if (!(await h.confirm('删除定时任务？', `将删除“${item.name}”，之后不会再运行。已产生的对话会保留。`))) return;
          taskAction(() => h.api(`/api/tasks/${item.id}`, { method: 'DELETE' }), '已删除', true);
        },
      });
    },
  });
}

function openTaskForm(editing = null, todo = null) {
  const owner = Symbol('task form');
  stack?.push({
    owner,
    id: editing ? `task-edit:${editing.id}` : 'task-new',
    title: editing ? '编辑定时任务' : '新建定时任务',
    backLabel: editing ? '任务详情' : '定时任务',
    render: () => buildTaskForm(editing, {
      h: taskHooks(), todo,
      defaultProject: filter.scope === ALL_TASKS ? null : filter.scope || null,
      timezone: tasks.timezone,
      onCancel: () => stack?.pop(),
      onSaved: (data) => {
        // Even two consecutive creation forms have the same route id.
        if (stack?.top()?.owner !== owner) {
          if ($('tasks-dialog')?.open) {
            h.toast('上一项任务已保存');
            loadTasks();
          }
          return;
        }
        if (data?.tasks) tasks.list = data.tasks;
        if (data?.projects) tasks.projects = data.projects;
        const saved = editing ? tasks.list.find((t) => t.id === editing.id) : data?.task;
        if (saved && filter.scope !== ALL_TASKS) filter.scope = saved.projectId || '';
        if (!editing) Object.assign(filter, { query: '', status: 'all' }); // the new one is to be seen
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
      list = createTaskList({
        box: $('tasks-body'), filter,
        data: () => ({ ...tasks, projects: taskHooks().projects() }),
        on: {
          create: () => openTaskForm(null),
          open: (t) => openTaskDetail(t.id),
          toggle: (t) => taskAction(() => h.api(`/api/tasks/${t.id}`, { method: 'PATCH', body: { enabled: !t.enabled } }), t.enabled ? '已停用' : '已启用'),
        },
      });
      list.paint({ stay: false });
      return list.node;
    },
  };
}
