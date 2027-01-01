import { conversationSummary } from './conversation-view.js';
import { snapshotReplyImages } from './media.js';
import { isSafeTaskTool } from './task-tool-policy.js';
import { taskNotice } from './task-notice.js';
import { extractConvFacts } from './analytics-extract.js';
import { ownParts } from './translate-meta.js';

// What happens around a reply and a scheduled task: the page hears about state changes, tool
// approvals go through the owner's policy rules (or to the owner, with a notification), usage is
// recorded, and finished or failed work is announced. Moved out of server.js, which only wires.

/** Scheduled-task results and browser help requests become notifications. */
export function wireTaskNotices({ scheduler, browser, store, notifications }) {
  scheduler.onTaskSettled = (task, rec) => {
    const notice = taskNotice(task, rec);
    if (notice) notifications.dispatch(notice).catch(() => {});
  };
  let lastHelpId = null;
  browser?.on('change', (snap) => {
    if (snap?.help && snap.help.id !== lastHelpId) {
      lastHelpId = snap.help.id;
      const conv = snap.help.convId ? store.get(snap.help.convId) : null;
      notifications.dispatch({
        kind: 'human_help_required',
        subject: `help:${snap.help.id}`,
        severity: 'urgent',
        title: `需要你在浏览器中协助${conv?.title ? `（${conv.title}）` : ''}`,
        body: snap.help.reason || '请打开内置浏览器完成扫码/登录/验证码操作',
        convId: snap.help.convId || null,
      }).catch(() => {});
    } else if (!snap?.help) {
      if (lastHelpId) notifications.resolve(`help:${lastHelpId}`).catch(() => {});
      lastHelpId = null;
    }
  });
}

const approvalSubject = (run, id) => `approval:${run.id}:${id}`;

/**
 * After a restart: requests for help in a browser ended with the process that held them, an approval
 * with its reply, unless that one goes on (`running`: ids of runs).
 */
export const dropStaleNotices = (notifications, running) => notifications.settle((item) => {
  const [kind, runId] = item.subject?.split(':') || [];
  return ['help', 'takeover'].includes(kind) || (kind === 'approval' && !running.has(runId));
});

/** What is known by now about the project's browser in a live reply (project-browser.js). */
export function noteBrowser(runs, runId, patch) {
  const run = [...runs.active.values()].find((r) => r.id === runId);
  if (!run?.msg.browser || Object.entries(patch).every(([k, v]) => run.msg.browser[k] === v)) return;
  run.msg.browser = { ...run.msg.browser, ...patch };
  runs.emit(run, { type: 'meta', browser: run.msg.browser });
}

