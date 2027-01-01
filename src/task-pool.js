import { catalogKey, idOfRuntime } from './runtimes.js';
import { limitReset } from './limit-reset.js';
import { poolMember } from './task-pool-config.js';
import { assessPlan, byRoom, decisionText, freshPlan } from './task-pool-rank.js';
import { estimateTaskBudget, estimateIncompleteUsage, measureTaskBudget, taskBudgetKey } from './task-budget.js';

const limited = svc => ['limit', 'quota_exhausted'].includes(svc?.availability?.state);
const ready = svc => ['ready', 'unknown'].includes(svc?.availability?.state);
const busy = () => Object.assign(new Error('账号池中可用的账号正在运行其他任务'), { retry: true });
const changed = () => new Error('账号池、任务或对话已变化，已停止自动调度');
const lost = () => Object.assign(new Error('账号在启动前已不可用'), { beforePoolLaunch: true });
const local = sel => sel?.provider === 'codex' && !sel.machine;
export const poolNotice = msg => msg?.parts?.find(p => p.type === 'notice' && p.accountPool === true);

// A shell command or an arbitrary MCP tool may already have sent something.
// A continuation prompt is context, not a transaction receipt.
export function safeToContinue(run) {
  if (run.stopRequested || run.timedOut || run.terminated || run.msg.poolUnsafe || run.msg.queued?.length || run.agents?.size) return false;
  return run.msg.parts.every(p => {
    if (p.type === 'tool') return p.state === 'done' && p.name === 'webSearch';
    return ['text', 'notice', 'carry', 'compact', 'thinking', 'reasoning'].includes(p.type);
  });
}

export class TaskPool {
  constructor({ rt, scheduler, runs, store, planUsage }) {
    Object.assign(this, { rt, scheduler, runs, store, planUsage });
    this.pending = new Set();
    this.refused = new Map();
  }

  // One pooled job per actual workspace, even if two cron triggers finish
  // their quota reads together. An existing manual conversation wins.
  occupied(who, except = null) {
    for (const run of this.runs.active.values()) {
      const sel = run.msg?.requested;
      if (run !== except && sel?.provider === 'codex' && this.rt.serviceOf(catalogKey(sel))?.who === who) return true;
    }
    return false;
  }

  observeStart(run) {
    const sel = run.msg?.requested;
    if (sel?.provider !== 'codex') return;
    const svc = this.rt.serviceOf(catalogKey(sel));
    if (!svc?.who) return;
    for (const other of this.runs.active.values()) {
      if (other !== run && other.poolSample?.who === svc.who) other.poolSample.exclusive = false;
    }
    if (!local(sel) || !poolNotice(run.msg) || run.resumed) return;
    const id = idOfRuntime(sel);
    run.poolSample = {
      id, who: svc.who, plan: svc.plan, startedAt: this.planUsage.now(),
      before: this.planUsage.view(id), exclusive: !this.occupied(svc.who, run),
    };
  }

  observeEnd(run, status) {
    const sample = run.poolSample;
    if (!sample || status !== 'done') return;
    const rec = this.scheduler.runLog.running(run.id);
    if (rec && run.msg.parts.some(p => p.type === 'followup')) rec.poolEdited = true;
    const svc = this.rt.serviceOf(catalogKey(run.msg.requested));
    if (!rec || rec.aliases?.length || !svc || svc.who !== sample.who || svc.plan !== sample.plan) return;
    const budget = measureTaskBudget(sample.before, this.planUsage.view(sample.id), {
      plan: sample.plan, startedAt: sample.startedAt, exclusive: sample.exclusive, maxAgeMs: this.planUsage.everyMs,
    });
    if (budget) rec.budget = budget;
  }

  matches(task, id) {
    const current = this.scheduler.get(task.id);
    return current && current.updatedAt === task.updatedAt && poolMember(id, current, this.scheduler);
  }

  refuse(run) {
    // Keep this signal scoped to the pool. Do not mark a manual chat unavailable.
    if (run.poolSample?.who) this.refused.set(run.poolSample.who, this.planUsage.now());
  }

  async refresh(task, id) {
    const plans = this.planUsage;
    const rt = this.rt.resolveRuntime(id);
    if (!local(rt) || idOfRuntime(rt) !== id) return;
    const svc = this.rt.serviceOf(catalogKey(rt));
    await svc?.probing?.catch(() => {});
    if (!this.matches(task, id) || !(ready(svc) || limited(svc))
      || this.pending.has(svc.who) || this.occupied(svc.who)) return;
    const old = plans.view(id);
    const now = plans.now();
    const reset = old?.limits?.some(w => w.wasReset);
    const partial = !freshPlan(old, now, plans.everyMs);
    if (partial || limited(svc) || this.refused.has(svc.who)) {
      // Reuse PlanUsage's in-flight requests, cache and 429 backoff. A reset
      // inferred by the UI is not a fresh reading of the account.
      const due = !old?.attemptedAt || now - Date.parse(old.attemptedAt) >= plans.everyMs;
      await plans.read(id, { trigger: 'schedule', within: reset || due ? 0 : plans.everyMs });
    }
    const view = plans.view(id);
    if (view?.limits?.length && view.limits.every(w => Date.parse(w.at) > this.refused.get(svc.who))) this.refused.delete(svc.who);
    if (limited(svc) && this.matches(task, id) && freshPlan(view, plans.now(), plans.everyMs)
      && Date.parse(view.at) > Date.parse(svc.availability.checkedAt)
      && view.limits.every(w => !w.exhausted && w.percent < 100)) await this.rt.limitOver(id);
  }

