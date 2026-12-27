// How a scheduled task and one of its runs are labelled: the same words in the list, the detail and the history.
const STATUS_TEXT = { running: '运行中', done: '成功', ok: '成功', failed: '失败', error: '失败', timeout: '超时', stopped: '已停止', interrupted: '中断', submitted: '已提交', unknown: '不确定' };
const FAILED = ['failed', 'error', 'timeout', 'interrupted'];
const TONE = { running: 'warn', unknown: 'warn', submitted: '' };

export const statusText = (status) => STATUS_TEXT[status || 'done'] || status;

/** What the last run leaves the owner to know: a badge and, where there is more to say, a line. */
export function taskState(t) {
  if (t.lastOutcome === 'needs_owner') return { badge: '需要你处理', tone: 'warn', note: t.lastSummary };
  if (t.lastHandoffSkipped) return { badge: '未接力', tone: 'warn', note: '没有收到完成报告，已跳过接力与结果回调' };
  if (t.rerun) return { badge: '等额度重置', note: t.rerun.text };
  if (FAILED.includes(t.lastStatus)) return { badge: '异常', tone: 'danger' };
  if (t.lastStatus === 'unknown') return { badge: '不确定', tone: 'warn' }; // may or may not have arrived (src/agent-runner.js)
  return {};
}

export function runState(r) {
  if (r.outcome === 'needs_owner' && r.status !== 'running') return { badge: '需要你处理', tone: 'warn' };
  if (r.handoffSkipped) return { badge: '未接力', tone: 'warn' };
  return { badge: statusText(r.status), tone: FAILED.includes(r.status) ? 'danger' : TONE[r.status] ?? 'ok' };
}