/** What a reply answers, in the owner's words, for a list of replies. */
function questionOf({ conv, msg }) {
  const asked = conv.messages.find((m) => m.id === msg.parentId);
  return ownParts(asked).map((p) => p.text || '').join(' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** Reply lifecycle hooks on the run manager. */
export function wireRunHooks({ runs, events, notifications, policy, audit, usageLedger, analyticsEngine = null, turnFiles, scheduler, runTools, hostFiles, uploads, provider, failover = null, onReplied = null }) {
  runs.beforeSave = (run) => snapshotReplyImages(run, { hostFiles, uploads, runs });
  runs.turnFiles = turnFiles;
  runs.onRunEnd = (run) => {
    turnFiles.end(run);
    return runTools.revoke(run.id, run.conv.id);
  };
  const emitConv = (run) => events.emit('conv', { action: 'state', conversation: conversationSummary(run.conv, runs) });
  runs.onRunStart = (run) => {
    failover?.pool?.observeStart(run);
    emitConv(run);
    turnFiles.begin(run, questionOf(run));
  };
  runs.onApprovalChange = (run, id, part) => {
    if (part?.state === 'pending' && !part.safetyCheck) {
      // Codex/ACP check the structured request before emitting any approval card.
      if (!run.backend && isSafeTaskTool(part.tool)) {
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
        kind: 'approval_required', severity: 'urgent', subject: approvalSubject(run, id),
        title: `等待授权：${run.conv?.title || '新对话'}`,
        body: `${part.tool || '工具'}${part.summary ? ` · ${part.summary}` : ''}`,
        convId: run.conv?.id || null,
      }).catch(() => {});
    } else if (part?.state) {
      notifications.resolve(approvalSubject(run, id)).catch(() => {});
      audit.record({
        action: 'approval', actor: 'owner', convId: run.conv?.id, projectId: run.conv?.projectId,
        tool: part.tool, decision: part.state, summary: part.summary || part.tool || '',
      }).catch(() => {});
    }
  };
  const recordSettledLedger = (run, finalStatus) => {
    const taskId = run.scheduledTaskId || run.msg?.scheduledTaskId || null;
    const reqInfo = run.msg?.requested || {};
    const u = run.msg?.usage || {};
    const extracted = run.conv && run.msg?.id
      ? extractConvFacts(run.conv).runs.find((r) => r.msgId === run.msg.id)
      : null;
    const createdMs = Date.parse(run.msg?.createdAt || '');
    const finishedMs = Date.parse(run.msg?.finishedAt || '');
    const wallMs = extracted ? extracted.rawWallMs
      : (Number.isFinite(createdMs) && Number.isFinite(finishedMs) && finishedMs > createdMs ? finishedMs - createdMs : (Number(u.durationMs) || 0));
    usageLedger.record({
      msgId: run.msg?.id || null,
      sessionId: run.msg?.sessionId || run.msg?.codexThreadId || run.msg?.geminiSessionId || null,
      convId: run.conv?.id || null,
      projectId: run.msg?.projectId !== undefined ? (run.msg.projectId || null) : (run.conv?.projectId || null),
      provider: extracted?.provider || run.msg?.provider || reqInfo.provider || provider(),
      model: extracted?.model || run.msg?.modelUsed || run.msg?.model || reqInfo.model || 'default',
      machine: run.msg?.machine || reqInfo.machine || null,
      status: finalStatus,
      scheduled: extracted ? extracted.scheduled : Boolean(taskId),
      scheduledTaskId: taskId,
      inputTokens: extracted ? extracted.input : (u.inputTokens ?? 0),
      outputTokens: extracted ? extracted.output : (u.outputTokens ?? 0),
      cacheWriteTokens: extracted ? extracted.cacheWrite : (u.cacheWriteTokens ?? 0),
      cacheReadTokens: extracted ? extracted.cacheRead : (u.cacheReadTokens ?? 0),
      costUsd: extracted ? extracted.costUsd : (u.costUsd ?? 0),
      durationMs: extracted ? extracted.durationMs : wallMs,
      wallMs,
      isDelta: Boolean(extracted),
    }).catch(() => {});
    if (run.conv?.id) analyticsEngine?.invalidateConv(run.conv.id);
  };
  runs.onRunSettled = (run, status, error) => {
    failover?.pool?.observeEnd(run, status);
    if (status === 'done') onReplied?.(run.msg).catch(() => {});
    // A reply moving to the next runtime of the owner's chain (failover.js) leaves its outcome to the new one.
    const moving = failover?.take(run, status, error);
    if (moving) {
      runs.setStatus(run, 'switching');
      return moving.then((moved) => {
        const finalStatus = moved ? 'transferred' : status;
        runs.setStatus(run, finalStatus, moved ? null : error);
        recordSettledLedger(run, finalStatus);
        emitConv(run);
        if (!moved) report(run, status, error);
      });
    }
    recordSettledLedger(run, status);
    emitConv(run);
    report(run, status, error);
  };
  /** A settled reply's outcome: its scheduled task's record, or a notification. */
  const report = (run, status, error) => {
    const taskId = run.scheduledTaskId || run.msg?.scheduledTaskId || null;
    const u = run.msg?.usage || {};
    if (taskId) {
      const tokens = run.msg?.usage ? (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadTokens || 0) : null;
      const output = (run.msg?.parts || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
      const limit = failover?.limitOf(run, status, error) || null;
      scheduler.recordRunResult(taskId, run.id, { status, error: run.poolError || error, output, costUsd: u.costUsd ?? null, tokens, replyId: run.msg.id, limit })
        .catch(() => scheduler.log.warn('任务结算失败 task=' + taskId));
    } else if (status === 'error' || status === 'timeout') {
      notifications.dispatch({
        kind: 'run_error', severity: 'high',
        title: `回复出错：${run.conv?.title || '对话'}`,
        body: error || '运行异常结束',
        convId: run.conv?.id || null, replyId: run.msg.id,
      }).catch(() => {});
    } else if (status === 'unknown' || status === 'submitted') {
      const lost = status === 'unknown';
      notifications.dispatch({
        kind: lost ? 'run_error' : 'run_done', severity: lost ? 'high' : 'normal',
        title: `${lost ? '不确定有没有送到' : '已提交'}：${run.conv?.title || '对话'}`,
        body: error || run.msg.delivery?.note || '',
        convId: run.conv?.id || null, replyId: run.msg.id,
      }).catch(() => {});
    } else if (status === 'done') {
      notifications.dispatch({
        kind: 'run_done', severity: 'normal',
        title: `回复已完成：${run.conv?.title || '对话'}`,
        body: '点击查看完整结果',
        convId: run.conv?.id || null, replyId: run.msg.id,
      }).catch(() => {});
    }
  };
}
