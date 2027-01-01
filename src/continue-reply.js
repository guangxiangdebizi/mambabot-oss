// Goes on with a reply that was cut off, as another version of the same reply that is told what is
// already done: on the next service of the owner's chain (failover.js), or on the same one once
// its limit has reset (limit-rerun.js).
import { continuationNotes } from './handoff.js';
import { DEFAULT_STALL_TIMEOUT_SEC, DEFAULT_TASK_TIMEOUT_SEC } from './run-watchdog.js';

/**
 * @param chats      the chat routes, which start replies
 * @param to         { runtime, model, effort } the new reply runs on
 * @param lead       the card it opens with
 * @param why        how the old one failed
 * @param task       the scheduled task it runs for, if any
 * @param onStarted  (runId), before anything the new run does can be heard of
 */
export function continueReply(chats, conv, msg, to, { lead, why = '', task = null, onStarted = null }) {
  return chats.answerAgain(conv, {
    userMessageId: msg.parentId, runtime: to.runtime, model: to.model || '', effort: to.effort || '',
  }, null, {
    lead, continuation: continuationNotes(conv, msg, why), expectedLeaf: msg.id,
    ...(msg.delegatedBy ? { sourceId: msg.delegatedBy } : {}),
    expectedProjectId: msg.projectId === undefined ? conv.projectId ?? null : msg.projectId,
    ...(task ? {
      ...(task.poolGuard ? { poolGuard: task.poolGuard, record: ({ runId }) => onStarted(runId) } : { onStarted }),
      scheduledTaskId: task.id, permissionModeOverride: task.permissionMode || 'inherit',
      timeoutSec: task.timeoutSec ?? DEFAULT_TASK_TIMEOUT_SEC, stallTimeoutSec: task.stallTimeoutSec ?? DEFAULT_STALL_TIMEOUT_SEC,
    } : {}),
  });
}
