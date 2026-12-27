// The notification a scheduled run gives when it ends: one at most, by the task's notifyMode.
import { rerunText } from './limit-rerun.js';

const FAILED = ['error', 'timeout', 'interrupted'];
// Handed to an agent on another platform (agent-runner.js): taken is not done, and not to know is a problem.
const HANDED_OVER = { submitted: '定时任务已提交', unknown: '定时任务不确定有没有送到' };

/** @param rec  the run's record (task-runs.js); { status, error } for one that never started */
export function taskNotice(task, rec) {
  const mode = task.notifyMode || 'on_error';
  if (mode === 'never') return null;
  const notice = (kind, severity, title, body) => ({
    kind, severity, title: `${title}：${task.name}`, body,
    convId: rec?.conversationId || task.lastConversationId || null, taskId: task.id, replyId: rec?.replyId || null,
  });
  const handedOver = HANDED_OVER[rec?.status];
  const failed = FAILED.includes(rec?.status) || rec?.status === 'unknown';
  const error = rec?.error || '执行未完成';
  const again = rec?.rerun ? `${rerunText(rec)}。` : '';
  if (rec?.outcome === 'needs_owner') {
    return notice('task_needs_owner', 'high', '需要你处理', failed ? `${rec.summary}\n这次也没有正常结束：${again || error}` : rec.summary);
  }
  if (rec?.handoffSkipped) {
    return notice('task_needs_owner', 'high', '未接力', '本次运行已结束，最终服务没有明确报告完成，未启动接力或发送结果回调。');
  }
  if (failed && again) {
    // Refused for a limit that is already over: it runs within the minute, there is nothing to tell yet.
    return rec.rerun.resetsAt ? notice('task_rerun', 'normal', '定时任务等额度重置', again) : null;
  }
  if (failed) return notice('task_failed', 'high', handedOver || '定时任务失败', error);
  if (mode !== 'always') return null;
  return notice('task_done', 'low', handedOver || (rec?.status === 'stopped' ? '定时任务已停止' : '定时任务完成'), rec?.summary || (handedOver ? '对方已收下，结果在对方那边' : '点击查看本次执行结果'));
}