  rank(task, template, ids) {
    const forecasts = new Map();
    const reasons = new Set();
    const candidates = [];
    let wait = false;
    let reset = null;
    for (const id of ids) {
      const rt = this.matches(task, id);
      const svc = rt && this.rt.serviceOf(catalogKey(rt));
      if (!svc || !(ready(svc) || limited(svc))) { reasons.add('账号或模型不可用'); continue; }
      if (this.pending.has(svc.who) || this.occupied(svc.who)) { wait = true; continue; }
      const view = this.planUsage.view(id);
      if (!freshPlan(view, this.planUsage.now(), this.planUsage.everyMs)) { reasons.add('额度读数不完整或已过期'); continue; }
      if (!forecasts.has(svc.plan)) {
        const args = [template, this.scheduler.runLog.runs, { plan: svc.plan, store: this.store }];
        const estimate = estimateTaskBudget(...args);
        if (!estimate.samples) estimate.incomplete = estimateIncompleteUsage(...args);
        forecasts.set(svc.plan, estimate);
      }
      const budget = forecasts.get(svc.plan);
      const room = assessPlan(view, budget);
      if (room.exhausted || limited(svc) || this.refused.has(svc.who)) {
        const at = limitReset(view, task.model);
        if (at && (!reset || at < reset.at)) reset = { at, id };
        reasons.add('已达额度上限');
        continue;
      }
      if (room.short) { reasons.add('剩余额度不足以覆盖历史 P90'); continue; }
      candidates.push({ id, rt, budget, who: svc.who, ...room });
    }
    if (!candidates.length) {
      if (wait) throw busy();
      const err = new Error('账号池没有合适的账号：' + ([...reasons].join('、') || '已全部尝试'));
      if (reset) err.limit = { runtime: reset.id, model: task.model };
      throw err;
    }
    return candidates.sort(byRoom);
  }

  // Always re-evaluate after awaiting I/O. Reserve without yielding until the
  // launch has registered in runs.active, and release on every failed launch.
  async dispatch(task, tried, start) {
    if (!Array.isArray(task.accountPool) || !task.accountPool.length) throw changed();
    const ids = [...new Set(task.accountPool)].filter(id => !tried.includes(id));
    await this.rt.listsReady;
    await Promise.allSettled(ids.map(id => this.refresh(task, id)));
    const template = this.scheduler.get(task.id);
    if (!template || template.updatedAt !== task.updatedAt) throw changed();
    const candidates = this.rank(task, template, ids);
    const names = this.rt.runtimeList();
    for (const c of candidates) {
      if (this.pending.has(c.who) || this.occupied(c.who)) continue;
      const runtime = names.find(r => r.id === c.id);
      c.name = runtime?.short || runtime?.name || 'Codex';
      c.model = task.model;
      c.effort = task.effort;
      const revision = task.updatedAt;
      const decision = decisionText(c);
      let launched = false;
      const guard = (sel) => {
        if (task.updatedAt !== revision || this.scheduler.get(task.id)?.updatedAt !== revision || idOfRuntime(sel) !== c.id
          || sel.model !== c.model || (sel.effort || null) !== (c.effort || null)) throw changed();
        if (!this.matches(task, c.id) || !ready(this.rt.serviceOf(catalogKey(c.rt))) || this.occupied(c.who)
          || this.refused.has(c.who)) throw lost();
        const latest = this.planUsage.view(c.id);
        if (!freshPlan(latest, this.planUsage.now(), this.planUsage.everyMs)) throw lost();
        const room = assessPlan(latest, c.budget);
        if (room.short || room.exhausted) throw lost();
        return task.poolIdentities[c.id];
      };
      const note = runId => {
        launched = true;
        const rec = this.scheduler.runLog.running(runId);
        if (!rec) return;
        Object.assign(rec, {
          model: c.model, effort: c.effort, poolDecision: decision, budgetKey: taskBudgetKey(template),
          poolRuntime: c.id, ...(rec.aliases?.length ? { poolTransferred: true } : {}),
        });
        return this.scheduler.runLog.append(rec);
      };
      this.pending.add(c.who);
      try {
        return await start(c, { guard, note, decision });
      } catch (err) {
        if (launched || !(err.beforePoolLaunch || err.extra?.unavailable)) throw err;
      } finally {
        this.pending.delete(c.who);
      }
    }
    throw busy();
  }

  fire(task, fire) {
    return this.dispatch(task, [], async (c, { guard, note, decision }) => {
      let started;
      try {
        return await fire({
          ...task, ...c.rt, machine: null, poolGuard: guard,
          failoverLead: { type: 'notice', accountPool: true, text: decision },
          onStarted: info => {
            started = info;
            return Promise.all([task.onStarted(info), note(info.runId)]);
          },
        });
      } catch (error) {
        // Even if saving the chat failed after launch, the turn owns the run.
        if (started) {
          this.scheduler.log.warn('账号池任务已启动，对话保存失败', task.id);
          return started;
        }
        throw error;
      }
    });
  }
}
