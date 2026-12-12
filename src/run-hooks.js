import { conversationSummary } from './conversation-view.js';
import { snapshotReplyImages } from './media.js';
import { isSafeUiMcpTool } from './ui-mcp.js';
import { isSafeSnippetTool } from './snippets.js';

// What happens around a reply and a scheduled task: the page hears about state changes, tool
// approvals go through the owner's policy rules (or to the owner, with a notification), usage is
// recorded, and finished or failed work is announced. Moved out of server.js, which only wires.

/** Scheduled-task results and browser help requests become notifications. */
export function wireTaskNotices({ scheduler, browser, store, notifications }) {
  scheduler.onTaskSettled = (task, rec) => {
    const failed = rec?.status === 'error' || rec?.status === 'timeout';
    if (task.notifyMode === 'never') return;
    if (!failed && task.notifyMode !== 'always') return;
    notifications.dispatch({
      kind: failed ? 'task_failed' : 'task_done',
      severity: failed ? 'high' : 'low',
      title: failed ? `定时任务失败：${task.name}` : `定时任务完成：${task.name}`,
      body: failed ? (rec?.error || '执行未完成') : '点击查看本次执行结果',
      convId: rec?.conversationId || task.lastConversationId || null,
      taskId: task.id,
    }).catch(() => {});
  };
  let lastHelpId = null;
  browser?.on('change', (snap) => {
    if (snap?.help && snap.help.id !== lastHelpId) {
      lastHelpId = snap.help.id;
      const conv = snap.help.convId ? store.get(snap.help.convId) : null;
      notifications.dispatch({
        kind: 'human_help_required',
        severity: 'urgent',
        title: `需要你在浏览器中协助${conv?.title ? `（${conv.title}）` : ''}`,
        body: snap.help.reason || '请打开内置浏览器完成扫码/登录/验证码操作',
        convId: snap.help.convId || null,
      }).catch(() => {});
    } else if (!snap?.help) lastHelpId = null;
  });
}

/** Reply lifecycle hooks on the run manager. */
export function wireRunHooks({ runs, events, notifications, policy, audit, usageLedger, checkpoints, scheduler, runTools, hostFiles, uploads, provider, failover = null }) {
  runs.beforeSave = (run) => snapshotReplyImages(run, { hostFiles, uploads, runs });
  runs.onRunEnd = (run) => runTools.revoke(run.id, run.conv.id);
  const emitConv = (run) => events.emit('conv', { action: 'state', conversation: conversationSummary(run.conv, runs) });
  runs.onRunStart = (run) => {
    emitConv(run);
    if (!run.remote && run.cwd && run.conv?.id && run.msg?.parentId) {
      checkpoints.capture({ convId: run.conv.id, msgId: run.msg.parentId, cwd: run.cwd, label: run.conv.title || '' }).catch(() => {});
    }
  };
  runs.onApprovalChange = (run, id, part) => {
    if (part?.state === 'pending' && !part.safetyCheck) {
      if (isSafeUiMcpTool(part.tool) || isSafeSnippetTool(part.tool)) {
        queueMicrotask(() => runs.decide(run.conv.id, id, 'allow'));
        return;
      }
      const evalRes = policy.evaluate({ tool: part.tool, summary: part.summary, detail: part.detail, projectId: run.conv?.projectId || null });
      if (evalRes?.effect === 'allow' || evalRes?.effect === 'deny') {
        const decision = evalRes.effect;
        audit.record({
          action: `policy_${decision}`, actor: 'policy', convId: run.conv?.id, projectId: run.conv?.projectId,
          tool: part.tool, decision, summary: `规则命中(${evalRes.rule.pattern}): ${part.summary || part.tool}`,
        }).catch(() => {});
        queueMicrotask(() => runs.decide(run.conv.id, id, decision));
        return;
      }
    }
    emitConv(run);
    if (part?.state === 'pending') {
      notifications.dispatch({
        kind: 'approval_required', severity: 'urgent',
        title: `等待授权：${run.conv?.title || '新对话'}`,
        body: `${part.tool || '工具'}${part.summary ? ` · ${part.summary}` : ''}`,
        convId: run.conv?.id || null,
      }).catch(() => {});
    } else if (part?.state) {
      audit.record({
        action: 'approval', actor: 'owner', convId: run.conv?.id, projectId: run.conv?.projectId,
        tool: part.tool, decision: part.state, summary: part.summary || part.tool || '',
      }).catch(() => {});
    }
  };
  runs.onRunSettled = (run, status, error) => {
    emitConv(run);
    const taskId = run.scheduledTaskId || run.msg?.scheduledTaskId || null;
    const u = run.msg?.usage || {};
    const cu = run.msg?.codexUsage || {};
    const reqInfo = run.msg?.requested || {};
    usageLedger.record({
      convId: run.conv?.id || null, projectId: run.conv?.projectId || null,
      provider: run.msg?.provider || reqInfo.provider || provider(), model: run.msg?.model || reqInfo.model || 'default',
      status, scheduledTaskId: taskId,
      inputTokens: u.inputTokens ?? cu.inputTokens ?? 0, outputTokens: u.outputTokens ?? cu.outputTokens ?? 0,
      cacheReadTokens: u.cacheReadTokens ?? cu.cachedInputTokens ?? 0, costUsd: u.costUsd ?? 0, durationMs: u.durationMs ?? 0,
    }).catch(() => {});
    // A reply moving to the next runtime of the owner's chain (failover.js) leaves its outcome to the new one.
    if (failover?.take(run, status, error, () => report(run, status, error))) return;
    report(run, status, error);
  };
  /** A settled reply's outcome: its scheduled task's record, or a notification. */
  const report = (run, status, error) => {
    const taskId = run.scheduledTaskId || run.msg?.scheduledTaskId || null;
    const u = run.msg?.usage || {};
    if (taskId) {
      const tokens = run.msg?.usage ? (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) : null;
      scheduler.recordRunResult(taskId, run.id, { status, error, costUsd: u.costUsd ?? null, tokens }).catch(() => {});
    } else if (status === 'error' || status === 'timeout') {
      notifications.dispatch({
        kind: 'run_error', severity: 'high',
        title: `回复出错：${run.conv?.title || '对话'}`,
        body: error || '运行异常结束',
        convId: run.conv?.id || null,
      }).catch(() => {});
    } else if (status === 'done') {
      notifications.dispatch({
        kind: 'run_done', severity: 'normal',
        title: `回复已完成：${run.conv?.title || '对话'}`,
        body: '点击查看完整结果',
        convId: run.conv?.id || null,
      }).catch(() => {});
    }
  };
}
