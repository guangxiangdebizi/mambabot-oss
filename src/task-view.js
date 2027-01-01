// The scheduled tasks as the AI sees them through the assistant-tasks tools.
import { runtimeId } from './runtimes.js';
import { eventKind } from './task-workflow.js';
import { describeCron } from './task-cron.js';
import { DEFAULT_STALL_TIMEOUT_SEC, DEFAULT_TASK_TIMEOUT_SEC } from './run-watchdog.js';

export const taskView = (t) => ({
  id: t.id, name: t.name, scheduleKind: t.scheduleKind || 'cron', cron: t.cron, runAt: t.runAt || null,
  dynamicPrompt: !!t.dynamicPrompt, variables: t.variables || {}, afterTaskId: t.afterTaskId || null,
  schedule: t.scheduleText || (eventKind(t.scheduleKind) ? t.scheduleKind : t.scheduleKind === 'once' ? `一次性 · ${t.runAt || ''}` : describeCron(t.cron)),
  prompt: t.prompt, enabled: t.enabled, projectId: t.projectId || null,
  permissionMode: t.permissionMode || 'inherit',
  timeoutSec: t.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC,
  stallTimeoutSec: t.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC,
  notifyMode: t.notifyMode || 'on_error', requireOk: !!t.requireOk,
  ...(t.lastHandoffSkipped ? { lastHandoffSkipped: true } : {}),
  ...(t.accountPool != null ? { accountPool: t.accountPool } : {}),
  runtime: runtimeId(t.provider || 'claude', t.account, t.machine), model: t.model, effort: t.effort, fallback: t.fallback || null, target: t.target, nextRunAt: t.nextRunAt, lastRunAt: t.lastRunAt,
  lastStatus: t.lastStatus, lastError: t.lastError, ...(t.lastOutcome ? { lastOutcome: t.lastOutcome, lastSummary: t.lastSummary } : {}),
  ...(t.rerun ? { rerun: t.rerun.text } : {}), stats: t.stats || null,
});

// What one answer holds of tasks, as JSON: some CLIs cut or put aside a tool result much longer
// than this (conversation-read.js), and the list of services comes on top.
const PAGE_BYTES = 16 * 1024;
// The beginning of an instruction: enough to know the task by, less when there are many.
const PREVIEW_CHARS = [300, 80];
const USUAL = { scheduleKind: 'cron', dynamicPrompt: false, requireOk: false, permissionMode: 'inherit', timeoutSec: DEFAULT_TASK_TIMEOUT_SEC, stallTimeoutSec: DEFAULT_STALL_TIMEOUT_SEC, target: 'new' };
const says = ([key, value]) => value !== null && value !== undefined && value !== '' && value !== USUAL[key]
  && !(typeof value === 'object' && !Object.keys(value).length);

/** One task in a listing: what is as usual is left out, a long instruction cut. */
function row(task, chars) {
  const { prompt = '', stats, lastError, ...rest } = taskView(task);
  return Object.fromEntries(Object.entries({
    ...rest, lastError: lastError?.slice(0, 160), ...(stats?.failed ? { stats } : {}),
    ...(prompt.length <= chars ? { prompt } : { promptPreview: prompt.slice(0, chars), promptLength: prompt.length }),
  }).filter(says));
}

/** The tasks from `offset` on that fit into one answer, and how to get at the rest. */
export function taskPage(tasks, offset = 0) {
  const from = Math.max(0, Math.trunc(Number(offset)) || 0);
  let rows = [];
  for (const chars of PREVIEW_CHARS) {
    rows = [];
    let bytes = 0;
    for (const t of tasks.slice(from)) {
      const next = row(t, chars);
      bytes += Buffer.byteLength(JSON.stringify([next], null, 2));
      if (rows.length && bytes > PAGE_BYTES) break;
      rows.push(next);
    }
    if (from + rows.length >= tasks.length) break;
  }
  const end = from + rows.length;
  return {
    total: tasks.length,
    ...(end < tasks.length ? { nextOffset: end, note: `这里是第 ${from + 1}–${end} 个，共 ${tasks.length} 个：传 offset=${end} 看后面的，或用 query、enabled、projectId 缩小范围` } : {}),
    tasks: rows,
  };
}
