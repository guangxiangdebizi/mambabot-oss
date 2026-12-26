// A scheduled task's own backup: which service takes the task over when its own cannot work (plan
// used up, no balance, logged out, computer offline). failover.js acts on it the moment a reply
// fails or cannot start, so nothing has to watch the task while it runs.
import { catalogKey, idOfRuntime, isAgent } from './runtimes.js';

/** `{ runtime, model, effort }` from the form or the tools, or null for none. */
export function cleanFallback(value, { resolveRuntime, validateModel, hasModels }) {
  if (value === null || value === '') return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('后备设置格式错误');
  const rt = resolveRuntime?.(String(value.runtime || ''));
  if (!rt) throw new Error('没有这个后备 AI 服务或账号');
  const model = value.model ? String(value.model) : null;
  const effort = model && value.effort ? String(value.effort) : null;
  // A computer that is off has no model list yet: its model is checked when the reply moves.
  if (model && hasModels?.(catalogKey(rt)) !== false) validateModel?.(model, effort, catalogKey(rt));
  return { runtime: idOfRuntime(rt), model, effort };
}

/**
 * A backup that is the task's own service and account could never take over. What goes to an agent on
 * another platform is for that one only: a task on one has no backup, and one that moves there loses it.
 */
export function checkFallback(change, existing) {
  const own = change.provider !== undefined ? change : existing;
  if (isAgent(own)) {
    if (change.fallback) throw new Error('交给外部智能体的任务不能设后备：内容只发给选定的那一个');
    if (existing?.fallback) change.fallback = null;
    return;
  }
  const fallback = change.fallback !== undefined ? change.fallback : existing?.fallback;
  if (fallback && own?.provider && fallback.runtime === idOfRuntime(own)) {
    throw new Error('后备不能和任务本身用同一个服务和账号');
  }
}

/**
 * The task a chat reply carries on: the owner went on in a task's conversation on the task's own
 * service (「继续」 after stopping it), so the task's backup still covers it. Null otherwise.
 */
export function continuedTask(scheduler, conv, msg) {
  const byId = new Map(conv.messages.map((m) => [m.id, m]));
  let from = byId.get(msg.parentId);
  while (from && !from.scheduledTask) from = byId.get(from.parentId);
  const task = from && scheduler?.get(from.scheduledTask.id);
  if (!task?.fallback || (task.projectId ?? null) !== (conv.projectId ?? null)) return null;
  return idOfRuntime(task) === idOfRuntime(msg.requested) ? task : null;
}
