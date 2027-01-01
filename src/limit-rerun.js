// A scheduled run stopped by a usage limit runs once more after the limit has reset, if that comes
// before the task's next regular time. When it resets is read from the service's own usage
// (limit-reset.js), never from the words of the failure. A limit of days, one that does not say
// when, and a second failure are told at once.
//
// What is planned is kept with its task (`task.reruns` in tasks.json), so a restart changes
// nothing: { of: the run that failed, runtime, model, at, conversationId, replyId, prompt }. `at`
// is null while the usage is being read; `replyId` is there when a reply had begun, which is then
// gone on with; `prompt` is the filled-in instruction of a run that never began.
import { continueReply } from './continue-reply.js';
import { limitReset, usedUp } from './limit-reset.js';

// Clocks differ and reports round the time. Started too early, the one other try would be wasted.
const MARGIN_MS = 2 * 60 * 1000;
// The first answer may still be the usage from before the failure (account.js keeps one for 10 s).
const LOOK_AGAIN_MS = 15 * 1000;

const REGULAR = '已到下一次执行的时间';

const pad = (n) => String(n).padStart(2, '0');
/** On the server's clock, like the schedule itself; with the date unless it is the day of `since`. */
function clock(at, since) {
  const d = new Date(at);
  const day = d.toDateString() === new Date(since).toDateString() ? '' : `${d.getMonth() + 1}月${d.getDate()}日 `;
  return `${day}${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 「额度 21:00 重置，21:02 会再跑一次」, and later what came of it; '' for a run without. */
export function rerunText({ rerun, finishedAt }) {
  if (!rerun) return '';
  const { resetsAt, at, ranAt, dropped } = rerun;
  const reset = resetsAt ? `额度 ${clock(resetsAt, finishedAt)} 重置` : '额度已经恢复';
  if (dropped) return `${reset}，没有再跑：${dropped}`;
  return `${reset}，${clock(ranAt || at, resetsAt || finishedAt)} ${ranAt ? '已' : '会'}再跑一次`;
}

export class LimitRerun {
  /**
   * @param scheduler  TaskScheduler
   * @param chats      the chat routes, which start replies
   * @param readUsage  async (runtime id) => the plan usage the service reports now
   * @param limitOver  async (runtime id): the service may take replies again
   */
  constructor({ scheduler, store, runs, chats, readUsage, limitOver, lookAgainMs = LOOK_AGAIN_MS }) {
    Object.assign(this, { scheduler, store, runs, chats, readUsage, limitOver, lookAgainMs });
    this.reads = new Map(); // runtime id -> the read under way: tasks that fail together ask once
    this.starting = new Set();
  }

  recordOf(plan) { return this.scheduler.runLog.byRunId.get(plan.of); }

  /* ---------- after a failure ---------- */

  /** Takes over what the owner is told of a run that failed on a limit; false: tell it as it is. */
  hold(task, rec, { runtime, model, prompt }) {
    // A pool may be ranked again before dispatch, never replayed outside
    // the pool on the profile of a previous (possibly side-effecting) turn.
    if (task.accountPool != null && rec.replyId) return false;
    if (rec.trigger === 'rerun') return false;
    // An edit cancels retries, even if the failure arrives *after* the edit. One-off
    // tasks automatically disable themselves on start without changing this revision.
    if (rec.taskUpdatedAt !== undefined && rec.taskUpdatedAt !== (task.updatedAt ?? null)) return false;
    // begun() drops an existing plan on a manual or regular start. Apply the same
    // rule when that start came before the older run reported its failure.
    const { runs } = this.scheduler.runLog;
    for (let i = runs.length - 1; i >= 0 && runs[i] !== rec; i--) {
      const later = runs[i];
      if (later.taskId === task.id && later.conversationId && ['manual', 'cron'].includes(later.trigger)) return false;
    }
    const plan = {
      of: rec.runId, runtime, model, at: null,
      ...(rec.replyId ? { conversationId: rec.conversationId, replyId: rec.replyId } : {}), ...(prompt ? { prompt } : {}),
    };
    task.reruns = [...(task.reruns || []), plan];
    this.decide(task, plan);
    return true;
  }

  /** After a restart: what was being decided is decided again. */
  resume() {
    for (const task of this.scheduler.tasks) for (const plan of task.reruns || []) if (!plan.at) this.decide(task, plan);
  }

  /** In the background: reading the usage may start a CLI, on another computer too. */
  decide(task, plan) {
    this.conclude(task, plan).catch((err) => this.scheduler.log.warn(`额度重置后是否再跑没能确定 task=${task.id}`, err.message));
  }

  async conclude(task, plan) {
    const { scheduler } = this;
    const reset = await this.resetOf(plan);
    const rec = this.recordOf(plan);
    if (!rec || scheduler.get(task.id) !== task) return;
    const next = task.enabled && task.nextRunAt ? Date.parse(task.nextRunAt) : Infinity;
    if (reset && reset.at.getTime() < next && task.reruns?.includes(plan)) {
      plan.at = reset.at.toISOString();
      rec.rerun = { resetsAt: reset.resetsAt?.toISOString() ?? null, at: plan.at };
      await scheduler.runLog.append(rec);
    } else this.forget(task, plan);
    await scheduler.settle(task, rec);
  }

  /**
   * When to try again: after what is used up has reset, or now when the task was only refused for
   * a limit that is over (nobody had asked the service since). Null when there is no telling.
   */
  async resetOf({ runtime, model, replyId }) {
    for (let again = Boolean(replyId); ; again = false) {
      const usage = await this.usage(runtime);
      const resetsAt = limitReset(usage, model);
      if (resetsAt) return { resetsAt, at: new Date(resetsAt.getTime() + MARGIN_MS) };
      if (!usage?.limits?.length || usedUp(usage, model).length) return null;
      if (!replyId) return { resetsAt: null, at: this.scheduler.now() };
      if (!again) return null;
      await new Promise((r) => { setTimeout(r, this.lookAgainMs).unref?.(); });
    }
  }

  usage(runtime) {
    if (!this.reads.has(runtime)) {
      this.reads.set(runtime, this.readUsage(runtime).catch(() => null).finally(() => this.reads.delete(runtime)));
    }
    return this.reads.get(runtime);
  }

  /* ---------- until its time ---------- */

  forget(task, plan) {
    const left = (task.reruns || []).filter((p) => p !== plan);
    if (left.length) task.reruns = left;
    else delete task.reruns;
  }

  /** What is planned no longer holds: quietly, as the owner did something about it; the history says what. */
  drop(task, why, plans = task.reruns || []) {
    for (const plan of plans) {
      this.forget(task, plan);
      this.note(plan, { dropped: why });
    }
  }

  note(plan, change) {
    const rec = this.recordOf(plan);
    if (!rec?.rerun) return; // still being decided: conclude() tells the failure as it is
    Object.assign(rec.rerun, change);
    this.scheduler.runLog.append(rec).catch(() => {});
  }

  /** A run of the task has begun. One with an input of its own (a handover, a webhook) changes nothing here. */
  begun(task, trigger, of = null) {
    if (trigger === 'manual') this.drop(task, '已经手动运行');
    if (trigger === 'cron') this.drop(task, REGULAR);
    const plan = of && task.reruns?.find((p) => p.of === of);
    if (!plan) return;
    this.forget(task, plan);
    this.note(plan, { ranAt: this.scheduler.now().toISOString() });
  }

  /* ---------- the second run ---------- */

  /** Starts what is due. Not waited for: it takes a while, and the other tasks have their times too. */
  tick(now, giveUpMs) {
    for (const task of this.scheduler.tasks) {
      for (const plan of task.reruns || []) {
        if (!plan.at || Date.parse(plan.at) > now || this.starting.has(plan)) continue;
        this.starting.add(plan);
        this.start(task, plan, { now, mayWait: now - Date.parse(plan.at) < giveUpMs })
          .catch((err) => this.scheduler.log.warn(`额度重置后没能再跑 task=${task.id}`, err.message))
          .finally(() => this.starting.delete(plan));
      }
    }
  }

  async start(task, plan, { now, mayWait }) {
    const { scheduler } = this;
    // The service went down after the second run had begun and before that was saved with the task.
    const ran = scheduler.runLog.runs.some((r) => r.rerunOf === plan.of);
    const skipReason = (at) => task.enabled && Date.parse(task.nextRunAt || '') <= at ? REGULAR : this.leftBehind(task, plan);
    const why = skipReason(now);
    if (ran || why) {
      if (ran) this.forget(task, plan);
      else this.drop(task, why, [plan]);
      await scheduler.save();
      return;
    }
    const { parentRunId = null, parentTaskId = null } = this.recordOf(plan) || {};
    try {
      if (!mayWait) throw new Error(plan.waitedFor || '额度重置时服务停机，错过了再跑的时间');
      await this.limitOver(plan.runtime).catch(() => {});
      if (scheduler.get(task.id) !== task || !task.reruns?.includes(plan)) return; // changed meanwhile
      // Refreshing a remote service can take us past the next regular run. A chat
      // may also have moved on while the service was being checked.
      const changed = skipReason(scheduler.now().getTime());
      if (changed) {
        this.drop(task, changed, [plan]);
        return scheduler.save();
      }
      await scheduler.execute(task, {
        trigger: 'rerun', ...(parentRunId ? { upstream: { runId: parentRunId, id: parentTaskId } } : {}),
        rerun: { of: plan.of, prompt: plan.prompt ?? task.prompt, start: plan.replyId ? (t) => this.goOn(t, plan) : null },
      });
    } catch (err) {
      if (err.retry && mayWait) { plan.waitedFor = err.message; return; } // no room yet: the next tick
      this.forget(task, plan);
      await scheduler.failedToStart(task, err, { trigger: 'rerun', rerunOf: plan.of, parentRunId });
    }
  }

  /** What the owner has done with the chat of the reply that was to go on, if anything. */
  leftBehind(task, { conversationId, replyId }) {
    if (!replyId) return null;
    const conv = this.store.get(conversationId);
    if (!conv?.messages.some((m) => m.id === replyId)) return '对话已删除';
    if (conv.leafId !== replyId) return '对话里已经继续了';
    return (conv.projectId ?? null) === (task.projectId ?? null) ? null : '对话已移到别的工作空间';
  }

  /** scheduler.fire for a reply that had begun: another version of it, on the same service, that knows what is done. */
  async goOn(task, plan) {
    if (task.accountPool != null) throw new Error('不会在账号池外重试已启动的任务');
    const conv = this.store.get(plan.conversationId);
    const msg = conv.messages.find((m) => m.id === plan.replyId);
    const { model, effort } = msg.requested;
    const started = { conversationId: conv.id, runId: null };
    try {
      await continueReply(this.chats, conv, msg, { runtime: plan.runtime, model, effort }, {
        lead: { type: 'notice', text: '额度已重置，接着上次没做完的部分继续。', resumed: { previous: msg.id } },
        why: msg.error, task, onStarted: (runId) => task.onStarted(Object.assign(started, { runId })),
      });
    } catch (err) {
      if (err.status === 429 || this.runs.isRunning(conv.id)) err.retry = true;
      throw err;
    }
    return started;
  }
}
