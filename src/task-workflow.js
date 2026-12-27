// Templates are data lookups only. Keep old tasks literal and never interpret inserted text.
export function inputObject(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 16000) {
    throw new Error('变量需要 JSON 对象，最多 16000 字符');
  }
  return value;
}

export function renderPrompt(task, { input, upstream, trigger, now }) {
  if (!task.dynamicPrompt) return task.prompt;
  const pad = n => String(n).padStart(2, '0');
  const context = {
    date: [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-'),
    time: [pad(now.getHours()), pad(now.getMinutes())].join(':'),
    now: now.toISOString(), trigger, task: { id: task.id, name: task.name },
    input: { ...task.variables, ...inputObject(input) }, upstream,
  };
  let size = 0;
  const prompt = task.prompt.replace(/{{([^{}]*)}}/g, (_, expr) => {
    const key = expr.trim();
    let v = context;
    for (const part of key.split('.')) {
      if (!part || ['__proto__','constructor','prototype'].includes(part) ||
          !v || typeof v !== 'object' || !Object.hasOwn(v, part)) throw new Error('缺少变量：' + key);
      v = v[part];
    }
    if (v == null || (key === 'upstream.output' && !v.trim())) throw new Error('缺少变量：' + key);
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    size += text.length;
    if (size > 32000) throw new Error('展开后的指令超过 32000 字符');
    return text;
  });
  if (prompt.length > 32000) throw new Error('展开后的指令超过 32000 字符');
  if (!prompt.trim()) throw new Error('展开后的指令为空');
  return prompt;
}

export function workflowFields(tasks, input, existing, change) {
  const kind = input.scheduleKind ?? existing?.scheduleKind ?? 'cron';
  const project = change.projectId !== undefined ? change.projectId : existing?.projectId ?? null;
  if (input.requireOk !== undefined) {
    if (typeof input.requireOk !== 'boolean') throw new Error('请选择接力与回调是否需要明确完成报告');
    change.requireOk = input.requireOk;
  }
  if (input.dynamicPrompt !== undefined) {
    if (typeof input.dynamicPrompt !== 'boolean') throw new Error('请选择是否启用动态指令');
    change.dynamicPrompt = input.dynamicPrompt;
  }
  if (input.variables !== undefined) change.variables = inputObject(input.variables);
  if (existing && project !== existing.projectId && children(tasks, existing.id).length) {
    throw new Error('请先解除下游任务的接力，再更换工作空间');
  }
  if (kind !== 'after') {
    if (input.afterTaskId) throw new Error('请选择接力触发');
    change.afterTaskId = null;
    return;
  }
  const id = input.afterTaskId === undefined ? existing?.afterTaskId : input.afterTaskId;
  const seen = new Set([existing?.id]);
  let parent = tasks.find(t => t.id === id);
  if (!parent) throw new Error('请选择上游任务');
  if (parent.projectId !== project) throw new Error('只能接力同一工作空间内的任务');
  while (parent) {
    if (seen.has(parent.id)) throw new Error('任务不能循环接力');
    seen.add(parent.id);
    parent = tasks.find(t => t.id === parent.afterTaskId);
  }
  change.afterTaskId = id;
}

export const children = (tasks, id) => tasks.filter(t => t.scheduleKind === 'after' && t.afterTaskId === id);
export const eventKind = kind => kind === 'after' || kind === 'webhook';

export function workflowSnapshot(scheduler, task, { upstream, requestKey }) {
  return {
    projectId: task.projectId,
    ...(upstream ? { parentRunId: upstream.runId, parentTaskId: upstream.id } : {}),
    ...(requestKey ? { requestKey } : {}),
    taskUpdatedAt: task.updatedAt ?? null,
    nextIds: children(scheduler.tasks, task.id).filter(t => t.enabled).map(t => t.id),
    hookVersion: scheduler.hooks[task.id]?.version || null,
    ...(task.requireOk ? { requireOk: true } : {}),
  };
}

// The stricter choice at start or finish wins. A report from a previous service
// cannot confirm the work of the one that finished the run after a switch.
export function checkHandoff(task, rec) {
  if (!(rec.requireOk || task?.requireOk) || !(rec.nextIds?.length || rec.hookVersion)) return;
  const last = rec.aliases?.at(-1);
  if (rec.outcome && last && last !== rec.outcomeRunId) {
    rec.previousReport = { outcome: rec.outcome, summary: rec.summary };
    // The log merges successive entries on restart. Explicit nulls clear the old result.
    rec.outcome = null;
    rec.summary = null;
  }
  if (rec.outcome !== 'ok') rec.handoffSkipped = true;
}

/** Starts a task after the one before it; false when the server had no room and it is to wait. */
async function handOver(scheduler, child, upstream, { mayWait = true, since = scheduler.now().getTime() } = {}) {
  try {
    await scheduler.execute(child, { trigger: 'after', upstream });
  } catch (err) {
    if (err.retry && mayWait) {
      scheduler.waiting.push({ id: child.id, upstream, since });
      await scheduler.save();
      return false;
    }
    scheduler.log.warn('接力启动失败 task=' + child.id, err.message);
    await scheduler.failedToStart(child, err, { trigger: 'after', parentRunId: upstream.runId });
  }
  return true;
}

/** Tries the handovers a full server put off, for as long as a task whose time has come is tried. */
export async function retryWaiting(scheduler, now, giveUpMs) {
  if (!scheduler.waiting.length) return;
  // One at a time, so that a crash while one starts leaves the others on disk.
  for (let n = scheduler.waiting.length; n > 0; n -= 1) {
    const { id, upstream, since } = scheduler.waiting.shift();
    const child = scheduler.get(id);
    if (!child?.enabled || child.afterTaskId !== upstream.id) continue; // changed or removed since
    await handOver(scheduler, child, upstream, { mayWait: now - since < giveUpMs, since });
  }
  await scheduler.save();
}

export async function followSuccess(scheduler, task, rec, output) {
  if (rec.projectId !== task.projectId || scheduler.get(task.id) !== task) return;
  const upstream = { id: task.id, name: task.name, runId: rec.runId, conversationId: rec.conversationId, output };
  for (const id of rec.nextIds || []) {
    const child = scheduler.get(id);
    if (!child?.enabled || child.afterTaskId !== task.id || child.projectId !== rec.projectId) continue;
    await handOver(scheduler, child, upstream);
  }
  const hook = scheduler.hooks[task.id];
  if (!rec.hookVersion || !hook || rec.hookVersion !== hook.version) return;
  try {
    await scheduler.deliver(hook, { event: 'task.done', ...upstream, ...(rec.rerunOf ? { rerunOf: rec.rerunOf } : {}), finishedAt: rec.finishedAt });
    rec.delivery = '已送达';
  } catch {
    rec.delivery = '发送失败';
    scheduler.onTaskSettled?.(task, { status: 'error', error: 'Webhook 发送失败', conversationId: rec.conversationId });
  }
  await scheduler.runLog.append(rec);
  scheduler.onChange?.();
}
